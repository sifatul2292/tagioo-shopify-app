/* global process */
import { useCallback, useEffect, useRef, useState } from "react";
import { useFetcher, useLoaderData, useLocation, useNavigate, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { retainPrivacyRoute } from "../privacy-routing.server";
import { buildCheckoutPixel } from "../checkout-pixel";
import { REVIEW_URL, SUPPORT_URL, reviewPromptAllowed } from "../review-prompt";
import { billingView, disconnectShopifyBilling, endStoreBilling, storeBillingView, syncShopifyBilling, syncStoreBilling } from "../billing.server";
import {
  PLAN_PRICES_USD,
  planPrices,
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
  checkTagiooDns,
  checkWebGtmEmbed,
  checkGa4HistoryPageViews,
  checkWebGtmPublished,
  fetchMetaPixelId,
  startGtmPreview,
  fetchWebTemplate,
  runTrackingTest,
  connectTagiooContainer,
  createTagiooContainer,
  createTagiooWorkspace,
  deleteWebPixel,
  ensureWebPixel,
  fetchBillingOffer,
  fetchReviewActivation,
  fetchServerTemplate,
  fetchTagiooWorkspace,
  isNetworkError,
  releaseStoreInTagioo,
  setWebGtmMetafield,
  tagiooAccountLinks,
  tagiooDashboardUrl,
  unlinkTagiooWorkspace,
  WEB_GTM_ID_PATTERN,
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
  const offer = workspace.linked && shopifyBillingEnabled() ? await fetchBillingOffer(session.shop, workspace.tenantId) : null;
  // Not connected yet: a plan may already be chosen (or just approved).
  const storeBilling = !connection && offer?.planBeforeConnect
    ? await syncStoreBilling({ shop: session.shop, tenantId: workspace.tenantId, admin, knownPlan: offer.plan || "Free" })
      .catch((error) => {
        console.error(`[Tagioo] store billing lookup failed for ${session.shop}: ${error.message}`);
        return { plan: "Free", lastError: error.message };
      })
    : null;
  return {
    shop: session.shop,
    apiKey: (typeof process !== "undefined" && process.env.SHOPIFY_API_KEY) || "",
    connection,
    offer,
    prices: planPrices(offer),
    billing: storeBilling ? storeBillingView(storeBilling, session.shop) : billingView(connection, session.shop),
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
    const workspace = connection ? null : await fetchTagiooWorkspace(session.shop);
    const tenantId = connection?.tenantId || workspace?.tenantId || "";
    if (!tenantId) {
      return { ok: false, error: workspace?.available ? "Create your Tagioo workspace before choosing a plan." : "Tagioo could not be reached just now. Please try again in a moment." };
    }
    if (!shopifyBillingEnabled()) return { ok: false, error: "Plan changes are not available yet. Contact Tagioo support." };
    try {
      const { subscription } = await fetchActiveSubscription(admin);
      if (plan === "Free") {
        if (subscription) await cancelPlanSubscription(admin, subscription.id);
        if (!connection) {
          // The subscription webhook repeats this if Tagioo is down right now.
          await endStoreBilling({ shop: session.shop, tenantId }).catch((error) => console.error(`[Tagioo] plan cancel sync failed for ${session.shop}: ${error.message}`));
          return { ok: true, message: "Plan cancelled. Shopify won't charge you again.", billing: storeBillingView(null, session.shop) };
        }
        // The merchant cancelled here, so skip the missing-charge grace period.
        await syncShopifyBilling(connection, { force: true, admin, cancelled: true }).catch(() => {});
        const updated = await db.storeConnection.findUnique({ where: { shop: session.shop } });
        return { ok: true, message: "Plan cancelled. Tracking is paused until you choose a plan.", billing: billingView(updated, session.shop) };
      }
      if (!PLAN_PRICES_USD[plan]) return { ok: false, error: "Choose Starter, Pro or Enterprise." };
      if (planNameForSubscription(subscription) === plan) return { ok: false, error: `This store is already on ${plan}.` };
      const offer = await fetchBillingOffer(session.shop, tenantId);
      // Before connecting, never start a charge Tagioo could not record.
      if (!connection && !offer) return { ok: false, error: "Tagioo could not be reached just now. Please try again in a moment." };
      if (!connection && planNameForSubscription(subscription) === "Free" && !canChooseBeforeConnect(offer)) {
        return { ok: false, error: "Connect this store to Tagioo before choosing a plan." };
      }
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
    let service = "Tagioo";
    try {
      await retainPrivacyRoute(existing);
      await disconnectShopifyBilling(existing);
      await releaseStoreInTagioo({ shop: session.shop, before: new Date().toISOString() });
      service = "Shopify";
      await deleteWebPixel(admin, existing?.pixelId || null);
      // The web GTM container would keep loading with no Tagioo pixel behind it.
      if (existing?.webGtmId) await setWebGtmMetafield(admin, "");
      await deleteQueuedOrdersForShop(session.shop);
      await db.storeConnection.deleteMany({ where: { shop: session.shop } });
      return { ok: true, message: "Store disconnected from Tagioo.", connection: null, billing: billingView(null, session.shop) };
    } catch (error) {
      console.error(`[Tagioo] disconnect failed at ${service} for ${session.shop}: ${error.message}`, error.cause || "");
      const message = /fetch failed|no response|abort|timeout|network/i.test(error.message)
        ? `${service} did not answer in time, so the store is still connected. Click Disconnect again.`
        : error.message;
      return { ok: false, error: message, connection: existing, billing: billingView(existing, session.shop) };
    }
  }

  if (intent === "unlink") {
    try {
      const tenantId = String(form.get("tenantId") || "");
      // A plan chosen before connecting moves with the store: this workspace
      // loses it, and the next page load gives it to the new one.
      await endStoreBilling({ shop: session.shop, tenantId });
      await unlinkTagiooWorkspace({ shop: session.shop, tenantId });
      return { unlinked: true, message: "This store no longer uses that Tagioo workspace." };
    } catch (error) {
      return { unlinked: false, error: isNetworkError(error) ? "Tagioo could not be reached just now. Please try again in a moment." : error.message };
    }
  }

  // Review request on Home. "status" decides whether to show it; the other two
  // record what the merchant did with it.
  if (intent === "review-status") {
    const record = await db.reviewPrompt.findUnique({ where: { shop: session.shop } });
    if (!reviewPromptAllowed(record)) return { reviewPrompt: { show: false } };
    // An activation point, once reached, stays reached.
    if (!record?.reviewPromptShownAt) {
      const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
      if (!existing || !await fetchReviewActivation(session.shop, existing.tenantId)) return { reviewPrompt: { show: false } };
      await saveReviewPrompt(session.shop, { reviewPromptShownAt: new Date() });
    }
    return { reviewPrompt: { show: true } };
  }

  if (intent === "review-dismiss" || intent === "review-click") {
    await saveReviewPrompt(session.shop, { [intent === "review-click" ? "reviewPromptClickedAt" : "reviewPromptDismissedAt"]: new Date() });
    return { reviewPrompt: { show: false } };
  }

  if (intent === "container-status") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    const workspace = await fetchTagiooWorkspace(session.shop, existing?.tenantId || "");
    const container = (workspace.containers || []).find((item) => item.connectedShop === session.shop) || null;
    return { containerStatus: { available: workspace.available, container, dnsTarget: workspace.dnsTarget || "" } };
  }

  if (intent === "check-dns") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    try {
      const result = await checkTagiooDns({ shop: session.shop, tenantId: existing?.tenantId || "" });
      const message = result.status === "live" || result.status === "http_live"
        ? "Your tracking domain is live."
        : result.retryAfterSeconds
          ? `Checked a moment ago. Try again in ${result.retryAfterSeconds} seconds.`
          : "The DNS record is not visible yet. DNS changes can take up to an hour.";
      return { dnsCheck: { status: result.status, message } };
    } catch (error) {
      return { dnsCheck: { error: error.message } };
    }
  }

  if (intent === "web-gtm") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    if (!existing) return { webGtm: { error: "Connect a Tagioo container first." } };
    const gtmId = String(form.get("gtmId") || "").trim().toUpperCase();
    if (gtmId && !WEB_GTM_ID_PATTERN.test(gtmId)) {
      return { webGtm: { error: "Enter your web container ID, for example GTM-ABC1234." } };
    }
    try {
      await setWebGtmMetafield(admin, gtmId, existing.trackingDomain);
      const updated = await db.storeConnection.update({ where: { shop: session.shop }, data: { webGtmId: gtmId || null } });
      if (!gtmId) {
        return { webGtm: { gtmId: "", message: "Web GTM container removed. The app pixel sends all storefront events again." } };
      }
      const published = await checkWebGtmPublished(gtmId);
      return {
        webGtm: {
          gtmId: updated.webGtmId || "",
          message: `Saved ${gtmId}.`,
          check: {
            published,
            embed: await checkWebGtmEmbed(admin, gtmId),
            ga4History: await checkGa4HistoryPageViews(existing.measurementId),
          },
        },
      };
    } catch (error) {
      console.error(`[Tagioo] web-gtm failed for ${session.shop}: ${error.message}`);
      return { webGtm: { error: isNetworkError(error) ? "Shopify could not be reached just now. Please try again." : error.message } };
    }
  }

  if (intent === "web-gtm-check") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    if (!existing?.webGtmId) return { webGtmCheck: { error: "Save your web container ID first." } };
    // Keeps the tracking host the embed loads gtm.js through current (stores
    // saved before it existed, or reconnected to another tracking domain).
    await setWebGtmMetafield(admin, existing.webGtmId, existing.trackingDomain).catch((error) => {
      console.error(`[Tagioo] web-gtm metafield refresh failed for ${session.shop}: ${error.message}`);
    });
    const [published, embed, ga4History] = await Promise.all([
      checkWebGtmPublished(existing.webGtmId),
      checkWebGtmEmbed(admin, existing.webGtmId),
      checkGa4HistoryPageViews(existing.measurementId),
    ]);
    return { webGtmCheck: { published, embed, ga4History } };
  }

  if (intent === "web-template") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    try {
      return { webTemplate: await fetchWebTemplate({ shop: session.shop, tenantId: existing?.tenantId || "" }) };
    } catch (error) {
      return { webTemplate: { error: isNetworkError(error) ? "Tagioo could not be reached just now. Please try again." : error.message } };
    }
  }

  if (intent === "checkout-pixel") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    try {
      const result = await fetchMetaPixelId({ shop: session.shop, tenantId: existing?.tenantId || "" });
      return { checkoutPixel: result.error ? { error: result.error } : { code: buildCheckoutPixel(result.metaPixelId) } };
    } catch (error) {
      return { checkoutPixel: { error: isNetworkError(error) ? "Tagioo could not be reached just now. Please try again." : error.message } };
    }
  }

  if (intent === "gtm-preview") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    try {
      const result = await startGtmPreview({ shop: session.shop, tenantId: existing?.tenantId || "" });
      if (result.enabled === false) return { gtmPreview: { error: "GTM Preview isn't set up for this container yet. Contact Tagioo support." } };
      return { gtmPreview: { running: Boolean(result.running), expiresAt: result.expiresAt || "" } };
    } catch (error) {
      return { gtmPreview: { error: isNetworkError(error) ? "Tagioo could not be reached just now. Please try again." : error.message } };
    }
  }

  if (intent === "tracking-test") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    try {
      return { trackingTest: await runTrackingTest({ shop: session.shop, tenantId: existing?.tenantId || "" }) };
    } catch (error) {
      return { trackingTest: { error: isNetworkError(error) ? "Tagioo could not be reached just now. Please try again." : error.message } };
    }
  }

  if (intent === "server-template") {
    const existing = await db.storeConnection.findUnique({ where: { shop: session.shop } });
    try {
      return { serverTemplate: await fetchServerTemplate({ shop: session.shop, tenantId: existing?.tenantId || "" }) };
    } catch (error) {
      return { serverTemplate: { error: error.message } };
    }
  }

  const tenantId = String(form.get("tenantId") || "");
  try {
    const linked = intent === "create-container"
      ? await createTagiooContainer(admin, {
        shop: session.shop,
        tenantId,
        fields: Object.fromEntries(["trackingDomain", "containerConfig", "ga4MeasurementId", "metaPixelId", "metaAccessToken"].map((key) => [key, form.get(key)])),
      })
      : await connectTagiooContainer({ shop: session.shop, tenantId, containerId: String(form.get("containerId") || "") });
    const connection = await saveConnection(admin, session.shop, linked);
    return { ok: true, message: "Tagioo tracking is connected.", connection, billing: billingView(connection, session.shop) };
  } catch (error) {
    console.error(`[Tagioo] ${intent} failed for ${session.shop}: ${error.message}`, error.cause || "");
    const message = isNetworkError(error) ? "Tagioo could not be reached just now. Please try again in a moment." : error.message;
    return { ok: false, error: message, failedIntent: intent };
  }
};

