// Shared stats core for the pi-stats extension and the pi-stats CLI.
// Plain ESM JavaScript (no deps) so both Node and Pi's TS loader can import it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CALLS_FILE = "tool-calls.jsonl";
export const TOOLS_FILE = "tools.json";

export function statsDir() {
  return process.env.PI_STATS_DIR || path.join(os.homedir(), ".pi", "agent", "stats");
}

export function statsPaths(dir = statsDir()) {
  return { dir, calls: path.join(dir, CALLS_FILE), tools: path.join(dir, TOOLS_FILE) };
}

export function readCalls(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec.tool === "string" && typeof rec.ts === "string") out.push(rec);
    } catch {
      /* skip corrupt line */
    }
  }
  return out;
}

export function readKnownTools(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data && typeof data === "object" && data.tools && typeof data.tools === "object") return data.tools;
  } catch {
    /* missing or corrupt */
  }
  return {};
}

/**
 * Aggregate tool call records.
 *
 * opts: { now?: number, days?: number|null, since?: number|string|null, project?: string|null, knownTools?: object }
 *
 * `tools` rows are filtered by the time/project window. `neverUsed` is always
 * all-time: known tools that appear in no recorded call at all.
 */
export function summarize(calls, opts = {}) {
  const now = opts.now ?? Date.now();
  let sinceMs = null;
  if (typeof opts.since === "number" && Number.isFinite(opts.since)) sinceMs = opts.since;
  else if (typeof opts.since === "string" && opts.since.trim()) {
    const parsed = Date.parse(opts.since);
    if (Number.isFinite(parsed)) sinceMs = parsed;
  }
  if (sinceMs == null && typeof opts.days === "number" && Number.isFinite(opts.days) && opts.days > 0) {
    sinceMs = now - opts.days * 86_400_000;
  }
  const project = opts.project || null;

  const allUsed = new Set();
  for (const r of calls) allUsed.add(r.tool);

  const byTool = new Map();
  const sessions = new Set();
  let total = 0;
  let firstTs = null;
  let lastTs = null;

  for (const r of calls) {
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t)) continue;
    if (sinceMs != null && t < sinceMs) continue;
    if (project && !(typeof r.cwd === "string" && r.cwd.includes(project))) continue;

    total++;
    if (r.session) sessions.add(r.session);
    if (firstTs == null || t < firstTs) firstTs = t;
    if (lastTs == null || t > lastTs) lastTs = t;

    let entry = byTool.get(r.tool);
    if (!entry) {
      entry = { tool: r.tool, calls: 0, errors: 0, durations: [], lastUsed: 0 };
      byTool.set(r.tool, entry);
    }
    entry.calls++;
    if (r.ok === false) entry.errors++;
    if (typeof r.ms === "number" && Number.isFinite(r.ms)) entry.durations.push(r.ms);
    if (t > entry.lastUsed) entry.lastUsed = t;
  }

  const tools = [...byTool.values()]
    .map((entry) => {
      const d = entry.durations.sort((a, b) => a - b);
      const sum = d.reduce((a, b) => a + b, 0);
      return {
        tool: entry.tool,
        calls: entry.calls,
        share: total ? entry.calls / total : 0,
        errors: entry.errors,
        avgMs: d.length ? Math.round(sum / d.length) : null,
        p95Ms: d.length ? d[Math.min(d.length - 1, Math.ceil(0.95 * d.length) - 1)] : null,
        lastUsed: entry.lastUsed ? new Date(entry.lastUsed).toISOString() : null,
        lastUsedMs: entry.lastUsed || null,
      };
    })
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));

  const knownNames = new Set([...Object.keys(opts.knownTools ?? {}), ...allUsed]);
  const neverUsed = [...knownNames].filter((name) => !allUsed.has(name)).sort((a, b) => a.localeCompare(b));

  return {
    generatedAt: new Date(now).toISOString(),
    window: {
      days: typeof opts.days === "number" ? opts.days : null,
      since: sinceMs != null ? new Date(sinceMs).toISOString() : null,
      project,
    },
    totalCalls: total,
    sessions: sessions.size,
    firstCall: firstTs != null ? new Date(firstTs).toISOString() : null,
    lastCall: lastTs != null ? new Date(lastTs).toISOString() : null,
    tools,
    knownToolCount: knownNames.size,
    neverUsed,
  };
}

function pad(s, n) {
  s = String(s);
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

function padL(s, n) {
  s = String(s);
  return s.length >= n ? s : " ".repeat(n - s.length) + s;
}

function fmtAgo(ms, now) {
  if (!ms) return "-";
  const diff = Math.max(0, now - ms);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function fmtDate(iso) {
  return iso ? iso.slice(0, 10) : "";
}

export function formatReport(summary, opts = {}) {
  const now = opts.now ?? (Date.parse(summary.generatedAt) || Date.now());
  const lines = [];

  const range = summary.firstCall
    ? `${fmtDate(summary.firstCall)} → ${fmtDate(summary.lastCall)}`
    : "no calls yet";
  const scope =
    summary.window.project ? `project "${summary.window.project}"` : summary.window.days ? `last ${summary.window.days}d` : "all time";
  lines.push(`Pi tool usage · ${scope} · ${range}`);
  lines.push(
    `${summary.totalCalls.toLocaleString("en-US")} calls · ${summary.sessions.toLocaleString("en-US")} sessions · ${summary.tools.length} tools used`,
  );
  lines.push("");

  if (summary.tools.length === 0) {
    lines.push("No tool calls recorded in this window.");
  } else {
    const width = Math.max(4, ...summary.tools.map((r) => r.tool.length));
    lines.push(
      `${pad("#", 3)}  ${pad("tool", width)}  ${padL("calls", 8)}  ${padL("share", 6)}  ${padL("errors", 6)}  ${padL("avg", 7)}  ${padL("p95", 7)}  last used`,
    );
    summary.tools.forEach((r, i) => {
      const avg = r.avgMs == null ? "-" : `${r.avgMs.toLocaleString("en-US")}ms`;
      const p95 = r.p95Ms == null ? "-" : `${r.p95Ms.toLocaleString("en-US")}ms`;
      lines.push(
        `${padL(i + 1, 3)}  ${pad(r.tool, width)}  ${padL(r.calls.toLocaleString("en-US"), 8)}  ${padL(`${(r.share * 100).toFixed(1)}%`, 6)}  ${padL(r.errors, 6)}  ${padL(avg, 7)}  ${padL(p95, 7)}  ${fmtAgo(r.lastUsedMs, now)}`,
      );
    });
  }

  lines.push("");
  if (summary.neverUsed.length > 0) {
    lines.push(`Never used (${summary.neverUsed.length} of ${summary.knownToolCount} known tools, all time):`);
    lines.push(summary.neverUsed.join(", "));
  } else {
    lines.push(`Never used: none${summary.knownToolCount ? ` (all ${summary.knownToolCount} known tools have been called)` : ""}`);
  }
  return lines.join("\n");
}
