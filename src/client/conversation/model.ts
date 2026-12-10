// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import type { Card, CardOption, ConvError, ConvItem, ConvLimit, ConvStatus, Live, PlanItem, QueuedMessage, StepResult } from "../../shared/conversation";
import type { ClientMessage, SessionInfo, WindowInfo } from "../../shared/protocol";
import { formatElapsed } from "../agent";
import { toolName } from "../../shared/steps";

/**
 * The tab the conversation view shows for a workspace: the one asked for if it
 * still exists, else one waiting on the user, else the one tmux has active (the
 * desk's choice, only read), else the first.
 */
export function conversationWindow(windows: readonly WindowInfo[], wanted: string | null): string | null {
  if (wanted && windows.some((w) => w.id === wanted)) return wanted;
  return (windows.find((w) => w.agent?.state === "input") ?? windows.find((w) => w.active) ?? windows[0])?.id ?? null;
}

/**
 * The sessions with `windowId` marked active in `session` instead of tmux's own
 * choice: a phone picking a tab must not move the desk's, so the tab strip
 * follows the page's pick while tmux's stays as the desk left it.
 */
export function withLocalActive(sessions: SessionInfo[], session: string | null, windowId: string | null): SessionInfo[] {
  if (!session || !windowId) return sessions;
  return sessions.map((s) => (s.name === session ? { ...s, windows: s.windows.map((w) => ({ ...w, active: w.id === windowId })) } : s));
}

/**
 * The messages that attach a terminal, size it or type into it: a conversation
 * page sends none of them. A note's ⌘Enter (`paste-to-window`) goes to the
 * open conversation's text box instead, to be sent from there.
 */
export const TERMINAL_MESSAGES: ReadonlySet<string> = new Set(["attach", "attach-view", "select-window", "resize", "scroll", "paste-to-window"]);

/**
 * What the screen holds after `incoming` arrives: appended (what the agent wrote
 * since) or prepended (an older page). Ids already listed are not listed twice.
 * A `step-result` completes its step, whether listed or in the same batch; one
 * whose step isn't loaded is no item (the view keeps it for the page that has it).
 */
export function mergeItems(list: ConvItem[], incoming: (ConvItem | StepResult)[], where: "append" | "prepend"): ConvItem[] {
  const seen = new Set(list.map((i) => i.id));
  const added: ConvItem[] = [];
  const results: StepResult[] = [];
  for (const it of incoming) {
    if (it.kind === "step-result") results.push(it);
    else if (!seen.has(it.id)) {
      seen.add(it.id);
      added.push(it);
    }
  }
  const out = where === "append" ? [...list, ...added] : [...added, ...list];
  if (results.length === 0) return out;
  const byId = new Map(results.map((r) => [r.id, r]));
  return out.map((it) => {
    const r = it.kind === "step" ? byId.get(it.id) : undefined;
    return r ? { ...it, result: { ok: r.ok, output: r.output, at: r.at } } : it;
  });
}

/**
 * A step's input as shown when it is opened: a Claude command as the command itself rather than the JSON around it
 * (its description is the step's line); anything else as it came.
 */
export function shownInput(it: { tool: string; input: string }): string {
  if (it.tool !== "Bash" || !it.input.startsWith("{")) return it.input;
  try {
    const a = JSON.parse(it.input) as { command?: unknown };
    return typeof a.command === "string" ? a.command : it.input;
  } catch {
    return it.input;
  }
}