// A store without a connection may pick a plan when Tagioo can record it and
// nothing else pays for the workspace (another store, or tagioo.com).
function canChooseBeforeConnect(offer) {
  return Boolean(offer?.planBeforeConnect && ((offer.plan || "Free") === "Free" || offer.handover || offer.grant));
}

function saveReviewPrompt(shop, fields) {
  return db.reviewPrompt.upsert({ where: { shop }, create: { shop, ...fields }, update: fields });
}

// Installs or updates the app pixel with the container's settings and stores
// the connection. Tagioo has already recorded this store on the container.
async function saveConnection(admin, shop, linked) {
  const shopResponse = await admin.graphql(`#graphql
    query ConnectShopId {
      shop {
        id
      }
    }
  `);
  const shopResult = await shopResponse.json();
  const shopId = shopResult.data?.shop?.id || null;
  const existing = await db.storeConnection.findUnique({ where: { shop } });
  await retainPrivacyRoute(existing);
  const pixel = await ensureWebPixel(admin, linked, existing?.pixelId || null);
  const fields = {
    shopId,
    tenantId: linked.tenantId,
    tenantName: linked.tenantName || null,
    trackingDomain: linked.trackingDomain,
    measurementId: linked.measurementId,
    integrationToken: linked.integrationToken,
    pixelId: pixel.id,
  };
  const connection = await db.storeConnection.upsert({
    where: { shop },
    create: { shop, ...fields },
    update: { ...fields, status: "connected", lastError: null },
  });
  await syncShopifyBilling(connection, { force: true }).catch(() => {});
  return db.storeConnection.findUnique({ where: { shop } });
}

const containerStatusText = {
  live: ["success", "Live"],
  http_live: ["success", "Live"],
  dns_pending: ["warning", "Waiting for DNS"],
  queued: ["info", "Starting"],
  pending_launch: ["info", "Starting"],
  launching: ["info", "Starting"],
  worker_assigned: ["info", "Starting"],
};

function containerBadge(status) {
  const [tone, label] = containerStatusText[status] || (status ? ["critical", "Needs attention"] : ["neutral", "Unknown"]);
  return <s-badge tone={tone}>{label}</s-badge>;
}

function hostOf(url) {
  return String(url || "").replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
}

// Inline help for creating a container from Shopify admin. Most merchants
// have never seen server-side GTM, so this explains the two things they must
// bring (a subdomain and the server container config) before the form.
function containerGuide(dnsTarget) {
  const b = (text) => <s-text type="strong" fontWeight="bold">{text}</s-text>;
  return (
    <s-stack direction="block" gap="base">
      <s-paragraph>
        A tracking container is your own Google Tag Manager {b("server")} container, hosted by Tagioo on a subdomain of your store. Your store sends its events there first, so they are first-party and survive ad blockers, then the container forwards them to GA4 and Meta.
      </s-paragraph>
      <s-box padding="base" background="subdued" borderRadius="base">
        <s-stack direction="block" gap="small-200">
          {b("Before you start (about 5 minutes)")}
          <s-ordered-list>
            <s-list-item>
              Pick a tracking subdomain on your store&apos;s domain, for example {b("track.yourstore.com")}. At your domain provider (where you bought the domain, or Cloudflare) add a {b("CNAME")} record pointing to {b(dnsTarget)}. You can add it now or after this step. Using Cloudflare? Set the record to {b("DNS only (grey cloud)")}.
            </s-list-item>
            <s-list-item>
              In <s-link href="https://tagmanager.google.com" target="_blank">Google Tag Manager</s-link>, create a container and choose {b("Server")} as the target platform. When asked how to set up the tagging server, choose {b("Manually provision tagging server")} and copy the {b("Container Config")}. Already have a server container? Open it, then Admin → Container settings.
            </s-list-item>
            <s-list-item>
              Have your {b("GA4 Measurement ID")} ready (starts with G-). Meta Pixel ID and access token are optional; you can add them later in the Tagioo dashboard.
            </s-list-item>
          </s-ordered-list>
          <s-paragraph>
            <s-link href="https://developers.google.com/tag-platform/tag-manager/server-side/manual-setup-guide" target="_blank">How to create a GTM server container</s-link>
            {" · "}
            <s-link href="https://tagioo.com/docs#shopify" target="_blank">Tagioo Shopify setup guide</s-link>
          </s-paragraph>
        </s-stack>
      </s-box>
    </s-stack>
  );
}

// Optional web GTM container for storefront pages (Stape-style setup). The
// app pixel keeps checkout and purchase, which run no theme code. Laid out as
// a checklist that Tagioo checks itself, and folded away once it all works.
const CHECK_TEXT = {
  published: {
    published: ["done", "Published. Google serves this container."],
    not_published: ["warn", "Google can't find a published container with this ID. Check the ID, then click Publish in GTM."],
    unknown: ["unknown", "Google could not be reached to check. Try again in a minute."],
  },
  embed: {
    on: ["done", "On. The container loads on your store pages."],
    off: ["todo", "Not on yet. Turn it on, click Save in the theme editor, then check again."],
    password: ["unknown", "Your store is password-protected, so Tagioo can't look. Turn the app embed on and save the theme."],
    unknown: ["unknown", "Your store could not be reached to check. Try again in a minute."],
  },
  ga4History: {
    off: ["done", "Off. Each page view counts once."],
    on: ["warn", "Still on, so variant changes count extra page views. Untick it and click Save. Google takes up to 15 minutes to apply it, then check again."],
    unknown: ["unknown", "Google could not be reached to check. Try again in a minute."],
  },
};

function stepBadge(state) {
  if (state === "done") return <s-badge tone="success">Done</s-badge>;
  if (state === "warn") return <s-badge tone="warning">Needs attention</s-badge>;
  if (state === "unknown") return <s-badge>Not checked</s-badge>;
  return <s-badge tone="neutral">To do</s-badge>;
}

function checklistStep(number, title, state, body, note) {
  return (
    <s-stack direction="block" gap="small-200">
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-text type="strong">{number}. {title}</s-text>
        {stepBadge(state)}
      </s-stack>
      {body}
      {note ? <s-text tone={state === "warn" ? "critical" : "subdued"}>{note}</s-text> : null}
    </s-stack>
  );
}

function webGtmStates(savedId, check) {
  const published = savedId && check?.published ? CHECK_TEXT.published[check.published] || CHECK_TEXT.published.unknown : null;
  const embed = savedId && check?.embed ? CHECK_TEXT.embed[check.embed] || CHECK_TEXT.embed.unknown : null;
  const ga4History = savedId && check?.ga4History ? CHECK_TEXT.ga4History[check.ga4History] || CHECK_TEXT.ga4History.unknown : null;
  return {
    published: published || [savedId ? "unknown" : "todo", ""],
    embed: embed || [savedId ? "unknown" : "todo", ""],
    ga4History: ga4History || [savedId ? "unknown" : "todo", ""],
    allDone: Boolean(savedId && check?.published === "published" && check?.embed === "on" && check?.ga4History !== "on"),
  };
}

// Optional browser Meta Pixel on checkout: a Shopify custom pixel the
// merchant pastes once (apps cannot install custom pixels).
function checkoutPixelStep(shop, pixelFetcher, copyCode) {
  const result = pixelFetcher.data?.checkoutPixel;
  return (
    <s-stack direction="block" gap="small-200">
      <s-text type="strong">6. Optional: Meta Pixel on checkout</s-text>
      <s-paragraph>
        Shopify loads no web container on checkout, so checkout and purchase reach Meta from the server only. To add browser events too, paste this code once as a custom pixel: in <s-link href={`https://${shop}/admin/settings/customer_events`} target="_blank">Settings → Customer events</s-link>, click Add custom pixel, name it Tagioo checkout Meta Pixel, paste the code, click Save, then Connect. Its events use the same event IDs as the server events, so Meta counts each one once.
      </s-paragraph>
      {result?.error ? <s-banner tone="critical">{result.error}</s-banner> : null}
      {result?.code ? (
        <s-stack direction="block" gap="small-200">
          <pre style={{ maxHeight: "220px", overflow: "auto", padding: "12px", background: "#f6f6f7", borderRadius: "8px", fontSize: "12px", whiteSpace: "pre-wrap", wordBreak: "break-word", margin: 0 }}>{result.code}</pre>
          <s-stack direction="inline" gap="base">
            <s-button variant="primary" onClick={() => copyCode(result.code)}>Copy code</s-button>
          </s-stack>
        </s-stack>
      ) : (
        <pixelFetcher.Form method="post">
          <input type="hidden" name="intent" value="checkout-pixel" />
          <s-button type="submit" {...(pixelFetcher.state !== "idle" ? { loading: true } : {})}>Get checkout pixel code</s-button>
        </pixelFetcher.Form>
      )}
      <s-text tone="subdued">Don&apos;t also install Shopify&apos;s Facebook &amp; Instagram app pixel, or checkout events count twice. In Meta Events Manager, open your dataset → Settings → Conversions API, and if &quot;Conversions API with Meta&quot; shows Active, choose Actions → Disconnect: Tagioo already sends the server events, and that option makes Meta receive a second server copy of every browser event.</s-text>
    </s-stack>
  );
}

