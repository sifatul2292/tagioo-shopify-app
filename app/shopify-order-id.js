export function shopifyOrderId(order = {}) {
  const value = String(order.id || order.admin_graphql_api_id || "");
  return value.replace(/^gid:\/\/shopify\/Order\//, "");
}

// TikTok click id from the order's landing page ("/products/x?ttclid=..."), so
// the order webhook can carry it to the server container like the pixel does.
export function shopifyOrderTtclid(order = {}) {
  try {
    return (new URL(String(order.landing_site || ""), "https://shop.invalid").searchParams.get("ttclid") || "").slice(0, 500);
  } catch {
    return "";
  }
}
