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

// Declared before ChatRequestDto: decorator metadata reads the class when ChatRequestDto is
// defined, so using it before this line crashes the server at startup
export class ImageOptionsDto {
  @IsOptional()
  @IsIn(['photo', 'text', 'illustration', 'logo'])
  style?: 'photo' | 'text' | 'illustration' | 'logo';

  @IsOptional()
  @IsIn(['1:1', '16:9', '9:16', '4:3', '3:4'])
  aspectRatio?: '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
}

// Options the user picked in the "Create video" panel (Higgsfield style controls)
export class VideoOptionsDto {
  @IsOptional()
  @IsIn(['16:9', '9:16', '1:1'])
  aspectRatio?: '16:9' | '9:16' | '1:1';

  @IsOptional()
  @IsBoolean()
  audio?: boolean;

  @IsOptional()
  @IsIn(['realistic', 'cinematic', 'vintage', 'animation'])
  style?: 'realistic' | 'cinematic' | 'vintage' | 'animation';

  @IsOptional()
  @IsIn(['auto', 'static', 'dolly', 'drone', 'orbit', 'pan'])
  camera?: 'auto' | 'static' | 'dolly' | 'drone' | 'orbit' | 'pan';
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

  // A new chat started inside this project (a saved chat keeps the project it is in)
  @IsOptional()
  @IsUUID()
  projectId?: string;

  // Answer the last user message again, replacing the previous reply
  @IsOptional()
  @IsBoolean()
  regenerate?: boolean;

  // "Create image" / "Create video" / "Create GIF" chosen in the composer: create one from the message, whatever its wording
  @IsOptional()
  @IsIn(['image', 'video', 'gif'])
  mode?: 'image' | 'video' | 'gif';

  // Style / shape the user picked in the "Create image" panel (Auto when absent)
  @IsOptional()
  @ValidateNested()
  @Type(() => ImageOptionsDto)
  imageOptions?: ImageOptionsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => VideoOptionsDto)
  videoOptions?: VideoOptionsDto;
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

  // "Create image" mode is on: improve the draft as a picture description
  @IsOptional()
  @IsIn(['image'])
  mode?: 'image';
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
