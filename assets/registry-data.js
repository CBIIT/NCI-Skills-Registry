// Loads the registry bundled with this site and derives the dashboard dimensions.

const REGISTRY_URL = new URL("../registry.json", import.meta.url);

export const DEPLOYMENT_TYPES = [
  { value: "local", label: "Local only" },
  { value: "github-pages", label: "GitHub Pages" },
  { value: "cloud-one", label: "Cloud One" },
  { value: "cloud-two", label: "Cloud Two" },
  { value: "servicenow", label: "ServiceNow" },
  { value: "nidap", label: "NIDAP" },
  { value: "power-platform", label: "Power Platform" },
  { value: "unknown", label: "Not recorded" },
];

export const STATUSES = [
  { value: "planning", label: "Planning" },
  { value: "in-development", label: "In development" },
  { value: "deployed-lower", label: "Deployed to lower tier" },
  { value: "deployed-stage", label: "Deployed to stage" },
  { value: "deployed-production", label: "Deployed to production" },
];

export const APP_TYPES = [
  { value: "website", label: "Website" },
  { value: "rest-api", label: "REST API" },
  { value: "mcp-server", label: "MCP server" },
  { value: "script", label: "Script" },
  { value: "other", label: "Other" },
];

export const LANGUAGES = [
  { value: "python", label: "Python" },
  { value: "typescript", label: "TypeScript" },
  { value: "javascript", label: "JavaScript" },
  { value: "java", label: "Java" },
  { value: "other", label: "Other" },
  { value: "unknown", label: "Not recorded" },
];

export const HEALTH_STATES = [
  { value: "responding", label: "Healthy" },
  { value: "not-responding", label: "Unhealthy" },
  { value: "blocked", label: "Blocked by firewall" },
  { value: "unknown", label: "Health unknown or out of date" },
  { value: "none", label: "No health check" },
];

const HEALTH_URL = new URL("../health.json", import.meta.url);
const DEFAULT_STALE_AFTER_MINUTES = 60;
const REPORTED_STATES = new Set(["ok", "degraded", "unreachable", "blocked", "unknown"]);

export const DIMENSIONS = {
  deployment: { title: "Deployment type", buckets: DEPLOYMENT_TYPES, of: bucketDeployment },
  health: { title: "Health", buckets: HEALTH_STATES, of: bucketHealth },
  status: { title: "Status", buckets: STATUSES, of: bucketStatus },
  appType: { title: "Application type", buckets: APP_TYPES, of: bucketAppType },
  language: { title: "Language", buckets: LANGUAGES, of: bucketLanguage },
};

function bucketDeployment(app) {
  const value = String(app.deploymentType ?? "unknown");
  return DEPLOYMENT_TYPES.some((entry) => entry.value === value) ? value : "unknown";
}

function bucketStatus(app) {
  const value = String(app.status ?? "");
  return STATUSES.some((entry) => entry.value === value) ? value : "planning";
}

function bucketAppType(app) {
  const value = String(app.appType ?? "other");
  return APP_TYPES.some((entry) => entry.value === value) ? value : "other";
}

function bucketLanguage(app) {
  const value = String(app.language ?? "unknown");
  return LANGUAGES.some((entry) => entry.value === value) ? value : "unknown";
}

// Keep in sync with healthCheckType in health-check.mjs, which produces health.json.
export function healthCheckType(app) {
  if (app?.healthCheckType === "github-pages") return "github-pages";
  if (typeof app?.healthCheckUrl === "string" && app.healthCheckUrl.trim() !== "") return "http";
  return null;
}

function staleAfterMinutes(report) {
  const value = Number(report?.staleAfterMinutes);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_STALE_AFTER_MINUTES;
}

// Describes the published health.json as a whole: missing, out of date, or current.
export function healthReportState(report, now = new Date()) {
  if (!report) return { available: false, stale: true, generatedAt: null };
  const generated = Date.parse(report.generatedAt);
  const stale = !Number.isFinite(generated) || now.getTime() - generated > staleAfterMinutes(report) * 60_000;
  return { available: true, stale, generatedAt: Number.isFinite(generated) ? report.generatedAt : null };
}

// Old results are never shown as healthy: if the scheduled check stops, apps become "stale".
export function appHealth(app, report, now = new Date()) {
  const type = healthCheckType(app);
  if (!type) return { state: "none", type: null };
  const overall = healthReportState(report, now);
  if (!overall.available) return { state: "unknown", type, detail: "Health results are not available yet." };

  const result = report.apps?.[app.id];
  if (!result || typeof result !== "object") return { state: "unknown", type, detail: "This app has not been checked yet." };

  const checkedAt = typeof result.checkedAt === "string" ? result.checkedAt : overall.generatedAt;
  if (overall.stale) {
    return { state: "stale", type, checkedAt, detail: `No health check in the last ${staleAfterMinutes(report)} minutes.` };
  }
  const state = REPORTED_STATES.has(result.status) ? result.status : "unknown";
  return {
    state,
    type,
    checkedAt,
    detail: typeof result.detail === "string" ? result.detail : null,
    deployedAt: typeof result.deployedAt === "string" ? result.deployedAt : null,
  };
}

function bucketHealth(app) {
  const state = app.liveHealth?.state ?? (healthCheckType(app) ? "unknown" : "none");
  if (state === "ok") return "responding";
  if (state === "degraded" || state === "unreachable") return "not-responding";
  if (state === "blocked") return "blocked";
  if (state === "none") return "none";
  return "unknown";
}

export function labelFor(dimension, value) {
  const match = DIMENSIONS[dimension]?.buckets.find((entry) => entry.value === value);
  return match ? match.label : value;
}

// health.json is generated by the scheduled workflow, so it is missing when the site is served locally.
export async function loadHealth() {
  try {
    const response = await fetch(`${HEALTH_URL}?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json();
    return data?.schemaVersion === 1 && data.apps && typeof data.apps === "object" ? data : null;
  } catch {
    return null;
  }
}

export async function loadRegistry() {
  const [response, report] = await Promise.all([
    fetch(`${REGISTRY_URL}?t=${Date.now()}`, { cache: "no-store" }),
    loadHealth(),
  ]);
  if (!response.ok) {
    throw new Error(`Could not load registry.json (HTTP ${response.status})`);
  }
  const data = await response.json();
  const apps = Array.isArray(data.apps) ? data.apps : [];
  const now = new Date();
  for (const app of apps) app.liveHealth = appHealth(app, report, now);
  return { updated: data.updated ?? null, apps, health: healthReportState(report, now) };
}

export function tally(apps, dimension) {
  const { buckets, of } = DIMENSIONS[dimension];
  const counts = new Map(buckets.map((entry) => [entry.value, 0]));
  for (const app of apps) {
    const key = of(app);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return buckets
    .map((entry) => ({ ...entry, count: counts.get(entry.value) ?? 0 }))
    .filter((entry) => entry.count > 0);
}

export function filterApps(apps, dimension, value) {
  const { of } = DIMENSIONS[dimension];
  return apps.filter((app) => of(app) === value);
}
