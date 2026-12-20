/* global globalThis */
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { shopifyOrderId } from "./shopify-order-id.js";

const source = readFileSync(new URL("../extensions/tagioo-web-pixel/src/index.js", import.meta.url), "utf8").replace(/^import .*;\n/m, "");

test("pixel purchase and backend use the same transaction and event ID for numeric and GID orders", async () => {
  for (const id of [19038344806704, "19038344806704", "gid://shopify/Order/19038344806704"]) {
    const handlers = new Map();
    const requests = [];
    vm.runInNewContext(source, {
      URLSearchParams,
      fetch: async url => { requests.push(new URL(url)); },
      register: callback => callback({
        analytics: { subscribe: (name, handler) => handlers.set(name, handler) },
        settings: { trackingDomain: "https://track.example.com", measurementId: "G-TEST" },
        init: {},
      }),
    });
    await handlers.get("checkout_completed")({
      id: "pixel-event", clientId: "visitor", data: { checkout: { order: { id }, totalPrice: { amount: "36.92" }, currencyCode: "USD" } },
    });
    assert.equal(requests.length, 1);
    const params = requests[0].searchParams;
    assert.equal(params.get("en"), "purchase");
    assert.equal(params.get("ep.transaction_id"), shopifyOrderId({ id }));
    assert.equal(params.get("ep.event_id"), shopifyOrderId({ id }));
    assert.equal(params.get("epn.value"), "36.92");
    assert.equal(params.get("cu"), "USD");
  }
});

function runPixel() {
  const handlers = new Map();
  const requests = [];
  vm.runInNewContext(source, {
    URLSearchParams,
    fetch: async url => { requests.push(url); },
    register: callback => callback({
      analytics: { subscribe: (name, handler) => handlers.set(name, handler) },
      settings: { trackingDomain: "https://track.example.com", measurementId: "G-TEST" },
      init: {},
    }),
  });
  return { handlers, requests };
}

test("page title and URL reach sGTM with %20, not form-encoded +", async () => {
  const { handlers, requests } = runPixel();
  await handlers.get("page_viewed")({
    id: "e1", clientId: "visitor",
    context: { document: { title: "Thank you for your purchase! - test app Dec 6", location: { href: "https://vaeyoo.com/products/the collection?x=a+b" } } },
  });
  assert.equal(requests.length, 1);
  assert.ok(!requests[0].includes("+"), requests[0]);
  assert.ok(requests[0].includes("dt=Thank%20you%20for%20your%20purchase%21%20-%20test%20app%20Dec%206"));
  const params = new URL(requests[0]).searchParams;
  assert.equal(params.get("dt"), "Thank you for your purchase! - test app Dec 6");
  // A literal "+" in the page URL survives as %2B.
  assert.equal(params.get("dl"), "https://vaeyoo.com/products/the collection?x=a+b");
});

test("checkout events carry items from checkout line items (variant), like the webhook", async () => {
  const { handlers, requests } = runPixel();
  const checkout = {
    order: { id: "gid://shopify/Order/7945781543201" },
    totalPrice: { amount: "1299.95", currencyCode: "USD" },
    currencyCode: "USD",
    lineItems: [
      { title: "The Collection Snowboard: Liquid", quantity: 1, finalLinePrice: { amount: "749.95" }, variant: { id: "v1", price: { amount: "749.95" }, product: { id: "10823748387105", title: "The Collection Snowboard: Liquid" } } },
      { title: "The Complete Snowboard", quantity: 2, finalLinePrice: { amount: "550" }, variant: { id: "v2", price: { amount: "275" }, product: { id: "10823748321569", title: "The Complete Snowboard" } } },
    ],
  };
  for (const name of ["checkout_started", "payment_info_submitted", "checkout_completed"]) {
    await handlers.get(name)({ id: `e-${name}`, clientId: "visitor", data: { checkout } });
  }
  assert.equal(requests.length, 3);
  for (const url of requests) {
    const params = new URL(url).searchParams;
    assert.equal(params.get("pr1"), "id10823748387105~nmThe Collection Snowboard: Liquid~pr749.95~qt1");
    assert.equal(params.get("pr2"), "id10823748321569~nmThe Complete Snowboard~pr275~qt2");
  }
});