// GA4's enhanced measurement sends an extra page_view whenever the theme
// changes the URL without a reload (variant picker). Tagioo already sends the
// real page views, so that option doubles them in GA4 and Meta. Apps cannot
// change GA4 settings, so the merchant turns it off once.
function ga4HistoryStep(b, state) {
  return checklistStep(5, "Turn off one GA4 setting", state[0], (
      <s-paragraph>
        In Google Analytics, open {b("Admin")} → {b("Data streams")} → your web stream → the gear next to {b("Enhanced measurement")} → {b("Page views")} → {b("Show advanced settings")}, untick {b("Page changes based on browser history events")}, then click {b("Save")}. Tagioo already sends every page view; with this on, picking a product variant counts extra page views in GA4 and Meta.
      </s-paragraph>
  ), state[1]);
}

function webGtmSection({ shop, apiKey, savedId, check, showSteps, setShowSteps, fetcher, checkFetcher, templateFetcher, pixelFetcher, copyCode }) {
  const b = (text) => <s-text type="strong" fontWeight="bold">{text}</s-text>;
  const busy = fetcher.state !== "idle";
  const checking = checkFetcher.state !== "idle" || (busy && fetcher.formData?.get("gtmId"));
  const result = fetcher.data?.webGtm;
  const checkError = checkFetcher.data?.webGtmCheck?.error;
  const embedUrl = `https://${shop}/admin/themes/current/editor?context=apps&activateAppId=${apiKey}/web-gtm`;
  const states = webGtmStates(savedId, check);
  const checkButton = savedId ? (
    <checkFetcher.Form method="post">
      <input type="hidden" name="intent" value="web-gtm-check" />
      <s-button type="submit" {...(checking ? { loading: true } : {})}>Check setup</s-button>
    </checkFetcher.Form>
  ) : null;
  const removeButton = savedId ? (
    <fetcher.Form method="post">
      <input type="hidden" name="intent" value="web-gtm" />
      <input type="hidden" name="gtmId" value="" />
      <s-button type="submit" variant="tertiary" tone="critical" {...(busy ? { loading: true } : {})}>Remove web container</s-button>
    </fetcher.Form>
  ) : null;

  if (states.allDone && !showSteps) {
    return (
      <s-section heading="Web GTM container">
        <s-stack direction="block" gap="base">
          <s-banner tone="success">
            Web GTM is working: {b(savedId)} loads on your store pages and sends page views, product views and add to cart to your Tagioo server container. Checkout and purchase come from the Tagioo app pixel.
          </s-banner>
          {ga4HistoryStep(b, states.ga4History)}
          {checkoutPixelStep(shop, pixelFetcher, copyCode)}
          <s-stack direction="inline" gap="base">
            {checkButton}
            <s-button variant="tertiary" onClick={() => setShowSteps(true)}>Show setup steps</s-button>
            {removeButton}
          </s-stack>
        </s-stack>
      </s-section>
    );
  }

  return (
    <s-section heading="Web GTM container (optional)">
      <s-stack direction="block" gap="base">
        <s-paragraph>
          Want browser tags too, such as the Meta Pixel, Google Ads remarketing, TikTok Pixel, or heatmap and chat tools? Load your own {b("web")} Google Tag Manager container on your store pages. It sends page views, product views and add to cart to your Tagioo server container. Checkout and purchase stay with the Tagioo app pixel, because Shopify runs no theme code on checkout. Tagioo checks each step for you.
        </s-paragraph>
        {result?.error ? <s-banner tone="critical">{result.error}</s-banner> : null}
        {checkError ? <s-banner tone="critical">{checkError}</s-banner> : null}
        {result?.message && !result.error ? <s-banner tone="success">{result.message}</s-banner> : null}

        {checklistStep(1, "Create a web container", savedId ? "done" : "todo", (
          <s-paragraph>
            In <s-link href="https://tagmanager.google.com" target="_blank">Google Tag Manager</s-link>, create a container with target platform {b("Web")} and copy its ID ({b("GTM-…")}).
          </s-paragraph>
        ))}
        <s-divider />
        {checklistStep(2, "Import the Tagioo template and publish", states.published[0], (
          <s-stack direction="block" gap="small-200">
            <s-paragraph>
              In GTM, open the web container, choose Admin → Import container, select this file, choose {b("Merge")}, then click {b("Submit")} → {b("Publish")}.
            </s-paragraph>
            <templateFetcher.Form method="post">
              <input type="hidden" name="intent" value="web-template" />
              <s-button type="submit" {...(templateFetcher.state !== "idle" ? { loading: true } : {})}>Download web container template</s-button>
            </templateFetcher.Form>
            <s-text tone="subdued">The template sends GA4 and, when your container has a Meta Pixel ID, the Meta Pixel. For Google Ads or TikTok browser tags, generate it in the Tagioo Setup guide instead.</s-text>
          </s-stack>
        ), states.published[1])}
        <s-divider />
        {checklistStep(3, "Enter the container ID", savedId ? "done" : "todo", (
          <fetcher.Form method="post">
            <input type="hidden" name="intent" value="web-gtm" />
            <s-stack direction="inline" gap="base" alignItems="end">
              <s-text-field key={savedId || "empty"} label="Web container ID" name="gtmId" placeholder="GTM-ABC1234" defaultValue={savedId} />
              <s-button type="submit" variant="primary" {...(busy ? { loading: true } : {})}>Save</s-button>
            </s-stack>
          </fetcher.Form>
        ))}
        <s-divider />
        {checklistStep(4, "Turn on the app embed", states.embed[0], (
          <s-paragraph>
            <s-link href={embedUrl} target="_blank">Open the theme editor with the Tagioo web GTM app embed</s-link>, make sure it is on, then click {b("Save")}. Until it is on, the app pixel keeps sending storefront events, so nothing is lost.
          </s-paragraph>
        ), states.embed[1])}
        <s-divider />
        {ga4HistoryStep(b, states.ga4History)}
        <s-divider />
        {checkoutPixelStep(shop, pixelFetcher, copyCode)}

        <s-banner tone="warning">
          Remove any other GA4, Meta, Google Ads or TikTok tags from your theme and other apps (including Shopify&apos;s Facebook &amp; Instagram and Google &amp; YouTube apps, and TikTok&apos;s own Shopify app), or those events count twice.
        </s-banner>
        <s-stack direction="inline" gap="base">
          {checkButton}
          {states.allDone ? <s-button variant="tertiary" onClick={() => setShowSteps(false)}>Hide setup steps</s-button> : null}
          {removeButton}
        </s-stack>
      </s-stack>
    </s-section>
  );
}

// Tagioo's tracking self-test, run from Shopify admin. GA4 API secret and
// Meta are optional for a Shopify store, so missing ones are shown as such
// rather than as failures.
function trackingTestRows(result) {
  if (!result?.checks) return [];
  const { checks } = result;
  return [
    ["Server container", checks.container?.ok ? "done" : "warn", checks.container?.detail || ""],
    result.hasApiSecret
      ? ["GA4", checks.ga4?.ok ? "done" : "warn", checks.ga4?.detail || ""]
      : ["GA4", "unknown", "No GA4 API secret saved, so Tagioo can't test GA4 directly (optional). The server container check above covers the GA4 client."],
    result.hasMeta
      ? ["Meta Conversions API", checks.meta?.ok ? "done" : "warn", checks.meta?.detail || ""]
      : ["Meta Conversions API", "unknown", "Not set up. Add your Meta Pixel ID and access token in the Tagioo dashboard."],
  ];
}

function trackingTestBlock(fetcher) {
  const result = fetcher.data?.trackingTest;
  const rows = trackingTestRows(result);
  return (
    <s-stack direction="block" gap="small-200">
      <s-paragraph>Checks that your server container is published and that its GA4 and Meta connections work. Meta gets one test event, which shows only in Events Manager → Test events.</s-paragraph>
      {result?.error ? <s-banner tone="critical">{result.error}</s-banner> : null}
      {rows.map(([name, state, detail]) => (
        <s-stack key={name} direction="block" gap="small-100">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text>{name}</s-text>
            {stepBadge(state)}
          </s-stack>
          {detail ? <s-text tone={state === "warn" ? "critical" : "subdued"}>{detail}</s-text> : null}
        </s-stack>
      ))}
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="tracking-test" />
        <s-button type="submit" {...(fetcher.state !== "idle" ? { loading: true } : {})}>{rows.length ? "Run the test again" : "Run tracking test"}</s-button>
      </fetcher.Form>
    </s-stack>
  );
}

