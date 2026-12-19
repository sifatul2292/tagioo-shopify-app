import Index from "./app._index";

// Same loader and action as Home: every page can run every intent.
export { loader, action, headers } from "./app._index";

export default function SettingsPage() {
  return <Index view="settings" />;
}
