import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '../config/config.service';
import { isWithinStoreHours } from './store-hours.util';

const SETTINGS_ID = 'singleton';

export interface AppSettings {
  packagingFee: number;
  /** The configured delivery amount, kept even while the fee is switched off. */
  deliveryFee: number;
  deliveryFeeEnabled: boolean;
  /** What a new order is actually charged for delivery: deliveryFee, or 0 when switched off. */
  deliveryFeeCharged: number;
  openTime: string;
  closeTime: string;
  isOpen: boolean;
}

interface SettingsRow {
  packagingFee: number;
  deliveryFee: number | null;
  deliveryFeeEnabled: boolean;
  openTime: string;
  closeTime: string;
}

// Outside production the store is always open, so local dev isn't blocked by real-world hours.
function serialize(row: SettingsRow, ignoreHours: boolean, envDeliveryFee: number): AppSettings {
  // Until an admin sets an amount, keep charging what the env has always charged.
  const deliveryFee = row.deliveryFee ?? envDeliveryFee;
  return {
    packagingFee: row.packagingFee,
    deliveryFee,
    deliveryFeeEnabled: row.deliveryFeeEnabled,
    deliveryFeeCharged: row.deliveryFeeEnabled ? deliveryFee : 0,
    openTime: row.openTime,
    closeTime: row.closeTime,
    isOpen: ignoreHours || isWithinStoreHours(row.openTime, row.closeTime),
  };
}

export interface UpdateSettingsInput {
  packagingFee?: number;
  deliveryFee?: number;
  deliveryFeeEnabled?: boolean;
  openTime?: string;
  closeTime?: string;
}

@Injectable()
export class SettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async get(): Promise<AppSettings> {
    const settings = await this.prisma.settings.upsert({
      where: { id: SETTINGS_ID },
      update: {},
      create: { id: SETTINGS_ID, packagingFee: this.config.packagingFee },
    });
    return serialize(settings, this.config.isDev, this.config.deliveryFee);
  }

  async isCurrentlyOpen(): Promise<boolean> {
    const { isOpen } = await this.get();
    return isOpen;
  }

  async update(input: UpdateSettingsInput): Promise<AppSettings> {
    const current = await this.prisma.settings.findUnique({ where: { id: SETTINGS_ID } });
    const settings = await this.prisma.settings.upsert({
      where: { id: SETTINGS_ID },
      update: {
        ...(input.packagingFee !== undefined && { packagingFee: input.packagingFee }),
        ...(input.deliveryFee !== undefined && { deliveryFee: input.deliveryFee }),
        ...(input.deliveryFeeEnabled !== undefined && { deliveryFeeEnabled: input.deliveryFeeEnabled }),
        ...(input.openTime !== undefined && { openTime: input.openTime }),
        ...(input.closeTime !== undefined && { closeTime: input.closeTime }),
      },
      create: {
        id: SETTINGS_ID,
        packagingFee: input.packagingFee ?? current?.packagingFee ?? this.config.packagingFee,
        deliveryFee: input.deliveryFee ?? current?.deliveryFee ?? null,
        deliveryFeeEnabled: input.deliveryFeeEnabled ?? current?.deliveryFeeEnabled ?? true,
        openTime: input.openTime ?? current?.openTime ?? '08:00',
        closeTime: input.closeTime ?? current?.closeTime ?? '20:00',
      },
    });
    return serialize(settings, this.config.isDev, this.config.deliveryFee);
  }
}
