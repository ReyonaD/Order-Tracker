-- Dispatch (stage S): the print center a dispatcher chose for one order. Add-only.
ALTER TABLE "Order" ADD COLUMN "printCenter" TEXT;
ALTER TABLE "Order" ADD COLUMN "printCenterAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN "printCenterBy" TEXT;
