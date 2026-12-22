import { test } from "node:test";
import assert from "node:assert/strict";

import { checkGitHubPages, checkHttp, parseGitHubRepository, runHealthChecks } from "./health-check.mjs";
import { appHealth, healthReportState, tally } from "./assets/registry-data.js";

const NOW = new Date("2026-12-22T15:00:00Z");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Routes GitHub API URLs to canned responses and records every request.
function fakeGitHub(routes) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    const path = new URL(url).pathname + new URL(url).search;
    if (!(path in routes)) throw new Error(`Unexpected request: ${path}`);
    const route = routes[path];
    return route instanceof Response ? route : json(route);
  };
  return { fetchImpl, calls };
}

const pagesApp = { id: "dash", repository: "https://github.com/CBIIT/dash", healthCheckType: "github-pages" };
const deploymentsPath = "/repos/CBIIT/dash/deployments?environment=github-pages&per_page=10";

test("parseGitHubRepository accepts github.com repositories only", () => {
  assert.deepEqual(parseGitHubRepository("https://github.com/CBIIT/repo.git"), { owner: "CBIIT", repo: "repo" });
  assert.equal(parseGitHubRepository("https://example.com/CBIIT/repo"), null);
  assert.equal(parseGitHubRepository("https://github.com/CBIIT"), null);
  assert.equal(parseGitHubRepository("unknown"), null);
});

test("checkHttp classifies responses, failures and degraded bodies", async () => {
  const app = { healthCheckUrl: "https://app.example/health" };
  assert.equal((await checkHttp(app, { fetchImpl: async () => json({ status: "ok" }) })).status, "ok");
  assert.equal((await checkHttp(app, { fetchImpl: async () => json({ status: "degraded" }) })).status, "degraded");

  const serverError = await checkHttp(app, { fetchImpl: async () => new Response("boom", { status: 503 }) });
  assert.deepEqual([serverError.status, serverError.httpStatus], ["degraded", 503]);

  let attempts = 0;
  const down = await checkHttp(app, {
    fetchImpl: async () => {
      attempts += 1;
      throw new TypeError("fetch failed");
    },
  });
  assert.equal(down.status, "unreachable");
  assert.equal(attempts, 2, "connection failures are retried once");

  assert.equal((await checkHttp({ healthCheckUrl: "javascript:alert(1)" })).status, "unknown");
});

