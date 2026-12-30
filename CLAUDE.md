# CLAUDE.md — Order Tracker (project brain)

This file is read automatically by every Claude Code session in this repo. It is the
**shared memory** for the project: architecture, how to run/deploy, and the non-obvious
decisions made over time. Keep it updated when we change how things work. It is committed
to git, so it travels to every machine and teammate (unlike the local `~/.claude` memory).

Sister app: **DTF Monitor** (see its own `CLAUDE.md`) — the printer-floor monitor at
dtfproductionstatus.com; its agent talks back to this app's `/integrations/*`.

## What this is
Self-hosted multi-store Shopify order tracker replacing an old Google Sheets + AppSheet +
Apps Script setup. Backend: Node + TypeScript + Express + Prisma + PostgreSQL. Frontend:
React + Vite + TS. Deployed on Railway. Business timezone is **Texas / America/Chicago**
everywhere user-facing (deadlines etc. always shown in Texas time, not the viewer's). Days are cut at Texas
midnight everywhere a day is counted: Reports, the All Orders month/day facet and its drill-down filters
(`monthFilter`/`dayFilter` in routes/orders.ts, fixed 2026-12-17 — they used UTC before, so evening orders landed on the next day).

## Run locally (dev) — never touches production
A `docker-compose.dev.yml` runs an **isolated Postgres 18** on `localhost:5544`
(db `order_tracker`, user `postgres`, pass `pg`) — matches `backend/.env`.
```
docker compose -f docker-compose.dev.yml up -d          # start dev DB (Docker Desktop must be running)
cd backend  && npx prisma migrate deploy && npm run dev # API on :3000
cd frontend && npm run dev                              # app on :5173 (proxies /api -> :3000)
```
Log in with normal credentials. To load realistic data, snapshot prod into the dev DB
(read-only on prod), matching PG major versions (**prod is Postgres 18**):
```
PRODURL=$(railway variables --service Postgres --json | python -c "import sys,json;print(json.load(sys.stdin)['DATABASE_PUBLIC_URL'])")
docker exec ot-dev-db pg_dump "$PRODURL" --no-owner --no-privileges -Fc -f /tmp/prod.dump
docker exec ot-dev-db pg_restore --no-owner --no-privileges -U postgres -d order_tracker /tmp/prod.dump
```
Working locally never affects prod; **only `railway up` deploys.**

## Deploy (production)
- `railway up --service order-tracker --detach` from the repo root. **Deploy = uploading the
  working directory** (NOT git push); uncommitted changes still deploy. On start it runs
  `migrate:deploy` then `seed` then `start`; the root build compiles frontend then backend.
- **Build/start settings live on the Railway service, not in the repo (since 2026-12-30).** Railway stopped
  reading `railway.json` on 2027-01-01, so it was removed: builder NIXPACKS, build `npm run build`, start
  `npm run start`, restart ON_FAILURE ×5 were written to the service with `.railway/railway.ts`
  (`railway config plan` = preview; `railway config apply` = write **and redeploy**; needs `npm install` in
  `.railway/`; run `railway` directly, not under `timeout`). `railway up` works as before. The file lists the
  Postgres database and its volume on purpose — an apply deletes resources left out of it; never pass
  `--confirm-destructive` without reading the plan. A branch that still carries `railway.json` is harmless.
- Domain: https://order-tracker-production-5a11.up.railway.app · health `/health`.
- Railway project `order-tracker` (id d69e3e36… is DTF Monitor; OT project id
  04e142cf-e135-4f43-98c0-541ab18f7428). Prod is **Postgres 18**.
- Verify a deploy is live: backend-only changes don't change the JS bundle hash — check
  `railway logs --service order-tracker` for "listening on port". Frontend changes: poll the
  `/assets/index-*.js` hash until it changes.

## Prod DB access (read/write scripts)
`railway variables --service Postgres --json` → `DATABASE_PUBLIC_URL`. Run one-off Prisma/
ts-node scripts with `DATABASE_URL="$PRODURL"`. `dotenv` does NOT override an already-set
`DATABASE_URL`, so a shell-set prod URL wins over `backend/.env`.

## Migrations
Hand-written SQL under `backend/prisma/migrations/<timestamp>_<name>/migration.sql`, applied
by `migrate:deploy` on deploy. Add the column/table to `schema.prisma` AND a migration file.

## Roles & access
`User.role` is a free-form string ("ADMIN" + built-ins DESIGNER/MACHINIST/CUSTOMER_SERVICE/
VIEWER + admin-defined custom roles). Column visibility/edit per role lives in AppConfig
`rolePermissions` (see `backend/src/config/permissions.ts`). Per-user tab flags: `canViewReports`,
`canViewSheets`, `canViewStaff`, `canViewFinance`.
- Reports/Sheets/Staff: ADMIN auto-has access; others need the flag.
- **Finance is special**: even ADMIN needs `canViewFinance` (no auto-access), and *granting*
  that flag requires a password checked server-side against env `FINANCE_UNLOCK_PASSWORD`
  (so a random admin can't self-enable it). Owner (r.alp.dalkir) and Sena have it.

## Webhooks (Shopify → OT)
Per-store webhook `POST /webhooks/<STORE>`; raw events saved to `WebhookEvent` (inbox), then
routed by `classifyWebhook` (`backend/src/services/shopify.ts`) → creation / fulfillment /
cancellation. Admin can replay via `POST /events/:id/reprocess`.
- **Cancellation = only a real cancel** (`orders/cancelled`, `cancelled_at`, or `cancel_reason`).
  A `financial_status: "voided"` payment does NOT mean cancelled — those orders are real and
  ARE created. (Fixed 2026-09: voided-but-open orders like #MS4131 were being dropped.)

## Shipping / pickup, and Production views
`resolveShipping` (`backend/src/services/shipping.ts`) sets `isPickup` + `displayShippingMethod`.
Sidebar "Production" views map to server slices in `backend/src/routes/orders.ts` (`viewWhere`):
fortworth, houston, mesquite, richardson, **detroit** (PICASSO orders whose shipping contains
"Detroit" → labelled "Detroit Pick-up"), outsidepickup. See the per-store shipping-string
reference in the memory note `picasso-shipping-methods`.

## Sheets (monthly account tracking) + warehouse split
`backend/src/services/sheetCategories.ts` classifies each Shopify line item into a category
(UV, DTF, Custom Shirt, Sweatshirt, Sublimation, DTF Ink, Powder, DTF Film, Heat Tape, Teflon,
… dynamic ones by product name). Inch-kind vs count-kind. `Order.categoryMeasures` stores the
precomputed `{categoryKey: value}` per order so Sheets sums stored numbers. UV & DTF are
**split** across warehouses (Promo=base, Cheetah/Houston/Mesquite) via `SheetEntry.splitPct`,
pulled from DTF Monitor (`/sheets/pull-split`).

## Finance tab (`backend/src/routes/finance.ts`, `frontend/src/components/FinancePanel.tsx`)
Per-store monthly income statements (`FinanceStatement`, `data` JSON = `{values, notes, custom, hidden}`).
- Revenue = sum of ALL income rows (fixed + custom, minus hidden — fixed 2026-09-18, it used to be
  only net sales + shipping so custom income rows didn't move it); COGS and Operating expenses =
  sum of their rows (both shown as totals); Net income = income − COGS − expenses.
- **General/Bilanço**: months × Gelir/Gider/Fark + partner Dağılım. Top tab = all stores; each
  store tab has its own "Summary". Partner splits are **effective-dated per store** (AppConfig
  `financeSplits` = `{store: [{start:YYYYMM, partners:[{name,pct}]}]}`), profit split is
  **proportional** (need not sum to 100). Edit in a store's Summary → ⚙ Settings.
- Rows: add/remove custom rows per section (Edit-rows mode); memo rows (Jasa debt, Cash balance)
  are recorded but excluded from P/L.
- **COGS auto-calc (⚙ COGS on a month)**: dynamic list of that month's Sheets categories.
  UV/DTF → pick warehouses + price/inch (only selected warehouses' inches billed); others →
  measure × unit price. Config saved per store in AppConfig `financeCogsConfig`. Opening the
  modal first pulls the latest warehouse split (throttled to **once/day/month** via AppConfig
  `financePullLog`). "Calculate & fill" is authoritative: wipes the COGS section, refills from
  the shown data, hides products not sold that month. New/unpriced categories are flagged.
- Endpoints: `/finance` (GET year, PUT upsert), `/finance/splits`, `/finance/cogs-config`,
  `/finance/cogs-measures`, `/finance/pull-split`. Data files were imported from the finance
  xlsx workbooks (Jan–Jul 2026, 10 stores).
- COGS is manual unless the operator runs ⚙ COGS. Annual "2025" summary sheets not imported.

## Purchases (Finance sub-tab, 2026-11-14) — `routes/purchases.ts`, `services/purchaseReader.ts`, `services/purchaseGrouper.ts`, `frontend/src/components/purchases/`
Supplier invoices (PDF/PNG/JPG/GIF/WEBP, ≤20 MB, ≤30 per upload) are stored in `PurchaseInvoice.fileData`
(sha256 `fileHash` unique → the same file is never added twice) and read by Claude into header + `PurchaseItem`s.
Same `requireFinance` gate as Finance. Needs Railway var **`ANTHROPIC_API_KEY`** (workspace-scoped key; without
it uploads end `failed` with that message).
- **Read**: `claude-haiku-5-5` (structured output); if `checkTotals` fails (lines ≠ subtotal, or subtotal+tax+
  shipping−discount ≠ total) it is read once more with `claude-sonnet-5-5` (server-side refusal fallback on).
  In-process queue, 2 at a time; `processing` rows are re-queued on startup. Prompt rules learned from real
  invoices: "26X13" = qty 26 × $13; a total printed on an item line isn't that line's total; US dates m/d/y.
- **Review**: status `processing → review → approved` (or `failed`). The drawer shows the original next to
  editable fields; PUT replaces the items (lines keep their group when the description is unchanged).
  Only approved invoices feed Products & prices. Approved → "Edit" = unapprove.
- **Grouping** (`category > family > variant`, fixed category list in `PURCHASE_CATEGORIES`): Haiku, text only,
  runs after each read and via `POST /purchases/group` for ungrouped lines. A description already grouped is
  copied without a model call; existing families are passed in so other suppliers' items join them.
  `PATCH /purchases/groups` = manual rename/move (by description or whole family). $0 lines ("FREE GIFT")
  are listed but excluded from price figures. Cost ≈ 0.1¢ per invoice read + grouping.
- **Paid tick (2026-11-20):** `PurchaseInvoice.paid/paidAt/paidBy`, `POST /purchases/:id/paid {paid}`; a "Paid" column with a
  checkbox in the invoice table plus an "Unpaid" filter. Finance's own bookkeeping flag — nothing else reads it.
## Print progress from the floor (DTF Monitor → `/integrations/print`)
Two modes on the same endpoint (`backend/src/routes/integrations.ts`, `X-Api-Key`):
- **Order-level (legacy)**: `{orderCode, machine, operator, printStatus}` sets the order's
  printStatus/machineName/machinistName directly (old RIPLOG "auto-complete" + Complete button).
- **Per-sheet (2026-09, agent Queue)**: `{orderCode, part, total, copies, stage: ripped|printed,
  machine, operator, fileName, printedCount}` upserts a **`Sheet`** row (`@@unique(orderId, part)`)
  and **rolls the order up**: all parts printed → `Printed`; some → `Printed 2/5`; only RIP'd →
  `RIP'd 1/5`; machineName/machinistName = comma-joined contributors. Only the exact value
  `Printed` counts as done (Not-Printed view = `printStatus != 'Printed'`), so a split order
  keeps showing as work until every sheet went through the oven. `GET /integrations/order-status`
  returns the sheets too. Stages: `downloaded` (→ `Downloaded n/N`, clears later stages = restart
  of that sheet), `ripped`, `printed`. `urgent: true` (file name began with `++`) sets `Order.urgent`;
  it is never un-set by the integration (manual choice). Chase list sorts urgent first within a flag.
- **RUSH (2026-10-09):** a file name starting with `+++` is RUSH — one level above urgent
  (`++`). The floor sends `rush: true`; OT sets `Order.rush` (never un-sets it; no manual edit —
  it is the floor's flag). Shown as an orange RUSH tag next to the order number + orange row stripe,
  in the chase list (sorted rush → urgent → deadline) and the floor queue. `++` alone still = urgent.
- **Reprints (2026-09-25):** a per-sheet `printed` call with `reprint: true` (file name contains
  `REPRINT`, detected by DTF Monitor) does NOT overwrite the Sheet's original printer; it increments
  `Sheet.reprints`, sets `lastReprint*`, and logs a `PrintEvent` (kind print|reprint — every confirmed
  print is logged). Rollup shows `Picasso_M_1 · R: Picasso_M_3` / `EMRE · R: ALI` in the order's
  machine/operator columns; `order-status` returns `events`. Reprint downloaded/RIP'd stages leave the
  sheet alone so the order stays `Printed`, but (since 2026-11-13) are logged as `PrintEvent`
  `reprint_downloaded` / `reprint_ripped` so they show in the ⟳ history (they used to vanish).
  The ⟳ popover renders in `<body>` (portal, fixed position) — inside the table cell it was clipped.
- **Times of the floor's actions (2026-10-02):** `Order.printStatusAt` = when the print status last
  changed (set by the per-sheet rollup from the sheets' `downloadedAt`/`rippedAt`/`printedAt`/
  `lastReprintAt`, by the legacy order-level call, and by a manual edit of the Print column; null
  when cleared). The Print column shows it under the status ("2:41 PM" today, "Sep 26, 2:41 PM"
  otherwise — Texas time). `PrintEvent` now logs EVERY stage (`downloaded` | `ripped` | `print` |
  `reprint`) with machine + operator, and the ⟳ popover lists them newest-first; steps from before
  this change are rebuilt from the Sheet timestamps (`timeline()` in `PrintHistoryButton.tsx`).
- **Floor queue** (sidebar, everyone): DTF Monitor's per-machine board proxied via `GET /chase/floor`
  (server-side fetch of `<DTF_MONITOR_URL>/api/queue/all` with `DTF_MONITOR_API_KEY`) so no second login.
- **Chase list** (`backend/src/routes/chase.ts` → `GET /chase`, `frontend/src/components/ChasePanel.tsx`,
  sidebar "🔥 Chase list", visible to everyone): orders with `status NEW`, deadline in
  [today−3d, end of today] (Texas) and `printStatus != Printed`, each with the stage it is stuck
  in (`not_started` / `downloaded` / `ripped` / `partial`), who/where, and a flag: overdue → late;
  not started & due ≤ 2 h → warn; Downloaded 30/60 min, RIP'd 45/90, partial 45/90 → warn/late.
  Sorted late → warn → ok, refetches every 30 s, "Day is clean" when empty.
  **Settings** (panel ⚙, AppConfig `chaseSettings`, `GET/PUT /chase/settings`, PUT = ADMIN):
  `lookbackDays` (default **0 = today only** — prod has ~40 unmarked orders/day and ~130 in the
  previous 3 days, all of which show as late if the window is widened), `notStartedWarnMin`,
  and `[warn, late]` minutes for downloaded / ripped / partial. Rows have **"Mark printed"**
  (= `PATCH /orders/:id {printStatus:"Printed"}`, same role permissions as the table) to clear
  orders that were printed but never recorded by the old flow.

## Stock Inventory (`backend/src/routes/stock.ts`, `services/stock*.ts`, `frontend/src/components/stock/`, built 2026-10-31)
Consumables (ink, film, powder…) per warehouse; replaces the separate PHP "DTF Stock" site. Sidebar
tab, **visible to every OT user** (no second login). Changing stock from the web needs
`User.canManageStock` (ADMIN always; checkbox in Admin → Users). Telegram settings = ADMIN.
- **Warehouses + machines are mirrored from DTF Monitor** (`GET <DTF_MONITOR_URL>/api/integrations/warehouses`)
  into `StockWarehouse`: every 5 min, on opening the tab (60 s stale) and via a button. New ones appear
  by themselves; removed ones go `active=false` and keep stock + history. An empty answer never
  deactivates anything. There is no rename: a renamed warehouse is a new one, stock stays on the old row.
- **All quantity changes go through `services/stock.ts`**: one conditional `UPDATE … WHERE quantity >= q`
  (so no negative stock, also a DB CHECK) + a `StockMovement` with before/after. Lists are all-or-nothing.
  `StockBatch.requestKey` makes every list idempotent: retries/double clicks/the agent's outbox can't
  deduct twice. Kinds: stock | consumption | transfer | reversal | adjustment. History can reverse a consumption or a stock-in (refused if that stock is already gone). The "Correct stock" tab sets a level to the real count; an adjustment never counts as usage. Lock order is fixed (product id, warehouse id).
- **Machine usage**: `/integrations/stock/{state,use,undo}` (`X-Api-Key`), called only by the DTF Monitor
  server, which adds the warehouse from its machine record. Agents have no login: machine + operator
  identify who. Undo = same machine within 15 min; later a manager reverses it in History.
- **Low-stock threshold**: `StockProduct.minStock` is the default; `StockLevel.minStock` (nullable) overrides it for one warehouse. Always read `level.minStock ?? product.minStock`. `StockLevel.tracked=false` = that warehouse doesn't keep the product: never low/out, no alert, hidden from its lists and agents while its quantity is 0.
- **Categories**: AppConfig `stockCategories`, added/renamed/deleted in the Products tab. DTF and UV are locked: an agent's Stock tab opens on its machine's type, but every machine can reach every category. A category in use cannot be deleted.
- **Telegram**: `stockJobs.ts` (every minute) sends low-stock crossings, the daily report at `summaryTime`
  (Texas) and, only if `notifyUsage` is on (off by default — too noisy), a message per usage; each is a
  checkbox in Stock settings. `stockBot.ts` long-polls on its own loop and answers `/menu` with report buttons
  (summary, stock per warehouse, low/out, today's usage, weekly, by machine, by person, received today, month CSV)
  plus typed commands in TR/EN/ES. **The inline menu is always the chat's last message** (`repostMenu`): after any
  message in the chat, report, alert or daily report the old menu is deleted and a new one sent (AppConfig
  `stockTelegramMenu` holds its id). Seeing members' messages needs the bot's group privacy off. Lists are grouped by category. Token: `TELEGRAM_BOT_TOKEN` or the Stock
  settings (never returned by the API). Nothing is queued while disabled. Only ONE app may poll a bot token:
  stop the old PHP site's cron before enabling it here.
- **This tab is the exception to "English only"**: it has en/tr/es (`components/stock/i18n.ts`, per browser).
  Its look (paper + mint + CMYK line, from the old stock app) lives in `components/stock/stock.css`, scoped under `.sk`.

### Shopify-linked stock (Cheetah T-shirts, 2026-11-07)
`services/stockShopify.ts`, called from `processWebhook` (a stock failure never fails the order). A product with
`StockProduct.shopifyKey` = `"store|product title|variant title"` (lowercased, e.g.
`cheetah|gildan light cotton t-shirt|large/black`; variant words sorted, hyphens split, number-only words
dropped, so "Dark Grey Heather" = "Heather Dark Grey" and "navy-1" = "Navy" — `shopifyKeyOf`) is taken out of the warehouse **named like the store code**
(CHEETAH) when the order webhook arrives (consumption, actor "Shopify", source `shopify`, note `Shopify #C…`),
applied once per order (StockBatch `shopify:<STORE>:<orderId>`); a cancellation reverses those movements once.
Shopify sales are never refused: if the count is short, stock stops at 0 and the note says "N not in stock".
Walk-in sales = ordinary stock out. Shopify's own inventory is NOT updated (our app is the stock of record).
Seeded by migration `20261107120000_stock_shopify_tshirts`: Bella Canvas 3001 (72) + Gildan 3000 (96; Heather Dark Grey S
added by `20261107140000_stock_gildan_hdg_small`) in category "T-Shirt", tracked only in CHEETAH. Colors use the names Shopify puts in
ORDERS (the products CSV export has metaobject handles like `dark-grey` that do NOT match) — all 105 variants seen
in real orders matched. A linked line whose variant matches nothing is logged as StockAudit `shopify.unmatched`
(new color/renamed product → add the product / fix its `shopifyKey`). Refunds/order edits don't change stock.

## Destination routing (built 2026-12-28…30; code in production since 2026-12-30 16:00 CST with everything OFF)
**State in production (2026-12-30):** deployed on the owner's go ("order trackerin güncel halini aktif edelim …
dosya paylaşımını etkinleştirmeyelim"); the owner switched the mode to **SHADOW** (records only) in Admin › Routing at
16:07 the same day; ship-from writer OFF, File distribution off, nobody has the Dispatch permission (the 5 admins see
the page). Railway has **neither `ROUTING_ALLOW_LIVE` nor
`ROUTING_ALLOW_SHIPFROM`**, so LIVE, File distribution, moving an order and real ShipStation writes are refused even
if someone switches them on; the label-price keys (`SS_SHOPIFY_API_*`, `SHOPIFY_APP_CHEETAH_*`, `SHOPIFY_APP_PROMO_*`, read-only use) were added
at 16:16 with the owner's permission — the first read brought 1,698 ShipStation labels. The owner also set the
ship-from writer to **DRY** with refresh 10 min; the refresh request is not sent while `ROUTING_ALLOW_SHIPFROM` is
missing (it is not a read). The Dropbox folders are still the old layout — nothing in this state looks at or moves a file.
The Dispatch page shows "DTF Monitor responded 401" until DTF Monitor's routing version (`/api/route/*`) is deployed.
**State 2026-12-30 17:25 CST (later than the paragraph above — this wins):** `ROUTING_ALLOW_SHIPFROM=1` was set on
Railway at 17:20 at the owner's request, so the 10-minute ShipStation store refresh runs (first one 17:21, "A store
refresh has been initiated") and the owner CAN switch the ship-from writer to ON from Admin › Routing; it is still
**DRY** (writes nothing). `ROUTING_ALLOW_LIVE` is still NOT set (LIVE, File distribution and Dispatch moves refused —
owner's go needed). DTF Monitor's routing version is live since 16:48 (its distributor off), so the Dispatch page
loads; its "waiting" numbers are incomplete until the Dropbox folders are moved to the new layout. First SHADOW
decision recorded 17:2x (TEXAS, K7). `main` is pushed to GitHub. The ShipStation test order #PRO24061 needs no
restore: ShipStation closed the Detroit record (575650518, shipped) and re-created the order (575850121) from
DTF Promo at 16:36.
New shipping orders get `shipState/shipZip/shipCountry/shipBiz` filled from now on.
Goal: a Shopify **shipping** order is printed at the production office whose label is cheapest, the label is
bought from that office's address, and nobody chooses anything. Pickup orders are never changed by the engine.
The owner's plan (Turkish, decisions + stages + test matrix): `docs/routing-plan.md` (not in git). DTF Monitor
moves the files (its CLAUDE.md, "Destination routing — file distributor").
- **Offices:** engine targets `DETROIT` / `NASHVILLE`, everything else is `TEXAS` (home office per store). Folder
  tree on Dropbox: `1-DTF/<Cheetah|Dallas|Detroit|Houston|Mesquite|Nashville>/<GLITTER|GLOW|PICKUP|SHIPPING|UV>`.
- **Decision** (`services/routing.ts`, pure, tested): cheapest office from the price table, kept at home unless the
  saving is ≥ $0.50; garment orders stay in Texas; expedited only before 16:00 **candidate-office local time**;
  per-office daily inch caps (DTF / UV), pause, work days; Sunday orders are routed normally and count against no cap.
  Price table (`priceTable.ts`) = medians of labels actually bought, fed by `labelPrices.ts` (ShipStation shipments of
  the Shopify account + Shopify Shipping label costs through ShopifyQL, per-store apps).
- **Modes** (Admin › Routing, `AppConfig` key `routing`): `OFF` (default; nothing runs, no outside call) · `SHADOW`
  (records what it would do in `Order.shadow*` + `RouteEvent`, changes nothing) · `LIVE` (assigns `Order.routeOffice`
  under a DB lock so 50 orders in one second cannot overrun a cap). `LIVE` and "File distribution" are refused unless
  the server was started with **`ROUTING_ALLOW_LIVE=1`**.
- **Files** (`routeFolder.ts`, `routeAnswer.ts`): DTF Monitor asks `POST /integrations/route` (file name + code →
  folder, reason) and `GET /integrations/route/changes`; a dispatcher's choice (`Order.printCenter`) beats every rule.
- **Dispatch page** (sidebar "Dispatch", permission `User.canDispatch`, admins always): load per office and machine
  (from DTF Monitor `/api/route/load`), find an order, send it to any of the six print centers, release a sheet from a
  machine remotely. Pickup orders can be moved too (the pickup place does not change).
- **Ship-from in ShipStation** (`services/shipFrom.ts`, `ssClient.ts`, table `ShipFromSync`, Admin › Routing section):
  for an order really assigned to Detroit/Nashville the writer sets `advancedOptions.warehouseId` of the ShipStation
  order — v1 has no partial update, so it reads the order, changes that one field and posts the whole record back
  (`/orders/createorder`), then re-reads and compares; **any other difference switches the writer OFF by itself**.
  Second look after 10 min; rewritten once if something put the old location back, then listed. Never touches orders
  that are shipped, cancelled, split/merged, or fulfilled here. The address follows the office of the first printed
  sheet's machine. Switch `OFF | DRY | ON` (`DRY` writes nothing, shows what it would write, also while the engine is
  in SHADOW); `ON` writes only when the server runs with **`ROUTING_ALLOW_SHIPFROM=1`**. Its settings are saved only
  through `PUT /routing/shipfrom` (the main routing save cannot change them). Locations: PRODUCTION DETROIT 2573557,
  PRODUCTION NASHVILLE 2632849 (detected by name).
- **ShipStation imports Shopify orders only about every 2 h 40 min** (measured 2026-12-30: median 95 min after the
  order). The writer therefore waits: one "recently imported" list call per 30 s pass, the order is written the
  minute it appears; listed as missing after 8 h. `shipFrom.refreshMinutes` (off by default, 5–240) asks ShipStation
  to refresh its stores (`POST /stores/refreshstore`) on that interval — also needs `ROUTING_ALLOW_SHIPFROM=1`.
- **Env the routing code reads:** `SS_SHOPIFY_API_KEY/SECRET` (ShipStation account of the Shopify stores — NOT the
  Etsy account's `SS_API_*`), `SHOPIFY_APP_<STORE>_CLIENT_ID/SECRET` (label costs; Cheetah and Promo exist),
  `DTF_MONITOR_URL` + `DTF_MONITOR_API_KEY`, `ROUTING_ALLOW_LIVE`, `ROUTING_ALLOW_SHIPFROM`. `SS_API_BASE` is honoured
  only for `http://127.0.0.1` / `localhost` (the rehearsal's stand-in).
- **Migrations (all additive):** `20261228100000_routing_shadow`, `20261229100000_routing_live`,
  `20261229200000_dispatch_permission`, `20261229210000_dispatch_move`, `20261230100000_ship_from`.
- **Tests:** `cd backend && npm test` (47). **Rehearsal:** `npm run rehearsal:ot` = a cut-down server on
  127.0.0.1:3200 with its own database (`ot_rehearsal`), no live keys, no scheduled jobs; DTF Monitor's
  `rehearsal/matrix.py` drives it (68 scenarios). **Local shadow on a copy of production:** `npm run routing:refresh`
  (copies new orders into local `ot_routing`, read-only on production) and `npm run routing:local` (viewer on :3100).
  `scripts/shipfrom_dry.ts` = what the writer would do, read-only against the real ShipStation account.
- **Verified on the real ShipStation account (2026-12-30):** one write, on test order #PRO24061 with the owner's go —
  only `advancedOptions.warehouseId` and `modifyDate` changed, the same order was updated, it stayed after ShipStation's
  re-sync; a store-refresh request finishes in 21–31 s. ShipStation never imports pickup orders. No other real order
  has been written.
- **Going live is staged; every step needs the owner's go** (~~deploy with mode OFF~~ done 2026-12-30 → file
  distribution at the end of a day → engine SHADOW on production → narrow LIVE pilot). Never start the full server locally against a copy of
  production data.

## Delivery (planned, mostly not built here)
PICASSO local delivery uses Shopify native Local Delivery + the EasyRoutes app, NOT a custom
build. Phase 2 (future): OT adds a `ready-to-deliver` Shopify tag when a delivery order is
printed. See memory note `delivery-feature` / the plan file.

## Conventions & gotchas
- **Deploy is `railway up`, not git.** Committing is separate (do it when the user asks).
- Setting Railway env vars that contain leading-slash paths from **Git Bash** gets MSYS-mangled
  (e.g. `/PRODUCTION` → `C:/Program Files/Git/PRODUCTION`). Prefix with `MSYS_NO_PATHCONV=1`
  or use the Railway MCP.
- Prefer the ⚙/settings and per-store config patterns already established; keep user-facing
  strings in **English** (the app is English even though we chat in Turkish).
- Deeper point-in-time notes live in `~/.claude/.../memory/` (local only). This CLAUDE.md is
  the portable source of truth — prefer updating it.

## Etsy side: Shopify | Etsy switch, work types (2026-12-11)
- The sidebar has a **SHOPIFY | ETSY** switch (`Sidebar.tsx` `platform`, remembered in localStorage `ot_platform`).
  Everything older is the Shopify side; the Etsy side = one page per **work type**: Embroidery, Custom DTF, Laser, Apparel
  (`components/embroidery/kinds.ts`, server twin `config/etsyKinds.ts` — keep in sync). Access for all four = the old
  Etsy access (`canViewEmbroidery`, labelled **Etsy** in Admin › Users since 2026-12-14 — one flag opens all four Etsy pages; or the EMBROIDERY role); `EmbroideryOnlyPage` shows the four pages with a sidebar.
- **One table for all Etsy orders** (`EmbOrder`, name kept): the ShipStation sync stores EVERY order and tags it with
  `kinds[]` from the **EmbKindRule** table (first match by position wins; `field` sku|name, case-insensitive regex;
  items carry their `kind`; OTHER only when nothing matched). Seeded rules: SKU `DDTF|UVVDTF` → DTF_TRANSFER (plain
  transfer listings, no page), SKU `ORN` → LASER, name `embroider` / SKU `EMB` → EMBROIDERY, **SKU `msj` → CUSTOM_DTF**
  (the shop's marker for a customer-supplied photo/text design; a name-based custom rule pulled in wrong orders and was
  dropped), laser SKU prefixes/names → LASER, shirt-like names or SKU `SWE|comf` → APPAREL. SKU prefixes are product
  kinds (comf = Comfort Colors, SWE = sweatshirt, JWLRS/MIRR/CLIP = laser goods), not processes. UI: "Rules" button →
  `/embroidery/rules` CRUD + `POST /embroidery/reclassify` (re-runs rules over stored items).
- All `/embroidery/*` endpoints take `?kind=` (default EMBROIDERY): orders/meta/options filter by kind; `EmbOption` is
  per `kind`. Manual columns per kind come from `KIND_COLUMNS`; keys that are real columns (customerService, orderStatus,
  designStatus, logoOrText, preparedBy, printStatus) are columns, the rest (csNote, info, designerNote, replies,
  printedOutBy, cancelReason, packStatus, …) live in `EmbOrder.fields` JSON. `printStatus` PRINTED is "produced" for
  every kind (scan works for all); since 2026-12-30 the column is called **Print status** on every page and every
  page's list has PRINTED (Laser's said DONE, which "To do" never understood — migration
  `20261230150000_etsy_print_status_everywhere` renamed it). Views per kind in `KIND_VIEWS` (nodesign = embroidery only).
- **To do start per kind:** `EMB_TODO_FROM_<KIND>` (e.g. `EMB_TODO_FROM_LASER=2026-12-11`) overrides `EMB_TODO_FROM`;
  Laser/Apparel start on the go-live day because nobody tracked them before.
- **Where a page's lists start (2026-12-30):** `LIST_FROM` in routes/embroidery.ts — Custom DTF, Laser and Apparel
  list only orders bought from **2027-01-01** (Texas midnight, `orderDate`) on, in EVERY view; Embroidery has no start.
  `EMB_LIST_FROM_<KIND>=YYYY-MM-DD` moves it, any non-date value ("off") removes it. A search (`q`) ignores the start,
  so an older order is still found by its number; `meta.listFrom` → the grey line above the table.
- **Re-sends without item lines (2026-12-30):** a re-send made by hand in ShipStation (same order number, new label)
  often has NO items, so it matched no rule (kind OTHER) and was on no page — 38 such records by 2026-12-28, 37 of
  them repeats of Embroidery/Laser orders. `upsertSsOrder` now gives an item-less order the items, products and kinds
  of the record it repeats (and fills an item-less twin when the order with items arrives later); the migration did
  the same for the stored ones. Its `orderDate` is the day it was made in ShipStation, not the first purchase. The
  28 Embroidery re-sends that already had a label then were set PRINTED by the migration (`printedBy` "Re-send (not
  listed before)") so Embroidery's To do did not grow; re-sends made after that show in To do like any order.
- **Scan and a number that exists twice:** `scanTarget` picks the newest record that still has to be produced
  (not PRINTED / CANCELED / cancelled); all printed → "already". ShipStation's own barcode (`^#^<orderId>^`) is exact.
  The scan result shows the page the order is on.
- **Example rows (2026-12-30, temporary):** the owner asked for one example row on each page that starts in 2027.
  `EXAMPLE-CUSTOMDTF`, `EXAMPLE-LASER`, `EXAMPLE-APPAREL` — `ssOrderId` -1/-2/-3 (the sync never produces a negative
  id), shop "EXAMPLE (not a real order)", dated 2027-01-01, label "YES" so they sit in To do; typing the number on the
  Scan printed tab marks it PRINTED. Remove them when the owner says so: `DELETE FROM "EmbOrder" WHERE "ssOrderId" < 0;`
  (a small migration).
- **Still on no page (2026-12-28 count):** doormats (SKU `DOR…`, 7 orders, kind OTHER) and plain DTF transfer
  listings (kind DTF_TRANSFER, 4 orders). Ask the owner before giving them a page or a rule.
- **Look at the Etsy pages locally:** `ETSY_LOCAL_DB=ot_etsy_test npx ts-node --transpile-only scripts/etsy_local.ts`
  → http://127.0.0.1:3300 (only `/auth` + `/embroidery`, every key blanked, no jobs; logins in the file header).
  The scratch database: `prisma migrate deploy` on an empty one, then load the `Emb*` tables from a local copy.
  `npm test` runs `tests/*.test.ts`.
- **Custom DTF** = the "NEW PHOTO CUSTOM" sheet (Nov+Dec 2026 imported: 414 orders, print date → PRINTED by "old sheet",
  USAMA → Prepared by). Its text columns (Information / What the designer wrote / Replies from messengers) are free text.
- The same order number more than once in ShipStation = the product was sent again with a new label (**↻ Resend**
  badge from `copies` in the orders response).
- **Check tracking (2026-12-12), every Etsy list:** `services/trackingCheck.ts` asks ShipStation **v2** (`SS_V2_API_KEY`,
  header `API-Key`) where each labelled order of the current list is. The v2 `/tracking` endpoint needs a plan upgrade,
  and listing all labels (`/v2/labels?created_at_start=`) takes 5–45 s per page, so it goes **order by order**:
  `/v2/shipments?external_shipment_id=<orderNumber>` → `/v2/labels?shipment_id=` → newest live label →
  `/v2/labels/{id}/track` (~1 s per order, 4 at a time; 176 orders ≈ 45 s). One job at a time (`POST
  /embroidery/tracking/check` {kind, view, shop, q}; progress + per-status counts of the list from `GET
  /embroidery/tracking/status`). Result on the order: `trackStatus` (v2 codes DE delivered, SP parcel locker, IT in
  transit, AT attempt, AC accepted, NY not in system, EX exception, UN; ours NL no label, ERR), `trackDesc`,
  `trackEvent(At)`, `trackCheckedAt`, `trackingNumber`, `carrier` → the **Tracking** builtin column (next to Label
  created). The bar's status chips filter the list (`?track=DE,IT`); **✓ Mark N as PRINTED** = `POST
  /embroidery/tracking/mark-printed` over the open orders of the list with those statuses. Which statuses count as
  "shipped" is the operator's call (so far: Embroidery = In transit + Delivered, Custom DTF = Delivered only).
- Theme: `theme.tsx` + `theme-liquid.css` = optional "Liquid" look under `html[data-ot-theme="liquid"]` (toggle in the
  top bar, localStorage `ot_theme`); the classic stylesheet is untouched — delete the two files to drop it.

## Embroidery (sidebar 🧵, 2026-11-14)
Replaces the hand-filled Google Sheet "EMB-EMBROIDERY ORDERS".
- **Access:** ADMIN, users with the `canViewEmbroidery` flag (Admin → Users, like Reports/Sheets/Staff), and the built-in
  **EMBROIDERY role**, which sees ONLY this page: `App.tsx` renders `EmbroideryOnlyPage` for it and `requireAuth` answers
  403 to that role on every API except `/embroidery` and `/auth` (role comes from the JWT, so a role change applies at
  the next login).
- **Orders from ShipStation** (API v1, Basic auth `SS_API_KEY`/`SS_API_SECRET`; all ~50 Etsy shops are ShipStation
  stores). `services/embroiderySync.ts` polls `/orders?modifyDateStart=` every 3 min (cursor `EmbSyncState.ss_modify_since`,
  10 min overlap; first run = last 30 days). An order is kept when any item name matches `/embroider/i` OR its SKU has the
  word `EMB` (`\bEMB\b`, since 2026-11-20: the same listing is titled "Applique…" in one shop and "…Embroidered…" in
  another; "Embarrassed" must not match). An order the sync skipped doesn't come back on its own (only modified orders are
  polled) — search its number and press **Import … from ShipStation** (`POST /embroidery/import`). Column headers sort
  (`?sort=&dir=`, server-side; `design` = file count, sorted in JS). Date = `paymentDate` (Etsy purchase; ShipStation `orderDate` can be a later
  re-import). ShipStation dates are Pacific, no offset. Product = `productType(name)` (SWEATSHIRT / Towel / BAG / SHIRT-POLO …).
  Shipped/cancelled follow ShipStation; a cancelled order gets orderStatus CANCELED and, unless printed,
  printStatus CANCELED (only when empty — hand-picked values stay). No webhook (polling is enough;
  ShipStation webhooks only send a resource URL anyway). Rate limit 40 req/min — `ssGet` waits on 429.
- **Designs from Dropbox** (`services/embroideryDropbox.ts`): one root folder per Etsy page — `EMB_DROPBOX_PATH`
  (Embroidery, `/PRODUCTION/EMBROIDERY/ORDER`) and `EMB_DROPBOX_PATH_<KIND>` (since 2026-12-14 `EMB_DROPBOX_PATH_LASER=
  /PRODUCTION/DERI/ORDER`, ~14k files; set one for CUSTOM_DTF/APPAREL to give them a Design column too, plus
  `bi("design")` in `KIND_COLUMNS` and `nodesign` in `KIND_VIEWS`). Each root is listed recursively, then
  `list_folder/continue` every minute (cursors `dbx_cursor` / `dbx_cursor_<KIND>`); `EmbDesignFile.kind` says which
  root a file came from and a page only shows its own root's files. Same team-namespace auth as DTF Monitor
  (`DROPBOX_APP_KEY/SECRET/REFRESH_TOKEN`, `DROPBOX_ROOT_NS`). Order number from the file name (`orderNumberIn`: 10-digit
  Etsy receipt or Amazon 3-7-7) → `EmbDesignFile.orderNumber`; joined by number, so a design uploaded before the order syncs
  still links. Link = `/embroidery/design/:id?token=` → 302 to a Dropbox temporary link.
- **PRINTED by barcode**: "Scan printed" tab keeps focus in one box (USB scanner types + Enter) → `POST /embroidery/scan`
  (order number, or ShipStation orderId); unknown numbers are looked up in ShipStation once. Records printedBy/printedAt.
  ShipStation's own packing-slip `[Barcode]` ("Scan to View") reads `^#^<orderId>^` — the scan maps it to ssOrderId.
  Fallback barcode image: public `GET /barcode/<code>.png` (Code 128, bwip-js; plain path because ShipStation's slip
  renderer showed nothing for a query-string image URL).
  `ssOrderId` is int4 — never put a 10-digit order number into it (it overflowed once and hung the request).
- Manual columns (customer service, order status, design status, logo/text, prepared by, print status) use `EmbOption`
  lists with pill colors, edited from "Edit lists". Prepared By stays manual (the designer). A choice added without a
  colour (the "+ Add choice…" in a pill or "Edit lists") gets one the column doesn't use yet from `OPTION_PALETTE`
  (routes/embroidery.ts); the `option_colors` migration (2026-12-12) recoloured the ones that were still default grey.
- **Views:** the floor buys every label in the morning, then embroiders. ShipStation "shipped" = label created (or marked
  shipped), so the column is called "Label created" and **To do = label created + not PRINTED/CANCELED**, labels from
  `EMB_TODO_FROM` (YYYY-MM-DD, default 2026-11-01; the November sheet was imported, older labels were handled on paper) on. Other views:
  No design yet, No label yet, Printed, Label created, Cancelled, All (`VIEW_WHERE` in routes/embroidery.ts).
- **↗ next to the order number** opens ShipStation's order search for that number (ShipStation has no direct order link;
  the order page URL uses an internal key the API doesn't give). Host = `SS_WEB_URL` (account's `https://shipNN.shipstation.com`).
- **CANCELED is one state**: picking (or clearing) CANCELED in order status or print status sets (clears) the other
  (PATCH handler); the Cancelled view also matches orderStatus CANCELED.
- Design status **READY DESIGN** = made from a ready-made design (no Dropbox file); such orders are left out of
  the "No design yet" view. Many towels/bags are like this.
