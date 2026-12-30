-- Routing, stage A2 (closed-loop rehearsal) and later: the live assignment on the order and
-- a flag on log lines that a later line replaced. Additive only; nothing writes these
-- while routing is OFF or in SHADOW mode.
ALTER TABLE "Order" ADD COLUMN "routeOffice" TEXT;
ALTER TABLE "Order" ADD COLUMN "routeRule" TEXT;
ALTER TABLE "Order" ADD COLUMN "routeAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN "routeBy" TEXT;
ALTER TABLE "RouteEvent" ADD COLUMN "superseded" BOOLEAN NOT NULL DEFAULT false;
