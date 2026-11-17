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
