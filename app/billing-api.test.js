import assert from "node:assert/strict";
import test from "node:test";
import {
  planNameForSubscription,
  planPrices,
  subscriptionCycle,
  subscriptionHasFoundingDiscount,
  subscriptionInput,
  subscriptionPrice,
} from "./partner-api.server.js";

const pricing = (extra = {}) => ({
  lineItems: [{ plan: { pricingDetails: { __typename: "AppRecurringPricing", price: { amount: "30.0", currencyCode: "USD" }, ...extra } } }],
});

test("founding stores get $3 for the first 30 days, then the plan price", () => {
  const input = subscriptionInput({ plan: "Starter", shop: "demo.myshopify.com", offer: { founding: { firstMonthUsd: 3 } } });
  const details = input.lineItems[0].plan.appRecurringPricingDetails;
  assert.equal(input.name, "Tagioo Starter");
  assert.equal(input.trialDays, 0);
  assert.deepEqual(details.price, { amount: 30, currencyCode: "USD" });
  assert.deepEqual(details.discount, { durationLimitInIntervals: 1, value: { amount: 27 } });
  assert.equal(details.interval, "EVERY_30_DAYS");
  assert.equal(input.returnUrl, "https://admin.shopify.com/store/demo/apps/tagioo-tracking?billing=approved");
  const pro = subscriptionInput({ plan: "Pro", shop: "demo.myshopify.com", offer: { founding: { firstMonthUsd: 3 } } });
  assert.equal(pro.lineItems[0].plan.appRecurringPricingDetails.discount.value.amount, 47);
});

test("the panel can lower a price for a country, never raise it", () => {
  const offer = { founding: { firstMonthUsd: 3 }, monthlyUsd: { Starter: 12, Pro: 500, Enterprise: "x", Agency: 1 } };
  assert.deepEqual(planPrices(offer), { Starter: 12, Pro: 50, Enterprise: 100 });
  assert.deepEqual(planPrices({ monthlyUsd: { Starter: 0 } }), planPrices(null));
  const details = subscriptionInput({ plan: "Starter", shop: "demo.myshopify.com", offer }).lineItems[0].plan.appRecurringPricingDetails;
  assert.equal(details.price.amount, 12);
  assert.deepEqual(details.discount, { durationLimitInIntervals: 1, value: { amount: 9 } });
});

test("a plan paid on tagioo.com carries over as trial days with no founding discount", () => {
  const input = subscriptionInput({ plan: "Pro", shop: "demo.myshopify.com", offer: { handover: { trialDays: 23 }, founding: { firstMonthUsd: 3 } } });
  assert.equal(input.trialDays, 23);
  assert.equal(input.lineItems[0].plan.appRecurringPricingDetails.discount, undefined);
  assert.equal(subscriptionInput({ plan: "Pro", shop: "d.myshopify.com", offer: { handover: { trialDays: 90 } } }).trialDays, 31);
});

test("no offer means the regular price; unknown plans are refused", () => {
  const input = subscriptionInput({ plan: "Enterprise", shop: "demo.myshopify.com", test: true });
  assert.equal(input.test, true);
  assert.equal(input.lineItems[0].plan.appRecurringPricingDetails.discount, undefined);
  assert.throws(() => subscriptionInput({ plan: "Agency", shop: "demo.myshopify.com" }), /Unknown Tagioo plan/);
});

test("reads plan, price, founding discount and cycle from the active subscription", () => {
  assert.equal(planNameForSubscription(null), "Free");
  assert.equal(planNameForSubscription({ name: "Tagioo Pro" }), "Pro");
  assert.equal(planNameForSubscription({ name: "Something else" }), "");
  assert.deepEqual(subscriptionPrice(pricing()), { amount: 30, currency: "USD" });
  assert.equal(subscriptionHasFoundingDiscount(pricing()), false);
  assert.equal(subscriptionHasFoundingDiscount(pricing({ discount: { durationLimitInIntervals: 1, value: { amount: { amount: "27.0" } } } })), true);
  const now = Date.parse("2026-12-10T00:00:00Z");
  const trial = subscriptionCycle({ createdAt: "2026-12-05T00:00:00Z", trialDays: 20, currentPeriodEnd: "2027-01-24T00:00:00Z" }, now);
  assert.equal(trial.cycleEnd, "2026-12-25T00:00:00.000Z");
  assert.equal(trial.cycleStart, "2026-12-05T00:00:00.000Z");
  const billed = subscriptionCycle({ createdAt: "2026-11-01T00:00:00Z", trialDays: 0, currentPeriodEnd: "2026-12-31T00:00:00Z" }, now);
  assert.equal(billed.cycleEnd, "2026-12-31T00:00:00.000Z");
  assert.equal(billed.cycleStart, "2026-12-01T00:00:00.000Z");
});
