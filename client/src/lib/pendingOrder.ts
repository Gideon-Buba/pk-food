/** Id of the order sent to Flutterwave from Checkout and not yet confirmed paid. */
export const PENDING_ORDER_KEY = 'pk-food-pending-order';

/** Order id from a Flutterwave tx_ref ("<orderId>_<suffix>", or just "<orderId>" on older orders). */
export function orderIdFromTxRef(txRef: string): string {
  return txRef.split('_')[0] ?? txRef;
}
