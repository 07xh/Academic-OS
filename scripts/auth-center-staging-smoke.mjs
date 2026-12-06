// Read-only smoke check for the isolated Cloudflare Pages Auth Center preview.
// Never signs up users, sends email, reads user rows, or changes production config.
const raw = process.env.AUTH_CENTER_STAGING_URL;
if (!raw) throw new Error("staging_url_missing");

const url = new URL(raw);
const hostLabels = url.hostname.toLowerCase().split(".");
const isStagingHost = hostLabels.includes("auth-staging") || hostLabels.includes("staging");
if (url.protocol !== "https:" || url.username || url.password ||
    url.pathname !== "/" || url.search || url.hash ||
    !isStagingHost ||
    url.hostname === "dorm-os-dk9.pages.dev" ||
    url.hostname === "dorm-os.pages.dev") {
  throw new Error("refuse_non_staging_origin");
}

async function request(path) {
  const response = await fetch(new URL(path, url.origin), {
    method: "GET",
    redirect: "manual",
    cache: "no-store",
    headers: { accept: "application/json, text/html;q=0.9" },
    signal: AbortSignal.timeout(20000)
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error("unexpected_staging_redirect_" + path.replace(/[^a-z0-9/_-]/gi, ""));
  }
  return response;
}

for (const path of ["/account/", "/reset-password/"]) {
  const response = await request(path);
  if (response.status !== 200) throw new Error("staging_page_unavailable_" + response.status);
  const html = await response.text();
  if (!html.includes("校序") || !html.includes("/api/auth/")) {
    throw new Error("staging_page_content_mismatch");
  }
}

const sessionResponse = await request("/api/auth/get-session");
if (sessionResponse.status !== 200) {
  throw new Error("better_auth_session_endpoint_unavailable_" + sessionResponse.status);
}
let sessionPayload;
try {
  sessionPayload = await sessionResponse.json();
} catch {
  throw new Error("better_auth_session_response_invalid");
}
if (sessionPayload?.user?.id || sessionPayload?.session?.id) {
  throw new Error("staging_smoke_expected_anonymous_session");
}

const authStatus = await request("/api/v1/auth/me");
if (authStatus.status !== 401) {
  throw new Error("better_auth_mode_not_active_or_session_boundary_failed_" + authStatus.status);
}
const authPayload = await authStatus.json().catch(() => ({}));
if (authPayload?.provider !== "better_auth" || authPayload?.authenticated !== false) {
  throw new Error("better_auth_mode_not_confirmed");
}
if (!/no-store/i.test(authStatus.headers.get("cache-control") || "")) {
  throw new Error("private_auth_status_cache_policy_missing");
}

// A deliberately nonexistent reserved-domain account probes Origin/trusted-origin
// handling without creating a user or sending an email.
const originProbe = await fetch(new URL("/api/auth/sign-in/email", url.origin), {
  method: "POST",
  redirect: "manual",
  cache: "no-store",
  headers: {
    origin: url.origin,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    accept: "application/json"
  },
  body: JSON.stringify({
    email: "auth-center-smoke@invalid.example",
    password: "synthetic-only-never-used-for-an-account"
  }),
  signal: AbortSignal.timeout(20000)
});
if (originProbe.status !== 401) {
  throw new Error("better_auth_origin_or_signin_probe_failed_" + originProbe.status);
}

console.log("Auth Center staging smoke passed: HTTPS staging host, account pages, Better Auth endpoint, anonymous session boundary, trusted same-origin request and private no-store response verified.");
