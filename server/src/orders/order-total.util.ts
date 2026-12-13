import { Prisma } from '@prisma/client';

interface TotalableItem {
  unitPrice: Prisma.Decimal;
  quantity: number;
  sides: { price: Prisma.Decimal }[];
}

interface TotalableOrder {
  deliveryFee: Prisma.Decimal;
  packagingFee: Prisma.Decimal;
  items: TotalableItem[];
}

/** Food + sides, before fees. */
export function orderItemsTotal(order: Pick<TotalableOrder, 'items'>): number {
  return order.items.reduce((sum, i) => {
    const sidesTotal = i.sides.reduce((s, side) => s + side.price.toNumber(), 0);
    return sum + (i.unitPrice.toNumber() + sidesTotal) * i.quantity;
  }, 0);
}

/** Everything the customer is charged, in naira. */
export function orderGrandTotal(order: TotalableOrder): number {
  return orderItemsTotal(order) + order.deliveryFee.toNumber() + order.packagingFee.toNumber();
}
