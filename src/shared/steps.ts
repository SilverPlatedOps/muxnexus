// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

/**
 * A step's input read for a person: a tool's name in words, what a Codex script runs and edits, and an edit as the
 * lines it changed. Shared: the server words a step's line with it, the page draws an opened edit with it.
 */

export interface EditRow { kind: "hunk" | "add" | "del" | "ctx" | "note"; text: string }
/** An edit as the lines it took out and put in, under a row naming each file. */
export interface Edit { rows: EditRow[]; added: number; removed: number }

/** At most this many rows are drawn of one step's edit; a note says how many more. */
export const EDIT_ROWS = 400;
/** Unchanged lines kept on either side of a change. */
const CONTEXT = 2;

const base = (path: string) => path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? path;

/** `ToolSearch` → `Tool search`; `send_message` → `Send message`. */
function words(name: string): string {
  const w = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
  return w ? w[0]!.toUpperCase() + w.slice(1) : name;
}

/**
 * A tool's name as a person says it: an MCP tool as its server and what it does (`mcp__claude_ai_Trello__trelloWriteCard`
 * → `Trello: write card`), a built-in one in words (`ToolSearch` → `Tool search`).
 */
export function toolName(tool: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (!mcp) return words(tool);
  const server = mcp[1]!.replace(/^claude_ai_/, "").replace(/^plugin_[^_]+_/, "").replace(/_/g, " ");
  // `trelloWriteCard` on Trello: the server's name again is no news.
  const squeezed = server.replace(/[\s_-]+/g, "").toLowerCase();
  let name = mcp[2]!;
  if (name.toLowerCase().startsWith(squeezed) && name.length > squeezed.length) name = name.slice(squeezed.length);
  return `${server}: ${words(name).toLowerCase()}`;
}

/** A JS string literal's value: double-quoted, as Codex writes them. Null when it isn't one JSON can read. */
function literal(s: string): string | null {
  try {
    return JSON.parse(s.replace(/\\'/g, "'")) as string;
  } catch {
    return null;
  }
}

const STRING = String.raw`"(?:[^"\\]|\\.)*"`;

export interface CodexScript {
  /** The commands it runs, with the label it gave each where it named them (`["repo status", {cmd:"git status"}]`). */
  commands: { label?: string; cmd: string }[];
  /** The patches it applies, as `apply_patch` takes them. */
  patches: string[];
}

/** What a Codex code-mode script (`exec`'s input) does: its commands and its patches, as far as they are plain to read. */
export function codexScript(input: string): CodexScript {
  const commands: CodexScript["commands"] = [];
  const labelled = new RegExp(String.raw`\[\s*(${STRING})\s*,\s*\{\s*cmd\s*:\s*(${STRING})`, "g");
  const labels = new Map<number, string>();
  for (const m of input.matchAll(labelled)) {
    const label = literal(m[1]!);
    if (label) labels.set(m.index! + m[0].length - m[2]!.length, label);
  }
  for (const m of input.matchAll(new RegExp(String.raw`\bcmd\s*:\s*(${STRING})`, "g"))) {
    const cmd = literal(m[1]!);
    const label = labels.get(m.index! + m[0].length - m[1]!.length);
    if (cmd !== null) commands.push(label ? { label, cmd } : { cmd });
  }
  const patches: string[] = [];
  for (const m of input.matchAll(new RegExp(String.raw`\bapply_patch\s*\(\s*(${STRING})`, "g"))) {
    const patch = literal(m[1]!);
    if (patch !== null) patches.push(patch);
  }
  return { commands, patches };
}

/** The files a patch touches, by name, in order. */
export function patchFiles(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => base(m[1]!.trim()));
}

/** A patch in `apply_patch`'s own format as rows: each file named, its `@@` sections, the lines out and in. */
function patchRows(patch: string, rows: EditRow[]): void {
  for (const line of patch.split("\n")) {
    const file = /^\*\*\* (Update|Add|Delete) File: (.+)$/.exec(line);
    if (file) {
      const name = base(file[2]!.trim());
      rows.push(file[1] === "Update" ? { kind: "hunk", text: name } : { kind: "hunk", text: `${name} (${file[1] === "Add" ? "new file" : "deleted"})` });
      continue;
    }
    const moved = /^\*\*\* Move to: (.+)$/.exec(line);
    if (moved) rows.push({ kind: "note", text: `moved to ${base(moved[1]!.trim())}` });
    else if (line.startsWith("***")) continue;
    else if (line.startsWith("@@")) {
      const at = line.slice(2).trim();
      if (at) rows.push({ kind: "note", text: at });
    } else if (line.startsWith("+")) rows.push({ kind: "add", text: line.slice(1) });
    else if (line.startsWith("-")) rows.push({ kind: "del", text: line.slice(1) });
    else if (line.startsWith(" ")) rows.push({ kind: "ctx", text: line.slice(1) });
  }
}

/** `before` → `after` as rows: the lines that differ, between the same first and last lines kept as context. */
function lineRows(before: string, after: string, rows: EditRow[]): void {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  for (const t of a.slice(Math.max(0, head - CONTEXT), head)) rows.push({ kind: "ctx", text: t });
  for (const t of a.slice(head, a.length - tail)) rows.push({ kind: "del", text: t });
  for (const t of b.slice(head, b.length - tail)) rows.push({ kind: "add", text: t });
  for (const t of a.slice(a.length - tail, a.length - tail + CONTEXT)) rows.push({ kind: "ctx", text: t });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const str = (v: any): v is string => typeof v === "string";

/**
 * A step's edit as rows, or null for a step that edits nothing: Claude's Edit, MultiEdit and Write (their input as
 * JSON), Codex's patches (an `apply_patch` call, or those inside an `exec` script).
 */
export function editOf(tool: string, input: string): Edit | null {
  const rows: EditRow[] = [];
  if (tool === "apply_patch") patchRows(input, rows);
  else if (tool === "exec") {
    const { patches } = codexScript(input);
    if (patches.length === 0) return null;
    for (const p of patches) patchRows(p, rows);
  } else if (tool === "Edit" || tool === "MultiEdit" || tool === "Write") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let a: any;
    try { a = JSON.parse(input); } catch { return null; }
    if (!a || !str(a.file_path)) return null;
    if (tool === "Write") {
      if (!str(a.content)) return null;
      rows.push({ kind: "hunk", text: `${base(a.file_path)} (whole file)` });
      lineRows("", a.content, rows);
    } else {
      const edits = tool === "Edit" ? [a] : Array.isArray(a.edits) ? a.edits : [];
      for (const e of edits) {
        if (!e || !str(e.old_string) || !str(e.new_string)) continue;
        rows.push({ kind: "hunk", text: base(a.file_path) + (e.replace_all ? " (every match)" : "") });
        lineRows(e.old_string, e.new_string, rows);
      }
    }
  } else return null;
  if (rows.length === 0) return null;
  const added = rows.filter((r) => r.kind === "add").length;
  const removed = rows.filter((r) => r.kind === "del").length;
  if (rows.length > EDIT_ROWS) {
    const more = rows.length - EDIT_ROWS;
    rows.length = EDIT_ROWS;
    rows.push({ kind: "note", text: `${more} more line${more === 1 ? "" : "s"} not shown` });
  }
  return { rows, added, removed };
}
