#!/usr/bin/env node
// Checks every monitored app in registry.json and writes the latest results to health.json.
// Usage: node health-check.mjs [registry.json] [health.json]
// Set HEALTH_CHECK_GITHUB_TOKEN to a read-only token (Deployments: read) for github-pages checks.

import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const CHECK_INTERVAL_MINUTES = 15;
// Scheduled runs can start late or be skipped, so results are only treated as stale after several missed runs.
export const STALE_AFTER_MINUTES = 60;
export const REQUEST_TIMEOUT_MS = 10_000;
export const PAGES_ENVIRONMENT = "github-pages";
// A successful deployment only counts as healthy while it is recent; entries can set a tighter or looser limit.
export const DEFAULT_PAGES_MAX_AGE_HOURS = 168;

const USER_AGENT = "NCI-Skills-Registry-health-check";
const GITHUB_API = "https://api.github.com";
const MAX_DEPLOYMENTS = 10;
const CONCURRENCY = 6;
const DEGRADED_BODY_STATUSES = new Set(["degraded", "error", "down", "fail", "failed", "unhealthy"]);
const TERMINAL_DEPLOYMENT_STATES = new Set(["success", "failure", "error", "inactive"]);
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

export function healthCheckType(app) {
  if (app?.healthCheckType === "github-pages") return "github-pages";
  if (typeof app?.healthCheckUrl === "string" && app.healthCheckUrl.trim() !== "") return "http";
  return null;
}

export function pagesMaxAgeHours(app) {
  const value = Number(app?.healthCheckMaxAgeHours);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_PAGES_MAX_AGE_HOURS;
}

export function parseGitHubRepository(value) {
  if (typeof value !== "string") return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com") return null;
  const [owner, rawRepo] = url.pathname.split("/").filter(Boolean);
  const repo = rawRepo?.replace(/\.git$/, "");
  if (!owner || !repo || !NAME_PATTERN.test(owner) || !NAME_PATTERN.test(repo)) return null;
  return { owner, repo };
}

function httpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function failureDetail(error, timeoutMs, subject) {
  const seconds = Math.round(timeoutMs / 1000);
  return error?.name === "TimeoutError" || error?.name === "AbortError"
    ? `${subject} did not respond within ${seconds} seconds.`
    : `Could not connect to ${subject.toLowerCase()}.`;
}

async function discardBody(response) {
  try {
    await response.body?.cancel?.();
  } catch {
    // The body is not needed; ignore errors while releasing it.
  }
}

async function readJsonBody(response) {
  const type = response.headers?.get?.("content-type") ?? "";
  if (!type.includes("json")) {
    await discardBody(response);
    return null;
  }
  try {
    return await response.json();
  } catch {
    return null;
  }
}

// API Gateway answers 403 ForbiddenException itself when a WAF or resource policy rejects the caller.
// The request never reached the app, so the result says nothing about the app's health.
export function isGatewayRejection(response, body, url) {
  if (response.status !== 403) return false;
  const errorType = response.headers?.get?.("x-amzn-errortype") ?? "";
  if (/^ForbiddenException(?::|$)/.test(errorType)) return true;
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return /\.execute-api\.[a-z0-9-]+\.amazonaws\.com$/.test(host) && body?.message === "Forbidden";
}

export async function checkHttp(app, { fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS, retries = 1 } = {}) {
  const url = httpUrl(app.healthCheckUrl);
  if (!url) return { status: "unknown", detail: "The health check URL is not a valid http(s) URL." };

  let result;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const started = Date.now();
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        redirect: "follow",
        headers: { Accept: "application/json, text/plain;q=0.9, */*;q=0.5", "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const responseTimeMs = Date.now() - started;
      const body = await readJsonBody(response);
      const reported = typeof body?.status === "string" ? body.status.toLowerCase() : null;
      if (isGatewayRejection(response, body, url)) {
        return {
          status: "blocked",
          httpStatus: response.status,
          responseTimeMs,
          detail: "AWS API Gateway refused the health checker (for example, Cloud One's managed firewall), so the app's health could not be checked.",
        };
      }
      if (!response.ok) {
        return { status: "degraded", httpStatus: response.status, responseTimeMs, detail: `Health check returned HTTP ${response.status}.` };
      }
      if (reported && DEGRADED_BODY_STATUSES.has(reported)) {
        return { status: "degraded", httpStatus: response.status, responseTimeMs, detail: `Health check reported "${reported}".` };
      }
      return { status: "ok", httpStatus: response.status, responseTimeMs };
    } catch (error) {
      // Only connection failures and timeouts are retried; an HTTP error response is a real answer.
      result = { status: "unreachable", detail: failureDetail(error, timeoutMs, "The health check") };
    }
  }
  return result;
}

