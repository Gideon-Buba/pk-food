-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('NONE', 'PENDING', 'PROCESSING', 'REFUNDED', 'FAILED');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN "paymentTransactionId" TEXT,
ADD COLUMN "paidAt" TIMESTAMP(3),
ADD COLUMN "deliveredAt" TIMESTAMP(3),
ADD COLUMN "cancelledAt" TIMESTAMP(3),
ADD COLUMN "refundStatus" "RefundStatus" NOT NULL DEFAULT 'NONE',
ADD COLUMN "refundNote" TEXT;

-- Backfill: best available timestamps for existing orders.
UPDATE "orders" SET "deliveredAt" = "updatedAt" WHERE "status" = 'DELIVERED';
UPDATE "orders" SET "cancelledAt" = "updatedAt" WHERE "status" = 'CANCELLED';
UPDATE "orders" SET "paidAt" = "createdAt" WHERE "paid" = true;

-- CreateIndex
CREATE INDEX "orders_status_paid_createdAt_idx" ON "orders"("status", "paid", "createdAt");

-- CreateIndex
CREATE INDEX "orders_deliveredAt_idx" ON "orders"("deliveredAt");
