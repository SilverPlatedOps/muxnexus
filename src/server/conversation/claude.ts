// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import type { Card, CardOption, ConvItem, Live, StepResult } from "../../shared/conversation";
import type { ConvAdapter, KeyPlan, QueueOp } from "./adapter";
import { afterHeader, clip, inputText, peerOf, plain, stepDetail, stepSummary, textOf } from "./items";
import {
  allDim, arrowsTo, beforeImages, blank, block, cardOption, findRow, findRowBack, fingerprint, footerOf, highlighted, indentOf, isRule, lastFilled, lasting, nextFilled,
  optionRow, paneLines, rowKey, scanOptions, secondsOf, squeezed, UNREADABLE, type PaneLine, type PaneOption, type PaneRead,
} from "./pane";

type Out = (ConvItem | StepResult)[];

const INTERRUPT = /^\[Request interrupted by user/;

/** What the first `<tag>…</tag>` in `text` holds, or "". */
const inside = (text: string, tag: string): string => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1] ?? "";

/**
 * What the harness writes in the user's turn, known by the tag it starts
 * with: a slash command and its output, a shell command typed with `!` and
 * what it printed (`parent` is the command's row), a background task's or
 * another agent's news. Undefined for anything else, the user's own words.
 */
function harness(id: string, at: string, text: string, parent: string | undefined): Out | undefined {
  switch (/^\s*<([a-z-]+)[\s>]/.exec(text)?.[1]) {
    case "command-name":
    case "command-message": {
      const name = plain(inside(text, "command-name")).trim();
      const args = plain(inside(text, "command-args")).trim();
      return name ? [{ id, kind: "notice", at, text: clip(args ? `${name} ${args}` : name, 120) }] : [];
    }
    case "local-command-stdout":
    case "local-command-stderr": {
      // What a slash command answered (`/model`: "Set model to Opus 5.5…"): the chat says so, as the terminal does.
      const tag = text.trimStart().startsWith("<local-command-stderr") ? "local-command-stderr" : "local-command-stdout";
      const said = plain(inside(text, tag)).replace(/\n{3,}/g, "\n\n").trim();
      return said && said !== "(no content)" ? [{ id, kind: "notice", at, text: clip(said, 600) }] : [];
    }
    case "local-command-caveat":
    // A task may report more than once, and the agent's reply says what came of it.
    case "task-notification":
      return [];
    case "agent-message":
      return [{ id, kind: "notice", at, text: "Message from another agent" }];
    case "bash-input": {
      const command = plain(inside(text, "bash-input"));
      return [{ id, kind: "step", at, tool: "Bash", summary: stepSummary("Bash", { command }), input: command }];
    }
    case "bash-stdout":
    case "bash-stderr": {
      if (!parent) return [];
      const out = plain(inside(text, "bash-stdout")).trimEnd();
      const err = plain(inside(text, "bash-stderr")).trimEnd();
      // No exit status is written down: only an error and nothing else counts as failed.
      return [{ id: parent, kind: "step-result", ok: out !== "" || err === "", output: [out, err].filter(Boolean).join("\n"), at }];
    }
    default:
      return undefined;
  }
}

/** A user's text: the human's own, a peer's message from a room, or what the harness wrote in the user's turn. */
function said(id: string, at: string, text: string, queued: boolean, parent?: string): Out {
  if (INTERRUPT.test(text)) return [{ id, kind: "notice", at, text: "Interrupted" }];
  const from = peerOf(text);
  if (from !== null) return [{ id, kind: "peer", at, text: afterHeader(text), from }];
  const written = harness(id, at, text, parent);
  if (written) return written;
  return [queued ? { id, kind: "you", at, text, queued: true } : { id, kind: "you", at, text }];
}

