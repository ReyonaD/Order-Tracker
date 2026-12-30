import { Store } from "@prisma/client";
import { classifyWebhook, ShopifyOrderPayload } from "./shopify";
import { handleOrderCreation } from "./orderCreation";
import { handleFulfillment } from "./fulfillment";
import { handleCancellation } from "./cancellation";
import { restockCancelledShopifyOrder, stockForShopifyOrder } from "./stockShopify";
import { recordDecision, voidDecision } from "./routingStore";

export interface ProcessResult {
  kind: "creation" | "fulfillment" | "cancellation";
  result: { status: string; orderName?: string };
  unmatched: boolean; // fulfillment/cancellation whose order isn't in the DB (yet)
}

/**
 * Route a webhook payload to the right handler. Used by the live webhook endpoint
 * and by the reprocess action, so both behave identically.
 */
export async function processWebhook(
  store: Store,
  topic: string,
  data: ShopifyOrderPayload
): Promise<ProcessResult> {
  const kind = classifyWebhook(topic, data);
  let result: { status: string; orderName?: string; id?: string };

  if (kind === "cancellation") {
    result = await handleCancellation(store.id, data);
  } else if (kind === "fulfillment") {
    result = await handleFulfillment(store.id, data);
  } else {
    result = await handleOrderCreation(store, data);
  }

  // Shopify-linked stock (blank T-shirts). Never lets a stock problem fail the order itself.
  try {
    if (kind === "cancellation") await restockCancelledShopifyOrder(store, data);
    else if (kind === "creation") await stockForShopifyOrder(store, data);
  } catch (e) {
    console.warn(`Shopify stock (${store.code} ${data.name ?? ""}):`, (e as Error).message);
  }

  // Routing: decide once for a new shipping order (SHADOW: only noted; LIVE: assigned).
  // Not awaited — it must never slow down or fail the webhook — and a no-op while routing
  // is OFF (the default). A cancelled order gives its inches back to the office's quota.
  if (kind === "creation" && result.id) {
    recordDecision(result.id).catch((e) => console.warn(`Routing (${store.code} ${data.name ?? ""}):`, (e as Error).message));
  } else if (kind === "cancellation" && result.id) {
    voidDecision(result.id).catch((e) => console.warn(`Routing, cancellation (${store.code} ${data.name ?? ""}):`, (e as Error).message));
  }

  const unmatched = result.status === "not_found";
  return { kind, result, unmatched };
}
