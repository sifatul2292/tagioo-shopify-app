// Shopify Billing API (manual pricing). The app creates the recurring charge
// itself, so it can attach the founding $3 first-month discount and carry over
// time a merchant already paid for on tagioo.com as trial days. Shopify shows
// the approval page; the merchant approves inside their admin.
//
// (File name kept from the Managed Pricing era so imports stay stable.)

export const PLAN_PRICES_USD = { Starter: 30, Pro: 50, Enterprise: 100 };
export const PAID_PLANS = Object.keys(PLAN_PRICES_USD);
const SUBSCRIPTION_PREFIX = "Tagioo ";

// Monthly prices for this store. The Tagioo panel can lower one for a country
// (offer.monthlyUsd, e.g. Starter $12 in Bangladesh); it can never raise a price.
export function planPrices(offer = null) {
  return Object.fromEntries(Object.entries(PLAN_PRICES_USD).map(([plan, regular]) => {
    const local = Number(offer?.monthlyUsd?.[plan]);
    return [plan, local >= 1 && local < regular ? local : regular];
  }));
}

export function shopifyBillingEnabled() {
  return process.env.SHOPIFY_BILLING_ENABLED === "true";
}

// Development stores (including Shopify's review stores) can only approve test
// charges, which never bill real money. SHOPIFY_BILLING_TEST=true forces test
// charges everywhere.
export async function shopifyBillingTestMode(admin) {
  if (process.env.SHOPIFY_BILLING_TEST === "true") return true;
  const data = await adminGraphql(admin, `#graphql
    query TagiooShopPlan { shop { plan { partnerDevelopment } } }`);
  return Boolean(data?.shop?.plan?.partnerDevelopment);
}

export function shopifyAppAdminUrl(shop, search = "") {
  const storeHandle = String(shop || "").replace(/\.myshopify\.com$/i, "");
  const appHandle = process.env.SHOPIFY_APP_HANDLE || "tagioo-tracking";
  return `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}/apps/${encodeURIComponent(appHandle)}${search}`;
}

// Plans are chosen inside the app now; the old hosted pricing page is gone.
export function shopifyPlanSelectionUrl(shop) {
  return shopifyAppAdminUrl(shop);
}

export function planNameForSubscription(subscription) {
  if (!subscription) return "Free";
  const name = String(subscription.name || "");
  if (!name.startsWith(SUBSCRIPTION_PREFIX)) return "";
  const plan = name.slice(SUBSCRIPTION_PREFIX.length).trim();
  return PAID_PLANS.includes(plan) ? plan : "";
}

function recurringPricing(subscription) {
  return (subscription?.lineItems || [])
    .map((item) => item?.plan?.pricingDetails)
    .find((details) => details?.__typename === "AppRecurringPricing") || null;
}

export function subscriptionPrice(subscription) {
  const pricing = recurringPricing(subscription);
  return {
    amount: Number(pricing?.price?.amount || 0),
    currency: String(pricing?.price?.currencyCode || "USD"),
  };
}

// The approved charge carries the founding discount (a fixed amount off the
// first billing interval).
export function subscriptionHasFoundingDiscount(subscription) {
  const discount = recurringPricing(subscription)?.discount;
  return Boolean(discount && Number(discount.value?.amount?.amount || 0) > 0 && Number(discount.durationLimitInIntervals || 0) === 1);
}

// Variables for appSubscriptionCreate. `offer` comes from the Tagioo panel
// (POST /api/integrations/shopify/workspace, intent "billing-offer"):
//   founding: { firstMonthUsd } → first 30 days cost firstMonthUsd, then the plan price
//   monthlyUsd: { Starter: 12 } → lower monthly price for this store (planPrices)
//   handover: { trialDays }     → no charge until the tagioo.com-paid period ends
export function subscriptionInput({ plan, shop, offer = null, test = false }) {
  const price = planPrices(offer)[plan];
  if (!price) throw new Error(`Unknown Tagioo plan "${plan}".`);
  const trialDays = Math.max(0, Math.min(31, Math.floor(Number(offer?.handover?.trialDays || 0))));
  const firstMonthUsd = Number(offer?.founding?.firstMonthUsd);
  const foundingOff = !trialDays && Number.isFinite(firstMonthUsd) && firstMonthUsd >= 0 && firstMonthUsd < price
    ? Math.round((price - firstMonthUsd) * 100) / 100
    : 0;
  return {
    name: `${SUBSCRIPTION_PREFIX}${plan}`,
    returnUrl: shopifyAppAdminUrl(shop, "?billing=approved"),
    trialDays,
    test: Boolean(test),
    replacementBehavior: "APPLY_IMMEDIATELY",
    lineItems: [{
      plan: {
        appRecurringPricingDetails: {
          interval: "EVERY_30_DAYS",
          price: { amount: price, currencyCode: "USD" },
          ...(foundingOff ? { discount: { durationLimitInIntervals: 1, value: { amount: foundingOff } } } : {}),
        },
      },
    }],
  };
}

