import crypto from "node:crypto";
import db from "./db.server";
import { unauthenticated } from "./shopify.server";
import {
  fetchActiveSubscription,
  planNameForSubscription,
  shopifyBillingEnabled,
  shopifyPlanSelectionUrl,
  subscriptionCycle,
  subscriptionHasFoundingDiscount,
  subscriptionPrice,
} from "./partner-api.server";

const baseUrl = String(process.env.TAGIOO_API_URL || "https://tagioo.com").replace(/\/$/, "");
const CACHE_MS = 5 * 60_000;
const MISSING_GRACE_MS = 24 * 60 * 60_000;
const RECONCILE_MS = 6 * 60 * 60_000;
let reconciliationRunning = false;
const pendingBillingSyncs = new Map();

// Background syncs (reconciliation, webhooks) have no request session.
async function adminForShop(shop) {
  const { admin } = await unauthenticated.admin(shop);
  return admin;
}

async function sendBillingStateToTagioo(connection, state) {
  const body = JSON.stringify({ shop: connection.shop, ...state });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac("sha256", connection.integrationToken)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  const response = await fetch(
    `${baseUrl}/api/integrations/shopify/subscription?tenant=${encodeURIComponent(connection.tenantId)}`,
    {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        "x-tagioo-timestamp": timestamp,
        "x-tagioo-signature": signature,
      },
      body,
    },
  );
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || result.errors?.[0] || `Tagioo returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
}

export async function disconnectShopifyBilling(connection) {
  if (!connection || !shopifyBillingEnabled()) return { skipped: true };
  try {
    await sendBillingStateToTagioo(connection, {
      plan: "Free",
      status: "disconnected",
      billingPeriod: "",
      cycleStart: "",
      cycleEnd: "",
      cancelAtEndOfCycle: false,
      amount: 0,
      currency: "USD",
    });
  } catch (error) {
    // A revoked connection cannot change remote billing, but must not prevent
    // removal of the local pixel/connection (including uninstall retries).
    if (error.status === 401) return { disconnected: true, staleAuthorization: true };
    throw error;
  }
  return { disconnected: true };
}

export function syncShopifyBilling(connection, options = {}) {
  // options.admin: the request's Admin API client, when there is one.
  if (!connection) return Promise.resolve({ configured: false, plan: "Free" });
  if (pendingBillingSyncs.has(connection.shop)) return pendingBillingSyncs.get(connection.shop);
  const pending = syncShopifyBillingState(connection, options).finally(() => pendingBillingSyncs.delete(connection.shop));
  pendingBillingSyncs.set(connection.shop, pending);
  return pending;
}

async function syncShopifyBillingState(connection, options = {}) {
  const { force = false } = options;
  if (!connection || !connection.shopId || !shopifyBillingEnabled()) {
    return { configured: false, plan: connection?.billingPlan || "Free" };
  }
  const lastSync = connection.billingSyncedAt ? new Date(connection.billingSyncedAt).getTime() : 0;
  if (!force && Date.now() - lastSync < CACHE_MS) {
    return { configured: true, plan: connection.billingPlan, cached: true };
  }

  try {
    const admin = options.admin || await adminForShop(connection.shop);
    const { configured, subscription } = await fetchActiveSubscription(admin);
    if (!configured) return { configured: false, plan: connection.billingPlan || "Free" };
    const now = new Date();
    const plan = planNameForSubscription(subscription);
    if (!plan) throw new Error("The active Shopify pricing item is not mapped to a Tagioo plan.");

    if (!subscription && connection.billingPlan !== "Free" && !options.cancelled) {
      const missingSince = connection.billingMissingSince || now;
      const graceExpired = now.getTime() - new Date(missingSince).getTime() >= MISSING_GRACE_MS;
      await db.storeConnection.update({
        where: { shop: connection.shop },
        data: {
          billingStatus: graceExpired ? "free" : "grace",
          billingMissingSince: missingSince,
          billingSyncedAt: now,
          billingLastError: null,
        },
      });
      if (!graceExpired) return { configured: true, plan: connection.billingPlan, grace: true };
    }

    const cycle = subscriptionCycle(subscription);
    const price = subscriptionPrice(subscription);
    const state = {
      plan,
      status: plan === "Free" ? "free" : "active",
      billingPeriod: subscription ? "EVERY_30_DAYS" : "",
      cycleStart: cycle.cycleStart,
      cycleEnd: cycle.cycleEnd,
      cancelAtEndOfCycle: false,
      amount: price.amount,
      currency: price.currency,
      founding: subscriptionHasFoundingDiscount(subscription),
    };
    await sendBillingStateToTagioo(connection, state);
    await db.storeConnection.update({
      where: { shop: connection.shop },
      data: {
        billingPlan: plan,
        billingStatus: state.status,
        billingCycleEnd: state.cycleEnd ? new Date(state.cycleEnd) : null,
        billingCancelAtEnd: state.cancelAtEndOfCycle,
        billingMissingSince: null,
        billingSyncedAt: now,
        billingLastError: null,
      },
    });
    return { configured: true, ...state };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.storeConnection.updateMany({
      where: { shop: connection.shop },
      data: { billingLastError: message, billingSyncedAt: new Date() },
    });
    throw error;
  }
}

export function billingView(connection, shop = "") {
  return {
    enabled: shopifyBillingEnabled(),
    plan: connection?.billingPlan || "Free",
    status: connection?.billingStatus || "free",
    cycleEnd: connection?.billingCycleEnd || null,
    cancelAtEnd: Boolean(connection?.billingCancelAtEnd),
    lastError: connection?.billingLastError || "",
    planSelectionUrl: shopifyPlanSelectionUrl(connection?.shop || shop),
  };
}

async function reconcileBilling() {
  if (reconciliationRunning || !shopifyBillingEnabled()) return;
  reconciliationRunning = true;
  try {
    const connections = await db.storeConnection.findMany({ where: { status: "connected", shopId: { not: null } } });
    for (const connection of connections) {
      await syncShopifyBilling(connection, { force: true }).catch((error) => {
        console.error(`[Tagioo] billing sync failed for ${connection.shop}: ${error.message}`);
      });
    }
  } finally {
    reconciliationRunning = false;
  }
}

const reconciliationTimer = setInterval(() => {
  void reconcileBilling().catch((error) => console.error(`[Tagioo] billing reconciliation failed: ${error.message}`));
}, RECONCILE_MS);
reconciliationTimer.unref();
const initialReconciliationTimer = setTimeout(() => {
  void reconcileBilling().catch((error) => console.error(`[Tagioo] initial billing reconciliation failed: ${error.message}`));
}, 5_000);
initialReconciliationTimer.unref();
