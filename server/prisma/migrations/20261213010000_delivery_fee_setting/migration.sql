-- Admin-editable delivery fee. Existing installs keep charging the DELIVERY_FEE
-- env value (deliveryFee stays NULL) with the fee switched on.
ALTER TABLE "settings" ADD COLUMN "deliveryFee" INTEGER,
ADD COLUMN "deliveryFeeEnabled" BOOLEAN NOT NULL DEFAULT true;
