import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./routes/app._index.jsx", import.meta.url), "utf8");
const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const ctx = vm.createContext({});
vm.runInContext(
  slice("const CHECK_TEXT = {", "function stepBadge(")
    + slice("function webGtmStates(", "function checkoutPixelStep(")
    + slice("function trackingTestRows(", "function trackingTestBlock(")
    + ";globalThis.CHECK_TEXT = CHECK_TEXT;",
  ctx,
);

test("web GTM checklist folds away only when the container is published and the embed is on", () => {
  assert.equal(ctx.webGtmStates("GTM-ABC1234", { published: "published", embed: "on" }).allDone, true);
  assert.equal(ctx.webGtmStates("GTM-ABC1234", { published: "published", embed: "on", ga4History: "off" }).allDone, true);
  const historyOn = ctx.webGtmStates("GTM-ABC1234", { published: "published", embed: "on", ga4History: "on" });
  assert.equal(historyOn.allDone, false);
  assert.equal(historyOn.ga4History[0], "warn");
  assert.equal(ctx.webGtmStates("GTM-ABC1234", { published: "published", embed: "on", ga4History: "unknown" }).allDone, true);
  const notPublished = ctx.webGtmStates("GTM-ABC1234", { published: "not_published", embed: "on" });
  assert.equal(notPublished.allDone, false);
  assert.equal(notPublished.published[0], "warn");
  assert.match(notPublished.published[1], /Publish/);
  const passworded = ctx.webGtmStates("GTM-ABC1234", { published: "published", embed: "password" });
  assert.equal(passworded.embed[0], "unknown");
  assert.match(passworded.embed[1], /password-protected/);
  const nothingSaved = ctx.webGtmStates("", null);
  assert.equal(nothingSaved.published[0], "todo");
  assert.equal(nothingSaved.embed[0], "todo");
});

test("tracking test shows optional GA4 secret and Meta as not set up, not as failures", () => {
  const rows = ctx.trackingTestRows({
    checks: { container: { ok: true, detail: "live" }, ga4: { ok: false, detail: "no secret" }, meta: { ok: false, detail: "no meta" } },
    hasApiSecret: false,
    hasMeta: false,
  });
  assert.equal(JSON.stringify(rows.map(([name, state]) => [name, state])), JSON.stringify([["Server container", "done"], ["GA4", "unknown"], ["Meta Conversions API", "unknown"]]));
  const failing = ctx.trackingTestRows({ checks: { container: { ok: false, detail: "HTTP 400" }, meta: { ok: false, detail: "bad token" } }, hasApiSecret: false, hasMeta: true });
  assert.equal(failing[0][1], "warn");
  assert.equal(failing[2][1], "warn");
  assert.equal(failing[2][2], "bad token");
  assert.equal(ctx.trackingTestRows(undefined).length, 0);
});

const serverSource = readFileSync(new URL("./tagioo.server.js", import.meta.url), "utf8");
const serverCtx = vm.createContext({ AbortSignal, URL, encodeURIComponent, fetch: async () => { throw new Error("no network in tests"); } });
vm.runInContext(
  (serverSource.slice(serverSource.indexOf("export async function checkWebGtmPublished("), serverSource.indexOf("export async function sendOrderToTagioo(")))
    .replace(/export async function/g, "async function")
    + ";globalThis.checks = { checkWebGtmPublished, checkWebGtmEmbed, checkGa4HistoryPageViews };",
  serverCtx,
);

test("web container check: Google's 404 means not published; home page shows whether the app embed is on", async () => {
  const { checkWebGtmPublished, checkWebGtmEmbed } = serverCtx.checks;
  assert.equal(await checkWebGtmPublished("GTM-ABC1234", async () => ({ ok: true, status: 200 })), "published");
  assert.equal(await checkWebGtmPublished("GTM-ABC1234", async () => ({ ok: false, status: 404 })), "not_published");
  assert.equal(await checkWebGtmPublished("GTM-ABC1234", async () => { throw new Error("fetch failed"); }), "unknown");

  const admin = { graphql: async () => ({ json: async () => ({ data: { shop: { primaryDomain: { url: "https://shop.example.com" } } } }) }) };
  const page = (html, url = "https://shop.example.com/") => async () => ({ ok: true, url, text: async () => html });
  assert.equal(await checkWebGtmEmbed(admin, "GTM-ABC1234", page('<script>window.tagiooShopify={gtmId:"GTM-ABC1234"}</script><script src="//cdn/tagioo-web-gtm.js">')), "on");
  assert.equal(await checkWebGtmEmbed(admin, "GTM-ABC1234", page("<html>theme</html>")), "off");
  assert.equal(await checkWebGtmEmbed(admin, "GTM-ABC1234", page("<form>password</form>", "https://shop.example.com/password")), "password");
  assert.equal(await checkWebGtmEmbed({ graphql: async () => { throw new Error("down"); } }, "GTM-ABC1234", page("")), "unknown");
});

test("tracking host for the embed loader is the https host of the tracking domain", () => {
  const host = vm.runInContext(
    serverSource.slice(serverSource.indexOf("export function trackingHostOf("), serverSource.indexOf("// Stores the web GTM ID")).replace("export function", "function") + ";trackingHostOf",
    vm.createContext({ URL, String }),
  );
  assert.equal(host("https://Happy.Vaeyoo.com"), "happy.vaeyoo.com");
  assert.equal(host("https://track.shop.com/"), "track.shop.com");
  assert.equal(host("http://track.shop.com"), "");
  assert.equal(host(""), "");
});

test("GA4 history page view check reads the stream's public Google tag", async () => {
  const { checkGa4HistoryPageViews } = serverCtx.checks;
  const tag = (body) => async (url) => {
    assert.match(url, /gtag\/js\?id=G-ABC123/);
    return { ok: true, status: 200, text: async () => body };
  };
  assert.equal(await checkGa4HistoryPageViews("G-ABC123", tag('{"function":"__ccd_em_page_view","priority":7,"vtp_historyEvents":true,"vtp_includeParams":true}')), "on");
  assert.equal(await checkGa4HistoryPageViews("g-abc123", tag('{"function":"__ccd_em_page_view","priority":7,"vtp_historyEvents":false}')), "off");
  assert.equal(await checkGa4HistoryPageViews("G-ABC123", tag('{"function":"__ccd_em_scroll"}')), "off");
  assert.equal(await checkGa4HistoryPageViews("G-ABC123", async () => ({ ok: false, status: 500 })), "unknown");
  assert.equal(await checkGa4HistoryPageViews("G-ABC123", async () => { throw new Error("down"); }), "unknown");
  assert.equal(await checkGa4HistoryPageViews("", tag("")), "unknown");
});
