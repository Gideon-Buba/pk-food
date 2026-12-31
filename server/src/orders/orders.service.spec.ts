import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ItemStatus, OrderStatus, Role } from '@prisma/client';
import { OrdersService } from './orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { FlutterwaveService } from '../payments/flutterwave.service';
import { SettingsService } from '../settings/settings.service';
import { NotificationsService } from '../notifications/notifications.service';

// Build lightweight mock objects that match what the service code reads
function mockMenuItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-1',
    name: 'Jollof Rice',
    price: { toNumber: () => 1500 },
    status: ItemStatus.AVAILABLE,
    onlineStock: 10,
    totalStock: 10,
    vendorId: 'vendor-1',
    discountPercent: 0,
    ...overrides,
  };
}

function mockOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    userId: 'user-1',
    status: OrderStatus.PENDING,
    paid: false,
    floor: 'F3',
    officeNumber: '301',
    phone: '08000000000',
    deliveryFee: { toNumber: () => 300 },
    paymentRef: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [],
    user: { name: 'Alice', email: 'alice@nrs.gov.ng', floor: 'F3', officeNumber: '301' },
    ...overrides,
  };
}

function mockUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    email: 'alice@nrs.gov.ng',
    role: Role.STAFF,
    floor: 'F3',
    officeNumber: '301',
    ...overrides,
  };
}

