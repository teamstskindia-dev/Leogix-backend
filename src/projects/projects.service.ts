import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { AttachmentsService, toPublic } from '../uploads/attachments.service.js';
import { estimateTokens } from '../llm/layers/prompt-classifier.service.js';
import type { ChatMessage } from '../ai/dto/chat.dto.js';
import { CreateProjectDto, UpdateProjectDto } from './dto/project.dto.js';

export const MAX_PROJECTS = 100;
export const MAX_PROJECT_FILES = 20;
// All of a project's file text that is given to the model in each message (~30k tokens).
// Bigger knowledge would need search over chunks (RAG); until then the rest is cut off.
export const PROJECT_KNOWLEDGE_CHARS = 120_000;

const PUBLIC_PROJECT = { id: true, name: true, instructions: true, createdAt: true, updatedAt: true } as const;
const PUBLIC_FILE = { id: true, name: true, kind: true, mimeType: true, size: true, createdAt: true } as const;

export interface ProjectContext {
  projectId: string;
  // The system message with the project's instructions and files (none when both are empty)
  message?: ChatMessage;
  tokens: number;
}

/**
 * The system message for a chat inside a project: what the user wants in this project and the
 * text of its files. Files are added in order until the knowledge budget runs out.
 */
export function projectContextMessage(
  project: { name: string; instructions: string | null; files: { name: string; extractedText: string | null }[] },
  budget = PROJECT_KNOWLEDGE_CHARS,
): string | undefined {
  const instructions = project.instructions?.trim();
  const files = project.files.filter((f) => f.extractedText?.trim());
  if (!instructions && !files.length) return undefined;

  const parts = [`This chat is inside the user's project "${project.name}".`];
  if (instructions) {
    parts.push(
      "The user's instructions for this project. Follow them in every answer in this project, unless the user's message asks for something else:",
      `<project_instructions>\n${instructions}\n</project_instructions>`,
    );
  }
  if (files.length) {
    parts.push(
      "The project's files (the user's reference material). Use them when the question is about them, quote them exactly, and say so when the answer isn't in them:",
    );
    let left = budget;
    for (const f of files) {
      const text = f.extractedText!.trim();
      if (left <= 0) {
        parts.push(`<project_file name="${f.name}">[Not included: the project's files are too long to read all at once]</project_file>`);
        continue;
      }
      const body = text.length > left ? `${text.slice(0, left)}\n[The rest of this file was cut off: too long]` : text;
      left -= Math.min(text.length, left);
      parts.push(`<project_file name="${f.name}">\n${body}\n</project_file>`);
    }
  }
  return parts.join('\n\n');
}

// Every query is scoped by userId, so a user can only ever see or change their own projects
@Injectable()
export class ProjectsService {
  private readonly logger = new Logger(ProjectsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly attachments: AttachmentsService,
  ) {}

