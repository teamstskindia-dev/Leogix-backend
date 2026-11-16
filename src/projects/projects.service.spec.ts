import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ProjectsService, projectContextMessage } from './projects.service.js';

const USER = 'u-1';
const PROJECT = 'p-1';

function makeService() {
  const prisma = {
    project: {
      findFirst: vi.fn().mockResolvedValue({ id: PROJECT }),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      create: vi.fn(async ({ data }: any) => ({ id: PROJECT, ...data })),
      update: vi.fn(async ({ data }: any) => ({ id: PROJECT, ...data })),
      delete: vi.fn().mockResolvedValue({}),
    },
    attachment: {
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      update: vi.fn().mockResolvedValue({}),
    },
    conversation: { findFirst: vi.fn() },
  };
  const attachments = { remove: vi.fn().mockResolvedValue({ success: true }) };
  return { service: new ProjectsService(prisma as any, attachments as any), prisma, attachments };
}

const doc = (extra: Record<string, unknown> = {}) => ({
  id: 'f-1',
  userId: USER,
  name: 'notes.docx',
  kind: 'document',
  mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  size: 100,
  extractedText: 'Our brand colour is saffron.',
  messageId: null,
  projectId: null,
  ...extra,
});

describe('project context for the model', () => {
  it('gives the instructions and the text of every file', () => {
    const text = projectContextMessage({
      name: 'Bharat Times',
      instructions: 'Always answer in Hindi.',
      files: [{ name: 'brand.txt', extractedText: 'Logo is red and white.' }],
    })!;
    expect(text).toContain('project "Bharat Times"');
    expect(text).toContain('<project_instructions>\nAlways answer in Hindi.\n</project_instructions>');
    expect(text).toContain('<project_file name="brand.txt">\nLogo is red and white.\n</project_file>');
  });

  it('is empty for a project without instructions or readable files', () => {
    expect(projectContextMessage({ name: 'x', instructions: '  ', files: [{ name: 'a', extractedText: null }] })).toBeUndefined();
  });

  it('cuts files off once the knowledge budget is used up, and says so', () => {
    const text = projectContextMessage(
      { name: 'x', instructions: null, files: [{ name: 'big.txt', extractedText: 'a'.repeat(50) }, { name: 'late.txt', extractedText: 'b'.repeat(10) }] },
      30,
    )!;
    expect(text).toContain('a'.repeat(30) + '\n[The rest of this file was cut off: too long]');
    expect(text).not.toContain('a'.repeat(31));
    expect(text).toContain('<project_file name="late.txt">[Not included');
  });
});

describe('ProjectsService', () => {
  it("uses the saved chat's project, not the one the page sends", async () => {
    const { service, prisma } = makeService();
    prisma.conversation.findFirst.mockResolvedValue({ projectId: 'p-saved' });
    prisma.project.findFirst.mockResolvedValue({ id: 'p-saved', name: 'Saved', instructions: 'Be brief.', files: [] });
    const ctx = await service.contextFor(USER, 'c-1', 'p-other');
    expect(prisma.project.findFirst.mock.calls[0][0].where).toEqual({ id: 'p-saved', userId: USER });
    expect(ctx?.projectId).toBe('p-saved');
    expect(ctx?.message?.content).toContain('Be brief.');
    expect(ctx!.tokens).toBeGreaterThan(0);
  });

  it('a saved chat outside any project gets no project context', async () => {
    const { service, prisma } = makeService();
    prisma.conversation.findFirst.mockResolvedValue({ projectId: null });
    expect(await service.contextFor(USER, 'c-1', PROJECT)).toBeUndefined();
    expect(prisma.project.findFirst).not.toHaveBeenCalled();
  });

  it("a new chat uses the project it is started in, only if it is the user's", async () => {
    const { service, prisma } = makeService();
    prisma.conversation.findFirst.mockResolvedValue(null);
    prisma.project.findFirst.mockResolvedValue(null);
    expect(await service.contextFor(USER, 'c-new', 'someone-elses')).toBeUndefined();
    expect(prisma.project.findFirst.mock.calls[0][0].where).toEqual({ id: 'someone-elses', userId: USER });
  });

  it('adds an uploaded text file to the project', async () => {
    const { service, prisma } = makeService();
    prisma.attachment.findFirst.mockResolvedValue(doc());
    const file = await service.addFile(USER, PROJECT, 'f-1');
    expect(prisma.attachment.update).toHaveBeenCalledWith({ where: { id: 'f-1' }, data: { projectId: PROJECT } });
    expect(file).toEqual({ id: 'f-1', name: 'notes.docx', kind: 'document', mimeType: expect.any(String), size: 100 });
  });

  it.each([
    ['a PDF', doc({ kind: 'pdf', extractedText: null })],
    ['a file already sent in a chat', doc({ messageId: 'm-1' })],
    ['a file of another project', doc({ projectId: 'p-2' })],
  ])('refuses %s', async (_label, row) => {
    const { service, prisma } = makeService();
    prisma.attachment.findFirst.mockResolvedValue(row);
    await expect(service.addFile(USER, PROJECT, 'f-1')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.attachment.update).not.toHaveBeenCalled();
  });

  it("never touches another user's project", async () => {
    const { service, prisma } = makeService();
    prisma.project.findFirst.mockResolvedValue(null);
    await expect(service.update(USER, PROJECT, { name: 'x' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.remove(USER, PROJECT)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.addFile(USER, PROJECT, 'f-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.project.update).not.toHaveBeenCalled();
    expect(prisma.project.delete).not.toHaveBeenCalled();
  });

  it('deleting a project removes its files from storage and keeps its chats', async () => {
    const { service, prisma, attachments } = makeService();
    prisma.attachment.findMany.mockResolvedValue([{ id: 'f-1' }, { id: 'f-2' }]);
    await service.remove(USER, PROJECT);
    expect(attachments.remove).toHaveBeenCalledTimes(2);
    expect(prisma.project.delete).toHaveBeenCalledWith({ where: { id: PROJECT } });
    // Chats are moved out by the database (ON DELETE SET NULL), never deleted here
    expect((prisma as any).conversation.deleteMany).toBeUndefined();
  });

  it('stops at the project limit', async () => {
    const { service, prisma } = makeService();
    prisma.project.count.mockResolvedValue(100);
    await expect(service.create(USER, { name: 'one more' })).rejects.toBeInstanceOf(BadRequestException);
  });
});
