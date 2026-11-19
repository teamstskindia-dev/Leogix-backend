import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import type { AuthenticatedRequest } from '../auth/authenticated-request.js';
import { ProjectsService } from './projects.service.js';
import { AddProjectFileDto, CreateProjectDto, UpdateProjectDto } from './dto/project.dto.js';

// Projects (folders of chats with their own instructions and files) are an account feature
@ApiTags('Projects')
@ApiBearerAuth('JWT-auth')
@Controller('projects')
@UseGuards(JwtAuthGuard)
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @ApiOperation({ summary: 'List all projects for current user' })
  @Get()
  async list(@Req() req: AuthenticatedRequest) {
    return await this.projects.list(req.user!.id);
  }

  @ApiOperation({ summary: 'Create a new project folder' })
  @Post()
  async create(@Body() body: CreateProjectDto, @Req() req: AuthenticatedRequest) {
    return await this.projects.create(req.user!.id, body);
  }

  @ApiOperation({ summary: 'Get project details by ID' })
  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return await this.projects.get(req.user!.id, id);
  }

  @ApiOperation({ summary: 'Update project title, instructions, or metadata' })
  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateProjectDto, @Req() req: AuthenticatedRequest) {
    return await this.projects.update(req.user!.id, id, body);
  }

  @ApiOperation({ summary: 'Delete a project by ID' })
  @Delete(':id')
  async remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return await this.projects.remove(req.user!.id, id);
  }

  @ApiOperation({ summary: 'Attach an uploaded file to a project' })
  @Post(':id/files')
  async addFile(@Param('id', ParseUUIDPipe) id: string, @Body() body: AddProjectFileDto, @Req() req: AuthenticatedRequest) {
    return await this.projects.addFile(req.user!.id, id, body.attachmentId);
  }

  @ApiOperation({ summary: 'Remove a file attachment from a project' })
  @Delete(':id/files/:fileId')
  async removeFile(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('fileId', ParseUUIDPipe) fileId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return await this.projects.removeFile(req.user!.id, id, fileId);
  }
}
