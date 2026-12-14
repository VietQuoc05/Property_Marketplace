import { IsBoolean, IsOptional } from 'class-validator';

export class UpdatePrivacySettingsDto {
  @IsOptional()
  @IsBoolean({ message: 'hidePhone phải là kiểu boolean' })
  hidePhone?: boolean;

  @IsOptional()
  @IsBoolean({ message: 'hideEmail phải là kiểu boolean' })
  hideEmail?: boolean;
}
