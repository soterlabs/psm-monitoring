import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

// Login gate. With DASHBOARD_PASSWORD set, the dashboard, its API and /metrics are for
// signed-in clients only. Same scheme as sky-governance-watch: the session cookie is an
// HMAC of a fixed label keyed by the password (rotating the password signs everyone out),
// Basic auth with the password also works for scripts and Prometheus, and failed sign-ins
// are throttled per client. /healthz and /readyz stay open for Railway and uptime probes.
// Unset DASHBOARD_PASSWORD leaves the service open, as before.
export const COOKIE = "psm_session";
const MAX_AGE = 30 * 86_400;
const OPEN = new Set(["/healthz", "/readyz", "/favicon.svg"]);

const digest = (value: string) => createHash("sha256").update(value).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export function sessionToken(password: string): string {
  return createHmac("sha256", password).update("psm-monitoring:v1").digest("hex");
}

function cookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

export function authorized(headers: IncomingMessage["headers"], password: string): boolean {
  if (!password) return false;
  const token = cookies(headers.cookie).get(COOKIE);
  if (token && same(token, sessionToken(password))) return true;
  const basic = /^Basic\s+(.+)$/i.exec(headers.authorization ?? "");
  if (basic) {
    const decoded = Buffer.from(basic[1]!, "base64").toString();
    return same(decoded.slice(decoded.indexOf(":") + 1), password);
  }
  return false;
}

export function sessionCookie(password: string, secure: boolean): string {
  return `${COOKIE}=${sessionToken(password)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}${secure ? "; Secure" : ""}`;
}
export const clearCookie = `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

/** Failed attempts per client in a 10-minute window; locked out after 10. */
export class Throttle {
  private hits = new Map<string, number[]>();
  constructor(private limit = 10, private windowMs = 600_000) {}
  blocked(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.hits.set(key, recent);
    return recent.length >= this.limit;
  }
  fail(key: string, now = Date.now()): void {
    this.hits.set(key, [...(this.hits.get(key) ?? []), now]);
  }
}

export function loginPage(error = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Sign in</title><link rel="icon" href="/favicon.svg">
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f6f6f4}
main{background:#fff;padding:2rem;border-radius:8px;box-shadow:0 1px 3px #0002;min-width:280px}
input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin-top:.5rem}.err{color:#b00}</style></head>
<body><main><h1>Sign in</h1><form method="post" action="/login">
<input type="password" name="password" autocomplete="current-password" aria-label="Password" required autofocus>
<button type="submit">Sign in</button></form>${error ? `<p class="err" role="alert">${error}</p>` : ""}</main></body></html>`;
}

function reply(response: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}): void {
  response.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow",
    ...extra,
  });
  response.end(body);
}

/**
 * The caller's address for keying the throttle. Railway's edge appends the caller to
 * X-Forwarded-For and sets X-Real-IP, so anything a client sends in X-Forwarded-For
 * sits to the left: only the rightmost entry is trustworthy. Rightmost X-Forwarded-For,
 * then X-Real-IP, then the socket peer.
 */
export function clientIp(headers: IncomingMessage["headers"], peer: string | undefined): string {
  const xff = [headers["x-forwarded-for"] ?? []].flat().join(",").split(",").map((p) => p.trim()).filter(Boolean).at(-1);
  const real = [headers["x-real-ip"] ?? []].flat()[0]?.trim();
  return xff || real || peer || "unknown";
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 4096) break;
  }
  return new URLSearchParams(raw);
}

/**
 * Runs before routing. Returns true when it has answered the request (sign-in page,
 * sign-in/out, or a refusal); false when the request may go on to the normal routes.
 */
export async function gate(request: IncomingMessage, response: ServerResponse, password: string, throttle: Throttle): Promise<boolean> {
  if (!password) return false;
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (path === "/login" && request.method === "POST") {
    const client = clientIp(request.headers, request.socket.remoteAddress);
    if (throttle.blocked(client)) {
      reply(response, 429, "text/html; charset=utf-8", loginPage("Too many attempts. Try again in a few minutes."));
      return true;
    }
    const given = (await readForm(request)).get("password") ?? "";
    if (same(given, password)) {
      reply(response, 303, "text/plain; charset=utf-8", "", {
        location: "/",
        "set-cookie": sessionCookie(password, request.headers["x-forwarded-proto"] === "https"),
      });
    } else {
      throttle.fail(client);
      reply(response, 401, "text/html; charset=utf-8", loginPage("Incorrect password."));
    }
    return true;
  }
  if (path === "/login") {
    reply(response, 200, "text/html; charset=utf-8", loginPage());
    return true;
  }
  if (path === "/logout") {
    reply(response, 303, "text/plain; charset=utf-8", "", { location: "/login", "set-cookie": clearCookie });
    return true;
  }
  if (OPEN.has(path) || authorized(request.headers, password)) {
    response.setHeader("x-robots-tag", "noindex, nofollow");
    return false;
  }
  if (path.startsWith("/api/") || path === "/metrics") {
    reply(response, 401, "application/json; charset=utf-8", '{"error":"sign in required"}\n');
  } else {
    reply(response, 303, "text/plain; charset=utf-8", "", { location: "/login" });
  }
  return true;
}
