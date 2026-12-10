// Code for a Shopify custom pixel (Settings → Customer events) that fires the
// browser Meta Pixel on checkout pages. Shopify runs no theme code there, and
// the Tagioo app pixel runs in a strict sandbox that cannot load fbevents.js,
// so this is how checkout gets browser events next to the server events.
//
// Every event reuses the event ID the Tagioo app pixel sends to the server
// container (Shopify's event id, the order id for Purchase), so Meta
// deduplicates browser and server copies. Meta only: a GA4 browser copy would
// count twice, because the app pixel already sends GA4 to the server container.
export const META_PIXEL_ID_PATTERN = /^\d{6,20}$/;

export function buildCheckoutPixel(metaPixelId) {
  const pixelId = String(metaPixelId || "");
  if (!META_PIXEL_ID_PATTERN.test(pixelId)) throw new Error("Invalid Meta Pixel ID.");
  return `// Tagioo: Meta Pixel on Shopify checkout (browser events).
// Shopify admin > Settings > Customer events > Add custom pixel > paste > Save > Connect.
// Uses the same event IDs as the Tagioo app's server events, so Meta deduplicates them.
const TAGIOO_META_PIXEL_ID = "${pixelId}";

(function (w, d) {
  if (w.fbq) return;
  const q = w.fbq = function () { q.callMethod ? q.callMethod.apply(q, arguments) : q.queue.push(arguments); };
  if (!w._fbq) w._fbq = q;
  q.push = q; q.loaded = true; q.version = "2.0"; q.queue = [];
  const s = d.createElement("script");
  s.async = true;
  s.src = "https://connect.facebook.net/en_US/fbevents.js";
  (d.head || d.documentElement).appendChild(s);
})(window, document);

const tagiooOnCheckout = (href) => /\\/checkouts?\\/|\\/orders\\/|\\/thank[-_]you/i.test(String(href || ""));
let tagiooStarted = null;

// The visitor id the Tagioo app pixel and web GTM embed send to the server as
// external_id (tagioo_vid cookie, else Shopify's clientId), hashed the way the
// server container hashes it, so browser and server events carry the same id.
async function tagiooExternalId(event) {
  let id = "";
  try {
    id = decodeURIComponent(String((await browser.cookie.get("tagioo_vid")) || ""));
  } catch (error) { /* cookie unavailable */ }
  id = String(id || (event && event.clientId) || "").trim().toLowerCase();
  if (!id || !(self.crypto && self.crypto.subtle)) return "";
  const digest = await self.crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Starts the pixel once, with the shopper details Meta uses for matching
// (fbevents.js normalizes and hashes them before sending).
function tagiooStart(checkout, event) {
  if (!tagiooStarted) tagiooStarted = tagiooExternalId(event).catch(() => "").then((externalId) => tagiooInit(checkout, externalId));
  return tagiooStarted;
}

function tagiooInit(checkout, externalId) {
  const address = (checkout && (checkout.billingAddress || checkout.shippingAddress)) || {};
  const customer = (init && init.data && init.data.customer) || {};
  const user = {};
  const add = (key, value) => {
    const clean = String(value || "").trim().toLowerCase();
    if (clean) user[key] = clean;
  };
  add("em", (checkout && checkout.email) || customer.email);
  add("ph", String((checkout && checkout.phone) || address.phone || customer.phone || "").replace(/\\D/g, ""));
  add("fn", address.firstName || customer.firstName);
  add("ln", address.lastName || customer.lastName);
  add("ct", String(address.city || "").replace(/\\s/g, ""));
  add("st", address.provinceCode);
  add("zp", String(address.zip || "").replace(/[\\s-]/g, ""));
  add("country", address.countryCode);
  if (externalId) user.external_id = externalId;
  window.fbq("init", TAGIOO_META_PIXEL_ID, user);
}

function tagiooDetails(checkout) {
  const items = (checkout && checkout.lineItems) || [];
  const ids = items.map((item) => String((item.variant && item.variant.product && item.variant.product.id) || "")).filter(Boolean);
  const total = (checkout && (checkout.totalPrice || checkout.subtotalPrice)) || {};
  return {
    value: Number(total.amount) || 0,
    currency: (checkout && checkout.currencyCode) || total.currencyCode,
    content_ids: ids,
    content_type: "product",
    num_items: items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0),
  };
}

async function tagiooTrack(name, event, eventId, withDetails) {
  const checkout = event.data && event.data.checkout;
  await tagiooStart(checkout || (init && init.data && init.data.checkout), event);
  window.fbq("track", name, withDetails ? tagiooDetails(checkout) : {}, { eventID: String(eventId) });
}

analytics.subscribe("page_viewed", (event) => {
  const href = event.context && event.context.document && event.context.document.location && event.context.document.location.href;
  return tagiooOnCheckout(href) ? tagiooTrack("PageView", event, event.id, false) : undefined;
});
analytics.subscribe("checkout_started", (event) => tagiooTrack("InitiateCheckout", event, event.id, true));
analytics.subscribe("payment_info_submitted", (event) => tagiooTrack("AddPaymentInfo", event, event.id, true));
analytics.subscribe("checkout_completed", (event) => {
  const order = (event.data && event.data.checkout && event.data.checkout.order) || {};
  const orderId = String(order.id || order.name || event.id).replace(/^gid:\\/\\/shopify\\/Order\\//, "");
  return tagiooTrack("Purchase", event, orderId, true);
});
`;
}