// GTM server Preview: Tagioo starts a preview server on demand (60 minutes),
// otherwise Preview in GTM shows 502 Bad Gateway.
function gtmPreviewBlock(fetcher) {
  const result = fetcher.data?.gtmPreview;
  const until = result?.expiresAt ? new Date(result.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  return (
    <s-stack direction="block" gap="small-200">
      <s-paragraph>To debug your server container in Google Tag Manager, start Preview here first, then click Preview in your server container. Preview runs for 60 minutes; start it again to extend.</s-paragraph>
      {result?.error ? <s-banner tone="critical">{result.error}</s-banner> : null}
      {result?.running ? (
        <s-banner tone="success">Preview is ready{until ? ` until ${until}` : ""}. Now open your server container in <s-link href="https://tagmanager.google.com/" target="_blank">Google Tag Manager</s-link> and click Preview. If GTM still can&apos;t connect, check Admin → Container Settings → Server container URL is your tracking domain.</s-banner>
      ) : null}
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="gtm-preview" />
        <s-button type="submit" {...(fetcher.state !== "idle" ? { loading: true } : {})}>{result?.running ? "Extend Preview" : "Start GTM Preview"}</s-button>
      </fetcher.Form>
    </s-stack>
  );
}

// Downloads a GTM template the merchant imports into Google Tag Manager.
function downloadJson(template, fileName) {
  const blob = new Blob([JSON.stringify(template, null, 2)], { type: "application/json" });
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

// The app's pages, in the Shopify admin sidebar (see routes/app.jsx). They
// share one loader and action, so each page can run every intent.
export const APP_PAGES = {
  home: { path: "/app", heading: "Tagioo Server-Side Tracking" },
  setup: { path: "/app/setup", heading: "Setup" },
  tools: { path: "/app/tools", heading: "Test & debug" },
  plan: { path: "/app/plan", heading: "Plan & billing" },
  settings: { path: "/app/settings", heading: "Settings" },
};

// Small layout pieces Polaris web components don't cover: the setup progress
// rows and the store details list on Home.
const HOME_CSS = `
.tg-progress{display:flex;flex-direction:column}
.tg-progress-row{display:flex;gap:12px;align-items:center;padding:12px 0;border-top:1px solid #ebebeb}
.tg-progress-row:first-child{border-top:0;padding-top:4px}
.tg-progress-dot{flex:none;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:650;border:1.5px dashed #b5b5b5;color:#616161;background:#fff}
.tg-progress-dot--done{border:0;background:#29845a;color:#fff}
.tg-progress-dot--warn{border:0;background:#ffb800;color:#251a00}
.tg-progress-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.tg-progress-title{font-size:13px;font-weight:600;color:#303030}
.tg-progress-title--done{color:#616161;text-decoration:line-through;font-weight:500}
.tg-progress-sub{font-size:12px;color:#616161}
.tg-progress-bar{height:6px;border-radius:999px;background:#ebebeb;overflow:hidden;margin:2px 0 4px}
.tg-progress-bar span{display:block;height:100%;background:#29845a;border-radius:999px}
.tg-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 24px;margin:0}
@media (max-width:640px){.tg-facts{grid-template-columns:1fr}}
.tg-facts dt{font-size:12px;color:#616161;margin:0 0 2px}
.tg-facts dd{font-size:13px;color:#303030;margin:0;font-weight:550;word-break:break-all}
.tg-foot{text-align:center;font-size:12px;color:#616161;padding:4px 0 12px}
.tg-steps{display:flex;gap:8px;list-style:none;margin:0 0 14px;padding:0;flex-wrap:wrap}
.tg-steps li{display:flex;align-items:center;gap:8px;font-size:13px;color:#616161}
.tg-steps li+li{padding-left:36px;background:linear-gradient(#c9c9c9,#c9c9c9) 2px 50%/24px 1px no-repeat}
@media (max-width:490px){.tg-steps{padding:0 16px;gap:4px}}
.tg-steps .tg-step-now{color:#303030;font-weight:650}
.tg-steps .tg-step-now .tg-progress-dot{border:0;background:#303030;color:#fff}
.tg-later{display:flex;flex-direction:column;align-items:center;gap:2px;font-size:12px;color:#616161;text-align:center}
.tg-progress-bar--warn span{background:#ffb800}
.tg-pill{display:inline-flex;align-items:center;background:#e3f1df;color:#0c5132;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600}
`;

function progressRow({ key, number, state, title, sub, action }) {
  const done = state === "done";
  return (
    <div key={key} className="tg-progress-row">
      <span className={`tg-progress-dot${done ? " tg-progress-dot--done" : state === "warn" ? " tg-progress-dot--warn" : ""}`}>
        {done ? "✓" : state === "warn" ? "!" : number}
      </span>
      <div className="tg-progress-text">
        <span className={`tg-progress-title${done ? " tg-progress-title--done" : ""}`}>{title}</span>
        {sub ? <span className="tg-progress-sub">{sub}</span> : null}
      </div>
      {action && !done ? action : null}
    </div>
  );
}

function onboardingSteps(current) {
  return (
    <ol className="tg-steps" aria-label="Setup steps">
      {["Workspace", "Plan", "Connect store"].map((title, index) => {
        const number = index + 1;
        const done = number < current;
        return (
          <li key={title} className={number === current ? "tg-step-now" : ""} {...(number === current ? { "aria-current": "step" } : {})}>
            <span className={`tg-progress-dot${done ? " tg-progress-dot--done" : ""}`}>{done ? "✓" : number}</span>
            {title}
          </li>
        );
      })}
    </ol>
  );
}

// Home on the Free plan: how much is used and the way to a paid plan.
function freePlanCard({ usage, founding, hasSetupCall, onChoose }) {
  const number = (value) => Number(value || 0).toLocaleString("en-US");
  const share = usage ? Math.min(100, Math.round((Number(usage.used || 0) / usage.limit) * 100)) : 0;
  return (
    <s-section heading="You're on the Free plan">
      <s-stack direction="block" gap="small-200">
        {usage ? (
          <>
            <s-text type="strong">{number(usage.used)} of {number(usage.limit)} free events used</s-text>
            <div className={`tg-progress-bar${share >= 80 ? " tg-progress-bar--warn" : ""}`} role="progressbar" aria-label="Free events used" aria-valuenow={share} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${share}%` }} /></div>
          </>
        ) : null}
        <s-paragraph>
          {usage?.graceUntil
            ? `You used your free events. Tracking keeps running until ${new Date(usage.graceUntil).toLocaleString()}, then it pauses until you choose a plan.`
            : "Tracking pauses at 15,000 events in 30 days. Choose a plan so no sale goes missing."}
          {hasSetupCall ? " Sif sets it up with you on a free call." : ""}
        </s-paragraph>
        <s-stack direction="inline">
          <s-button variant="primary" onClick={onChoose}>{founding ? `Choose a plan, $${founding.firstMonthUsd} first month` : "Choose a plan"}</s-button>
        </s-stack>
      </s-stack>
    </s-section>
  );
}

// The same request for every store, whatever its results (see review-prompt.js).
function reviewBanner({ bannerRef, onReview, onDismiss }) {
  return (
    <s-banner ref={bannerRef} tone="info" heading="How is Tagioo working for your store?" dismissible>
      <s-stack direction="block" gap="base">
        <s-paragraph>Your feedback helps other merchants decide. Would you leave an honest review on the Shopify App Store?</s-paragraph>
        <s-stack direction="inline" gap="small-200">
          <s-button href={REVIEW_URL} target="_blank" variant="primary" onClick={onReview}>Write a review</s-button>
          <s-button variant="secondary" onClick={onDismiss}>Not now</s-button>
        </s-stack>
        <s-paragraph>Something not working? <s-link href={SUPPORT_URL} target="_blank">Contact support</s-link></s-paragraph>
      </s-stack>
    </s-banner>
  );
}

// Which page this is, from the URL. React Router wraps each route's default
// export and passes it only its own props, so the page can't come in as a prop.
export function pageForPath(pathname) {
  const path = String(pathname || "").replace(/\/+$/, "");
  return Object.keys(APP_PAGES).find((name) => APP_PAGES[name].path === path) || "home";
}

export default function Index() {
  const view = pageForPath(useLocation().pathname);
  const initial = useLoaderData();
  const navigate = useNavigate();
  const fetcher = useFetcher();
  const workspaceFetcher = useFetcher();
  const statusFetcher = useFetcher();
  const dnsFetcher = useFetcher();
  const templateFetcher = useFetcher();
  const unlinkFetcher = useFetcher();
  const webGtmFetcher = useFetcher();
  const webCheckFetcher = useFetcher();
  const webTemplateFetcher = useFetcher();
  const trackingTestFetcher = useFetcher();
  const checkoutPixelFetcher = useFetcher();
  const gtmPreviewFetcher = useFetcher();
  const [showWebGtmSteps, setShowWebGtmSteps] = useState(false);
  const revalidator = useRevalidator();
  const shopify = useAppBridge();
  const { workspace, dashboardUrl, signupUrl, loginUrl } = initial.tagioo;
  const connection = fetcher.data && Object.prototype.hasOwnProperty.call(fetcher.data, "connection")
    ? fetcher.data.connection
    : initial.connection;
  const billing = (connection && fetcher.data?.billing) || initial.billing;
  const busyIntent = fetcher.state !== "idle" ? String(fetcher.formData?.get("intent") || "") : "";
  const containers = workspace.containers || [];
  const connectable = containers.filter((container) => container.connectable);
  const [addingContainer, setAddingContainer] = useState(false);
  // The plan decides how many containers a workspace may have (Free and
  // Starter: one). At the limit the form is replaced by an upgrade note.
  const canAddContainer = workspace.canAddContainer !== false;
  const showContainerForm = canAddContainer && (addingContainer || connectable.length === 0);
  const { offer, prices } = initial;
  const page = APP_PAGES[view] || APP_PAGES.home;
  const go = (name) => navigate(APP_PAGES[name].path);

  const planFetcher = useFetcher();
  useEffect(() => {
    // Shopify's approval page must open at the top level, outside the app iframe.
    if (planFetcher.data?.confirmationUrl) window.open(planFetcher.data.confirmationUrl, "_top");
    else if (planFetcher.data?.message) shopify.toast.show(planFetcher.data.message);
    else if (planFetcher.data?.error) shopify.toast.show(planFetcher.data.error, { isError: true });
  }, [planFetcher.data, shopify]);
  const planBilling = planFetcher.data?.billing;
  const currentPlan = (planBilling || billing).plan || "Free";
  const trackingPaused = currentPlan === "Free" && !offer?.handover ? pausedReason(offer) : "";
  // "Continue free" on the onboarding plan step, remembered in this browser.
  // null until read, so neither step flashes before the other.
  const planLaterKey = `tagioo-plan-later:${initial.shop}`;
  const [planLater, setPlanLater] = useState(null);
  useEffect(() => {
    let saved = false;
    try { saved = window.localStorage.getItem(planLaterKey) === "1"; } catch { /* storage blocked: ask again */ }
    setPlanLater(saved);
  }, [planLaterKey]);
  const choosePlanLater = (later) => {
    setPlanLater(later);
    try { window.localStorage.setItem(planLaterKey, later ? "1" : ""); } catch { /* storage blocked */ }
  };

  useEffect(() => {
    if (fetcher.data?.message) shopify.toast.show(fetcher.data.message);
    if (fetcher.data?.error) shopify.toast.show(fetcher.data.error, { isError: true });
  }, [fetcher.data, shopify]);

  useEffect(() => {
    if (workspaceFetcher.data?.message) shopify.toast.show(workspaceFetcher.data.message);
  }, [workspaceFetcher.data, shopify]);

  useEffect(() => {
    if (unlinkFetcher.data?.message) shopify.toast.show(unlinkFetcher.data.message);
    if (unlinkFetcher.data?.error) shopify.toast.show(unlinkFetcher.data.error, { isError: true });
  }, [unlinkFetcher.data, shopify]);

  // Linking happens on tagioo.com in another tab or window. After the merchant
  // opens one of those links, check every few seconds (and whenever this page
  // regains focus) until the workspace appears, so no manual reload is needed.
  // Focus also picks up a container added in the Tagioo dashboard.
  const revalidatorRef = useRef(revalidator);
  revalidatorRef.current = revalidator;
  const [awaitingLinkSince, setAwaitingLinkSince] = useState(0);
  const awaitLink = () => setAwaitingLinkSince(Date.now());
  useEffect(() => {
    if (connection) return undefined;
    const refresh = () => {
      if (revalidatorRef.current.state === "idle") revalidatorRef.current.revalidate();
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("focus", refresh);
    const poll = awaitingLinkSince && !workspace.linked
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

  // The connected container's launch state loads after the page, so opening
  // the app never waits on Tagioo.
  const statusSubmit = statusFetcher.submit;
  const connectedShop = connection?.shop || "";
  const needsStatus = view === "home" || view === "setup" || view === "tools";
  useEffect(() => {
    if (connectedShop && needsStatus) statusSubmit({ intent: "container-status" }, { method: "post" });
  }, [connectedShop, needsStatus, statusSubmit]);
  useEffect(() => {
    if (dnsFetcher.data?.dnsCheck) statusSubmit({ intent: "container-status" }, { method: "post" });
  }, [dnsFetcher.data, statusSubmit]);
  const containerStatus = statusFetcher.data?.containerStatus || null;
  const statusLoading = needsStatus && Boolean(connectedShop) && !containerStatus;
  const connectedContainer = containerStatus?.container || null;
  const dnsTarget = containerStatus?.dnsTarget || "";
  const containerLive = ["live", "http_live"].includes(connectedContainer?.status);
  // Tagioo answered but lists no container for this store: it is connected to
  // tracking settings without a real container (or one that is gone), so its
  // events and purchases never reach the workspace's Event Logs.
  const containerMissing = Boolean(containerStatus?.available) && !connectedContainer;
  const setupComplete = containerLive && Boolean(connectedContainer?.setupDone);

  // Asked after the page has loaded, so Home never waits for it.
  const reviewFetcher = useFetcher();
  const reviewSubmit = reviewFetcher.submit;
  const [reviewAnswered, setReviewAnswered] = useState(false);
  useEffect(() => {
    if (connectedShop && view === "home") reviewSubmit({ intent: "review-status" }, { method: "post" });
  }, [connectedShop, view, reviewSubmit]);
  const answerReview = useCallback((intent) => {
    setReviewAnswered(true);
    reviewSubmit({ intent }, { method: "post" });
  }, [reviewSubmit]);
  const showReviewBanner = !reviewAnswered && Boolean(reviewFetcher.data?.reviewPrompt?.show);
  const reviewBannerRef = useRef(null);
  useEffect(() => {
    // The banner's close button. React 18 does not attach custom element events.
    const element = showReviewBanner ? reviewBannerRef.current : null;
    if (!element) return undefined;
    const dismissed = () => answerReview("review-dismiss");
    element.addEventListener("dismiss", dismissed);
    return () => element.removeEventListener("dismiss", dismissed);
  }, [showReviewBanner, answerReview]);
  const reviewLink = (
    <s-link href={REVIEW_URL} target="_blank" onClick={() => answerReview("review-click")}>Leave a review</s-link>
  );

  const webGtmId = webGtmFetcher.data?.webGtm && "gtmId" in webGtmFetcher.data.webGtm
    ? webGtmFetcher.data.webGtm.gtmId
    : connection?.webGtmId || "";
  // The latest check wins: from Save (published + embed) or from Check setup.
  const [webGtmCheck, setWebGtmCheck] = useState(null);
  useEffect(() => {
    const check = webCheckFetcher.data?.webGtmCheck;
    if (check && !check.error) setWebGtmCheck(check);
  }, [webCheckFetcher.data]);
  useEffect(() => {
    const saved = webGtmFetcher.data?.webGtm;
    if (saved && !saved.error) setWebGtmCheck(saved.check || null);
  }, [webGtmFetcher.data]);
  const webCheckSubmit = webCheckFetcher.submit;
  const webGtmIdOnLoad = initial.connection?.webGtmId || "";
  const needsWebCheck = view === "home" || view === "setup";
  useEffect(() => {
    // Opening Home or Setup re-checks a saved web container, so the checklist is current.
    if (webGtmIdOnLoad && needsWebCheck) webCheckSubmit({ intent: "web-gtm-check" }, { method: "post" });
  }, [webGtmIdOnLoad, needsWebCheck, webCheckSubmit]);
  useEffect(() => {
    const result = webTemplateFetcher.data?.webTemplate;
    if (!result) return;
    if (result.error) shopify.toast.show(result.error, { isError: true });
    else downloadJson(result.template, result.fileName || "tagioo-shopify-web-template.json");
  }, [webTemplateFetcher.data, shopify]);

  // Hand the template to the browser as a file the merchant imports into GTM.
  useEffect(() => {
    const result = templateFetcher.data?.serverTemplate;
    if (!result) return;
    if (result.error) {
      shopify.toast.show(result.error, { isError: true });
      return;
    }
    downloadJson(result.template, result.fileName || "tagioo-server-template.json");
    // Tagioo now counts the template step as done; reload the steps.
    setTimeout(() => statusSubmit({ intent: "container-status" }, { method: "post" }), 1_500);
  }, [templateFetcher.data, shopify, statusSubmit]);

  useEffect(() => {
    if (unlinkFetcher.data?.unlinked && revalidatorRef.current.state === "idle") revalidatorRef.current.revalidate();
  }, [unlinkFetcher.data]);

  // Each dashboard link works once; fetch a fresh one after it is opened.
  const refreshDashboardLink = () => setTimeout(() => revalidator.revalidate(), 1500);
  const dashboardButton = dashboardUrl ? (
    <s-button href={dashboardUrl} target="_blank" variant={connection ? "primary" : "secondary"} onClick={refreshDashboardLink}>Open Tagioo dashboard</s-button>
  ) : null;
  const connectError = fetcher.data?.error && fetcher.data.failedIntent === "connect" ? fetcher.data.error : "";
  const createError = fetcher.data?.error && fetcher.data.failedIntent === "create-container" ? fetcher.data.error : "";
  const b = (text) => <s-text type="strong" fontWeight="bold">{text}</s-text>;

  const { bookingUrl = "", whatsappUrl = "" } = offer?.help || {};
  const setupHelp = bookingUrl ? (
    <s-banner tone="info" heading="Too hard? Book a free setup call">
      Sif, Tagioo&apos;s founder, does these steps with you on a 30-minute call.
      <s-button slot="secondary-actions" href={bookingUrl} target="_blank">Book my free call</s-button>
      {whatsappUrl ? <s-button slot="secondary-actions" href={whatsappUrl} target="_blank">Ask on WhatsApp</s-button> : null}
    </s-banner>
  ) : null;
  const helpAside = (
    <s-section slot="aside" heading="Need help?">
      <s-stack direction="block" gap="small-200">
        {bookingUrl ? <s-link href={bookingUrl} target="_blank">Book a free setup call with Sif</s-link> : null}
        {whatsappUrl ? <s-link href={whatsappUrl} target="_blank">Ask on WhatsApp</s-link> : null}
        <s-paragraph>Step-by-step guides for every part of the setup.</s-paragraph>
        <s-link href="https://tagioo.com/docs#shopify" target="_blank">Tagioo Shopify setup guide</s-link>
        <s-link href="https://tagioo.com/docs" target="_blank">All Tagioo docs</s-link>
      </s-stack>
    </s-section>
  );
  const installsAside = (
    <s-section slot="aside" heading="What Tagioo installs">
      <s-unordered-list>
        <s-list-item>A Shopify app pixel for page, product, cart and checkout events</s-list-item>
        <s-list-item>A signed paid-order webhook for reliable Purchase tracking</s-list-item>
        <s-list-item>Matching event IDs so browser and server Purchase deduplicate</s-list-item>
      </s-unordered-list>
    </s-section>
  );

  // ---------- Not connected yet: Home is the onboarding (workspace, plan,
  // connect); other pages point to it.
  const planChosen = currentPlan !== "Free";
  const canChoosePlan = billing.enabled && (planChosen || canChooseBeforeConnect(offer));
  const onFreePlan = canChoosePlan && !planChosen && !offer?.handover && !offer?.grant;
  const askForPlan = onFreePlan && !planLater;
  const onboardingStep = !workspace.linked ? 1 : askForPlan ? 2 : 3;
  const planSection = (onboarding) => renderPlanSection({ billing: planBilling || billing, offer, prices, planFetcher, onboarding });
  const planStep = planLater === null ? (
    <s-section accessibilityLabel="Loading"><s-spinner accessibilityLabel="Loading" size="base" /></s-section>
  ) : (
    <s-section accessibilityLabel="Choose your plan">
      <s-stack direction="block" gap="base">
        {planSection(true)}
        <div className="tg-later">
          <s-button variant="tertiary" onClick={() => choosePlanLater(true)}>Continue free, 15,000 events</s-button>
          <span>Every 30 days, no card. You can choose a plan later.</span>
        </div>
      </s-stack>
    </s-section>
  );
  const connectStep = (
    <s-section heading={workspace.linked ? "Connect this Shopify store" : "Set up Tagioo for this store"}>
      <s-stack direction="block" gap="base">
        {workspace.linked ? (
          <>
            {setupHelp}
            {onFreePlan ? (
              <s-paragraph>You&apos;re on the Free plan: 15,000 events every 30 days. <s-button variant="tertiary" onClick={() => choosePlanLater(false)}>See plans</s-button></s-paragraph>
            ) : null}
            <s-banner tone="success" heading={planChosen ? `${currentPlan} is active. Now connect your store` : `Tagioo workspace: ${workspace.tenantName}`}>
              {connectable.length
                ? "Choose the tracking container for this store and click Connect. Tagioo then installs the app pixel and the paid-order webhook."
                : "Add a tracking container for this store below. Tagioo then installs the app pixel and the paid-order webhook."}
            </s-banner>
            {containers.length ? (
              <s-stack direction="block" gap="small-200">
                {containers.map((container) => (
                  <s-box key={container.id || "primary"} padding="base" border="base" borderRadius="base">
                    <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                      <s-stack direction="block" gap="small-300">
                        <s-text type="strong">{container.name}</s-text>
                        <s-text color="subdued">{hostOf(container.trackingDomain) || "No tracking domain yet"}{container.measurementId ? ` · ${container.measurementId}` : ""}</s-text>
                        {containerBadge(container.status)}
                      </s-stack>
                      {container.connectable ? (
                        <fetcher.Form method="post">
                          <input type="hidden" name="intent" value="connect" />
                          <input type="hidden" name="tenantId" value={workspace.tenantId} />
                          <input type="hidden" name="containerId" value={container.id} />
                          <s-button type="submit" variant="primary" {...(busyIntent === "connect" && fetcher.formData?.get("containerId") === container.id ? { loading: true } : {})}>Connect</s-button>
                        </fetcher.Form>
                      ) : (
                        <s-text color="subdued">{container.otherSiteLabel
                          ? `Set up for your ${container.otherSiteLabel} site`
                          : container.connectedShop ? `Used by ${container.connectedShop}` : "Finish its setup in the Tagioo dashboard"}</s-text>
                      )}
                    </s-stack>
                  </s-box>
                ))}
              </s-stack>
            ) : null}
            {connectError ? <s-banner tone="critical" heading="Could not connect">{connectError}</s-banner> : null}
            {showContainerForm ? (
              <fetcher.Form method="post">
                <input type="hidden" name="intent" value="create-container" />
                <input type="hidden" name="tenantId" value={workspace.tenantId} />
                <s-stack direction="block" gap="base">
                  <s-heading>Add a tracking container for this store</s-heading>
                  {containerGuide(dnsTarget || "bd.tagioo.com")}
                  <s-text-field
                    label="Tracking subdomain"
                    name="trackingDomain"
                    placeholder="track.yourstore.com"
                    details={`A new subdomain of your store's own domain, such as track.yourstore.com. Don't use your myshopify.com address or a subdomain that's already in use. It must have a CNAME record pointing to ${dnsTarget || "bd.tagioo.com"}.`}
                    autocomplete="off"
                    required
                  />
                  <s-text-area
                    label="Server container config"
                    name="containerConfig"
                    rows={3}
                    details="A long code from Google Tag Manager. Open your Server container, go to Admin → Container settings, and copy the Container Config under “Manually provision tagging server”. Paste the whole code."
                    required
                  />
                  <s-text-field
                    label="GA4 Measurement ID"
                    name="ga4MeasurementId"
                    placeholder="G-XXXXXXXXXX"
                    details="In Google Analytics: Admin → Data streams → your web stream. The ID starts with G-."
                    autocomplete="off"
                    required
                  />
                  <s-text-field
                    label="Meta Pixel ID (optional)"
                    name="metaPixelId"
                    details="In Meta Events Manager, the number under your dataset (pixel) name. Leave empty if you don't advertise on Meta."
                    autocomplete="off"
                  />
                  <s-password-field
                    label="Meta Conversions API access token (optional)"
                    name="metaAccessToken"
                    autocomplete="off"
                    details="Events Manager → your dataset → Settings → Conversions API → Generate access token. Needed together with the Pixel ID."
                  />
                  <s-box padding="base" background="subdued" borderRadius="base">
                    <s-stack direction="block" gap="small-200">
                      {b("What happens next")}
                      <s-ordered-list>
                        <s-list-item>Tagioo creates your container and connects this store. The app pixel and the paid-order webhook are installed for you.</s-list-item>
                        <s-list-item>At your domain provider, add a {b("CNAME")} record: name = your tracking subdomain (for example {b("track")}), target = {b(dnsTarget || "bd.tagioo.com")}. Then click {b("Check DNS")} on the Setup page. DNS can take a few minutes to an hour.</s-list-item>
                        <s-list-item>Download the server container template, import it into your GTM Server container (Admin → Import container → {b("Merge")}), and click {b("Publish")}.</s-list-item>
                        <s-list-item>Place a test order and check Meta Test Events and GA4 Realtime.</s-list-item>
                      </s-ordered-list>
                    </s-stack>
                  </s-box>
                  {createError ? <s-banner tone="critical" heading="Could not add the container">{createError}</s-banner> : null}
                  <s-stack direction="inline" gap="base">
                    <s-button type="submit" variant="primary" {...(busyIntent === "create-container" ? { loading: true } : {})}>Add container and connect</s-button>
                    {connectable.length ? <s-button variant="tertiary" onClick={() => setAddingContainer(false)}>Cancel</s-button> : null}
                  </s-stack>
                </s-stack>
              </fetcher.Form>
            ) : canAddContainer ? (
              <s-button variant="tertiary" onClick={() => setAddingContainer(true)}>Add a new container for this store instead</s-button>
            ) : (
              <s-banner tone={connectable.length ? "info" : "warning"} heading="Container limit reached">
                Your Tagioo {workspace.plan || "current"} plan includes {workspace.containerLimit} {workspace.containerLimit === 1 ? "container" : "containers"}, and this workspace already uses {workspace.containersUsed}. To add a container for this store, first move this workspace to a larger plan from a store already connected to it, or from the Tagioo dashboard.
              </s-banner>
            )}
            {dashboardButton}
            <unlinkFetcher.Form method="post">
              <input type="hidden" name="intent" value="unlink" />
              <input type="hidden" name="tenantId" value={workspace.tenantId} />
              <s-paragraph>
                Wrong workspace? <s-button type="submit" variant="tertiary" {...(unlinkFetcher.state !== "idle" ? { loading: true } : {})}>Use a different Tagioo account</s-button>
              </s-paragraph>
            </unlinkFetcher.Form>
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
            <s-banner tone="warning" heading="Tagioo could not be reached">
              Reload the app in a moment. If you already have a Tagioo account, you can sign in now; this page updates when you come back.
            </s-banner>
            <s-stack direction="inline" gap="base">
              <s-button href={signupUrl} target="_blank" variant="primary" onClick={awaitLink}>Create free Tagioo account</s-button>
              <s-button href={loginUrl} target="_blank" onClick={awaitLink}>Sign in to Tagioo</s-button>
            </s-stack>
          </>
        )}
        {canChoosePlan ? null : (
          <s-banner tone="info" heading="Billed through Shopify">
            Paid plans are chosen here in the app and are billed on your Shopify invoice; Tagioo never asks for a card. A plan you already paid for on tagioo.com carries over with no second payment.
          </s-banner>
        )}
      </s-stack>
    </s-section>
  );

  if (!connection) {
    return (
      <s-page heading={page.heading} inlineSize={(view === "home" && onboardingStep === 2) || (view === "plan" && canChoosePlan) ? "large" : "base"}>
        <style>{HOME_CSS}</style>
        {view === "home" ? (
          <>
            {canChoosePlan || !workspace.linked ? onboardingSteps(onboardingStep) : null}
            {onboardingStep === 2 ? planStep : connectStep}
          </>
        ) : view === "plan" && canChoosePlan ? (
          <s-section accessibilityLabel={planChosen ? "Your plan" : "Choose your plan"}>{planSection(false)}</s-section>
        ) : (
          <s-section heading={view === "plan" && !workspace.linked ? "Create your free workspace first" : "Connect this store first"}>
            <s-stack direction="block" gap="base">
              <s-paragraph>
                {view === "plan"
                  ? workspace.linked
                    ? "Plans are chosen here after this store is connected to a Tagioo tracking container. They are billed on your Shopify invoice."
                    : `It takes one click on Home. Then choose your plan here: ${Object.entries(prices).map(([plan, price]) => `${plan} $${price}`).join(", ")} a month, billed on your Shopify invoice. You can also start free with 15,000 events every 30 days.`
                  : "This page opens up once this store is connected to a Tagioo tracking container. It takes about 5 minutes on Home."}
              </s-paragraph>
              <s-stack direction="inline" gap="base">
                <s-button variant="primary" onClick={() => go("home")}>Go to Home</s-button>
              </s-stack>
            </s-stack>
          </s-section>
        )}
        {view === "plan" || onboardingStep === 2 ? null : installsAside}
        {view === "plan" || onboardingStep === 2 ? null : helpAside}
      </s-page>
    );
  }

  // ---------- Connected: shared pieces.
  const states = webGtmStates(webGtmId, webGtmCheck);
  const statusBanner = containerMissing ? (
    <s-banner tone="critical" heading="This store has no Tagioo container">
      Its tracking settings do not belong to a container in your Tagioo workspace, so its events and purchases cannot appear in your Event Logs. Open Settings, disconnect, then add a tracking container for this store.
      <s-button slot="secondary-actions" onClick={() => go("settings")}>Open Settings</s-button>
    </s-banner>
  ) : trackingPaused ? (
    <s-banner tone="warning" heading="Tracking is paused: no events are being sent">
      {trackingPaused === "limit"
        ? "This store used its 15,000 free events for this 30-day cycle. Choose a plan to resume tracking."
        : "This store's paid plan ended. Choose a plan to resume tracking."}
      <s-button slot="secondary-actions" onClick={() => go("plan")}>Choose a plan</s-button>
    </s-banner>
  ) : null;

  // ---------- Home: status, what's left to do, store details.
  const progressSteps = [
    { key: "connect", state: "done", title: "Connect this store", sub: `App pixel and paid-order webhook installed on ${initial.shop}.` },
    {
      key: "plan",
      state: currentPlan !== "Free" ? "done" : trackingPaused ? "warn" : "todo",
      title: "Choose a plan",
      sub: currentPlan !== "Free" ? `You're on ${currentPlan}.` : offer?.founding && !offer?.handover ? `Founding offer: $${offer.founding.firstMonthUsd} first month on any plan.` : "Billed on your Shopify invoice. Cancel anytime.",
      action: <s-button variant={trackingPaused ? "primary" : "secondary"} onClick={() => go("plan")}>See plans</s-button>,
    },
    {
      key: "domain",
      state: containerLive ? "done" : connectedContainer?.status === "dns_pending" ? "warn" : "todo",
      title: "Make your tracking domain live",
      sub: statusLoading ? "Checking…" : containerLive ? `${hostOf(connection.trackingDomain)} is live.` : connectedContainer?.status === "dns_pending" ? `Add the CNAME record for ${hostOf(connection.trackingDomain)}, then check DNS.` : "Tagioo is starting your container.",
      action: <s-button onClick={() => go("setup")}>Go to Setup</s-button>,
    },
    {
      key: "template",
      state: connectedContainer?.setupDone ? "done" : "todo",
      title: "Import the server container template into GTM",
      sub: statusLoading ? "Checking…" : connectedContainer?.setupDone ? "Imported." : "Download it on the Setup page, import it into your GTM server container, then publish.",
      action: <s-button onClick={() => go("setup")}>Go to Setup</s-button>,
    },
  ];
  const requiredDone = progressSteps.filter((step) => step.state === "done").length;
  // On Free and running: what is used, and the plan offer.
  const usage = offer?.usage?.plan === "Free" && offer.usage.limit ? offer.usage : null;
  const showFreeCard = billing.enabled && offer && currentPlan === "Free" && !trackingPaused && !offer.handover && !offer.grant;
  const homeView = (
    <>
      <style>{HOME_CSS}</style>
      {statusBanner || (
        <s-banner tone={setupComplete ? "success" : "info"} heading={setupComplete ? "Tracking is on" : "Tracking is connected. A few steps left"}>
          {setupComplete
            ? "Storefront events and paid orders go to your tracking domain and on to your ad platforms."
            : "Your store sends events to Tagioo. Finish the steps below so your ad platforms receive them."}
        </s-banner>
      )}
      {showFreeCard ? freePlanCard({ usage, founding: offer.founding, hasSetupCall: Boolean(bookingUrl), onChoose: () => go("plan") }) : null}
      {showReviewBanner ? reviewBanner({
        bannerRef: reviewBannerRef,
        onReview: () => answerReview("review-click"),
        onDismiss: () => answerReview("review-dismiss"),
      }) : null}
      <s-section heading="Setup progress">
        <s-stack direction="block" gap="small-200">
          <s-text color="subdued">{requiredDone} of {progressSteps.length} done</s-text>
          <div className="tg-progress-bar"><span style={{ width: `${Math.round((requiredDone / progressSteps.length) * 100)}%` }} /></div>
          <div className="tg-progress">
            {progressSteps.map((step, index) => progressRow({ ...step, number: index + 1 }))}
          </div>
        </s-stack>
      </s-section>
      <s-section heading="Optional extras">
        <div className="tg-progress">
          {progressRow({
            key: "web-gtm",
            number: "+",
            state: states.allDone ? "done" : webGtmId ? "warn" : "todo",
            title: "Web GTM container for browser tags",
            sub: states.allDone ? `${webGtmId} loads on your store pages.` : webGtmId ? `${webGtmId} is saved; a step still needs attention.` : "Add Meta Pixel, Google Ads remarketing, TikTok Pixel or other browser tags.",
            action: <s-button variant="tertiary" onClick={() => go("setup")}>{webGtmId ? "Review" : "Set up"}</s-button>,
          })}
          {progressRow({
            key: "checkout-pixel",
            number: "+",
            state: "todo",
            title: "Meta Pixel on checkout",
            sub: "Paste a custom pixel once for browser checkout events that deduplicate with Tagioo's server events.",
            action: <s-button variant="tertiary" onClick={() => go("setup")}>Set up</s-button>,
          })}
        </div>
      </s-section>
      <s-section heading="Your tracking">
        <s-stack direction="block" gap="base">
          <dl className="tg-facts">
            <div><dt>Plan</dt><dd>{currentPlan === "Free" ? (trackingPaused ? "None (tracking paused)" : "Free") : currentPlan}</dd></div>
            <div><dt>Tagioo workspace</dt><dd>{connection.tenantName || connection.tenantId}</dd></div>
            <div><dt>Tracking domain</dt><dd>{connection.trackingDomain}</dd></div>
            <div><dt>GA4 Measurement ID</dt><dd>{connection.measurementId}</dd></div>
            <div><dt>Container status</dt><dd>{statusLoading ? "Checking…" : containerMissing ? <s-badge tone="critical">Missing</s-badge> : containerBadge(connectedContainer?.status)}</dd></div>
            <div><dt>Last paid order received</dt><dd>{connection.lastOrderAt ? new Date(connection.lastOrderAt).toLocaleString() : "Waiting for the first paid order"}</dd></div>
          </dl>
          <s-stack direction="inline" gap="base">
            {dashboardButton}
            {containerLive && !trackingPaused ? <s-button onClick={() => go("tools")}>Run tracking test</s-button> : null}
            <s-button variant="tertiary" onClick={() => go("settings")}>Connection settings</s-button>
          </s-stack>
        </s-stack>
      </s-section>
      <div className="tg-foot">{reviewLink}</div>
    </>
  );

  // ---------- Setup: domain + server template, then the optional web container.
  const setupView = (
    <>
      {statusBanner}
      <s-section heading="Server container">
        {statusLoading ? (
          <s-stack direction="inline" gap="small-200" alignItems="center"><s-spinner size="base" /><s-text color="subdued">Checking your container…</s-text></s-stack>
        ) : !connectedContainer ? (
          <s-paragraph>Tagioo could not find this store&apos;s container just now. Reload in a moment, or contact Tagioo support.</s-paragraph>
        ) : (
          <s-stack direction="block" gap="base">
            {setupComplete ? null : setupHelp}
            {setupComplete ? <s-banner tone="success">Your server container is live and set up. Nothing to do here. {reviewLink}</s-banner> : null}
            <s-stack direction="block" gap="small-200">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-text type="strong">1. Tracking domain</s-text>
                {containerBadge(connectedContainer.status)}
              </s-stack>
              {connectedContainer.status === "dns_pending" ? (
                <>
                  <s-paragraph>
                    At your domain provider, add a CNAME record for {b(hostOf(connection.trackingDomain))} that points to {b(dnsTarget || "bd.tagioo.com")}. Using Cloudflare? Set it to DNS only (grey cloud). Then check it here.
                  </s-paragraph>
                  <dnsFetcher.Form method="post">
                    <input type="hidden" name="intent" value="check-dns" />
                    <s-button type="submit" {...(dnsFetcher.state !== "idle" ? { loading: true } : {})}>Check DNS</s-button>
                  </dnsFetcher.Form>
                  {dnsFetcher.data?.dnsCheck?.message ? <s-text color="subdued">{dnsFetcher.data.dnsCheck.message}</s-text> : null}
                  {dnsFetcher.data?.dnsCheck?.error ? <s-banner tone="critical" heading="Could not check DNS">{dnsFetcher.data.dnsCheck.error}</s-banner> : null}
                </>
              ) : !containerLive ? (
                <s-paragraph>Tagioo is finishing this container. If its status does not change within a few minutes, contact Tagioo support.</s-paragraph>
              ) : (
                <s-paragraph>{hostOf(connection.trackingDomain)} receives this store&apos;s events.</s-paragraph>
              )}
            </s-stack>
            <s-divider />
            <s-stack direction="block" gap="small-200">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-text type="strong">2. Server container template</s-text>
                {stepBadge(connectedContainer.setupDone ? "done" : "todo")}
              </s-stack>
              <s-paragraph>
                In Google Tag Manager, open your server container, choose Admin → Import container, select this file and choose {b("Merge")}. Then publish the container.
              </s-paragraph>
              <templateFetcher.Form method="post">
                <input type="hidden" name="intent" value="server-template" />
                <s-button type="submit" {...(templateFetcher.state !== "idle" ? { loading: true } : {})}>{connectedContainer.setupDone ? "Download the template again" : "Download server container template"}</s-button>
              </templateFetcher.Form>
            </s-stack>
          </s-stack>
        )}
      </s-section>
      {webGtmSection({
        shop: initial.shop,
        apiKey: initial.apiKey,
        savedId: webGtmId,
        check: webGtmCheck,
        showSteps: showWebGtmSteps,
        setShowSteps: setShowWebGtmSteps,
        fetcher: webGtmFetcher,
        checkFetcher: webCheckFetcher,
        templateFetcher: webTemplateFetcher,
        pixelFetcher: checkoutPixelFetcher,
        copyCode: (code) => {
          navigator.clipboard?.writeText(code)
            .then(() => shopify.toast.show("Checkout pixel code copied"))
            .catch(() => shopify.toast.show("Select the code and copy it", { isError: true }));
        },
      })}
    </>
  );

  // ---------- Test & debug: self-test and GTM server Preview, once the domain is live.
  const toolsBlocked = statusLoading ? "" : trackingPaused ? "paused" : !containerLive ? "not_live" : "";
  const toolsView = (
    <>
      {statusBanner}
      {statusLoading ? (
        <s-section>
          <s-stack direction="inline" gap="small-200" alignItems="center"><s-spinner size="base" /><s-text color="subdued">Checking your container…</s-text></s-stack>
        </s-section>
      ) : toolsBlocked === "not_live" ? (
        <s-section heading="Available once your tracking domain is live">
          <s-stack direction="block" gap="base">
            <s-paragraph>The tracking test and GTM Preview need a live tracking domain. Finish the Server container steps on the Setup page first.</s-paragraph>
            <s-stack direction="inline" gap="base"><s-button variant="primary" onClick={() => go("setup")}>Go to Setup</s-button></s-stack>
          </s-stack>
        </s-section>
      ) : toolsBlocked === "paused" ? null : (
        <>
          <s-section heading="Tracking test">{trackingTestBlock(trackingTestFetcher)}</s-section>
          <s-section heading="GTM server Preview">{gtmPreviewBlock(gtmPreviewFetcher)}</s-section>
        </>
      )}
      <s-section heading="Check your ad platforms">
        <s-unordered-list>
          <s-list-item>Meta: Events Manager → your dataset → {b("Test events")}. Server events show as Conversions API.</s-list-item>
          <s-list-item>Google Analytics: Reports → {b("Realtime")}. Visit your store and watch page views arrive.</s-list-item>
          <s-list-item>Place a test order: the paid order reaches Tagioo through the order webhook, even if the buyer blocks scripts.</s-list-item>
        </s-unordered-list>
      </s-section>
    </>
  );

  // ---------- Plan & billing.
  const planView = (
    <>
      {statusBanner && !trackingPaused ? statusBanner : null}
      <s-section accessibilityLabel={currentPlan === "Free" ? "Choose your plan" : "Your plan"}>
        {planSection(false)}
      </s-section>
    </>
  );

  // ---------- Settings: connection details and disconnect.
  const settingsView = (
    <>
      <s-section heading="Connection">
        <s-stack direction="block" gap="base">
          <dl className="tg-facts">
            <div><dt>Store</dt><dd>{initial.shop}</dd></div>
            <div><dt>Tagioo workspace</dt><dd>{connection.tenantName || connection.tenantId}</dd></div>
            <div><dt>Tracking domain</dt><dd>{connection.trackingDomain}</dd></div>
            <div><dt>GA4 Measurement ID</dt><dd>{connection.measurementId}</dd></div>
            <div><dt>Web GTM container</dt><dd>{webGtmId || "Not used"}</dd></div>
            <div><dt>Last paid order received</dt><dd>{connection.lastOrderAt ? new Date(connection.lastOrderAt).toLocaleString() : "Waiting for the first paid order"}</dd></div>
          </dl>
          <s-paragraph>Meta, Google Ads and TikTok credentials, event logs and reports live in the Tagioo dashboard.</s-paragraph>
          <s-stack direction="inline" gap="base">{dashboardButton}</s-stack>
        </s-stack>
      </s-section>
      <s-section heading="Disconnect this store">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Removes the Tagioo app pixel and the web GTM app embed setting, and stops sending this store&apos;s events and paid orders to Tagioo. Your Tagioo workspace stays.
          </s-paragraph>
          <s-text color="subdued">To use a different Tagioo account, disconnect this store first, then choose Use a different Tagioo account on Home.</s-text>
          <fetcher.Form method="post">
            <input type="hidden" name="intent" value="disconnect" />
            <s-button type="submit" tone="critical" variant="secondary" {...(busyIntent === "disconnect" ? { loading: true } : {})}>Disconnect</s-button>
          </fetcher.Form>
        </s-stack>
      </s-section>
    </>
  );

  const views = { home: homeView, setup: setupView, tools: toolsView, plan: planView, settings: settingsView };
  return (
    <s-page heading={page.heading} inlineSize={view === "plan" ? "large" : "base"}>
      {view === "settings" ? <style>{HOME_CSS}</style> : null}
      {views[view] || homeView}
      {view === "plan" ? null : installsAside}
      {view === "plan" ? null : helpAside}
    </s-page>
  );
}

