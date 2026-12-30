-- Ship-from writer (docs/routing-plan.md §3.3, stage E1). Additive: one new table, nothing
-- existing is touched; empty until the writer is switched on in Admin › Routing.
CREATE TABLE "ShipFromSync" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderName" TEXT NOT NULL,
    "storeCode" TEXT NOT NULL,
    "office" TEXT NOT NULL,
    "real" BOOLEAN NOT NULL DEFAULT true,
    "state" TEXT NOT NULL,
    "note" TEXT,
    "ssOrderId" TEXT,
    "prevWarehouse" INTEGER,
    "wroteWarehouse" INTEGER,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "reverts" INTEGER NOT NULL DEFAULT 0,
    "firstAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "writtenAt" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShipFromSync_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ShipFromSync_orderId_key" ON "ShipFromSync"("orderId");
CREATE INDEX "ShipFromSync_state_nextAt_idx" ON "ShipFromSync"("state", "nextAt");
CREATE INDEX "ShipFromSync_firstAt_idx" ON "ShipFromSync"("firstAt");
