import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { authorized, clientIp, COOKIE, gate, sessionToken, Throttle } from "../src/auth.js";

const PASSWORD = "correct horse";

async function listen(password: string, throttle = new Throttle()): Promise<{ server: Server; base: string }> {
  const server = createServer(async (request, response) => {
    if (await gate(request, response, password, throttle)) return;
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`ok ${new URL(request.url ?? "/", "http://x").pathname}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const login = (base: string, password: string, ip = "1.1.1.1") =>
  fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": ip },
    body: new URLSearchParams({ password }).toString(),
  });

describe("login gate with DASHBOARD_PASSWORD set", () => {
  let server: Server;
  let base: string;
  before(async () => ({ server, base } = await listen(PASSWORD)));
  after(() => server.close());

  it("keeps health probes and the favicon open", async () => {
    for (const path of ["/healthz", "/readyz", "/favicon.svg"]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
    }
  });

  it("sends anonymous page requests, including unknown paths, to the sign-in page", async () => {
    for (const path of ["/", "/direct-exposure", "/does-not-exist"]) {
      const response = await fetch(base + path, { redirect: "manual" });
      assert.equal(response.status, 303, path);
      assert.equal(response.headers.get("location"), "/login");
    }
  });

  it("refuses anonymous API and metrics requests", async () => {
    for (const path of ["/api/status", "/api/history", "/api/direct-exposure", "/api/withdrawals", "/api/depositors", "/api/psm3", "/metrics"]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 401, path);
      assert.doesNotMatch(await response.text(), /ok/);
    }
  });

  it("signs in with the password and the cookie then opens the API", async () => {
    const response = await login(base, PASSWORD);
    assert.equal(response.status, 303);
    const cookie = response.headers.get("set-cookie") ?? "";
    assert.match(cookie, new RegExp(`^${COOKIE}=[0-9a-f]{64};.*HttpOnly`));
    const api = await fetch(`${base}/api/status`, { headers: { cookie: cookie.split(";")[0]! } });
    assert.equal(api.status, 200);
    assert.equal(await api.text(), "ok /api/status");
  });

  it("accepts Basic auth for scripts and Prometheus", async () => {
    const good = await fetch(`${base}/metrics`, { headers: { authorization: `Basic ${Buffer.from(`prometheus:${PASSWORD}`).toString("base64")}` } });
    assert.equal(good.status, 200);
    const bad = await fetch(`${base}/metrics`, { headers: { authorization: `Basic ${Buffer.from("prometheus:nope").toString("base64")}` } });
    assert.equal(bad.status, 401);
  });

  it("rejects a wrong password and a forged cookie", async () => {
    assert.equal((await login(base, "wrong", "2.2.2.2")).status, 401);
    const forged = await fetch(`${base}/api/status`, { headers: { cookie: `${COOKIE}=${sessionToken("other")}` } });
    assert.equal(forged.status, 401);
  });

  it("locks a client out after ten failed attempts", async () => {
    for (let i = 0; i < 10; i++) assert.equal((await login(base, "wrong", "3.3.3.3")).status, 401);
    assert.equal((await login(base, PASSWORD, "3.3.3.3")).status, 429);
    assert.equal((await login(base, PASSWORD, "4.4.4.4")).status, 303);
  });

  it("keys the lockout on the rightmost X-Forwarded-For entry, so a spoofed prefix does not reset it", async () => {
    for (let i = 0; i < 10; i++) assert.equal((await login(base, "wrong", "1.1.1.1, 203.0.113.9")).status, 401);
    assert.equal((await login(base, PASSWORD, "9.9.9.9, 203.0.113.9")).status, 429);
  });

  it("logs out by clearing the cookie", async () => {
    const response = await fetch(`${base}/logout`, { redirect: "manual" });
    assert.equal(response.status, 303);
    assert.match(response.headers.get("set-cookie") ?? "", /Max-Age=0/);
  });
});

describe("login gate without DASHBOARD_PASSWORD", () => {
  let server: Server;
  let base: string;
  before(async () => ({ server, base } = await listen("")));
  after(() => server.close());

  it("leaves every route open, as before", async () => {
    for (const path of ["/", "/api/status", "/metrics"]) assert.equal((await fetch(base + path)).status, 200, path);
  });

  it("never authorizes against an empty password", () => {
    assert.equal(authorized({ authorization: `Basic ${Buffer.from("x:").toString("base64")}` }, ""), false);
  });
});

describe("clientIp", () => {
  it("prefers the rightmost X-Forwarded-For entry, then X-Real-IP, then the socket peer", () => {
    assert.equal(clientIp({ "x-forwarded-for": "1.1.1.1, 203.0.113.9", "x-real-ip": "198.51.100.1" }, "10.0.0.1"), "203.0.113.9");
    assert.equal(clientIp({ "x-forwarded-for": " , ", "x-real-ip": "198.51.100.1" }, "10.0.0.1"), "198.51.100.1");
    assert.equal(clientIp({}, "10.0.0.1"), "10.0.0.1");
  });
});
