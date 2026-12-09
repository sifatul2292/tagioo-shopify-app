import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { shopifyOrderId } from "./shopify-order-id.js";

const source = readFileSync(new URL("../extensions/tagioo-web-pixel/src/index.js", import.meta.url), "utf8").replace(/^import .*;\n/, "");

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
