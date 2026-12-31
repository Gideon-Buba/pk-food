import { Injectable, Logger } from '@nestjs/common';
import { Floor, Order, OrderStatus, RefundStatus, Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '../config/config.service';
import { PushPayload, PushService } from './push.service';
import { TelegramService } from './telegram.service';
import { orderGrandTotal } from '../orders/order-total.util';

function formatNaira(naira: number): string {
  return `₦${naira.toLocaleString('en-NG')}`;
}

function deskLabel(floor: Floor, wing: string): string {
  const level = floor === Floor.GF ? 'Ground floor' : `Floor ${floor.replace(/^F/, '')}`;
  return wing ? `${level}, Wing ${wing}` : level;
}

type CustomerOrder = Pick<Order, 'id' | 'reference' | 'floor' | 'officeNumber' | 'paid' | 'refundStatus'>;

/** What the person who ordered is told at each step. Null means that step isn't worth a buzz. */
export function customerMessage(order: CustomerOrder, status: OrderStatus): PushPayload | null {
  const desk = deskLabel(order.floor, order.officeNumber);
  const text = ((): { title: string; body: string } | null => {
    switch (status) {
      case OrderStatus.CONFIRMED:
        return { title: "We've got your order", body: `${order.reference} is ${order.paid ? 'paid and ' : ''}with the kitchen.` };
      case OrderStatus.PREPARING:
        return { title: 'Your food is being prepared', body: `We'll tell you when ${order.reference} is on its way up.` };
      case OrderStatus.IN_TRANSIT:
        return { title: 'Your food is on its way up', body: `A runner is bringing ${order.reference} to ${desk}.` };
      case OrderStatus.DELIVERED:
        return { title: 'Your food is here', body: `${order.reference} was delivered to ${desk}. Enjoy.` };
      case OrderStatus.CANCELLED:
        if (!order.paid) return { title: 'Your order was cancelled', body: `You weren't charged for ${order.reference}.` };
        return {
          title: 'Your order was cancelled',
          body:
            order.refundStatus === RefundStatus.REFUNDED
              ? `Your payment for ${order.reference} is being returned to you.`
              : `We're arranging the refund for ${order.reference}.`,
        };
      default:
        return null;
    }
  })();
  return text && { ...text, url: '/orders', tag: `order-${order.id}` };
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly push: PushService,
    private readonly telegram: TelegramService,
  ) {}

  /**
   * Tell the customer their order moved on, and tell runners when there's
   * something to collect. Never throws: a failed push must not fail the order.
   */
  async notifyOrderStatus(orderId: string, status: OrderStatus): Promise<void> {
    try {
      const order = await this.prisma.order.findUnique({ where: { id: orderId } });
      if (!order) return;

      const message = customerMessage(order, status);
      if (message) await this.push.sendToUser(order.userId, message);

      if (status === OrderStatus.READY) {
        await this.push.sendToRoles([Role.RUNNER], {
          title: 'Order ready to collect',
          body: `${order.reference} goes to ${deskLabel(order.floor, order.officeNumber)}.`,
          url: '/runner',
          tag: `ready-${order.id}`,
        });
      }
    } catch (err) {
      this.logger.error(`Could not send ${status} notification for order ${orderId}: ${String(err)}`);
    }
  }

  /**
   * Notify all ADMINs and RUNNERs about a newly placed order.
   * Fetches the full order from the DB so this method only needs the order id.
   * Never throws — all errors are caught and logged.
   */
  async notifyNewOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: { select: { name: true, email: true, phone: true } },
        items: { include: { menuItem: true, sides: true } },
      },
    });

    if (!order) {
      this.logger.warn(`notifyNewOrder: order ${orderId} not found`);
      return;
    }

    const shortId = orderId.slice(-8).toUpperCase();

    const itemLines = order.items
      .map((i) => {
        const sidesTotal = i.sides.reduce((sum, side) => sum + Number(side.price), 0);
        const sideNames = i.sides.length ? ` (+ ${i.sides.map((side) => side.name).join(', ')})` : '';
        return `${i.quantity}x ${i.menuItem.name}${sideNames} — ${formatNaira((Number(i.unitPrice) + sidesTotal) * i.quantity)}`;
      })
      .join('\n');

    // Same total the customer was charged: food + sides + delivery + packaging.
    const total = formatNaira(orderGrandTotal(order));
    const itemCount = order.items.length;

    const pushPayload = {
      title: `New order #${shortId}`,
      body: `${order.user.name ?? order.user.email} — ${itemCount} item${itemCount !== 1 ? 's' : ''}`,
      tag: `new-${orderId}`,
    };

    const results = await Promise.allSettled([
      this.push.sendToRoles([Role.ADMIN], { ...pushPayload, url: '/admin' }),
      // Runners can't open the admin page, so theirs goes to the delivery queue.
      this.push.sendToRoles([Role.RUNNER], { ...pushPayload, url: '/runner' }),
      this.telegram.notifyNewOrder(
        orderId,
        order.user.name,
        order.user.email,
        order.user.phone ?? null,
        String(order.floor),
        order.officeNumber,
        itemLines,
        total,
        this.config.appUrl,
      ),
    ]);

    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(`Notification channel failed: ${String(result.reason)}`);
      }
    }
  }
}
