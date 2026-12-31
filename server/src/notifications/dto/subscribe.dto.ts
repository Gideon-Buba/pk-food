import { IsString, IsUrl } from 'class-validator';

export class SubscribeDto {
  // Every real push service is public HTTPS; anything else would have the server calling odd addresses.
  @IsUrl({ protocols: ['https'], require_protocol: true })
  endpoint!: string;

  @IsString()
  p256dh!: string;

  @IsString()
  auth!: string;
}

export class UnsubscribeDto {
  @IsString()
  endpoint!: string;
}