test("checkHttp gives up after the timeout", async () => {
  const hanging = (url, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  const result = await checkHttp({ healthCheckUrl: "https://app.example/health" }, { fetchImpl: hanging, timeoutMs: 20, retries: 0 });
  assert.equal(result.status, "unreachable");
  assert.match(result.detail, /did not respond/);
});

test("checkGitHubPages is unknown without credentials and makes no request", async () => {
  const { fetchImpl, calls } = fakeGitHub({});
  const result = await checkGitHubPages(pagesApp, { fetchImpl, now: NOW });
  assert.equal(result.status, "unknown");
  assert.equal(calls.length, 0);
});

test("checkGitHubPages uses the newest finished deployment", async () => {
  const { fetchImpl, calls } = fakeGitHub({
    [deploymentsPath]: [{ id: 3 }, { id: 2 }, { id: 1 }],
    "/repos/CBIIT/dash/deployments/3/statuses?per_page=1": [{ state: "in_progress", created_at: "2026-12-22T14:59:00Z" }],
    "/repos/CBIIT/dash/deployments/2/statuses?per_page=1": [{ state: "success", created_at: "2026-12-22T12:00:00Z" }],
  });
  const result = await checkGitHubPages(pagesApp, { fetchImpl, token: "t", now: NOW });
  assert.deepEqual(result, { status: "ok", deployedAt: "2026-12-22T12:00:00Z" });
  assert.equal(calls[0].options.headers.Authorization, "Bearer t");
  assert.equal(calls.length, 3, "stops at the first finished deployment");
});

test("checkGitHubPages reports failed, old, missing and inaccessible deployments", async () => {
  const failed = fakeGitHub({
    [deploymentsPath]: [{ id: 2 }],
    "/repos/CBIIT/dash/deployments/2/statuses?per_page=1": [{ state: "failure", created_at: "2026-12-22T14:00:00Z" }],
  });
  assert.equal((await checkGitHubPages(pagesApp, { fetchImpl: failed.fetchImpl, token: "t", now: NOW })).status, "degraded");

  const old = fakeGitHub({
    [deploymentsPath]: [{ id: 2 }],
    "/repos/CBIIT/dash/deployments/2/statuses?per_page=1": [{ state: "success", created_at: "2026-12-20T15:00:00Z" }],
  });
  const withLimit = { ...pagesApp, healthCheckMaxAgeHours: 24 };
  const stale = await checkGitHubPages(withLimit, { fetchImpl: old.fetchImpl, token: "t", now: NOW });
  assert.equal(stale.status, "degraded");
  assert.match(stale.detail, /48 hours old \(limit 24\)/);
  assert.equal((await checkGitHubPages(pagesApp, { fetchImpl: old.fetchImpl, token: "t", now: NOW })).status, "ok");

  const weekOld = fakeGitHub({
    [deploymentsPath]: [{ id: 2 }],
    "/repos/CBIIT/dash/deployments/2/statuses?per_page=1": [{ state: "success", created_at: "2026-12-14T15:00:00Z" }],
  });
  const defaultLimit = await checkGitHubPages(pagesApp, { fetchImpl: weekOld.fetchImpl, token: "t", now: NOW });
  assert.equal(defaultLimit.status, "degraded", "an old success is not healthy even without a configured limit");
  assert.match(defaultLimit.detail, /192 hours old \(limit 168\)/);

  const undated = fakeGitHub({
    [deploymentsPath]: [{ id: 2 }],
    "/repos/CBIIT/dash/deployments/2/statuses?per_page=1": [{ state: "success" }],
  });
  assert.equal((await checkGitHubPages(pagesApp, { fetchImpl: undated.fetchImpl, token: "t", now: NOW })).status, "unknown");

  const none = fakeGitHub({ [deploymentsPath]: [] });
  assert.equal((await checkGitHubPages(pagesApp, { fetchImpl: none.fetchImpl, token: "t", now: NOW })).status, "unreachable");

  const forbidden = fakeGitHub({ [deploymentsPath]: json({ message: "Not Found" }, 404) });
  const noAccess = await checkGitHubPages(pagesApp, { fetchImpl: forbidden.fetchImpl, token: "t", now: NOW });
  assert.equal(noAccess.status, "unknown");
  assert.match(noAccess.detail, /HTTP 404/);
});

test("runHealthChecks writes a report for monitored apps only", async () => {
  const apps = [
    { id: "web", healthCheckUrl: "https://web.example/health" },
    pagesApp,
    { id: "unmonitored", healthCheckUrl: null },
  ];
  const fetchImpl = async () => json({ status: "ok" });
  const report = await runHealthChecks(apps, { fetchImpl, now: () => NOW });

  assert.equal(report.schemaVersion, 1);
  assert.equal(report.generatedAt, NOW.toISOString());
  assert.deepEqual(Object.keys(report.apps).sort(), ["dash", "web"]);
  assert.equal(report.apps.web.status, "ok");
  assert.equal(report.apps.web.type, "http");
  assert.equal(report.apps.dash.status, "unknown", "no token configured");
  assert.equal(report.apps.dash.type, "github-pages");
});

test("appHealth never shows missing or stale results as healthy", () => {
  const report = {
    schemaVersion: 1,
    generatedAt: "2026-12-22T14:50:00Z",
    staleAfterMinutes: 60,
    apps: { web: { status: "ok", checkedAt: "2026-12-22T14:50:00Z" }, dash: { status: "degraded" } },
  };
  const web = { id: "web", healthCheckUrl: "https://web.example/health" };

  assert.equal(appHealth(web, report, NOW).state, "ok");
  assert.equal(appHealth(pagesApp, report, NOW).state, "degraded");
  assert.equal(appHealth({ id: "plain" }, report, NOW).state, "none");
  assert.equal(appHealth({ id: "new", healthCheckUrl: "https://new.example" }, report, NOW).state, "unknown");
  assert.equal(appHealth(web, null, NOW).state, "unknown");

  const later = new Date("2026-12-22T16:00:00Z");
  assert.equal(appHealth(web, report, later).state, "stale");
  assert.deepEqual(healthReportState(report, later), { available: true, stale: true, generatedAt: report.generatedAt });
});

test("checkHttp reports API Gateway rejections as blocked, but app 403s as degraded", async () => {
  const gatewayUrl = "https://abc123.execute-api.us-east-1.amazonaws.com/dev/health";
  const withHeader = async () =>
    new Response(JSON.stringify({ message: "Forbidden" }), {
      status: 403,
      headers: { "content-type": "application/json", "x-amzn-errortype": "ForbiddenException" },
    });
  assert.equal((await checkHttp({ healthCheckUrl: "https://app.example/health" }, { fetchImpl: withHeader })).status, "blocked");

  const bodyOnly = async () => json({ message: "Forbidden" }, 403);
  assert.equal((await checkHttp({ healthCheckUrl: gatewayUrl }, { fetchImpl: bodyOnly })).status, "blocked");
  assert.equal((await checkHttp({ healthCheckUrl: "https://app.example/health" }, { fetchImpl: bodyOnly })).status, "degraded");

  const appForbidden = async () => json({ status: "error" }, 403);
  assert.equal((await checkHttp({ healthCheckUrl: gatewayUrl }, { fetchImpl: appForbidden })).status, "degraded");
});

test("the health chart buckets stale results as unknown", () => {
  const apps = [
    { liveHealth: { state: "ok" } },
    { liveHealth: { state: "unreachable" } },
    { liveHealth: { state: "blocked" } },
    { liveHealth: { state: "stale" } },
    { liveHealth: { state: "none" } },
  ];
  const counts = Object.fromEntries(tally(apps, "health").map((entry) => [entry.value, entry.count]));
  assert.deepEqual(counts, { responding: 1, "not-responding": 1, blocked: 1, unknown: 1, none: 1 });
});
