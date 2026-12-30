import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { env } from "../env";
import { prisma } from "../db";

export interface AuthUser {
  id: string;
  email: string;
  role: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signToken(user: AuthUser): string {
  return jwt.sign(user, env.jwtSecret, { expiresIn: "7d" });
}

/** Require a valid JWT. Populates req.user. Accepts a `?token=` query param too,
 *  so <img>/<a> tags (which can't set headers) can authenticate. */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.get("Authorization") || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : typeof req.query.token === "string"
      ? req.query.token
      : "";
  if (!token) {
    res.status(401).json({ status: "error", message: "Missing token" });
    return;
  }
  try {
    const payload = jwt.verify(token, env.jwtSecret) as AuthUser;
    req.user = { id: payload.id, email: payload.email, role: payload.role };
    // the EMBROIDERY role reaches only the Embroidery API (and its own login session)
    if (payload.role === "EMBROIDERY" && !["/embroidery", "/auth"].includes(req.baseUrl)) {
      res.status(403).json({ status: "error", message: "Not available for the Embroidery role" });
      return;
    }
    next();
  } catch {
    res.status(401).json({ status: "error", message: "Invalid or expired token" });
  }
}

/** Require the user to have Reports access (admins always do; others need the
 *  canViewReports flag, which isn't in the token, so we check the DB). */
export async function requireReports(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    res.status(401).json({ status: "error", message: "Not authenticated" });
    return;
  }
  if (req.user.role === "ADMIN") { next(); return; }
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { canViewReports: true } });
  if (!u?.canViewReports) {
    res.status(403).json({ status: "error", message: "Reports access required" });
    return;
  }
  next();
}

/** Require stock-management rights (admins always have them; others need the
 *  canManageStock flag). Viewing stock only needs a login. */
export async function requireStockManager(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    res.status(401).json({ status: "error", message: "Not authenticated" });
    return;
  }
  if (req.user.role === "ADMIN") { next(); return; }
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { canManageStock: true } });
  if (!u?.canManageStock) {
    res.status(403).json({ status: "error", code: "forbidden", message: "Stock management access required" });
    return;
  }
  next();
}

/** Require the user to have Sheets access (admins always do; others need the
 *  canViewSheets flag). */
export async function requireSheets(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    res.status(401).json({ status: "error", message: "Not authenticated" });
    return;
  }
  if (req.user.role === "ADMIN") { next(); return; }
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { canViewSheets: true } });
  if (!u?.canViewSheets) {
    res.status(403).json({ status: "error", message: "Sheets access required" });
    return;
  }
  next();
}

/** Require the user to have Staff access (admins always do; others need the
 *  canViewStaff flag). */
export async function requireStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    res.status(401).json({ status: "error", message: "Not authenticated" });
    return;
  }
  if (req.user.role === "ADMIN") { next(); return; }
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { canViewStaff: true } });
  if (!u?.canViewStaff) {
    res.status(403).json({ status: "error", message: "Staff access required" });
    return;
  }
  next();
}

/** Require Etsy access — every Etsy page (Embroidery, Custom DTF, Laser, Apparel). Admins always
 *  have it; others need the canViewEmbroidery flag (shown as "Etsy" in Admin › Users). */
export async function requireEmbroidery(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    res.status(401).json({ status: "error", message: "Not authenticated" });
    return;
  }
  if (req.user.role === "ADMIN" || req.user.role === "EMBROIDERY") { next(); return; }
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { canViewEmbroidery: true } });
  if (!u?.canViewEmbroidery) {
    res.status(403).json({ status: "error", message: "Etsy access required" });
    return;
  }
  next();
}

/** Require the user to have Finance access. Unlike the other tabs, admins do NOT
 *  get it automatically — Finance is sensitive, so EVERY user (admins included)
 *  needs the canViewFinance flag, and granting that flag is password-protected. */
export async function requireFinance(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    res.status(401).json({ status: "error", message: "Not authenticated" });
    return;
  }
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { canViewFinance: true } });
  if (!u?.canViewFinance) {
    res.status(403).json({ status: "error", message: "Finance access required" });
    return;
  }
  next();
}

/** Require the authenticated user to have one of the given roles. */
export function requireRole(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ status: "error", message: "Not authenticated" });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ status: "error", message: "Insufficient permissions" });
      return;
    }
    next();
  };
}

/** Dispatch screen (every print center's load; later: moving an order to another print
 *  center). Admins always have it; others need the canDispatch flag the owner grants. */
export async function requireDispatcher(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    res.status(401).json({ status: "error", message: "Not authenticated" });
    return;
  }
  if (req.user.role === "ADMIN") { next(); return; }
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { canDispatch: true } });
  if (!u?.canDispatch) {
    res.status(403).json({ status: "error", code: "forbidden", message: "Dispatch access required" });
    return;
  }
  next();
}