test("cart lines still read merchandise and send the unit price", async () => {
  const { handlers, requests } = runPixel();
  await handlers.get("product_added_to_cart")({
    id: "e2", clientId: "visitor",
    data: { cartLine: { quantity: 2, cost: { totalAmount: { amount: "1399.90", currencyCode: "USD" } }, merchandise: { id: "v1", price: { amount: "699.95" }, product: { id: "10823748387105", title: "Snowboard" } } } },
  });
  const params = new URL(requests[0]).searchParams;
  assert.equal(params.get("pr1"), "id10823748387105~nmSnowboard~pr699.95~qt2");
  assert.equal(params.get("epn.value"), "1399.9");
});

function runPixelWithBrowser({ href = "https://shop.example.com/", cookies = {}, customer, crypto = globalThis.crypto, sessionStorage } = {}) {
  const handlers = new Map();
  const requests = [];
  const jar = { ...cookies };
  const writes = [];
  const fetchOptions = [];
  vm.runInNewContext(source, {
    URLSearchParams, URL, TextEncoder, crypto,
    fetch: async (url, options) => { requests.push(new URL(url).searchParams); fetchOptions.push(options); },
    register: callback => callback({
      analytics: { subscribe: (name, handler) => handlers.set(name, handler) },
      settings: { trackingDomain: "https://track.example.com", measurementId: "G-TEST" },
      init: { context: { document: { location: { href } } }, data: { customer } },
      browser: {
        cookie: {
          get: async name => jar[name] || "",
          set: async text => { writes.push(text); const [pair] = text.split(";"); const at = pair.indexOf("="); jar[pair.slice(0, at)] = pair.slice(at + 1); return text; },
        },
        sessionStorage,
      },
    }),
  });
  return { handlers, requests, jar, writes, fetchOptions };
}

const sha = value => createHash("sha256").update(value).digest("hex");

test("creates a first-party _fbp once and sends it as fbp on every hit", async () => {
  const { handlers, requests, jar, writes } = runPixelWithBrowser();
  await handlers.get("page_viewed")({ id: "e1", clientId: "v" });
  await handlers.get("product_viewed")({ id: "e2", clientId: "v", data: { productVariant: { id: "1", price: { amount: 5 } } } });
  assert.match(jar._fbp, /^fb\.1\.\d+\.\d{10}$/);
  const fbpWrites = writes.filter(text => text.startsWith("_fbp="));
  assert.equal(fbpWrites.length, 1);
  assert.match(fbpWrites[0], /max-age=7776000; path=\/; SameSite=Lax; Secure$/);
  assert.equal(requests[0].get("ep.fbp"), jar._fbp);
  assert.equal(requests[1].get("ep.fbp"), jar._fbp);
  assert.equal(requests[0].get("ep.fbc"), null);
});

test("keeps an existing _fbp and builds _fbc from fbclid", async () => {
  const { handlers, requests, jar } = runPixelWithBrowser({
    href: "https://shop.example.com/products/x?fbclid=AbC123",
    cookies: { _fbp: "fb.1.1700000000000.1234567890" },
  });
  await handlers.get("page_viewed")({ id: "e1", clientId: "v" });
  assert.equal(requests[0].get("ep.fbp"), "fb.1.1700000000000.1234567890");
  assert.match(requests[0].get("ep.fbc"), /^fb\.1\.\d+\.AbC123$/);
  assert.equal(jar._fbc, requests[0].get("ep.fbc"));
});

