// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AgentKind } from "../../shared/chat";
import type { ConvLimit, ConvStatus, PlanItem } from "../../shared/conversation";
import { linesBack } from "./reader";

/**
 * Where a conversation stands, read from the end of its transcript (and, for Claude, its task list on disk): never
 * the whole file, which can be a hundred megabytes. What the last few megabytes don't hold is left out.
 */

/** How far back the transcript is read for the model, the context and a plan. */
const SCAN_BYTES = 4 * 1024 * 1024;
const CHUNK = 256 * 1024;

const STATUSES = new Set(["pending", "in_progress", "completed"]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const planItem = (text: unknown, status: unknown): PlanItem | null =>
  typeof text === "string" && text.trim() && typeof status === "string" && STATUSES.has(status) ? { text: text.trim(), status: status as PlanItem["status"] } : null;

/**
 * Claude Code keeps a session's tasks (TaskCreate, TaskUpdate) one file each under its config folder,
 * `<config>/tasks/<session>/<id>.json`, the transcript being `<config>/projects/<project>/<session>.jsonl`.
 */
async function claudeTasks(transcript: string): Promise<PlanItem[] | null> {
  const dir = join(dirname(dirname(dirname(transcript))), "tasks", basename(transcript, ".jsonl"));
  const names = await readdir(dir).catch(() => null);
  if (!names) return null;
  const tasks = await Promise.all(names.filter((n) => /^\d+\.json$/.test(n)).map(async (n) => {
    try {
      const t = JSON.parse(await readFile(join(dir, n), "utf8")) as { id?: unknown; subject?: unknown; status?: unknown };
      const item = planItem(t.subject, t.status);
      return item ? { n: Number(n.slice(0, -5)), item } : null;
    } catch {
      return null;
    }
  }));
  const listed = tasks.filter((t): t is { n: number; item: PlanItem } => t !== null).sort((a, b) => a.n - b.n);
  return listed.length > 0 ? listed.map((t) => t.item) : null;
}

/** Sums a Claude request's input: what was sent fresh, written to the cache and read from it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function claudeContext(usage: any): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const n = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].reduce((s, k) => s + (typeof usage[k] === "number" ? usage[k] : 0), 0);
  return n > 0 ? n : undefined;
}

/** What one row says, newest first: each field is taken from the newest row that has it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function claudeRow(row: any, s: ConvStatus): void {
  if (row?.type !== "assistant" || row.isSidechain) return;
  const m = row.message;
  if (s.model === undefined && typeof m?.model === "string" && m.model !== "<synthetic>") {
    s.model = m.model;
    const effort = row.effort ?? row.perTurnEffort;
    if (typeof effort === "string") s.effort = effort;
    const context = claudeContext(m.usage);
    if (context !== undefined) s.context = context;
  }
  if (s.plan === undefined && Array.isArray(m?.content)) {
    for (const b of m.content) {
      if (b?.type === "tool_use" && b.name === "TodoWrite" && Array.isArray(b.input?.todos)) {
        s.plan = b.input.todos.map((t: { content?: unknown; status?: unknown }) => planItem(t?.content, t?.status)).filter((t: PlanItem | null): t is PlanItem => t !== null);
      }
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function codexRow(row: any, s: ConvStatus): void {
  const p = row?.payload;
  if (!p || typeof p !== "object") return;
  if (row.type === "turn_context" && s.model === undefined && typeof p.model === "string") {
    s.model = p.model;
    if (typeof p.effort === "string") s.effort = p.effort;
  } else if (row.type === "event_msg" && p.type === "token_count" && s.context === undefined) {
    const last = p.info?.last_token_usage;
    if (typeof last?.input_tokens === "number") s.context = last.input_tokens;
    if (typeof p.info?.model_context_window === "number") s.window = p.info.model_context_window;
    const limits: ConvLimit[] = [];
    for (const w of [p.rate_limits?.primary, p.rate_limits?.secondary]) {
      if (typeof w?.used_percent === "number" && typeof w.window_minutes === "number") {
        limits.push({ minutes: w.window_minutes, used: w.used_percent, ...(typeof w.resets_at === "number" ? { resetsAt: w.resets_at } : {}) });
      }
    }
    if (limits.length > 0) s.limits = limits;
  } else if (row.type === "response_item" && p.type === "function_call" && p.name === "update_plan" && s.plan === undefined) {
    try {
      const a = JSON.parse(String(p.arguments));
      if (Array.isArray(a?.plan)) s.plan = a.plan.map((t: { step?: unknown; status?: unknown }) => planItem(t?.step, t?.status)).filter((t: PlanItem | null): t is PlanItem => t !== null);
    } catch { /* not JSON */ }
  }
}

/** Lines worth parsing: the rest are skipped unread, so a long scan costs little. */
const WANTED: Record<AgentKind, RegExp> = {
  claude: /"type":"assistant"/,
  codex: /"type":"(?:turn_context|event_msg|response_item)"/,
};
const DONE = (s: ConvStatus, kind: AgentKind) => s.model !== undefined && (kind === "claude" || s.context !== undefined) && s.plan !== undefined;

/** Reads `path`'s status; the same file at the same size gives the same answer without a read. */
export function createStatusReader() {
  const cache = new Map<string, { size: number; mtime: number; status: ConvStatus }>();
  return async function readStatus(kind: AgentKind, path: string): Promise<ConvStatus> {
    const st = await stat(path).catch(() => null);
    if (!st) return {};
    const had = cache.get(path);
    // A task's file changes with no new row only when the tool that changed it is mid-write: the row follows.
    if (had && had.size === st.size && had.mtime === st.mtimeMs) return had.status;
    // Grown since the last look: only the new rows are read, and what they don't say is as it was.
    const from = had && st.size > had.size ? had.size : 0;
    const s: ConvStatus = {};
    // A last row still being written is read again whole next time.
    let readTo = st.size;
    const fh = await open(path, "r");
    try {
      const counter = { n: 0 };
      for await (const line of linesBack(fh, st.size, CHUNK, counter)) {
        if (line.offset < from) break;
        if (!line.terminated) {
          readTo = line.offset;
          continue;
        }
        if (WANTED[kind].test(line.text)) {
          let row: unknown;
          try { row = JSON.parse(line.text); } catch { continue; }
          if (kind === "claude") claudeRow(row, s);
          else codexRow(row, s);
        }
        if (DONE(s, kind) || counter.n >= SCAN_BYTES) break;
      }
    } finally {
      await fh.close();
    }
    if (from > 0) {
      // A newer request's model comes with its own effort (and, for Claude, context): an older one's is not kept for it.
      const own = s.model === undefined ? [] : kind === "claude" ? ["effort", "context"] : ["effort"];
      for (const [k, v] of Object.entries(had!.status)) if (!(k in s) && !own.includes(k)) (s as Record<string, unknown>)[k] = v;
    }
    // Claude's tasks are read whole each time: a few small files.
    const tasks = kind === "claude" ? await claudeTasks(path) : null;
    if (tasks) s.plan = tasks;
    cache.set(path, { size: readTo, mtime: st.mtimeMs, status: s });
    // A few dozen conversations open in a day; the oldest looks go first.
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
    return s;
  };
}
