// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import { createHash } from "node:crypto";
import type { Card, CardOption } from "../../shared/conversation";

/**
 * What an agent's pane shows, read from `capture-pane -p -e`. Every reader
 * fails closed: a layout it wasn't written against is `unrecognised`, never a
 * guess, because an answer is a keystroke into whatever is on screen.
 */
export interface PaneRead {
  /** The dialog on screen, when it matches a known layout exactly. */
  dialog: Card | null;
  /** Something dialog-like is on screen (the prompt is gone) that no known layout matches. */
  unrecognised: boolean;
  /** Whether the prompt holds text; "unknown" when there is no prompt to read or it's ambiguous. */
  draft: "empty" | "text" | "unknown";
  /** An empty prompt whose only text is the agent's hint that messages wait to go (Claude's "Press up to edit queued messages"). */
  queued?: boolean;
  /** The prompt's text as shown, whenever `draft` is "text". */
  draftText?: string;
  /** The prompt's rows as drawn (`rowKey`), whenever `draft` is "unknown" with a prompt on screen: what tells two drafts that can't be read apart. */
  draftRows?: string[];
  working: boolean;
  /**
   * A dialog whose text field has focus, taking the user's words: named by the
   * fingerprint of the card it reads as with the field unfocused, with the
   * words it holds as drawn ("" while it shows its placeholder). No card is
   * offered then (`dialog` null, `unrecognised` true): a digit would be typed.
   */
  field?: { fingerprint: string; text: string };
}

/** Nothing on screen can be trusted. */
export const UNREADABLE: PaneRead = { dialog: null, unrecognised: true, draft: "unknown", working: false };

/**
 * One screen row without its escapes, and per character whether it was drawn
 * dim or highlighted (a background colour or reverse video), and how it was
 * drawn as far as that tells one input state from another (`style`: dim,
 * bold, reverse, and the foreground and background colours; for a blank only
 * what shows on one, reverse and the background).
 */
export interface PaneLine {
  text: string;
  dim: boolean[];
  highlight: boolean[];
  style: string[];
}

/**
 * Splits a capture into rows. Attributes carry across rows, as tmux writes
 * them. Only SGR is interpreted; other escapes (hyperlinks, cursor moves) are
 * dropped.
 */
export function paneLines(ansi: string): PaneLine[] {
  const lines: PaneLine[] = [];
  let cur: PaneLine = { text: "", dim: [], highlight: [], style: [] };
  let a: Attrs = { dim: false, bold: false, reverse: false, fg: "", bg: "" };
  for (let i = 0; i < ansi.length; i++) {
    const ch = ansi[i]!;
    if (ch === "\x1b") {
      const next = ansi[i + 1];
      if (next === "[") {
        let j = i + 2;
        while (j < ansi.length && !/[@-~]/.test(ansi[j]!)) j++;
        if (ansi[j] === "m") a = sgr(ansi.slice(i + 2, j), a);
        i = j;
      } else if (next === "]" || next === "P" || next === "_" || next === "^") {
        // A string ends at BEL or ST (ESC \).
        let j = i + 2;
        while (j < ansi.length && ansi[j] !== "\x07" && !(ansi[j] === "\x1b" && ansi[j + 1] === "\\")) j++;
        i = ansi[j] === "\x07" ? j : j + 1;
      } else if (next === "(" || next === ")") {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "\n") {
      lines.push(cur);
      cur = { text: "", dim: [], highlight: [], style: [] };
      continue;
    }
    if (ch < " " || ch === "\x7f") continue;
    cur.text += ch;
    cur.dim.push(a.dim);
    cur.highlight.push(a.bg !== "" || a.reverse);
    // A blank's colour and weight don't show (Claude redraws its footer with its spaces coloured, then not).
    const shows = /\s/u.test(ch) ? `${a.reverse ? "r" : ""}${a.bg ? `b${a.bg}` : ""}` : `${a.dim ? "d" : ""}${a.bold ? "B" : ""}${a.reverse ? "r" : ""}${a.fg ? `f${a.fg}` : ""}${a.bg ? `b${a.bg}` : ""}`;
    cur.style.push(shows);
  }
  lines.push(cur);
  return lines;
}

/** The SGR attributes in force; a colour as its code (`31`, `5;153`, `2;r;g;b`), "" for the default. */
interface Attrs { dim: boolean; bold: boolean; reverse: boolean; fg: string; bg: string }

function sgr(body: string, a: Attrs): Attrs {
  const out = { ...a };
  const params = body.split(";");
  for (let k = 0; k < params.length; k++) {
    const p = params[k]!;
    const code = p === "" ? 0 : Number(p.split(":")[0]);
    if (code === 0) Object.assign(out, { dim: false, bold: false, reverse: false, fg: "", bg: "" });
    else if (code === 1) out.bold = true;
    else if (code === 2) out.dim = true;
    else if (code === 22) { out.dim = false; out.bold = false; }
    else if (code === 7) out.reverse = true;
    else if (code === 27) out.reverse = false;
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) out.fg = String(code);
    else if (code === 39) out.fg = "";
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) out.bg = String(code);
    else if (code === 49) out.bg = "";
    if (code === 38 || code === 48 || code === 58) {
      // Extended colours: `38;5;n` or `38;2;r;g;b` (or with colons), whose arguments are not codes (`38;2;2;2;2` is not dim).
      let colour: string;
      if (p.includes(":")) colour = p.split(":").slice(1).filter((x) => x !== "").join(";");
      else {
        const n = params[k + 1] === "5" ? 2 : params[k + 1] === "2" ? 4 : 0;
        colour = params.slice(k + 1, k + 1 + n).join(";");
        k += n;
      }
      if (code === 38) out.fg = colour || "x";
      else if (code === 48) out.bg = colour || "x";
    }
  }
  return out;
}

