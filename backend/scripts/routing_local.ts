// LOCAL ONLY — look at Admin › Routing on this computer: http://localhost:3100
// Serves the app with just the login and the routing API against the local copy (database
// ot_routing). Nothing else of Order Tracker runs here: no webhooks, no stock or Telegram
// jobs, no Dropbox or ShipStation sync. Log in with your normal Order Tracker account.
//   npm run routing:local            (fresh numbers first: npm run routing:refresh)
import "dotenv/config";
import { execSync } from "child_process";
import express from "express";
import path from "path";
import { authRouter } from "../src/routes/auth";
import { routingRouter } from "../src/routes/routing";

if (!/@(localhost|127\.0\.0\.1):5544\/ot_routing(\?|$)/.test(process.env.DATABASE_URL || "")) {
  throw new Error("DATABASE_URL is not the local routing copy (localhost:5544/ot_routing) — refusing to run");
}
const port = Number(process.env.ROUTING_LOCAL_PORT) || 3100;
const frontend = path.resolve(__dirname, "../../frontend");
console.log("building the screen…");
execSync("npx vite build --logLevel warn", { cwd: frontend, stdio: "inherit" });

const app = express();
app.use(express.json());
// Same paths as on the live system: the production build calls the API on its own origin.
app.use("/auth", authRouter);
app.use("/routing", routingRouter);
app.get("/", (_req, res) => res.redirect("/admin#routing"));
app.use(express.static(path.join(frontend, "dist")));
app.use((req, res) => {
  // a page the browser asks for → the app; anything else is an API this viewer does not have
  if (req.method === "GET" && (req.headers.accept || "").includes("text/html")) res.sendFile(path.join(frontend, "dist", "index.html"));
  else res.status(404).json({ status: "error", message: "Not available in the local routing viewer" });
});
app.listen(port, "127.0.0.1", () => console.log(`\nRouting (local copy, shadow mode): http://localhost:${port}\nCtrl+C to stop.`));
