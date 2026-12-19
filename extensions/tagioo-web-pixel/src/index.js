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

// TikTok matches the phone hashed in E.164 form (+ and digits), Meta without
// the +, so the hit carries both. A leading 00 becomes +.
function phoneE164(value) {
  const raw = String(value ?? "").trim();
  let digits = raw.replace(/\D/g, "");
  if (!raw.startsWith("+") && digits.startsWith("00")) digits = digits.slice(2);
  return digits ? `+${digits}` : "";
}

// Fields normalized the way Meta matches them (lowercase; phone digits with
// country code; city without spaces or punctuation; US zip 5 digits). Names
// follow the GA4 user_data keys the Tagioo Meta CAPI tag reads; phone_e164 is
// for the Tagioo TikTok Events API tag.
function customerFields(checkout, customer) {
  const address = checkout?.billingAddress || checkout?.shippingAddress || {};
  const country = lower(address.countryCode);
  let zip = lower(address.zip).replace(/[\s-]/g, "");
  if (country === "us") zip = zip.slice(0, 5);
  const phone = checkout?.phone || address.phone || customer?.phone || "";
  return {
    email_address: lower(checkout?.email || customer?.email),
    phone_number: String(phone).replace(/\D/g, ""),
    phone_e164: phoneE164(phone),
    first_name: lower(address.firstName || customer?.firstName),
    last_name: lower(address.lastName || customer?.lastName),
    city: lower(address.city).replace(/[^\p{L}\p{N}]/gu, ""),
    region: lower(address.provinceCode),
    postal_code: zip,
    country,
  };
}

// "gclid.ABC" stored by the pixel -> page URL with gclid=ABC, unless the URL
// already carries a Google click id.
function withClickId(location, stored) {
  const at = stored.indexOf(".");
  const key = stored.slice(0, at);
  const value = stored.slice(at + 1);
  if (!location || !key || !value || /[?&](gclid|gbraid|wbraid)=/.test(location)) return location;
  const [base, hash = ""] = location.split("#");
  const joined = `${base}${base.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`;
  return hash ? `${joined}#${hash}` : joined;
}

// GA4's own first-party cookies, set on the store's domain by the Google tag
// of the web GTM embed: _ga holds the client id ("GA1.1.<id>"), _ga_<stream>
// the current session ("GS2.1.s<id>$o<count>$..." or the older
// "GS1.1.<id>.<count>...."). Checkout hits reuse them, so GA4 keeps the
// purchase in the shopper's own session (and its ad source).
function gaClientId(cookie) {
  const parts = String(cookie || "").split(".");
  return /^GA\d$/.test(parts[0]) && parts.length >= 4 ? parts.slice(2).join(".") : "";
}

// A session older than GA4's 30-minute timeout is over, so it is not reused.
function gaSession(cookie, now = Date.now()) {
  const text = String(cookie || "");
  let sid = "";
  let sct = "";
  let last = "";
  if (text.startsWith("GS2.")) {
    const fields = text.split(".").slice(2).join(".");
    sid = (fields.match(/(?:^|\$)s(\d+)/) || [])[1] || "";
    sct = (fields.match(/\$o(\d+)/) || [])[1] || "";
    last = (fields.match(/\$t(\d+)/) || [])[1] || "";
  } else if (text.startsWith("GS1.")) {
    const parts = text.split(".");
    sid = /^\d+$/.test(parts[2] || "") ? parts[2] : "";
    sct = /^\d+$/.test(parts[3] || "") ? parts[3] : "";
    last = /^\d+$/.test(parts[5] || "") ? parts[5] : "";
  }
  if (!sid || (last && now / 1000 - Number(last) > 30 * 60)) return { sid: "", sct: "" };
  return { sid, sct };
}

