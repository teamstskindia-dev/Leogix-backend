import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsBoolean,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ALLOWED_MODEL_IDS } from '../models.js';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../../uploads/attachments.service.js';

export const MAX_PROMPT_LENGTH = 32000;
export const MAX_HISTORY_MESSAGES = 40;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

// Clients may only send user/assistant turns; the system prompt is always added server-side.
export class ChatMessageDto {
  @IsIn(['user', 'assistant'])
  role!: 'user' | 'assistant';

  // A message with attached files may have no text ("what's in this photo" is implied)
  @IsString()
  @ValidateIf((m: ChatMessageDto) => !m.attachmentIds?.length)
  @IsNotEmpty()
  @MaxLength(MAX_PROMPT_LENGTH)
  content!: string;

  // Files uploaded via POST /uploads and sent with this (user) message
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_ATTACHMENTS_PER_MESSAGE)
  @IsUUID('all', { each: true })
  attachmentIds?: string[];
}

export class ChatRequestDto {
  @IsString()
  @IsOptional()
  @MaxLength(MAX_PROMPT_LENGTH)
  prompt?: string;

  @IsArray()
  @IsOptional()
  @ArrayMaxSize(MAX_HISTORY_MESSAGES)
  @ValidateNested({ each: true })
  @Type(() => ChatMessageDto)
  messages?: ChatMessageDto[];

  @IsOptional()
  @IsIn(ALLOWED_MODEL_IDS, { message: 'Unsupported model' })
  model?: string;

  @IsNumber()
  @IsOptional()
  @Min(0)
  @Max(2)
  temperature?: number;

  // The user's IANA time zone (e.g. "Asia/Kolkata"), for "what's the time / date" answers
  @IsOptional()
  @IsString()
  @MaxLength(64)
  timeZone?: string;

  @IsOptional()
  @IsUUID()
  conversationId?: string;

  // Answer the last user message again, replacing the previous reply
  @IsOptional()
  @IsBoolean()
  regenerate?: boolean;
}

export class EnhancePromptDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  prompt!: string;

  // Recent turns of the open chat, so follow-ups ("iska plan do") are enhanced in context
  @IsArray()
  @IsOptional()
  @ArrayMaxSize(6)
  @ValidateNested({ each: true })
  @Type(() => ChatMessageDto)
  history?: ChatMessageDto[];
}

export class TranscribeDto {
  // Base64 audio clip recorded in the browser
  @IsString()
  @IsNotEmpty()
  @MaxLength(3_400_000)
  audio!: string;

  @IsIn(['wav', 'mp3', 'ogg', 'flac', 'm4a'])
  format!: string;
}
