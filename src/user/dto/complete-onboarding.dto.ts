import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class CompleteOnboardingDto {
  @IsString()
  @IsNotEmpty({ message: 'Vui lòng nhập họ và tên.' })
  @MinLength(2, { message: 'Họ và tên phải có ít nhất 2 ký tự.' })
  @MaxLength(60, { message: 'Họ và tên không được vượt quá 60 ký tự.' })
  fullName!: string;

  @IsString()
  @IsNotEmpty({ message: 'Vui lòng chọn khu vực sinh sống.' })
  cityId!: string;
}
