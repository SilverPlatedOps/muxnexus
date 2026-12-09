// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import type { Card, ConvItem, Live, StepResult } from "../../shared/conversation";
import type { ConvAdapter, KeyPlan } from "./adapter";
import { afterHeader, clip, hashId, inputText, peerOf, stepSummary, textOf } from "./items";
import { codexScript, patchFiles } from "../../shared/steps";
import {
  allDim, arrowsTo, beforeImages, blank, block, cardOption, findRow, findRowBack, fingerprint, highlighted, lastFilled, lasting, nextFilled, optionRow,
  paneLines, rowKey, scanOptions, secondsOf, squeezed, UNREADABLE, type PaneLine, type PaneRead,
} from "./pane";

type Out = (ConvItem | StepResult)[];

/**
 * Context the harness injects as a user message (instructions, the note after an interrupt, an automation's
 * heartbeat, what the Codex app adds about the page in view); never the user's words.
 */
const INJECTED = /^\s*(?:<(?:environment_context|user_instructions|turn_aborted|heartbeat|external_codex_apps_[a-z_]+)>|# AGENTS\.md instructions)/;

/** What an `exec` script does, in a line, and the labels it gave its commands (shown in place of the line). */
function execSummary(input: string): { summary: string; detail?: string } {
  const { commands, patches } = codexScript(input);
  const files = [...new Set(patches.flatMap(patchFiles))];
  const ran = commands.length === 1 ? "a command" : `${commands.length} commands`;
  if (files.length > 0) {
    const summary = `Edited ${clip(files.join(", "), 70)}`;
    return commands.length ? { summary, detail: `${summary} and ran ${ran}` } : { summary };
  }
  if (commands.length === 0) return { summary: "Ran a script" };
  const first = commands[0]!;
  if (commands.length === 1) return first.label ? { summary: stepSummary("Bash", { command: first.cmd }), detail: clip(first.label, 120) } : { summary: stepSummary("Bash", { command: first.cmd }) };
  const labels = commands.map((c) => c.label).filter((l): l is string => !!l);
  return { summary: `Ran ${commands.length} commands`, detail: clip(labels.length ? labels.join(" · ") : commands.map((c) => c.cmd.split("\n")[0]!).join(" · "), 120) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function call(p: any, at: string): Out {
  let input = "";
  let line: { summary: string; detail?: string };
  const tool = String(p.name ?? "tool");
  if (p.type === "custom_tool_call") {
    input = typeof p.input === "string" ? p.input : inputText(p.input);
    if (tool === "apply_patch") {
      const files = patchFiles(input);
      line = { summary: files.length ? `Edited ${clip(files.join(", "), 70)}` : "Edited files" };
    } else line = execSummary(input);
  } else {
    input = typeof p.arguments === "string" ? p.arguments : inputText(p.arguments);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let a: any = null;
    try { a = JSON.parse(input); } catch { /* not JSON: no command */ }
    const command = Array.isArray(a?.command) ? a.command.join(" ") : String(a?.cmd ?? a?.command ?? "");
    line = { summary: command ? stepSummary("Bash", { command }) : stepSummary(tool, a) };
  }
  const id = String(p.call_id ?? hashId(at + p.type + tool + input));
  return [{ id, kind: "step", at, tool, ...line, input }];
}

/**
 * Whether a tool's output says it went wrong: stopped by the user, a script that threw, or a command that exited
 * non-zero. Codex's code-mode `exec` prints `Script completed|failed`, then, for a script that ran one command,
 * that command's own result as JSON (`{"exit_code":1,…}`); a script of several prints one line each, which say
 * nothing as plain about the whole, so those count as done. The plain `exec_command` result starts
 * `Process exited with code 1` (maybe after a `Chunk ID:` and a `Wall time:` row), the older `shell` one is
 * JSON with `metadata.exit_code`.
 */
export function codexOk(output: string): boolean {
  if (/^(?:aborted by user|Script failed\b)/.test(output)) return false;
  const code = (n: unknown) => typeof n === "number" && n !== 0;
  const exited = /^(?:[A-Z][\w ]*: [^\n]*\n){0,3}(?:Process exited with code|Exit code:) (-?\d+)/.exec(output);
  if (exited) return Number(exited[1]) === 0;
  const json = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };
  const script = /^Script completed\n(?:Wall time [^\n]*\n)?Output:\n([\s\S]*)$/.exec(output);
  const body = (script ? script[1]! : output).trim();
  if (!body.startsWith("{") || !body.endsWith("}")) return true;
  const o = json(body);
  return !(code(o?.exit_code) || code(o?.metadata?.exit_code));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowItems(row: any): Out {
  try {
    if (!row || typeof row !== "object") return [];
    const at = String(row.timestamp ?? "");
    const p = row.payload;
    if (!p || typeof p !== "object") return [];
    if (row.type === "event_msg") {
      return p.type === "turn_aborted" ? [{ id: hashId(at + "turn_aborted"), kind: "notice", at, text: "Interrupted" }] : [];
    }
    if (row.type !== "response_item") return [];
    if (p.type === "message" && Array.isArray(p.content)) {
      // Messages carry no id, and several can share a timestamp (a forked agent's copied history): their words tell them apart.
      const idOf = (text: string) => hashId(at + p.type + p.role + text);
      if (p.role === "assistant") {
        const text = p.content.filter((b: any) => b?.type === "output_text" && typeof b.text === "string").map((b: any) => b.text).join("");
        return text ? [{ id: idOf(text), kind: "agent", at, text }] : [];
      }
      if (p.role === "user") {
        const text = p.content.filter((b: any) => b?.type === "input_text" && typeof b.text === "string").map((b: any) => b.text).join("");
        if (!text || INJECTED.test(text)) return [];
        const id = idOf(text);
        const from = peerOf(text);
        return [from !== null ? { id, kind: "peer", at, text: afterHeader(text), from } : { id, kind: "you", at, text }];
      }
      return [];
    }
    if (p.type === "custom_tool_call" || p.type === "function_call") return call(p, at);
    if ((p.type === "custom_tool_call_output" || p.type === "function_call_output") && typeof p.call_id === "string") {
      const output = textOf(p.output);
      return [{ id: p.call_id, kind: "step-result", ok: codexOk(output), output, at }];
    }
    return [];
  } catch {
    return [];
  }
}

// --- Reading the pane (the Codex checks doc, "Implications for the builder") ---
//
// The composer is the last `›` row, drawn plain (a submitted prompt's `›` is
// dim, a dialog's selected row reversed), with only the status line below. A
// dialog replaces it.

const APPROVAL = "Would you like to run the following command?";
const APPROVAL_FOOTER = "Press enter to confirm or esc to cancel";
const HOTKEYS = ["y", "p", "esc"];
/** `• Working (7s • esc to interrupt)`, maybe followed by ` · 1 background terminal running · /ps to view …`. */
const WORKING = /^• \S.*\(\d[^)]*esc to interrupt\)(?: · .*)?$/u;

const option = (t: string) => optionRow(t, "›") !== null;
/** Rows of the dialog's block: `  Environment: local`, `  Reason: …` (the model's own words), `  $ touch probe.txt`. */
const KEYED = /^ {2}(Environment: |Reason: |\$ )/u;
/** A row wrapped from the one above: a narrow pane carries on at the block's own indent (measured at 80 columns). */
const WRAPPED = /^ {2,}\S/u;

/**
 * The `$ ` row of the approval whose options start at row `options`, or -1.
 * The block above the options runs up to the header with no gap and holds,
 * in order, `Environment:` / `Reason:` rows, then one `$ ` row, each
 * optionally wrapped, with blank rows between. Anything else: not this dialog.
 * A wrapped row follows its row with no blank between; one under the header, or
 * after a blank row, is not a wrap.
 */
function commandRow(texts: string[], options: number): number {
  let head = options - 1;
  while (head >= 0 && texts[head] !== `  ${APPROVAL}` && (blank(texts[head]!) || KEYED.test(texts[head]!) || WRAPPED.test(texts[head]!))) head--;
  if (head < 0 || texts[head] !== `  ${APPROVAL}`) return -1;
  let cmd = -1;
  for (let i = head + 1; i < options; i++) {
    const t = texts[i]!;
    if (blank(t)) continue;
    if (!KEYED.test(t)) {
      if (!WRAPPED.test(t) || i === head + 1 || blank(texts[i - 1]!)) return -1;
      continue;
    }
    // Only one command, and nothing keyed after it.
    if (cmd >= 0) return -1;
    if (t.startsWith("  $ ")) cmd = i;
  }
  return cmd;
}

function approval(texts: string[]): Card | null {
  const last = lastFilled(texts);
  if (last < 0 || texts[last]!.trim() !== APPROVAL_FOOTER) return null;
  const end = findRowBack(texts, (t) => !blank(t), last);
  // The list starts at the nearest `1.` above its last row; a label too long for the pane wraps under itself.
  const start = end < 0 ? -1 : findRowBack(texts, (t) => optionRow(t, "›")?.index === 1, end + 1);
  const scan = start < 0 ? null : scanOptions(texts, start, "›", undefined, undefined, true);
  if (!scan || scan.end !== end + 1) return null;
  const opts = scan.options;
  const keyed = opts.map((o) => /^(.+) \((\w+)\)$/u.exec(o.label));
  if (opts.length !== HOTKEYS.length || keyed.some((m, k) => m?.[2] !== HOTKEYS[k])) return null;
  const labels = keyed.map((m) => m![1]!);
  if (!labels[0]!.startsWith("Yes") || !lasting(labels[1]!) || !labels[2]!.startsWith("No")) return null;
  const cmd = commandRow(texts, start);
  if (cmd < 0) return null;
  // The whole block under the header: Environment and Reason (the model's case for the command) are what the user
  // decides on, and a prompt with either changed is another prompt.
  const head = texts.lastIndexOf(`  ${APPROVAL}`, cmd);
  if (head < 0) return null;
  const detail = block(texts, head + 1, start, 2).split("\n").filter((t) => t.trim() !== "").join("\n");
  const options = opts.map((o, k) => cardOption(o, { label: labels[k], secondary: k === 1, takesText: k === 2 }));
  return {
    kind: "approval", title: APPROVAL, detail, options, fingerprint: fingerprint([APPROVAL, detail, ...options.map((o) => o.label)]),
    ...highlighted(opts),
  };
}

/**
 * The composer: the last plain `›` row, and the status line's block at the
 * bottom of the screen after a blank row. Its rows run from the `›` row to
 * that blank row; blank rows among them are a draft's own (paragraphs). Null
 * when there is none (a dialog is up, or the screen holds something else), so
 * a submitted prompt is never taken for it.
 */
function composer(lines: PaneLine[], texts: string[]): { row: number; end: number } | null {
  const last = lastFilled(texts);
  const row = findRowBack(texts, (t) => /^›( |$)/u.test(t), last + 1);
  if (row < 0 || lines[row]!.dim[0] || lines[row]!.highlight[0] || option(texts[row]!)) return null;
  // The status block: the filled rows at the bottom, back to a blank row (the composer's own rows are above it).
  let status = last;
  while (status > row && !blank(texts[status - 1]!)) status--;
  if (status <= row) return null;
  let end = status - 1;
  while (end > row + 1 && blank(texts[end - 1]!)) end--;
  return { row, end };
}

function draftIn(lines: PaneLine[], texts: string[], { row, end }: { row: number; end: number }): Pick<PaneRead, "draft" | "draftText" | "draftRows"> {
  const more = texts.slice(row + 1, end);
  if (!more.every((t) => t === "" || t.startsWith("  "))) return { draft: "unknown", draftRows: lines.slice(row, end).map(rowKey) };
  if (more.length === 0 && allDim(lines[row]!, 2)) return { draft: "empty" };
  return { draft: "text", draftText: [texts[row]!.slice(2), ...more.map((t) => t.slice(2))].join("\n") };
}

const TRUST_HEAD = "Folder access";
const TRUST_ASK = "Trust this folder?";
const TRUST_FOOTER = "enter continue · esc back";

/**
 * The question before the first prompt in a folder not trusted yet (0.167.1):
 * `Folder access`, the folder, `Trust this folder? …`, then `› 1. Trust and
 * continue` / `2. Back to Agent Command Center` above the footer. Trust leads;
 * the way back is offered quietly.
 */
function trust(texts: string[]): Card | null {
  const last = lastFilled(texts);
  if (last < 0 || texts[last]!.trim() !== TRUST_FOOTER) return null;
  const head = findRowBack(texts, (t) => t.trim() === TRUST_HEAD, last);
  const ask = head < 0 ? -1 : findRow(texts, (t) => t.trim().startsWith(TRUST_ASK), head + 1, last);
  const first = ask < 0 ? -1 : findRow(texts, option, ask + 1, last);
  const scan = first < 0 ? null : scanOptions(texts, first, "›");
  if (!scan || scan.options.length < 2 || nextFilled(texts, scan.end, last) >= 0) return null;
  const folder = texts.slice(head + 1, ask).map((t) => t.trim()).join("");
  if (!folder) return null;
  const options = scan.options.map((o, k) => cardOption(o, { secondary: k > 0 }));
  return {
    kind: "trust", title: TRUST_ASK, detail: folder, options,
    fingerprint: fingerprint(["trust", folder, ...options.map((o) => o.label)]), ...highlighted(scan.options),
  };
}

function readPane(ansi: string): PaneRead {
  try {
    const lines = paneLines(ansi);
    const texts = lines.map((l) => l.text.trimEnd());
    const dialog = approval(texts) ?? trust(texts);
    if (dialog) return { dialog, unrecognised: false, draft: "unknown", working: false };
    const box = composer(lines, texts);
    if (!box) return { ...UNREADABLE };
    return { dialog: null, unrecognised: false, ...draftIn(lines, texts, box), working: texts.slice(0, box.row).some((t) => WORKING.test(t)) };
  } catch {
    return { ...UNREADABLE };
  }
}

// --- The words pasted (codex-fixes-2 fix 3) ---

/** Measured on 0.167.1: a paste of more than 1000 characters (code points, line breaks included) shows as `[Pasted Content N chars]`. */
const PASTED = /^\[Pasted Content (\d+) chars\]$/u;
const FOLD_CHARS = 1000;

function shows(shown: string, words: string, images = 0): boolean {
  const rest = beforeImages(shown, images);
  if (rest === null) return false;
  // Images alone: nothing before them.
  if (images > 0 && words.trim() === "") return squeezed(rest) === "";
  const folded = PASTED.exec(rest.trim());
  const chars = [...words].length;
  if (folded) return chars > FOLD_CHARS && Number(folded[1]) === chars;
  return squeezed(rest) !== "" && squeezed(rest) === squeezed(words);
}

function owns(r: PaneRead, words: string, images = 0): boolean {
  return !r.dialog && !r.unrecognised && r.draft === "text" && shows(r.draftText ?? "", words, images);
}

// --- Answering (the Codex checks doc, "Key map for the approval dialog") ---

/** The approval's own hotkeys, which act at once wherever the highlight is. */
const APPROVAL_KEYS = ["y", "p", "Escape"];

function keysFor(card: Card, option: number, hasText: boolean): KeyPlan | null {
  if (card.kind === "trust") {
    const keys = hasText ? null : arrowsTo(card, option);
    return keys ? { keys } : null;
  }
  const o = card.options.find((x) => x.index === option);
  if (card.kind !== "approval" || !o || (hasText && !o.takesText)) return null;
  // The dialog has no field for the words: declining ends the turn, and they go as the next message.
  return hasText ? { keys: ["Escape"], followUp: true } : { keys: [APPROVAL_KEYS[option - 1]!] };
}

// --- Screen's token ---

/** The working row's elapsed time: `(7s • esc to interrupt)`, `(1m 04s • esc to interrupt)`. */
const ELAPSED = /\((?:\d+[hms] ?)+ • esc to interrupt\)/u;

/**
 * The screen's rows as a Screen key's token sees them. Over 75 s on 0.167.1
 * nothing on an idle composer or an approval changed on its own; a turn's
 * working row (`• Working (7s • esc to interrupt)`, or another verb) ticks
 * its elapsed time each second and pulses its bullet's colour, measured a
 * second apart. In that row those read steady, its words still count.
 */
function steady(lines: PaneLine[]): string[] {
  return lines.map((l) => {
    const text = l.text.trimEnd();
    return WORKING.test(text) && ELAPSED.test(text) ? `\u0001working ${text.replace(ELAPSED, "(# • esc to interrupt)")}` : rowKey(l);
  });
}

// C-c empties the composer, and a running turn carries on (unlike Claude's).
/**
 * A working Codex, for the phone to show: its own count of the turn's seconds, from its working row
 * (`• Working (1m 04s • esc to interrupt)`). No rows of its screen: what it draws while it writes was not measured.
 */
function live(ansi: string): Live | null {
  try {
    const lines = paneLines(ansi);
    const texts = lines.map((l) => l.text.trimEnd());
    if (approval(texts) ?? trust(texts)) return null;
    const box = composer(lines, texts);
    const row = box ? texts.slice(0, box.row).findLast((t) => WORKING.test(t)) : undefined;
    if (!row) return null;
    const elapsed = secondsOf(/\(((?:\d+[hms] ?)+) • esc to interrupt\)/u.exec(row)?.[1] ?? "");
    return { phase: "working", ...(elapsed !== undefined ? { elapsed } : {}), rows: [] };
  } catch {
    return null;
  }
}

export const codexAdapter: ConvAdapter = { kind: "codex", rowItems, readPane, live, keysFor, clearDraft: ["C-c"], steady, owns, shows };
