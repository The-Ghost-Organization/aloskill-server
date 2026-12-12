-- Manual order fulfilment: admins confirm and advance physical orders by hand.
-- Additive only. New orders are no longer sent to a courier API automatically
-- (platform_settings.autoSendToCourier defaults to false); existing orders keep
-- their status and courier data.

ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'RETURNED';

ALTER TABLE "orders" ADD COLUMN "deliveryCourierName" TEXT;
ALTER TABLE "orders" ADD COLUMN "deliveryTrackingNumber" TEXT;

ALTER TABLE "platform_settings" ADD COLUMN "autoSendToCourier" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "order_status_events" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL,
    "note" VARCHAR(500),
    "noteVisibleToBuyer" BOOLEAN NOT NULL DEFAULT true,
    "courierName" TEXT,
    "trackingNumber" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_status_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "order_status_events_orderId_createdAt_idx" ON "order_status_events"("orderId", "createdAt");

ALTER TABLE "order_status_events" ADD CONSTRAINT "order_status_events_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