/**
 * A row as a Screen key's token sees it: its text and how each character is
 * drawn (`PaneLine.style`, run-length coded), so a placeholder turned into
 * words, or a highlight moved, is a change even with the text the same.
 */
export function rowKey(line: PaneLine): string {
  let end = line.text.length;
  while (end > 0 && /\s/u.test(line.text[end - 1]!) && line.style[end - 1] === "") end--;
  const runs: string[] = [];
  for (let i = 0; i < end; ) {
    let j = i;
    while (j < end && line.style[j] === line.style[i]) j++;
    runs.push(`${j - i}${line.style[i] ? `:${line.style[i]}` : ""}`);
    i = j;
  }
  return `${line.text.slice(0, end)}\u0000${runs.join(" ")}`;
}

/** True when every visible character of `line` from `from` on is dim (blank counts as dim). */
export function allDim(line: PaneLine, from = 0): boolean {
  for (let i = from; i < line.text.length; i++) if (!/\s/u.test(line.text[i]!) && !line.dim[i]) return false;
  return true;
}

/** Text with its whitespace and the agents' prompt glyphs taken out: a prompt wraps and indents what it shows. */
export const squeezed = (text: string): string => text.replace(/[\s❯›]/gu, "");

/**
 * What a prompt shows before its last `images` image tokens, or null when it doesn't end in that many. A path pasted
 * on its own is taken as the image and shown as `[Image #N]`, N counting the session's pastes; measured on Claude
 * Code 2.1.325 and Codex 0.167.1: `look at this [Image #3] [Image #4]`, `look[Image #5]` (a leading space is
 * dropped), `[Pasted text #14 +3 lines][Image #15]`.
 */
