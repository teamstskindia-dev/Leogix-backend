import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const lowerTrim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.toLowerCase().trim() : value);

export class ForgotPasswordDto {
  @Transform(lowerTrim)
  @IsEmail({}, { message: 'Invalid email address' })
  @MaxLength(254)
  email!: string;
}

export class ResetPasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  token!: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters long' })
  @MaxLength(72, { message: 'Password must be at most 72 characters long' })
  password!: string;
}

export class TokenDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  token!: string;
}

export class DeleteAccountDto {
  // The user must type DELETE in the UI
  @IsString()
  @MaxLength(20)
  confirmation!: string;
}

export class VerifySignupDto {
  @Transform(lowerTrim)
  @IsEmail({}, { message: 'Invalid email address' })
  @MaxLength(254)
  email!: string;

  @IsString()
  @Matches(/^\s*\d{6}\s*$/, { message: 'Enter the 6-digit code from your email' })
  code!: string;
}

export class ResendSignupDto {
  @Transform(lowerTrim)
  @IsEmail({}, { message: 'Invalid email address' })
  @MaxLength(254)
  email!: string;
}
