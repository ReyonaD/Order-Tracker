// LOCAL ONLY — environment of the closed-loop rehearsal (plan stage A2). Imported first, so
// it runs before any module reads its settings: the rehearsal gets its own database
// (ot_rehearsal, a copy without real orders) and NONE of the live keys — nothing in this
// process can reach ShipStation, Shopify, Dropbox, Telegram or the live DTF Monitor.
import dotenv from "dotenv";
import fs from "fs";
import path from "path";

const file = dotenv.parse(fs.readFileSync(path.resolve(__dirname, "../.env")));
const local = file.DATABASE_URL || "";
if (!/@(localhost|127\.0\.0\.1):5544\/ot_routing(\?|$)/.test(local)) throw new Error("backend/.env does not point at the local copy — refusing to run the rehearsal");

export const REHEARSAL_KEY = "rehearsal-local-key";
export const OT_PORT = Number(process.env.REHEARSAL_OT_PORT) || 3200;
export const MONITOR_URL = process.env.REHEARSAL_MONITOR_URL || "http://127.0.0.1:8100";

for (const k of Object.keys(file)) process.env[k] = ""; // every key of .env is blanked first…
process.env.DATABASE_URL = local.replace(/\/ot_routing(\?|$)/, "/ot_rehearsal$1"); // …then only these are set
process.env.JWT_SECRET = file.JWT_SECRET || "rehearsal";
process.env.INTEGRATION_API_KEY = REHEARSAL_KEY;
process.env.DTF_MONITOR_URL = MONITOR_URL;
process.env.DTF_MONITOR_API_KEY = REHEARSAL_KEY;
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.SKIP_WEBHOOK_VERIFICATION = "true"; // test orders are posted without a Shopify signature
process.env.ROUTING_ALLOW_LIVE = "1"; // LIVE mode and file distribution exist only here
process.env.PORT = String(OT_PORT);
// The ship-from writer talks to a stand-in ShipStation on this machine (rehearsal/fake_shipstation.py
// in DTF Monitor's worktree) — ssClient.ts accepts no other host than the real one or loopback.
if (process.env.REHEARSAL_SS_URL) {
  process.env.SS_API_BASE = process.env.REHEARSAL_SS_URL;
  process.env.SS_SHOPIFY_API_KEY = "rehearsal";
  process.env.SS_SHOPIFY_API_SECRET = "rehearsal";
  process.env.ROUTING_ALLOW_SHIPFROM = "1";
}
