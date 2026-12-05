/**
 * Local API guard (`src/localguard.ts`)
 *
 * Binding to 127.0.0.1 stops other machines reaching the studio. It does
 * nothing about the user's own browser, which will send requests to
 * 127.0.0.1 on behalf of any page they happen to be reading. Without this
 * guard such a page could edit or trash personas with a plain HTML form, and
 * a DNS-rebinding page could read personas, private fields included.
 *
 * Ported from geocontrol/turnout `localguard.py`. Three checks, in order:
 *
 *   1. **The Host header must be ours** (127.0.0.1 / localhost / [::1] on the
 *      port the request arrived on). Blocks DNS rebinding.
 *   2. **An unsafe method must not come from another site.** `Origin`, when
 *      present, must name this server; `Sec-Fetch-Site`, when present, must
 *      be same-origin / same-site / none.
 *   3. **A request body must be declared as JSON.** HTML forms can only send
 *      urlencoded, multipart or text/plain bodies without a CORS preflight,
 *      so requiring `application/json` closes "simple request" CSRF even
 *      for a browser that sends no Origin. The Solid sandbox takes Turtle and
 *      is exempt from this check only.
 *
 * A request with neither Origin nor Sec-Fetch-Site (a script or the command
 * line, not a browser) still goes through: nothing here can stop other
 * software on the same machine; a per-launch token would be the answer.
 */

import type { IncomingMessage } from "node:http";

export const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** What a browser says about a request it made itself. `none` is a typed-in address. */
export const SAME_SITE = new Set(["same-origin", "same-site", "none"]);

/** Paths whose bodies are not JSON (the Solid sandbox stores Turtle). */
const NON_JSON_PREFIXES = ["/sandbox/solid/"];

export interface GuardRejection {
  status: 400 | 403 | 415;
  message: string;
}

/**
 * The only Host values the server answers to. Bare names are accepted on
 * port 80 only, the one case a browser leaves the port out; accepting them
 * on any port would give back the rebinding protection.
 */
export function allowedHosts(port: number): Set<string> {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  if (port === 80) {
    for (const h of ["127.0.0.1", "localhost", "[::1]"]) hosts.add(h);
  }
  return hosts;
}

function isOurs(origin: string, hosts: Set<string>): boolean {
  // `null` is an opaque origin (sandboxed iframe, file:// page): nobody, so not us.
  if (origin === "null") return false;
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && hosts.has(u.host.toLowerCase());
  } catch {
    return false;
  }
}

function hasBody(req: IncomingMessage): boolean {
  const length = req.headers["content-length"];
  if (length !== undefined) return Number(length) > 0;
  return req.headers["transfer-encoding"] !== undefined;
}

/**
 * Checks a request before any route sees it. Returns null when it may go on,
 * or the status and message to answer with.
 */
export function checkRequest(req: IncomingMessage, port: number): GuardRejection | null {
  const hosts = allowedHosts(port);
  const host = (req.headers.host ?? "").toLowerCase();
  if (!hosts.has(host)) {
    return {
      status: 400,
      message: `CreativeID Studio is not expecting the address "${host}". Open it at http://localhost:${port}/`,
    };
  }

  const method = (req.method ?? "GET").toUpperCase();
  if (SAFE_METHODS.has(method)) return null;

  const origin = req.headers.origin;
  if (origin !== undefined && !isOurs(origin, hosts)) {
    return { status: 403, message: "Cross-site request refused." };
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && !SAME_SITE.has(String(site).toLowerCase())) {
    return { status: 403, message: "Cross-site request refused." };
  }

  const pathname = (req.url ?? "/").split("?")[0];
  if (NON_JSON_PREFIXES.some((p) => pathname.startsWith(p))) return null;

  const contentType = req.headers["content-type"];
  if (contentType !== undefined || hasBody(req)) {
    const mediaType = String(contentType ?? "").split(";")[0].trim().toLowerCase();
    if (mediaType !== "application/json") {
      return { status: 415, message: "Request body must be sent as Content-Type: application/json." };
    }
  }
  return null;
}
