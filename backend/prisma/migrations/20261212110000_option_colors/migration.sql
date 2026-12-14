-- Dropdown choices that still have the default grey (#e5e7eb) get a distinct colour per column,
-- from the same palette the server uses for new choices (routes/embroidery.ts OPTION_PALETTE).
WITH pal AS (
  SELECT ARRAY['#fdba74','#67e8f9','#f9a8d4','#c4b5fd','#86efac','#fcd34d','#93c5fd','#5eead4',
               '#d8b4fe','#fda4af','#bef264','#a5b4fc','#fb923c','#38bdf8','#e879f9','#facc15'] AS c
), grey AS (
  SELECT id, row_number() OVER (PARTITION BY kind, "column" ORDER BY position, value) AS n
  FROM "EmbOption" WHERE lower(color) = '#e5e7eb'
)
UPDATE "EmbOption" o
SET color = (SELECT c[((grey.n - 1) % array_length(c, 1)) + 1] FROM pal)
FROM grey WHERE o.id = grey.id;