export function beforeImages(shown: string, images: number): string | null {
  let rest = shown.trimEnd();
  for (let i = 0; i < images; i++) {
    // A token the prompt wrapped at its space reads `[Image` and `#1]` on two rows.
    const m = /\[Image\s+#\d+\]$/u.exec(rest);
    if (!m) return null;
    rest = rest.slice(0, m.index).trimEnd();
  }
  return rest;
}

/** `7s`, `1m 04s`, `2h 3m` as seconds; undefined for anything else. */
export function secondsOf(text: string): number | undefined {
  if (!/^(?:\d+[hms] ?)+$/u.test(text)) return undefined;
  let total = 0;
  for (const m of text.matchAll(/(\d+)([hms])/gu)) total += Number(m[1]) * (m[2] === "h" ? 3600 : m[2] === "m" ? 60 : 1);
  return total;
}

/** sha1 hex of the parts joined by newlines. */
export function fingerprint(parts: string[]): string {
  return createHash("sha1").update(parts.join("\n")).digest("hex");
}

/** A row that is one box-drawing character repeated, such as `───` or `╌╌╌`. */
export function isRule(text: string, ch: string): boolean {
  const t = text.trim();
  return t.length >= 10 && [...t].every((c) => c === ch);
}

export const blank = (text: string): boolean => text.trim() === "";

/** Index of the last row with something on it, or -1. */
export function lastFilled(texts: string[]): number {
  for (let i = texts.length - 1; i >= 0; i--) if (!blank(texts[i]!)) return i;
  return -1;
}

/** The first row in `from`..`to` (exclusive) that `pred` accepts, or -1. */
export function findRow(texts: string[], pred: (text: string) => boolean, from: number, to = texts.length): number {
  for (let i = Math.max(0, from); i < to; i++) if (pred(texts[i]!)) return i;
  return -1;
}

/** The last row before `before` that `pred` accepts, or -1. */
export function findRowBack(texts: string[], pred: (text: string) => boolean, before: number): number {
  for (let i = before - 1; i >= 0; i--) if (pred(texts[i]!)) return i;
  return -1;
}

/** The next row in `from`..`to` (exclusive) with something on it, or -1. */
export const nextFilled = (texts: string[], from: number, to = texts.length): number => findRow(texts, (t) => !blank(t), from, to);

export interface PaneOption {
  index: number;
  label: string;
  selected: boolean;
  /** The row it's on. */
  row: number;
  /** The column its label starts at. */
  labelAt: number;
  /** The column its number starts at: the same on every option of a list. */
  numberAt: number;
}

const OPTION = /^(\s*)(?:(\S)(\s+))?(\d+)\.(\s+)(\S.*?)\s*$/u;

/** A numbered option row such as ` ❯ 1. Yes` or `   2. No`; `marker` is the agent's glyph for the selected row. */
export function optionRow(text: string, marker: string, row = -1): PaneOption | null {
  const m = OPTION.exec(text);
  if (!m) return null;
  if (m[2] !== undefined && m[2] !== marker) return null;
  const numberAt = m[1]!.length + (m[2] ? m[2].length + m[3]!.length : 0);
  const labelAt = numberAt + m[4]!.length + 1 + m[5]!.length;
  return { index: Number(m[4]), label: m[6]!, selected: m[2] === marker, row, labelAt, numberAt };
}

/**
 * The numbered options starting at row `from`: consecutive option rows, with
 * only the rows `between` accepts in between (descriptions, a separator).
 * Null unless they are numbered 1..N in order. `end` is the row after the last
 * one consumed.
 *
 * With `fieldTo`, the highlighted option is a text field holding the user's
 * words, and every row after it up to `fieldTo` (the dialog's own end, found
 * from the bottom) is theirs, blank or indented under its label: a `1. …` or
 * a rule in the words is never read as the dialog's. Those rows are `field`.
 *
 * With `wraps`, a label too long for the pane continues on the rows right under
 * it, indented to the label (the pane's own wrap: measured on Claude Code
 * 2.1.326 at 80 and 46 columns, and Codex 0.167.1 at 80). Those rows join the
 * label. Anything else under an option is not one, and a row that looks like an
 * option but is numbered from another column is no list's (null): a wrapped
 * label must never be read as another option, whose key would choose it. A
 * number for `wraps` is the pane's width: a row one short of it broke a word in
 * two (Claude Code 2.1.326 keeps its last column free), so its continuation
 * joins with no space; so does one broken after a hyphen. Where a version
 * wraps differently the join can be off by a space: the label is shown, never
 * keyed on.
 */
export function scanOptions(
  texts: string[],
  from: number,
  marker: string,
  between: (text: string, prev: PaneOption) => boolean = () => false,
  fieldTo?: number,
  wraps: boolean | number = false,
): { options: PaneOption[]; end: number; field?: { from: number; to: number } } | null {
  const options: PaneOption[] = [];
  let field: { from: number; to: number } | undefined;
  let i = from;
  // The last row the previous option took (its own, or a wrapped one).
  let tail = from - 1;
  for (; i < texts.length; i++) {
    const o = optionRow(texts[i]!, marker, i);
    if (o) {
      if (wraps && options.length > 0 && o.numberAt !== options[0]!.numberAt) return null;
      options.push(o);
      tail = i;
      if (o.selected && fieldTo !== undefined) {
        if (fieldTo <= i) return null;
        for (let k = i + 1; k < fieldTo; k++) if (!blank(texts[k]!) && indentOf(texts[k]!) < o.labelAt) return null;
        field = { from: i + 1, to: fieldTo };
        i = fieldTo - 1;
        tail = i;
      }
      continue;
    }
    const prev = options[options.length - 1];
    if (!prev) break;
    if (between(texts[i]!, prev)) { tail = i; continue; }
    if (!wraps || i !== tail + 1 || blank(texts[i]!) || indentOf(texts[i]!) !== prev.labelAt) break;
    const split = (typeof wraps === "number" && texts[i - 1]!.length === wraps - 1) || /[A-Za-z0-9]-$/u.test(texts[i - 1]!);
    prev.label += `${split ? "" : " "}${texts[i]!.trim()}`;
    tail = i;
  }
  if (options.length === 0 || options.some((o, k) => o.index !== k + 1)) return null;
  if (fieldTo !== undefined && !field) return null;
  return { options, end: i, ...(field ? { field } : {}) };
}

/**
 * A dialog's footer, which wraps in a narrow pane: the filled rows at the bottom, back to a blank row, as one line
 * (`at` is the first of them). Null with nothing on screen.
 */
export function footerOf(texts: string[]): { at: number; text: string } | null {
  const last = lastFilled(texts);
  if (last < 0) return null;
  let at = last;
  while (at > 0 && !blank(texts[at - 1]!)) at--;
  return { at, text: texts.slice(at, last + 1).map((t) => t.trim()).join(" ") };
}

/** How far a row is indented. */
export const indentOf = (text: string): number => text.length - text.trimStart().length;

/** A card's `selected`: the highlighted option, when one is. */
export function highlighted(opts: PaneOption[]): { selected?: number } {
  const o = opts.find((x) => x.selected);
  return o ? { selected: o.index } : {};
}

/**
 * The arrows from the highlighted row to option `to`'s, then Enter: a list that takes no digit (a trust question).
 * Null for an option the card doesn't have, or with no highlight read to count from.
 */
export function arrowsTo(card: Card, to: number): string[] | null {
  if (card.selected === undefined || !card.options.some((o) => o.index === to)) return null;
  const n = to - card.selected;
  return [...Array<string>(Math.abs(n)).fill(n > 0 ? "Down" : "Up"), "Enter"];
}

/** "Yes, and …" choices make a lasting change (a rule, a mode switch). */
export const lasting = (label: string): boolean => label.startsWith("Yes, and ");

export function cardOption(o: PaneOption, flags: { label?: string; description?: string; secondary?: boolean; takesText?: boolean } = {}): CardOption {
  return {
    index: o.index,
    label: flags.label ?? o.label,
    ...(flags.description ? { description: flags.description } : {}),
    ...(flags.secondary ? { secondary: true } : {}),
    ...(flags.takesText ? { takesText: true } : {}),
  };
}

/** Rows `from`..`to` (exclusive) as text, without the dialog's left margin and with blank rows at either end dropped. */
export function block(texts: string[], from: number, to: number, margin: number): string {
  const rows = texts.slice(from, to).map((t) => (t.slice(0, margin).trim() === "" ? t.slice(margin) : t.trimStart()).trimEnd());
  while (rows.length && rows[0] === "") rows.shift();
  while (rows.length && rows[rows.length - 1] === "") rows.pop();
  return rows.join("\n");
}