/** A step's line in the past tense, as the server words it, turned to what is happening now. */
const NOW: Record<string, string> = {
  Ran: "Running", Edited: "Editing", Wrote: "Writing", Read: "Reading", Searched: "Searching", Fetched: "Fetching", Delegated: "Delegating",
  Added: "Adding", Started: "Starting", Finished: "Finishing", Removed: "Removing", Updated: "Updating", Used: "Using", Loaded: "Loading",
  Asked: "Asking", Messaged: "Messaging", Sent: "Sending", Viewed: "Viewing", Waited: "Waiting", Listed: "Listing",
};
/** The same, turned to what was tried. */
const TRIED: Record<string, string> = {
  Ran: "Run", Edited: "Edit", Wrote: "Write", Read: "Read", Searched: "Search", Fetched: "Fetch", Delegated: "Delegate",
  Added: "Add", Started: "Start", Finished: "Finish", Removed: "Remove", Updated: "Update", Used: "Use", Loaded: "Load",
  Asked: "Ask", Messaged: "Message", Sent: "Send", Viewed: "View", Waited: "Wait", Listed: "List",
};

/** A step's line: as the server words it, or for one that failed or was denied what was tried (`Write note.txt`), never `Wrote`. */
export function stepLine(it: Extract<ConvItem, { kind: "step" }>): string {
  // The agent's own words for it, where it gave some: "Run the tests" says more than the command.
  if (it.detail) return it.detail;
  if (!it.result || it.result.ok) return it.summary;
  const verb = /^(\S+) (.+)$/.exec(it.summary);
  return verb && TRIED[verb[1]!] ? `${TRIED[verb[1]!]} ${verb[2]}` : it.summary;
}

export type Step = Extract<ConvItem, { kind: "step" }>;

/**
 * The list as shown: two or more steps in a row fold into one run, everything else stands alone. A step `apart` says
 * to (one that sent files, its pictures kept in sight) breaks the run it would be in.
 */
export function foldSteps(items: ConvItem[], apart: (s: Step) => boolean): (ConvItem | Step[])[] {
  const out: (ConvItem | Step[])[] = [];
  let run: Step[] = [];
  const end = () => {
    if (run.length > 1) out.push(run);
    else out.push(...run);
    run = [];
  };
  for (const it of items) {
    if (it.kind === "step" && !apart(it)) run.push(it);
    else {
      end();
      out.push(it);
    }
  }
  end();
  return out;
}

/** What a run calls each kind of step, one and several, by the verb the server words its line with. */
const NOUN: Record<string, [string, string]> = {
  Ran: ["command", "commands"], Edited: ["edit", "edits"], Wrote: ["edit", "edits"], Read: ["file read", "files read"], Searched: ["search", "searches"],
  Fetched: ["page", "pages"], Delegated: ["agent", "agents"], Added: ["task update", "task updates"], Started: ["task update", "task updates"],
  Finished: ["task update", "task updates"], Removed: ["task update", "task updates"], Updated: ["task update", "task updates"],
  Used: ["skill", "skills"], Loaded: ["tool load", "tool loads"], Asked: ["question", "questions"], Messaged: ["message", "messages"],
  Sent: ["file sent", "files sent"], Viewed: ["image viewed", "images viewed"], Waited: ["wait", "waits"], Listed: ["agent list", "agent lists"],
};

const EARLIER: [string, string] = ["earlier step", "earlier steps"];

/** A run's folded line: `2 commands, 1 file read, TaskUpdate ×2`, kinds in the order first done. */
export function runLine(steps: Step[]): string {
  const kinds = new Map<string, { n: number; noun?: [string, string] }>();
  for (const s of steps) {
    // A step listed from its result alone (its call too far back to read) has no tool to name.
    const noun = NOUN[/^(\S+) /.exec(s.summary)?.[1] ?? ""] ?? (s.tool ? undefined : EARLIER);
    const key = noun ? noun[1] : toolName(s.tool);
    // A Codex script that ran several commands counts each.
    const n = Number(/^Ran (\d+) commands$/.exec(s.summary)?.[1] ?? 1);
    const k = kinds.get(key);
    if (k) k.n += n;
    else kinds.set(key, { n, noun });
  }
  return [...kinds].map(([tool, { n, noun }]) => (noun ? `${n} ${noun[n === 1 ? 0 : 1]}` : n === 1 ? tool : `${tool} ×${n}`)).join(", ");
}

