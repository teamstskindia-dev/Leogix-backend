import { Transform } from 'class-transformer';
import { IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export const MAX_PROJECT_NAME = 80;
export const MAX_PROJECT_INSTRUCTIONS = 8_000;

export class CreateProjectDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Please give the project a name.' })
  @MaxLength(MAX_PROJECT_NAME)
  name!: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(MAX_PROJECT_INSTRUCTIONS, { message: `Instructions can be at most ${MAX_PROJECT_INSTRUCTIONS} characters.` })
  instructions?: string;
}

// Only the name and instructions can be changed (never userId / id)
export class UpdateProjectDto {
  @Transform(trim)
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Please give the project a name.' })
  @MaxLength(MAX_PROJECT_NAME)
  name?: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(MAX_PROJECT_INSTRUCTIONS, { message: `Instructions can be at most ${MAX_PROJECT_INSTRUCTIONS} characters.` })
  instructions?: string;
}

// A file already uploaded through POST /uploads, added to the project's knowledge
export class AddProjectFileDto {
  @IsUUID()
  attachmentId!: string;
}
