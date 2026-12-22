import { loadRegistry, filterApps, labelFor, DIMENSIONS } from "./registry-data.js?v=20261222b";

const COLUMNS = [
  { key: "name", label: "Application" },
  { key: "owner", label: "Owner" },
  { key: "type", label: "Type" },
  { key: "deployment", label: "Deployment" },
  { key: "expiresOn", label: "Expiration (UTC)" },
  { key: "health", label: "Health" },
  { key: "dataSensitivity", label: "Data" },
  { key: "repository", label: "Repository" },
];

const HEALTH_PILL = {
  ok: { text: "Healthy", tone: "ok" },
  degraded: { text: "Degraded", tone: "warn" },
  unreachable: { text: "Not responding", tone: "bad" },
  blocked: { text: "Blocked", tone: "" },
  unknown: { text: "Unknown", tone: "" },
  stale: { text: "Out of date", tone: "warn" },
  none: { text: "No health check", tone: "" },
};

// Blocks javascript: and data: URLs from registry entries.
function safeUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function pill(text, tone) {
  const span = document.createElement("span");
  span.className = tone ? `pill ${tone}` : "pill";
  span.textContent = text;
  return span;
}

// Renders a primary value with a smaller, muted secondary line underneath.
function twoLineCell(primary, secondary) {
  const cell = document.createDocumentFragment();
  cell.append(document.createTextNode(primary || "—"));
  if (secondary) {
    const sub = document.createElement("div");
    sub.className = "cell-sub";
    sub.textContent = secondary;
    cell.append(sub);
  }
  return cell;
}

function ownerCell(app) {
  return twoLineCell(app.owner, app.ownerOffice);
}

function typeCell(app) {
  const type = app.appType ? labelFor("appType", app.appType) : null;
  const language = app.language ? labelFor("language", app.language) : null;
  return twoLineCell(type ?? "—", language);
}

function deploymentCell(app) {
  const deployment = labelFor("deployment", app.deploymentType);
  const status = labelFor("status", app.status);
  return twoLineCell(deployment, status);
}


function formatCheckedAt(value) {
  const date = new Date(value);
  if (typeof value !== "string" || Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function healthCell(app) {
  const health = app.liveHealth ?? { state: "none" };
  const state = HEALTH_PILL[health.state] ?? HEALTH_PILL.unknown;

  const cell = document.createDocumentFragment();
  const statusPill = pill(state.text, state.tone);
  if (health.detail) statusPill.title = health.detail;
  cell.append(statusPill);

  const href = health.type === "http" ? safeUrl(app.healthCheckUrl) : null;
  if (href) {
    const link = document.createElement("a");
    link.href = href;
    link.textContent = "check";
    link.rel = "noopener noreferrer";
    link.style.marginLeft = "8px";
    link.style.fontSize = "12px";
    cell.append(link);
  }

  const checked = formatCheckedAt(health.checkedAt);
  const source = health.type === "github-pages" ? "Pages deployment" : null;
  const secondary = [source, checked ? `checked ${checked}` : null].filter(Boolean).join(" · ");
  if (secondary) {
    const sub = document.createElement("div");
    sub.className = "cell-sub";
    sub.textContent = secondary;
    cell.append(sub);
  }
  return cell;
}

function cellFor(app, column) {
  if (column.key === "health") return healthCell(app);
  if (column.key === "owner") return ownerCell(app);
  if (column.key === "type") return typeCell(app);
  if (column.key === "deployment") return deploymentCell(app);

  if (column.key === "name") {
    const href = safeUrl(app.url);
    if (!href) return document.createTextNode(String(app.name ?? "—"));
    const link = document.createElement("a");
    link.href = href;
    link.rel = "noopener noreferrer";
    link.textContent = String(app.name ?? href);
    link.title = `Open ${href}`;
    return link;
  }

  if (column.key === "repository") {
    const href = safeUrl(app.repository);
    if (!href) {
      return document.createTextNode(app.repository ? String(app.repository) : "—");
    }
    const link = document.createElement("a");
    link.href = href;
    link.rel = "noopener noreferrer";
    link.textContent = href.replace(/^https:\/\/github\.com\//, "");
    return link;
  }

  const raw = column.format ? column.format(app) : app[column.key];
  return document.createTextNode(raw === undefined || raw === null || raw === "" ? "—" : String(raw));
}

function buildTable(apps) {
  const table = document.createElement("table");

  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const column of COLUMNS) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = column.label;
    headRow.append(th);
  }
  thead.append(headRow);

  const tbody = document.createElement("tbody");
  for (const app of apps) {
    const row = document.createElement("tr");
    for (const column of COLUMNS) {
      const td = document.createElement("td");
      td.append(cellFor(app, column));
      row.append(td);
    }
    tbody.append(row);
  }

  table.append(thead, tbody);
  return table;
}

async function render() {
  const params = new URLSearchParams(location.search);
  const by = params.get("by");
  const value = params.get("value");

  const heading = document.getElementById("heading");
  const subheading = document.getElementById("subheading");
  const container = document.getElementById("table");
  const errorBox = document.getElementById("error");

  try {
    const { apps } = await loadRegistry();

    let shown = apps;
    if (by && DIMENSIONS[by] && value) {
      shown = filterApps(apps, by, value);
      heading.textContent = labelFor(by, value);
      subheading.textContent = `${DIMENSIONS[by].title} — ${shown.length} of ${apps.length} applications`;
      document.title = `${heading.textContent} — NCI Application Registry`;
    } else {
      heading.textContent = "All applications";
      subheading.textContent = `${apps.length} registered`;
    }

    if (shown.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No applications match this selection.";
      container.append(empty);
      return;
    }

    container.append(buildTable(shown));
  } catch (cause) {
    errorBox.textContent = `Could not load the registry. ${cause.message}`;
    errorBox.hidden = false;
  }
}

render();
