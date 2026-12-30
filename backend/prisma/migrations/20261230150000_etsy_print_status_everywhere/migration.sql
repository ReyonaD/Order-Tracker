-- Etsy pages: the same "Print status" column with a PRINTED choice on every page, re-sent
-- orders on the page of the order they repeat, and one example row on the pages that start
-- in 2027. Data only; no table changes.

-- 1. Laser's list said DONE where the other pages say PRINTED. A packing-slip scan writes
--    PRINTED on every page and "To do" only knows PRINTED, so DONE never left the list.
UPDATE "EmbOption" o SET value = 'PRINTED'
WHERE o."column" = 'printStatus' AND o.value = 'DONE'
  AND NOT EXISTS (SELECT 1 FROM "EmbOption" x WHERE x.kind = o.kind AND x."column" = 'printStatus' AND x.value = 'PRINTED');
DELETE FROM "EmbOption" WHERE "column" = 'printStatus' AND value = 'DONE';
UPDATE "EmbOrder" SET "printStatus" = 'PRINTED', "printedAt" = COALESCE("printedAt", "updatedAt")
WHERE "printStatus" = 'DONE';

-- 2. Every page's list has the PRINTED choice (and CANCELED, which "To do" also knows).
INSERT INTO "EmbOption" (id, kind, "column", value, color, position)
SELECT 'ps' || substr(md5(k.kind || v.value), 1, 22), k.kind, 'printStatus', v.value, v.color, v.position
FROM (VALUES ('EMBROIDERY'), ('CUSTOM_DTF'), ('LASER'), ('APPAREL')) AS k(kind)
CROSS JOIN (VALUES ('PRINTED', '#bbf7d0', 0), ('CANCELED', '#fecaca', 90)) AS v(value, color, position)
ON CONFLICT (kind, "column", value) DO NOTHING;

-- 3. A re-send made by hand in ShipStation (same order number, a new label) has no item
--    lines, so it matched no rule and was on no page. It is the same product again: it takes
--    the items and the work type of the order it repeats (the sync does the same from now on).
--    The Embroidery re-sends whose label is already made were produced without being listed;
--    they become PRINTED here, so Embroidery's "To do" does not grow by them (owner, 2026-12-30).
UPDATE "EmbOrder" r SET kinds = s.kinds, items = s.items, products = s.products,
  "printStatus" = CASE WHEN 'EMBROIDERY' = ANY(s.kinds) AND r."ssStatus" = 'shipped' AND (r."printStatus" IS NULL OR r."printStatus" NOT IN ('PRINTED', 'CANCELED'))
                       THEN 'PRINTED' ELSE r."printStatus" END,
  "printedAt"   = CASE WHEN 'EMBROIDERY' = ANY(s.kinds) AND r."ssStatus" = 'shipped' AND (r."printStatus" IS NULL OR r."printStatus" NOT IN ('PRINTED', 'CANCELED'))
                       THEN COALESCE(r."shippedAt", now() AT TIME ZONE 'utc') ELSE r."printedAt" END,
  "printedBy"   = CASE WHEN 'EMBROIDERY' = ANY(s.kinds) AND r."ssStatus" = 'shipped' AND (r."printStatus" IS NULL OR r."printStatus" NOT IN ('PRINTED', 'CANCELED'))
                       THEN 'Re-send (not listed before)' ELSE r."printedBy" END
FROM (
  SELECT DISTINCT ON ("orderNumber") "orderNumber", id, kinds, items, products
  FROM "EmbOrder" WHERE CASE WHEN jsonb_typeof(items) = 'array' THEN jsonb_array_length(items) ELSE 0 END > 0
  ORDER BY "orderNumber", "orderDate" ASC
) s
WHERE CASE WHEN jsonb_typeof(r.items) = 'array' THEN jsonb_array_length(r.items) ELSE -1 END = 0
  AND s."orderNumber" = r."orderNumber" AND s.id <> r.id;

-- 4. One example row on each page that starts in 2027 (Custom DTF, Laser, Apparel), so the
--    page is not empty before its first order (owner, 2026-12-30). Not ShipStation orders:
--    ssOrderId below zero, which the sync never produces. To remove them:
--    DELETE FROM "EmbOrder" WHERE "ssOrderId" < 0;
INSERT INTO "EmbOrder" (id, "ssOrderId", "orderNumber", "shopName", "orderDate", "ssStatus", "shippedAt", "customerName",
                        products, items, kinds, fields, note, "updatedAt")
SELECT e.id, e.ss, e.num, 'EXAMPLE (not a real order)', TIMESTAMP '2027-01-01 06:00:00', 'shipped', now() AT TIME ZONE 'utc', 'Example',
       'EXAMPLE',
       jsonb_build_array(jsonb_build_object('name', e.item, 'sku', e.sku, 'quantity', 1, 'imageUrl', NULL, 'options', '[]'::jsonb, 'kind', e.kind)),
       ARRAY[e.kind], jsonb_build_object('info', 'Example row, not a real order. On the Scan printed tab type ' || e.num || ' to see it become PRINTED.'),
       'Example row added on 2026-12-30 so the page is not empty before the 2027 orders arrive. It will be removed.',
       now() AT TIME ZONE 'utc'
FROM (VALUES
  ('example-custom-dtf', -1, 'EXAMPLE-CUSTOMDTF', 'CUSTOM_DTF', 'Example custom photo shirt (not a real order)',          'MSJ-EXAMPLE'),
  ('example-laser',      -2, 'EXAMPLE-LASER',     'LASER',      'Example laser engraved leather wallet (not a real order)', 'EXAMPLE'),
  ('example-apparel',    -3, 'EXAMPLE-APPAREL',   'APPAREL',    'Example t-shirt (not a real order)',                       'EXAMPLE')
) AS e(id, ss, num, kind, item, sku)
ON CONFLICT ("ssOrderId") DO NOTHING;