test("purchase carries checkout customer fields hashed in Meta's normal form, never plain", async () => {
  const { handlers, requests } = runPixelWithBrowser();
  await handlers.get("checkout_completed")({
    id: "e1", clientId: "v",
    data: { checkout: {
      order: { id: "55" }, totalPrice: { amount: "10" }, currencyCode: "USD",
      email: " Buyer@Example.com ", phone: "+1 (555) 010-0200",
      billingAddress: { firstName: "Ana", lastName: "Lee", city: "New York", provinceCode: "NY", zip: "10001-1234", countryCode: "US" },
    } },
  });
  const params = requests[0];
  assert.equal(params.get("ep.user_data.email_address"), sha("buyer@example.com"));
  assert.equal(params.get("ep.user_data.phone_number"), sha("15550100200"));
  assert.equal(params.get("ep.user_data.phone_e164"), sha("+15550100200"), "TikTok's E.164 form");
  assert.equal(params.get("ep.user_data.first_name"), sha("ana"));
  assert.equal(params.get("ep.user_data.last_name"), sha("lee"));
  assert.equal(params.get("ep.user_data.city"), sha("newyork"));
  assert.equal(params.get("ep.user_data.region"), sha("ny"));
  assert.equal(params.get("ep.user_data.postal_code"), sha("10001"));
  assert.equal(params.get("ep.user_data.country"), sha("us"));
  assert.ok(!params.toString().toLowerCase().includes("buyer"));
});

test("logged-in customer is hashed on storefront events; no Web Crypto means no customer fields", async () => {
  const withCrypto = runPixelWithBrowser({ customer: { email: "a@b.co", firstName: "Zed" } });
  await withCrypto.handlers.get("page_viewed")({ id: "e1", clientId: "v" });
  assert.equal(withCrypto.requests[0].get("ep.user_data.email_address"), sha("a@b.co"));
  assert.equal(withCrypto.requests[0].get("ep.user_data.first_name"), sha("zed"));

  const noCrypto = runPixelWithBrowser({ customer: { email: "a@b.co" }, crypto: null });
  await noCrypto.handlers.get("page_viewed")({ id: "e1", clientId: "v" });
  assert.ok(![...noCrypto.requests[0].keys()].some(key => key.startsWith("ep.user_data.") && key !== "ep.user_data.external_id"));
  assert.ok(!noCrypto.requests[0].toString().includes("a%40b.co"));
});

test("Google Ads click id from the landing page is kept and added to the purchase page URL only", async () => {
  const landing = runPixelWithBrowser({ href: "https://shop.example.com/?gclid=Gc.1-x" });
  await landing.handlers.get("page_viewed")({ id: "e1", clientId: "v", context: { document: { location: { href: "https://shop.example.com/?gclid=Gc.1-x" } } } });
  assert.equal(landing.jar.tagioo_gclid, "gclid.Gc.1-x");

  const later = runPixelWithBrowser({ href: "https://shop.example.com/checkouts/c/1/thank-you", cookies: { tagioo_gclid: "gclid.Gc.1-x" } });
  await later.handlers.get("page_viewed")({ id: "e2", clientId: "v", context: { document: { location: { href: "https://shop.example.com/products/a" } } } });
  await later.handlers.get("checkout_completed")({
    id: "e3", clientId: "v",
    context: { document: { location: { href: "https://shop.example.com/checkouts/c/1/thank-you#x" } } },
    data: { checkout: { order: { id: "9" }, totalPrice: { amount: "5" }, currencyCode: "USD" } },
  });
  assert.equal(later.requests[0].get("dl"), "https://shop.example.com/products/a");
  assert.equal(later.requests[1].get("dl"), "https://shop.example.com/checkouts/c/1/thank-you?gclid=Gc.1-x#x");
});

test("iOS gbraid is kept the same way; a URL that already has a click id is left alone", async () => {
  const { handlers, requests, jar } = runPixelWithBrowser({ href: "https://shop.example.com/?gbraid=0AAB" });
  await handlers.get("checkout_completed")({
    id: "e1", clientId: "v",
    context: { document: { location: { href: "https://shop.example.com/thank-you?gclid=Fresh" } } },
    data: { checkout: { order: { id: "9" }, totalPrice: { amount: "5" } } },
  });
  assert.equal(jar.tagioo_gclid, "gbraid.0AAB");
  assert.equal(requests[0].get("dl"), "https://shop.example.com/thank-you?gclid=Fresh");
});