register(({ analytics, settings, init, browser }) => {
  const domain = String(settings.trackingDomain || "").replace(/\/$/, "");
  const measurementId = String(settings.measurementId || "");
  if (!domain || !measurementId) return;

  // Shopify stores run no Meta browser pixel, so nothing creates _fbp/_fbc and
  // server events matched on IP and user agent only. Create them first-party
  // the way fbevents.js does (and keep any it already set) and send them with
  // every hit, together with the stored ad click ids. Done once per page.
  let clickIdsPromise;
  const clickIds = () => (clickIdsPromise ||= (async () => {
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
      let query;
      try {
        query = new URL(init?.context?.document?.location?.href || "").searchParams;
      } catch {
        query = new URLSearchParams("");
      }
      const fbclid = query.get("fbclid") || "";
      if (fbclid && fbc.split(".").slice(3).join(".") !== fbclid) {
        fbc = `fb.1.${now}.${fbclid}`;
        await cookie.set(`_fbc=${fbc}${attributes}`);
      }
      // Google Ads click (gclid, or gbraid/wbraid from iOS) and TikTok click
      // (ttclid): only on the landing page URL, and the server container's
      // cookies never reach this sandbox, so keep them first-party here.
      let googleClick = String((await cookie.get("tagioo_gclid")) || "");
      const googleKey = ["gclid", "gbraid", "wbraid"].find((key) => query.get(key));
      if (googleKey) {
        googleClick = `${googleKey}.${query.get(googleKey)}`;
        await cookie.set(`tagioo_gclid=${googleClick}${attributes}`);
      }
      let ttclid = String((await cookie.get("tagioo_ttclid")) || "");
      if (query.get("ttclid")) {
        ttclid = query.get("ttclid");
        await cookie.set(`tagioo_ttclid=${ttclid}${attributes}`);
      }
      const ttp = String((await cookie.get("_ttp")) || "");
      // One visitor id shared with the Tagioo web GTM embed (same cookie), so
      // storefront and checkout events carry the same external_id.
      let visitor = String((await cookie.get("tagioo_vid")) || "");
      const storedVisitor = Boolean(visitor);
      try { visitor = decodeURIComponent(visitor); } catch { /* keep as is */ }
      if (!visitor) visitor = String((await cookie.get("_shopify_y")) || "");
      const gaClient = gaClientId(await cookie.get("_ga"));
      const { sid, sct } = gaSession(await cookie.get(`_ga_${measurementId.replace(/^G-/, "")}`));
      return { fbp, fbc, googleClick, ttclid, ttp, visitor, storedVisitor, gaClient, sid, sct };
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
    const ids = await clickIds();
    const { fbp, fbc, googleClick, ttclid, ttp, visitor, gaClient, sid, sct } = ids;
    // Same GA4 client and session as the storefront's Google tag, when it ran.
    if (gaClient) params.set("cid", clean(gaClient));
    if (sid) {
      params.set("sid", clean(sid));
      if (sct) params.set("sct", clean(sct));
      params.set("seg", "1");
    }
    // external_id for Meta/TikTok matching: the visitor id shared with the
    // Tagioo web GTM embed (tagioo_vid), so every event of a shopper carries one id. The server container hashes it. Checkout hits
    // carry no cookies from the tracking domain, so without this they had none.
    const externalId = clean(visitor || event.clientId || "");
    if (externalId) params.set("ep.user_data.external_id", externalId);
    if (externalId && !ids.storedVisitor && browser?.cookie) {
      ids.storedVisitor = true;
      ids.visitor = externalId;
      try {
        await browser.cookie.set(`tagioo_vid=${encodeURIComponent(externalId)}; max-age=34560000; path=/; SameSite=Lax; Secure`);
      } catch { /* cookies unavailable */ }
    }
    if (fbp) params.set("ep.fbp", clean(fbp));
    if (fbc) params.set("ep.fbc", clean(fbc));
    if (ttclid) params.set("ep.ttclid", clean(ttclid));
    if (ttp) params.set("ep.ttp", clean(ttp));
    // The server Google Ads conversion tag takes the click id from the page URL
    // (it cannot read the browser's cookies), so the purchase page URL carries
    // the stored gclid/gbraid/wbraid. Only on the conversion, so GA4 page
    // reports keep clean URLs.
    if (eventName === "purchase" && googleClick) params.set("dl", withClickId(params.get("dl"), googleClick));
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
    const request = {
      method: "POST",
      mode: "no-cors",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: "",
      keepalive: true,
    };
    // The pixel runs on the store's own domain, so the tracking domain is the
    // same site: credentials send the server container's first-party FPID
    // cookie (GA4 client id) the storefront hits already carry, and keep the
    // one it sets. Without it, checkout hits became a separate GA4 user. A
    // sandbox that refuses the option still gets the hit the old way.
    try {
      await fetch(`${domain}/g/collect?${query}`, { ...request, credentials: "include" });
    } catch {
      await fetch(`${domain}/g/collect?${query}`, request);
    }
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

  // With the optional web GTM container (Tagioo web GTM theme app embed),
  // storefront pages send page_view, view_item and add_to_cart through web GTM,
  // so the pixel keeps only checkout pages and checkout events; otherwise they
  // count twice. The embed marks each storefront page it runs on with a
  // short-lived tagioo_wgtm cookie. Checking that (not a saved setting) means a
  // store that saved a GTM ID but never turned the embed on loses nothing.
  const webGtmActive = async () => {
    try {
      return String((await browser?.cookie?.get("tagioo_wgtm")) || "") === "1";
    } catch {
      return false;
    }
  };
  const onCheckout = (event) => {
    const href = String(event.context?.document?.location?.href || init?.context?.document?.location?.href || "");
    return /\/checkouts?\/|\/orders\/|\/thank[-_]you/i.test(href);
  };
  analytics.subscribe("page_viewed", async (event) => {
    if (!onCheckout(event) && await webGtmActive()) return undefined;
    return send("page_view", event);
  });
  analytics.subscribe("product_viewed", async (event) => {
    if (await webGtmActive()) return undefined;
    const variant = event.data?.productVariant;
    return send("view_item", event, {
      value: money(variant?.price),
      currency: variant?.price?.currencyCode,
      items: [{ id: variant?.product?.id || variant?.id, name: variant?.product?.title || variant?.title, price: variant?.price, quantity: 1 }],
    });
  });
  analytics.subscribe("product_added_to_cart", async (event) => {
    if (await webGtmActive()) return undefined;
    const line = event.data?.cartLine;
    return send("add_to_cart", event, {
      value: money(line?.cost?.totalAmount),
      currency: line?.cost?.totalAmount?.currencyCode,
      items: [lineItem(line)],
    });
  });
  // Shopify fires payment_info_submitted and checkout_shipping_info_submitted
  // on every submit. A buyer who clicks Pay now, hits an error, fixes a field
  // and clicks again makes a second event with its own id, and Meta does not
  // deduplicate two server events, so AddPaymentInfo counted twice. Each step
  // goes out once per checkout token; sessionStorage keeps that across a
  // checkout reload. A checkout without a token is sent as before.
  const sentSteps = new Set();
  const firstForCheckout = async (eventName, event) => {
    const token = String(event.data?.checkout?.token || "");
    if (!token) return true;
    const key = `tagioo_${eventName}_${token}`;
    if (sentSteps.has(key)) return false;
    sentSteps.add(key);
    try {
      const storage = browser?.sessionStorage;
      if (storage) {
        if (await storage.getItem(key)) return false;
        await storage.setItem(key, "1");
      }
    } catch { /* storage unavailable: this page's guard only */ }
    return true;
  };
  const sendCheckoutStep = async (eventName, event) => {
    if (!await firstForCheckout(eventName, event)) return undefined;
    return send(eventName, event, checkoutDetails(event));
  };
  analytics.subscribe("checkout_started", (event) => send("begin_checkout", event, checkoutDetails(event)));
  analytics.subscribe("checkout_shipping_info_submitted", (event) => sendCheckoutStep("add_shipping_info", event));
  analytics.subscribe("payment_info_submitted", (event) => sendCheckoutStep("add_payment_info", event));
  analytics.subscribe("checkout_completed", (event) => {
    const details = checkoutDetails(event);
    const orderId = String(event.data?.checkout?.order?.id || event.data?.checkout?.order?.name || event.id)
      .replace(/^gid:\/\/shopify\/Order\//, "");
    return send("purchase", event, { ...details, eventId: orderId, transactionId: orderId });
  });
});
