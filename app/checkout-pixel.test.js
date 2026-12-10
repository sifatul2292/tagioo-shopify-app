import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createHash, webcrypto } from "node:crypto";
import { buildCheckoutPixel } from "./checkout-pixel.js";

function runPixel(code, initData = {}, cookies = {}) {
  const handlers = {};
  const calls = [];
  const appended = [];
  const window = {};
  const document = { createElement: () => ({}), head: { appendChild: (node) => appended.push(node) } };
  vm.runInNewContext(code, {
    window, document, String, Number, Boolean, Array, Uint8Array, TextEncoder, decodeURIComponent,
    self: { crypto: webcrypto },
    browser: { cookie: { get: async (name) => cookies[name] || "" } },
    init: { data: initData },
    analytics: { subscribe: (name, fn) => { handlers[name] = fn; } },
  });
  window.fbq.callMethod = (...args) => calls.push(args);
  return { handlers, calls, appended, window };
}

const checkout = {
  email: " Shopper@Example.com ", phone: "+1 (555) 010-0000", currencyCode: "USD",
  totalPrice: { amount: 42.5, currencyCode: "USD" },
  billingAddress: { firstName: "Ana", lastName: "Lee", city: "New York", provinceCode: "NY", zip: "10001-123", countryCode: "US" },
  lineItems: [{ quantity: 2, variant: { product: { id: "77" } } }, { quantity: 1, variant: { product: { id: "88" } } }],
  order: { id: "gid://shopify/Order/7951855288609" },
};

test("checkout pixel fires Meta browser events with the app pixel's event IDs", async () => {
  const { handlers, calls, appended, window } = runPixel(buildCheckoutPixel("850687304175773"), {}, { tagioo_vid: "Vid-1" });
  assert.equal(appended[0].src, "https://connect.facebook.net/en_US/fbevents.js");
  await handlers.checkout_started({ id: "sh-abc", data: { checkout } });
  await handlers.payment_info_submitted({ id: "sh-def", data: { checkout } });
  await handlers.checkout_completed({ id: "sh-ghi", data: { checkout } });
  const queued = window.fbq.queue.map((args) => [...args]).concat(calls);
  const [init, ...tracks] = queued;
  assert.equal(init[0], "init");
  assert.equal(init[1], "850687304175773");
  assert.equal(init[2].em, "shopper@example.com");
  assert.equal(init[2].ph, "15550100000");
  assert.equal(init[2].zp, "10001123");
  assert.equal(init[2].ct, "newyork");
  assert.equal(init[2].external_id, createHash("sha256").update("vid-1").digest("hex"));
  assert.equal(queued.filter((args) => args[0] === "init").length, 1);
  assert.deepEqual(tracks.map((args) => [args[1], args[3].eventID]), [["InitiateCheckout", "sh-abc"], ["AddPaymentInfo", "sh-def"], ["Purchase", "7951855288609"]]);
  assert.deepEqual({ ...tracks[2][2], content_ids: [...tracks[2][2].content_ids] }, { value: 42.5, currency: "USD", content_ids: ["77", "88"], content_type: "product", num_items: 3 });
});

test("checkout pixel ignores storefront page views and rejects a bad pixel id", async () => {
  const { handlers, calls } = runPixel(buildCheckoutPixel("850687304175773"));
  await handlers.page_viewed({ id: "sh-1", context: { document: { location: { href: "https://shop.example/products/mug" } } } });
  assert.equal(calls.length, 0);
  await handlers.page_viewed({ id: "sh-2", clientId: "C-9", context: { document: { location: { href: "https://shop.example/checkouts/cn/abc/thank-you" } } } });
  assert.equal(calls[0][2].external_id, createHash("sha256").update("c-9").digest("hex"));
  assert.deepEqual(calls[1].slice(0, 2), ["track", "PageView"]);
  assert.equal(calls[1][3].eventID, "sh-2");
  assert.throws(() => buildCheckoutPixel("123<script>"));
});