test("TikTok click id is kept from the landing page and sent as ttclid on later events", async () => {
  const landing = runPixelWithBrowser({ href: "https://shop.example.com/?ttclid=TT123" });
  await landing.handlers.get("page_viewed")({ id: "e1", clientId: "v" });
  assert.equal(landing.requests[0].get("ep.ttclid"), "TT123");
  const later = runPixelWithBrowser({ cookies: { tagioo_ttclid: "TT123", _ttp: "ttp-abc" } });
  await later.handlers.get("product_added_to_cart")({ id: "e2", clientId: "v", data: { cartLine: { merchandise: { id: "1" }, quantity: 1 } } });
  assert.equal(later.requests[0].get("ep.ttclid"), "TT123");
  assert.equal(later.requests[0].get("ep.ttp"), "ttp-abc");
});

test("with the web GTM embed active, storefront events go through web GTM and checkout stays with the pixel", async () => {
  const { handlers, requests } = runPixelWithBrowser({ cookies: { tagioo_wgtm: "1" } });
  await handlers.get("page_viewed")({ id: "e1", clientId: "v", context: { document: { location: { href: "https://shop.example.com/products/a" } } } });
  await handlers.get("product_viewed")({ id: "e2", clientId: "v", data: { productVariant: { id: "1", price: { amount: 5 } } } });
  await handlers.get("product_added_to_cart")({ id: "e3", clientId: "v", data: { cartLine: { merchandise: { id: "1" }, quantity: 1 } } });
  assert.equal(requests.length, 0);
  await handlers.get("page_viewed")({ id: "e4", clientId: "v", context: { document: { location: { href: "https://shop.example.com/checkouts/cn/abc/thank-you" } } } });
  await handlers.get("checkout_started")({ id: "e5", clientId: "v", data: { checkout: { totalPrice: { amount: "5" } } } });
  await handlers.get("checkout_completed")({ id: "e6", clientId: "v", data: { checkout: { order: { id: "9" }, totalPrice: { amount: "5" } } } });
  assert.deepEqual(requests.map(params => params.get("en")), ["page_view", "begin_checkout", "purchase"]);
});

test("without the embed cookie the pixel sends storefront events as before", async () => {
  const { handlers, requests } = runPixelWithBrowser();
  await handlers.get("page_viewed")({ id: "e1", clientId: "v" });
  await handlers.get("product_viewed")({ id: "e2", clientId: "v", data: { productVariant: { id: "1", price: { amount: 5 } } } });
  assert.deepEqual(requests.map(params => params.get("en")), ["page_view", "view_item"]);
});

test("every hit carries the visitor id shared with the embed (tagioo_vid) as external_id", async () => {
  const shared = runPixelWithBrowser({ href: "https://shop.example.com/checkouts/cn/1", cookies: { tagioo_vid: "vid-1", _shopify_y: "abc-123" } });
  await shared.handlers.get("checkout_started")({ id: "e1", clientId: "other", data: { checkout: { totalPrice: { amount: 5 } } } });
  assert.equal(shared.requests[0].get("ep.user_data.external_id"), "vid-1");
  const fresh = runPixelWithBrowser();
  await fresh.handlers.get("page_viewed")({ id: "e2", clientId: "client-9" });
  assert.equal(fresh.requests[0].get("ep.user_data.external_id"), "client-9");
  assert.equal(fresh.jar.tagioo_vid, "client-9");
});

