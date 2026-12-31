import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  UnauthorizedException,
} from '@nestjs/common';
import { OrderStatus, PaymentMethod, Prisma, RefundStatus } from '@prisma/client';
import { timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '../config/config.service';
import { OrdersService } from '../orders/orders.service';
import { NotificationsService } from '../notifications/notifications.service';
import { orderGrandTotal } from '../orders/order-total.util';
import {
  FlutterwaveService,
  FlutterwaveTransaction,
  describeFlutterwaveError,
} from './flutterwave.service';
import { InitializePaymentDto } from './dto/initialize-payment.dto';

export interface FlutterwaveInitData {
  link: string;
}

export interface PaymentResult {
  paid: boolean;
  status: string;
}

export interface WebhookEvent {
  event: string;
  data: {
    id: number;
    tx_ref: string;
    status: string;
    amount: number;
    currency: string;
  };
}

const paymentOrderInclude = {
  items: { include: { sides: true } },
} satisfies Prisma.OrderInclude;

type PaymentOrder = Prisma.OrderGetPayload<{ include: typeof paymentOrderInclude }>;

/**
 * Each payment attempt gets its own tx_ref ("<orderId>_<suffix>") because
 * Flutterwave expects tx_ref to be unique per attempt. Older orders used the
 * bare order id, which this still understands.
 */
export function orderIdFromTxRef(txRef: string): string {
  return txRef.split('_')[0] ?? txRef;
}

function newTxRef(orderId: string): string {
  return `${orderId}_${Date.now().toString(36)}`;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly ordersService: OrdersService,
    private readonly notifications: NotificationsService,
    private readonly flutterwave: FlutterwaveService,
  ) {}

  async initializePayment(
    userId: string,
    dto: InitializePaymentDto,
  ): Promise<FlutterwaveInitData> {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      include: {
        user: { select: { email: true, name: true } },
        ...paymentOrderInclude,
      },
    });

    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException();
    if (order.paid) throw new BadRequestException('Order already paid');
    if (order.status !== OrderStatus.PENDING) {
      throw new BadRequestException(
        'This order expired or was cancelled, so its items went back on the menu — please order again',
      );
    }

    const txRef = newTxRef(order.id);
    // Saved before redirecting, so the expiry job checks this attempt with Flutterwave.
    await this.prisma.order.update({ where: { id: order.id }, data: { paymentRef: txRef } });

    const link = await this.flutterwave.initialize({
      txRef,
      amount: orderGrandTotal(order),
      // Flutterwave appends ?status=&tx_ref=&transaction_id= automatically
      redirectUrl: `${this.config.appUrl}/order-confirmation`,
      customerEmail: order.user.email,
      customerName: order.user.name ?? order.user.email,
    });

    return { link };
  }

  async verifyPayment(transactionId: string, userId: string): Promise<PaymentResult> {
    const tx = await this.flutterwave.verify(transactionId);
    if (!tx) throw new NotFoundException('Transaction not found');

    const order = await this.findOrderForTx(tx.tx_ref);
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException();

    return this.settle(order, tx);
  }

  verifyWebhookSignature(signature: string | undefined): void {
    const expected = Buffer.from(this.config.flutterwaveSecretHash);
    const given = Buffer.from(signature ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
  }

  async handleWebhookEvent(event: WebhookEvent): Promise<void> {
    if (event.event !== 'charge.completed') return;

    // Re-verify with Flutterwave so a forged body can't mark anything paid.
    const tx = await this.flutterwave.verify(event.data.id);
    if (!tx || tx.tx_ref !== event.data.tx_ref) return;

    const order = await this.findOrderForTx(tx.tx_ref);
    if (!order) {
      this.logger.error(`Webhook for unknown tx_ref ${tx.tx_ref} (transaction ${tx.id})`);
      return;
    }
    await this.settle(order, tx);
  }

  /**
   * Cancel unpaid orders that have held stock for too long. Each one is checked
   * with Flutterwave first, so a payment whose webhook went missing is confirmed
   * rather than cancelled.
   */
  async expireStaleOrders(now = new Date()): Promise<{ confirmed: number; cancelled: number }> {
    const ttlMs = this.config.pendingOrderTtlMinutes * 60_000;
    const stale = await this.prisma.order.findMany({
      where: {
        status: OrderStatus.PENDING,
        paid: false,
        paymentMethod: PaymentMethod.FLUTTERWAVE,
        createdAt: { lt: new Date(now.getTime() - ttlMs) },
      },
      include: paymentOrderInclude,
      orderBy: { createdAt: 'asc' },
      take: 50,
    });

    let confirmed = 0;
    let cancelled = 0;

    for (const order of stale) {
      try {
        if (order.paymentRef) {
          const tx = await this.flutterwave.verifyByReference(order.paymentRef);
          if (tx?.status === 'successful') {
            const result = await this.settle(order, tx);
            if (result.paid) confirmed++;
            continue;
          }
          // A bank transfer can sit "pending" for a while; give it longer.
          const age = now.getTime() - order.createdAt.getTime();
          if (tx?.status === 'pending' && age < ttlMs * 4) continue;
        }
        if (await this.ordersService.cancelUnpaid(order.id)) {
          cancelled++;
          this.logger.log(`Expired unpaid order ${order.reference}`);
        }
      } catch (err) {
        // Flutterwave unreachable etc. — leave it for the next run.
        this.logger.warn(`Could not check order ${order.id}: ${describeFlutterwaveError(err)}`);
      }
    }

    return { confirmed, cancelled };
  }

  private findOrderForTx(txRef: string): Promise<PaymentOrder | null> {
    return this.prisma.order.findUnique({
      where: { id: orderIdFromTxRef(txRef) },
      include: paymentOrderInclude,
    });
  }

  private async settle(order: PaymentOrder, tx: FlutterwaveTransaction): Promise<PaymentResult> {
    if (tx.status === 'successful') {
      return this.applySuccessfulPayment(order, tx);
    }
    // Only the latest attempt's failure cancels the order — an older abandoned
    // attempt failing must not kill a newer one that's still in progress.
    if ((tx.status === 'failed' || tx.status === 'cancelled') && tx.tx_ref === order.paymentRef) {
      await this.ordersService.cancelUnpaid(order.id);
    }
    return { paid: order.paid, status: tx.status };
  }

  private async applySuccessfulPayment(
    order: PaymentOrder,
    tx: FlutterwaveTransaction,
  ): Promise<PaymentResult> {
    const txId = String(tx.id);

    if (order.paid) {
      if (order.paymentTransactionId && order.paymentTransactionId !== txId) {
        await this.refundDuplicateCharge(order, tx);
      }
      return { paid: true, status: 'successful' };
    }

    const expected = orderGrandTotal(order);
    if (tx.currency !== 'NGN' || tx.amount + 0.005 < expected) {
      this.logger.error(
        `Order ${order.reference}: paid ${tx.amount} ${tx.currency}, expected ${expected} NGN (transaction ${txId})`,
      );
      await this.recordPaymentNeedingRefund(
        order.id,
        txId,
        `Paid ${tx.amount} ${tx.currency} but the order costs ₦${expected} — order cancelled`,
      );
      return { paid: false, status: 'amount_mismatch' };
    }

    const paidData = {
      paid: true,
      paidAt: new Date(),
      paymentTransactionId: txId,
      paymentRef: tx.tx_ref,
      status: OrderStatus.CONFIRMED,
    };

    // Normal case. Conditional, so verify and webhook racing confirm (and notify) once.
    const { count } = await this.prisma.order.updateMany({
      where: { id: order.id, paid: false, status: OrderStatus.PENDING },
      data: paidData,
    });
    if (count > 0) {
      void this.notifications.notifyNewOrder(order.id).catch(() => undefined);
      void this.notifications.notifyOrderStatus(order.id, OrderStatus.CONFIRMED);
      return { paid: true, status: 'successful' };
    }

    const current = await this.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    if (current.paid) return { paid: true, status: 'successful' };

    // Payment landed after the order was cancelled (expired, or the customer
    // backed out and paid an old link). Revive it if the food is still there.
    try {
      await this.prisma.$transaction(async (db) => {
        await this.ordersService.reserveStock(db, order.items);
        const revived = await db.order.updateMany({
          where: { id: order.id, paid: false, status: OrderStatus.CANCELLED },
          data: { ...paidData, cancelledAt: null },
        });
        if (revived.count === 0) throw new Error('Order changed while reviving it');
      });
      this.logger.log(`Revived order ${order.reference} after a late payment`);
      void this.notifications.notifyNewOrder(order.id).catch(() => undefined);
      void this.notifications.notifyOrderStatus(order.id, OrderStatus.CONFIRMED);
      return { paid: true, status: 'successful' };
    } catch (err) {
      this.logger.warn(`Could not revive order ${order.reference}: ${describeFlutterwaveError(err)}`);
      await this.recordPaymentNeedingRefund(
        order.id,
        txId,
        'Payment arrived after the order had been cancelled and the food had sold out',
      );
      return { paid: false, status: 'refunded' };
    }
  }

  /** Money came in for an order we can't fulfil: cancel it, then refund. */
  private async recordPaymentNeedingRefund(orderId: string, txId: string, note: string): Promise<void> {
    await this.prisma.$transaction(async (db) => {
      const wasPending = await db.order.updateMany({
        where: { id: orderId, paid: false, status: OrderStatus.PENDING },
        data: { status: OrderStatus.CANCELLED, cancelledAt: new Date() },
      });
      if (wasPending.count > 0) await this.ordersService.restoreStock(orderId, db);
      await db.order.updateMany({
        where: { id: orderId, paid: false },
        data: {
          paid: true,
          paidAt: new Date(),
          paymentTransactionId: txId,
          refundStatus: RefundStatus.PENDING,
          refundNote: note,
        },
      });
    });
    const after = await this.ordersService.refundOrder(orderId);
    if (after.refundStatus !== RefundStatus.REFUNDED) {
      // Keep the reason visible to the admin alongside the refund error.
      await this.prisma.order.update({
        where: { id: orderId },
        data: { refundNote: `${note}. Refund failed: ${after.refundNote ?? 'unknown error'}` },
      });
    }
    void this.notifications.notifyOrderStatus(orderId, OrderStatus.CANCELLED);
  }

  /** The customer paid twice (e.g. two tabs). Keep the first charge, return the second. */
  private async refundDuplicateCharge(order: PaymentOrder, tx: FlutterwaveTransaction): Promise<void> {
    this.logger.error(
      `Duplicate charge on order ${order.reference}: transaction ${tx.id} (already paid by ${order.paymentTransactionId}). Refunding it.`,
    );
    try {
      await this.flutterwave.refund(String(tx.id));
    } catch (err) {
      this.logger.error(
        `Refund of duplicate transaction ${tx.id} FAILED — refund it from the Flutterwave dashboard: ${describeFlutterwaveError(err)}`,
      );
    }
  }
}