// What each plan includes, matching tagioo.com/pricing.
const PLAN_DETAILS = {
  Starter: {
    forWho: "For one store starting server-side tracking.",
    stats: ["500,000 events / month", "1 tracking container"],
    features: [
      "Meta Conversions API, deduplicated",
      "Google Ads & TikTok server conversions",
      "Server-side purchase recovery",
      "Cookie life extension",
      "Own tracking domain with SSL",
      "Live dashboard & event logs",
    ],
  },
  Pro: {
    forWho: "For stores running Meta, Google and TikTok ads together.",
    stats: ["2,000,000 events / month", "Up to 3 tracking containers"],
    features: [
      "Everything in Starter",
      "Offline conversions to Meta",
      "Bot filtering for cleaner ad data",
      "Advanced reports & diagnostics",
    ],
  },
  Enterprise: {
    forWho: "For agencies and high-volume, multi-brand stores.",
    stats: ["5,000,000 events / month", "Up to 5 tracking containers"],
    features: [
      "Everything in Pro",
      "Separate workspace per container",
      "Container status monitoring",
      "Guided GTM setup",
    ],
  },
};
const RECOMMENDED_PLAN = "Pro";

// Pricing cards in the style of Shopify admin (Polaris colours and radii).
// Plain CSS because Polaris web components have no large price type.
const PLAN_CSS = `
.tg-plans-head{text-align:center;margin:4px 0 20px}
.tg-plans-pill{display:inline-flex;align-items:center;gap:6px;background:#e3f1df;color:#0c5132;border-radius:999px;padding:4px 12px;font-size:12px;font-weight:600;margin-bottom:12px}
.tg-plans-pill--warn{background:#ffefd5;color:#5e4200}
.tg-plans-title{font-size:20px;line-height:1.3;font-weight:650;color:#303030;margin:0 0 6px}
.tg-plans-sub{font-size:13px;color:#616161;margin:0 auto;max-width:560px}
.tg-plans-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;align-items:stretch;padding-top:10px}
@media (max-width:760px){.tg-plans-grid{grid-template-columns:1fr}}
.tg-plan{position:relative;display:flex;flex-direction:column;gap:16px;background:#fff;border:1px solid #e3e3e3;border-radius:12px;padding:20px}
.tg-plan--rec{border:2px solid #303030;padding:19px;box-shadow:0 4px 16px rgba(0,0,0,.08)}
.tg-plan-tag{position:absolute;top:-11px;left:50%;transform:translateX(-50%);background:#303030;color:#fff;font-size:11px;font-weight:600;border-radius:999px;padding:3px 10px;white-space:nowrap}
.tg-plan-tag--current{background:#29845a}
.tg-plan-name{font-size:15px;font-weight:650;color:#303030;margin:0}
.tg-plan-desc{font-size:13px;color:#616161;margin:4px 0 0;min-height:36px}
.tg-plan-price{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap}
.tg-plan-amount{font-size:34px;font-weight:700;letter-spacing:-.5px;color:#303030;line-height:1}
.tg-plan-per{font-size:13px;color:#616161}
.tg-plan-then{font-size:13px;color:#616161;margin-top:6px;min-height:18px}
.tg-plan-hr{border:0;border-top:1px solid #ebebeb;margin:0}
.tg-plan-stats{display:flex;flex-direction:column;gap:4px;font-size:13px;font-weight:600;color:#303030}
.tg-plan-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.tg-plan-list li{display:flex;gap:8px;align-items:flex-start;font-size:13px;color:#303030;line-height:20px}
.tg-plan-list svg{flex:none}
.tg-plans-foot{text-align:center;font-size:12px;color:#616161;margin:18px 0 0}
`;

function CheckIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="#29845a" aria-hidden="true">
      <path d="M15.78 5.97a.75.75 0 0 1 0 1.06l-6.5 6.5a.75.75 0 0 1-1.06 0l-3.5-3.5a.75.75 0 1 1 1.06-1.06l2.97 2.97 5.97-5.97a.75.75 0 0 1 1.06 0Z" />
    </svg>
  );
}

// amount + per: the big price; then: the line under it.
function planPriceLines({ price, founding, handover }) {
  if (handover) return { amount: "$0", per: "for now", then: `No charge until ${new Date(handover.paidThrough).toLocaleDateString()}, then $${price}/month` };
  if (founding) return { amount: `$${founding.firstMonthUsd}`, per: "first month", then: `Then $${price}/month` };
  return { amount: `$${price}`, per: "/ month", then: "" };
}

// "cancelled" | "limit" | "" (older Tagioo servers sent true for a cancellation).
function pausedReason(offer) {
  const value = offer?.paused || (offer?.usage?.paused ? "limit" : "");
  if (value === "limit" || value === "cancelled") return value;
  return value ? "cancelled" : "";
}

function planHeader({ current, billing, founding, handover, paused, onboarding, setupCall }) {
  if (current !== "Free") {
    return {
      pill: "",
      title: `You're on ${current}`,
      sub: `Billed by Shopify${billing.cycleEnd ? `; next charge ${new Date(billing.cycleEnd).toLocaleDateString()}` : ""}. Switch plans or cancel anytime.`,
    };
  }
  if (paused) {
    return {
      pill: "Tracking paused",
      warn: true,
      title: "Choose a plan to resume tracking",
      sub: paused === "limit"
        ? `You've used the 15,000 free events in this 30-day cycle, so Tagioo is not sending events to your ad platforms. Pick a plan to turn tracking back on${founding ? `; your first month is $${founding.firstMonthUsd}` : ""}.`
        : "Your paid plan ended, so Tagioo is not sending events to your ad platforms. Pick a plan to turn tracking back on; Shopify bills the regular monthly price.",
    };
  }
  if (handover) {
    return {
      pill: "Plan carried over from tagioo.com",
      title: `Keep your ${handover.plan} plan`,
      sub: `Nothing is charged until ${new Date(handover.paidThrough).toLocaleDateString()}, the end of the time you already paid for. Then Shopify bills the regular monthly price and your tagioo.com card subscription stops renewing.`,
    };
  }
  if (onboarding && setupCall) {
    return {
      pill: founding ? "Founding offer" : "",
      title: `${founding ? `$${founding.firstMonthUsd} first month` : "Choose a plan"}, and Sif sets it up with you for free`,
      sub: `Sif is Tagioo's founder and does the setup with you on a call. ${founding ? "After the first month you pay the regular price" : "You pay"} on your Shopify bill. Cancel anytime.`,
    };
  }
  if (founding) {
    return {
      pill: `★ Founding offer · $${founding.firstMonthUsd} first month`,
      title: "Choose your plan",
      sub: `Your first month is $${founding.firstMonthUsd} on any plan. After that, the regular monthly price on your Shopify bill. Cancel anytime.`,
    };
  }
  return {
    pill: "",
    title: "Choose your plan",
    sub: "Your first 15,000 events in each 30-day cycle are included while you decide. Tracking pauses at that limit until you choose a plan.",
  };
}