/**
 * The working line's words: the step still running and for how long
 * (`Running mvn -q test · 2m`), or null when none is. Only the steps at the very
 * end count: one that never got a result with the agent writing after it is
 * not what runs now.
 */
export function workingLine(items: ConvItem[], now: number): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind !== "step") return null;
    if (it.result) continue;
    const verb = /^(\S+) (.+)$/.exec(it.summary);
    const words = it.detail ?? (verb && NOW[verb[1]!] ? `${NOW[verb[1]!]} ${verb[2]}` : `Running ${it.summary}`);
    const elapsed = formatElapsed(it.at, now);
    return elapsed ? `${words} · ${elapsed}` : words;
  }
  return null;
}

/** Seconds as a count that moves each second: `12s`, `1m04s`, `1h02m`. */
function counted(secs: number): string {
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m${String(secs % 60).padStart(2, "0")}s`;
  return `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}m`;
}

/**
 * The working line's words. The step still running names itself, as before. Otherwise what the agent's own screen
 * says of the turn (`live`): `Thinking · 12s · 1.2k tokens`, `Working · 21s · 1.6k tokens`, its seconds counted on
 * from when they were last read (`since`: a reply being drawn shows none, and the turn's count carries on).
 * With nothing read: `Working`.
 */
export function liveLine(items: ConvItem[], live: Live | null, since: { elapsed: number; at: number } | null, now: number): string {
  const step = workingLine(items, now);
  if (step) return step;
  if (!live) return "Working";
  const parts = [live.phase === "thinking" ? "Thinking" : "Working"];
  if (since) parts.push(counted(since.elapsed + Math.max(0, Math.floor((now - since.at) / 1000))));
  if (live.tokens) parts.push(`${live.tokens} tokens`);
  return parts.join(" · ");
}

/**
 * A message sent from this page that the transcript has not shown yet: drawn as a bubble after the last item until
 * its own item arrives (it is settled) and takes its place. Never an item: the list holds only what the transcript says.
 */
export interface Outgoing {
  req: string;
  /** The words as typed. */
  text: string;
  /** How many files went with them. */
  files: number;
  /** The conversation it was sent to. */
  to: string;
  /** The last item listed when it was sent (null with none): only items after it can be this message. */
  after: string | null;
  /** `sending` until the server answers; `sent` once it said the words went in. */
  state: "sending" | "sent";
  /** When the agent was first seen idle with this one sent and not settled. */
  idleSince?: number;
}

/** A sent message the transcript still hasn't shown this long after the agent went idle is dropped: whatever it became is listed. */
export const OUTGOING_IDLE_MS = 10_000;

/** Text with its runs of blanks made one and its lines trimmed: a prompt keeps the words, not their spacing. */
const spaced = (s: string): string => s.replace(/\r/gu, "").replace(/[ \t]+/gu, " ").replace(/ ?\n ?/gu, "\n").trim();

/**
 * Whether `item`, arrived after `out` was sent, is that message as the transcript wrote it: the user's own words,
 * being the words sent, or starting with them (files' paths and image tokens follow), or holding them as whole lines
 * (messages queued together are taken as one). Never merely containing them: "ok" is in most sentences. Files alone
 * are the user's next message or images; a slash command leaves no message, only a notice, or the message it expands to.
 */
export function settles(out: Outgoing, item: ConvItem): boolean {
  const words = spaced(out.text);
  if (words.startsWith("/")) return item.kind === "notice" || item.kind === "you";
  if (words === "") return item.kind === "you" || item.kind === "images";
  if (item.kind !== "you") return false;
  const text = spaced(item.text);
  return text === words || text.startsWith(`${words} `) || text.startsWith(`${words}\n`) || text.endsWith(`\n${words}`) || text.includes(`\n${words}\n`);
}

/** `outgoing` without those an item of `arrived` (new since they were sent) settles. One item may settle several. */
export function unsettled(outgoing: Outgoing[], arrived: ConvItem[]): Outgoing[] {
  if (arrived.length === 0) return outgoing;
  return outgoing.filter((o) => !arrived.some((it) => settles(o, it)));
}

/**
 * The same after the whole list was read anew (`items`, for `conversation`): one sent to another conversation is
 * dropped, but a fresh agent's first (`noneYet`), which started this one; the rest are settled by the items after the
 * one they were sent after. With that one no longer listed (only the newest page is), nothing tells new from old:
 * the bubble stays, and comes down by itself once the agent has been idle a while.
 */
export function unsettledOnLoad(outgoing: Outgoing[], items: ConvItem[], conversation: string | null, noneYet: string): Outgoing[] {
  return outgoing.filter((o) => {
    if (o.to !== noneYet && o.to !== conversation) return false;
    const at = o.after === null ? -1 : items.findIndex((it) => it.id === o.after);
    if (o.after !== null && at < 0) return true;
    return !items.slice(at + 1).some((it) => settles(o, it));
  });
}

/**
 * The outgoing messages a moment later: one sent, with the agent idle since `OUTGOING_IDLE_MS` ago and still no
 * item for it, is dropped; the wait starts over whenever the agent works. The same array when nothing changed.
 */
export function expireOutgoing(outgoing: Outgoing[], working: boolean, now: number): Outgoing[] {
  let changed = false;
  const out: Outgoing[] = [];
  for (const o of outgoing) {
    if (o.state !== "sent") out.push(o);
    else if (working) {
      if (o.idleSince !== undefined) changed = true;
      out.push(o.idleSince === undefined ? o : { ...o, idleSince: undefined });
    } else if (o.idleSince === undefined) {
      changed = true;
      out.push({ ...o, idleSince: now });
    } else if (now - o.idleSince < OUTGOING_IDLE_MS) out.push(o);
    else changed = true;
  }
  return changed ? out : outgoing;
}

/** The line over an outgoing bubble: where it is on its way, and the files that went with its words. */
export function outgoingTag(out: Outgoing, working: boolean): string {
  const where = out.state === "sending" ? "Sending…" : working ? "queued" : "";
  const files = out.files > 0 && out.text.trim() !== "" ? `${out.files} file${out.files === 1 ? "" : "s"}` : "";
  return [where, files].filter(Boolean).join(" · ");
}

/**
 * The agent's queue (`conv-queue`) less the messages an outgoing bubble already stands for: those typed at the desk,
 * or sent from a page since reloaded, which keeps no bubble.
 */
export function queuedOnly(queued: QueuedMessage[], outgoing: Outgoing[]): QueuedMessage[] {
  return queued.filter((q) => !outgoing.some((o) => standsFor(o, q)));
}

/**
 * Whether bubble `out` is the queued message `q`: the same words exactly, the image tokens after them aside, and the
 * paths of files sent with them on lines of their own. Never `settles`'s looser match, under which a slash command or
 * files alone stand for any message.
 */
function standsFor(out: Outgoing, q: QueuedMessage): boolean {
  const words = spaced(out.text);
  const rest = spaced(q.text.replace(/\[Image #\d+\]/gu, ""));
  if (words === "") return out.files > 0 && q.images > 0 && rest === "";
  return rest === words || (out.files > 0 && rest.startsWith(`${words}\n`));
}

/** The line over a message that waits in the queue, or was taken from it: "queued", and the images that went with it. */
export function queuedTag(images: number): string {
  return images > 0 ? `queued · ${images} image${images === 1 ? "" : "s"}` : "queued";
}

/** What an outgoing bubble holds: the words, or for files alone how many. */
export function outgoingText(out: Outgoing): string {
  return out.text.trim() !== "" ? out.text : `${out.files} file${out.files === 1 ? "" : "s"}`;
}

/** Whether the list is scrolled to its end, give or take 40px: only then do new items scroll it. */
export function stuckToBottom(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight <= 40;
}

/** What the text box holds, and the conversation it was written for (null: none yet). */
export interface Composed { text: string; for: string | null }

/**
 * The text box once it holds `text`, with `showing` the conversation on
 * screen: words begun in an empty box are for `showing`, more words keep the
 * conversation they were begun for (a /clear at the desk doesn't move them),
 * and an empty box is for none.
 */
export function composedAs(before: Composed, text: string, showing: string | null): Composed {
  if (text.trim() === "") return { text, for: null };
  return { text, for: before.text.trim() === "" ? showing : before.for };
}

/** Whether the words were written for another conversation than the one the tab shows now (known). */
export function writtenElsewhere(c: Composed, showing: string | null): boolean {
  return showing !== null && c.text.trim() !== "" && c.for !== showing;
}

/**
 * What Send does: the words go to the conversation they were written for,
 * or, written for another than the tab shows now, only after the user says
 * so (`ask`). Null: nothing to send, or nothing to send it to.
 */
export function sendAs(c: Composed, showing: string | null): { send: string } | { ask: true } | null {
  if (c.text.trim() === "" || showing === null) return null;
  return c.for === showing ? { send: c.for } : { ask: true };
}

/**
 * Whether an answer (a page, search hits, links) read for `read` is for what
 * the view shows now: the same tab and the same conversation. One read before
 * a /clear or a tab switch is dropped.
 */
export function readForShown(read: { windowId: string; conversation: string | null }, shown: { windowId: string | null; conversation: string | null }): boolean {
  return read.windowId === shown.windowId && read.conversation === shown.conversation;
}

/**
 * Whether a search hit for `find` in `item` (the item listed under the hit's
 * id, if any) shows once it is opened: not for a step listed without its
 * result when the match is in neither its line nor its input, so in the
 * result, on a page not loaded (the page around the hit is read instead).
 * Matched as the server matches: ignoring case.
 */
export function hitShown(item: ConvItem | undefined, find: string): boolean {
  if (!item) return false;
  if (item.kind !== "step" || item.result) return true;
  const q = find.toLowerCase();
  return item.summary.toLowerCase().includes(q) || !!item.detail?.toLowerCase().includes(q) || item.input.toLowerCase().includes(q);
}

/** The page requests out: an older page (`more`) and the page around a search hit (`around`), by request id. */
export interface PagesOut { more: string | null; around: string | null; start: number }

/**
 * Which request a `conv-page` answers, by the id it echoes: only one still
 * out counts. A jump tapped after another replaces it, so the first jump's
 * page, coming late, is dropped rather than shown for the second's target.
 */
export function pageFor(m: { req: string; start: number; end: number }, out: PagesOut): "more" | "around" | null {
  if (out.around !== null && m.req === out.around) return "around";
  if (out.more !== null && m.req === out.more) return "more";
  return null;
}

/**
 * A step's text as its body shows it: cut to `max` characters from the start,
 * or, when `query` (a search's, matched as the server matches it: ignoring
 * case) is found only past that, to a window of `max` around the match. Each
 * cut end says how much is cut. `at`: where the match is in the text shown.
 */
export function clipAround(text: string, max: number, query?: string): { text: string; at?: number } {
  const found = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  const len = query?.length ?? 0;
  if (found < 0 || found + len <= max) {
    const cut = text.length > max ? `${text.slice(0, max)}\n… ${text.length - max} more characters` : text;
    return found < 0 ? { text: cut } : { text: cut, at: found };
  }
  const hi = Math.min(text.length, found - Math.floor((max - len) / 2) + max);
  const lo = Math.max(0, hi - max);
  const head = lo > 0 ? `… ${lo} characters before\n` : "";
  const tail = hi < text.length ? `\n… ${text.length - hi} more characters` : "";
  return { text: `${head}${text.slice(lo, hi)}${tail}`, at: head.length + found - lo };
}

/** Each refusal in a sentence the user can act on. */
export const CONV_ERROR: Record<ConvError, string> = {
  "another-conversation": "This tab now holds another conversation",
  "prompt-changed": "This prompt changed: refresh",
  waiting: "The agent isn't at its prompt: answer what its screen shows first",
  "no-agent": "No agent in this tab",
  working: "The agent is busy; try Replace once it's idle",
  // The words may have gone into the prompt and stayed there, or never shown (a survey took a digit, a leading `!`
  // made it Claude's bash mode): only Screen tells which.
  unsent: "Not sent. Your words may be in the prompt at the desk: check Screen.",
  attachment: "Not sent: an attached file is no longer on the server. Remove it and attach it again.",
  draft: "Something is typed in its prompt at the desk: send or clear it first",
  background: "Background work would stop",
  "not-restarted": "Claude didn't come back: check Screen",
  options: "Claude was started with options the chat can't repeat: restart it at the desk",
  "not-quit": "Claude didn't quit: check Screen",
};

/**
 * A card's options as buttons: `primary` the large ones, in the agent's order,
 * the first of them the main button; `secondary` (a lasting rule, a mode
 * switch) the quieter row, so a "don't ask again" is never the obvious tap.
 */
export function cardButtons(card: Card): { primary: CardOption[]; secondary: CardOption[] } {
  return { primary: card.options.filter((o) => !o.secondary), secondary: card.options.filter((o) => o.secondary) };
}

/** Longer than this, a permission's first detail line is cut in the title (the detail shows it whole). */
const TITLE_DETAIL = 80;

/** What the card asks, in plain words: a permission as `Allow Bash command: ls?`, anything else as the agent words it. */
export function cardTitle(card: Card): string {
  if (card.kind !== "permission") return card.title;
  const first = card.detail?.split("\n", 1)[0]?.trim() ?? "";
  if (!first) return `Allow ${card.title}?`;
  return `Allow ${card.title}: ${first.length > TITLE_DETAIL ? `${first.slice(0, TITLE_DETAIL - 1)}…` : first}?`;
}

/** A card as drawn, and the conversation it was read for (the `conv-card`'s). */
export interface ShownCard { card: Card; for: string | null }

/**
 * The `conv-answer` for choosing `option` (with `words`, for one that takes
 * them) on the card shown, in tab `target.windowId`: bound to the
 * conversation the card was read for, not whichever the view shows by the
 * tap, so a card left over from before a /clear can't answer the new
 * conversation's prompt (the server refuses it). Null for a card read for
 * none, but a trust question: an agent asks it before it has a conversation,
 * and the server presses only while that question, by its fingerprint, is up.
 */
export function answerMessage(
  shown: ShownCard, target: { windowId: string; conversation: string | null }, req: string, option: CardOption, words?: string,
): Extract<ClientMessage, { t: "conv-answer" }> | null {
  if (shown.for === null && shown.card.kind !== "trust") return null;
  const text = option.takesText && words?.trim() ? words : undefined;
  return {
    t: "conv-answer", req, windowId: target.windowId, conversation: shown.for,
    fingerprint: shown.card.fingerprint, option: option.index, ...(text !== undefined ? { text } : {}),
  };
}

/** How long a dialog not shown before waits before its buttons take a tap. */
export const CARD_ARM_MS = 400;

/**
 * When the card read as `fingerprint` starts taking taps: a dialog not on
 * screen before waits `CARD_ARM_MS`, so a second tap meant for the one before
 * (Q2 drawn where Q1's options were) answers nothing; the same dialog again
 * keeps the time it had.
 */
export function cardArmedAt(before: { fingerprint: string; at: number } | null, fingerprint: string, now: number): number {
  return before?.fingerprint === fingerprint ? before.at : now + CARD_ARM_MS;
}

/**
 * Whether a `takesText` option of `card` may be chosen with no words: a
 * permission's No and a Codex decline say No outright, while a question's or a
 * plan's field is no answer without them (the server refuses it).
 */
export function wordsOptional(card: Card): boolean {
  return card.kind === "permission" || card.kind === "approval";
}

/** The longest a link's label gets in the Links sheet. */
const LINK_LABEL = 48;

/**
 * Links as rows for the Links sheet: a GitHub pull request reads `owner/repo#12`,
 * anything else as its host and path, cut to 48 characters (the full address is
 * what Open and Copy use).
 */
