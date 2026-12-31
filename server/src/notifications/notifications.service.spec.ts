import { Floor, OrderStatus, RefundStatus, Role } from '@prisma/client';
import { NotificationsService, customerMessage } from './notifications.service';
import { PushService } from './push.service';
import { TelegramService } from './telegram.service';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '../config/config.service';

const order = {
  id: 'order1',
  userId: 'user1',
  reference: 'PK-7F3K',
  floor: Floor.F5,
  officeNumber: 'B',
  paid: true,
  refundStatus: RefundStatus.NONE,
};

describe('customerMessage', () => {
  it('says which floor and wing the food is going to', () => {
    expect(customerMessage(order, OrderStatus.IN_TRANSIT)?.body).toContain('Floor 5, Wing B');
    expect(customerMessage({ ...order, floor: Floor.GF }, OrderStatus.DELIVERED)?.body).toContain('Ground floor, Wing B');
  });

  it('only says money is on its way back when the refund went through', () => {
    const refunded = customerMessage({ ...order, refundStatus: RefundStatus.REFUNDED }, OrderStatus.CANCELLED);
    const failed = customerMessage({ ...order, refundStatus: RefundStatus.FAILED }, OrderStatus.CANCELLED);
    const unpaid = customerMessage({ ...order, paid: false }, OrderStatus.CANCELLED);
    expect(refunded?.body).toContain('being returned');
    expect(failed?.body).toContain('arranging the refund');
    expect(unpaid?.body).toContain("weren't charged");
  });

  it('only says an order is paid when it is', () => {
    expect(customerMessage(order, OrderStatus.CONFIRMED)?.body).toContain('is paid');
    expect(customerMessage({ ...order, paid: false }, OrderStatus.CONFIRMED)?.body).not.toContain('paid');
  });

  it('stays quiet about steps the customer does not need', () => {
    expect(customerMessage(order, OrderStatus.READY)).toBeNull();
    expect(customerMessage(order, OrderStatus.PENDING)).toBeNull();
  });
});

describe('NotificationsService.notifyOrderStatus', () => {
  const push = { sendToUser: jest.fn(), sendToRoles: jest.fn() };
  const prisma = { order: { findUnique: jest.fn() } };
  const service = new NotificationsService(
    prisma as unknown as PrismaService,
    {} as ConfigService,
    push as unknown as PushService,
    {} as TelegramService,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.order.findUnique.mockResolvedValue(order);
  });

  it('tells only the person who ordered', async () => {
    await service.notifyOrderStatus('order1', OrderStatus.IN_TRANSIT);
    expect(push.sendToUser).toHaveBeenCalledWith('user1', expect.objectContaining({ url: '/orders', tag: 'order-order1' }));
    expect(push.sendToRoles).not.toHaveBeenCalled();
  });

  it('tells runners when an order is ready to collect', async () => {
    await service.notifyOrderStatus('order1', OrderStatus.READY);
    expect(push.sendToUser).not.toHaveBeenCalled();
    expect(push.sendToRoles).toHaveBeenCalledWith([Role.RUNNER], expect.objectContaining({ url: '/runner' }));
  });

  it('never throws, so a push outage cannot fail an order update', async () => {
    push.sendToUser.mockRejectedValue(new Error('push service down'));
    await expect(service.notifyOrderStatus('order1', OrderStatus.DELIVERED)).resolves.toBeUndefined();
  });
});
