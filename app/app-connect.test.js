import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { REVIEW_SNOOZE_MS, REVIEW_URL, reviewPromptAllowed } from "./review-prompt.js";

const source = readFileSync(new URL("./routes/app._index.jsx", import.meta.url), "utf8");
const actionSource = source.slice(source.indexOf("export const action"), source.indexOf("// Installs or updates the app pixel")).replace("export ", "");
const saveSource = source.slice(source.indexOf("async function saveConnection"), source.indexOf("const containerStatusText"));

function harness({ activated = false, connect, create, published = "published", embed = "on", ga4History = "off" } = {}) {
  const calls = { connect: [], create: [], pixel: [], upsert: [], unlink: [], release: [], webGtm: [], failDisconnect: false };
  const rows = new Map();
  const reviews = new Map();
  const linked = { tenantId: "review", tenantName: "Review", trackingDomain: "https://review-track.tagioo.example", measurementId: "G-REVIEW", integrationToken: "t".repeat(64) };
  const ctx = vm.createContext({
    console: { error: () => {} },
    authenticate: { admin: async () => ({
      admin: { graphql: async () => ({ json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" } } }) }) },
      session: { shop: "reviewer.myshopify.com" },
    }) },
    db: { storeConnection: {
      findUnique: async ({ where }) => rows.get(where.shop) || null,
      deleteMany: async ({ where }) => { rows.delete(where.shop); },
      update: async ({ where, data }) => {
        const row = { ...rows.get(where.shop), ...data };
        rows.set(where.shop, row);
        return row;
      },
      upsert: async ({ where, create: created, update }) => {
        calls.upsert.push({ created, update });
        const row = { ...(rows.get(where.shop) || created), ...update };
        rows.set(where.shop, row);
        return row;
      },
    }, reviewPrompt: {
      findUnique: async ({ where }) => reviews.get(where.shop) || null,
      upsert: async ({ where, create: created, update }) => { reviews.set(where.shop, reviews.has(where.shop) ? { ...reviews.get(where.shop), ...update } : created); },
    } },
    reviewPromptAllowed,
    fetchReviewActivation: async (shop, tenantId) => { calls.activation = { shop, tenantId }; return typeof activated === "function" ? activated() : activated; },
    retainPrivacyRoute: async () => {},
    syncShopifyBilling: async () => {},
    billingView: () => ({ plan: "Free" }),
    ensureWebPixel: async (_admin, settings) => { calls.pixel.push(settings); return { id: "gid://shopify/WebPixel/1" }; },
    connectTagiooContainer: connect || (async (input) => { calls.connect.push(input); return linked; }),
    createTagiooContainer: create || (async (_admin, input) => { calls.create.push(input); return linked; }),
    isNetworkError: (error) => /fetch failed/.test(error.message),
    endStoreBilling: async () => ({}),
    unlinkTagiooWorkspace: async (input) => { calls.unlink.push(input); if (input.tenantId === "connected") throw new Error("Disconnect this store from its Tagioo container first, then choose a different account."); return { unlinked: true }; },
    disconnectShopifyBilling: async () => { if (calls.failDisconnect) throw new Error("The operation was aborted due to timeout"); },
    releaseStoreInTagioo: async (input) => { calls.release.push(input); return { released: 1 }; },
    deleteWebPixel: async () => {},
    deleteQueuedOrdersForShop: async () => {},
    setWebGtmMetafield: async (_admin, gtmId, trackingDomain) => { calls.webGtm.push(gtmId); calls.webGtmHost = trackingDomain; },
    WEB_GTM_ID_PATTERN: /^GTM-[A-Z0-9]{4,12}$/,
    checkWebGtmPublished: async () => published,
    checkWebGtmEmbed: async () => embed,
    checkGa4HistoryPageViews: async () => ga4History,
    fetchWebTemplate: async (input) => { calls.webTemplate = input; return { fileName: "tagioo-shopify-web-template.json", template: { exportFormatVersion: 2 } }; },
    runTrackingTest: async () => { throw new Error("fetch failed"); },
    fetchMetaPixelId: async () => ({ metaPixelId: "850687304175773" }),
    startGtmPreview: async (input) => (input.tenantId === "review" ? { ok: true, enabled: true, running: true, expiresAt: "2026-12-10T20:01:34.265Z" } : { ok: true, enabled: false }),
    buildCheckoutPixel: (id) => `const TAGIOO_META_PIXEL_ID = "${id}";`,
  });
  const action = vm.runInContext(`${actionSource}\n${saveSource}\n;action`, ctx);
  const run = (fields) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return action({ request: { formData: async () => form } });
  };
  return { run, calls, rows, reviews };
}

test("Connect links the chosen container and installs the pixel without any code", async () => {
  const { run, calls, rows } = harness();
  const result = await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  assert.equal(result.ok, true);
  assert.deepEqual({ ...calls.connect[0] }, { shop: "reviewer.myshopify.com", tenantId: "review", containerId: "setup_a" });
  assert.equal(calls.pixel[0].trackingDomain, "https://review-track.tagioo.example");
  assert.equal(rows.get("reviewer.myshopify.com").pixelId, "gid://shopify/WebPixel/1");
  assert.equal(rows.get("reviewer.myshopify.com").shopId, "gid://shopify/Shop/1");
  assert.equal(result.connection.tenantId, "review");
});

test("a container added in the app is created and connected in one step", async () => {
  const { run, calls } = harness();
  const result = await run({ intent: "create-container", tenantId: "review", trackingDomain: "track.review.example", containerConfig: "cfg", ga4MeasurementId: "G-1", metaPixelId: "", metaAccessToken: "" });
  assert.equal(result.ok, true);
  assert.equal(calls.create[0].fields.trackingDomain, "track.review.example");
  assert.equal(calls.create[0].tenantId, "review");
  assert.equal(calls.pixel.length, 1);
});

test("failures say which step failed and never mention a connection code", async () => {
  const refused = harness({ connect: async () => { throw new Error("This Tagioo container is already connected to other.myshopify.com."); } });
  const result = await refused.run({ intent: "connect", tenantId: "review", containerId: "setup_b" });
  assert.equal(result.ok, false);
  assert.equal(result.failedIntent, "connect");
  assert.match(result.error, /already connected/);
  assert.equal(refused.calls.pixel.length, 0);
  const offline = harness({ create: async () => { throw new Error("fetch failed"); } });
  assert.match((await offline.run({ intent: "create-container" })).error, /could not be reached/);
  assert.doesNotMatch(source, /connectionCode|connection code/i);
});

test("Use a different Tagioo account unlinks the workspace and reports a refusal", async () => {
  const { run, calls } = harness();
  const done = await run({ intent: "unlink", tenantId: "review" });
  assert.equal(done.unlinked, true);
  assert.deepEqual({ ...calls.unlink[0] }, { shop: "reviewer.myshopify.com", tenantId: "review" });
  const refused = await run({ intent: "unlink", tenantId: "connected" });
  assert.equal(refused.unlinked, false);
  assert.match(refused.error, /Disconnect this store/);
});

test("a timed-out disconnect names Tagioo, not Shopify, and keeps the store connected", async () => {
  const { run, calls } = harness();
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  calls.failDisconnect = true;
  const failed = await run({ intent: "disconnect" });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /^Tagioo did not answer in time, so the store is still connected\. Click Disconnect again\.$/);
  assert.equal(failed.connection.tenantId, "review");
  calls.failDisconnect = false;
  const ok = await run({ intent: "disconnect" });
  assert.equal(ok.ok, true);
  assert.equal(ok.connection, null);
  // The container is freed in Tagioo even if the billing call met a stale token.
  assert.equal(calls.release.length, 1);
  assert.equal(calls.release[0].shop, "reviewer.myshopify.com");
});

test("the container form is hidden at the plan's container limit, with an upgrade note", () => {
  assert.match(source, /const showContainerForm = canAddContainer && \(addingContainer \|\| connectable\.length === 0\);/);
  assert.match(source, /heading="Container limit reached"/);
  assert.match(source, /move this workspace to a larger plan/);
  assert.match(source, /Use a different Tagioo account/);
  // A container serving another website gets no Connect button, only a note.
  assert.match(source, /`Set up for your \$\{container\.otherSiteLabel\} site`/);
  assert.match(source, /\{container\.connectable \? \(/);
});

test("pages are sent complete, so React's stream helper never writes a stray $ into the page", () => {
  const entry = readFileSync(new URL("./entry.server.jsx", import.meta.url), "utf8");
  assert.match(entry, /const callbackName = "onAllReady";/);
  assert.doesNotMatch(entry, /onShellReady/);
});

test("Setup shows each server container step with its state; Home says tracking is on once both are done", () => {
  assert.match(source, /const setupComplete = containerLive && Boolean\(connectedContainer\?\.setupDone\);/);
  // Setup keeps both steps visible with their state; Home says "Tracking is on" only once both are done.
  assert.match(source, /\{setupComplete \? <s-banner tone="success">Your server container is live and set up/);
  assert.match(source, /stepBadge\(connectedContainer\.setupDone \? "done" : "todo"\)/);
  assert.match(source, /heading=\{setupComplete \? "Tracking is on"/);
});

test("a plan change gets 30 s to reach Tagioo, which may resize the container first", () => {
  const billing = readFileSync(new URL("./billing.server.js", import.meta.url), "utf8");
  assert.match(billing, /await sendBillingStateToTagioo\(connection, state, 30_000\);/);
});

test("a store connected without a real Tagioo container is told so instead of 'tracking is active'", () => {
  assert.match(source, /const containerMissing = Boolean\(containerStatus\?\.available\) && !connectedContainer;/);
  assert.match(source, /heading="This store has no Tagioo container"/);
});

test("web GTM container ID is validated, stored on the app installation and removable", async () => {
  const { run, calls, rows } = harness();
  assert.match((await run({ intent: "web-gtm", gtmId: "GTM-ABC1234" })).webGtm.error, /Connect a Tagioo container first/);
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });

  const bad = await run({ intent: "web-gtm", gtmId: "G-ABC1234" });
  assert.match(bad.webGtm.error, /GTM-ABC1234/);
  assert.equal(calls.webGtm.length, 0);

  const saved = await run({ intent: "web-gtm", gtmId: " gtm-abc1234 " });
  assert.equal(saved.webGtm.gtmId, "GTM-ABC1234");
  assert.deepEqual(calls.webGtm, ["GTM-ABC1234"]);
  assert.equal(rows.get("reviewer.myshopify.com").webGtmId, "GTM-ABC1234");

  const removed = await run({ intent: "web-gtm", gtmId: "" });
  assert.equal(removed.webGtm.gtmId, "");
  assert.deepEqual(calls.webGtm, ["GTM-ABC1234", ""]);
  assert.equal(rows.get("reviewer.myshopify.com").webGtmId, null);
});

test("disconnect clears the web GTM container so it stops loading", async () => {
  const { run, calls } = harness();
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  await run({ intent: "web-gtm", gtmId: "GTM-ABC1234" });
  await run({ intent: "disconnect" });
  assert.deepEqual(calls.webGtm, ["GTM-ABC1234", ""]);
});

test("saving a web container ID checks it is published and the app embed is on", async () => {
  const { run } = harness({ published: "not_published", embed: "off", ga4History: "on" });
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  const saved = await run({ intent: "web-gtm", gtmId: "GTM-ABC1234" });
  assert.deepEqual({ ...saved.webGtm.check }, { published: "not_published", embed: "off", ga4History: "on" });
  const checked = await run({ intent: "web-gtm-check" });
  assert.deepEqual({ ...checked.webGtmCheck }, { published: "not_published", embed: "off", ga4History: "on" });
});

test("check setup and template download need a connected store; tracking test errors read plainly", async () => {
  const { run, calls } = harness();
  assert.match((await run({ intent: "web-gtm-check" })).webGtmCheck.error, /Save your web container ID first/);
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  const template = await run({ intent: "web-template" });
  assert.equal(template.webTemplate.fileName, "tagioo-shopify-web-template.json");
  assert.equal(calls.webTemplate.tenantId, "review");
  assert.match((await run({ intent: "tracking-test" })).trackingTest.error, /could not be reached/);
});

test("web GTM metafields carry the store's tracking domain so the embed loads gtm.js first-party", async () => {
  const { run, calls } = harness();
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  await run({ intent: "web-gtm", gtmId: "GTM-ABC1234" });
  assert.match(String(calls.webGtmHost), /^https:\/\//);
  calls.webGtmHost = "";
  await run({ intent: "web-gtm-check" });
  assert.match(String(calls.webGtmHost), /^https:\/\//);
});

test("checkout pixel code is built from the store's Meta Pixel ID", async () => {
  const { run } = harness();
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  const result = await run({ intent: "checkout-pixel" });
  assert.match(result.checkoutPixel.code, /TAGIOO_META_PIXEL_ID = "850687304175773"/);
});

test("GTM Preview starts the store's preview server or explains it is not set up", async () => {
  const { run } = harness();
  const before = await run({ intent: "gtm-preview" });
  assert.match(before.gtmPreview.error, /isn't set up/);
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  const result = await run({ intent: "gtm-preview" });
  assert.equal(JSON.stringify(result.gtmPreview), JSON.stringify({ running: true, expiresAt: "2026-12-10T20:01:34.265Z" }));
});

test("each sidebar page picks its view from the URL, since React Router passes route components no custom props", () => {
  const ctx = vm.createContext({});
  vm.runInContext(
    source.slice(source.indexOf("export const APP_PAGES"), source.indexOf("// Small layout pieces")).replace("export ", "")
      + source.slice(source.indexOf("export function pageForPath"), source.indexOf("export default function Index")).replace("export ", "")
      + ";globalThis.pageForPath = pageForPath;",
    ctx,
  );
  assert.equal(ctx.pageForPath("/app"), "home");
  assert.equal(ctx.pageForPath("/app/"), "home");
  assert.equal(ctx.pageForPath("/app/setup"), "setup");
  assert.equal(ctx.pageForPath("/app/tools"), "tools");
  assert.equal(ctx.pageForPath("/app/plan/"), "plan");
  assert.equal(ctx.pageForPath("/app/settings"), "settings");
  assert.equal(ctx.pageForPath("/app/unknown"), "home");
  for (const page of ["setup", "tools", "plan", "settings"]) {
    const route = readFileSync(new URL(`./routes/app.${page}.jsx`, import.meta.url), "utf8");
    assert.match(route, /export \{ default, loader, action, headers \} from "\.\/app\._index";/);
  }
});

const reviewer = "reviewer.myshopify.com";
const shown = async (run) => (await run({ intent: "review-status" })).reviewPrompt.show;

test("the review request waits for an activation point, then records when it was shown", async () => {
  let activated = false;
  const { run, calls, reviews } = harness({ activated: () => activated });
  activated = true;
  assert.equal(await shown(run), false, "not connected yet");
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  activated = false;
  assert.equal(await shown(run), false);
  assert.equal(reviews.size, 0);
  activated = true;
  assert.equal(await shown(run), true);
  assert.deepEqual({ ...calls.activation }, { shop: reviewer, tenantId: "review" });
  assert.ok(Number(reviews.get(reviewer).reviewPromptShownAt) > 0);
  activated = false;
  assert.equal(await shown(run), true, "an activation point stays reached");
});

test("Not now hides the review request for 90 days; Write a review ends it for good", async () => {
  const { run, reviews } = harness({ activated: true });
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  await shown(run);
  await run({ intent: "review-dismiss" });
  assert.equal(await shown(run), false);
  reviews.get(reviewer).reviewPromptDismissedAt = new Date(Date.now() - REVIEW_SNOOZE_MS + 60_000);
  assert.equal(await shown(run), false);
  reviews.get(reviewer).reviewPromptDismissedAt = new Date(Date.now() - REVIEW_SNOOZE_MS);
  assert.equal(await shown(run), true);
  await run({ intent: "review-click" });
  assert.ok(Number(reviews.get(reviewer).reviewPromptClickedAt) > 0);
  assert.equal(await shown(run), false);
  // Disconnecting deletes the connection, not the answer.
  await run({ intent: "disconnect" });
  await run({ intent: "connect", tenantId: "review", containerId: "setup_a" });
  assert.equal(await shown(run), false);
});

test("the review request keeps Shopify's review rules: exact neutral copy, one link, no rating filter", () => {
  const banner = source.slice(source.indexOf("function reviewBanner("), source.indexOf("// Which page this is"));
  for (const copy of [
    "How is Tagioo working for your store?",
    "Your feedback helps other merchants decide. Would you leave an honest review on the Shopify App Store?",
    ">Write a review<", ">Not now<", "Something not working? <s-link href={SUPPORT_URL}", ">Contact support<",
  ]) assert.ok(banner.includes(copy), copy);
  assert.equal(REVIEW_URL, "https://apps.shopify.com/tagioo-tracking#modal-show=WriteReviewModal");
  assert.doesNotMatch(banner, /star|rating|discount|credit|happy/i);
  assert.match(readFileSync(new URL("./routes/webhooks.shop.redact.jsx", import.meta.url), "utf8"), /db\.reviewPrompt\.deleteMany\(\{ where: \{ shop \} \}\)/);
});
