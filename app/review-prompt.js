// The in-app review request. Shopify App Store requirement 1.3.1: neutral
// wording, the same request for every store, no star filter in front of the
// App Store and nothing offered in return. Keep it that way: never make this
// depend on how happy a store seems to be.
export const REVIEW_URL = "https://apps.shopify.com/tagioo-tracking#modal-show=WriteReviewModal";
export const SUPPORT_URL = "mailto:hello@tagioo.com";
export const REVIEW_SNOOZE_MS = 90 * 24 * 60 * 60_000;

// Whether this store may be asked now, from its own ReviewPrompt row. The
// activation triggers are checked separately, in Tagioo.
export function reviewPromptAllowed(record, now = Date.now()) {
  if (record?.reviewPromptClickedAt) return false;
  if (!record?.reviewPromptDismissedAt) return true;
  return now - new Date(record.reviewPromptDismissedAt).getTime() >= REVIEW_SNOOZE_MS;
}
