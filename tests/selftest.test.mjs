// Self-tests for pi-stats extension, shared stats core, and CLI.
// Drives the extension with a fake Pi host and a temp stats dir: no LLM, no real agent.
// Run: node --test tests/

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT = path.join(ROOT, "src", "index.ts");
const CLI = path.join(ROOT, "bin", "pi-stats");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stats-selftest-"));
process.env.PI_STATS_DIR = tmpDir;

const mod = await import(pathToFileURL(EXT).href);

// ---- fake Pi host ---------------------------------------------------------
const handlers = new Map();
const commands = new Map();
const registeredTools = [];
const allTools = [
  { name: "bash", exposure: "direct", sourceInfo: { source: "builtin" } },
  { name: "read", exposure: "direct", sourceInfo: { source: "builtin" } },
  { name: "write", exposure: "direct", sourceInfo: { source: "builtin" } },
  { name: "never_called_tool", exposure: "direct", sourceInfo: { source: "extension" } },
];
const activeTools = ["bash", "read", "write"];

const pi = {
  on(name, fn) {
    const list = handlers.get(name) ?? [];
    list.push(fn);
    handlers.set(name, list);
    return pi;
  },
  registerCommand(name, options) {
    commands.set(name, options);
  },
  registerTool(tool) {
    registeredTools.push(tool);
  },
  getAllTools: () => allTools,
  getActiveTools: () => activeTools,
};
mod.default(pi);

const sessionManager = {
  getSessionId: () => "sess-aaaa",
  getCwd: () => "/tmp/proj-a",
};
const ctx = { cwd: "/tmp/proj-a", sessionManager, ui: { notify: () => {} } };

const emit = async (name, event = {}, context = ctx) => {
  for (const fn of handlers.get(name) ?? []) await fn({ type: name, ...event }, context);
};

const callsFile = path.join(tmpDir, "tool-calls.jsonl");
const toolsFile = path.join(tmpDir, "tools.json");
const readLines = () =>
  fs
    .readFileSync(callsFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test("registers zero tools and no prompt hooks (zero tokens)", () => {
  assert.equal(registeredTools.length, 0);
  assert.equal(handlers.has("before_agent_start"), false);
  assert.equal(handlers.has("context"), false);
  // Slash command is user-only, fine.
  assert.ok(commands.has("tool-stats"));
});

test("session_start snapshots known tools", async () => {
  await emit("session_start");
  const data = JSON.parse(fs.readFileSync(toolsFile, "utf8"));
  assert.deepEqual(Object.keys(data.tools).sort(), ["bash", "never_called_tool", "read", "write"]);
  assert.equal(data.tools.bash.active, true);
  assert.equal(data.tools.bash.source, "builtin");
});

test("tool_execution_end appends one JSONL line per call", async () => {
  await emit("tool_execution_end", { toolName: "bash", toolCallId: "c1", isError: false, durationMs: 120.6 });
  await emit("tool_execution_end", { toolName: "read", toolCallId: "c2", isError: true, durationMs: 5 });
  await emit("tool_execution_end", { toolName: "bash", toolCallId: "c3", isError: false, durationMs: 80, parentToolCallId: "c1" });

  const lines = readLines();
  assert.equal(lines.length, 3);
  assert.equal(lines[0].tool, "bash");
  assert.equal(lines[0].ok, true);
  assert.equal(lines[0].ms, 121);
  assert.equal(lines[0].session, "sess-aaaa");
  assert.equal(lines[0].cwd, "/tmp/proj-a");
  assert.equal(lines[1].ok, false);
  assert.equal(lines[2].nested, true);
});

test("stats core aggregates counts, errors, latencies and never-used tools", async () => {
  const { readCalls, readKnownTools, summarize, formatReport } = await import("../lib/stats.mjs");
  const calls = readCalls(callsFile);
  const known = readKnownTools(toolsFile);
  const summary = summarize(calls, { knownTools: known });

  assert.equal(summary.totalCalls, 3);
  assert.equal(summary.sessions, 1);
  assert.equal(summary.tools[0].tool, "bash");
  assert.equal(summary.tools[0].calls, 2);
  assert.equal(summary.tools[0].errors, 0);
  assert.equal(summary.tools[1].tool, "read");
  assert.equal(summary.tools[1].errors, 1);
  assert.equal(summary.tools[0].share, 2 / 3);
  assert.deepEqual(summary.neverUsed, ["never_called_tool", "write"]);

  const text = formatReport(summary);
  assert.match(text, /Pi tool usage/);
  assert.match(text, /bash/);
  assert.match(text, /Never used/);
  assert.match(text, /never_called_tool/);
});

test("time and project filters scope rows but keep never-used all-time", async () => {
  const { readCalls, readKnownTools, summarize } = await import("../lib/stats.mjs");
  const calls = [
    { ts: "2026-01-01T00:00:00.000Z", tool: "bash", ok: true, ms: 10, cwd: "/a", session: "s1" },
    { ts: "2026-01-10T00:00:00.000Z", tool: "read", ok: true, ms: 5, cwd: "/b", session: "s1" },
  ];
  const now = Date.parse("2026-01-11T00:00:00.000Z");
  const recent = summarize(calls, { now, days: 5, knownTools: { bash: {}, read: {}, write: {} } });
  assert.equal(recent.totalCalls, 1);
  assert.equal(recent.tools[0].tool, "read");
  assert.deepEqual(recent.neverUsed, ["write"]);

  const proj = summarize(calls, { now, project: "/b", knownTools: { bash: {}, read: {} } });
  assert.equal(proj.totalCalls, 1);
  assert.equal(proj.tools[0].tool, "read");
});

test("corrupt JSONL lines are skipped", async () => {
  const { readCalls } = await import("../lib/stats.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stats-corrupt-"));
  const file = path.join(dir, "tool-calls.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", tool: "bash", ok: true, ms: 1 }),
      "{not json",
      JSON.stringify({ ts: "2026-01-01T00:00:01.000Z", tool: "read", ok: true, ms: 2 }),
      "",
    ].join("\n"),
  );
  assert.equal(readCalls(file).length, 2);
});

test("/tool-stats command reports summary to the user", async () => {
  let message = "";
  const commandCtx = { ui: { notify: (text, level) => (message = `${level}:${text}`) } };
  await commands.get("tool-stats").handler("", commandCtx);
  assert.match(message, /^info:/);
  assert.match(message, /bash/);
  assert.match(message, /never_called_tool/);
});

test("CLI prints a table, --json, --never and filters", () => {
  const env = { ...process.env, PI_STATS_DIR: tmpDir };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });

  const plain = run();
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /bash/);
  assert.match(plain.stdout, /Never used/);

  const json = run("--json");
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.totalCalls, 3);
  assert.equal(parsed.tools[0].tool, "bash");

  const never = run("--never");
  assert.equal(never.status, 0);
  assert.deepEqual(never.stdout.trim().split("\n"), ["never_called_tool", "write"]);

  const filtered = run("--project", "proj-a");
  assert.match(filtered.stdout, /bash/);
  const noMatch = run("--project", "does-not-exist");
  assert.match(noMatch.stdout, /No tool calls recorded/);

  const bad = run("--days", "abc");
  assert.equal(bad.status, 2);
});
