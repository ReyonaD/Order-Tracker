// LOCAL ONLY — Order Tracker's side of the closed-loop rehearsal (plan stage A2).
//   npm run rehearsal:ot          → http://127.0.0.1:3200
// The real webhook path, the integration API DTF Monitor calls and Admin › Routing, against
// the rehearsal database. No jobs run (stock, Telegram, embroidery, label sync) and the
// process holds no live key — see rehearsal_env.ts. Started by DTF Monitor's
// rehearsal/matrix.py; can also be run by hand to look at the screen.
import "./rehearsal_env";
import { OT_PORT } from "./rehearsal_env";
import bcrypt from "bcryptjs";
import express from "express";
import fs from "fs";
import path from "path";
import { prisma } from "../src/db";
import { authRouter } from "../src/routes/auth";
import { dispatchRouter } from "../src/routes/dispatch";
import { integrationRouter } from "../src/routes/integrations";
import { routingRouter } from "../src/routes/routing";
import { userRouter } from "../src/routes/users";
import { webhookRouter } from "../src/routes/webhooks";

async function main() {
  if (!/@(localhost|127\.0\.0\.1):5544\/ot_rehearsal(\?|$)/.test(process.env.DATABASE_URL || "")) throw new Error("not the rehearsal database — refusing to run");
  // Belt and braces: a copied database must not carry anything that can message people.
  await prisma.appConfig.deleteMany({ where: { key: { startsWith: "stockTelegram" } } });
  // The copied accounts keep their real passwords; the rehearsal logs in with its own.
  const login = { name: "Rehearsal", passwordHash: await bcrypt.hash("rehearsal", 8), role: "ADMIN" as const, active: true };
  await prisma.user.upsert({ where: { email: "rehearsal@local.test" }, create: { email: "rehearsal@local.test", ...login }, update: login });

  const app = express();
  app.use("/webhooks", webhookRouter); // before express.json: the webhook route reads the raw body
  app.use(express.json({ limit: "1mb" }));
  app.get("/health", (_req, res) => res.json({ status: "ok", rehearsal: true }));
  app.use("/auth", authRouter);
  app.use("/integrations", integrationRouter);
  app.use("/routing", routingRouter);
  app.use("/dispatch", dispatchRouter); // the dispatcher's load page reads the rehearsal monitor
  app.use("/users", userRouter); // Admin › Users, to tick the Dispatch permission
  const dist = path.resolve(__dirname, "../../frontend/dist");
  if (fs.existsSync(path.join(dist, "index.html"))) {
    // "/" opens Admin › Routing; "/?orders" opens the main page (its sidebar holds the Dispatch view).
    app.get("/", (req, res, next) => (req.query.orders !== undefined ? next() : res.redirect("/admin#routing")));
    app.use(express.static(dist));
  }
  app.use((req, res) => {
    if (req.method === "GET" && (req.headers.accept || "").includes("text/html") && fs.existsSync(path.join(dist, "index.html"))) res.sendFile(path.join(dist, "index.html"));
    else res.status(404).json({ status: "error", message: "Not part of the rehearsal server" });
  });
  app.listen(OT_PORT, "127.0.0.1", () => console.log(`Order Tracker (rehearsal) listening on http://127.0.0.1:${OT_PORT}`));
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
