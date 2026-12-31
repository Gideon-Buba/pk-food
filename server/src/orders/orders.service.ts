import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import {
  ItemStatus,
  Order,
  OrderStatus,
  Prisma,
  RefundStatus,
  Role,
  User,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppSettings, SettingsService } from '../settings/settings.service';
import { startOfStoreDay } from '../settings/store-hours.util';
import { FlutterwaveService, describeFlutterwaveError } from '../payments/flutterwave.service';
import { NotificationsService } from '../notifications/notifications.service';
import { applyDiscount } from '../menu/discount.util';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { generateOrderReference } from './order-reference.util';

const VALID_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
  [OrderStatus.PENDING]:    [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  [OrderStatus.CONFIRMED]:  [OrderStatus.PREPARING, OrderStatus.CANCELLED],
  [OrderStatus.PREPARING]:  [OrderStatus.READY,     OrderStatus.CANCELLED],
  [OrderStatus.READY]:      [OrderStatus.IN_TRANSIT, OrderStatus.CANCELLED],
  [OrderStatus.IN_TRANSIT]: [OrderStatus.DELIVERED],
};

const orderInclude = {
  items: { include: { menuItem: { include: { vendor: true } }, sides: true } },
  user: { select: { id: true, name: true, email: true, phone: true, floor: true, officeNumber: true, createdAt: true } },
} satisfies Prisma.OrderInclude;

