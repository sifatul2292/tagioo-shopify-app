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
      const body = /change|update/.test(String(url))
        ? { items: [{ product_id: 77, variant_id: 88, product_title: "Mug", final_price: 1250, quantity: 1, vendor: "V" }] }
        : { product_id: 77, variant_id: 88, product_title: "Mug", final_price: 1250, quantity: 2, vendor: "V" };
      return { ok: true, clone: () => ({ json: async () => body }) };
    },
  };
  const document = {
    head: { appendChild: node => appended.push(node) },
    createElement: () => ({}),
    addEventListener: () => {},
    title: "Mug - Shop",
    get cookie() { return "_shopify_y=visitor-1; other=x"; },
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

test("before GTM loads, every Google tag hit is routed to the server container and its own page_view is off", () => {
  const { window } = storefront({ gtmId: "GTM-ABC1234", currency: "USD", loaderHost: "track.shop.example" });
  const set = window.dataLayer.find(row => row && row[0] === "set");
  assert.deepEqual({ ...set[1] }, { send_page_view: false, server_container_url: "https://track.shop.example" });
  assert.ok(window.dataLayer.indexOf(set) < window.dataLayer.findIndex(row => row && row.event === "gtm.js"));
  const noHost = storefront({ gtmId: "GTM-ABC1234", currency: "USD", loaderHost: "evil.example/x?" });
  assert.deepEqual({ ...noHost.window.dataLayer.find(row => row && row[0] === "set")[1] }, { send_page_view: false });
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

test("every push carries Shopify's visitor id; a logged-in customer adds their details only with consent", () => {
  const customer = { email: "a@b.co", phone: "+15550100", firstName: "Ana", lastName: "Lee", city: "NYC", region: "NY", zip: "10001", country: "US" };
  const { window } = storefront({ gtmId: "GTM-ABC1234", currency: "USD", customer });
  const [page] = events(window);
  assert.equal(page.user_data.external_id, "visitor-1");
  assert.equal(page.user_data.email_address, "a@b.co");
  assert.equal(page.user_data.postal_code, "10001");
  const denied = storefront({ gtmId: "GTM-ABC1234", currency: "USD", customer }, {
    privacy: { analyticsProcessingAllowed: () => true, marketingAllowed: () => false },
  });
  const [deniedPage] = events(denied.window);
  assert.equal(JSON.stringify(deniedPage.user_data), JSON.stringify({ external_id: "visitor-1" }));
});

test("collection, search and cart pages push view_item_list, search and view_cart", () => {
  const list = storefront({ gtmId: "GTM-ABC1234", currency: "USD", pageType: "collection", list: { id: 5, name: "Mugs", items: [{ id: 77, variantId: 88, title: "Mug", price: 12.5 }] } });
  const viewList = events(list.window).find(row => row.event === "view_item_list");
  assert.equal(viewList.ecommerce.item_list_name, "Mugs");
  assert.equal(viewList.ecommerce.items[0].item_id, "77");
  const search = storefront({ gtmId: "GTM-ABC1234", currency: "USD", pageType: "search", searchTerm: "mug" });
  assert.equal(events(search.window).find(row => row.event === "search").ecommerce.search_term, "mug");
  const cart = storefront({ gtmId: "GTM-ABC1234", currency: "USD", pageType: "cart", cart: [{ id: 77, variantId: 88, title: "Mug", price: 12.5, quantity: 2 }] });
  const viewCart = events(cart.window).find(row => row.event === "view_cart");
  assert.equal(viewCart.ecommerce.value, 25);
  assert.equal(viewCart.ecommerce.items[0].quantity, 2);
});

test("lowering a cart quantity pushes remove_from_cart for the removed units", async () => {
  const { window } = storefront({ gtmId: "GTM-ABC1234", currency: "USD", cart: [{ id: 77, variantId: 88, title: "Mug", price: 12.5, quantity: 3 }] });
  await window.fetch("/cart/change.js", { method: "POST" });
  await new Promise(resolve => setTimeout(resolve, 0));
  const removed = events(window).find(row => row.event === "remove_from_cart");
  assert.equal(removed.ecommerce.items[0].item_id, "77");
  assert.equal(removed.ecommerce.items[0].quantity, 2);
  assert.equal(removed.ecommerce.value, 25);
});

test("liquid exposes the logged-in customer, cart, collection and search term", () => {
  assert.match(liquid, /customer\.email/);
  assert.match(liquid, /cart\.items/);
  assert.match(liquid, /collection\.products limit: 20/);
  assert.match(liquid, /search\.terms/);
});