async function adminGraphql(admin, query, variables) {
  const response = await admin.graphql(query, { variables, signal: AbortSignal.timeout(15_000) });
  const result = await response.json();
  if (result.errors?.length) throw new Error(result.errors[0]?.message || "Shopify GraphQL error.");
  return result.data;
}

export async function createPlanSubscription(admin, input) {
  const data = await adminGraphql(admin, `#graphql
    mutation TagiooPlanSubscription($name: String!, $returnUrl: URL!, $trialDays: Int, $test: Boolean, $replacementBehavior: AppSubscriptionReplacementBehavior, $lineItems: [AppSubscriptionLineItemInput!]!) {
      appSubscriptionCreate(name: $name, returnUrl: $returnUrl, trialDays: $trialDays, test: $test, replacementBehavior: $replacementBehavior, lineItems: $lineItems) {
        confirmationUrl
        appSubscription { id status }
        userErrors { field message }
      }
    }`, input);
  const created = data?.appSubscriptionCreate;
  if (created?.userErrors?.length) throw new Error(created.userErrors.map((error) => error.message).join(" "));
  if (!created?.confirmationUrl) throw new Error("Shopify did not return a plan approval link.");
  return { confirmationUrl: created.confirmationUrl, subscriptionId: created.appSubscription?.id || "" };
}

export async function cancelPlanSubscription(admin, subscriptionId) {
  const data = await adminGraphql(admin, `#graphql
    mutation TagiooCancelSubscription($id: ID!) {
      appSubscriptionCancel(id: $id) {
        appSubscription { id status }
        userErrors { field message }
      }
    }`, { id: subscriptionId });
  const errors = data?.appSubscriptionCancel?.userErrors || [];
  if (errors.length) throw new Error(errors.map((error) => error.message).join(" "));
}

// The store's active Tagioo charge, or null on the Free plan. `admin` is the
// store's Admin API client (request session or unauthenticated.admin(shop)).
export async function fetchActiveSubscription(admin) {
  if (!shopifyBillingEnabled()) return { configured: false, subscription: null };
  const data = await adminGraphql(admin, `#graphql
    query TagiooActiveSubscription {
      currentAppInstallation {
        activeSubscriptions {
          id
          name
          status
          test
          trialDays
          createdAt
          currentPeriodEnd
          lineItems {
            plan {
              pricingDetails {
                __typename
                ... on AppRecurringPricing {
                  interval
                  price { amount currencyCode }
                  discount {
                    durationLimitInIntervals
                    remainingDurationInIntervals
                    value {
                      __typename
                      ... on AppSubscriptionDiscountAmount { amount { amount currencyCode } }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }`);
  const active = (data?.currentAppInstallation?.activeSubscriptions || [])
    .filter((subscription) => subscription.status === "ACTIVE");
  return { configured: true, subscription: active.find((subscription) => planNameForSubscription(subscription)) || active[0] || null };
}

// Billing cycle as the Tagioo panel expects it. During a trial Shopify has not
// billed yet; the period ends when the trial does.
export function subscriptionCycle(subscription, now = Date.now()) {
  if (!subscription) return { cycleStart: "", cycleEnd: "" };
  const created = Date.parse(subscription.createdAt || "") || now;
  const trialEnd = created + Number(subscription.trialDays || 0) * 86_400_000;
  // In a trial, Shopify's currentPeriodEnd is the end of the first paid period;
  // Tagioo wants the first charge date (the end of the tagioo.com-paid time).
  if (trialEnd > now) return { cycleStart: new Date(created).toISOString(), cycleEnd: new Date(trialEnd).toISOString() };
  const periodEnd = Date.parse(subscription.currentPeriodEnd || "");
  const cycleEnd = Number.isFinite(periodEnd) && periodEnd > now ? periodEnd : created + 30 * 86_400_000;
  const cycleStart = Math.max(created, cycleEnd - 30 * 86_400_000);
  return { cycleStart: new Date(cycleStart).toISOString(), cycleEnd: new Date(cycleEnd).toISOString() };
}
