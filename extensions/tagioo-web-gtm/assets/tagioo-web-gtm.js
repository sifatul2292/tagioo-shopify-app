/* Tagioo web GTM for Shopify storefront pages (theme app embed).
 * Loads the merchant's web GTM container and pushes GA4 ecommerce events
 * (view_item, add_to_cart) with an event_id, the shape the Tagioo web
 * container template reads. Item ids are Shopify product ids, the same ids the
 * app pixel and the paid-order webhook send, so catalog matching stays aligned.
 * Checkout and purchase are not here: Shopify runs no theme code on checkout,
 * and the Tagioo app pixel sends those events straight to the server container.
 */
(function (window, document) {
  var cfg = window.tagiooShopify || {};
  var gtmId = String(cfg.gtmId || "").toUpperCase();
  if (!/^GTM-[A-Z0-9]{4,12}$/.test(gtmId) || window.tagiooWebGtmLoaded) return;
  window.tagiooWebGtmLoaded = true;
  // Tells the Tagioo app pixel this page's storefront events go through web
  // GTM, so it does not send them too. Short-lived and refreshed on every
  // storefront page: if the embed is turned off, the pixel takes over again
  // within 30 minutes at most.
  try {
    document.cookie = "tagioo_wgtm=1; max-age=1800; path=/; SameSite=Lax" + (window.location.protocol === "https:" ? "; Secure" : "");
  } catch (error) { /* cookies blocked */ }

  var dl = (window.dataLayer = window.dataLayer || []);
  var currency = String(cfg.currency || "").toUpperCase();
  function gtag() { dl.push(arguments); }
  function eventId() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return "tagioo-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);
  }
  // Same shape as the Tagioo Shopify custom pixel, which the Shopify web
  // container template is built for (page_view custom event, page fields).
  function push(event, ecommerce) {
    var row = { event: event, event_id: eventId(), page_location: String(window.location.href || ""), page_title: String(document.title || "") };
    if (ecommerce) {
      dl.push({ ecommerce: null });
      row.ecommerce = ecommerce;
    }
    dl.push(row);
  }
  function num(value) {
    var n = Number(value);
    return isFinite(n) ? n : 0;
  }

  // Consent Mode from Shopify's Customer Privacy API (the store's own cookie
  // banner). Set before GTM loads so tags start with the visitor's choice.
  function consentState() {
    var privacy = window.Shopify && window.Shopify.customerPrivacy;
    if (!privacy || typeof privacy.analyticsProcessingAllowed !== "function") return null;
    var analytics = privacy.analyticsProcessingAllowed() ? "granted" : "denied";
    var marketing = privacy.marketingAllowed() ? "granted" : "denied";
    return { analytics_storage: analytics, ad_storage: marketing, ad_user_data: marketing, ad_personalization: marketing };
  }
  function withConsentApi(done) {
    var finished = false;
    function finish() { if (!finished) { finished = true; done(); } }
    if (consentState() || !(window.Shopify && typeof window.Shopify.loadFeatures === "function")) return finish();
    setTimeout(finish, 1000);
    try {
      window.Shopify.loadFeatures([{ name: "consent-tracking-api", version: "0.1" }], finish);
    } catch (error) {
      finish();
    }
  }

  // Cart API responses: one line item (/cart/add.js with id) or { items: [...] }.
  function cartItems(body) {
    var rows = body && body.items ? body.items : body && (body.variant_id || body.product_id) ? [body] : [];
    return rows.map(function (row) {
      return {
        item_id: String(row.product_id || row.id || ""),
        item_name: String(row.product_title || row.title || ""),
        item_variant: String(row.variant_id || ""),
        item_brand: String(row.vendor || ""),
        item_category: String(row.product_type || ""),
        price: num(row.final_price != null ? row.final_price : row.price) / 100,
        quantity: num(row.quantity) || 1,
      };
    }).filter(function (item) { return item.item_id; });
  }
  function pushAddToCart(items) {
    if (!items.length) return;
    var value = 0;
    for (var i = 0; i < items.length; i++) value += items[i].price * items[i].quantity;
    push("add_to_cart", { currency: currency, value: Math.round(value * 100) / 100, items: items });
  }
  var CART_ADD = /\/cart\/add(\.js)?(\?|$)/;
  function isCartAdd(url) {
    try { return CART_ADD.test(new URL(String(url), window.location.href).pathname + "?"); } catch (error) { return false; }
  }

  function watchCart() {
    if (typeof window.fetch === "function") {
      var originalFetch = window.fetch;
      window.fetch = function (input) {
        var url = input && typeof input === "object" && "url" in input ? input.url : input;
        var result = originalFetch.apply(this, arguments);
        if (isCartAdd(url)) {
          result.then(function (response) {
            if (!response || !response.ok) return;
            response.clone().json().then(function (body) { pushAddToCart(cartItems(body)); }, function () {});
          }, function () {});
        }
        return result;
      };
    }
    if (window.XMLHttpRequest) {
      var open = window.XMLHttpRequest.prototype.open;
      var send = window.XMLHttpRequest.prototype.send;
      window.XMLHttpRequest.prototype.open = function (method, url) {
        this.tagiooCartAdd = isCartAdd(url);
        return open.apply(this, arguments);
      };
      window.XMLHttpRequest.prototype.send = function () {
        var xhr = this;
        if (xhr.tagiooCartAdd) {
          xhr.addEventListener("load", function () {
            if (xhr.status < 200 || xhr.status >= 300) return;
            try { pushAddToCart(cartItems(JSON.parse(xhr.responseText))); } catch (error) { /* not JSON */ }
          });
        }
        return send.apply(this, arguments);
      };
    }
    // Themes without JavaScript cart: the form posts and the page navigates.
    // Theme scripts that handle the form call preventDefault first, and their
    // fetch is caught above, so only count submits nobody intercepted.
    window.addEventListener("submit", function (event) {
      var form = event.target;
      if (event.defaultPrevented || !form || !isCartAdd(form.action || "")) return;
      var product = cfg.product;
      if (!product) return;
      var quantityField = form.querySelector && form.querySelector('[name="quantity"]');
      var variantField = form.querySelector && form.querySelector('[name="id"]');
      pushAddToCart([{
        item_id: String(product.id),
        item_name: String(product.title || ""),
        item_variant: String((variantField && variantField.value) || product.variantId || ""),
        item_brand: String(product.brand || ""),
        item_category: String(product.category || ""),
        price: num(product.price),
        quantity: num(quantityField && quantityField.value) || 1,
      }]);
    });
  }

  // gtm.js comes through the store's Tagioo tracking domain when the app has
  // saved it: Google's scripts then load first-party (ad blockers) and GA4
  // sends its hits only to the server container. If that fails to load,
  // Google's own URL is the fallback.
  var loaderHost = String(cfg.loaderHost || "").toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(loaderHost)) loaderHost = "";
  function loadGtm(fallback) {
    var script = document.createElement("script");
    script.async = true;
    script.src = (loaderHost && !fallback ? "https://" + loaderHost + "/tagioo-loader" : "https://www.googletagmanager.com")
      + "/gtm.js?id=" + encodeURIComponent(gtmId);
    if (loaderHost && !fallback) script.onerror = function () { loadGtm(true); };
    (document.head || document.documentElement).appendChild(script);
  }

  withConsentApi(function () {
    var consent = consentState();
    if (consent) gtag("consent", "default", consent);
    document.addEventListener("visitorConsentCollected", function () {
      var update = consentState();
      if (update) gtag("consent", "update", update);
    });

    dl.push({ "gtm.start": Date.now(), event: "gtm.js" });
    loadGtm();
    push("page_view");

    if (cfg.product) {
      var product = cfg.product;
      push("view_item", {
        currency: currency,
        value: num(product.price),
        items: [{
          item_id: String(product.id),
          item_name: String(product.title || ""),
          item_variant: String(product.variantId || ""),
          item_brand: String(product.brand || ""),
          item_category: String(product.category || ""),
          price: num(product.price),
          quantity: 1,
        }],
      });
    }
  });
  watchCart();
})(window, document);
