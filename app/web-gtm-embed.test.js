import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../extensions/tagioo-web-gtm/assets/tagioo-web-gtm.js", import.meta.url), "utf8");
const liquid = readFileSync(new URL("../extensions/tagioo-web-gtm/blocks/web-gtm.liquid", import.meta.url), "utf8");

function storefront(cfg, { privacy } = {}) {
  const appended = [];
  const listeners = {};
  const cookies = [];
  const fetchCalls = [];
  const window = {
    tagiooShopify: cfg,
    location: { href: "https://shop.example.com/products/a", protocol: "https:" },
    crypto: { randomUUID: () => "uuid-1" },
    Shopify: privacy ? { customerPrivacy: privacy } : {},
    addEventListener: (name, handler) => { listeners[name] = handler; },
    fetch: async (url) => {
      fetchCalls.push(url);
      return { ok: true, clone: () => ({ json: async () => ({ product_id: 77, variant_id: 88, product_title: "Mug", final_price: 1250, quantity: 2, vendor: "V" }) }) };
    },
  };
  const document = {
    head: { appendChild: node => appended.push(node) },
    createElement: () => ({}),
    addEventListener: () => {},
    title: "Mug - Shop",
    set cookie(value) { cookies.push(value); },
  };
  vm.runInNewContext(source, { window, document, URL, Date, Math, Number, String, isFinite, setTimeout });
  return { window, appended, listeners, cookies, fetchCalls };
}

const events = window => window.dataLayer.filter(row => row && row.event && !String(row.event).startsWith("gtm"));

test("embed loads the web container, marks the page for the pixel and pushes view_item with the product id", () => {
  const { window, appended, cookies } = storefront({
    gtmId: "GTM-ABC1234", currency: "usd",
    product: { id: 77, title: "Mug", variantId: 88, price: 12.5, brand: "V", category: "Kitchen" },
  });
  assert.equal(appended[0].src, "https://www.googletagmanager.com/gtm.js?id=GTM-ABC1234");
  assert.match(cookies[0], /^tagioo_wgtm=1; max-age=1800; path=\/; SameSite=Lax; Secure$/);
  const [page, view] = events(window);
  assert.equal(page.event, "page_view");
  assert.equal(page.page_location, "https://shop.example.com/products/a");
  assert.equal(page.ecommerce, undefined);
  assert.equal(view.event, "view_item");
  assert.equal(view.event_id, "uuid-1");
  assert.equal(view.ecommerce.currency, "USD");
  assert.equal(view.ecommerce.items[0].item_id, "77");
  assert.equal(view.ecommerce.items[0].item_variant, "88");
});

test("add_to_cart is pushed from the theme's cart API response, in Shopify money units", async () => {
  const { window } = storefront({ gtmId: "GTM-ABC1234", currency: "USD" });
  await window.fetch("/cart/add.js", { method: "POST" });
  await new Promise(resolve => setTimeout(resolve, 0));
  const add = events(window).find(row => row.event === "add_to_cart");
  assert.equal(add.ecommerce.value, 25);
  assert.deepEqual({ ...add.ecommerce.items[0] }, { item_id: "77", item_name: "Mug", item_variant: "88", item_brand: "V", item_category: "", price: 12.5, quantity: 2 });
  await window.fetch("/cart.js");
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(events(window).filter(row => row.event === "add_to_cart").length, 1);
});

test("consent follows Shopify's Customer Privacy API before GTM loads", () => {
  const { window } = storefront({ gtmId: "GTM-ABC1234" }, { privacy: { analyticsProcessingAllowed: () => true, marketingAllowed: () => false } });
  const consent = window.dataLayer.find(row => row && row[0] === "consent");
  assert.equal(consent[1], "default");
  assert.equal(consent[2].analytics_storage, "granted");
  assert.equal(consent[2].ad_storage, "denied");
  assert.ok(window.dataLayer.indexOf(consent) < window.dataLayer.findIndex(row => row && row.event === "gtm.js"));
});

test("an invalid or missing ID loads nothing and leaves the pixel in charge", () => {
  for (const gtmId of ["", "G-ABC1234", "GTM-<script>"]) {
    const { appended, cookies, window } = storefront({ gtmId });
    assert.equal(appended.length, 0);
    assert.equal(cookies.length, 0);
    assert.equal(window.dataLayer, undefined);
  }
});

test("liquid block reads the app installation metafield and targets the head", () => {
  assert.match(liquid, /app\.metafields\.tagioo\.web_gtm_id\.value/);
  assert.match(liquid, /"target": "head"/);
  assert.match(liquid, /\| json/);
});

test("gtm.js loads through the Tagioo tracking domain and falls back to Google if that fails", () => {
  const { appended } = storefront({ gtmId: "GTM-ABC1234", currency: "USD", loaderHost: "track.shop.example" });
  assert.equal(appended[0].src, "https://track.shop.example/tagioo-loader/gtm.js?id=GTM-ABC1234");
  appended[0].onerror();
  assert.equal(appended[1].src, "https://www.googletagmanager.com/gtm.js?id=GTM-ABC1234");
  assert.equal(appended[1].onerror, undefined);
  const bad = storefront({ gtmId: "GTM-ABC1234", currency: "USD", loaderHost: "evil.example/x?" });
  assert.equal(bad.appended[0].src, "https://www.googletagmanager.com/gtm.js?id=GTM-ABC1234");
});
