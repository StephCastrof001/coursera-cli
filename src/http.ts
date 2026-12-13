/**
 * HTTP client. It knows how to authenticate and fetch — it knows no routes.
 *
 * Recon gotcha #1: without `Accept: application/json` Coursera negotiates
 * content and serves the SPA's HTML with status 200.
 */
import { BASE_URL, USER_AGENT } from "./constants.ts";
import { fail } from "./errors.ts";

export interface Client {
  getJson<T>(target: string): Promise<T>;
  getText(target: string): Promise<string>;
  getBytes(target: string): Promise<Uint8Array>;
}

/**
 * Recon gotcha #2: several content endpoints (onDemandSupplements, and the
 * learner material routes) reject a CAUTH-only request with 403 even for a
 * course the account is entitled to. Coursera expects a CSRF double-submit:
 * the same token in the `csrf3-token` cookie AND the `X-CSRF3-Token` header.
 * Without it the 403 looked like a dead session and sent us to re-login when
 * the session was fine. Any opaque token works as long as cookie === header.
 */
function csrfToken(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function buildHeaders(cauth: string, csrf: string): Record<string, string> {
  return {
    accept: "application/json, text/plain, */*",
    "x-requested-with": "XMLHttpRequest",
    "x-csrf3-token": csrf,
    referer: `${BASE_URL}/`,
    "user-agent": USER_AGENT,
    cookie: `CAUTH=${cauth}; csrf3-token=${csrf}`,
  };
}

/** Relative paths (subtitle assets, for one) need the host prepended. */
function absolute(target: string): string {
  return target.startsWith("http") ? target : BASE_URL + target;
}

async function request(target: string, cauth: string, csrf: string, timeoutMs: number): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(absolute(target), {
      headers: buildHeaders(cauth, csrf),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    fail("NETWORK", cause);
  }
  // 401 is a dead session; 403 is a live session without access to this
  // resource (wrong account entitlement, or a missing CSRF token on a
  // request that reached here anyway). Mapping both to SESSION_EXPIRED sent
  // users to re-login when the cookie was fine — see recon gotcha #2.
  if (res.status === 401) fail("SESSION_EXPIRED", target);
  if (res.status === 403) fail("FORBIDDEN", target);
  if (res.status === 404) fail("NOT_FOUND", target);
  if (!res.ok) fail("HTTP_ERROR", `${res.status} ${target}`);
  return res;
}

export function createClient(cauth: string, timeoutMs = 30_000): Client {
  const csrf = csrfToken();
  return {
    async getJson<T>(target: string): Promise<T> {
      const res = await request(target, cauth, csrf, timeoutMs);
      const text = await res.text();
      const head = text.trimStart();
      if (!head.startsWith("{") && !head.startsWith("[")) fail("ROUTE_GONE", target);
      return JSON.parse(text) as T;
    },

    async getText(target: string): Promise<string> {
      return (await request(target, cauth, csrf, timeoutMs)).text();
    },

    async getBytes(target: string): Promise<Uint8Array> {
      return new Uint8Array(await (await request(target, cauth, csrf, timeoutMs)).arrayBuffer());
    },
  };
}