type OrderWithRelations = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export interface StockLine {
  menuItemId: string;
  quantity: number;
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly flutterwave: FlutterwaveService,
    private readonly notifications: NotificationsService,
  ) {}

  async createOrder(user: User, dto: CreateOrderDto): Promise<Order> {
    const settings = await this.settings.get();
    if (!settings.isOpen) {
      throw new BadRequestException(
        `We're closed right now. Orders open again at ${settings.openTime}.`,
      );
    }

    // Retry on the (very rare) reference collision from the @unique constraint.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.createOrderOnce(user, dto, settings);
      } catch (err) {
        if (
          attempt < 3 &&
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          continue;
        }
        throw err;
      }
    }
  }

  private async createOrderOnce(user: User, dto: CreateOrderDto, settings: AppSettings): Promise<Order> {
    const { packagingFee: packagingFeePerUnit } = settings;

    const order = await this.prisma.$transaction(async (tx) => {
      const menuItemIds = dto.items.map((i) => i.menuItemId);
      const menuItems = await tx.menuItem.findMany({
        where: { id: { in: menuItemIds } },
      });

      for (const orderItem of dto.items) {
        const item = menuItems.find((m) => m.id === orderItem.menuItemId);
        if (!item) {
          throw new NotFoundException(`Menu item ${orderItem.menuItemId} not found`);
        }
        if (item.status !== ItemStatus.AVAILABLE) {
          throw new BadRequestException(`"${item.name}" is not available`);
        }
      }

      // Sides offered per menu item, so we can validate each chosen sideId
      // actually belongs to that item and hasn't been retired.
      const offeredSides = await tx.menuItemSide.findMany({
        where: { menuItemId: { in: menuItemIds } },
        include: { side: true },
      });

      for (const orderItem of dto.items) {
        for (const sideId of orderItem.sideIds ?? []) {
          const link = offeredSides.find(
            (s) => s.menuItemId === orderItem.menuItemId && s.sideId === sideId,
          );
          if (!link) {
            throw new BadRequestException(
              `Side ${sideId} is not offered for menu item ${orderItem.menuItemId}`,
            );
          }
          if (link.side.status !== ItemStatus.AVAILABLE) {
            throw new BadRequestException(`"${link.side.name}" is no longer available`);
          }
        }
      }

      await this.reserveStock(tx, dto.items);

      const packagingUnits = dto.items.reduce((sum, orderItem) => {
        const item = menuItems.find((m) => m.id === orderItem.menuItemId)!;
        return sum + (item.requiresPackaging ? orderItem.quantity : 0);
      }, 0);

      return tx.order.create({
        data: {
          userId: user.id,
          reference: generateOrderReference(),
          floor: dto.floor ?? user.floor ?? '',
          officeNumber: dto.officeNumber ?? user.officeNumber ?? '',
          phone: dto.phone,
          // Snapshot of the admin setting at order time (0 while the fee is switched off).
          deliveryFee: settings.deliveryFeeCharged,
          packagingFee: packagingUnits * packagingFeePerUnit,
          items: {
            create: dto.items.map((orderItem) => {
              const item = menuItems.find((m) => m.id === orderItem.menuItemId)!;
              const menuPrice = item.price.toNumber();
              return {
                menuItemId: orderItem.menuItemId,
                quantity: orderItem.quantity,
                // unitPrice is what's charged, so totals, payments and receipts all see the discount;
                // originalUnitPrice + discountPercent keep a record of it.
                unitPrice: applyDiscount(menuPrice, item.discountPercent),
                originalUnitPrice: menuPrice,
                discountPercent: item.discountPercent,
                requiresPackaging: item.requiresPackaging,
                sides: {
                  create: (orderItem.sideIds ?? []).map((sideId) => {
                    const link = offeredSides.find(
                      (s) => s.menuItemId === orderItem.menuItemId && s.sideId === sideId,
                    )!;
                    return {
                      sideId,
                      name: link.side.name,
                      price: link.side.price,
                    };
                  }),
                },
              };
            }),
          },
        },
        include: { items: { include: { menuItem: true, sides: true } }, user: true },
      });
    }, { timeout: 15000 });

    return order;
  }

  /**
   * Take stock for each line, atomically. The stock check lives in the UPDATE's
   * WHERE clause, so two orders racing for the last unit can't both succeed:
   * Postgres re-checks the condition after the first one commits.
   */
  async reserveStock(tx: Prisma.TransactionClient, lines: StockLine[]): Promise<void> {
    for (const line of mergeLines(lines)) {
      const { count } = await tx.menuItem.updateMany({
        where: {
          id: line.menuItemId,
          status: ItemStatus.AVAILABLE,
          onlineStock: { gte: line.quantity },
        },
        data: { onlineStock: { decrement: line.quantity } },
      });
      if (count === 0) {
        const item = await tx.menuItem.findUnique({
          where: { id: line.menuItemId },
          select: { name: true },
        });
        throw new BadRequestException(
          `Not enough "${item?.name ?? 'item'}" left — please adjust your cart`,
        );
      }
      await tx.menuItem.updateMany({
        where: { id: line.menuItemId, onlineStock: { lte: 0 }, status: ItemStatus.AVAILABLE },
        data: { status: ItemStatus.OUT_OF_STOCK },
      });
    }
  }

  /**
   * Put an order's stock back. Call only when the order's reservation is being released.
   *
   * Only orders placed today (Lagos time) give stock back. Admins reset stock
   * counts day to day, so a reservation from an earlier day no longer exists in
   * today's numbers — returning it would put food on the menu that isn't there.
   * Returns whether stock was returned.
   */
  async restoreStock(orderId: string, tx: Prisma.TransactionClient, now = new Date()): Promise<boolean> {
    const { createdAt, reference } = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { createdAt: true, reference: true },
    });
    if (createdAt < startOfStoreDay(now)) {
      this.logger.log(`Order ${reference} is from an earlier day — leaving today's stock as is`);
      return false;
    }

    const items = await tx.orderItem.findMany({ where: { orderId } });
    for (const line of mergeLines(items)) {
      await tx.menuItem.updateMany({
        where: { id: line.menuItemId },
        data: { onlineStock: { increment: line.quantity } },
      });
      // Only flip OUT_OF_STOCK back — respect an admin-set UNAVAILABLE.
      await tx.menuItem.updateMany({
        where: { id: line.menuItemId, status: ItemStatus.OUT_OF_STOCK, onlineStock: { gt: 0 } },
        data: { status: ItemStatus.AVAILABLE },
      });
    }
    return true;
  }

  async findAll(user: User): Promise<OrderWithRelations[]> {
    const where = user.role === Role.STAFF ? { userId: user.id } : undefined;

    return this.prisma.order.findMany({
      where,
      include: orderInclude,
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string, user: User): Promise<OrderWithRelations> {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: orderInclude,
    });

    if (!order) throw new NotFoundException('Order not found');
    if (user.role === Role.STAFF && order.userId !== user.id) {
      throw new ForbiddenException();
    }

    return order;
  }

  async updateStatus(id: string, dto: UpdateOrderStatusDto, role: Role): Promise<Order> {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException('Order not found');

    const RUNNER_ALLOWED: OrderStatus[] = [OrderStatus.IN_TRANSIT, OrderStatus.DELIVERED];
    if (role === Role.RUNNER && !RUNNER_ALLOWED.includes(dto.status)) {
      throw new ForbiddenException('Runners can only mark orders as In Transit or Delivered');
    }

    const allowed = VALID_TRANSITIONS[order.status];
    if (!allowed) {
      throw new BadRequestException(`Order is ${order.status} and cannot be updated further`);
    }
    if (!allowed.includes(dto.status)) {
      throw new BadRequestException(
        `Cannot move order from ${order.status} to ${dto.status}. Allowed: ${allowed.join(', ')}`,
      );
    }

    const now = new Date();
    const cancelling = dto.status === OrderStatus.CANCELLED;

    const updated = await this.prisma.$transaction(async (tx) => {
      // Conditional on the status we read, so two people acting on the same
      // order at once can't both apply a transition (or double-restore stock).
      const { count } = await tx.order.updateMany({
        where: { id, status: order.status },
        data: {
          status: dto.status,
          ...(dto.status === OrderStatus.DELIVERED && { deliveredAt: now }),
          ...(cancelling && { cancelledAt: now }),
          ...(cancelling && order.paid && { refundStatus: RefundStatus.PENDING }),
        },
      });
      if (count === 0) {
        throw new ConflictException('This order was just updated by someone else — refresh and try again');
      }
      if (cancelling) await this.restoreStock(id, tx);
      return tx.order.findUniqueOrThrow({ where: { id } });
    });

    // Refund first, so the customer's message can say where their money is.
    const result = cancelling && updated.paid ? await this.refundOrder(id) : updated;
    void this.notifications.notifyOrderStatus(id, dto.status);
    return result;
  }

  /**
   * Refund a paid, cancelled order in full through Flutterwave. Safe to call
   * again after a failure (admin "Retry refund"); never refunds twice.
   */
  async refundOrder(id: string): Promise<Order> {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException('Order not found');
    if (!order.paid) throw new BadRequestException('This order was never paid');
    if (order.status !== OrderStatus.CANCELLED) {
      throw new BadRequestException('Only cancelled orders can be refunded');
    }
    if (order.refundStatus === RefundStatus.REFUNDED) return order;

    // Claim the refund so a double-click can't send two refund requests.
    const claimed = await this.prisma.order.updateMany({
      where: { id, refundStatus: { in: [RefundStatus.NONE, RefundStatus.PENDING, RefundStatus.FAILED] } },
      data: { refundStatus: RefundStatus.PROCESSING, refundNote: null },
    });
    if (claimed.count === 0) {
      return this.prisma.order.findUniqueOrThrow({ where: { id } });
    }

    if (!order.paymentTransactionId) {
      return this.prisma.order.update({
        where: { id },
        data: {
          refundStatus: RefundStatus.FAILED,
          refundNote: 'No Flutterwave transaction id on record — refund it from the Flutterwave dashboard',
        },
      });
    }

    try {
      await this.flutterwave.refund(order.paymentTransactionId);
      return await this.prisma.order.update({
        where: { id },
        data: { refundStatus: RefundStatus.REFUNDED, refundNote: null },
      });
    } catch (err) {
      const reason = describeFlutterwaveError(err);
      this.logger.error(`Refund failed for order ${id}: ${reason}`);
      return this.prisma.order.update({
        where: { id },
        data: { refundStatus: RefundStatus.FAILED, refundNote: reason },
      });
    }
  }

  async getDeliveredToday(): Promise<OrderWithRelations[]> {
    return this.prisma.order.findMany({
      where: {
        status: OrderStatus.DELIVERED,
        deliveredAt: { gte: startOfStoreDay() },
      },
      include: orderInclude,
      orderBy: { deliveredAt: 'desc' },
    });
  }

  /**
   * Cancel an order that was never paid and give its stock back. Atomic: if the
   * order was paid or moved on in the meantime, nothing happens and false is returned.
   */
  async cancelUnpaid(id: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id, status: OrderStatus.PENDING, paid: false },
        data: { status: OrderStatus.CANCELLED, cancelledAt: new Date() },
      });
      if (count === 0) return false;
      await this.restoreStock(id, tx);
      return true;
    });
  }

  async cancelOrder(id: string, userId: string): Promise<Order> {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException();
    if (order.paid) throw new BadRequestException('Paid orders cannot be cancelled — contact admin');
    if (order.status !== OrderStatus.PENDING) {
      throw new BadRequestException('Only pending unpaid orders can be cancelled');
    }

    const cancelled = await this.cancelUnpaid(id);
    if (!cancelled) {
      throw new ConflictException('This order was just paid or updated — refresh to see its status');
    }
    return this.prisma.order.findUniqueOrThrow({ where: { id } });
  }

  async getDeliveryQueue(): Promise<OrderWithRelations[]> {
    return this.prisma.order.findMany({
      where: {
        status: { in: [OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.READY, OrderStatus.IN_TRANSIT] },
      },
      include: orderInclude,
      orderBy: { createdAt: 'asc' },
    });
  }
}

/** Combine lines for the same menu item (same dish with different sides). */
function mergeLines(lines: StockLine[]): StockLine[] {
  const totals = new Map<string, number>();
  for (const l of lines) totals.set(l.menuItemId, (totals.get(l.menuItemId) ?? 0) + l.quantity);
  return [...totals].map(([menuItemId, quantity]) => ({ menuItemId, quantity }));
}
