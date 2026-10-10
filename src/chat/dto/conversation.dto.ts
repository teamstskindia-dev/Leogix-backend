import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ALLOWED_MODEL_IDS } from '../../ai/models.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateConversationDto {
  @Transform(trim)
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  title?: string;

  @IsOptional()
  @IsIn(ALLOWED_MODEL_IDS, { message: 'Unsupported model' })
  model?: string;
}

// Only these fields can ever be changed by the client (never userId / id)
export class UpdateConversationDto extends CreateConversationDto {}
