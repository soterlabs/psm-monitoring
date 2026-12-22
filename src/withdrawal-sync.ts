import { setTimeout as sleep } from "node:timers/promises";
import { WithdrawalRateLimitError } from "./withdrawal-rate-limit.js";
import type { WithdrawalMonitor } from "./withdrawals.js";

export async function syncWithdrawals(monitor: WithdrawalMonitor, wait: (ms: number) => Promise<void> = sleep) {
  let retried = false;
  for (;;) {
    try {
      if (await monitor.refresh() === "busy") {
        console.log(JSON.stringify({ event: "withdrawal_index_deferred", reason: "refresh_in_progress" }));
        return;
      }
    } catch (error) {
      // refresh() has persisted the cooldown and released the advisory lock.
      // Keep database failures and persistent provider failures visible to Railway.
      if (!(error instanceof WithdrawalRateLimitError) || !monitor.retryAt || retried) throw error;
      if (monitor.consecutiveRateLimits > 1) throw error;
      const delay = Date.parse(monitor.retryAt) - Date.now();
      if (delay <= 120_000) {
        retried = true;
        console.log(JSON.stringify({ event: "withdrawal_index_retry", retryAt: monitor.retryAt }));
        await wait(Math.max(0, delay));
        continue;
      }
    }
    if (monitor.retryAt && Date.parse(monitor.retryAt) > Date.now()) {
      console.log(JSON.stringify({ event: "withdrawal_index_deferred", retryAt: monitor.retryAt }));
      return;
    }
    const result = await monitor.progress("180d");
    console.log(JSON.stringify({ event: "withdrawal_index_progress", indexedPercent: result.indexedPercent, asOf: result.asOf }));
    // Historical coverage can be complete while a paginated head refresh is not.
    if (result.complete && !result.syncPending) return;
    await wait(1000);
  }
}