test("checkout hits reuse the storefront's GA4 client, session and FPID cookie", async () => {
  const shared = runPixelWithBrowser({
    href: "https://shop.example.com/checkouts/cn/1",
    cookies: { _ga: "GA1.1.1325984243.1796925318", _ga_TEST: `GS2.1.s1797007887$o6$g1$t${Math.floor(Date.now() / 1000) - 60}$j60$l0$h0` },
  });
  await shared.handlers.get("checkout_completed")({ id: "e1", clientId: "shopify-client", data: { checkout: { order: { id: "9" }, totalPrice: { amount: 5 } } } });
  const params = shared.requests[0];
  assert.equal(params.get("cid"), "1325984243.1796925318");
  assert.equal(params.get("sid"), "1797007887");
  assert.equal(params.get("sct"), "6");
  assert.equal(params.get("seg"), "1");
  assert.equal(shared.fetchOptions[0].credentials, "include");

  const older = runPixelWithBrowser({ cookies: { _ga: "GA1.2.111.222", _ga_TEST: `GS1.1.1700000000.3.1.${Math.floor(Date.now() / 1000) - 120}.0.0.0` } });
  await older.handlers.get("page_viewed")({ id: "e2", clientId: "v" });
  assert.equal(older.requests[0].get("cid"), "111.222");
  assert.equal(older.requests[0].get("sid"), "1700000000");
  assert.equal(older.requests[0].get("sct"), "3");

  const expired = runPixelWithBrowser({ cookies: { _ga: "GA1.1.5.6", _ga_TEST: "GS2.1.s1700000000$o2$g1$t1700000100$j0$l0$h0" } });
  await expired.handlers.get("page_viewed")({ id: "e4", clientId: "v" });
  assert.equal(expired.requests[0].get("cid"), "5.6");
  assert.equal(expired.requests[0].get("sid"), null);

  const none = runPixelWithBrowser();
  await none.handlers.get("page_viewed")({ id: "e3", clientId: "shopify-client" });
  assert.equal(none.requests[0].get("cid"), "shopify-client");
  assert.equal(none.requests[0].get("sid"), null);
  assert.equal(none.fetchOptions[0].credentials, "include");
});

test("a fetch that rejects credentials still sends the hit once without them", async () => {
  const handlers = new Map();
  const calls = [];
  vm.runInNewContext(source, {
    URLSearchParams,
    fetch: async (url, options) => { calls.push(options.credentials || "none"); if (options.credentials) throw new TypeError("credentials not allowed"); },
    register: callback => callback({
      analytics: { subscribe: (name, handler) => handlers.set(name, handler) },
      settings: { trackingDomain: "https://track.example.com", measurementId: "G-TEST" },
      init: {},
    }),
  });
  await handlers.get("page_viewed")({ id: "e1", clientId: "v" });
  assert.deepEqual(calls, ["include", "none"]);
});

test("phone_e164 turns a 00 prefix into + and is left out without a phone", async () => {
  const withPhone = runPixelWithBrowser();
  await withPhone.handlers.get("checkout_completed")({
    id: "e1", clientId: "v",
    data: { checkout: { order: { id: "56" }, totalPrice: { amount: "1" }, phone: "00880 1712-345678" } },
  });
  assert.equal(withPhone.requests[0].get("ep.user_data.phone_e164"), sha("+8801712345678"));
  const without = runPixelWithBrowser();
  await without.handlers.get("checkout_completed")({ id: "e2", clientId: "v", data: { checkout: { order: { id: "57" }, totalPrice: { amount: "1" }, email: "a@b.co" } } });
  assert.equal(without.requests[0].get("ep.user_data.phone_e164"), null);
});

