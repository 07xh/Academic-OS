import { createAuthCenter } from "./academic-auth-center.mjs";

const DENIED = Object.freeze({ ok: false, status: 401, error: "unauthorized" });
const UNAVAILABLE = Object.freeze({ ok: false, status: 503, error: "auth_not_configured" });

/**
 * Resolve the business user exclusively from a verified Better Auth session.
 * Request-supplied user IDs, emails and school-platform identities are ignored.
 */
export async function verifyBetterAuthSession(request, env) {
  if (env?.AUTH_CENTER_ENABLED !== "true" ||
      !env?.ACADEMIC_DB?.prepare ||
      !env?.ACADEMIC_DB?.batch ||
      !env?.ACADEMIC_DB?.exec) {
    return UNAVAILABLE;
  }

  let auth;
  try {
    auth = createAuthCenter(env);
  } catch {
    return UNAVAILABLE;
  }

  let resolved;
  try {
    resolved = await auth.api.getSession({ headers: request.headers });
  } catch {
    return UNAVAILABLE;
  }

  const userId = resolved?.user?.id;
  if (typeof userId !== "string" || !userId ||
      resolved.user.emailVerified !== true) {
    return DENIED;
  }

  try {
    // Normal reads do not write the business-user projection. Repair only
    // if a prior account creation was interrupted; the unique key handles races.
    const lookup = () => env.ACADEMIC_DB.prepare(
      "SELECT id FROM academic_users WHERE id = ? LIMIT 1"
    ).bind(userId).first();
    let row = await lookup();
    if (!row) {
      await env.ACADEMIC_DB.prepare(
        "INSERT OR IGNORE INTO academic_users(id, created_at) VALUES(?, ?)"
      ).bind(userId, new Date().toISOString()).run();
      row = await lookup();
    }
    if (!row || row.id !== userId) return UNAVAILABLE;
  } catch {
    return UNAVAILABLE;
  }

  return {
    ok: true,
    userId,
    expiresAt: resolved.session?.expiresAt instanceof Date
      ? resolved.session.expiresAt.toISOString()
      : undefined
  };
}
