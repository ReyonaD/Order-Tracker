// LOCAL ONLY — look at the Etsy pages on this computer without starting the real server.
//   ETSY_LOCAL_DB=ot_etsy_test npx ts-node --transpile-only scripts/etsy_local.ts   → http://127.0.0.1:3300
// Only /auth and /embroidery are mounted, on a scratch database (never `order_tracker` or a
// copy you want to keep). Every key of backend/.env is blanked first, so nothing here can
// reach ShipStation or Dropbox, and no job runs (no sync, no tracking check).
// Log in: etsy@local.test / etsy (ADMIN)   ·   floor@local.test / etsy (EMBROIDERY role: Etsy pages only)
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
const file = dotenv.parse(fs.readFileSync(path.resolve(__dirname, "../.env")));
const db = process.env.ETSY_LOCAL_DB || "";
if (!/^ot_[a-z_]*test$/.test(db)) throw new Error("set ETSY_LOCAL_DB to a scratch database whose name ends in 'test'");
const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("EMB_LIST_FROM")));
for (const k of Object.keys(file)) process.env[k] = "";
Object.assign(process.env, keep);
process.env.DATABASE_URL = (file.DATABASE_URL || "").replace(/\/[a-z_]+(\?|$)/, `/${db}$1`);
if (!/@(localhost|127\.0\.0\.1):5544\//.test(process.env.DATABASE_URL)) throw new Error("backend/.env does not point at the local dev database server");
process.env.JWT_SECRET = file.JWT_SECRET || "etsy-local";

async function main() {
  const bcrypt = (await import("bcryptjs")).default;
  const express = (await import("express")).default;
  const { prisma } = await import("../src/db");
  const { authRouter } = await import("../src/routes/auth");
  const { embroideryRouter } = await import("../src/routes/embroidery");
  const passwordHash = await bcrypt.hash("etsy", 8);
  for (const [email, name, role] of [["etsy@local.test", "Local Admin", "ADMIN"], ["floor@local.test", "Local Floor", "EMBROIDERY"]] as const) {
    await prisma.user.upsert({ where: { email }, create: { email, name, passwordHash, role, active: true }, update: { name, passwordHash, role, active: true } });
  }
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use("/api/auth", authRouter);
  app.use("/api/embroidery", embroideryRouter);
  app.use("/auth", authRouter);
  app.use("/embroidery", embroideryRouter);
  const dist = path.resolve(__dirname, "../../frontend/dist");
  if (fs.existsSync(path.join(dist, "index.html"))) app.use(express.static(dist));
  app.use((req, res) => {
    if (req.method === "GET" && (req.headers.accept || "").includes("text/html") && fs.existsSync(path.join(dist, "index.html"))) res.sendFile(path.join(dist, "index.html"));
    else res.status(404).json({ status: "error", message: "Not part of the local Etsy server" });
  });
  const port = Number(process.env.ETSY_LOCAL_PORT) || 3300;
  app.listen(port, "127.0.0.1", () => console.log(`Etsy pages (local, ${db}) on http://127.0.0.1:${port}`));
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
