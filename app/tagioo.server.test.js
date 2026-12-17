import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { shopifyOrderId, shopifyOrderTtclid } from "./shopify-order-id.js";

test("normalizes browser and backend Shopify order IDs for deduplication", () => {
  assert.equal(shopifyOrderId({ id: 19038344806704 }), "19038344806704");
  assert.equal(shopifyOrderId({ admin_graphql_api_id: "gid://shopify/Order/19038344806704" }), "19038344806704");
});

test("order webhook carries the TikTok click id from the landing page", () => {
  assert.equal(shopifyOrderTtclid({ landing_site: "/products/hat?utm_source=tiktok&ttclid=E.C.P.abc-123" }), "E.C.P.abc-123");
  assert.equal(shopifyOrderTtclid({ landing_site: "https://shop.example.com/?ttclid=TT1#top" }), "TT1");
  assert.equal(shopifyOrderTtclid({ landing_site: "/collections/all" }), "");
  assert.equal(shopifyOrderTtclid({}), "");
  const server = readFileSync(new URL("./tagioo.server.js", import.meta.url), "utf8");
  assert.match(server, /ttclid: shopifyOrderTtclid\(order\),/);
});
