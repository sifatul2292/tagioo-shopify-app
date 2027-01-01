import { authenticate } from "../shopify.server";
import db from "../db.server";
import { syncShopifyBilling, syncStoreBilling } from "../billing.server";

// Approvals, cancellations and plan changes reach Tagioo without waiting for
// the merchant to reopen the app or the 6-hour reconciliation.
export const action = async ({ request }) => {
  const { shop, topic, admin } = await authenticate.webhook(request);
  const connection = await db.storeConnection.findUnique({ where: { shop } });
  if (connection) {
    await syncShopifyBilling(connection, { force: true }).catch((error) => {
      console.error(`[Tagioo] ${topic} billing sync failed for ${shop}: ${error.message}`);
    });
  } else if (admin) {
    // Plan chosen before connecting. Nothing re-checks these stores later, so a
    // failure is returned to Shopify, which sends the webhook again. After an
    // uninstall there is no admin session; the uninstall job ends the plan.
    try {
      await syncStoreBilling({ shop, admin });
    } catch (error) {
      console.error(`[Tagioo] ${topic} store billing sync failed for ${shop}: ${error.message}`);
      if (!(error.status >= 400 && error.status < 500)) return new Response(null, { status: 503 });
    }
  }
  return new Response();
};