  async list(userId: string) {
    const projects = await this.prisma.project.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: MAX_PROJECTS,
      select: { ...PUBLIC_PROJECT, _count: { select: { conversations: true, files: true } } },
    });
    return projects.map(({ _count, ...p }) => ({ ...p, chatCount: _count.conversations, fileCount: _count.files }));
  }

  async get(userId: string, id: string) {
    const project = await this.prisma.project.findFirst({
      where: { id, userId },
      select: {
        ...PUBLIC_PROJECT,
        files: { orderBy: { createdAt: 'asc' }, select: PUBLIC_FILE },
        conversations: {
          orderBy: { updatedAt: 'desc' },
          take: 200,
          select: {
            id: true,
            title: true,
            pinnedAt: true,
            updatedAt: true,
            messages: { take: 1, orderBy: { createdAt: 'desc' }, select: { content: true } },
          },
        },
      },
    });
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }

  async create(userId: string, dto: CreateProjectDto) {
    const count = await this.prisma.project.count({ where: { userId } });
    if (count >= MAX_PROJECTS) throw new BadRequestException(`You can have up to ${MAX_PROJECTS} projects. Delete one to make a new one.`);
    return await this.prisma.project.create({
      data: { userId, name: dto.name, instructions: dto.instructions || null },
      select: PUBLIC_PROJECT,
    });
  }

  async update(userId: string, id: string, dto: UpdateProjectDto) {
    await this.owned(userId, id);
    return await this.prisma.project.update({
      where: { id },
      data: {
        name: dto.name,
        instructions: dto.instructions === undefined ? undefined : dto.instructions || null,
      },
      select: PUBLIC_PROJECT,
    });
  }

  /** Deletes the project and its files. Its chats are kept: they move back to the normal chat list. */
  async remove(userId: string, id: string) {
    await this.owned(userId, id);
    const files = await this.prisma.attachment.findMany({ where: { projectId: id, userId }, select: { id: true } });
    for (const f of files) {
      try {
        await this.attachments.remove(userId, f.id);
      } catch (err) {
        this.logger.warn(`Could not remove file ${f.id} during project ${id} deletion: ${(err as Error).message}`);
      }
    }
    await this.prisma.project.delete({ where: { id } });
    return { id, deleted: true };
  }

  /** Adds an uploaded file (not yet sent in a chat) to the project's knowledge. */
  async addFile(userId: string, id: string, attachmentId: string) {
    await this.owned(userId, id);
    const file = await this.prisma.attachment.findFirst({ where: { id: attachmentId, userId } });
    if (!file) throw new NotFoundException('File not found');
    if (file.projectId === id) return toPublic(file);
    if (file.messageId || file.projectId) throw new BadRequestException('This file is already used somewhere else. Please upload it again.');
    if (file.kind !== 'document' || !file.extractedText?.trim()) {
      throw new BadRequestException(
        'Projects can use text files for now: Word, Excel, PowerPoint, text, CSV, code and similar files. Attach PDFs and images in a chat instead.',
      );
    }
    const count = await this.prisma.attachment.count({ where: { projectId: id } });
    if (count >= MAX_PROJECT_FILES) throw new BadRequestException(`A project can have up to ${MAX_PROJECT_FILES} files.`);
    await this.prisma.attachment.update({ where: { id: attachmentId }, data: { projectId: id } });
    await this.touch(id);
    return toPublic(file);
  }

  async removeFile(userId: string, id: string, fileId: string) {
    await this.owned(userId, id);
    const file = await this.prisma.attachment.findFirst({ where: { id: fileId, userId, projectId: id }, select: { id: true } });
    if (!file) throw new NotFoundException('File not found');
    await this.attachments.remove(userId, fileId);
    await this.touch(id);
    return { success: true };
  }

  /** The id of the user's project, or undefined if it isn't theirs (or doesn't exist). */
  async ownedId(userId: string, id: string | undefined): Promise<string | undefined> {
    if (!id) return undefined;
    const project = await this.prisma.project.findFirst({ where: { id, userId }, select: { id: true } });
    return project?.id;
  }

  /**
   * The project a message belongs to: the saved chat's project, or for a chat that isn't saved
   * yet, the project it is being started in. Returns its instructions and files for the model.
   */
  async contextFor(userId: string, conversationId?: string, projectId?: string): Promise<ProjectContext | undefined> {
    let id = projectId;
    if (conversationId) {
      const chat = await this.prisma.conversation.findFirst({ where: { id: conversationId, userId }, select: { projectId: true } });
      if (chat) id = chat.projectId ?? undefined;
    }
    if (!id) return undefined;
    const project = await this.prisma.project.findFirst({
      where: { id, userId },
      select: { id: true, name: true, instructions: true, files: { orderBy: { createdAt: 'asc' }, select: { name: true, extractedText: true } } },
    });
    if (!project) return undefined;
    const content = projectContextMessage(project);
    return { projectId: project.id, message: content ? { role: 'system', content } : undefined, tokens: content ? estimateTokens(content) : 0 };
  }

  private async owned(userId: string, id: string) {
    const project = await this.prisma.project.findFirst({ where: { id, userId }, select: { id: true } });
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }

  // Projects with new files or chats move to the top of the list
  private async touch(id: string) {
    await this.prisma.project.update({ where: { id }, data: { updatedAt: new Date() } }).catch(() => undefined);
  }
}