test("a local address phone gets its own country's calling code for every destination", async () => {
  const cases = [
    [{ billingAddress: { countryCode: "GB", phone: "07911 123456" } }, "+447911123456"],
    [{ shippingAddress: { countryCode: "BD", phone: "01712345678" }, billingAddress: { countryCode: "US" } }, "+8801712345678"],
    [{ billingAddress: { countryCode: "US", phone: "(212) 555-1234" } }, "+12125551234"],
    [{ billingAddress: { countryCode: "IN", phone: "9123456789" } }, "+919123456789"],
    [{ billingAddress: { countryCode: "IN", phone: "919123456789" } }, "+919123456789"],
    [{ billingAddress: { countryCode: "RU", phone: "8 912 345 67 89" } }, "+79123456789"],
    [{ billingAddress: { countryCode: "IT", phone: "06 1234 5678" } }, "+390612345678"],
    // checkout.phone is E.164 already and wins over the address.
    [{ phone: "+15550100200", billingAddress: { countryCode: "GB", phone: "07911 123456" } }, "+15550100200"],
  ];
  for (const [index, [checkout, e164]] of cases.entries()) {
    const run = runPixelWithBrowser();
    await run.handlers.get("checkout_completed")({
      id: `e${index}`, clientId: "v",
      data: { checkout: { order: { id: String(100 + index) }, totalPrice: { amount: "1" }, email: "a@b.co", ...checkout } },
    });
    const params = run.requests[0];
    assert.equal(params.get("ep.user_data.phone_e164"), sha(e164), `E.164 for ${JSON.stringify(checkout)}`);
    assert.equal(params.get("ep.user_data.phone_number"), sha(e164.slice(1)), `Meta form for ${JSON.stringify(checkout)}`);
  }
});

test("a resubmitted payment step reaches sGTM once per checkout, also after a checkout reload", async () => {
  // Shopify sent payment_info_submitted twice for one checkout (Pay now, error,
  // email added, Pay now again): two event ids, so Meta counted both.
  const store = new Map();
  const sessionStorage = { getItem: async key => store.get(key) ?? null, setItem: async (key, value) => { store.set(key, value); } };
  const checkout = { token: "tok-1", totalPrice: { amount: "759", currencyCode: "BDT" }, currencyCode: "BDT", phone: "+8801700000000" };
  const first = runPixelWithBrowser({ href: "https://shop.example.com/checkouts/cn/tok-1", sessionStorage });
  await first.handlers.get("payment_info_submitted")({ id: "sh-85da3c70", clientId: "v", data: { checkout } });
  await first.handlers.get("payment_info_submitted")({ id: "sh-85daa5d6", clientId: "v", data: { checkout: { ...checkout, email: "buyer@example.com" } } });
  await first.handlers.get("checkout_shipping_info_submitted")({ id: "sh-s1", clientId: "v", data: { checkout } });
  await first.handlers.get("checkout_shipping_info_submitted")({ id: "sh-s2", clientId: "v", data: { checkout } });
  assert.deepEqual(first.requests.map(params => [params.get("en"), params.get("ep.event_id")]), [["add_payment_info", "sh-85da3c70"], ["add_shipping_info", "sh-s1"]]);
  // Same checkout after a reload: a new pixel instance, same session storage.
  const reloaded = runPixelWithBrowser({ href: "https://shop.example.com/checkouts/cn/tok-1", sessionStorage });
  await reloaded.handlers.get("payment_info_submitted")({ id: "sh-3", clientId: "v", data: { checkout } });
  assert.equal(reloaded.requests.length, 0);
  // Another checkout still sends its own step.
  await reloaded.handlers.get("payment_info_submitted")({ id: "sh-4", clientId: "v", data: { checkout: { ...checkout, token: "tok-2" } } });
  assert.deepEqual(reloaded.requests.map(params => params.get("ep.event_id")), ["sh-4"]);
});

test("without a checkout token or session storage the payment step is guarded per page only", async () => {
  const noToken = runPixelWithBrowser();
  await noToken.handlers.get("payment_info_submitted")({ id: "a", clientId: "v", data: { checkout: { totalPrice: { amount: "1" } } } });
  await noToken.handlers.get("payment_info_submitted")({ id: "b", clientId: "v", data: { checkout: { totalPrice: { amount: "1" } } } });
  assert.equal(noToken.requests.length, 2);
  const broken = runPixelWithBrowser({ sessionStorage: { getItem: async () => { throw new Error("denied"); }, setItem: async () => {} } });
  await broken.handlers.get("payment_info_submitted")({ id: "c", clientId: "v", data: { checkout: { token: "t" } } });
  await broken.handlers.get("payment_info_submitted")({ id: "d", clientId: "v", data: { checkout: { token: "t" } } });
  assert.deepEqual(broken.requests.map(params => params.get("ep.event_id")), ["c"]);
});
