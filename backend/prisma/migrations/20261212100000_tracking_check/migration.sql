-- "Check tracking": carrier status of each order's latest ShipStation label, kept on the order.
ALTER TABLE "EmbOrder" ADD COLUMN "trackStatus" TEXT;
ALTER TABLE "EmbOrder" ADD COLUMN "trackDesc" TEXT;
ALTER TABLE "EmbOrder" ADD COLUMN "trackEvent" TEXT;
ALTER TABLE "EmbOrder" ADD COLUMN "trackEventAt" TIMESTAMP(3);
ALTER TABLE "EmbOrder" ADD COLUMN "trackCheckedAt" TIMESTAMP(3);
ALTER TABLE "EmbOrder" ADD COLUMN "trackingNumber" TEXT;
ALTER TABLE "EmbOrder" ADD COLUMN "carrier" TEXT;
