import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PaymentsService, orderIdFromTxRef } from './payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '../config/config.service';
import { OrdersService } from '../orders/orders.service';
import { NotificationsService } from '../notifications/notifications.service';
import { FlutterwaveService, FlutterwaveTransaction } from './flutterwave.service';

const TEST_SECRET_HASH = 'my-flw-secret-hash';

const dec = (n: number) => ({ toNumber: () => n });

// 2 × ₦1,500 + ₦300 delivery = ₦3,300
function mockOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order1',
    reference: 'PK7BN2',
    userId: 'user-1',
    paid: false,
    paymentRef: 'order1_abc',
    paymentTransactionId: null as string | null,
    paymentMethod: 'FLUTTERWAVE',
    status: 'PENDING',
    deliveryFee: dec(300),
    packagingFee: dec(0),
    createdAt: new Date('2026-12-13T10:00:00Z'),
    items: [{ menuItemId: 'item-1', unitPrice: dec(1500), quantity: 2, sides: [] as { price: ReturnType<typeof dec> }[] }],
    user: { email: 'alice@nrs.gov.ng', name: 'Alice' },
    ...overrides,
  };
}

function tx(overrides: Partial<FlutterwaveTransaction> = {}): FlutterwaveTransaction {
  return { id: 12345, tx_ref: 'order1_abc', status: 'successful', amount: 3300, currency: 'NGN', ...overrides };
}

