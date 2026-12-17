import { hasAccess } from './access.js';
import { intradayHistory } from "./intraday.js";
import { createServer, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { getAddress } from "viem";
import { applyDailyTargets, TargetHistory } from "./target-history.js";
import { loadConfig } from "./config.js";
import { makeClient } from "./chain.js";
import { dashboardHtml } from "./dashboard.js";
import { DirectExposureMonitor } from "./direct-exposure.js";
import { Monitor } from "./monitor.js";
import { HistoryMonitor } from "./history.js";
import { Psm3Monitor } from "./psm3.js";
import { SnapshotStore } from "./database.js";
import { WithdrawalStore } from "./withdrawal-store.js";
import { WithdrawalMonitor, withdrawalRanges, withdrawalResponse, type WithdrawalRange } from "./withdrawals.js";
import { safeErrorMessage } from "./errors.js";
import { AddressLabels } from "./address-labels.js";

const config = loadConfig();
const client = makeClient(config);
const store = SnapshotStore.fromEnvironment();
const monitor = new Monitor(client, config);
const history = new HistoryMonitor(client, config, store);
const targetHistory = new TargetHistory(store);
const directExposure = new DirectExposureMonitor(store);
const psm3 = new Psm3Monitor();
const withdrawalStore = WithdrawalStore.fromEnvironment();
const withdrawals = new WithdrawalMonitor(client, config, withdrawalStore);
const addressLabels = new AddressLabels(undefined, undefined, undefined, undefined, store);
const soterLogo = readFileSync(new URL("../public/soter-labs.png", import.meta.url));
const brandFont = readFileSync(new URL("../public/deltha.otf", import.meta.url));
const favicon = readFileSync(new URL("../public/favicon.svg", import.meta.url));

function send(response: ServerResponse, status: number, contentType: string, body: string | Uint8Array, cacheControl = "no-store"): void {
  response.writeHead(status, {
    "content-type": contentType,
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  });
  response.end(body);
}

function metrics(): string {
  const snapshot = monitor.snapshot;
  const fresh = monitor.isFresh() ? 1 : 0;
  const lines = [
    "# HELP psm_monitor_data_fresh Whether the most recent reading is fresh.",
    "# TYPE psm_monitor_data_fresh gauge",
    `psm_monitor_data_fresh ${fresh}`,
    "# HELP psm_monitor_rpc_error Whether the latest poll failed.",
    "# TYPE psm_monitor_rpc_error gauge",
    `psm_monitor_rpc_error ${monitor.lastError ? 1 : 0}`,
  ];
  if (snapshot) {
    lines.push(
      "# HELP psm_usdc_balance USDC held by the LitePSM and its pocket.",
      "# TYPE psm_usdc_balance gauge",
      `psm_usdc_balance ${snapshot.totalBalanceUsdc}`,
      "# HELP psm_usdc_limit Target USDC reserve at 25 percent of circulating USDS and DAI.",
      "# TYPE psm_usdc_limit gauge",
      `psm_usdc_limit ${snapshot.limitUsdc}`,
      "# HELP psm_usdc_utilization_ratio Balance divided by the current 25 percent target.",
      "# TYPE psm_usdc_utilization_ratio gauge",
      `psm_usdc_utilization_ratio ${snapshot.utilizationPercent / 100}`,
      "# HELP psm_circulating_supply Circulating USDS plus DAI used for the reserve target.",
      "# TYPE psm_circulating_supply gauge",
      `psm_circulating_supply ${snapshot.circulatingSupply}`,
      "# HELP psm_reserve_supply_ratio USDC reserve divided by circulating USDS plus DAI.",
      "# TYPE psm_reserve_supply_ratio gauge",
      `psm_reserve_supply_ratio ${snapshot.reserveRatioPercent / 100}`,
      "# HELP psm_monitor_last_success_timestamp_seconds Unix time of the latest successful poll.",
      "# TYPE psm_monitor_last_success_timestamp_seconds gauge",
      `psm_monitor_last_success_timestamp_seconds ${Date.parse(snapshot.checkedAt) / 1_000}`,
    );
  }
  const exposure = directExposure.series.get("90d");
  const latestExposure = exposure?.points.at(-1);
  lines.push(
    "# HELP sky_direct_exposure_data_available Whether direct-exposure data is available.",
    "# TYPE sky_direct_exposure_data_available gauge",
    `sky_direct_exposure_data_available ${latestExposure ? 1 : 0}`,
  );
  if (latestExposure) {
    lines.push(
      "# HELP sky_direct_exposure_usdc_equivalent Estimated SDE refill capacity in USD (USDC-equivalent).",
      "# TYPE sky_direct_exposure_usdc_equivalent gauge",
      `sky_direct_exposure_usdc_equivalent ${latestExposure.totalUsd}`,
      "# HELP sky_direct_exposure_as_of_timestamp_seconds Date represented by the latest SDE estimate.",
      "# TYPE sky_direct_exposure_as_of_timestamp_seconds gauge",
      `sky_direct_exposure_as_of_timestamp_seconds ${Date.parse(`${latestExposure.date}T00:00:00Z`) / 1_000}`,
    );
  }
  if (psm3.snapshot) {
    lines.push(
      "# HELP sky_psm3_usdc_reserve USDC held directly by an L2 PSM3 contract.",
      "# TYPE sky_psm3_usdc_reserve gauge",
      ...psm3.snapshot.chains.map((chain) => `sky_psm3_usdc_reserve{chain="${chain.chain.toLowerCase()}"} ${chain.reserveUsdc}`),
      "# HELP sky_psm3_usdc_reserve_total Total USDC held by the four monitored L2 PSM3 contracts.",
      "# TYPE sky_psm3_usdc_reserve_total gauge",
      `sky_psm3_usdc_reserve_total ${psm3.snapshot.totalReserveUsdc}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function olderThan(timestamp: string | undefined, maxAgeMs: number): boolean {
  return !timestamp || Date.now() - Date.parse(timestamp) >= maxAgeMs;
}

let reserveRefresh: Promise<void> | undefined;
let psm3Refresh: Promise<void> | undefined;
let historyRefresh: Promise<void> | undefined;
let directExposureRefresh: Promise<void> | undefined;

async function refreshReserve(): Promise<void> {
  if (!olderThan(monitor.snapshot?.checkedAt, 45_000)) return;
  reserveRefresh ??= monitor.poll().finally(() => { reserveRefresh = undefined; });
  await reserveRefresh;
}

async function refreshPsm3(): Promise<void> {
  if (!olderThan(psm3.snapshot?.checkedAt, 4.5 * 60_000)) return;
  psm3Refresh ??= psm3.poll(false).finally(() => { psm3Refresh = undefined; });
  await psm3Refresh;
}

async function refreshHistory(): Promise<void> {
  historyRefresh ??= (async () => {
    await targetHistory.refresh();
    await refreshReserve();
    if (monitor.snapshot) await history.load(getAddress(monitor.snapshot.pocketAddress), false);
  })().finally(() => { historyRefresh = undefined; });
  await historyRefresh;
}

async function refreshDirectExposure(): Promise<void> {
  directExposureRefresh ??= directExposure.load(new Date(), false)
    .finally(() => { directExposureRefresh = undefined; });
  await directExposureRefresh;
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const path = url.pathname;
  if (request.method !== "GET") return send(response, 405, "text/plain; charset=utf-8", "Method not allowed\n");
  if (path === "/healthz") return send(response, 200, "application/json; charset=utf-8", '{"status":"alive"}\n');
  if ((process.env.NODE_ENV === "production" || process.env.RAILWAY_ENVIRONMENT_ID) &&
      !(await hasAccess(request.headers["cf-access-jwt-assertion"]))) {
    return send(response, 403, "text/plain; charset=utf-8", "Cloudflare Access required\n");
  }
  if (path === "/assets/soter-labs.png") return send(response, 200, "image/png", soterLogo, "public, max-age=31536000, immutable");
  if (path === "/assets/deltha.otf") return send(response, 200, "font/otf", brandFont, "public, max-age=31536000, immutable");
  if (path === "/favicon.svg") return send(response, 200, "image/svg+xml", favicon, "public, max-age=31536000, immutable");
  if (path === "/") return send(response, 200, "text/html; charset=utf-8", dashboardHtml);
  if (path === "/direct-exposure") return send(response, 200, "text/html; charset=utf-8", dashboardHtml);
  if (path === "/readyz") {
    const fresh = monitor.isFresh();
    return send(response, fresh ? 200 : 503, "application/json; charset=utf-8", `${JSON.stringify({ status: fresh ? "ready" : "not_ready" })}\n`);
  }
  if (path === "/api/status") {
    await refreshReserve();
    const fresh = monitor.isFresh();
    return send(response, monitor.snapshot ? 200 : 503, "application/json; charset=utf-8", `${JSON.stringify({ fresh, snapshot: monitor.snapshot ?? null, error: monitor.lastError ?? null })}\n`);
  }
  if (path === "/api/history") {
    if (["24h", "1d", "7d"].includes(url.searchParams.get("range") ?? "")) {
      const range = url.searchParams.get("range") === "7d" ? "7d" : "24h";
      try {
        const samples = await store?.loadIntraday(new Date(), range === "7d" ? 7 : 1) ?? [];
        return send(response, 200, "application/json; charset=utf-8", JSON.stringify({ series: intradayHistory(samples, range), loading: false, error: null }));
      } catch (error) { return send(response, 503, "application/json", JSON.stringify({ series: null, error: { message: safeErrorMessage(error) } })); }
    }
    await refreshHistory();
    const requested = url.searchParams.get("range");
    const range = requested === "7d" || requested === "30d" || requested === "180d" || requested === "monthly" ? requested : "90d";
    const storedSeries = history.series.get(range);
    const series = storedSeries ? applyDailyTargets(storedSeries, targetHistory.targets) : null;
    return send(response, 200, "application/json; charset=utf-8", `${JSON.stringify({
      loading: history.loading,
      series,
      error: history.lastError ?? targetHistory.lastError ?? monitor.lastError ?? null,
    })}\n`);
  }
  if (path === "/api/direct-exposure") {
    await refreshDirectExposure();
    const requested = url.searchParams.get("range");
    const range = requested === "24h" || requested === "180d" || requested === "7d" || requested === "30d" || requested === "ytd" || requested === "all" || requested === "monthly" ? requested : "90d";
    return send(response, directExposure.series.has(range) ? 200 : 503, "application/json; charset=utf-8", `${JSON.stringify({
      loading: directExposure.loading,
      series: directExposure.series.get(range) ?? null,
      error: directExposure.lastError ?? null,
    })}\n`);
  }
  if (path === "/api/psm3") {
    await refreshPsm3();
    return send(response, psm3.snapshot ? 200 : 503, "application/json; charset=utf-8", `${JSON.stringify({
      loading: psm3.loading,
      snapshot: psm3.snapshot ?? null,
      error: psm3.lastError ?? null,
    })}\n`);
  }
  if (path === "/api/withdrawals" || path === "/api/depositors") {
    const direction = path === "/api/depositors" ? "depositors" : "withdrawals";
    const requested = url.searchParams.get("range") ?? "7d";
    if (requested !== "24h" && !withdrawalRanges.includes(requested as WithdrawalRange)) {
      return send(response, 400, "application/json; charset=utf-8", JSON.stringify({ error: { message: "Use 24h, 1d, 7d, 30d, 90d, or 180d" } }));
    }
    try {
      const result = await withdrawalResponse(withdrawals, (requested === "24h" ? "1d" : requested) as WithdrawalRange, 8_000, direction);
      void addressLabels.warm(result.body.snapshot.rows).catch(() => undefined);
      return send(response, result.status, "application/json; charset=utf-8", JSON.stringify({ ...result.body,
        labelsLoading: addressLabels.loading(result.body.snapshot.rows),
        snapshot: { ...result.body.snapshot, rows: addressLabels.decorate(result.body.snapshot.rows) },
      }));
    } catch (cause) {
      return send(response, 503, "application/json; charset=utf-8", JSON.stringify({ snapshot: null, error: { message: safeErrorMessage(cause) } }));
    }
  }
  if (path === "/metrics") {
    await Promise.all([refreshReserve(), refreshPsm3(), refreshDirectExposure()]);
    return send(response, 200, "text/plain; version=0.0.4; charset=utf-8", metrics());
  }
  return send(response, 404, "text/plain; charset=utf-8", "Not found\n");
});

server.listen(config.port, "0.0.0.0", () => {
  console.log(JSON.stringify({ event: "server_started", port: config.port, mode: "request_driven" }));
});

function shutdown(signal: string): void {
  console.log(JSON.stringify({ event: "shutdown", signal }));
  monitor.stop();
  history.stop();
  directExposure.stop();
  psm3.stop();
  server.close(() => {
    void Promise.allSettled([store?.close(), withdrawalStore?.close()]).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
