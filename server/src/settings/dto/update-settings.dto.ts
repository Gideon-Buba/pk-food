import { IsBoolean, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export class UpdateSettingsDto {
  @IsInt()
  @Min(0)
  @IsOptional()
  packagingFee?: number;

  @IsInt({ message: 'Delivery fee must be a whole number of naira' })
  @Min(0, { message: 'Delivery fee cannot be negative' })
  @Max(100000, { message: 'Delivery fee looks too high — max ₦100,000' })
  @IsOptional()
  deliveryFee?: number;

  @IsBoolean()
  @IsOptional()
  deliveryFeeEnabled?: boolean;

  @IsString()
  @Matches(TIME_PATTERN, { message: 'openTime must be in HH:mm 24h format' })
  @IsOptional()
  openTime?: string;

  @IsString()
  @Matches(TIME_PATTERN, { message: 'closeTime must be in HH:mm 24h format' })
  @IsOptional()
  closeTime?: string;
}