describe('PaymentsService', () => {
  let service: PaymentsService;
  let prismaOrder: Record<string, jest.Mock>;
  let orders: { restoreStock: jest.Mock; reserveStock: jest.Mock; cancelUnpaid: jest.Mock; refundOrder: jest.Mock };
  let notifications: { notifyNewOrder: jest.Mock; notifyOrderStatus: jest.Mock };
  let flutterwave: Record<keyof FlutterwaveService, jest.Mock>;

  const mockConfig = {
    flutterwaveSecretHash: TEST_SECRET_HASH,
    appUrl: 'http://localhost:5173',
    pendingOrderTtlMinutes: 30,
  };

  beforeEach(async () => {
    prismaOrder = {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    orders = {
      restoreStock: jest.fn().mockResolvedValue(undefined),
      reserveStock: jest.fn().mockResolvedValue(undefined),
      cancelUnpaid: jest.fn().mockResolvedValue(true),
      refundOrder: jest.fn().mockResolvedValue({ refundStatus: 'REFUNDED' }),
    };
    notifications = {
      notifyNewOrder: jest.fn().mockResolvedValue(undefined),
      notifyOrderStatus: jest.fn().mockResolvedValue(undefined),
    };
    flutterwave = {
      initialize: jest.fn().mockResolvedValue('https://checkout.flutterwave.com/v3/hosted/pay/abc'),
      verify: jest.fn(),
      verifyByReference: jest.fn(),
      refund: jest.fn().mockResolvedValue(undefined),
    };

    const mockPrisma = {
      order: prismaOrder,
      $transaction: jest.fn().mockImplementation(async (fn: (db: unknown) => unknown) => fn(mockPrisma)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ConfigService, useValue: mockConfig },
        { provide: OrdersService, useValue: orders },
        { provide: NotificationsService, useValue: notifications },
        { provide: FlutterwaveService, useValue: flutterwave },
      ],
    }).compile();

    service = module.get(PaymentsService);
  });

  afterEach(() => jest.clearAllMocks());

  it('reads the order id from new and legacy tx_refs', () => {
    expect(orderIdFromTxRef('order1_lx9k2')).toBe('order1');
    expect(orderIdFromTxRef('order1')).toBe('order1');
  });

  // ── verifyWebhookSignature ────────────────────────────────────────────────

  describe('verifyWebhookSignature', () => {
    it('passes when the hash matches the configured secret', () => {
      expect(() => service.verifyWebhookSignature(TEST_SECRET_HASH)).not.toThrow();
    });

    it('throws UnauthorizedException for a wrong or missing hash', () => {
      expect(() => service.verifyWebhookSignature('wrong-hash')).toThrow(UnauthorizedException);
      expect(() => service.verifyWebhookSignature(undefined)).toThrow(UnauthorizedException);
    });
  });

  // ── handleWebhookEvent ────────────────────────────────────────────────────

  describe('handleWebhookEvent', () => {
    const event = {
      event: 'charge.completed',
      data: { id: 12345, tx_ref: 'order1_abc', status: 'successful', amount: 3300, currency: 'NGN' },
    };

    it('confirms the order once and notifies staff', async () => {
      flutterwave.verify.mockResolvedValue(tx());
      prismaOrder.findUnique.mockResolvedValue(mockOrder());

      await service.handleWebhookEvent(event);

      expect(prismaOrder.updateMany).toHaveBeenCalledWith({
        where: { id: 'order1', paid: false, status: 'PENDING' },
        data: expect.objectContaining({ paid: true, status: 'CONFIRMED', paymentTransactionId: '12345' }),
      });
      expect(notifications.notifyNewOrder).toHaveBeenCalledWith('order1');
      expect(notifications.notifyOrderStatus).toHaveBeenCalledWith('order1', 'CONFIRMED');
    });

    it('does not notify twice when verify already confirmed it', async () => {
      flutterwave.verify.mockResolvedValue(tx());
      prismaOrder.findUnique.mockResolvedValue(mockOrder());
      prismaOrder.updateMany.mockResolvedValueOnce({ count: 0 });
      prismaOrder.findUniqueOrThrow.mockResolvedValue(mockOrder({ paid: true }));

      await service.handleWebhookEvent(event);

      expect(notifications.notifyNewOrder).not.toHaveBeenCalled();
    });

    it('ignores unknown webhook events', async () => {
      await service.handleWebhookEvent({ ...event, event: 'transfer.completed' });
      expect(flutterwave.verify).not.toHaveBeenCalled();
    });

    it('ignores a body whose tx_ref does not match what Flutterwave verifies', async () => {
      flutterwave.verify.mockResolvedValue(tx({ tx_ref: 'someone-else_x' }));
      await service.handleWebhookEvent(event);
      expect(prismaOrder.updateMany).not.toHaveBeenCalled();
    });
  });

  // ── amount checks ─────────────────────────────────────────────────────────

  describe('amount and currency checks', () => {
    it('does not confirm an underpaid order; cancels and refunds it instead', async () => {
      flutterwave.verify.mockResolvedValue(tx({ amount: 100 }));
      prismaOrder.findUnique.mockResolvedValue(mockOrder());

      const result = await service.verifyPayment('12345', 'user-1');

      expect(result).toEqual({ paid: false, status: 'amount_mismatch' });
      expect(prismaOrder.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'CONFIRMED' }) }),
      );
      expect(orders.restoreStock).toHaveBeenCalledWith('order1', expect.anything());
      expect(orders.refundOrder).toHaveBeenCalledWith('order1');
      expect(notifications.notifyNewOrder).not.toHaveBeenCalled();
    });

    it('does not confirm a payment in the wrong currency', async () => {
      flutterwave.verify.mockResolvedValue(tx({ currency: 'USD' }));
      prismaOrder.findUnique.mockResolvedValue(mockOrder());

      const result = await service.verifyPayment('12345', 'user-1');

      expect(result.paid).toBe(false);
      expect(notifications.notifyNewOrder).not.toHaveBeenCalled();
    });

    it('counts sides and packaging in the expected amount', async () => {
      // (1500 + 200 side) × 2 + 300 delivery + 100 packaging = 3800
      const order = mockOrder({
        packagingFee: dec(100),
        items: [{ menuItemId: 'item-1', unitPrice: dec(1500), quantity: 2, sides: [{ price: dec(200) }] }],
      });
      prismaOrder.findUnique.mockResolvedValue(order);

      flutterwave.verify.mockResolvedValue(tx({ amount: 3300 }));
      expect((await service.verifyPayment('12345', 'user-1')).paid).toBe(false);

      jest.clearAllMocks();
      prismaOrder.updateMany.mockResolvedValue({ count: 1 });
      prismaOrder.findUnique.mockResolvedValue(order);
      flutterwave.verify.mockResolvedValue(tx({ amount: 3800 }));
      expect((await service.verifyPayment('12345', 'user-1')).paid).toBe(true);
    });
  });

  // ── late and duplicate payments ───────────────────────────────────────────

  describe('payments for orders that were already settled', () => {
    it('revives an expired order when the food is still in stock', async () => {
      flutterwave.verify.mockResolvedValue(tx());
      prismaOrder.findUnique.mockResolvedValue(mockOrder({ status: 'CANCELLED' }));
      prismaOrder.updateMany
        .mockResolvedValueOnce({ count: 0 }) // not PENDING any more
        .mockResolvedValueOnce({ count: 1 }); // revived
      prismaOrder.findUniqueOrThrow.mockResolvedValue(mockOrder({ status: 'CANCELLED' }));

      const result = await service.verifyPayment('12345', 'user-1');

      expect(orders.reserveStock).toHaveBeenCalled();
      expect(result).toEqual({ paid: true, status: 'successful' });
      expect(notifications.notifyNewOrder).toHaveBeenCalledWith('order1');
      expect(notifications.notifyOrderStatus).toHaveBeenCalledWith('order1', 'CONFIRMED');
    });

    it('refunds a late payment when the food has sold out', async () => {
      flutterwave.verify.mockResolvedValue(tx());
      prismaOrder.findUnique.mockResolvedValue(mockOrder({ status: 'CANCELLED' }));
      prismaOrder.updateMany
        .mockResolvedValueOnce({ count: 0 }) // confirm: not PENDING any more
        .mockResolvedValueOnce({ count: 0 }) // refund path: not PENDING, so no second stock return
        .mockResolvedValueOnce({ count: 1 }); // record the payment
      prismaOrder.findUniqueOrThrow.mockResolvedValue(mockOrder({ status: 'CANCELLED' }));
      orders.reserveStock.mockRejectedValueOnce(new BadRequestException('sold out'));

      const result = await service.verifyPayment('12345', 'user-1');

      expect(result).toEqual({ paid: false, status: 'refunded' });
      expect(orders.refundOrder).toHaveBeenCalledWith('order1');
      // Order was already cancelled, so its stock was already returned once.
      expect(orders.restoreStock).not.toHaveBeenCalled();
    });

    it('refunds a second charge on an order that is already paid', async () => {
      flutterwave.verify.mockResolvedValue(tx({ id: 999 }));
      prismaOrder.findUnique.mockResolvedValue(mockOrder({ paid: true, paymentTransactionId: '12345' }));

      await service.verifyPayment('999', 'user-1');

      expect(flutterwave.refund).toHaveBeenCalledWith('999');
    });
  });

  // ── initializePayment ─────────────────────────────────────────────────────

  describe('initializePayment', () => {
    it('throws NotFoundException when order does not exist', async () => {
      prismaOrder.findUnique.mockResolvedValue(null);
      await expect(service.initializePayment('user-1', { orderId: 'x' })).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when order belongs to a different user', async () => {
      prismaOrder.findUnique.mockResolvedValue(mockOrder({ userId: 'user-2' }));
      await expect(service.initializePayment('user-1', { orderId: 'order1' })).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException for an already-paid order', async () => {
      prismaOrder.findUnique.mockResolvedValue(mockOrder({ paid: true }));
      await expect(service.initializePayment('user-1', { orderId: 'order1' })).rejects.toThrow(BadRequestException);
    });

    it('refuses to take payment for an expired order', async () => {
      prismaOrder.findUnique.mockResolvedValue(mockOrder({ status: 'CANCELLED' }));
      await expect(service.initializePayment('user-1', { orderId: 'order1' })).rejects.toThrow(BadRequestException);
      expect(flutterwave.initialize).not.toHaveBeenCalled();
    });

    it('uses a fresh tx_ref per attempt and charges the full total', async () => {
      prismaOrder.findUnique.mockResolvedValue(mockOrder());

      const result = await service.initializePayment('user-1', { orderId: 'order1' });

      expect(result.link).toBe('https://checkout.flutterwave.com/v3/hosted/pay/abc');
      const input = flutterwave.initialize.mock.calls[0][0] as { txRef: string; amount: number };
      expect(input.txRef).toMatch(/^order1_[0-9a-z]+$/);
      expect(input.amount).toBe(3300);
      expect(prismaOrder.update).toHaveBeenCalledWith({ where: { id: 'order1' }, data: { paymentRef: input.txRef } });
    });
  });

  // ── verifyPayment ─────────────────────────────────────────────────────────

  describe('verifyPayment', () => {
    it('throws NotFoundException when Flutterwave returns no data', async () => {
      flutterwave.verify.mockResolvedValue(null);
      await expect(service.verifyPayment('12345', 'user-1')).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when order belongs to a different user', async () => {
      flutterwave.verify.mockResolvedValue(tx());
      prismaOrder.findUnique.mockResolvedValue(mockOrder({ userId: 'user-2' }));
      await expect(service.verifyPayment('12345', 'user-1')).rejects.toThrow(ForbiddenException);
    });

    it('cancels the order when the latest attempt failed', async () => {
      flutterwave.verify.mockResolvedValue(tx({ status: 'failed' }));
      prismaOrder.findUnique.mockResolvedValue(mockOrder());

      const result = await service.verifyPayment('12345', 'user-1');

      expect(result).toEqual({ paid: false, status: 'failed' });
      expect(orders.cancelUnpaid).toHaveBeenCalledWith('order1');
    });

    it('ignores a failure from an older attempt', async () => {
      flutterwave.verify.mockResolvedValue(tx({ status: 'failed', tx_ref: 'order1_old' }));
      prismaOrder.findUnique.mockResolvedValue(mockOrder({ paymentRef: 'order1_new' }));

      await service.verifyPayment('12345', 'user-1');

      expect(orders.cancelUnpaid).not.toHaveBeenCalled();
    });
  });

  // ── expireStaleOrders ─────────────────────────────────────────────────────

  describe('expireStaleOrders', () => {
    const now = new Date('2026-12-13T11:00:00Z'); // order is 60 min old, TTL 30

    it('cancels an abandoned order that Flutterwave has no payment for', async () => {
      prismaOrder.findMany.mockResolvedValue([mockOrder()]);
      flutterwave.verifyByReference.mockResolvedValue(null);

      const result = await service.expireStaleOrders(now);

      expect(result).toEqual({ confirmed: 0, cancelled: 1 });
      expect(orders.cancelUnpaid).toHaveBeenCalledWith('order1');
      expect(prismaOrder.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: 'PENDING', paid: false, createdAt: { lt: new Date('2026-12-13T10:30:00Z') } }),
        }),
      );
    });

    it('confirms an order whose webhook went missing instead of cancelling it', async () => {
      prismaOrder.findMany.mockResolvedValue([mockOrder()]);
      flutterwave.verifyByReference.mockResolvedValue(tx());

      const result = await service.expireStaleOrders(now);

      expect(result).toEqual({ confirmed: 1, cancelled: 0 });
      expect(orders.cancelUnpaid).not.toHaveBeenCalled();
    });

    it('leaves an order alone when Flutterwave cannot be reached', async () => {
      prismaOrder.findMany.mockResolvedValue([mockOrder()]);
      flutterwave.verifyByReference.mockRejectedValue(new Error('ECONNRESET'));

      const result = await service.expireStaleOrders(now);

      expect(result).toEqual({ confirmed: 0, cancelled: 0 });
      expect(orders.cancelUnpaid).not.toHaveBeenCalled();
    });

    it('gives a still-pending transfer more time', async () => {
      prismaOrder.findMany.mockResolvedValue([mockOrder()]);
      flutterwave.verifyByReference.mockResolvedValue(tx({ status: 'pending' }));

      await service.expireStaleOrders(now);

      expect(orders.cancelUnpaid).not.toHaveBeenCalled();
    });
  });
});