describe('OrdersService', () => {
  let service: OrdersService;
  const flutterwave = { refund: jest.fn().mockResolvedValue(undefined) };
  const notifications = { notifyOrderStatus: jest.fn().mockResolvedValue(undefined) };
  let prisma: {
    $transaction: jest.Mock;
    order: Record<string, jest.Mock>;
    orderItem: Record<string, jest.Mock>;
    menuItem: Record<string, jest.Mock>;
    menuItemSide: Record<string, jest.Mock>;
  };

  const mockSettings = {
    get: jest.fn().mockResolvedValue({ packagingFee: 50, deliveryFee: 300, deliveryFeeEnabled: true, deliveryFeeCharged: 300, openTime: '08:00', closeTime: '20:00', isOpen: true }),
  };

  beforeEach(async () => {
    prisma = {
      $transaction: jest.fn(),
      order: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn(),
      },
      orderItem: { findMany: jest.fn() },
      menuItem: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      menuItemSide: { findMany: jest.fn().mockResolvedValue([]) },
    };

    // Default: $transaction calls the callback with the same mock (tx === prisma)
    prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prisma));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: PrismaService, useValue: prisma },
        { provide: FlutterwaveService, useValue: flutterwave },
        { provide: SettingsService, useValue: mockSettings },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();

    service = module.get(OrdersService);
  });

  afterEach(() => jest.clearAllMocks());

  // ── createOrder ───────────────────────────────────────────────────────────

  describe('createOrder', () => {
    const dto = {
    items: [{ menuItemId: 'item-1', quantity: 2 }],
    floor: 'F3' as never,
    officeNumber: '301',
    phone: '08000000000',
  };
    const actor = mockUser();

    it('throws BadRequestException when the store is closed', async () => {
      mockSettings.get.mockResolvedValueOnce({ packagingFee: 50, openTime: '08:00', closeTime: '20:00', isOpen: false });

      await expect(service.createOrder(actor as never, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when a menu item does not exist', async () => {
      prisma.menuItem.findMany.mockResolvedValue([]);

      await expect(service.createOrder(actor as never, dto)).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when an item is not AVAILABLE', async () => {
      prisma.menuItem.findMany.mockResolvedValue([
        mockMenuItem({ status: ItemStatus.OUT_OF_STOCK }),
      ]);

      await expect(service.createOrder(actor as never, dto)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when stock is insufficient', async () => {
      prisma.menuItem.findMany.mockResolvedValue([
        mockMenuItem({ onlineStock: 1 }), // only 1 in stock, ordering 2
      ]);
      // The guarded decrement (onlineStock >= 2) matches no row.
      prisma.menuItem.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.menuItem.findUnique.mockResolvedValue({ name: 'Jollof Rice' });

      await expect(
        service.createOrder(actor as never, { ...dto }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.order.create).not.toHaveBeenCalled();
    });

    it('decrements stock and creates the order', async () => {
      const item = mockMenuItem({ onlineStock: 5 });
      prisma.menuItem.findMany.mockResolvedValue([item]);
      prisma.order.create.mockResolvedValue(mockOrder());

      await service.createOrder(actor as never, dto);

      // Atomic: the stock check is part of the UPDATE, not a read-then-write.
      expect(prisma.menuItem.updateMany).toHaveBeenCalledWith({
        where: { id: 'item-1', status: ItemStatus.AVAILABLE, onlineStock: { gte: 2 } },
        data: { onlineStock: { decrement: 2 } },
      });
      expect(prisma.order.create).toHaveBeenCalled();
      const createArg = prisma.order.create.mock.calls[0][0] as { data: { reference: string } };
      expect(createArg.data.reference).toMatch(/^PK[0-9A-HJKMNP-TV-Z]{5}$/);
    });

    it('charges the delivery fee set by the admin', async () => {
      mockSettings.get.mockResolvedValueOnce({ packagingFee: 50, deliveryFee: 250, deliveryFeeEnabled: true, deliveryFeeCharged: 250, openTime: '08:00', closeTime: '20:00', isOpen: true });
      prisma.menuItem.findMany.mockResolvedValue([mockMenuItem()]);
      prisma.order.create.mockResolvedValue(mockOrder());

      await service.createOrder(actor as never, dto);

      expect(prisma.order.create.mock.calls[0][0]).toMatchObject({ data: { deliveryFee: 250 } });
    });

    it('charges no delivery fee while the admin has it switched off', async () => {
      mockSettings.get.mockResolvedValueOnce({ packagingFee: 50, deliveryFee: 300, deliveryFeeEnabled: false, deliveryFeeCharged: 0, openTime: '08:00', closeTime: '20:00', isOpen: true });
      prisma.menuItem.findMany.mockResolvedValue([mockMenuItem()]);
      prisma.order.create.mockResolvedValue(mockOrder());

      await service.createOrder(actor as never, dto);

      expect(prisma.order.create.mock.calls[0][0]).toMatchObject({ data: { deliveryFee: 0 } });
    });

    type CreatedItems = { data: { items: { create: { unitPrice: number; originalUnitPrice: number; discountPercent: number }[] } } };

    it('charges the full price and records no discount when the item has none', async () => {
      prisma.menuItem.findMany.mockResolvedValue([mockMenuItem({ discountPercent: 0 })]);
      prisma.order.create.mockResolvedValue(mockOrder());

      await service.createOrder(actor as never, dto);

      const line = (prisma.order.create.mock.calls[0][0] as CreatedItems).data.items.create[0];
      expect(line).toMatchObject({ unitPrice: 1500, originalUnitPrice: 1500, discountPercent: 0 });
    });

    it("charges the item's discounted price and records the original price and %", async () => {
      prisma.menuItem.findMany.mockResolvedValue([mockMenuItem({ discountPercent: 15 })]);
      prisma.order.create.mockResolvedValue(mockOrder());

      await service.createOrder(actor as never, dto);

      const line = (prisma.order.create.mock.calls[0][0] as CreatedItems).data.items.create[0];
      expect(line).toMatchObject({ unitPrice: 1275, originalUnitPrice: 1500, discountPercent: 15 }); // 1500 - 15%
    });

    it('flips items with no stock left to OUT_OF_STOCK', async () => {
      prisma.menuItem.findMany.mockResolvedValue([mockMenuItem({ onlineStock: 2 })]);
      prisma.order.create.mockResolvedValue(mockOrder());

      await service.createOrder(actor as never, dto); // ordering 2, stock is 2

      expect(prisma.menuItem.updateMany).toHaveBeenCalledWith({
        where: { id: 'item-1', onlineStock: { lte: 0 }, status: ItemStatus.AVAILABLE },
        data: { status: ItemStatus.OUT_OF_STOCK },
      });
    });

    it('reserves the combined quantity when the same dish appears on two lines', async () => {
      prisma.menuItem.findMany.mockResolvedValue([mockMenuItem()]);
      prisma.order.create.mockResolvedValue(mockOrder());

      await service.createOrder(actor as never, {
        ...dto,
        items: [{ menuItemId: 'item-1', quantity: 2 }, { menuItemId: 'item-1', quantity: 3 }],
      });

      expect(prisma.menuItem.updateMany).toHaveBeenCalledWith({
        where: { id: 'item-1', status: ItemStatus.AVAILABLE, onlineStock: { gte: 5 } },
        data: { onlineStock: { decrement: 5 } },
      });
    });
  });

  // ── updateStatus (FSM transitions) ───────────────────────────────────────

  describe('updateStatus', () => {
    it('throws NotFoundException for a missing order', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(
        service.updateStatus('order-x', { status: OrderStatus.CONFIRMED }, Role.ADMIN),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException for a terminal order (DELIVERED)', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ status: OrderStatus.DELIVERED }));
      await expect(
        service.updateStatus('order-1', { status: OrderStatus.CONFIRMED }, Role.ADMIN),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException for an invalid transition (PENDING → READY)', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ status: OrderStatus.PENDING }));
      await expect(
        service.updateStatus('order-1', { status: OrderStatus.READY }, Role.ADMIN),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws ForbiddenException when a RUNNER tries to set CONFIRMED', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ status: OrderStatus.PENDING }));
      await expect(
        service.updateStatus('order-1', { status: OrderStatus.CONFIRMED }, Role.RUNNER),
      ).rejects.toThrow(ForbiddenException);
    });

    it('allows RUNNER to set IN_TRANSIT → DELIVERED', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ status: OrderStatus.IN_TRANSIT }));
      prisma.order.findUniqueOrThrow.mockResolvedValue(mockOrder({ status: OrderStatus.DELIVERED }));

      await service.updateStatus('order-1', { status: OrderStatus.DELIVERED }, Role.RUNNER);

      expect(prisma.order.updateMany).toHaveBeenCalledWith({
        where: { id: 'order-1', status: OrderStatus.IN_TRANSIT },
        data: { status: OrderStatus.DELIVERED, deliveredAt: expect.any(Date) },
      });
      expect(notifications.notifyOrderStatus).toHaveBeenCalledWith('order-1', OrderStatus.DELIVERED);
    });

    it('rejects a transition someone else already applied', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ status: OrderStatus.IN_TRANSIT }));
      prisma.order.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        service.updateStatus('order-1', { status: OrderStatus.DELIVERED }, Role.RUNNER),
      ).rejects.toThrow(ConflictException);
      expect(notifications.notifyOrderStatus).not.toHaveBeenCalled();
    });

    it("does not return stock when an admin cancels an order from an earlier day", async () => {
      const old = mockOrder({ status: OrderStatus.CONFIRMED, createdAt: new Date('2026-09-24T12:00:00Z') });
      prisma.order.findUnique.mockResolvedValue(old);
      prisma.order.findUniqueOrThrow.mockResolvedValue({ ...old, status: OrderStatus.CANCELLED });

      await service.updateStatus('order-1', { status: OrderStatus.CANCELLED }, Role.ADMIN);

      expect(prisma.menuItem.updateMany).not.toHaveBeenCalled();
    });

    it('returns stock when an admin cancels an unpaid order', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ status: OrderStatus.CONFIRMED }));
      prisma.orderItem.findMany.mockResolvedValue([{ menuItemId: 'item-1', quantity: 3 }]);
      prisma.order.findUniqueOrThrow.mockResolvedValue(mockOrder({ status: OrderStatus.CANCELLED }));

      await service.updateStatus('order-1', { status: OrderStatus.CANCELLED }, Role.ADMIN);

      expect(prisma.menuItem.updateMany).toHaveBeenCalledWith({
        where: { id: 'item-1' },
        data: { onlineStock: { increment: 3 } },
      });
      expect(flutterwave.refund).not.toHaveBeenCalled();
    });

    it('returns stock and refunds when an admin cancels a paid order', async () => {
      const paid = mockOrder({ status: OrderStatus.PREPARING, paid: true, paymentTransactionId: '987' });
      prisma.order.findUnique
        .mockResolvedValueOnce(paid)
        .mockResolvedValueOnce({ ...paid, status: OrderStatus.CANCELLED, refundStatus: 'PENDING' });
      prisma.orderItem.findMany.mockResolvedValue([{ menuItemId: 'item-1', quantity: 1 }]);
      prisma.order.findUniqueOrThrow.mockResolvedValue({ ...paid, status: OrderStatus.CANCELLED });
      prisma.order.update.mockResolvedValue({ ...paid, status: OrderStatus.CANCELLED, refundStatus: 'REFUNDED' });

      const result = await service.updateStatus('order-1', { status: OrderStatus.CANCELLED }, Role.ADMIN);

      expect(prisma.order.updateMany).toHaveBeenCalledWith({
        where: { id: 'order-1', status: OrderStatus.PREPARING },
        data: { status: OrderStatus.CANCELLED, cancelledAt: expect.any(Date), refundStatus: 'PENDING' },
      });
      expect(prisma.menuItem.updateMany).toHaveBeenCalledWith({
        where: { id: 'item-1' },
        data: { onlineStock: { increment: 1 } },
      });
      expect(flutterwave.refund).toHaveBeenCalledWith('987');
      expect(result.refundStatus).toBe('REFUNDED');
    });

    it('records a failed refund instead of throwing', async () => {
      const cancelled = mockOrder({ status: OrderStatus.CANCELLED, paid: true, paymentTransactionId: '987', refundStatus: 'FAILED' });
      prisma.order.findUnique.mockResolvedValue(cancelled);
      flutterwave.refund.mockRejectedValueOnce(new Error('Insufficient balance'));
      prisma.order.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...cancelled, ...data }));

      const result = await service.refundOrder('order-1');

      expect(result.refundStatus).toBe('FAILED');
      expect(result.refundNote).toBe('Insufficient balance');
    });

    it('allows ADMIN to advance through valid transitions', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ status: OrderStatus.CONFIRMED }));
      prisma.order.findUniqueOrThrow.mockResolvedValue(mockOrder({ status: OrderStatus.PREPARING }));

      await service.updateStatus('order-1', { status: OrderStatus.PREPARING }, Role.ADMIN);

      expect(prisma.order.updateMany).toHaveBeenCalledWith({
        where: { id: 'order-1', status: OrderStatus.CONFIRMED },
        data: { status: OrderStatus.PREPARING },
      });
    });
  });

  // ── cancelOrder ───────────────────────────────────────────────────────────

  describe('cancelOrder', () => {
    it('throws NotFoundException for a missing order', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.cancelOrder('x', 'user-1')).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when the order belongs to a different user', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ userId: 'user-2' }));
      await expect(service.cancelOrder('order-1', 'user-1')).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException for a paid order', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ paid: true }));
      await expect(service.cancelOrder('order-1', 'user-1')).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when order is not PENDING', async () => {
      prisma.order.findUnique.mockResolvedValue(
        mockOrder({ status: OrderStatus.CONFIRMED }),
      );
      await expect(service.cancelOrder('order-1', 'user-1')).rejects.toThrow(BadRequestException);
    });

    it('restores stock and cancels a PENDING unpaid order', async () => {
      prisma.order.findUnique.mockResolvedValue(
        mockOrder({ items: [{ menuItemId: 'item-1', quantity: 3 }] }),
      );
      prisma.orderItem.findMany.mockResolvedValue([{ menuItemId: 'item-1', quantity: 3 }]);
      prisma.order.findUniqueOrThrow.mockResolvedValue(mockOrder({ status: OrderStatus.CANCELLED }));

      await service.cancelOrder('order-1', 'user-1');

      expect(prisma.order.updateMany).toHaveBeenCalledWith({
        where: { id: 'order-1', status: OrderStatus.PENDING, paid: false },
        data: { status: OrderStatus.CANCELLED, cancelledAt: expect.any(Date) },
      });
      expect(prisma.menuItem.updateMany).toHaveBeenCalledWith({
        where: { id: 'item-1' },
        data: { onlineStock: { increment: 3 } },
      });
      expect(prisma.menuItem.updateMany).toHaveBeenCalledWith({
        where: { id: 'item-1', status: ItemStatus.OUT_OF_STOCK, onlineStock: { gt: 0 } },
        data: { status: ItemStatus.AVAILABLE },
      });
    });

    it("cancels an order from an earlier day without touching today's stock", async () => {
      const lastWeek = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      prisma.order.findUnique.mockResolvedValue(mockOrder({ createdAt: lastWeek }));
      prisma.order.findUniqueOrThrow.mockResolvedValue(mockOrder({ createdAt: lastWeek, status: OrderStatus.CANCELLED }));
      prisma.orderItem.findMany.mockResolvedValue([{ menuItemId: 'item-1', quantity: 3 }]);

      await service.cancelOrder('order-1', 'user-1');

      expect(prisma.order.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: OrderStatus.CANCELLED }) }),
      );
      expect(prisma.menuItem.updateMany).not.toHaveBeenCalled();
    });

    it('restoreStock uses the Lagos day, not the server clock', async () => {
      // 23:30 UTC on the 12th is 00:30 on the 13th in Lagos — a new store day.
      const now = new Date('2026-12-12T23:30:00Z');
      prisma.orderItem.findMany.mockResolvedValue([{ menuItemId: 'item-1', quantity: 1 }]);

      prisma.order.findUniqueOrThrow.mockResolvedValueOnce({ createdAt: new Date('2026-12-12T22:59:00Z'), reference: 'A' }); // 23:59 Lagos, 12th
      await expect(service.restoreStock('order-1', prisma as never, now)).resolves.toBe(false);

      prisma.order.findUniqueOrThrow.mockResolvedValueOnce({ createdAt: new Date('2026-12-12T23:01:00Z'), reference: 'B' }); // 00:01 Lagos, 13th
      await expect(service.restoreStock('order-1', prisma as never, now)).resolves.toBe(true);
    });

    it('does not return stock if the order was paid in the meantime', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder());
      prisma.order.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.cancelOrder('order-1', 'user-1')).rejects.toThrow(ConflictException);
      expect(prisma.menuItem.updateMany).not.toHaveBeenCalled();
    });
  });

  // ── findAll / findOne ─────────────────────────────────────────────────────

  describe('findOne', () => {
    it('throws NotFoundException for a missing order', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await expect(service.findOne('x', mockUser() as never)).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when STAFF requests another user\'s order', async () => {
      prisma.order.findUnique.mockResolvedValue(mockOrder({ userId: 'user-2' }));
      await expect(
        service.findOne('order-1', mockUser({ id: 'user-1' }) as never),
      ).rejects.toThrow(ForbiddenException);
    });
  });
});
