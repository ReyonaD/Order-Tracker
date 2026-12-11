-- Etsy work types: every ShipStation order is kept and tagged (EMBROIDERY, CUSTOM_DTF, LASER,
-- APPAREL, DTF_TRANSFER, OTHER); dropdown lists become per kind; classification rules in a table.
ALTER TABLE "EmbOrder" ADD COLUMN "kinds" TEXT[] NOT NULL DEFAULT ARRAY['EMBROIDERY']::TEXT[];
ALTER TABLE "EmbOrder" ADD COLUMN "fields" JSONB NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX "EmbOrder_kinds_idx" ON "EmbOrder" USING GIN ("kinds");

ALTER TABLE "EmbOption" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'EMBROIDERY';
DROP INDEX "EmbOption_column_value_key";
CREATE UNIQUE INDEX "EmbOption_kind_column_value_key" ON "EmbOption"("kind", "column", "value");

CREATE TABLE "EmbKindRule" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "pattern" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmbKindRule_pkey" PRIMARY KEY ("id")
);

-- First match wins. SKU prefixes are the shop's own product codes (MSJ = customer's photo/text
-- design, DDTF/UVVDTF = plain transfer listings, ORN = ornament); names are the fallback.
INSERT INTO "EmbKindRule" ("id","kind","field","pattern","position") VALUES
 ('kr01','DTF_TRANSFER','sku','DDTF|UVVDTF',10),
 ('kr02','LASER','sku','\bORN\b',20),
 ('kr03','EMBROIDERY','name','embroider',30),
 ('kr04','EMBROIDERY','sku','\bEMB\b',31),
 ('kr05','CUSTOM_DTF','sku','msj',40),
 ('kr06','LASER','sku','JWLRS|JWLRB|MIRR|CLIP|WALLT|CHECKB|HATP|LUGGTAG|JOURNL|\bPEN\b|\bPASS\b|^logo-',50),
 ('kr07','LASER','name','laser|engrav|leather(ette)? patch|patch hat|trucker|checkbook|valet|clipboard|wallet|luggage tag|cutting board|tumbler|keychain|acrylic|coaster|portfolio|padfolio|jewelry (travel )?case|compact mirror|ornament|journal|notebook|passport',51),
 ('kr09','APPAREL','name','t-?shirt|\btee\b|shirt|sweatshirt|hoodie|crewneck|sweater|tank|onesie|bodysuit|jersey|long sleeve|polo|sweatpants|underwear|\bhat\b|\bcap\b|beanie',70),
 ('kr10','APPAREL','sku','^(SWE|comf)',71);

-- Custom DTF dropdowns (from the NEW PHOTO CUSTOM sheet)
INSERT INTO "EmbOption" ("id","kind","column","value","color","position") VALUES
 ('cd01','CUSTOM_DTF','csNote','Sent to email, MOCKUP','#dbeafe',0),
 ('cd02','CUSTOM_DTF','csNote','Sent to email','#e0f2fe',1),
 ('cd03','CUSTOM_DTF','csNote','MOCKUP','#ede9fe',2),
 ('cd04','CUSTOM_DTF','csNote','DETAILS ARE IN THE GROUP','#fef3c7',3),
 ('cd05','CUSTOM_DTF','csNote','DETAILS ARE IN THE GROUP, MOCKUP','#fde68a',4),
 ('cd06','CUSTOM_DTF','csNote','DETAILS IN THE STATEMENT','#fef9c3',5),
 ('cd07','CUSTOM_DTF','csNote','SAME AS PREVIOUS ORDER','#fecaca',6),
 ('cd08','CUSTOM_DTF','csNote','Requested','#e5e7eb',7),
 ('cd09','CUSTOM_DTF','csNote','CANCEL','#fca5a5',8),
 ('cd10','CUSTOM_DTF','printStatus','PRINTED','#bbf7d0',0),
 ('cd11','CUSTOM_DTF','printStatus','RESTORE','#fde68a',1),
 ('cd12','CUSTOM_DTF','printStatus','CANCELED','#fca5a5',2),
 ('cd13','CUSTOM_DTF','customerService','ADAN','#fde68a',0),
 ('cd14','CUSTOM_DTF','printedOutBy','USAMA','#c7d2fe',0),
 ('cd15','LASER','designStatus','NEED MOCKUP','#fde68a',0),
 ('cd16','LASER','designStatus','READY','#bbf7d0',1),
 ('cd17','LASER','printStatus','DONE','#bbf7d0',0),
 ('cd18','LASER','printStatus','CANCELED','#fca5a5',1),
 ('cd19','LASER','packStatus','PACKED','#bbf7d0',0),
 ('cd20','APPAREL','printStatus','PRINTED','#bbf7d0',0),
 ('cd21','APPAREL','printStatus','CANCELED','#fca5a5',1),
 ('cd22','APPAREL','packStatus','PACKED','#bbf7d0',0);

-- pull every order again from the start of the custom sheet so the new kinds fill up
INSERT INTO "EmbSyncState" ("key","value","updatedAt") VALUES ('ss_modify_since','2026-10-30T00:00:00',CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO UPDATE SET "value" = '2026-10-30T00:00:00', "updatedAt" = CURRENT_TIMESTAMP;
