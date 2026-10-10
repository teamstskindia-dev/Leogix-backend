import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class LoginDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.toLowerCase().trim() : value))
  @IsEmail({}, { message: 'Invalid email address' })
  @MaxLength(254)
  @IsNotEmpty({ message: 'Email is required' })
  email!: string;

  @IsString()
  @MaxLength(72)
  @IsNotEmpty({ message: 'Password is required' })
  password!: string;
}
