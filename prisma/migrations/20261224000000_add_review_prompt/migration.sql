-- When each store was shown, dismissed or used the in-app review request.
-- Its own table: StoreConnection rows are deleted when a store disconnects.
CREATE TABLE "ReviewPrompt" (
    "shop" TEXT NOT NULL PRIMARY KEY,
    "reviewPromptShownAt" DATETIME,
    "reviewPromptDismissedAt" DATETIME,
    "reviewPromptClickedAt" DATETIME
);
