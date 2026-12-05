import { useEffect, useRef, useState } from "react";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { retainPrivacyRoute } from "../privacy-routing.server";
import { billingView, disconnectShopifyBilling, syncShopifyBilling } from "../billing.server";
import {
  PLAN_PRICES_USD,
  cancelPlanSubscription,
  createPlanSubscription,
  fetchActiveSubscription,
  planNameForSubscription,
  shopifyBillingEnabled,
  shopifyBillingTestMode,
  subscriptionInput,
} from "../partner-api.server";
import { deleteQueuedOrdersForShop } from "../order-delivery.server";
import {
  createTagiooWorkspace,
  deleteWebPixel,
  ensureWebPixel,
  fetchBillingOffer,
  fetchTagiooWorkspace,
  isNetworkError,
  redeemConnectionCode,
  tagiooAccountLinks,
  tagiooDashboardUrl,
} from "../tagioo.server";

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  let connection = await db.storeConnection.findUnique({ where: { shop: session.shop } });
  if (connection) {
    const params = new URL(request.url).searchParams;
    const force = params.has("charge_id") || params.has("billing") || params.has("plan_handle");
    const refresh = (async () => {
      if (!connection.shopId) {
        const response = await admin.graphql(`#graphql
          query LoadShopId {
            shop { id }
          }
        `, { signal: AbortSignal.timeout(8_000) });
        const result = await response.json();
        const shopId = result.data?.shop?.id || "";
        if (shopId) connection = await db.storeConnection.update({ where: { shop: session.shop }, data: { shopId } });
      }
      await syncShopifyBilling(connection, { force, admin });
    })().catch((error) => console.error(`[Tagioo] background billing refresh failed: ${error.message}`));
    if (force) {
      // Shopify's approval return must display the newly confirmed entitlement.
      await refresh;
      connection = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    }
  }
  const workspace = connection
    ? { available: true, linked: true, tenantId: connection.tenantId, tenantName: connection.tenantName || connection.tenantId }
    : await fetchTagiooWorkspace(session.shop);
  // Founding $3 first month / tagioo.com handover, shown on the plan cards.
  const offer = connection && shopifyBillingEnabled() ? await fetchBillingOffer(session.shop, connection.tenantId) : null;
  return {
    shop: session.shop,
    connection,
    offer,
    prices: PLAN_PRICES_USD,
    billing: billingView(connection, session.shop),
    tagioo: {
      ...tagiooAccountLinks(session.shop),
      workspace,
      dashboardUrl: workspace.linked ? tagiooDashboardUrl(session.shop, workspace.tenantId) : "",
    },
  };
};

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") || "connect");

  if (intent === "create-workspace") {
    try {
      const workspace = await createTagiooWorkspace(admin, session.shop);
      return { ok: true, message: workspace.created ? "Your Tagioo workspace is ready." : "This store already has a Tagioo workspace." };
    } catch (error) {
      console.error(`[Tagioo] workspace creation failed for ${session.shop}: ${error.message}`, error.cause || "");
      const message = isNetworkError(error)
        ? "Tagioo could not reach Shopify just now. Please try again in a moment."
        : error.message;
      return { ok: false, error: message, accountExists: error.code === "account_exists" };
    }
  }

  if (intent === "choose-plan") {
    const plan = String(form.get("plan") || "");
    const connection = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    if (!connection) return { ok: false, error: "Connect this store to Tagioo before choosing a plan." };
    if (!shopifyBillingEnabled()) return { ok: false, error: "Plan changes are not available yet. Contact Tagioo support." };
    try {
      const { subscription } = await fetchActiveSubscription(admin);
      if (plan === "Free") {
        if (subscription) await cancelPlanSubscription(admin, subscription.id);
        // The merchant cancelled here, so skip the missing-charge grace period.
        await syncShopifyBilling(connection, { force: true, admin, cancelled: true }).catch(() => {});
        const updated = await db.storeConnection.findUnique({ where: { shop: session.shop } });
        return { ok: true, message: "Moved to the Free plan.", billing: billingView(updated, session.shop) };
      }
      if (!PLAN_PRICES_USD[plan]) return { ok: false, error: "Choose Starter, Pro or Enterprise." };
      if (planNameForSubscription(subscription) === plan) return { ok: false, error: `This store is already on ${plan}.` };
      const offer = await fetchBillingOffer(session.shop, connection.tenantId);
      const test = await shopifyBillingTestMode(admin);
      const { confirmationUrl } = await createPlanSubscription(admin, subscriptionInput({ plan, shop: session.shop, offer, test }));
      return { ok: true, confirmationUrl };
    } catch (error) {
      console.error(`[Tagioo] plan change to ${plan} failed for ${session.shop}: ${error.message}`);
      return { ok: false, error: `Shopify could not start the ${plan} plan: ${error.message}` };
    }
  }

  if (intent === "disconnect") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    try {
      await retainPrivacyRoute(existing);
      await disconnectShopifyBilling(existing);
      await deleteWebPixel(admin, existing?.pixelId || null);
      await deleteQueuedOrdersForShop(session.shop);
      await db.storeConnection.deleteMany({ where: { shop: session.shop } });
      return { ok: true, message: "Store disconnected from Tagioo.", connection: null, billing: billingView(null, session.shop) };
    } catch (error) {
      const message = /fetch failed|no response|abort|timeout/i.test(error.message)
        ? "Could not reach Shopify to finish disconnecting. Retry Disconnect; keep the manual pixel disabled until removal succeeds."
        : error.message;
      return { ok: false, error: message, connection: existing, billing: billingView(existing, session.shop) };
    }
  }

  const code = String(form.get("connectionCode") || "").trim();
  if (!code) return { ok: false, error: "Enter the connection code from Tagioo." };

  try {
    const linked = await redeemConnectionCode({ code, shop: session.shop });
    const shopResponse = await admin.graphql(`#graphql
      query ConnectShopId {
        shop {
          id
        }
      }
    `);
    const shopResult = await shopResponse.json();
    const shopId = shopResult.data?.shop?.id || null;
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    await retainPrivacyRoute(existing);
    const pixel = await ensureWebPixel(admin, linked, existing?.pixelId || null);
    let connection = await db.storeConnection.upsert({
      where: { shop: session.shop },
      create: {
        shop: session.shop,
        shopId,
        tenantId: linked.tenantId,
        tenantName: linked.tenantName || null,
        trackingDomain: linked.trackingDomain,
        measurementId: linked.measurementId,
        integrationToken: linked.integrationToken,
        pixelId: pixel.id,
      },
      update: {
        shopId,
        tenantId: linked.tenantId,
        tenantName: linked.tenantName || null,
        trackingDomain: linked.trackingDomain,
        measurementId: linked.measurementId,
        integrationToken: linked.integrationToken,
        pixelId: pixel.id,
        status: "connected",
        lastError: null,
      },
    });
    await syncShopifyBilling(connection, { force: true }).catch(() => {});
    connection = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    return { ok: true, message: "Tagioo tracking is connected.", connection, billing: billingView(connection, session.shop) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
};

export default function Index() {
  const initial = useLoaderData();
  const fetcher = useFetcher();
  const workspaceFetcher = useFetcher();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();
  const { workspace, dashboardUrl, signupUrl, loginUrl } = initial.tagioo;
  const connection = fetcher.data && Object.prototype.hasOwnProperty.call(fetcher.data, "connection")
    ? fetcher.data.connection
    : initial.connection;
  const billing = fetcher.data?.billing || initial.billing;
  const { offer, prices } = initial;
  const busy = fetcher.state !== "idle";

  const planFetcher = useFetcher();
  useEffect(() => {
    // Shopify's approval page must open at the top level, outside the app iframe.
    if (planFetcher.data?.confirmationUrl) window.open(planFetcher.data.confirmationUrl, "_top");
    else if (planFetcher.data?.message) shopify.toast.show(planFetcher.data.message);
    else if (planFetcher.data?.error) shopify.toast.show(planFetcher.data.error, { isError: true });
  }, [planFetcher.data, shopify]);
  const planBilling = planFetcher.data?.billing;

  useEffect(() => {
    if (fetcher.data?.message) shopify.toast.show(fetcher.data.message);
    if (fetcher.data?.error) shopify.toast.show(fetcher.data.error, { isError: true });
  }, [fetcher.data, shopify]);

  useEffect(() => {
    if (workspaceFetcher.data?.message) shopify.toast.show(workspaceFetcher.data.message);
  }, [workspaceFetcher.data, shopify]);

  // Linking happens on tagioo.com in another tab or window. After the merchant
  // opens one of those links, check every few seconds (and whenever this page
  // regains focus) until the workspace appears, so no manual reload is needed.
  const revalidatorRef = useRef(revalidator);
  revalidatorRef.current = revalidator;
  const [awaitingLinkSince, setAwaitingLinkSince] = useState(0);
  const awaitLink = () => setAwaitingLinkSince(Date.now());
  useEffect(() => {
    if (connection || workspace.linked) return undefined;
    const refresh = () => {
      if (revalidatorRef.current.state === "idle") revalidatorRef.current.revalidate();
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("focus", refresh);
    const poll = awaitingLinkSince
      ? setInterval(() => {
        if (Date.now() - awaitingLinkSince > 15 * 60_000) setAwaitingLinkSince(0);
        else refresh();
      }, 4_000)
      : null;
    return () => {
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("focus", refresh);
      if (poll) clearInterval(poll);
    };
  }, [connection, workspace.linked, awaitingLinkSince]);
  useEffect(() => {
    if (!workspace.linked || !awaitingLinkSince) return;
    setAwaitingLinkSince(0);
    shopify.toast.show(`Linked to Tagioo workspace ${workspace.tenantName}`);
  }, [workspace.linked, workspace.tenantName, awaitingLinkSince, shopify]);

  // Each dashboard link works once; fetch a fresh one after it is opened.
  const refreshDashboardLink = () => setTimeout(() => revalidator.revalidate(), 1500);
  const dashboardButton = dashboardUrl ? (
    <s-button href={dashboardUrl} target="_blank" variant="primary" onClick={refreshDashboardLink}>Open Tagioo dashboard</s-button>
  ) : null;

  return (
    <s-page heading="Tagioo Tracking">
      <s-section heading={connection ? "Tracking is connected" : workspace.linked ? "Connect this Shopify store" : "Set up Tagioo for this store"}>
        {connection ? (
          <s-stack direction="block" gap="base">
            <s-banner tone="success" heading="Browser and backend Purchase tracking are active">
              Shopify customer events are sent through your Tagioo server container. Paid orders are also sent from Shopify&apos;s backend for reliable conversion recovery.
            </s-banner>
            {dashboardButton}
            <s-paragraph><s-text>Store: </s-text>{initial.shop}</s-paragraph>
            <s-paragraph><s-text>Tagioo workspace: </s-text>{connection.tenantName || connection.tenantId}</s-paragraph>
            <s-paragraph><s-text>Tracking domain: </s-text>{connection.trackingDomain}</s-paragraph>
            <s-paragraph><s-text>Measurement ID: </s-text>{connection.measurementId}</s-paragraph>
            <s-paragraph><s-text>Last backend order: </s-text>{connection.lastOrderAt ? new Date(connection.lastOrderAt).toLocaleString() : "Waiting for the first paid order"}</s-paragraph>
            {renderPlanSection({ billing: planBilling || billing, offer, prices, planFetcher })}
            <fetcher.Form method="post">
              <input type="hidden" name="intent" value="disconnect" />
              <s-button type="submit" tone="critical" variant="secondary" {...(busy ? { loading: true } : {})}>Disconnect</s-button>
            </fetcher.Form>
          </s-stack>
        ) : (
          <s-stack direction="block" gap="base">
            {workspace.linked ? (
              <>
                <s-banner tone="success" heading={`Tagioo workspace: ${workspace.tenantName}`}>
                  Next, add a tracking container in Tagioo and connect it to this store.
                </s-banner>
                <s-ordered-list>
                  <s-list-item>Open your Tagioo dashboard and add a tracking container.</s-list-item>
                  <s-list-item>In Setup Assistant, choose Shopify and click <s-text>Generate connection code</s-text>.</s-list-item>
                  <s-list-item>Paste that one-time code below.</s-list-item>
                </s-ordered-list>
                {dashboardButton}
              </>
            ) : workspace.available ? (
              <>
                <s-paragraph>Tagioo hosts the server-side tracking container for this store. Create a free workspace for it here; there is no separate sign-up and no card.</s-paragraph>
                <workspaceFetcher.Form method="post">
                  <input type="hidden" name="intent" value="create-workspace" />
                  <s-button type="submit" variant="primary" {...(workspaceFetcher.state !== "idle" ? { loading: true } : {})}>Create my free Tagioo workspace</s-button>
                </workspaceFetcher.Form>
                {workspaceFetcher.data?.error ? (
                  <s-banner tone={workspaceFetcher.data.accountExists ? "warning" : "critical"} heading="Could not create the workspace">
                    {workspaceFetcher.data.error}
                  </s-banner>
                ) : null}
                <s-paragraph>
                  Already use Tagioo for other websites? <s-link href={loginUrl} target="_blank" onClick={awaitLink}>Sign in to link that account</s-link>. Its plan then moves to Shopify billing for all its sites.
                </s-paragraph>
              </>
            ) : (
              <>
                <s-paragraph>Tagioo hosts the server-side tracking container for this store. Create a free Tagioo account, or sign in, then add a tracking container.</s-paragraph>
                <s-stack direction="inline" gap="base">
                  <s-button href={signupUrl} target="_blank" variant="primary" onClick={awaitLink}>Create free Tagioo account</s-button>
                  <s-button href={loginUrl} target="_blank" onClick={awaitLink}>Sign in to Tagioo</s-button>
                </s-stack>
              </>
            )}
            <s-banner tone="info" heading="Billed through Shopify">
              Paid plans are chosen here after you connect this store and are billed on your Shopify invoice; Tagioo never asks for a card. A plan you already paid for on tagioo.com carries over with no second payment.
            </s-banner>
            {workspace.linked || !workspace.available ? (
              <fetcher.Form method="post">
                <s-stack direction="block" gap="base">
                  <s-text-field label="Tagioo connection code" name="connectionCode" autocomplete="off" required />
                  <s-button type="submit" variant="primary" {...(busy ? { loading: true } : {})}>Connect Tagioo</s-button>
                  {fetcher.data?.error ? <s-banner tone="critical" heading="Could not connect">{fetcher.data.error}</s-banner> : null}
                </s-stack>
              </fetcher.Form>
            ) : null}
          </s-stack>
        )}
      </s-section>

      <s-section slot="aside" heading="What Tagioo installs">
        <s-unordered-list>
          <s-list-item>A Shopify app pixel for page, product, cart and checkout events</s-list-item>
          <s-list-item>A signed paid-order webhook for reliable Purchase tracking</s-list-item>
          <s-list-item>Matching event IDs so browser and server Purchase deduplicate</s-list-item>
        </s-unordered-list>
      </s-section>
    </s-page>
  );
}

function renderPlanSection({ billing, offer, prices, planFetcher }) {
  const current = billing.plan || "Free";
  const busyPlan = planFetcher.state !== "idle" ? planFetcher.formData?.get("plan") : "";
  const handover = offer?.handover;
  const founding = offer?.founding;
  return (
    <s-stack direction="block" gap="base">
      {current === "Free" && handover ? (
        <s-banner tone="success" heading={`Tagioo ${handover.plan} plan (paid on tagioo.com)`}>
          {`Paid through ${new Date(handover.paidThrough).toLocaleDateString()}. Move it to Shopify billing below so it continues after that date.`}
        </s-banner>
      ) : (
      <s-banner tone={current === "Free" ? "info" : "success"} heading={`Tagioo ${current} plan`}>
        {current === "Free"
          ? "Your first 15,000 events in each 30-day cycle are free. Tracking pauses at the limit until the cycle resets or you choose a paid plan."
          : `Shopify billing is active${billing.cycleEnd ? ` through ${new Date(billing.cycleEnd).toLocaleDateString()}` : ""}.`}
      </s-banner>
      )}
      {billing.lastError ? <s-banner tone="critical" heading="Billing status could not be refreshed">Try again shortly or contact Tagioo support before changing plans.</s-banner> : null}
      {billing.enabled ? (
        <>
          {current !== "Free" ? null : handover ? (
            <s-banner tone="success" heading={`Your ${handover.plan} plan from tagioo.com carries over`}>
              {`Approve it in Shopify once: nothing is charged until ${new Date(handover.paidThrough).toLocaleDateString()}, then Shopify bills the regular monthly price. Your tagioo.com card subscription stops renewing.`}
            </s-banner>
          ) : founding ? (
            <s-banner tone="info" heading="Founding offer">
              {`Your first month costs $${founding.firstMonthUsd} on any plan, then the regular monthly price. Applied automatically on Shopify's approval page.`}
            </s-banner>
          ) : null}
          <s-stack direction="inline" gap="base">
            {Object.entries(prices).map(([plan, price]) => (
              <planFetcher.Form method="post" key={plan}>
                <input type="hidden" name="intent" value="choose-plan" />
                <input type="hidden" name="plan" value={plan} />
                <s-stack direction="block" gap="small-200">
                  <s-text>{plan}</s-text>
                  <s-text>{founding && !handover ? `$${founding.firstMonthUsd} first month, then $${price}/month` : `$${price}/month`}</s-text>
                  <s-button
                    type="submit"
                    variant={handover?.plan === plan ? "primary" : "secondary"}
                    {...(current === plan ? { disabled: true } : {})}
                    {...(busyPlan === plan ? { loading: true } : {})}
                  >
                    {current === plan ? "Current plan" : handover ? `Move ${plan} to Shopify` : `Choose ${plan}`}
                  </s-button>
                </s-stack>
              </planFetcher.Form>
            ))}
          </s-stack>
          {current !== "Free" ? (
            <planFetcher.Form method="post">
              <input type="hidden" name="intent" value="choose-plan" />
              <input type="hidden" name="plan" value="Free" />
              <s-button type="submit" variant="tertiary" {...(busyPlan === "Free" ? { loading: true } : {})}>Cancel paid plan (move to Free)</s-button>
            </planFetcher.Form>
          ) : null}
        </>
      ) : null}
    </s-stack>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
