import { useLoaderData } from "react-router";
import { login } from "../../shopify.server";
import { loginErrorMessage } from "./error.server";
import styles from "../_index/styles.module.css";

export const loader = async ({ request }) => {
  const errors = loginErrorMessage(await login(request));

  return { errors };
};

// Plain page: since @shopify/shopify-app-react-router 2.x, AppProvider is
// embedded-only, so this fallback page no longer uses Polaris components.
export default function Auth() {
  const { errors } = useLoaderData();

  return (
    <div className={styles.index}>
      <div className={styles.content}>
        <h1 className={styles.heading}>Open Tagioo from Shopify Admin</h1>
        <p className={styles.text}>
          Install or open Tagioo Server-Side Tracking from Apps in your Shopify admin to continue.
        </p>
        {errors.shop ? (
          <p className={styles.text} role="alert">
            {errors.shop}
          </p>
        ) : null}
      </div>
    </div>
  );
}
