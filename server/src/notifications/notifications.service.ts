import { Injectable, Logger } from '@nestjs/common';
import { Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '../config/config.service';
import { PushService } from './push.service';
import { TelegramService } from './telegram.service';
import { orderGrandTotal } from '../orders/order-total.util';

function formatNaira(naira: number): string {
  return `₦${naira.toLocaleString('en-NG')}`;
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
      url: `${this.config.appUrl}/admin`,
    };

    const results = await Promise.allSettled([
      this.push
        .sendToRoles([Role.ADMIN, Role.RUNNER], pushPayload)
        .catch((err: unknown) => {
          this.logger.error('Push notification batch failed:', err);
        }),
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
        this.logger.error('Notification channel failed:', result.reason);
      }
    }
  }
}
