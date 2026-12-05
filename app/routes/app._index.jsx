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
  checkTagiooDns,
  connectTagiooContainer,
  createTagiooContainer,
  createTagiooWorkspace,
  deleteWebPixel,
  ensureWebPixel,
  fetchBillingOffer,
  fetchServerTemplate,
  fetchTagiooWorkspace,
  isNetworkError,
  releaseStoreInTagioo,
  tagiooAccountLinks,
  tagiooDashboardUrl,
  unlinkTagiooWorkspace,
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
    let service = "Tagioo";
    try {
      await retainPrivacyRoute(existing);
      await disconnectShopifyBilling(existing);
      await releaseStoreInTagioo({ shop: session.shop, before: new Date().toISOString() });
      service = "Shopify";
      await deleteWebPixel(admin, existing?.pixelId || null);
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
      await unlinkTagiooWorkspace({ shop: session.shop, tenantId: String(form.get("tenantId") || "") });
      return { unlinked: true, message: "This store no longer uses that Tagioo workspace." };
    } catch (error) {
      return { unlinked: false, error: isNetworkError(error) ? "Tagioo could not be reached just now. Please try again in a moment." : error.message };
    }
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

export default function Index() {
  const initial = useLoaderData();
  const fetcher = useFetcher();
  const workspaceFetcher = useFetcher();
  const statusFetcher = useFetcher();
  const dnsFetcher = useFetcher();
  const templateFetcher = useFetcher();
  const unlinkFetcher = useFetcher();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();
  const { workspace, dashboardUrl, signupUrl, loginUrl } = initial.tagioo;
  const connection = fetcher.data && Object.prototype.hasOwnProperty.call(fetcher.data, "connection")
    ? fetcher.data.connection
    : initial.connection;
  const billing = fetcher.data?.billing || initial.billing;
  const busyIntent = fetcher.state !== "idle" ? String(fetcher.formData?.get("intent") || "") : "";
  const containers = workspace.containers || [];
  const connectable = containers.filter((container) => container.connectable);
  const [addingContainer, setAddingContainer] = useState(false);
  // The plan decides how many containers a workspace may have (Free and
  // Starter: one). At the limit the form is replaced by an upgrade note.
  const canAddContainer = workspace.canAddContainer !== false;
  const showContainerForm = canAddContainer && (addingContainer || connectable.length === 0);
  const { offer, prices } = initial;

  const planFetcher = useFetcher();
  useEffect(() => {
    // Shopify's approval page must open at the top level, outside the app iframe.
    if (planFetcher.data?.confirmationUrl) window.open(planFetcher.data.confirmationUrl, "_top");
    else if (planFetcher.data?.message) shopify.toast.show(planFetcher.data.message);
    else if (planFetcher.data?.error) shopify.toast.show(planFetcher.data.error, { isError: true });
  }, [planFetcher.data, shopify]);
  const planBilling = planFetcher.data?.billing;
  const currentPlan = (planBilling || billing).plan || "Free";
  const planSection = (
    <s-section heading={currentPlan === "Free" ? "Choose your plan" : "Your plan"}>
      {renderPlanSection({ billing: planBilling || billing, offer, prices, planFetcher })}
    </s-section>
  );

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
  useEffect(() => {
    if (connectedShop) statusSubmit({ intent: "container-status" }, { method: "post" });
  }, [connectedShop, statusSubmit]);
  useEffect(() => {
    if (dnsFetcher.data?.dnsCheck) statusSubmit({ intent: "container-status" }, { method: "post" });
  }, [dnsFetcher.data, statusSubmit]);
  const containerStatus = statusFetcher.data?.containerStatus || null;
  const connectedContainer = containerStatus?.container || null;
  const dnsTarget = containerStatus?.dnsTarget || "";
  // Only list setup steps that are still open: the domain is not live yet,
  // or the server template was never generated (Setup Assistant) or downloaded.
  const containerLive = ["live", "http_live"].includes(connectedContainer?.status);
  // Tagioo answered but lists no container for this store: it is connected to
  // tracking settings without a real container (or one that is gone), so its
  // events and purchases never reach the workspace's Event Logs.
  const containerMissing = Boolean(containerStatus?.available) && !connectedContainer;
  const setupComplete = containerLive && Boolean(connectedContainer?.setupDone);

  // Hand the template to the browser as a file the merchant imports into GTM.
  useEffect(() => {
    const result = templateFetcher.data?.serverTemplate;
    if (!result) return;
    if (result.error) {
      shopify.toast.show(result.error, { isError: true });
      return;
    }
    const blob = new Blob([JSON.stringify(result.template, null, 2)], { type: "application/json" });
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = result.fileName || "tagioo-server-template.json";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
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

  return (
    <s-page heading="Tagioo Server-Side Tracking" inlineSize={connection ? "large" : "base"}>
      {connection && currentPlan === "Free" ? planSection : null}
      <s-section heading={connection ? "Tracking is connected" : workspace.linked ? "Connect this Shopify store" : "Set up Tagioo for this store"}>
        {connection ? (
          <s-stack direction="block" gap="base">
            {containerMissing ? (
              <s-banner tone="critical" heading="This store has no Tagioo container">
                Its tracking settings do not belong to a container in your Tagioo workspace, so its events and purchases cannot appear in your Event Logs. Disconnect, then add a tracking container for this store.
              </s-banner>
            ) : (
              <s-banner tone="info" heading="Store connection saved — verify incoming events">
                The app is configured to send storefront events and paid orders to the tracking domain below. Complete the setup steps, then place a test order and confirm it appears in Tagioo Event Logs.
              </s-banner>
            )}
            {dashboardButton}
            <s-paragraph><s-text>Store: </s-text>{initial.shop}</s-paragraph>
            <s-paragraph><s-text>Tagioo workspace: </s-text>{connection.tenantName || connection.tenantId}</s-paragraph>
            <s-paragraph><s-text>Tracking domain: </s-text>{connection.trackingDomain}</s-paragraph>
            <s-paragraph><s-text>Measurement ID: </s-text>{connection.measurementId}</s-paragraph>
            {setupComplete ? <s-paragraph><s-text color="subdued">{hostOf(connection.trackingDomain)} is live and its server container template has been downloaded. Verify incoming events after importing and publishing the template in GTM.</s-text></s-paragraph> : null}
            <s-paragraph><s-text>Last backend order: </s-text>{connection.lastOrderAt ? new Date(connection.lastOrderAt).toLocaleString() : "Waiting for the first paid order"}</s-paragraph>
            <fetcher.Form method="post">
              <input type="hidden" name="intent" value="disconnect" />
              <s-button type="submit" tone="critical" variant="secondary" {...(busyIntent === "disconnect" ? { loading: true } : {})}>Disconnect</s-button>
            </fetcher.Form>
            <s-text color="subdued">To use a different Tagioo account, disconnect this store first, then choose Use a different Tagioo account.</s-text>
          </s-stack>
        ) : (
          <s-stack direction="block" gap="base">
            {workspace.linked ? (
              <>
                <s-banner tone="success" heading={`Tagioo workspace: ${workspace.tenantName}`}>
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
                      <s-paragraph>Tagioo hosts a Google Tag Manager server container for your store on your own subdomain, so tracking stays first-party.</s-paragraph>
                      <s-text-field
                        label="Tracking subdomain"
                        name="trackingDomain"
                        placeholder="track.yourstore.com"
                        details="A subdomain of your store's domain. After this step you add one DNS record that points it to Tagioo."
                        autocomplete="off"
                        required
                      />
                      <s-text-area
                        label="Server container config"
                        name="containerConfig"
                        rows={3}
                        details="In Google Tag Manager, open your server container, then Admin → Container settings → Manually provision tagging server, and copy the Container Config."
                        required
                      />
                      <s-text-field label="GA4 Measurement ID" name="ga4MeasurementId" placeholder="G-XXXXXXXXXX" autocomplete="off" required />
                      <s-text-field label="Meta Pixel ID (optional)" name="metaPixelId" autocomplete="off" />
                      <s-password-field label="Meta Conversions API access token (optional)" name="metaAccessToken" autocomplete="off" details="Needed with the Pixel ID to send events to Meta from the server." />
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
            <s-banner tone="info" heading="Billed through Shopify">
              Paid plans are chosen here after you connect this store and are billed on your Shopify invoice; Tagioo never asks for a card. A plan you already paid for on tagioo.com carries over with no second payment.
            </s-banner>
          </s-stack>
        )}
      </s-section>

      {connection && currentPlan !== "Free" ? planSection : null}

      {connection && connectedContainer && !setupComplete ? (
        <s-section heading="Finish setup">
          <s-stack direction="block" gap="base">
            <s-stack direction="block" gap="small-200">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-text type="strong">1. Tracking domain</s-text>
                {containerBadge(connectedContainer.status)}
              </s-stack>
              {connectedContainer.status === "dns_pending" ? (
                <>
                  <s-paragraph>
                    At your domain provider, add a CNAME record for <s-text type="strong">{hostOf(connection.trackingDomain)}</s-text> that points to <s-text type="strong">{dnsTarget || "the target shown in your Tagioo dashboard"}</s-text>. Then check it here.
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
            {connectedContainer.setupDone ? null : (
              <>
                <s-divider />
                <s-stack direction="block" gap="small-200">
                  <s-text type="strong">2. Server container template</s-text>
                  <s-paragraph>
                    In Google Tag Manager, open your server container, choose Admin → Import container, select this file and choose Merge. Then publish the container.
                  </s-paragraph>
                  <templateFetcher.Form method="post">
                    <input type="hidden" name="intent" value="server-template" />
                    <s-button type="submit" {...(templateFetcher.state !== "idle" ? { loading: true } : {})}>Download server container template</s-button>
                  </templateFetcher.Form>
                </s-stack>
              </>
            )}
          </s-stack>
        </s-section>
      ) : null}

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

// What each plan includes, matching tagioo.com/pricing.
const PLAN_DETAILS = {
  Starter: {
    limits: "500,000 events a month · 1 tracking container",
    forWho: "For a store starting server-side tracking on one site.",
    features: [
      "Meta Conversions API, full funnel, deduplicated",
      "Google Ads and TikTok conversions from your server",
      "Server-side purchase recovery",
      "Cookie life extension",
      "Your own tracking domain with SSL",
      "Live dashboard and event logs",
    ],
  },
  Pro: {
    limits: "2,000,000 events a month · up to 3 tracking containers",
    forWho: "Best for stores running Meta, Google and TikTok ads together.",
    features: [
      "Everything in Starter",
      "Up to 3 tracking containers",
      "Offline conversions to Meta",
      "Bot filtering for cleaner ad data",
      "Advanced reports and tracking diagnostics",
    ],
  },
  Enterprise: {
    limits: "5,000,000 events a month · up to 5 tracking containers",
    forWho: "For agencies and high-volume stores with several brands.",
    features: [
      "Everything in Pro",
      "Up to 5 tracking containers",
      "Separate workspace per container",
      "Container status monitoring",
      "Guided GTM setup",
    ],
  },
};
const RECOMMENDED_PLAN = "Pro";
// Three equal columns when there is room, otherwise one plan per row (never 2 + 1).
const THREE_COLUMNS = "@container (inline-size > 720px) 1fr 1fr 1fr, 1fr";

// struck: regular price shown crossed out next to the offer price.
function planPriceLines({ price, founding, handover }) {
  if (handover) return { struck: "", big: "$0 for now", small: `No charge until ${new Date(handover.paidThrough).toLocaleDateString()}, then $${price}/month` };
  if (founding) return { struck: `$${price}`, big: `$${founding.firstMonthUsd} for your first month`, small: `then $${price}/month from month 2` };
  return { struck: "", big: `$${price}/month`, small: "Billed by Shopify" };
}

function renderPlanSection({ billing, offer, prices, planFetcher }) {
  const current = billing.plan || "Free";
  const busyPlan = planFetcher.state !== "idle" ? planFetcher.formData?.get("plan") : "";
  const handover = current === "Free" ? offer?.handover : null;
  const founding = current === "Free" && !handover ? offer?.founding : null;
  // A plan carried over from tagioo.com is the natural pick; otherwise Pro.
  const recommended = current !== "Free" ? "" : handover?.plan || RECOMMENDED_PLAN;
  return (
    <s-stack direction="block" gap="base">
      {current !== "Free" ? (
        <s-banner tone="success" heading={`Tagioo ${current} plan is active`}>
          {`Billed by Shopify${billing.cycleEnd ? `; next charge ${new Date(billing.cycleEnd).toLocaleDateString()}` : ""}. You can switch plans below at any time.`}
        </s-banner>
      ) : handover ? (
        <s-banner tone="success" heading={`Your ${handover.plan} plan from tagioo.com carries over`}>
          {`Nothing is charged until ${new Date(handover.paidThrough).toLocaleDateString()}, the end of the time you already paid for. After that Shopify bills the regular monthly price, and your tagioo.com card subscription stops renewing. Approve it once below.`}
        </s-banner>
      ) : founding ? (
        <s-banner tone="success" heading={`Founding offer: $${founding.firstMonthUsd} for your first month on any plan`}>
          {`Pay $${founding.firstMonthUsd} today for your first 30 days. From month two, Shopify bills the plan's regular monthly price. Change plans or cancel anytime.`}
        </s-banner>
      ) : (
        <s-banner tone="info" heading="Choose a plan for this store">
          Your first 15,000 events in each 30-day cycle are included while you decide. Tracking pauses at that limit until you choose a plan.
        </s-banner>
      )}
      {billing.lastError ? <s-banner tone="critical" heading="Billing status could not be refreshed">Try again shortly or contact Tagioo support before changing plans.</s-banner> : null}
      {billing.enabled ? (
        <>
          {founding ? (
            <s-query-container>
              <s-grid gridTemplateColumns={THREE_COLUMNS} gap="base">
                {[
                  ["Step 1", "Pick a plan below", "Approve it once on Shopify's page. No card for Tagioo."],
                  ["Month 1", `$${founding.firstMonthUsd}`, "Charged today on your Shopify bill."],
                  ["Month 2 onward", `${Object.values(prices).map((price) => `$${price}`).join(", ").replace(/, ([^,]*)$/, " or $1")} a month`, "The regular price of the plan you pick."],
                ].map(([label, value, note]) => (
                  <s-box key={label} padding="base" borderRadius="base" border="base" background="subdued">
                    <s-stack direction="block" gap="small-200">
                      <s-text color="subdued">{label}</s-text>
                      <s-text type="strong">{value}</s-text>
                      <s-text color="subdued">{note}</s-text>
                    </s-stack>
                  </s-box>
                ))}
              </s-grid>
            </s-query-container>
          ) : null}
          <s-query-container>
          <s-grid gridTemplateColumns={THREE_COLUMNS} gap="base">
            {Object.entries(prices).map(([plan, price]) => {
              const details = PLAN_DETAILS[plan] || { limits: "", forWho: "", features: [] };
              const isCurrent = current === plan;
              const isRecommended = recommended === plan;
              const { struck, big, small } = planPriceLines({ price, founding, handover });
              return (
                <s-box key={plan} padding="base" borderRadius="base" border={isRecommended ? "large strong" : "base"} background="base">
                  <planFetcher.Form method="post">
                    <input type="hidden" name="intent" value="choose-plan" />
                    <input type="hidden" name="plan" value={plan} />
                    <s-stack direction="block" gap="base">
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-heading>{plan}</s-heading>
                        {isCurrent ? <s-badge tone="success">Current plan</s-badge> : null}
                        {!isCurrent && isRecommended ? <s-badge tone="info">{handover ? "Your tagioo.com plan" : "Recommended"}</s-badge> : null}
                      </s-stack>
                      <s-stack direction="block" gap="none">
                        <s-paragraph>
                          {struck ? <><s-text type="redundant" color="subdued">{struck}</s-text>{" "}</> : null}
                          <s-text type="strong">{big}</s-text>
                        </s-paragraph>
                        <s-text color="subdued">{small}</s-text>
                      </s-stack>
                      <s-button
                        type="submit"
                        variant={isRecommended ? "primary" : "secondary"}
                        {...(isCurrent || (busyPlan && busyPlan !== plan) ? { disabled: true } : {})}
                        {...(busyPlan === plan ? { loading: true } : {})}
                      >
                        {isCurrent ? "Current plan" : handover ? `Move ${plan} to Shopify` : founding ? `Start ${plan} for $${founding.firstMonthUsd}` : current === "Free" ? `Choose ${plan}` : `Switch to ${plan}`}
                      </s-button>
                      <s-divider />
                      <s-text type="strong">{details.limits}</s-text>
                      <s-text color="subdued">{details.forWho}</s-text>
                      <s-unordered-list>
                        {details.features.map((feature) => <s-list-item key={feature}>{feature}</s-list-item>)}
                      </s-unordered-list>
                    </s-stack>
                  </planFetcher.Form>
                </s-box>
              );
            })}
          </s-grid>
          </s-query-container>
          <s-text color="subdued">
            Not sure which plan? Pro fits most stores advertising on more than one platform; you can switch plans here at any time. Events are the page views, product views, add-to-carts, checkouts and purchases Tagioo sends to your ad platforms. Billed on your Shopify invoice; Tagioo never asks for a card.
          </s-text>
          {current !== "Free" ? (
            <planFetcher.Form method="post">
              <input type="hidden" name="intent" value="choose-plan" />
              <input type="hidden" name="plan" value="Free" />
              <s-button type="submit" variant="tertiary" {...(busyPlan === "Free" ? { loading: true } : {})}>Cancel paid plan</s-button>
            </planFetcher.Form>
          ) : null}
        </>
      ) : null}
    </s-stack>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
