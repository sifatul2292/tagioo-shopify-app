/* global globalThis */
import { register } from "@shopify/web-pixels-extension";

const clean = (value) => String(value ?? "").replace(/~/g, "").slice(0, 500);
const money = (price) => Number(price?.amount || price || 0);

const lower = (value) => String(value ?? "").trim().toLowerCase();
const META_COOKIE_MAX_AGE = 7776000; // 90 days, same as Meta's own pixel

// SHA-256 hex in the sandbox. Customer fields leave the browser only hashed:
// the hit is a query string, which lands in the tracking domain's access log.
// No Web Crypto means no customer fields, never plain text.
async function sha256(value) {
  const text = String(value ?? "");
  const subtle = globalThis.crypto?.subtle;
  if (!text || !subtle || typeof TextEncoder === "undefined") return "";
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Fields normalized the way Meta matches them (lowercase; phone digits with
// country code; city without spaces or punctuation; US zip 5 digits). Names
// follow the GA4 user_data keys the Tagioo Meta CAPI tag reads.
function customerFields(checkout, customer) {
  const address = checkout?.billingAddress || checkout?.shippingAddress || {};
  const country = lower(address.countryCode);
  let zip = lower(address.zip).replace(/[\s-]/g, "");
  if (country === "us") zip = zip.slice(0, 5);
  return {
    email_address: lower(checkout?.email || customer?.email),
    phone_number: String(checkout?.phone || address.phone || customer?.phone || "").replace(/\D/g, ""),
    first_name: lower(address.firstName || customer?.firstName),
    last_name: lower(address.lastName || customer?.lastName),
    city: lower(address.city).replace(/[^\p{L}\p{N}]/gu, ""),
    region: lower(address.provinceCode),
    postal_code: zip,
    country,
  };
}

register(({ analytics, settings, init, browser }) => {
  const domain = String(settings.trackingDomain || "").replace(/\/$/, "");
  const measurementId = String(settings.measurementId || "");
  if (!domain || !measurementId) return;

  // Shopify stores run no Meta browser pixel, so nothing creates _fbp/_fbc and
  // server events matched on IP and user agent only. Create them first-party
  // the way fbevents.js does (and keep any it already set) and send them with
  // every hit. Done once per page.
  let metaIdsPromise;
  const metaIds = () => (metaIdsPromise ||= (async () => {
    const cookie = browser?.cookie;
    if (!cookie) return {};
    try {
      const now = Date.now();
      const attributes = `; max-age=${META_COOKIE_MAX_AGE}; path=/; SameSite=Lax; Secure`;
      let fbp = String((await cookie.get("_fbp")) || "");
      if (!/^fb\.\d\.\d+\.\d+$/.test(fbp)) {
        fbp = `fb.1.${now}.${Math.floor(1e9 + Math.random() * 9e9)}`;
        await cookie.set(`_fbp=${fbp}${attributes}`);
      }
      let fbc = String((await cookie.get("_fbc")) || "");
      let fbclid = "";
      try {
        fbclid = new URL(init?.context?.document?.location?.href || "").searchParams.get("fbclid") || "";
      } catch {
        fbclid = "";
      }
      if (fbclid && fbc.split(".").slice(3).join(".") !== fbclid) {
        fbc = `fb.1.${now}.${fbclid}`;
        await cookie.set(`_fbc=${fbc}${attributes}`);
      }
      return { fbp, fbc };
    } catch {
      return {};
    }
  })());

  const hashedCustomer = async (checkout) => {
    const fields = customerFields(checkout, init?.data?.customer);
    const hashed = await Promise.all(Object.entries(fields).map(async ([key, value]) => [key, await sha256(value)]));
    return hashed.filter(([, value]) => value);
  };

  const send = async (eventName, event, details = {}) => {
    const params = new URLSearchParams({
      v: "2",
      tid: measurementId,
      cid: clean(event.clientId || "shopify"),
      en: eventName,
      _et: "1",
      dl: clean(event.context?.document?.location?.href || init?.context?.document?.location?.href || ""),
      dt: clean(event.context?.document?.title || ""),
      "ep.event_id": clean(details.eventId || event.id),
    });
    if (details.currency) params.set("cu", clean(details.currency));
    if (details.value !== undefined) params.set("epn.value", String(details.value));
    if (details.transactionId) params.set("ep.transaction_id", clean(details.transactionId));
    const { fbp, fbc } = await metaIds();
    if (fbp) params.set("ep.fbp", clean(fbp));
    if (fbc) params.set("ep.fbc", clean(fbc));
    for (const [key, value] of await hashedCustomer(details.checkout)) params.set(`ep.user_data.${key}`, value);
    (details.items || []).slice(0, 20).forEach((item, index) => {
      const fields = [];
      if (item.id) fields.push(`id${clean(item.id)}`);
      if (item.name) fields.push(`nm${clean(item.name)}`);
      if (item.price) fields.push(`pr${money(item.price)}`);
      if (item.quantity) fields.push(`qt${Number(item.quantity)}`);
      if (fields.length) params.set(`pr${index + 1}`, fields.join("~"));
    });
    // URLSearchParams writes spaces as "+", which sGTM's GA4 client keeps
    // literally ("Thank+you+for+your+order" in GA4). gtag itself sends %20, and a
    // real "+" is already escaped as %2B, so every "+" left here is a space.
    const query = params.toString().replace(/\+/g, "%20");
    await fetch(`${domain}/g/collect?${query}`, {
      method: "POST",
      mode: "no-cors",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: "",
      keepalive: true,
    });
  };

  // Cart lines (product_added_to_cart) carry the product under `merchandise`;
  // checkout line items (checkout_started ... checkout_completed) carry it under
  // `variant`. Reading only `merchandise` left every checkout event, including
  // the purchase, without items, so Meta got no content_ids for them. The id is
  // the product id, the same one the orders/paid webhook sends as content_ids.
  const lineItem = (line) => {
    const variant = line?.merchandise || line?.variant;
    const quantity = Number(line?.quantity || 1);
    const lineTotal = money(line?.finalLinePrice || line?.cost?.totalAmount);
    return {
      id: variant?.product?.id || variant?.id,
      name: variant?.product?.title || line?.title || variant?.title,
      price: money(variant?.price || line?.cost?.amountPerQuantity) || (lineTotal && quantity ? lineTotal / quantity : 0),
      quantity,
    };
  };
  const checkoutDetails = (event) => {
    const checkout = event.data?.checkout || {};
    return {
      value: money(checkout.totalPrice || checkout.subtotalPrice),
      currency: checkout.currencyCode || checkout.totalPrice?.currencyCode,
      items: (checkout.lineItems || []).map(lineItem),
      checkout,
    };
  };

  analytics.subscribe("page_viewed", (event) => send("page_view", event));
  analytics.subscribe("product_viewed", (event) => {
    const variant = event.data?.productVariant;
    return send("view_item", event, {
      value: money(variant?.price),
      currency: variant?.price?.currencyCode,
      items: [{ id: variant?.product?.id || variant?.id, name: variant?.product?.title || variant?.title, price: variant?.price, quantity: 1 }],
    });
  });
  analytics.subscribe("product_added_to_cart", (event) => {
    const line = event.data?.cartLine;
    return send("add_to_cart", event, {
      value: money(line?.cost?.totalAmount),
      currency: line?.cost?.totalAmount?.currencyCode,
      items: [lineItem(line)],
    });
  });
  analytics.subscribe("checkout_started", (event) => send("begin_checkout", event, checkoutDetails(event)));
  analytics.subscribe("checkout_shipping_info_submitted", (event) => send("add_shipping_info", event, checkoutDetails(event)));
  analytics.subscribe("payment_info_submitted", (event) => send("add_payment_info", event, checkoutDetails(event)));
  analytics.subscribe("checkout_completed", (event) => {
    const details = checkoutDetails(event);
    const orderId = String(event.data?.checkout?.order?.id || event.data?.checkout?.order?.name || event.id)
      .replace(/^gid:\/\/shopify\/Order\//, "");
    return send("purchase", event, { ...details, eventId: orderId, transactionId: orderId });
  });
});
