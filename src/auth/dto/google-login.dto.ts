import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class GoogleLoginDto {
  // The ID token ("credential") returned by Google Identity Services on the frontend
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  credential!: string;
}
