import { SettingsService } from './settings.service';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '../config/config.service';

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'singleton',
  packagingFee: 50,
  deliveryFee: null as number | null,
  deliveryFeeEnabled: true,
  openTime: '08:00',
  closeTime: '20:00',
  updatedAt: new Date(),
  ...overrides,
});

describe('SettingsService delivery fee', () => {
  const settings = { upsert: jest.fn(), findUnique: jest.fn() };
  const service = new SettingsService(
    { settings } as unknown as PrismaService,
    { isDev: true, deliveryFee: 300, packagingFee: 50 } as ConfigService,
  );

  afterEach(() => jest.resetAllMocks());

  it('keeps charging the DELIVERY_FEE env value until an admin sets one', async () => {
    settings.upsert.mockResolvedValue(row());
    await expect(service.get()).resolves.toMatchObject({ deliveryFee: 300, deliveryFeeEnabled: true, deliveryFeeCharged: 300 });
  });

  it('uses the amount the admin set', async () => {
    settings.upsert.mockResolvedValue(row({ deliveryFee: 200 }));
    await expect(service.get()).resolves.toMatchObject({ deliveryFee: 200, deliveryFeeCharged: 200 });
  });

  it('charges nothing while switched off, but remembers the amount', async () => {
    settings.upsert.mockResolvedValue(row({ deliveryFee: 200, deliveryFeeEnabled: false }));
    await expect(service.get()).resolves.toMatchObject({ deliveryFee: 200, deliveryFeeEnabled: false, deliveryFeeCharged: 0 });
  });

  it('saves only the fields that were sent', async () => {
    settings.findUnique.mockResolvedValue(row({ deliveryFee: 200 }));
    settings.upsert.mockResolvedValue(row({ deliveryFee: 200, deliveryFeeEnabled: false }));

    await service.update({ deliveryFeeEnabled: false });

    expect(settings.upsert.mock.calls[0][0].update).toEqual({ deliveryFeeEnabled: false });
  });
});
