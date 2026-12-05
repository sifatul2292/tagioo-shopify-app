import { authenticate } from "../shopify.server";
import db from "../db.server";
import { syncShopifyBilling } from "../billing.server";

// Approvals, cancellations and plan changes reach Tagioo without waiting for
// the merchant to reopen the app or the 6-hour reconciliation.
export const action = async ({ request }) => {
  const { shop, topic } = await authenticate.webhook(request);
  const connection = await db.storeConnection.findUnique({ where: { shop } });
  if (connection) {
    await syncShopifyBilling(connection, { force: true }).catch((error) => {
      console.error(`[Tagioo] ${topic} billing sync failed for ${shop}: ${error.message}`);
    });
  }
  return new Response();
};
