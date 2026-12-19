// Stay on Polaris 1.x. @shopify/shopify-app-react-router 4.x loads Polaris 2
// (the new Admin theme) by default, which would restyle every app page.
// shopifyApp (server preload header) and AppProvider (script tag) must use
// the same URL, so both read it from here.
export const POLARIS_URL = "https://cdn.shopify.com/shopifycloud/polaris-1.js";