export function linkRows(links: { url: string; pr: boolean }[]): { url: string; label: string; pr: boolean }[] {
  return links.map(({ url, pr }) => {
    const gh = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/(\d+)/i.exec(url);
    if (gh) return { url, label: `${gh[1]}/${gh[2]}#${gh[3]}`, pr };
    let label = url;
    try {
      const u = new URL(url);
      label = u.host + (u.pathname === "/" ? "" : u.pathname);
    } catch {
      // Not an address the browser reads: shown as it is.
    }
    return { url, label: label.length > LINK_LABEL ? `${label.slice(0, LINK_LABEL - 1)}…` : label, pr };
  });
}

// ---- where the conversation stands ----

/** A model's id as it is called: `claude-opus-5-5` → `Opus 5.5`, `gpt-6.2-sol` → `GPT-6.2 Sol`; any other as it came. */
export function modelName(id: string): string {
  const claude = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id);
  if (claude) return `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}.${claude[3]}`;
  const gpt = /^gpt-([\d.]+)(?:-(.+))?$/.exec(id);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ` ${gpt[2].split("-").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ")}` : ""}`;
  return id;
}

/** A count of tokens as it reads at a glance: `950`, `24k`, `244k`, `1.2M`. */
export function tokenCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** The strip's words for the model, effort and context: `Opus 5.5 · xhigh · 244k`, `GPT-6.2 Sol · max · 39% full`. */
export function statusLine(s: ConvStatus): string {
  const context = s.context === undefined ? "" : s.window ? `${Math.round((s.context / s.window) * 100)}% full` : tokenCount(s.context);
  return [s.model ? modelName(s.model) : "", s.effort ?? "", context].filter(Boolean).join(" · ");
}

/** A quota window's length as people say it: 300 minutes is `5h`, 10080 is `week`. */
export function limitName(minutes: number): string {
  if (minutes === 10080) return "week";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/** The fullest of the agent's own quotas (Codex reports them in its transcript). */
export function fullestLimit(limits: readonly ConvLimit[] | undefined): ConvLimit | undefined {
  return limits?.length ? [...limits].sort((a, b) => b.used - a.used)[0] : undefined;
}

/** How far along a plan is, and what it is on: the item in progress, else the next one waiting. */
export function planLine(plan: readonly PlanItem[]): { done: number; total: number; now: string | null } {
  const done = plan.filter((p) => p.status === "completed").length;
  const now = plan.find((p) => p.status === "in_progress") ?? plan.find((p) => p.status === "pending");
  return { done, total: plan.length, now: now?.text ?? null };
}

// ---- times, as a messenger shows them ----

/** `14:05`, on the viewer's clock; "" for a time that can't be read. */
export function clockTime(at: string): string {
  const d = new Date(at);
  if (!at || Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** The viewer's calendar day of `at` (`2026-12-09`); "" for a time that can't be read. */
export function dayKey(at: string): string {
  const d = new Date(at);
  if (!at || Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A day line's words: `Today`, `Yesterday`, `Mon 7 Dec`, with the year when it isn't this one. */
export function dayLabel(key: string, now: Date): string {
  const [y, m, d] = key.split("-").map(Number) as [number, number, number];
  const day = new Date(y, m - 1, d);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const ago = Math.round((today.getTime() - day.getTime()) / 86_400_000);
  if (ago === 0) return "Today";
  if (ago === 1) return "Yesterday";
  return `${WEEKDAYS[day.getDay()]} ${d} ${MONTH_NAMES[m - 1]}${y === now.getFullYear() ? "" : ` ${y}`}`;
}