async function getGitHubJson(url, { fetchImpl, token, timeoutMs }) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    await discardBody(response);
    const error = new Error(`GitHub API returned HTTP ${response.status}`);
    error.httpStatus = response.status;
    throw error;
  }
  return response.json();
}

// A private Pages site sends visitors to GitHub sign-in, so an HTTP probe cannot tell whether it works.
// Instead, the newest finished deployment to the github-pages environment must have succeeded recently.
export async function checkGitHubPages(app, { fetchImpl = fetch, token, now = new Date(), timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const repository = parseGitHubRepository(app.repository);
  if (!repository) return { status: "unknown", detail: "The repository is not a github.com repository URL." };
  if (!token) return { status: "unknown", detail: "GitHub credentials for deployment checks are not configured." };

  const base = `${GITHUB_API}/repos/${repository.owner}/${repository.repo}`;
  const options = { fetchImpl, token, timeoutMs };
  try {
    const deployments = await getGitHubJson(
      `${base}/deployments?environment=${PAGES_ENVIRONMENT}&per_page=${MAX_DEPLOYMENTS}`,
      options,
    );
    for (const deployment of Array.isArray(deployments) ? deployments : []) {
      if (!Number.isInteger(deployment?.id)) continue;
      const statuses = await getGitHubJson(`${base}/deployments/${deployment.id}/statuses?per_page=1`, options);
      const latest = Array.isArray(statuses) ? statuses[0] : null;
      if (!latest || !TERMINAL_DEPLOYMENT_STATES.has(latest.state)) continue;

      const deployedAt = latest.created_at ?? deployment.created_at ?? null;
      if (latest.state === "failure" || latest.state === "error") {
        return { status: "degraded", deployedAt, detail: "The latest GitHub Pages deployment failed." };
      }
      if (latest.state === "inactive") {
        return { status: "unreachable", deployedAt, detail: "The latest GitHub Pages deployment is inactive." };
      }

      const maxAgeHours = pagesMaxAgeHours(app);
      const deployedTime = Date.parse(deployedAt);
      if (!Number.isFinite(deployedTime)) {
        return { status: "unknown", deployedAt, detail: "The latest GitHub Pages deployment has no valid timestamp." };
      }
      const ageHours = (now.getTime() - deployedTime) / 3_600_000;
      if (ageHours > maxAgeHours) {
        return {
          status: "degraded",
          deployedAt,
          detail: `The last successful GitHub Pages deployment is ${Math.floor(ageHours)} hours old (limit ${maxAgeHours}).`,
        };
      }
      return { status: "ok", deployedAt };
    }
    return { status: "unreachable", detail: "No finished GitHub Pages deployment was found." };
  } catch (error) {
    if (error?.httpStatus) {
      return { status: "unknown", detail: `${error.message}; check the token's access to this repository.` };
    }
    return { status: "unknown", detail: failureDetail(error, timeoutMs, "The GitHub API") };
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function runHealthChecks(apps, { fetchImpl = fetch, token, now = () => new Date(), timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const monitored = (Array.isArray(apps) ? apps : []).filter(
    (app) => typeof app?.id === "string" && healthCheckType(app) !== null,
  );

  const results = await mapWithConcurrency(monitored, CONCURRENCY, async (app) => {
    const type = healthCheckType(app);
    const result =
      type === "github-pages"
        ? await checkGitHubPages(app, { fetchImpl, token, now: now(), timeoutMs })
        : await checkHttp(app, { fetchImpl, timeoutMs });
    return [app.id, { type, ...result, checkedAt: now().toISOString() }];
  });

  return {
    schemaVersion: 1,
    generatedAt: now().toISOString(),
    checkIntervalMinutes: CHECK_INTERVAL_MINUTES,
    staleAfterMinutes: STALE_AFTER_MINUTES,
    apps: Object.fromEntries(results),
  };
}

async function main() {
  const [registryPath = "registry.json", outputPath = "health.json"] = process.argv.slice(2);
  const registry = JSON.parse(await readFile(registryPath, "utf8"));
  const report = await runHealthChecks(registry.apps, { token: process.env.HEALTH_CHECK_GITHUB_TOKEN || undefined });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);

  for (const [id, result] of Object.entries(report.apps)) {
    console.log(`${result.status.padEnd(11)} ${result.type.padEnd(12)} ${id}${result.detail ? ` - ${result.detail}` : ""}`);
  }
  console.log(`Wrote ${Object.keys(report.apps).length} results to ${outputPath}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
