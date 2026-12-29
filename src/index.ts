import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
// @ts-ignore - shared plain-JS module used by both this extension and bin/pi-stats
import { formatReport, readCalls, readKnownTools, statsDir, statsPaths, summarize } from "../lib/stats.mjs";

/**
 * pi-stats — zero-token local tool usage statistics.
 *
 * Registers NO tools and adds NO system-prompt text, so it costs zero tokens in
 * every request. It only listens to Pi hooks:
 *   tool_execution_end -> appends one JSONL line per finalized call to
 *                         ~/.pi/agent/stats/tool-calls.jsonl (PI_STATS_DIR overrides)
 *   session_start / agent_settled -> refreshes ~/.pi/agent/stats/tools.json with
 *                         every known tool name, so the report can list tools
 *                         that were never called.
 * Also registers the user-only slash command /tool-stats (never sent to the model).
 */

const SCHEMA = 1;

function writeJsonAtomic(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export default function (pi: ExtensionAPI) {
  const paths = statsPaths(statsDir());

  const refreshKnownTools = () => {
    try {
      fs.mkdirSync(paths.dir, { recursive: true });
      const prev = readKnownTools(paths.tools);
      const active = new Set<string>(pi.getActiveTools?.() ?? []);
      const now = new Date().toISOString();
      const tools: Record<string, unknown> = { ...prev };
      for (const t of pi.getAllTools?.() ?? []) {
        const name = t?.name;
        if (!name) continue;
        const old = tools[name] as Record<string, unknown> | undefined;
        tools[name] = {
          firstSeen: old?.firstSeen ?? now,
          lastSeen: now,
          active: active.has(name),
          exposure: t.exposure ?? old?.exposure ?? null,
          source: t.sourceInfo?.source ?? old?.source ?? null,
        };
      }
      writeJsonAtomic(paths.tools, { schema: SCHEMA, updatedAt: now, tools });
    } catch {
      /* best effort: stats must never affect a session */
    }
  };

  pi.on("session_start", () => {
    refreshKnownTools();
  });

  pi.on("agent_settled", () => {
    refreshKnownTools();
  });

  pi.on("tool_execution_end", (event, ctx) => {
    try {
      fs.mkdirSync(paths.dir, { recursive: true });
      const rec: Record<string, unknown> = {
        ts: new Date().toISOString(),
        tool: event.toolName,
        ok: event.isError !== true,
        ms: typeof event.durationMs === "number" ? Math.round(event.durationMs) : null,
        cwd: ctx?.cwd ?? null,
        session: ctx?.sessionManager?.getSessionId?.() ?? null,
      };
      if (event.parentToolCallId) rec.nested = true;
      fs.appendFileSync(paths.calls, JSON.stringify(rec) + "\n");
    } catch {
      /* best effort: never break a tool call because of stats */
    }
  });

  // User-only command: slash commands are never sent to the model.
  pi.registerCommand("tool-stats", {
    description: "Show tool call usage stats (pi-stats); optional arg: days",
    handler: async (args: string, ctx: any) => {
      try {
        const days = Number.parseInt(String(args ?? "").trim(), 10);
        const calls = readCalls(paths.calls);
        const knownTools = readKnownTools(paths.tools);
        const summary = summarize(calls, {
          days: Number.isFinite(days) && days > 0 ? days : null,
          knownTools,
        });
        ctx.ui.notify(formatReport(summary), "info");
      } catch (err) {
        ctx.ui.notify(`pi-stats: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
  });
}
