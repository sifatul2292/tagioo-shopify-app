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
import { sendStoreBilling } from "./tagioo.server";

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

async function sendBillingStateToTagioo(connection, state, timeoutMs = 10_000) {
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
      signal: AbortSignal.timeout(timeoutMs),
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

const disconnectState = {
  plan: "Free",
  status: "disconnected",
  billingPeriod: "",
  cycleStart: "",
  cycleEnd: "",
  cancelAtEndOfCycle: false,
  amount: 0,
  currency: "USD",
};

// Tagioo may resize the workspace's container before it answers, so the
// disconnect call gets more time than a billing refresh and one retry.
export async function disconnectShopifyBilling(connection, { retryDelayMs = 1_000 } = {}) {
  if (!connection || !shopifyBillingEnabled()) return { skipped: true };
  for (let attempt = 1; ; attempt += 1) {
    try {
      await sendBillingStateToTagioo(connection, disconnectState, 30_000);
      return { disconnected: true };
    } catch (error) {
      // A revoked connection cannot change remote billing, but must not prevent
      // removal of the local pixel/connection (including uninstall retries).
      if (error.status === 401) return { disconnected: true, staleAuthorization: true };
      if (attempt >= 2 || error.status) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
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

    const state = billingState(plan, subscription);
    // Tagioo may resize the workspace's container before it answers a plan change.
    await sendBillingStateToTagioo(connection, state, 30_000);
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

function billingState(plan, subscription) {
  const cycle = subscriptionCycle(subscription);
  const price = subscriptionPrice(subscription);
  return {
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
}

// A store can choose its plan before it connects a container. There is no
// StoreConnection to keep the charge on yet, so Shopify is asked each time and
// Tagioo is told through the app-signed workspace call. Once the store
// connects, syncShopifyBilling takes over. `knownPlan`: the plan Tagioo already
// has for the workspace; nothing is sent when it matches.
export async function syncStoreBilling({ shop, tenantId = "", admin, knownPlan }) {
  const { configured, subscription } = await fetchActiveSubscription(admin);
  const plan = configured ? planNameForSubscription(subscription) : "";
  if (!plan) return { plan: "Free", cycleEnd: null };
  const state = billingState(plan, subscription);
  let lastError = "";
  // Without a charge, "knownPlan" may be another store's plan: leave it alone.
  if (knownPlan === undefined || (subscription && knownPlan !== plan)) {
    try {
      await sendStoreBilling({ shop, tenantId, state });
    } catch (error) {
      if (knownPlan === undefined) throw error;
      lastError = error.message;
      console.error(`[Tagioo] store billing sync failed for ${shop}: ${error.message}`);
    }
  }
  return { plan, cycleEnd: state.cycleEnd || null, lastError };
}

// The store left (uninstall) or moves to another Tagioo workspace.
export function endStoreBilling({ shop, tenantId = "" }) {
  if (!shopifyBillingEnabled()) return Promise.resolve({ skipped: true });
  return sendStoreBilling({ shop, tenantId, state: disconnectState });
}

export function storeBillingView(store, shop) {
  return {
    ...billingView(null, shop),
    plan: store?.plan || "Free",
    status: store?.plan && store.plan !== "Free" ? "active" : "free",
    cycleEnd: store?.cycleEnd || null,
    lastError: store?.lastError || "",
  };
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
