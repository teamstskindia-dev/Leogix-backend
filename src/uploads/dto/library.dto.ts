import { IsIn, IsISO8601, IsOptional } from 'class-validator';
import type { LibraryKind } from '../attachments.service.js';

export class LibraryQueryDto {
  // createdAt of the last item already shown (the next page starts after it)
  @IsOptional()
  @IsISO8601()
  before?: string;

  @IsOptional()
  @IsIn(['image', 'gif', 'video'])
  kind?: LibraryKind;
}
