-- Routing, stage A1 (shadow mode): destination + shadow decision on the order, the decision
-- log and the paid-label table behind the price table. Additive only; nothing reads these yet.
ALTER TABLE "Order" ADD COLUMN "shipState" TEXT;
ALTER TABLE "Order" ADD COLUMN "shipZip" TEXT;
ALTER TABLE "Order" ADD COLUMN "shipCountry" TEXT;
ALTER TABLE "Order" ADD COLUMN "shipBiz" BOOLEAN;
ALTER TABLE "Order" ADD COLUMN "shadowOffice" TEXT;
ALTER TABLE "Order" ADD COLUMN "shadowRule" TEXT;
ALTER TABLE "Order" ADD COLUMN "shadowSaving" DOUBLE PRECISION;
ALTER TABLE "Order" ADD COLUMN "shadowAt" TIMESTAMP(3);

CREATE TABLE "RouteEvent" (
    "id" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "runId" TEXT,
    "orderId" TEXT NOT NULL,
    "orderName" TEXT NOT NULL,
    "storeCode" TEXT NOT NULL,
    "orderDate" TIMESTAMP(3) NOT NULL,
    "office" TEXT NOT NULL,
    "defaultOffice" TEXT NOT NULL,
    "rule" TEXT NOT NULL,
    "saving" DOUBLE PRECISION,
    "prodDay" TEXT,
    "dtfInches" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "uvInches" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "detail" JSONB NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RouteEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RouteEvent_orderId_idx" ON "RouteEvent"("orderId");
CREATE INDEX "RouteEvent_mode_orderDate_idx" ON "RouteEvent"("mode", "orderDate");
CREATE INDEX "RouteEvent_mode_office_prodDay_idx" ON "RouteEvent"("mode", "office", "prodDay");
CREATE INDEX "RouteEvent_runId_idx" ON "RouteEvent"("runId");

CREATE TABLE "LabelPrice" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "office" TEXT NOT NULL,
    "storeCode" TEXT,
    "orderName" TEXT,
    "carrier" TEXT NOT NULL,
    "rawService" TEXT NOT NULL,
    "service" TEXT NOT NULL,
    "originZip" TEXT,
    "destZip" TEXT,
    "destState" TEXT,
    "destBiz" BOOLEAN,
    "zone" INTEGER,
    "weightLb" DOUBLE PRECISION,
    "cost" DOUBLE PRECISION NOT NULL,
    "labelDate" TIMESTAMP(3) NOT NULL,
    "voided" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LabelPrice_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LabelPrice_source_sourceId_key" ON "LabelPrice"("source", "sourceId");
CREATE INDEX "LabelPrice_office_service_labelDate_idx" ON "LabelPrice"("office", "service", "labelDate");
CREATE INDEX "LabelPrice_orderName_idx" ON "LabelPrice"("orderName");
