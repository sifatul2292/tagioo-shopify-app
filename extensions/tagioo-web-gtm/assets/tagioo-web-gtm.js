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
  function readCookie(name) {
    try {
      var match = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
      return match ? decodeURIComponent(match[1]) : "";
    } catch (error) {
      return "";
    }
  }
  // One visitor id shared with the Tagioo app pixel (it reads and writes the
  // same first-party cookie on checkout), so storefront and checkout events
  // carry the same external_id. Shopify's own _shopify_y is no longer readable
  // by scripts on most stores, so it is only a starting value.
  var VISITOR_COOKIE = "tagioo_vid";
  var visitorId = "";
  function visitor() {
    if (visitorId) return visitorId;
    visitorId = readCookie(VISITOR_COOKIE) || readCookie("_shopify_y") || eventId();
    try {
      document.cookie = VISITOR_COOKIE + "=" + encodeURIComponent(visitorId) + "; max-age=34560000; path=/; SameSite=Lax" + (window.location.protocol === "https:" ? "; Secure" : "");
    } catch (error) { /* cookies blocked */ }
    return visitorId;
  }
  // Who the shopper is, for Meta/TikTok matching (the server container hashes
  // every field before it leaves). A logged-in customer adds their own details, like
  // Stape's dataLayer does. Personal details only with marketing consent (or
  // when the store collects no consent).
  function userData() {
    var data = {};
    var id = visitor();
    if (id) data.external_id = id;
    var consent = consentState();
    var customer = cfg.customer;
    if (customer && (!consent || consent.ad_user_data === "granted")) {
      if (customer.email) data.email_address = String(customer.email);
      if (customer.phone) data.phone_number = String(customer.phone);
      if (customer.firstName) data.first_name = String(customer.firstName);
      if (customer.lastName) data.last_name = String(customer.lastName);
      if (customer.city) data.city = String(customer.city);
      if (customer.region) data.region = String(customer.region);
      if (customer.zip) data.postal_code = String(customer.zip);
      if (customer.country) data.country = String(customer.country);
    }
    return data;
  }
  // Same shape as the Tagioo Shopify custom pixel, which the Shopify web
  // container template is built for (page_view custom event, page fields).
  function push(event, ecommerce) {
    var row = { event: event, event_id: eventId(), page_location: String(window.location.href || ""), page_title: String(document.title || ""), user_data: userData() };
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
  // Cart quantity changes (/cart/change, /cart/update) answer with the whole
  // cart; comparing it with the cart this page started with finds removed lines.
  var CART_CHANGE = /\/cart\/(change|update)(\.js)?(\?|$)/;
  function isCartChange(url) {
    try { return CART_CHANGE.test(new URL(String(url), window.location.href).pathname + "?"); } catch (error) { return false; }
  }
  function lineItem(line, quantity) {
    return {
      item_id: String(line.id),
      item_name: String(line.title || ""),
      item_variant: String(line.variantId || ""),
      item_brand: String(line.brand || ""),
      item_category: String(line.category || ""),
      price: num(line.price),
      quantity: quantity,
    };
  }
  var cartSnapshot = {};
  (cfg.cart || []).forEach(function (line) { if (line && line.variantId) cartSnapshot[String(line.variantId)] = line; });
  function afterCartChange(body) {
    if (!body || !body.items) return;
    var next = {};
    body.items.forEach(function (row) {
      next[String(row.variant_id)] = {
        id: row.product_id, variantId: row.variant_id, title: row.product_title || row.title,
        price: num(row.final_price != null ? row.final_price : row.price) / 100,
        quantity: num(row.quantity), brand: row.vendor, category: row.product_type,
      };
    });
    var removed = [];
    Object.keys(cartSnapshot).forEach(function (variant) {
      var before = cartSnapshot[variant];
      var drop = num(before.quantity) - (next[variant] ? num(next[variant].quantity) : 0);
      if (drop > 0) removed.push(lineItem(before, drop));
    });
    cartSnapshot = next;
    if (!removed.length) return;
    var value = 0;
    for (var i = 0; i < removed.length; i++) value += removed[i].price * removed[i].quantity;
    push("remove_from_cart", { currency: currency, value: Math.round(value * 100) / 100, items: removed });
  }
  function afterCartAdd(items) {
    items.forEach(function (item) {
      var key = String(item.item_variant || "");
      if (!key) return;
      var line = cartSnapshot[key] || { id: item.item_id, variantId: item.item_variant, title: item.item_name, price: item.price, quantity: 0, brand: item.item_brand, category: item.item_category };
      line.quantity = num(line.quantity) + item.quantity;
      cartSnapshot[key] = line;
    });
  }

  function watchCart() {
    if (typeof window.fetch === "function") {
      var originalFetch = window.fetch;
      window.fetch = function (input) {
        var url = input && typeof input === "object" && "url" in input ? input.url : input;
        var result = originalFetch.apply(this, arguments);
        var adding = isCartAdd(url);
        if (adding || isCartChange(url)) {
          result.then(function (response) {
            if (!response || !response.ok) return;
            response.clone().json().then(function (body) {
              if (!adding) return afterCartChange(body);
              var items = cartItems(body);
              pushAddToCart(items);
              afterCartAdd(items);
            }, function () {});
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
        this.tagiooCartChange = isCartChange(url);
        return open.apply(this, arguments);
      };
      window.XMLHttpRequest.prototype.send = function () {
        var xhr = this;
        if (xhr.tagiooCartAdd || xhr.tagiooCartChange) {
          xhr.addEventListener("load", function () {
            if (xhr.status < 200 || xhr.status >= 300) return;
            try {
              var body = JSON.parse(xhr.responseText);
              if (xhr.tagiooCartChange) return afterCartChange(body);
              var items = cartItems(body);
              pushAddToCart(items);
              afterCartAdd(items);
            } catch (error) { /* not JSON */ }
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

    // The Google tag ignores the server URL and send_page_view in the GTM
    // config tag (Google drops "duplicate" config calls), so its own hits
    // (an automatic page_view, scroll, form, user_engagement) went straight to
    // google-analytics.com: a second page_view per page and a second GA4 user,
    // because sGTM gives its hits a different client ID. Page-wide settings set
    // before GTM loads are honored: every hit goes to the server container and
    // only Tagioo's own page_view (event ID, user data) is sent.
    var pageSettings = { send_page_view: false };
    if (loaderHost) pageSettings.server_container_url = "https://" + loaderHost;
    gtag("set", pageSettings);

    dl.push({ "gtm.start": Date.now(), event: "gtm.js" });
    loadGtm();
    push("page_view");

    if (cfg.list && cfg.list.items && cfg.list.items.length) {
      push("view_item_list", {
        currency: currency,
        item_list_id: String(cfg.list.id || ""),
        item_list_name: String(cfg.list.name || ""),
        items: cfg.list.items.map(function (item, index) {
          var row = lineItem(item, 1);
          row.index = index;
          row.item_list_name = String(cfg.list.name || "");
          return row;
        }),
      });
    }
    if (cfg.pageType === "search" && cfg.searchTerm) push("search", { search_term: String(cfg.searchTerm) });
    if (cfg.pageType === "cart" && cfg.cart && cfg.cart.length) {
      var cartValue = 0;
      var cartLines = cfg.cart.map(function (line) {
        cartValue += num(line.price) * num(line.quantity);
        return lineItem(line, num(line.quantity) || 1);
      });
      push("view_cart", { currency: currency, value: Math.round(cartValue * 100) / 100, items: cartLines });
    }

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