function renderPlanSection({ billing, offer, prices, planFetcher, onboarding = false }) {
  const current = billing.plan || "Free";
  const busyPlan = planFetcher.state !== "idle" ? planFetcher.formData?.get("plan") : "";
  const handover = current === "Free" ? offer?.handover : null;
  const founding = current === "Free" && !handover ? offer?.founding : null;
  const paused = current === "Free" && !handover ? pausedReason(offer) : "";
  // A plan carried over from tagioo.com is the natural pick; otherwise Pro.
  const recommended = current !== "Free" ? "" : handover?.plan || RECOMMENDED_PLAN;
  const header = planHeader({ current, billing, founding, handover, paused, onboarding, setupCall: Boolean(offer?.help?.bookingUrl) });
  return (
    <s-stack direction="block" gap="base">
      <style>{PLAN_CSS}</style>
      {billing.lastError ? <s-banner tone="critical" heading="Billing status could not be refreshed">Try again shortly or contact Tagioo support before changing plans.</s-banner> : null}
      <div className="tg-plans-head">
        {header.pill ? <span className={`tg-plans-pill${header.warn ? " tg-plans-pill--warn" : ""}`}>{header.pill}</span> : null}
        <p className="tg-plans-title">{header.title}</p>
        <p className="tg-plans-sub">{header.sub}</p>
      </div>
      {billing.enabled ? (
        <>
          <div className="tg-plans-grid">
            {Object.entries(prices).map(([plan, price]) => {
              const details = PLAN_DETAILS[plan] || { forWho: "", stats: [], features: [] };
              const isCurrent = current === plan;
              const isRecommended = recommended === plan;
              const { amount, per, then } = planPriceLines({ price, founding, handover });
              const label = isCurrent ? "Current plan"
                : handover ? `Move ${plan} to Shopify`
                  : founding ? `${paused ? "Resume" : "Start"} ${plan} for $${founding.firstMonthUsd}`
                    : paused ? `Resume with ${plan}`
                      : current === "Free" ? `Choose ${plan}` : `Switch to ${plan}`;
              return (
                <div key={plan} className={`tg-plan${isRecommended || isCurrent ? " tg-plan--rec" : ""}`}>
                  {isCurrent ? <span className="tg-plan-tag tg-plan-tag--current">Current plan</span>
                    : isRecommended ? <span className="tg-plan-tag">{handover ? "Your tagioo.com plan" : "Recommended"}</span> : null}
                  <div>
                    <p className="tg-plan-name">{plan}</p>
                    <p className="tg-plan-desc">{details.forWho}</p>
                  </div>
                  <div>
                    <div className="tg-plan-price">
                      <span className="tg-plan-amount">{amount}</span>
                      <span className="tg-plan-per">{per}</span>
                    </div>
                    <div className="tg-plan-then">{then}</div>
                  </div>
                  <planFetcher.Form method="post">
                    <input type="hidden" name="intent" value="choose-plan" />
                    <input type="hidden" name="plan" value={plan} />
                    <s-button
                      type="submit"
                      inlineSize="fill"
                      variant={isRecommended ? "primary" : "secondary"}
                      {...(isCurrent || (busyPlan && busyPlan !== plan) ? { disabled: true } : {})}
                      {...(busyPlan === plan ? { loading: true } : {})}
                    >
                      {label}
                    </s-button>
                  </planFetcher.Form>
                  <hr className="tg-plan-hr" />
                  <div className="tg-plan-stats">
                    {details.stats.map((stat) => <span key={stat}>{stat}</span>)}
                  </div>
                  <ul className="tg-plan-list">
                    {details.features.map((feature) => (
                      <li key={feature}><CheckIcon /><span>{feature}</span></li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
          <p className="tg-plans-foot">
            Billed by Shopify · Change plan or cancel anytime · Events are the page views, product views, add-to-carts, checkouts and purchases sent to your ad platforms
          </p>
          {current !== "Free" ? (
            <>
              <s-button variant="tertiary" tone="critical" commandFor="tg-cancel-plan" command="--show" {...(busyPlan === "Free" ? { loading: true } : {})}>
                Cancel paid plan
              </s-button>
              <s-modal id="tg-cancel-plan" heading={`Cancel your ${current} plan?`}>
                <s-stack direction="block" gap="base">
                  <s-paragraph>
                    Tagioo stops tracking for this store right away. No more server-side events go to Meta, Google Ads or TikTok, so your ad platforms will see fewer conversions.
                  </s-paragraph>
                  <s-paragraph>
                    Shopify won&apos;t charge you again. You can choose a plan here at any time to resume tracking; the regular monthly price applies.
                  </s-paragraph>
                </s-stack>
                <s-button
                  slot="primary-action"
                  variant="primary"
                  tone="critical"
                  commandFor="tg-cancel-plan"
                  command="--hide"
                  onClick={() => planFetcher.submit({ intent: "choose-plan", plan: "Free" }, { method: "post" })}
                >
                  Cancel plan and pause tracking
                </s-button>
                <s-button slot="secondary-actions" commandFor="tg-cancel-plan" command="--hide">Keep my plan</s-button>
              </s-modal>
            </>
          ) : null}
        </>
      ) : null}
    </s-stack>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
