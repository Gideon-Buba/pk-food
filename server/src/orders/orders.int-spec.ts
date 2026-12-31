/**
 * Integration tests: run the real OrdersService against a real, migrated
 * Postgres. Only Flutterwave is stubbed. Run with `npm run test:int` and a
 * DATABASE_URL pointing at a throwaway database (CI starts one).
 */
import { ConflictException } from '@nestjs/common';
import { ItemStatus, MenuItem, OrderStatus, Role, User } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '../config/config.service';
import { SettingsService } from '../settings/settings.service';
import { FlutterwaveService } from '../payments/flutterwave.service';
import { NotificationsService } from '../notifications/notifications.service';
import { OrdersService } from './orders.service';

const RUN = `it${Date.now().toString(36)}`;
const DAY_MS = 24 * 60 * 60 * 1000;

describe('OrdersService (integration, real Postgres)', () => {
  const prisma = new PrismaService();
  const config = new ConfigService();
  const settings = new SettingsService(prisma, config);
  const flutterwave = { refund: jest.fn().mockResolvedValue(undefined) } as unknown as FlutterwaveService;
  const notifications = { notifyOrderStatus: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
  const orders = new OrdersService(prisma, settings, flutterwave, notifications);

  let staff: User;
  let vendorId: string;

  const orderDto = (menuItemId: string, quantity = 1) => ({
    items: [{ menuItemId, quantity }],
    floor: 'F3' as const,
    officeNumber: '301',
    phone: '08031234567',
  });

  const newItem = (onlineStock: number): Promise<MenuItem> =>
    prisma.menuItem.create({
      data: { name: `${RUN} item`, price: 1500, vendorId, onlineStock, totalStock: onlineStock },
    });

  const stockOf = async (id: string) => prisma.menuItem.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    await prisma.$connect();
    staff = await prisma.user.create({
      data: { email: `${RUN}@example.test`, role: Role.STAFF, emailVerified: true },
    });
    vendorId = (await prisma.vendor.create({ data: { name: `${RUN} vendor` } })).id;
  });

  afterAll(async () => {
    const orderIds = (await prisma.order.findMany({ where: { userId: staff.id }, select: { id: true } })).map((o) => o.id);
    await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.menuItem.deleteMany({ where: { vendorId } });
    await prisma.vendor.delete({ where: { id: vendorId } });
    await prisma.user.delete({ where: { id: staff.id } });
    await prisma.$disconnect();
  });

  it('never oversells: 12 concurrent orders for 3 portions → exactly 3 succeed', async () => {
    const item = await newItem(3);

    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => orders.createOrder(staff, orderDto(item.id))),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    const after = await stockOf(item.id);
    expect(after.onlineStock).toBe(0);
    expect(after.status).toBe(ItemStatus.OUT_OF_STOCK);
  });

  it("returns stock when today's order is cancelled, by staff or by an admin", async () => {
    const item = await newItem(5);
    const a = await orders.createOrder(staff, orderDto(item.id, 2));
    const b = await orders.createOrder(staff, orderDto(item.id, 3));
    expect((await stockOf(item.id)).onlineStock).toBe(0);

    await orders.cancelOrder(a.id, staff.id);
    expect((await stockOf(item.id)).onlineStock).toBe(2);
    expect((await stockOf(item.id)).status).toBe(ItemStatus.AVAILABLE);

    await orders.updateStatus(b.id, { status: OrderStatus.CANCELLED }, Role.ADMIN);
    expect((await stockOf(item.id)).onlineStock).toBe(5);
  });

  it("leaves today's stock alone when an order from an earlier day is cancelled", async () => {
    const item = await newItem(4);
    const order = await orders.createOrder(staff, orderDto(item.id, 2));
    await prisma.order.update({ where: { id: order.id }, data: { createdAt: new Date(Date.now() - 3 * DAY_MS) } });
    // The admin has since reset today's count.
    await prisma.menuItem.update({ where: { id: item.id }, data: { onlineStock: 10 } });

    expect(await orders.cancelUnpaid(order.id)).toBe(true);

    expect((await stockOf(item.id)).onlineStock).toBe(10);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(OrderStatus.CANCELLED);
  });

  it('applies a status change once when two people act at the same moment', async () => {
    const item = await newItem(1);
    const order = await orders.createOrder(staff, orderDto(item.id));
    await prisma.order.update({ where: { id: order.id }, data: { paid: true, status: OrderStatus.IN_TRANSIT } });

    const results = await Promise.allSettled([
      orders.updateStatus(order.id, { status: OrderStatus.DELIVERED }, Role.RUNNER),
      orders.updateStatus(order.id, { status: OrderStatus.DELIVERED }, Role.RUNNER),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictException);
    const delivered = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(delivered.deliveredAt).not.toBeNull();
    expect((await orders.getDeliveredToday()).map((o) => o.id)).toContain(order.id);
  });

  it('refunds and returns stock when an admin cancels a paid order', async () => {
    const item = await newItem(2);
    const order = await orders.createOrder(staff, orderDto(item.id));
    await prisma.order.update({
      where: { id: order.id },
      data: { paid: true, status: OrderStatus.CONFIRMED, paymentTransactionId: '424242' },
    });

    const result = await orders.updateStatus(order.id, { status: OrderStatus.CANCELLED }, Role.ADMIN);

    expect(flutterwave.refund).toHaveBeenCalledWith('424242');
    expect(result.refundStatus).toBe('REFUNDED');
    expect((await stockOf(item.id)).onlineStock).toBe(2);
  });
});
