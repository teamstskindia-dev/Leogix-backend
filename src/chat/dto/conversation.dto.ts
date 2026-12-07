import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf } from 'class-validator';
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
export class UpdateConversationDto extends CreateConversationDto {
  // true = pin to the top of the sidebar, false = unpin
  @IsOptional()
  @IsBoolean()
  pinned?: boolean;

  // Move the chat into one of the user's projects; null takes it out of its project
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  projectId?: string | null;
}

export const FEEDBACK_RATINGS = ['up', 'down'] as const;
export type FeedbackRating = (typeof FEEDBACK_RATINGS)[number];

// Thumbs up / down on a reply; null takes it back
export class MessageFeedbackDto {
  @IsIn([...FEEDBACK_RATINGS, null], { message: 'rating must be "up", "down" or null' })
  rating!: FeedbackRating | null;
}

export class SearchConversationsDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  q!: string;

  // Only chats active in the last N days
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(3650)
  days?: number;
}

// Opening a chat: its latest messages, or the page before an already shown message
export class ConversationPageDto {
  @IsOptional()
  @IsUUID()
  before?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
