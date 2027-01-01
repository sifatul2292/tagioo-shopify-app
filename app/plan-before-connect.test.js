import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as billingApi from "./partner-api.server.js";

// A store picks its plan right after the workspace is created, before it has
// connected a tracking container.
const shop = "new-store.myshopify.com";
const starter = {
  name: "Tagioo Starter", status: "ACTIVE", createdAt: new Date().toISOString(), currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  lineItems: [{ plan: { pricingDetails: { __typename: "AppRecurringPricing", price: { amount: "30.0", currencyCode: "USD" }, discount: { durationLimitInIntervals: 1, value: { amount: { amount: "27.0" } } } } } }],
};

function billing({ subscription = null, fail = null } = {}) {
  const source = readFileSync(new URL("./billing.server.js", import.meta.url), "utf8");
  const sent = [];
  const ctx = vm.createContext({
    ...billingApi, console: { error() {} }, disconnectState: { plan: "Free", status: "disconnected" },
    shopifyBillingEnabled: () => true,
    fetchActiveSubscription: async () => ({ configured: true, subscription }),
    sendStoreBilling: async (args) => { if (fail) throw fail; sent.push(args); },
  });
  vm.runInContext(source.slice(source.indexOf("function billingState("), source.indexOf("async function reconcileBilling(")).replaceAll("export ", ""), ctx);
  return { ctx, sent };
}

test("an approved plan reaches Tagioo once; a plan Tagioo already has is not sent again", async () => {
  const { ctx, sent } = billing({ subscription: starter });
  const view = await ctx.syncStoreBilling({ shop, tenantId: "t", admin: {}, knownPlan: "Free" });
  assert.equal(view.plan, "Starter");
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].shop, sent[0].tenantId, sent[0].state.plan, sent[0].state.status, sent[0].state.amount, sent[0].state.founding], [shop, "t", "Starter", "active", 30, true]);
  await ctx.syncStoreBilling({ shop, admin: {}, knownPlan: "Starter" });
  assert.equal(sent.length, 1);
  assert.equal(ctx.storeBillingView(view, shop).plan, "Starter");
  assert.equal(ctx.storeBillingView(null, shop).plan, "Free");
});

test("a page load never ends a plan another store pays for; the cancel webhook does", async () => {
  const { ctx, sent } = billing();
  await ctx.syncStoreBilling({ shop, admin: {}, knownPlan: "Pro" });
  assert.equal(sent.length, 0);
  await ctx.syncStoreBilling({ shop, admin: {} });
  assert.equal(sent[0].state.status, "free");
});

test("Tagioo being down does not hide the approved plan, and fails the webhook so Shopify retries", async () => {
  const { ctx } = billing({ subscription: starter, fail: new Error("fetch failed") });
  const view = await ctx.syncStoreBilling({ shop, admin: {}, knownPlan: "Free" });
  assert.equal(view.plan, "Starter");
  assert.match(view.lastError, /fetch failed/);
  await assert.rejects(ctx.syncStoreBilling({ shop, admin: {} }), /fetch failed/);

  const source = readFileSync(new URL("./routes/webhooks.app_subscriptions.update.jsx", import.meta.url), "utf8");
  const webhook = (error, admin = {}) => vm.runInNewContext(`${source.replace(/^import .*;\n/gm, "").replace("export ", "")};action`, {
    Response, console: { error() {} },
    authenticate: { webhook: async () => ({ shop, topic: "APP_SUBSCRIPTIONS_UPDATE", admin }) },
    db: { storeConnection: { findUnique: async () => null } },
    syncStoreBilling: async () => { if (error) throw error; },
  })({ request: {} });
  assert.equal((await webhook(new Error("fetch failed"))).status, 503);
  assert.equal((await webhook(Object.assign(new Error("No workspace"), { status: 404 }))).status, 200);
  assert.equal((await webhook(null)).status, 200);
  assert.equal((await webhook(new Error("unused"), null)).status, 200);
});

function choosePlan({ offer, workspace = { available: true, linked: true, tenantId: "t" }, subscription = null }) {
  const source = readFileSync(new URL("./routes/app._index.jsx", import.meta.url), "utf8");
  const created = [];
  const ended = [];
  const ctx = vm.createContext({
    ...billingApi, console: { error() {} },
    authenticate: { admin: async () => ({ admin: {}, session: { shop } }) },
    db: { storeConnection: { findUnique: async () => null } },
    shopifyBillingEnabled: () => true, shopifyBillingTestMode: async () => true,
    fetchTagiooWorkspace: async () => workspace, fetchBillingOffer: async () => offer,
    fetchActiveSubscription: async () => ({ configured: true, subscription }),
    createPlanSubscription: async (_admin, input) => { created.push(input); return { confirmationUrl: "https://admin.shopify.com/approve" }; },
    cancelPlanSubscription: async () => {}, endStoreBilling: async (args) => { ended.push(args); },
    storeBillingView: () => ({ plan: "Free" }),
  });
  vm.runInContext(source.slice(source.indexOf("export const action"), source.indexOf("function saveReviewPrompt(")).replace("export const action", "globalThis.action"), ctx);
  const run = (plan) => ctx.action({ request: { formData: async () => new Map([["intent", "choose-plan"], ["plan", plan]]) } });
  return { run, created, ended };
}
const offer = { plan: "Free", planBeforeConnect: true, founding: { firstMonthUsd: 3 } };

test("a store without a container gets the $3 Shopify approval page", async () => {
  const { run, created } = choosePlan({ offer });
  assert.equal((await run("Starter")).confirmationUrl, "https://admin.shopify.com/approve");
  const details = created[0].lineItems[0].plan.appRecurringPricingDetails;
  assert.equal(details.price.amount - details.discount.value.amount, 3);
});

test("no charge starts when Tagioo could not record it or another payment covers the workspace", async () => {
  for (const [input, message] of [
    [{ offer: null }, /could not be reached/],
    [{ offer: { plan: "Free" } }, /Connect this store/],
    [{ offer: { ...offer, plan: "Pro", paymentProvider: "paddle" } }, /Connect this store/],
    [{ offer, workspace: { available: true, linked: false } }, /Create your Tagioo workspace/],
    [{ offer, workspace: { available: false, linked: false } }, /could not be reached/],
  ]) {
    const { run, created } = choosePlan(input);
    assert.match((await run("Starter")).error, message);
    assert.equal(created.length, 0);
  }
});

test("a plan can be cancelled or changed before connecting", async () => {
  const { run, ended, created } = choosePlan({ offer: { ...offer, plan: "Starter", paymentProvider: "shopify" }, subscription: starter });
  assert.ok((await run("Pro")).confirmationUrl);
  assert.equal(created.length, 1);
  assert.equal((await run("Free")).billing.plan, "Free");
  assert.equal(ended[0].tenantId, "t");
});

test("banner buttons are never primary: Polaris leaves those out of a banner", () => {
  const source = readFileSync(new URL("./routes/app._index.jsx", import.meta.url), "utf8");
  for (const button of source.match(/<s-button[^>]*slot="secondary-actions"[^>]*>/g)) assert.doesNotMatch(button, /variant="primary"/);
});
