import { IsOptional, IsString, MaxLength } from 'class-validator';

export class CreateContactRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
