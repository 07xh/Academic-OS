import {
  AuthCenterConfigurationError,
  createAuthCenter
} from "../../../../lib/academic-auth-center.mjs";

const json = (body, status = 503) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store, private",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  }
});

/**
 * Cloudflare Pages catch-all route for Better Auth's /api/auth/* endpoints.
 * Disabled unless AUTH_CENTER_ENABLED=true is explicitly configured.
 */
export async function onRequest(context) {
  if (context.env?.AUTH_CENTER_ENABLED !== "true") {
    return json({ error: "auth_center_disabled" }, 503);
  }

  try {
    const waitUntil = typeof context.waitUntil === "function"
      ? promise => context.waitUntil(promise)
      : undefined;
    const auth = createAuthCenter(context.env, { waitUntil });
    return await auth.handler(context.request);
  } catch (error) {
    const code = error instanceof AuthCenterConfigurationError
      ? error.code
      : "auth_center_initialization_failed";
    // Configuration errors are intentionally generic; no secrets or payloads are logged.
    console.error("[auth-center] request unavailable", code);
    return json({ error: "auth_center_unavailable" }, 503);
  }
}
