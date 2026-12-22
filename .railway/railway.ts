import { defineRailway, fn, github, postgres, preserve, project, service } from "railway/iac";

export default defineRailway(() => {
  // Keep the existing Cloudflare tunnel and its Railway-managed credential.
  const tunnel = service("auth-layer-tunnel", { env: { TUNNEL_TOKEN: preserve() } });
  const snapshots = postgres("snapshot-database", { region: "us-west2" });
  const psmMonitoring = service("psm-monitoring", {
    source: github("soterlabs/psm-monitoring"),
    replicas: { "us-west2": 1 },
    env: {
      ETH_RPC: preserve(),
      BASE_RPC: preserve(),
      ARBITRUM_RPC: preserve(),
      OPTIMISM_RPC: preserve(),
      UNICHAIN_RPC: preserve(),
      SLACK_WEBHOOK_URL: preserve(),
      ENVIO_API_TOKEN: preserve(),
      ETHERSCAN_API_KEY: preserve(),
      ARKM_API_KEY: preserve(),
      DASHBOARD_DEFAULT_PERIOD: preserve(),
      DATABASE_URL: snapshots.env.DATABASE_URL,
    },
    healthcheck: "/healthz",
    healthcheckTimeout: 30,
    deploy: {
      sleepApplication: true,
    },
  });

  const dailySnapshots = fn("daily-snapshots", {
    source: github("soterlabs/psm-monitoring"),
    env: {
      ETH_RPC: preserve(),
      DATABASE_URL: snapshots.env.DATABASE_URL,
    },
    start: "npm run cron",
    deploy: {
      cronSchedule: "15 2 * * *",
      restartPolicyType: "NEVER",
    },
  });

  const slackAlerts = fn("slack-psm-alerts", {
    source: github("soterlabs/psm-monitoring"),
    env: {
      ETH_RPC: preserve(),
      SLACK_WEBHOOK_URL: psmMonitoring.env.SLACK_WEBHOOK_URL,
      DATABASE_URL: snapshots.env.DATABASE_URL,
    },
    start: "npm run slack-alert",
    deploy: {
      cronSchedule: "*/10 * * * *",
      restartPolicyType: "NEVER",
    },
  });

  const withdrawals = fn("psm-withdrawals", {
    source: github("soterlabs/psm-monitoring"),
    env: {
      ETH_RPC: preserve(),
      ENVIO_API_TOKEN: psmMonitoring.env.ENVIO_API_TOKEN,
      DATABASE_URL: snapshots.env.DATABASE_URL,
    },
    start: "npm run withdrawals:sync",
    deploy: {
      // Keep the ten-minute cadence away from the recurring :30 HyperSync limits.
      cronSchedule: "3,13,23,33,43,53 * * * *",
      restartPolicyType: "NEVER",
    },
  });

  return project("psm-monitoring", {
    resources: [tunnel, snapshots, psmMonitoring, dailySnapshots, slackAlerts, withdrawals],
  });
});