/**
 * Where an image the user sent was read from: Claude Code follows a message with images in it (pasted, or a path
 * pasted on its own) with a row of its own, one `[Image: source: <path>]` block per image. Measured on 2.1.325.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function imageSource(b: any): string[] {
  const m = b?.type === "text" && typeof b.text === "string" ? /^\[Image: source: (\/[^\n]+)\]$/u.exec(b.text) : null;
  return m ? [m[1]!] : [];
}

/**
 * The queue's rows (measured on 2.1.340): `enqueue` with the words as typed, image tokens and all; `dequeue`, the
 * oldest taken as the next turn, no words; `remove` with the words, taken into the turn going on
 * (`absorbed_mid_turn`) or otherwise out of the queue.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function queueOp(row: any): QueueOp | null {
  if (!row || typeof row !== "object" || row.type !== "queue-operation") return null;
  if (row.operation === "dequeue") return { op: "take" };
  if (typeof row.content !== "string") return null;
  if (row.operation === "enqueue") return { op: "add", text: row.content };
  if (row.operation === "remove") return { op: "drop", text: row.content };
  return null;
}

// Rows are whatever the agent wrote: read loosely, never throw.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowItems(row: any): Out {
  try {
    if (!row || typeof row !== "object" || row.isSidechain) return [];
    const at = String(row.timestamp ?? "");
    const uuid = String(row.uuid ?? at);
    if (row.type === "system") return row.subtype === "compact_boundary" ? [{ id: uuid, kind: "notice", at, text: "Conversation compacted" }] : [];
    if (row.type === "attachment") {
      const a = row.attachment;
      // Not on `isMeta`, which a room's message queued mid-turn carries too.
      if (a?.type !== "queued_command" || a.commandMode === "task-notification") return [];
      // With images the prompt is its blocks: the words (image tokens and all), then each image's data.
      const blocks: unknown[] | null = Array.isArray(a.prompt) ? a.prompt : null;
      const text = typeof a.prompt === "string" ? a.prompt
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        : blocks ? blocks.flatMap((b: any) => (b?.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n") : null;
      if (text === null) return [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const images = blocks ? blocks.filter((b: any) => b?.type === "image").length : 0;
      return said(uuid, at, text, true).map((it) => (it.kind === "you" && images > 0 ? { ...it, images } : it));
    }
    const content = row.message?.content;
    if (row.type === "user") {
      // Rows the harness marks as its own: a command's output (/context), a caveat, a compacted conversation's summary.
      const meta = row.isMeta === true || row.isCompactSummary === true || row.isVisibleInTranscriptOnly === true;
      const parent = typeof row.parentUuid === "string" ? row.parentUuid : undefined;
      if (typeof content === "string") return meta ? [] : said(uuid, at, content, row.promptSource === "queued", parent);
      if (!Array.isArray(content)) return [];
      const out: Out = [];
      const sent = meta ? content.flatMap((b) => imageSource(b)) : [];
      if (sent.length > 0) out.push({ id: uuid, kind: "images", at, paths: sent });
      const only = content.length === 1;
      content.forEach((b, i) => {
        const id = only ? uuid : `${uuid}:${i}`;
        if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
          out.push({ id: b.tool_use_id, kind: "step-result", ok: !b.is_error && !row.toolDenialKind, output: textOf(b.content), at });
        } else if (b?.type === "text" && typeof b.text === "string" && !meta) {
          out.push(...said(id, at, b.text, row.promptSource === "queued", parent));
        }
      });
      return out;
    }
    if (row.type === "assistant" && Array.isArray(content)) {
      const out: Out = [];
      const only = content.length === 1;
      content.forEach((b, i) => {
        const id = only ? uuid : `${uuid}:${i}`;
        if (b?.type === "text" && typeof b.text === "string" && b.text) out.push({ id, kind: "agent", at, text: b.text });
        else if (b?.type === "tool_use" && typeof b.id === "string") {
          const tool = String(b.name ?? "tool");
          const detail = stepDetail(tool, b.input);
          out.push({ id: b.id, kind: "step", at, tool, summary: stepSummary(tool, b.input), ...(detail ? { detail } : {}), input: inputText(b.input) });
        }
      });
      return out;
    }
    return [];
  } catch {
    return [];
  }
}

// --- Reading the pane (the Claude checks doc, "Reading the pane (fail closed)") ---
//
// The prompt is the box between the last two `───` rules. A dialog replaces
// it, and each dialog is matched whole, anchored at the bottom of the screen:
// any row out of place (a focused text field, a changed footer, a row under
// a label that isn't its wrap) and it's unrecognised. A narrow pane wraps its
// own rows (a label under itself, a tip, a footer); only those wraps are read. A dialog whose row for the user's words has
// focus is read on its own (`field`), as the same dialog, so an answer can
// check its words go into that field and nowhere else.

/** Claude's dim hint in an empty prompt while messages wait to go. */
const QUEUED = "Press up to edit queued messages";
/** `✽ Frosting… (9s · ↓ 82 tokens)`; the glyph cycles. Idle reads `✻ Baked for 24s · done …`. */
const SPINNER = /^\S \S.*… \(\d/u;
/** 2.1.341 writes its keys in lower case and adds a way to report the prompt; Tab amends the highlighted row. */
const PERMISSION_FOOTERS = ["Esc to cancel · Tab to amend", "tab to amend · ctrl+x r to report unwanted prompt · esc to cancel", "tab to amend · esc to cancel"];
const PERMISSION_FIELD_FOOTERS = ["Esc to cancel", "ctrl+x r to report unwanted prompt · esc to cancel", "esc to cancel"];
/** 2.1.341, a prompt a rule asked for: why, over the question. `Rule Bash from command line arguments says to ask.` */
const RULE_SAYS = /^Rule .+ says to ask\.$/u;
const RULE_HINT = "/permissions to update rules";
const QUESTION_FOOTER = "Enter to select · Tab/Arrow keys to navigate · Esc to cancel";
const QUESTION_FIELD_FOOTER = "Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in Vim · Esc to cancel";
/** A call with one question: no tabs to move between. */
const ONE_QUESTION_FOOTER = "Enter to select · ↑/↓ to navigate · Esc to cancel";
const ONE_QUESTION_FIELD_FOOTER = "Enter to select · ↑/↓ to navigate · ctrl+g to edit in Vim · Esc to cancel";
const QUESTION_OTHER = "Type something.";
/** A multi-select question's rows (2.1.332): `[ ] apple`, `[✔] apple` once ticked; its own field reads without the period. */
const CHECKBOX = /^\[([ ✔])\] /u;
const MULTI_OTHER = "Type something";
/** The unnumbered row under a multi-select question's field: Next, or Submit on the call's last question. */
const MULTI_DONE = /^(Next|Submit)$/u;
const PLAN_FOOTER = "ctrl+g to edit in Vim · ";
const PLAN_FEEDBACK = "Tell Claude what to change";
const PLAN_HINT = "shift+tab to approve with this feedback";
const PLAN_ASK = "Claude has written up a plan and is ready to execute. Would you like to proceed?";
/** A scroll mark at a row's right edge, after a gap: there is more above or below. */
const SCROLLS = / {2,}[↑↓]$/u;
/** 2.1.341 asks only this, under a `▔` border, the plan set in by two more columns; its footer ends `· esc to cancel`. */
const PLAN_ASK_341 = "Would you like to proceed?";
/** 2.1.323 draws it under a Bash permission's title, over the command's description. */
const BASH_TIP = 'Tip: auto mode handles these prompts for you — choose "switch to auto mode" below';
/** One sentence, its only `?` at the end: `Do you want to proceed?`, `Do you want to create notes.txt?`. */
const PERMISSION_ASK = /^Do you want to [^?]+\?$/u;

const rule = (t: string) => isRule(t, "─");
/** The prompt box's top rule once the session has a name (`/rename`): `───── Campaign Packages ─`. */
const titledRule = (t: string) => /^─{10,} \S(?:.*\S)? ─{1,3}$/u.test(t.trim());
const topRule = (t: string) => rule(t) || titledRule(t);
const dashes = (t: string) => isRule(t, "╌");
const option = (t: string) => optionRow(t, "❯") !== null;

interface Box { top: number; bottom: number }

/** The prompt box: the rows strictly between rules `top` and `bottom`. */
function inputBox(texts: string[]): Box | null {
  const bottom = findRowBack(texts, rule, texts.length);
  const top = findRowBack(texts, topRule, bottom);
  if (top < 0 || bottom - top < 2) return null;
  const head = texts[top + 1]!;
  // The box's `❯` is followed by a no-break space (trimmed away when the box is empty); a submitted
  // prompt's in the history, and a dialog's selected row, by a plain one. Anything else is not the box.
  if (head !== "❯" && !head.startsWith("❯\u00a0")) return null;
  if (!texts.slice(top + 2, bottom).every((t) => t === "" || t.startsWith("  "))) return null;
  return { top, bottom };
}

/**
 * What Claude draws around its prompt box, never in the conversation above it: the permission mode in the footer
 * under the box (`⏵⏵ auto mode on`, `⏸ plan mode on`; "default" when it names none) and, on the row right over the
 * box, `✔ Update installed · Restart to update`. Null with no box on screen (a dialog up, a shell).
 */
export function aroundPrompt(ansi: string): { mode: string; update: boolean } | null {
  const texts = paneLines(ansi).map((l) => l.text.trimEnd());
  const box = inputBox(texts);
  if (!box) return null;
  let mode = "default";
  for (const t of texts.slice(box.bottom + 1)) {
    const m = /(?:⏵⏵|⏸)\s+(.+?)\s+on\b/u.exec(t);
    if (m) {
      mode = m[1]!.trim();
      break;
    }
  }
  const over = texts[box.top - 1] ?? "";
  return { mode, update: /✔ Update installed · Restart to update$/u.test(over) };
}

function draftIn(lines: PaneLine[], texts: string[], box: Box): Pick<PaneRead, "draft" | "draftText" | "queued"> {
  const rest = texts[box.top + 1]!.slice(2);
  const more = texts.slice(box.top + 2, box.bottom).map((t) => t.slice(2));
  // The hint for messages waiting to go, dim: the prompt itself is empty, and a message typed now is queued too.
  if (more.length === 0 && rest.trim() === QUEUED && allDim(lines[box.top + 1]!, 2)) return { draft: "empty", queued: true };
  if (more.length === 0 && allDim(lines[box.top + 1]!, 2)) return { draft: "empty" };
  return { draft: "text", draftText: [rest, ...more].join("\n").replace(/\n+$/, "") };
}

function workingAround(texts: string[], box: Box): boolean {
  if (texts.slice(box.bottom + 1).some((t) => t.includes("esc to interrupt"))) return true;
  // The spinner is the last unindented row above the box (a `⎿  Tip:` may sit under it).
  const row = findRowBack(texts, (t) => t !== "" && !/^\s/.test(t), box.top);
  return row >= 0 && SPINNER.test(texts[row]!);
}

/** The rows between the content and the first option: one sentence, which may wrap. */
function askBefore(texts: string[], from: number, to: number): string {
  return texts.slice(from, to).filter((t) => !blank(t) && !rule(t)).map((t) => t.trim()).join(" ");
}

/**
 * A permission's question, and the rule that asked for it if one did (2.1.341: `Rule … says to ask.` and
 * `/permissions to update rules` over the question). Null for any other rows there.
 */
function ruleSays(texts: string[], from: number, to: number): { ask: string; rule?: string } | null {
  const rows = texts.slice(from, to).filter((t) => !blank(t) && !rule(t)).map((t) => t.trim());
  const hint = rows.indexOf(RULE_HINT);
  if (hint < 0) return rows.some((t) => RULE_SAYS.test(t)) ? null : { ask: rows.join(" ") };
  // The rule's sentence wraps in a narrow pane: its rows, joined, up to the hint.
  const said = rows.slice(0, hint).join(" ");
  return RULE_SAYS.test(said) && hint + 1 < rows.length ? { ask: rows.slice(hint + 1).join(" "), rule: said } : null;
}

/** A dialog as read; with its field focused, also the words the field holds (`fieldWords`). */
type Read = Card & { words?: string };

/**
 * The words a focused field holds, as drawn: its own row after `prefix` (a permission's `No, `) and the rows under it,
 * `from` to `to`, without their indent. "" while it shows its dim placeholder and nothing under it.
 */
function fieldWords(lines: PaneLine[], texts: string[], o: PaneOption, prefix: string, from: number, to: number): string {
  const at = o.labelAt + prefix.length;
  const rows = texts.slice(from, to);
  if (allDim(lines[o.row]!, at) && rows.every(blank)) return "";
  return [texts[o.row]!.slice(at), ...rows.map((t) => t.slice(Math.min(indentOf(t), at)))].join("\n").trimEnd();
}

/** The rows after the tip, which a narrow pane wraps at the spaces: all of it, or the rows as they are when it isn't there. */
function afterTip(rows: string[]): string[] {
  let seen = "";
  for (let k = 0; k < rows.length; k++) {
    seen = k === 0 ? rows[0]! : `${seen} ${rows[k]}`;
    if (seen === BASH_TIP) return rows.slice(k + 1);
    if (!BASH_TIP.startsWith(seen)) break;
  }
  return rows;
}

/**
 * What a command's description says: one row, or a wrapped one, every row of it under a `│ ` (measured on 2.1.326 at
 * 80 and 46 columns; the question's own wrapped title wears it too). Null for any other rows.
 */
function describing(rows: string[]): string | null {
  if (rows.length === 1) return rows[0]!;
  return rows.length > 1 && rows.every((t) => t.startsWith("│ ")) ? rows.map((t) => t.slice(2).trim()).join(" ") : null;
}

/** With `field`, the dialog after Tab on its No row: the card as it read before, for its fingerprint. */
function permission(lines: PaneLine[], texts: string[], field = false): Read | null {
  const foot = footerOf(texts);
  if (!foot || !(field ? PERMISSION_FIELD_FOOTERS : PERMISSION_FOOTERS).includes(foot.text)) return null;
  const last = foot.at;
  const top = findRowBack(texts, rule, last);
  const head = top < 0 ? -1 : nextFilled(texts, top + 1, last);
  if (head < 0) return null;
  const title = texts[head]!.trim();
  if (title !== "Bash command" && title !== "Create file" && title !== "Edit file") return null;
  const open = findRow(texts, dashes, head + 1, last);
  const close = open < 0 ? -1 : findRow(texts, dashes, open + 1, last);
  if (close < 0 || findRow(texts, dashes, close + 1, last) >= 0) return null;
  const first = findRow(texts, option, close + 1, last);
  const said = first < 0 ? null : ruleSays(texts, close + 1, first);
  if (!said || !PERMISSION_ASK.test(said.ask)) return null;
  // Focused, the No row's field runs down to the footer.
  const scan = scanOptions(texts, first, "❯", undefined, field ? last : undefined, texts[top]!.trim().length);
  if (!scan || nextFilled(texts, scan.end, last) >= 0) return null;
  const opts = scan.options;
  const no = opts[opts.length - 1]!;
  // Focused, the No row reads `No, ` and the user's words (its placeholder until there are some).
  if (field && !(no.selected && no.label.startsWith("No, "))) return null;
  const labels = opts.map((o) => (field && o === no ? "No" : o.label));
  if (opts.length < 2 || labels[0] !== "Yes" || labels[labels.length - 1] !== "No" || !labels.slice(1, -1).every((l) => lasting(l))) return null;
  const body = block(texts, open + 1, close, 1);
  const parts = [title];
  let detail = body;
  let description: string | undefined;
  if (title === "Bash command") {
    // Between the title and the command: blank rows, the tip, and at most one thing saying what the command does. It is
    // on the card and in the fingerprint (another description is another prompt); any other row, and it is Screen's.
    const rows = afterTip(texts.slice(head + 1, open).filter((t) => !blank(t)).map((t) => t.trim()));
    if (rows[0]?.startsWith("Tip:")) return null;
    description = describing(rows) ?? undefined;
    if (description === undefined && rows.length > 0) return null;
    if (description) parts.push(description);
  } else {
    // The file's path: the one row between the heading and the content.
    const rows = texts.slice(head + 1, open).filter((t) => !blank(t));
    if (rows.length !== 1) return null;
    const path = rows[0]!.trim();
    detail = `${path}\n${body}`;
    parts.push(path);
  }
  const options = opts.map((o, k) => cardOption(o, { label: labels[k], secondary: lasting(labels[k]!), takesText: o === no }));
  return {
    kind: "permission", title, ...(description ? { description } : {}), detail, options,
    fingerprint: fingerprint([...parts, body, ...(said.rule ? [said.rule] : []), ...options.map((o) => o.label)]), ...highlighted(opts),
    ...(field && scan.field ? { words: fieldWords(lines, texts, no, "No, ", scan.field.from, scan.field.to) } : {}),
  };
}

/** With `field`, the dialog with its change request focused: the card as it read before, for its fingerprint. */
function plan(lines: PaneLine[], texts: string[], field = false): Read | null {
  const foot = footerOf(texts);
  // The footer ends with the plan's file and nothing else (its rows, wrapped in a narrow pane, joined with no space):
  // another row under it and it's another screen.
  if (!foot || !foot.text.startsWith(PLAN_FOOTER) || !/^\S+\.md(?:·esctocancel)?$/u.test(foot.text.slice(PLAN_FOOTER.length).replaceAll(" ", ""))) return null;
  const last = foot.at;
  const title = "Ready to code?";
  const head = findRowBack(texts, (t) => t.trim() === title, last);
  if (head < 1 || !(rule(texts[head - 1]!) || isRule(texts[head - 1]!, "▔"))) return null;
  const intro = nextFilled(texts, head + 1, last);
  if (intro < 0 || texts[intro]!.trim() !== "Here is Claude's plan:") return null;
  // 2.1.341 leaves a blank row before the plan's dashed rule.
  const open = dashes(texts[intro + 1] ?? "") ? intro + 1 : blank(texts[intro + 1] ?? "x") && dashes(texts[intro + 2] ?? "") ? intro + 2 : -1;
  if (open < 0) return null;
  // Exactly two dashed rules: a third would cut the plan short and leave the rest out of the fingerprint. 2.1.341
  // leaves the second out when the plan fills the dialog: it runs to the rule over the question then.
  const closing = findRow(texts, dashes, open + 1, last);
  const close = closing >= 0 ? closing : findRow(texts, rule, open + 1, last);
  if (close < 0 || findRow(texts, dashes, close + 1, last) >= 0) return null;
  // A plan cut short to fit (2.1.341) shows `↓` at the right of its last row: what the card would show isn't all of it.
  // At the dialog's right edge only (its border's width): a plan's own row may end in an arrow.
  const edge = texts[head - 1]!.length - 2;
  if (texts.slice(open + 1, close).some((t) => SCROLLS.test(t) && t.length >= edge)) return null;
  const first = findRow(texts, option, close + 1, last);
  const ask = first < 0 ? "" : askBefore(texts, close + 1, first);
  if (ask !== PLAN_ASK && ask !== PLAN_ASK_341) return null;
  // Focused, the change request's field runs down to its hint, the last one on screen (the words may quote it).
  const hint = field ? findRowBack(texts, (t) => t.trim() === PLAN_HINT, last) : -1;
  const between = (t: string, prev: PaneOption) => !field && prev.label === PLAN_FEEDBACK && t.trim() === PLAN_HINT;
  const scan = scanOptions(texts, first, "❯", between, field ? hint + 1 : undefined, texts[head - 1]!.trim().length);
  if (!scan || nextFilled(texts, scan.end, last) >= 0) return null;
  const opts = scan.options;
  const feedback = opts[opts.length - 1]!;
  // With that row selected its text field has focus: a digit would be typed, not chosen.
  if (feedback.selected !== field) return null;
  // Focused, the row shows the user's words (its placeholder until there are some), the hint still under them.
  if (field && texts[scan.end - 1]!.trim() !== PLAN_HINT) return null;
  const labels = opts.map((o) => (field && o === feedback ? PLAN_FEEDBACK : o.label));
  if (opts.length < 2 || labels[labels.length - 1] !== PLAN_FEEDBACK || !labels.slice(0, -1).every((l) => l.startsWith("Yes"))) return null;
  const detail = block(texts, open + 1, close, indentOf(texts[head]!));
  const options = opts.map((o, k) => cardOption(o, { label: labels[k], secondary: lasting(labels[k]!), takesText: o === feedback }));
  return {
    kind: "plan", title, detail, options, fingerprint: fingerprint([title, detail, ...options.map((o) => o.label)]), ...highlighted(opts),
    // Its field runs down to the hint, the field's last row.
    ...(field && scan.field ? { words: fieldWords(lines, texts, feedback, "", scan.field.from, scan.field.to - 1) } : {}),
  };
}

interface Tab { glyph: string; header: string; lit: boolean }

const isTabBar = (t: string) => t.startsWith("←") && t.endsWith("→") && t.includes("✔ Submit");

/** `←  ☐ Colour  ☒ Size  ✔ Submit  →`: each tab, and which one is highlighted (exactly one). */
function tabBar(line: PaneLine): Tab[] | null {
  const t = line.text.trimEnd();
  const tabs: Tab[] = [];
  const re = /([☐☒✔]) (.+?)(?=\s+[☐☒✔] |\s+→$)/gu;
  for (let m; (m = re.exec(t)); ) tabs.push({ glyph: m[1]!, header: m[2]!, lit: line.highlight[m.index] === true });
  const submit = tabs[tabs.length - 1];
  if (!submit || submit.glyph !== "✔" || submit.header !== "Submit" || tabs.slice(0, -1).some((x) => x.glyph === "✔")) return null;
  return tabs.filter((x) => x.lit).length === 1 ? tabs : null;
}

const CHIP = /^ ☐ ([^☐☒✔←→]+)$/u;

/** ` ☐ Fruit`, highlighted, under the dialog's rule: the header of a call's one question, in place of the tab bar. */
function isChip(lines: PaneLine[], texts: string[], row: number): boolean {
  const t = texts[row]!;
  return CHIP.test(t) && lines[row]!.highlight[1] === true && row > 0 && rule(texts[row - 1]!);
}

/** Where the questions' header row is, and which question of how many shows: the tab bar's lit tab, or the one chip. */
function questionHeader(lines: PaneLine[], texts: string[], last: number, footer: string, field: boolean): { bar: number; at: number; of: number } | null {
  if (footer === (field ? QUESTION_FIELD_FOOTER : QUESTION_FOOTER)) {
    const bar = findRowBack(texts, isTabBar, last);
    const tabs = bar < 0 ? null : tabBar(lines[bar]!);
    if (!tabs) return null;
    const questions = tabs.slice(0, -1);
    return { bar, at: questions.findIndex((x) => x.lit) + 1, of: questions.length };
  }
  if (footer === (field ? ONE_QUESTION_FIELD_FOOTER : ONE_QUESTION_FOOTER)) {
    const bar = findRowBack(texts, (t) => CHIP.test(t), last);
    if (bar >= 0 && isChip(lines, texts, bar)) return { bar, at: 1, of: 1 };
    // A multi-select one keeps the tab bar, with its one question and Submit, under the dialog's rule.
    const tabsAt = findRowBack(texts, isTabBar, last);
    const tabs = tabsAt > 0 && rule(texts[tabsAt - 1]!) ? tabBar(lines[tabsAt]!) : null;
    return tabs && tabs.length === 2 && tabs[0]!.lit ? { bar: tabsAt, at: 1, of: 1 } : null;
  }
  return null;
}

/** With `field`, the question with "Type something." focused: the card as it read before, for its fingerprint. */
function question(lines: PaneLine[], texts: string[], field = false): Read | null {
  const foot = footerOf(texts);
  const last = foot?.at ?? -1;
  const header = foot ? questionHeader(lines, texts, last, foot.text, field) : null;
  if (!header) return null;
  const { bar, at, of } = header;
  const first = findRow(texts, option, bar + 1, last);
  if (at === 0 || first < 0) return null;
  // A title wrapped in a narrow pane wears a `│ ` on each row, as a command's description does.
  const quoted = texts.slice(bar + 1, first).filter((t) => !blank(t)).every((t) => t.startsWith("│ "));
  const title = block(texts, bar + 1, first, 0).split("\n").map((t) => (quoted ? t.replace(/^│ /u, "") : t)).join("\n");
  // A multi-select question's rows carry a checkbox, and its field has Next (or Submit) under it.
  const multi = CHECKBOX.test(optionRow(texts[first]!, "❯")?.label ?? "");
  // Under each option its description, indented to the label; a rule sets "Chat about this" apart. Focused, the field
  // of "Type something." runs down to that rule (a multi-select one's to its Next), over the last option on screen.
  const fieldTo = field ? findRowBack(texts, option, last) - (multi ? 2 : 1) : undefined;
  const scan = scanOptions(texts, first, "❯", (t, prev) => rule(t) || (!blank(t) && indentOf(t) >= prev.labelAt), fieldTo);
  if (!title || !scan || nextFilled(texts, scan.end, last) >= 0) return null;
  const opts = scan.options;
  const chat = opts[opts.length - 1]!;
  const other = opts[opts.length - 2];
  if (!other || opts.length < 3 || chat.label !== "Chat about this") return null;
  // With "Type something." selected its text field has focus: a digit would be typed, not chosen.
  // Focused, it shows the user's words (its placeholder until there are some).
  if (other.selected !== field) return null;
  const inField = (row: number) => !!scan.field && row >= scan.field.from && row < scan.field.to;
  const rules = texts.slice(first, scan.end).flatMap((t, k) => (rule(t) && !inField(first + k) ? [first + k] : []));
  if (rules.length !== 1 || rules[0] !== chat.row - 1) return null;
  const done = multi ? chat.row - 2 : -1;
  if (multi) return multiQuestion(lines, texts, { title, at, of, opts, done, inField, end: scan.end, field: field ? scan.field : undefined });
  const labels = opts.map((o) => (field && o === other ? QUESTION_OTHER : o.label));
  if (labels[labels.length - 2] !== QUESTION_OTHER || labels.some((l) => CHECKBOX.test(l))) return null;
  const descriptions = describe(texts, opts, scan.end, inField);
  const options = opts.map((o, k) => cardOption(o, { label: labels[k], description: descriptions[k], secondary: o === chat, takesText: o === other }));
  // A changed description is another prompt, as a changed label is.
  const said = options.flatMap((o) => [o.label, o.description ?? ""]);
  return {
    kind: "question", title, options, fingerprint: fingerprint([`${at}/${of}`, title, ...said]), question: { at, of }, ...highlighted(opts),
    // Its field runs down to the rule over "Chat about this".
    ...(field && scan.field ? { words: fieldWords(lines, texts, other, "", scan.field.from, scan.field.to) } : {}),
  };
}

/** Each answer's description: the rows under it up to the next one, wrapped rows joined (read off the pane only). */
function describe(texts: string[], opts: PaneOption[], end: number, skip: (row: number) => boolean): string[] {
  return opts.map((o, k) => {
    const rows: string[] = [];
    for (let i = o.row + 1; i < (opts[k + 1]?.row ?? end); i++) if (!blank(texts[i]!) && !rule(texts[i]!) && !skip(i)) rows.push(texts[i]!.trim());
    return rows.join(" ");
  });
}

/**
 * A multi-select question (measured on 2.1.332): a digit ticks or unticks its row and leaves the highlight where it
 * is; the field's words tick it as they go in, and Up leaves it ticked (Enter would untick it). Next (Submit on the
 * call's last question) is no numbered row: the arrows reach it, below the field. With the highlight on Next, or on
 * the field, a digit does nothing or is typed: those screens are no card.
 *
 * The card: each row with whether it is ticked (in the fingerprint, so a tick is another card), the field as one
 * that takes words while it holds none (its tick left out: the words tick it as they go in), Next or Submit as
 * option 0, then "Chat about this".
 */
function multiQuestion(
  lines: PaneLine[], texts: string[],
  q: { title: string; at: number; of: number; opts: PaneOption[]; done: number; inField: (row: number) => boolean; end: number; field?: { from: number; to: number } },
): Read | null {
  const { opts, done } = q;
  const chat = opts[opts.length - 1]!;
  const other = opts[opts.length - 2]!;
  const doneText = texts[done]!.trim();
  // Next sits under the field, indented: one with the highlight on it starts `❯` and ends the scan before here.
  if (!MULTI_DONE.test(doneText) || indentOf(texts[done]!) < 1 || done <= other.row) return null;
  const ticks = opts.slice(0, -1).map((o) => CHECKBOX.exec(o.label));
  if (ticks.some((m) => !m) || CHECKBOX.test(chat.label)) return null;
  const labels = opts.slice(0, -1).map((o, k) => o.label.slice(ticks[k]![0].length));
  // Focused, the field shows the user's words (its placeholder until there are some): it reads as it did before.
  const empty = !!q.field || labels[labels.length - 1] === MULTI_OTHER;
  const descriptions = describe(texts, opts, q.end, (row) => q.inField(row) || row === done);
  const options: CardOption[] = opts.slice(0, -1).map((o, k) => (o === other && empty
    ? cardOption(o, { label: MULTI_OTHER, takesText: true })
    : { ...cardOption(o, { label: labels[k], description: descriptions[k] }), checked: ticks[k]![1] === "✔" }));
  options.push({ index: 0, label: doneText }, cardOption(chat, { secondary: true }));
  const said = options.flatMap((o) => [o.label, o.description ?? "", o.checked === undefined ? "" : o.checked ? "✔" : " "]);
  const prefix = ticks[ticks.length - 1]![0];
  return {
    kind: "question", title: q.title, options, multiSelect: true, fingerprint: fingerprint([`${q.at}/${q.of}`, "multi", q.title, ...said]),
    question: { at: q.at, of: q.of }, ...highlighted(opts),
    ...(q.field ? { words: fieldWords(lines, texts, other, prefix, q.field.from, q.field.to) } : {}),
  };
}

/** The step after the last question: the answers, then Submit or Cancel. It has no footer. */
function review(lines: PaneLine[], texts: string[]): Card | null {
  const last = lastFilled(texts);
  const bar = findRowBack(texts, isTabBar, last);
  const tabs = bar < 0 ? null : tabBar(lines[bar]!);
  if (!tabs || !tabs[tabs.length - 1]!.lit) return null;
  const title = "Review your answers";
  const head = nextFilled(texts, bar + 1, last);
  if (head < 0 || texts[head]!.trim() !== title) return null;
  // 2.1.332 no longer asks "Ready to submit your answers?" over the options: the answers run down to them.
  // Found from the bottom: an answer of several lines may hold a `1. …` of its own.
  const first = findRowBack(texts, (t) => optionRow(t, "❯")?.label === "Submit answers", last + 1);
  const ready = first <= head ? -1 : findRowBack(texts, (t) => !blank(t), first);
  const scan = ready < 0 ? null : scanOptions(texts, first, "❯");
  if (!scan || scan.end !== last + 1 || scan.options.map((o) => o.label).join("\n") !== "Submit answers\nCancel") return null;
  const asks = texts[ready]!.trim() === "Ready to submit your answers?";
  const detail = block(texts, head + 1, asks ? ready : first, 1);
  const options = scan.options.map((o) => cardOption(o));
  return { kind: "question", title, detail, options, fingerprint: fingerprint([title, detail, ...options.map((o) => o.label)]), ...highlighted(scan.options) };
}

// --- Claude 2.1.341's questions (measured 2026-12-10) ---
//
// Under the dialog's rule, `Ask · Color` (one question) or `Ask  Color ✔   Size   Submit` (several, the one on screen
// in reverse video); the question; its numbered answers, each with its description under it; last, "Type something
// else", a text field once the highlight is on it (a digit is then typed into it). No "Chat about this" any more. A
// multi-select question's rows carry a checkbox, a digit ticks one, and Submit (unnumbered) sits under the field.

/** Each footer, and what it says the screen is. */
const ASK_FOOTERS: Record<string, { tabs: boolean; multi: boolean; field: boolean }> = {
  "↑/↓ to navigate · enter to select · esc to cancel": { tabs: false, multi: false, field: false },
  "↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim · esc to cancel": { tabs: false, multi: false, field: true },
  "↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel": { tabs: true, multi: false, field: false },
  "↑/↓ to navigate · space to toggle · esc to cancel": { tabs: false, multi: true, field: false },
  "↑/↓ to navigate · enter to confirm · ctrl+g to edit in Vim · esc to cancel": { tabs: false, multi: true, field: true },
};
const ASK_OTHER = "Type something else";
const ASK_ONE = /^ {2}Ask · \S/u;
const ASK_TABS = /^ {2}Ask {2}\S.* {2,}Submit$/u;

/** `Ask  Color ✔   Size   Submit`: each tab (✔ once answered), and which one is lit (exactly one). */
function askTabs(line: PaneLine): { header: string; lit: boolean }[] | null {
  const t = line.text.trimEnd();
  if (!ASK_TABS.test(t)) return null;
  const tabs: { header: string; lit: boolean }[] = [];
  const re = /\S+(?: \S+)*/gu;
  re.lastIndex = 5;
  for (let m; (m = re.exec(t)); ) tabs.push({ header: m[0].replace(/ ✔$/u, ""), lit: line.highlight[m.index] === true });
  return tabs.length >= 3 && tabs[tabs.length - 1]!.header === "Submit" && tabs.filter((x) => x.lit).length === 1 ? tabs : null;
}

/** A 2.1.341 question. With `field`, its free-text row focused: the card as it read before, for its fingerprint. */
function askQuestion(lines: PaneLine[], texts: string[], field = false): Read | null {
  const foot = footerOf(texts);
  const kind = foot ? ASK_FOOTERS[foot.text] : undefined;
  if (!foot || !kind || kind.field !== field) return null;
  const last = foot.at;
  const bar = findRowBack(texts, (t) => ASK_ONE.test(t) || ASK_TABS.test(t), last);
  if (bar < 1 || !rule(texts[bar - 1]!)) return null;
  let at = 1;
  let of = 1;
  if (ASK_TABS.test(texts[bar]!)) {
    const tabs = kind.tabs ? askTabs(lines[bar]!) : null;
    if (!tabs) return null;
    at = tabs.findIndex((x) => x.lit) + 1;
    of = tabs.length - 1;
    // Submit lit is the review's.
    if (at > of) return null;
  } else if (kind.tabs) return null;
  let end = last;
  while (end > bar && blank(texts[end - 1]!)) end--;
  // A multi-select question ends with Submit (Next on an earlier question, if a call has several), under the field.
  const done = kind.multi ? end - 1 : -1;
  if (kind.multi && !MULTI_DONE.test(texts[done]!.trim())) return null;
  const stop = kind.multi ? done : end;
  const first = findRow(texts, option, bar + 1, stop);
  if (first < 0) return null;
  const title = block(texts, bar + 1, first, 2);
  // Under each answer its description, indented past the label; focused, the field's words run down to the end.
  const scan = scanOptions(texts.slice(0, stop), first, "❯", (t, prev) => !blank(t) && indentOf(t) >= prev.labelAt, field ? stop : undefined);
  if (!title || !scan || scan.end !== stop) return null;
  const opts = scan.options;
  const other = opts[opts.length - 1]!;
  if (opts.length < 2 || other.selected !== field) return null;
  const inField = (row: number) => !!scan.field && row >= scan.field.from && row < scan.field.to;
  const descriptions = describe(texts, opts, stop, inField);
  if (!kind.multi) {
    // Words left in the field at the desk show in its place: Screen's.
    if (!field && other.label !== ASK_OTHER) return null;
    if (opts.some((o) => CHECKBOX.test(o.label))) return null;
    const options = opts.map((o, k) => cardOption(o, { label: o === other ? ASK_OTHER : o.label, description: o === other ? undefined : descriptions[k], takesText: o === other }));
    const said = options.flatMap((o) => [o.label, o.description ?? ""]);
    return {
      kind: "question", title, options, fingerprint: fingerprint([`${at}/${of}`, title, ...said]), question: { at, of }, ...highlighted(opts),
      ...(field && scan.field ? { words: fieldWords(lines, texts, other, "", scan.field.from, scan.field.to) } : {}),
    };
  }
  const ticks = opts.map((o) => CHECKBOX.exec(o.label));
  if (ticks.some((m) => !m)) return null;
  const labels = opts.map((o, k) => o.label.slice(ticks[k]![0].length));
  // Focused, the field shows the user's words (its placeholder until there are some): it reads as it did before.
  const empty = field || labels[labels.length - 1] === ASK_OTHER;
  const options: CardOption[] = opts.map((o, k) => (o === other && empty
    ? cardOption(o, { label: ASK_OTHER, takesText: true })
    : { ...cardOption(o, { label: labels[k], description: descriptions[k] }), checked: ticks[k]![1] === "✔" }));
  options.push({ index: 0, label: texts[done]!.trim() });
  const said = options.flatMap((o) => [o.label, o.description ?? "", o.checked === undefined ? "" : o.checked ? "✔" : " "]);
  return {
    kind: "question", title, options, multiSelect: true, fingerprint: fingerprint([`${at}/${of}`, "multi", title, ...said]),
    question: { at, of }, ...highlighted(opts),
    ...(field && scan.field ? { words: fieldWords(lines, texts, other, ticks[ticks.length - 1]![0], scan.field.from, scan.field.to) } : {}),
  };
}

/** 2.1.341's step after the last question: Submit lit in the tabs, each answer (`Color:  Red`), Submit answers or Cancel. */
function askReview(lines: PaneLine[], texts: string[]): Card | null {
  const foot = footerOf(texts);
  if (!foot || ASK_FOOTERS[foot.text]?.tabs !== true || ASK_FOOTERS[foot.text]?.field) return null;
  const last = foot.at;
  const bar = findRowBack(texts, (t) => ASK_TABS.test(t), last);
  const tabs = bar < 1 || !rule(texts[bar - 1]!) ? null : askTabs(lines[bar]!);
  if (!tabs || !tabs[tabs.length - 1]!.lit) return null;
  let end = last;
  while (end > bar && blank(texts[end - 1]!)) end--;
  // Found from the bottom: an answer of several lines may hold a `1. …` of its own.
  const first = findRowBack(texts, (t) => optionRow(t, "❯")?.label === "Submit answers", end);
  const scan = first <= bar ? null : scanOptions(texts, first, "❯");
  if (!scan || scan.end !== end || scan.options.map((o) => o.label).join("\n") !== "Submit answers\nCancel") return null;
  const title = "Review your answers";
  const detail = block(texts, bar + 1, first, 2);
  if (!detail) return null;
  const options = scan.options.map((o) => cardOption(o));
  return { kind: "question", title, detail, options, fingerprint: fingerprint([title, detail, ...options.map((o) => o.label)]), ...highlighted(scan.options) };
}

const TRUST_HEAD = "Accessing workspace:";
const TRUST_FOOTERS = ["Enter to confirm · Esc to cancel", "enter to confirm · esc to cancel"];
/** 2.1.341, a folder inside a git repository: trusting it trusts the whole repository, which the card says. */
const TRUST_REPO = "This folder is part of the repository at:";
/** A row of the trust question's list: `❯` on the highlighted one, no number on any. */
const TRUST_ROW = /^ ([❯ ]) (\S.*)$/u;

/**
 * The first screen in a folder not trusted yet (2.1.325): the folder under
 * `Accessing workspace:`, then `❯ No, exit` and `Yes, I trust this folder`,
 * unnumbered, above the footer. Yes leads the card; each option keeps its row's
 * number, which the arrows count from.
 */
function trust(texts: string[]): Card | null {
  const foot = footerOf(texts);
  if (!foot || !TRUST_FOOTERS.includes(foot.text)) return null;
  const last = foot.at;
  const head = findRowBack(texts, (t) => t.trim() === TRUST_HEAD, last);
  if (head < 0) return null;
  // The list: the filled rows right above the footer, back to a blank one.
  let top = last - 1;
  while (top > head && blank(texts[top]!)) top--;
  const end = top + 1;
  while (top > head && !blank(texts[top - 1]!)) top--;
  const rows = texts.slice(top, end).map((t) => TRUST_ROW.exec(t));
  if (rows.length !== 2 || rows.some((m) => !m) || rows.filter((m) => m![1] === "❯").length !== 1) return null;
  const opts = rows.map((m, k) => ({ index: k + 1, label: m![2]!.trim(), selected: m![1] === "❯" }));
  const yes = opts.find((o) => o.label.startsWith("Yes"));
  const no = opts.find((o) => o.label.startsWith("No"));
  if (!yes || !no) return null;
  // The folder: the filled rows after the heading's blank one, a long path wrapped across them.
  const from = nextFilled(texts, head + 1, top);
  const below = from < 0 ? -1 : findRow(texts, blank, from + 1, top);
  const folder = from < 0 || below < 0 ? "" : texts.slice(from, below).map((t) => t.trim()).join("");
  if (!folder) return null;
  // The repository and what trusting it means: the paragraph from its heading to the list, in Claude's words.
  const at = findRow(texts, (t) => t.trim() === TRUST_REPO, below, top);
  // The path wraps across rows in a narrow pane (joined with nothing, as the folder's are), then `Saying yes …`.
  const repo = at < 0 ? [] : texts.slice(at + 1, top).filter((t) => !blank(t)).map((t) => t.trim());
  const saying = repo.findIndex((t) => t.startsWith("Saying yes"));
  if (at >= 0 && saying < 1) return null;
  const description = at < 0 ? undefined : `${TRUST_REPO} ${repo.slice(0, saying).join("")}. ${repo.slice(saying).join(" ")}`;
  return {
    kind: "trust", title: "Trust this folder?", detail: folder, ...(description ? { description } : {}),
    options: [yes, no].map((o) => ({ index: o.index, label: o.label })),
    fingerprint: fingerprint(["trust", folder, ...(description ? [description] : []), ...opts.map((o) => o.label)]), selected: opts.find((o) => o.selected)!.index,
  };
}

// --- 2.1.341: a conversation started on another account (measured 2026-12-10) ---
//
// Resumed under another login (Change account forks it there), Claude asks before it sends anything: under a `▔`
// border, `This session belongs to another account`, who started it and who is logged in, then `❯ Exit Claude Code`,
// `Change login`, `Copy to <account> and continue`, unnumbered (the arrows and Enter choose), over `enter to confirm ·
// esc to exit`. Esc there quits Claude: the card has no way to send it. Copy asks again, Go Back highlighted:
// `Copy this session to <account>?`, that it shares the history and the files Claude read, `Continue` / `Go Back`.
const ACCOUNT_TITLE = "This session belongs to another account";
const ACCOUNT_FOOTER = "enter to confirm · esc to exit";
const ACCOUNT_COPY = /^Copy to (.+) and continue$/u;
const COPY_ASK = /^Copy this session to (.+)\?$/u;
const COPY_FOOTER = "enter to confirm · esc to cancel";
/** A row of its list: `❯` on the highlighted one, no number on any. */
const ACCOUNT_ROW = /^ {2}([❯ ]) (\S.*)$/u;

export function accountDialog(texts: string[]): Card | null {
  const foot = footerOf(texts);
  const copying = foot?.text === COPY_FOOTER;
  if (!foot || (!copying && foot.text !== ACCOUNT_FOOTER)) return null;
  let end = foot.at;
  while (end > 0 && blank(texts[end - 1]!)) end--;
  let top = end;
  while (top > 0 && !blank(texts[top - 1]!)) top--;
  const rows = texts.slice(top, end).map((t) => ACCOUNT_ROW.exec(t));
  if (rows.length < 2 || rows.some((m) => !m) || rows.filter((m) => m![1] === "❯").length !== 1) return null;
  const opts = rows.map((m, k) => ({ index: k + 1, label: m![2]!.trim(), selected: m![1] === "❯" }));
  const border = findRowBack(texts, (t) => isRule(t, "▔"), top);
  const head = border < 0 ? -1 : nextFilled(texts, border + 1, top);
  if (head < 0) return null;
  const title = texts[head]!.trim();
  // Between the title and the list: what Claude says, indented as the dialog is, and nothing else.
  const said = texts.slice(head + 1, top).filter((t) => !blank(t));
  if (said.length === 0 || said.some((t) => indentOf(t) < 2)) return null;
  const labels = opts.map((o) => o.label);
  let options: CardOption[];
  let detail: string | undefined;
  let description: string | undefined;
  if (!copying) {
    const copy = opts.find((o) => ACCOUNT_COPY.test(o.label));
    const login = opts.find((o) => o.label === "Change login");
    const exit = opts.find((o) => o.label === "Exit Claude Code");
    if (title !== ACCOUNT_TITLE || opts.length !== 3 || !copy || !login || !exit) return null;
    // `Started as    another account`: the label's padding squeezed.
    detail = said.map((t) => t.trim().replace(/ {2,}/gu, ": ")).join("\n");
    options = [{ index: copy.index, label: copy.label }, { index: login.index, label: login.label, secondary: true }, { index: exit.index, label: exit.label, secondary: true }];
  } else {
    if (!COPY_ASK.test(title) || labels.join("\n") !== "Continue\nGo Back") return null;
    description = said.map((t) => t.trim()).join(" ");
    options = opts.map((o) => ({ index: o.index, label: o.label }));
  }
  return {
    kind: "account", title, ...(description ? { description } : {}), ...(detail ? { detail } : {}), options,
    fingerprint: fingerprint(["account", title, ...said.map((t) => t.trim()), ...labels]), selected: opts.find((o) => o.selected)!.index,
  };
}

const EXIT_TITLE = "Background work is running";
const EXIT_ASK = "The following will stop when you exit:";
/** 2.1.341 writes its keys in lower case. */
const EXIT_FOOTERS = ["Enter to confirm · Esc to cancel", "enter to confirm · esc to cancel"];
const EXIT_OPTIONS = ["Exit and stop tasks", "Move to background and exit", "Stay"];

/**
 * `/exit` with background work running (2.1.340): under a `▔` border, the title, `The following will stop when you
 * exit:`, the work (`shell · Sleep 900 seconds in background`, a row or more each), then `❯ 1. Exit and stop tasks`,
 * `2. Move to background and exit` (the whole session goes on in the background, `claude attach` brings it back) and
 * `3. Stay`. A digit picks at once. The work is the detail, one row each as drawn.
 */
export function exitDialog(texts: string[]): Card | null {
  const foot = footerOf(texts);
  if (!foot || !EXIT_FOOTERS.includes(foot.text)) return null;
  let end = foot.at;
  while (end > 0 && blank(texts[end - 1]!)) end--;
  const first = end - EXIT_OPTIONS.length;
  if (first < 1 || !blank(texts[first - 1]!)) return null;
  const opts = texts.slice(first, end).map((t, k) => optionRow(t, "❯", first + k));
  if (opts.some((o, k) => !o || o.index !== k + 1 || o.label.trim() !== EXIT_OPTIONS[k])) return null;
  const title = findRowBack(texts, (t) => t.trim() === EXIT_TITLE, first);
  if (title < 1 || texts[title + 1]?.trim() !== EXIT_ASK || !isRule(texts[title - 1]!, "▔")) return null;
  // Between the question and the options: the work, indented as the dialog is, and nothing else.
  const between = texts.slice(title + 2, first - 1);
  if (between.some((t) => !blank(t) && indentOf(t) < 2)) return null;
  const work = between.filter((t) => !blank(t)).map((t) => t.trim());
  if (work.length === 0) return null;
  const labels = opts.map((o) => o!.label.trim());
  return {
    kind: "exit", title: EXIT_TITLE, description: EXIT_ASK, detail: work.join("\n"),
    // Backgrounding the whole session is a lasting change: offered, not the main button.
    options: labels.map((label, k) => ({ index: k + 1, label, ...(k === 1 ? { secondary: true } : {}) })),
    fingerprint: fingerprint(["exit", ...work, ...labels]), ...highlighted(opts as PaneOption[]),
  };
}

/**
 * A named session's titled rule, which 2.1.341 draws as the screen's last row right under a dialog's footer, left out:
 * it is the prompt box's, not the dialog's.
 */
function untitled(texts: string[]): string[] {
  const last = lastFilled(texts);
  if (last < 1 || !titledRule(texts[last]!) || blank(texts[last - 1]!)) return texts;
  return [...texts.slice(0, last), ...texts.slice(last).map(() => "")];
}

function readPane(ansi: string): PaneRead {
  try {
    const lines = paneLines(ansi);
    const shown = lines.map((l) => l.text.trimEnd());
    const box = inputBox(shown);
    if (box) return { dialog: null, unrecognised: false, ...draftIn(lines, shown, box), working: workingAround(shown, box) };
    const texts = untitled(shown);
    const dialog = permission(lines, texts) ?? plan(lines, texts) ?? question(lines, texts) ?? askQuestion(lines, texts) ?? review(lines, texts)
      ?? askReview(lines, texts) ?? trust(texts) ?? exitDialog(texts) ?? accountDialog(texts);
    if (dialog) return { dialog, unrecognised: false, draft: "unknown", working: false };
    const field = permission(lines, texts, true) ?? plan(lines, texts, true) ?? question(lines, texts, true) ?? askQuestion(lines, texts, true);
    return field ? { ...UNREADABLE, field: { fingerprint: field.fingerprint, text: field.words ?? "" } } : { ...UNREADABLE };
  } catch {
    return { ...UNREADABLE };
  }
}

// --- Answering (the Claude checks doc, "Key mapping per dialog") ---
//
// A digit chooses its row at once, wherever the highlight is. A row that
// takes the user's words becomes a text field: the plan's change request once
// the highlight is on it, the permission's No after Tab on it, a question's
// "Type something." once its digit is pressed. The lists wrap (Down on the last
// row goes to the first), so moves count from the highlight the pane shows.

/** Down from the highlighted row to row `to`. */
function downTo(card: Card, to: number): string[] | null {
  if (card.selected === undefined || card.selected > to) return null;
  return Array<string>(to - card.selected).fill("Down");
}

function keysFor(card: Card, option: number, hasText: boolean): KeyPlan | null {
  // Unnumbered lists: the arrows and Enter. Never Escape, which on the account question quits Claude.
  if (card.kind === "trust" || card.kind === "account") {
    const keys = hasText ? null : arrowsTo(card, option);
    return keys ? { keys } : null;
  }
  const o = card.options.find((x) => x.index === option);
  // One key per choice: a two-digit option would be two choices.
  if (!o || option > 9) return null;
  if (card.multiSelect && !o.secondary) {
    // Its field and Next are reached with the arrows, the field's digit only ticking it: down from the highlight,
    // which is on a numbered row above them (anywhere else the screen is no card). Next is the row after the field.
    const fieldAt = Math.max(...card.options.filter((x) => !x.secondary).map((x) => x.index));
    if (option === 0) {
      // From Chat, below it, Down would wrap: Enter there would chat instead.
      const moves = hasText || card.selected === undefined || card.selected > fieldAt ? null : downTo(card, fieldAt + 1);
      return moves ? { keys: [...moves, "Enter"] } : null;
    }
    if (!o.takesText) return hasText ? null : { keys: [String(option)] };
    const moves = hasText ? downTo(card, option) : null;
    return moves ? { keys: moves, text: "paste-then-up" } : null;
  }
  if (!hasText) {
    // A field is no choice without its words; the permission's No is (its digit says No outright).
    return o.takesText && card.kind !== "permission" ? null : { keys: [String(option)] };
  }
  if (!o.takesText) return null;
  if (card.kind === "question") return { keys: [String(option)], text: "paste-then-enter" };
  const moves = downTo(card, option);
  if (!moves) return null;
  return { keys: card.kind === "permission" ? [...moves, "Tab"] : moves, text: "paste-then-enter" };
}

// --- The words pasted (codex-fixes-2 fix 3) ---

/**
 * Measured on 2.1.323: a paste with three line breaks or more, or of more
 * than 800 characters (UTF-16 units: 400 emoji show, 401 fold), shows as
 * `[Pasted text #N +M lines]`, M the line breaks; with none, `[Pasted text #N]`.
 * N counts the session's pastes.
 */
const PASTED = /^\[Pasted text #\d+(?: \+(\d+) lines)?\]$/u;
const FOLD_CHARS = 800;
const FOLD_BREAKS = 3;

function shows(shown: string, words: string, images = 0): boolean {
  const rest = beforeImages(shown, images);
  if (rest === null) return false;
  // Images alone: nothing before them.
  if (images > 0 && words.trim() === "") return squeezed(rest) === "";
  const folded = PASTED.exec(rest.trim());
  if (folded) {
    const breaks = (words.match(/\n/g) ?? []).length;
    return (breaks >= FOLD_BREAKS || words.length > FOLD_CHARS) && Number(folded[1] ?? 0) === breaks;
  }
  return squeezed(rest) !== "" && squeezed(rest) === squeezed(words);
}

function owns(r: PaneRead, words: string, images = 0): boolean {
  return !r.dialog && !r.unrecognised && r.draft === "text" && shows(r.draftText ?? "", words, images);
}

// --- Screen's token (codex-fixes-1 fix 1) ---

/** A meter's cell: a bar (`██░|░░`). */
const METER = /[█▉▊▋▌▍▎▏▓▒░]/u;
/** A meter or a count: a word with a digit or a meter's cell in it (`41%`, `2h22`, `██░|░░`, `0/1M`). */
const TICKING = /[\d█▉▊▋▌▍▎▏▓▒░]/u;

/**
 * The statusline row a timer redraws: measured on 2.1.323 with a two-row
 * statusline refreshed every 5 s, only the row under the prompt box holding
 * meters changed, its countdowns each minute (`2h22`, `2h21`; `19h02`,
 * `19h01`, then `19h`), and nothing else did (its colours neither). In such a
 * row each word with a digit or a meter cell reads `#` and spacing is one
 * space, so a tick is no change, while a word that comes or goes still is.
 * Every other row, the rest of the statusline and the mode row included, is
 * as it is, drawn as it is: a highlight or a dim placeholder is part of what a
 * key acts on, and a count that moves there (a list's, the agents') was never
 * seen to move on its own.
 */
function steady(lines: PaneLine[]): string[] {
  const texts = lines.map((l) => l.text.trimEnd());
  const box = inputBox(texts);
  const meter = (i: number) => !!box && i > box.bottom && METER.test(texts[i]!);
  return lines.map((l, i) => (meter(i) ? texts[i]!.split(/\s+/u).map((w) => (TICKING.test(w) ? "#" : w)).join(" ") : spinning(texts[i]!) ?? rowKey(l)));
}

/**
 * Claude's own working row, `✽ Improvising… (12s · ↓ 102 tokens)`, as a
 * Screen key's token sees it, or null for any other row. Measured on 2.1.323
 * every 250 ms over three turns: the glyph cycles (✽ ✳ ✢ · ✶ ✻), one letter
 * of the verb shimmers (its colour), the elapsed time moves on, and after it
 * comes `thinking`, `still thinking`, or the count of tokens streamed with an
 * arrow. Exactly those read steady; the verb and any other words still count,
 * so a dialog drawn over it is still a change.
 */
function spinning(text: string): string | null {
  const m = /^\S (\S[^…]*)… \((?:\d+[hms] ?)+(?: · (?:thinking|still thinking|[↑↓] [\d.]+k? tokens))?\)$/u.exec(text);
  return m ? `\u0001working ${m[1]}` : null;
}

// --- What the phone shows of a turn under way (display only: no key is ever sent on any of this) ---

/**
 * The working row, bracket and all: `✶ Bunning… (7s · ↓ 240 tokens)`. Measured on 2.1.339 every 0.4 s over a turn:
 * the bracket's parts, joined by ` · `, come in any mix (`2s`, `↓ 99 tokens`, `thinking`, `still thinking`,
 * `thought for 1s`, `running Stop hooks… 1/3`), there is no bracket in the row's first half second, and the row
 * is gone while the reply's text is drawn. Never a block's own first row (`● Checking…`).
 */
const WORKING_ROW = /^[^●⏺\s] \S[^…]*…(?: \((.*)\))?$/u;
const TOKENS = /^[↑↓] ([\d.]+k?) tokens$/u;
/** Rows that tell the desk a key, not what is going on: `(ctrl+b twice to run in background)`, `⎿  Tip: …`. */
const DESK_HINT = /^(?:\((?:ctrl|shift|alt|esc|tab)\b.*\)|⎿\s+Tip: .*)$/iu;
/** A table or a frame: drawn to its own width, never wrapped. */
const DRAWN = /[│┌┐└┘├┤┬┴┼─╌]/u;
/** The most rows of the screen shown, and the most of each once its wraps are joined (its end is what is new). */
const LIVE_ROWS = 6;
const LIVE_ROW_CHARS = 400;
/** A row this close to the pane's width was wrapped: the next row carries on (no word is longer). */
const WRAP_SLACK = 16;

/**
 * The block being drawn: the run of rows right above `end` (the working row, or with none the prompt box), back to
 * the first blank row, without the notice at the right (`◐ medium · /effort`, `✔ Update installed`) and the desk's
 * hints. Only the agent's own blocks count (a `●`, or the two-column margin under one): the user's prompt and the
 * welcome banner are no news. Each row without its margin, wraps joined.
 */
function liveRows(texts: string[], end: number, width: number): string[] {
  const aside = (t: string) => blank(t) || indentOf(t) > width / 2 || DESK_HINT.test(t.trim());
  let last = end - 1;
  while (last >= 0 && aside(texts[last]!)) last--;
  if (last < 0) return [];
  let first = last;
  while (first > 0 && !blank(texts[first - 1]!)) first--;
  const block = texts.slice(first, last + 1).filter((t) => !DESK_HINT.test(t.trim()));
  if (!block.every((t) => /^(?:[●⏺]|  )/u.test(t))) return [];
  const rows: string[] = [];
  let wrapped = false;
  for (const t of block) {
    // `⎿` (a step's own rows) is in few fonts: a phone draws a box for it.
    const text = t.replace(/^(?:[●⏺] ?|  )/u, "").replace(/⎿/gu, "└");
    if (wrapped && rows.length > 0) rows[rows.length - 1] += ` ${text.trimStart()}`;
    else rows.push(text);
    wrapped = t.length >= width - WRAP_SLACK && !DRAWN.test(t);
  }
  return rows.filter((r) => r.trim() !== "").slice(-LIVE_ROWS).map((r) => (r.length > LIVE_ROW_CHARS ? `…${r.slice(-LIVE_ROW_CHARS)}` : r));
}

function live(ansi: string): Live | null {
  try {
    const texts = paneLines(ansi).map((l) => l.text.trimEnd());
    const box = inputBox(texts);
    if (!box || !workingAround(texts, box)) return null;
    const width = texts[box.top]!.length;
    // The working row is the last unindented row above the box, with only the notice or a tip between them.
    const at = findRowBack(texts, (t) => t !== "" && !/^\s/.test(t), box.top);
    const row = at >= 0 && texts.slice(at + 1, box.top).every((t) => /^\s/.test(t) || t === "") ? WORKING_ROW.exec(texts[at]!) : null;
    const parts = row?.[1]?.split(" · ") ?? [];
    const elapsed = parts.map(secondsOf).find((s) => s !== undefined);
    const tokens = parts.map((p) => TOKENS.exec(p)?.[1]).find((t) => t !== undefined);
    return {
      phase: parts.some((p) => /^(?:still )?thinking$/u.test(p)) ? "thinking" : "working",
      ...(elapsed !== undefined ? { elapsed } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      rows: liveRows(texts, row ? at : box.top, width),
    };
  } catch {
    return null;
  }
}

export const claudeAdapter: ConvAdapter = {
  kind: "claude",
  rowItems,
  queueOp,
  readPane,
  live,
  keysFor,
  steady,
  owns,
  shows,
  // C-u clears one line of a multi-line draft only. C-c clears the lot, but
  // arms "Press Ctrl-C again to exit", and while a turn runs it interrupts the
  // turn instead (the draft stays): so it is sent once, and only when idle.
  clearDraft: ["C-c"],
};
