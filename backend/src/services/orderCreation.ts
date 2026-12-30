import { Store } from "@prisma/client";
import { prisma } from "../db";
import { calculateDeadline } from "./deadline";
import { determineItemTypes, shouldAutoLoad } from "./itemTypes";
import { resolveShipping } from "./shipping";
import { orderSheetValues } from "./sheetCategories";
import {
  ShopifyOrderPayload,
  buildOrderUrl,
  extractOrderId,
  extractShipTo,
  normalizeOrderName,
} from "./shopify";

export interface CreationResult {
  status: "created" | "duplicate";
  orderName: string;
  orderId: string;
  id: string; // our own row id
}

/**
 * Handle an orders/create webhook. Idempotent: uses shopifyOrderId as the unique
 * key, so a duplicate delivery updates the existing row instead of creating a new one.
 */
export async function handleOrderCreation(
  store: Store,
  data: ShopifyOrderPayload
): Promise<CreationResult> {
  const orderName = normalizeOrderName(String(data.name || ""));
  const orderId = extractOrderId(data);

  const shipping = resolveShipping(store.code, data.shipping_lines);
  const orderDate = new Date(data.created_at || Date.now());

  const { deadlineAt, deadlineHour } = calculateDeadline({
    orderDate,
    timezone: store.timezone,
    cutoffHour: shipping.isPickup ? store.pickupCutoffHour : store.shippingCutoffHour,
    isPickup: shipping.isPickup,
    shippingMethod: shipping.shippingMethod,
  });

  const itemTypes = determineItemTypes(data.line_items || []);
  // Precompute the per-category sheet values once, so the Sheets page can sum
  // stored numbers instead of re-classifying every line item on each open.
  const categoryMeasures = orderSheetValues(data.line_items || []);
  const orderUrl = buildOrderUrl(store.shopifyIdentifier, orderId);
  // Sample / T-shirt orders don't need a design-file upload, so they're
  // auto-marked "Uploaded" (matches the original sheet behavior on column H).
  const autoUploadStatus = shouldAutoLoad(itemTypes.displayText) ? "Uploaded" : null;

  // Shopify order total (total_price), fall back to current_total_price.
  const rawTotal = data.total_price ?? data.current_total_price;
  const totalPrice = rawTotal != null && !isNaN(Number(rawTotal)) ? Number(rawTotal) : null;
  const shipTo = extractShipTo(data);

  const existing = await prisma.order.findUnique({
    where: { shopifyOrderId: orderId },
    select: { id: true },
  });

  const saved = await prisma.order.upsert({
    where: { shopifyOrderId: orderId },
    create: {
      shopifyOrderId: orderId,
      orderName,
      storeId: store.id,
      storeCode: store.code,
      shippingMethod: shipping.shippingMethod,
      displayShippingMethod: shipping.displayShippingMethod,
      isPickup: shipping.isPickup,
      orderDate,
      deadlineAt,
      deadlineHour,
      itemTypes: itemTypes.types,
      lineItems: (data.line_items as object[]) ?? undefined,
      categoryMeasures,
      totalPrice,
      orderUrl,
      status: "NEW",
      uploadStatus: autoUploadStatus,
      ...shipTo,
    },
    update: {
      // On a re-delivery, refresh Shopify-sourced fields but never clobber
      // manual workflow columns (designer, machinist, notes, status).
      orderName,
      shippingMethod: shipping.shippingMethod,
      displayShippingMethod: shipping.displayShippingMethod,
      isPickup: shipping.isPickup,
      orderDate,
      deadlineAt,
      deadlineHour,
      itemTypes: itemTypes.types,
      lineItems: (data.line_items as object[]) ?? undefined,
      categoryMeasures,
      totalPrice,
      orderUrl,
      // a re-delivery without an address block must not wipe the stored destination
      ...(data.shipping_address ? shipTo : {}),
    },
    select: { id: true },
  });

  return {
    status: existing ? "duplicate" : "created",
    orderName,
    orderId,
    id: saved.id,
  };
}
