import db from "./db.server";
import { privacyRouteWrite } from "./privacy-routing.server";
import { disconnectShopifyBilling, endStoreBilling } from "./billing.server";
import { releaseStoreInTagioo, sendOrderToTagioo } from "./tagioo.server";
import { orderDeliveryPayload } from "./shopify-order-payload";
import { decodeProtectedPayload, encodeProtectedPayload } from "./protected-payload";

const POLL_INTERVAL_MS = 5_000;
const MAX_RETRY_DELAY_MS = 15 * 60_000;
let workerRunning = false;

function runOrderDeliveryWorker() {
  void flushOrderDeliveries().catch((error) => {
    console.error(`[Tagioo] order delivery worker failed: ${error.message}`);
  });
}

function deliveryId(shop, order) {
  const orderId = String(order.admin_graphql_api_id || order.id || "");
  if (!orderId) throw new Error("Shopify order is missing an ID.");
  return `${shop}:${orderId}`;
}

function retryDelayMs(attempts) {
  return Math.min(MAX_RETRY_DELAY_MS, 5_000 * (2 ** Math.min(attempts, 8)));
}

export async function enqueueOrderDelivery({ shop, order, topic }) {
  await db.orderDelivery.upsert({
    where: { id: deliveryId(shop, order) },
    create: {
      id: deliveryId(shop, order),
      shop,
      topic,
      payload: encodeProtectedPayload(orderDeliveryPayload(order)),
    },
    update: {},
  });
  runOrderDeliveryWorker();
}

export async function enqueueAppUninstall(connection) {
  if (!connection) return;
  const { shop } = connection;
  const payload = encodeProtectedPayload({ ...connection, uninstalledAt: new Date().toISOString() });
  await db.$transaction([
    privacyRouteWrite(connection),
    db.orderDelivery.upsert({
      where: { id: `${shop}:app-uninstalled` },
      create: { id: `${shop}:app-uninstalled`, shop, topic: "APP_UNINSTALLED", payload },
      update: { payload, attempts: 0, nextAttemptAt: new Date(), lastError: null },
    }),
    db.session.deleteMany({ where: { shop } }),
    db.orderDelivery.deleteMany({ where: { shop, topic: { notIn: ["APP_UNINSTALLED", "PRIVACY_ROUTE"] } } }),
    db.storeConnection.deleteMany({ where: { shop } }),
  ]);
}

// An uninstall for a store this app has no connection for (a disconnect that
// half failed, say) still frees any Tagioo container left tied to it. A pending
// uninstall job for the store is kept as it is: it already frees the container.
export async function enqueueStoreRelease(shop) {
  const payload = encodeProtectedPayload({ shop, uninstalledAt: new Date().toISOString() });
  await db.$transaction([
    db.orderDelivery.upsert({
      where: { id: `${shop}:app-uninstalled` },
      create: { id: `${shop}:app-uninstalled`, shop, topic: "APP_UNINSTALLED", payload },
      update: {},
    }),
    db.session.deleteMany({ where: { shop } }),
  ]);
}

export async function deleteQueuedOrdersForShop(shop) {
  await db.orderDelivery.deleteMany({ where: { shop, topic: { notIn: ["APP_UNINSTALLED", "PRIVACY_ROUTE"] } } });
}

export async function deleteQueuedOrdersForCustomer(shop, payload) {
  const customerId = String(payload.customer?.id || "");
  const orderIds = new Set((payload.orders_to_redact || []).map(String));
  const deliveries = await db.orderDelivery.findMany({ where: { shop, topic: { notIn: ["APP_UNINSTALLED", "PRIVACY_ROUTE"] } } });
  const ids = deliveries.flatMap((delivery) => {
    try {
      const order = decodeProtectedPayload(delivery.payload);
      const queuedCustomerId = String(order.customer?.id || "");
      const queuedOrderId = String(order.id || "");
      return (customerId && queuedCustomerId === customerId) || orderIds.has(queuedOrderId)
        ? [delivery.id]
        : [];
    } catch {
      return [];
    }
  });
  if (ids.length) await db.orderDelivery.deleteMany({ where: { id: { in: ids } } });
}

export async function flushOrderDeliveries() {
  if (workerRunning) return;
  workerRunning = true;
  try {
    const deliveries = await db.orderDelivery.findMany({
      where: { nextAttemptAt: { lte: new Date() }, topic: { not: "PRIVACY_ROUTE" } },
      orderBy: { createdAt: "asc" },
      take: 10,
    });
    for (const delivery of deliveries) {
      try {
        const payload = decodeProtectedPayload(delivery.payload);
        if (delivery.topic === "APP_UNINSTALLED") {
          const reconnected = await db.storeConnection.findUnique({ where: { shop: delivery.shop } });
          const sameConnection = reconnected
            && payload.integrationToken
            && reconnected.tenantId === payload.tenantId
            && reconnected.integrationToken === payload.integrationToken;
          if (!sameConnection) {
            if (payload.integrationToken) await disconnectShopifyBilling(payload);
            // The billing call frees the container only when the store's token
            // still works (and billing is on); this frees it in every case.
            await releaseStoreInTagioo({
              shop: delivery.shop,
              before: payload.uninstalledAt || new Date(delivery.createdAt || Date.now()).toISOString(),
            });
            // A plan chosen before connecting has no connection to end it with.
            await endStoreBilling({ shop: delivery.shop });
          }
        } else {
          await sendOrderToTagioo({ shop: delivery.shop, order: payload, topic: delivery.topic });
        }
        await db.orderDelivery.delete({ where: { id: delivery.id } });
      } catch (error) {
        const attempts = delivery.attempts + 1;
        const message = error instanceof Error ? error.message : String(error);
        await db.orderDelivery.update({
          where: { id: delivery.id },
          data: {
            attempts,
            lastError: message,
            nextAttemptAt: new Date(Date.now() + retryDelayMs(attempts)),
          },
        });
        await db.storeConnection.updateMany({
          where: { shop: delivery.shop },
          data: { lastError: message },
        });
      }
    }
  } finally {
    workerRunning = false;
  }
}

const poller = setInterval(runOrderDeliveryWorker, POLL_INTERVAL_MS);
poller.unref();
const startup = setTimeout(runOrderDeliveryWorker, 0);
startup.unref();
