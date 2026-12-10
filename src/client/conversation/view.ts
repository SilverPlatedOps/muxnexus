// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import { SEARCH_LIMITS, type AgentKind } from "../../shared/chat";
import type { Card, ConvItem, ConvStatus, Live, QueuedMessage, StepResult } from "../../shared/conversation";
import type { AgentInfo, ClientMessage, ServerMessage, SessionInfo, UsageWindow, WindowInfo } from "../../shared/protocol";
import { formatElapsed, GLYPH, GLYPH_TITLE, needsYouCount, nextAttention, profileBadge, windowGlyph } from "../agent";
import { workingDots } from "../chat/activity";
import { renderMarkdown } from "../chat/markdown";
import { copyText } from "../copy";
import { badgesShown } from "../display";
import { markdownPath } from "../file-links";
import { isArchived, visualOrder } from "../groups";
import { sessionLabel, tabLabel } from "../labels";
import type { MenuAction, MenuItem } from "../menus";
import { openMenu } from "../popover";
import { createScreen, createWaitingCard } from "./card";
import { createChanges } from "./changes";
import { isImagePath, keepAttachments, keptAttachments, linkedPath, MAX_ATTACHMENTS, sentFiles, thumbnails, uploadFile, type Attachment } from "./attach";
import { SAFE_LINK } from "../live-markdown";
import { editOf, type Edit } from "../../shared/steps";
import { formatReset, kindLabel, trafficLight } from "../usage";
import {
  clipAround, composedAs, type Composed, CONV_ERROR, foldSteps, hitShown, linkRows, mergeItems, pageFor, readForShown, runLine, sendAs, type Step, stepLine, stuckToBottom, writtenElsewhere,
  expireOutgoing, liveLine, type Outgoing, outgoingTag, outgoingText, queuedOnly, queuedTag, shownInput, unsettled, unsettledOnLoad,
  fullestLimit, limitName, modelName, planLine, statusLine, clockTime, dayKey, dayLabel,
} from "./model";

/**
 * One tab's agent as a conversation, for a phone or an iPad: what it said and
 * did, newest at the bottom, and a text box that reaches its prompt (or, while
 * the agent waits on a dialog, the card that answers it). Everything
 * comes from the `conv*` messages; nothing here attaches, selects a window or
 * resizes, so the desk's terminal never changes because the phone looked.
 */

export interface ConversationDeps {
  send(m: ClientMessage): void;
  toast(m: string): void;
  /** A Markdown file an agent linked to, as its `/file?` address: read in the reader, full screen. */
  openFile(path: string): void;
  /** Go to the next workspace waiting on the user, as ⌘J does. */
  nextWaiting(): void;
  /** The tab's note, opened as the desk opens it. */
  openNote(windowId: string): void;
  /** The accounts in the quota panel's order, which picks each account badge's colour (as the tabs get them). */
  profiles(): string[];
  /** The quota window that speaks for an account (the quota panel's summary), if it is known. */
  quota?(profile: string): UsageWindow | undefined;
  /** The "Move to…" picker for a tab: carry its conversation to another account. */
  changeAccount?(windowId: string): void;
}

export interface ConversationView {
  /** Show `windowId` of `session`; the same tab again changes nothing. */
  open(session: string, windowId: string): void;
  close(): void;
  /** True for a conversation message (handled here), false for anything else. */
  onMessage(m: ServerMessage): boolean;
  /** Every `state`: the header's state, badge and Next waiting count. */
  render(sessions: SessionInfo[]): void;
  /**
   * A note's text into the text box of `windowId`'s conversation, after what is
   * there, to be read and sent as any message is. Not done when that tab isn't
   * the one shown, or has no conversation to send to.
   */
  compose(windowId: string, text: string): "composed" | "not-shown" | "nothing-to-send-to";
  /**
   * The conversation's own tools (Note, Changes, Links, Screen) and what picking one does, for the title bar's ⋯,
   * the one menu of the agent on screen; `pick` is false for an action that isn't one of them. Find is a button.
   */
  tools(): { items: MenuItem[]; pick(action: MenuAction): boolean };
  /** Find in the conversation shown: the title bar's Find on a phone, where the conversation's own header is folded away. */
  find(): void;
}

/** Claude's models by id, as `/model` takes them, newest family first. */
const CLAUDE_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** Slash commands that answer in the transcript (no picker on the terminal): offered as `/` is typed. */
interface Command { name: string; what: string; args?: boolean }
const CLAUDE_COMMANDS: Command[] = [
  { name: "/compact", what: "summarise the conversation to free context", args: true },
  { name: "/clear", what: "start a new conversation" },
  { name: "/context", what: "what fills the context" },
  { name: "/cost", what: "this conversation's spend and time" },
  { name: "/model", what: "switch model: /model claude-sonnet-5-5", args: true },
  { name: "/effort", what: "low, medium, high, xhigh or max", args: true },
  { name: "/review", what: "review a pull request", args: true },
  { name: "/init", what: "write a CLAUDE.md for this repo" },
  { name: "/todos", what: "the task list" },
];
const CODEX_COMMANDS: Command[] = [
  { name: "/compact", what: "summarise the conversation to free context" },
  { name: "/new", what: "start a new conversation" },
  { name: "/review", what: "review the current changes" },
  { name: "/diff", what: "the changes, as git shows them" },
  { name: "/init", what: "write an AGENTS.md for this repo" },
];

/** Longer than the server takes to give up on a restart (10 s to exit, 45 s to start again). */
const RESTART_WAIT_MS = 70_000;
/** How much of a step's input or output is shown behind the tap: the server sends them whole. */
const CLIP = 4000;
/** Scrolled this close to the top, the page before is asked for. */
const NEAR_TOP = 240;
/** How often the header's and the working line's durations are brought up to date, and the messages on their way looked at. */
const TICK_MS = 1000;
/** After a page that didn't join what is shown (a failed read), wait this long before asking again. */
const RETRY_MS = 3000;
/** How long the rows of the agent's screen stay after it stopped, for the reply they end to be listed. */
const PEEK_LINGER_MS = 2500;
/** Items and the stop sent from one look of the server's arrive this close together. */
const PEEK_SAME_LOOK_MS = 500;
/** Where what was typed and not sent is kept for this browser tab (sessionStorage): a reload, a switch of view, keeps it. */
const TYPED_KEY = "muxnexus.typed";

function loadTyped(): Map<string, Composed> {
  try {
    const v: unknown = JSON.parse(sessionStorage.getItem(TYPED_KEY) ?? "[]");
    const ok = (e: unknown): e is [string, Composed] =>
      Array.isArray(e) && typeof e[0] === "string" && typeof e[1]?.text === "string" && (e[1].for === null || typeof e[1].for === "string");
    return new Map(Array.isArray(v) ? v.filter(ok).map(([tab, c]) => [tab, { text: c.text, for: c.for }]) : []);
  } catch {
    return new Map();
  }
}

function saveTyped(typed: Map<string, Composed>) {
  try {
    sessionStorage.setItem(TYPED_KEY, JSON.stringify([...typed].filter(([, c]) => c.text.trim() !== "")));
  } catch {
    /* kept for as long as the page is */
  }
}

/** Where the files attached in each tab and uploaded, not sent yet, are kept for this browser tab, as its words are. */
const ATTACHED_KEY = "muxnexus.attached";

function loadAttached(): [string, Omit<Attachment, "id">[]][] {
  try {
    return keptAttachments(JSON.parse(sessionStorage.getItem(ATTACHED_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

function saveAttached(byTab: ReadonlyMap<string, readonly Attachment[]>) {
  try {
    sessionStorage.setItem(ATTACHED_KEY, JSON.stringify(keepAttachments(byTab)));
  } catch {
    /* kept for as long as the page is */
  }
}

/** The conversation a fresh agent's first message starts, before it has an id: the words are bound to it. */
const NONE_YET = "\u0000none-yet";
/** The longest message the server takes (server.ts `isText`): one longer is refused with no `conv-result`. */
const MAX_TEXT = 100_000;
/** A send with no answer by then is given up, so Send comes back whatever happened to it. */
const SEND_GIVE_UP_MS = 15_000;
/** And for each image: the server waits up to this long (its IMAGE_MS) for the agent to take each one. */
const SEND_PER_IMAGE_MS = 6_000;

const FIND = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="7" cy="7" r="4.5"></circle><path d="m10.5 10.5 3 3"></path></svg>';
/** A paperclip: attach a photo or a file. */
const PAPERCLIP = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.4 11.1l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5"></path></svg>';
const PLAY = '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 3v10l8-5z"></path></svg>';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(cls: string, text?: string): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  return b;
}

const clip = (s: string) => clipAround(s, CLIP).text;

/** How long a step took: "8s", "1m12s", "2h05". Blank under a second, or when a time can't be read. */
function took(from: string, to: string): string {
  const secs = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  if (!(secs >= 1)) return "";
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m${String(secs % 60).padStart(2, "0")}s`;
  return `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}`;
}

/** The header's words for what the agent is doing, with how long where that changes what you do. */
function stateWords(a: AgentInfo | undefined, now: number): string {
  const since = (words: string, at: string | undefined) => {
    const e = formatElapsed(at, now);
    return e ? `${words} · ${e}` : words;
  };
  if (!a) return "";
  if (a.state === "input") return since("Waiting for you", a.waitingSince ?? a.since);
  if (a.state === "running") return since("Working", a.turnStartedAt ?? a.since);
  return "Idle";
}

export function createConversationView(host: HTMLElement, deps: ConversationDeps): ConversationView {
  // ---- what is shown ----
  let session: string | null = null;
  let windowId: string | null = null;
  let sessions: SessionInfo[] = [];
  /** The tab's agent as the last `conv` said: undefined until one comes, null for none. */
  let agent: AgentKind | null | undefined;
  /** What a message is bound to: the `conv`'s conversation. Null: nothing to send to yet. */
  let conversation: string | null = null;
  let items: ConvItem[] = [];
  /** Results whose step is on a page not loaded yet: applied when that page comes. */
  let orphans: StepResult[] = [];
  /** Byte offset of the oldest row shown: an older page is asked for before it. */
  let start = 0;
  /** The `conv-more` out, by its request id: one at a time. */
  let asking: string | null = null;
  let retryAt = 0;
  /** The `conv-around` out (its id) for this item (a search hit for `find`): its page replaces the list instead of joining it. */
  let aroundFor: { req: string; id: string; find: string } | null = null;
  /** The list shows a page found by search, not the newest: new items are not appended, and Back to latest is offered. */
  let detached = false;
  let card: Card | null = null;
  let screen = false;
  let working = false;
  /** What the agent's own screen shows of the turn under way, as the last `conv-live` said: for the working line and the rows under it. */
  let live: Live | null = null;
  /** The turn's seconds as the agent last counted them, and when that was read: they count on from there. */
  let liveSince: { elapsed: number; at: number } | null = null;
  /** The rows of its screen shown under the working line. */
  let peek: string[] = [];
  /**
   * When rows left on show after the agent stopped come down, 0 while it works: the reply they are the end of is
   * listed a moment after the stop, and until then (or this time) they stay, so nothing blinks out in between.
   */
  let peekUntil = 0;
  /** When items last joined the list: rows whose item came with the stop have nothing left to wait for. */
  let arrivedAt = 0;
  /** A send waiting for its `conv-result`, in the tab shown, and the conversation it went to: Send stays off, so a double tap pastes once. */
  let pending: { req: string; text: string; to: string; timer: ReturnType<typeof setTimeout> } | null = null;
  /** The messages sent from each tab that its transcript hasn't shown yet: drawn after the last item, until their own item comes. */
  const outgoingIn = new Map<string, Outgoing[]>();
  /** How the outgoing bubbles were last drawn: they are drawn again only when that changes. */
  let outgoingDrawn = "";
  /** Each send given up on, its words handed back to its tab: an answer that still comes says what became of them. */
  const gaveUp = new Map<string, { tab: string; text: string }>();
  /** A stop waiting for its `conv-result`. */
  let stopping: string | null = null;
  /** The tab's agent starts its conversation with its first message (a new Codex): what is typed is for that one. */
  let fresh = false;
  /** What the text box holds, and the conversation it was written for. */
  let composed: Composed = { text: "", for: null };
  /** What was typed in each tab and not sent, with the conversation it was for: switching tabs keeps it, and a reload. */
  const typed = loadTyped();
  /** The files attached in each tab and not sent yet, uploading or uploaded: switching tabs keeps them, and a reload the uploaded ones. */
  const attachedIn = new Map<string, Attachment[]>();
  let attachSeq = 0;
  for (const [tab, files] of loadAttached()) attachedIn.set(tab, files.map((f) => ({ id: ++attachSeq, ...f })));
  /** Each send that took files, by its request id: the tab and the files, cleared from it once the send is done. */
  const filesSent = new Map<string, { tab: string; files: number[] }>();
  /** Send was pressed on words written for the conversation before: the line over the box asks before they go to this one. */
  let confirming = false;
  let seq = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  // ---- the screen ----
  const head = el("header", "conv-head");
  const state = el("div", "conv-state");
  const stateGlyph = el("span", "glyph none");
  const stateText = el("span", "conv-state-text");
  const badge = el("span", "pbadge");
  badge.hidden = true;
  state.append(stateGlyph, stateText, badge);
  const nextBtn = button("conv-next");
  nextBtn.title = "Go to the next workspace waiting on you";
  const nextCount = el("span", "conv-next-count");
  nextBtn.innerHTML = PLAY;
  nextBtn.append(el("span", "conv-next-label", "Next waiting"), nextCount);
  nextBtn.onclick = () => deps.nextWaiting();
  // Find, one tap: the rest of the conversation's tools are in the title bar's ⋯, the agent's one menu.
  const findBtn = button("conv-menu");
  findBtn.innerHTML = FIND;
  findBtn.setAttribute("aria-label", "Find in this conversation");
  findBtn.title = "Find in this conversation";
  head.append(state, nextBtn, findBtn);

  /** Where the conversation stands, in a line under the title: model, effort, context, quota, plan. Tapped, the whole. */
  const info = button("conv-info");
  info.hidden = true;
  const infoBadge = el("span", "pbadge conv-info-badge");
  const infoText = el("span", "conv-info-text");
  const infoQuota = el("span", "conv-info-quota");
  const infoPlan = el("span", "conv-info-plan");
  info.append(infoBadge, infoText, infoQuota, infoPlan);
  /** As the transcript last said, for the conversation shown; null before its first word. */
  let status: ConvStatus | null = null;
  /** The messages waiting in the agent's queue, as the server read them from the transcript (`conv-queue`). */
  let queued: QueuedMessage[] = [];
  /** A Shift+Tab on its way: the button waits for its answer. */
  let modeReq: string | null = null;
  /** A restart on its way, and the tab it is for: its answer is heard wherever the phone has moved since. */
  let restartReq: { req: string; tab: string } | null = null;
  /** The background work a restart would stop, as Claude named it: the user agrees to stop it, or not. */
  let restartWork: string[] | null = null;

  const body = el("div", "conv-body");
  const older = button("conv-older");
  const list = el("div", "conv-list");
  const workingEl = el("div", "conv-working");
  workingEl.setAttribute("role", "status");
  const workingText = el("span", "conv-working-text");
  workingEl.append(workingDots(), workingText);
  const empty = el("div", "conv-empty");
  /** The messages on their way, after the last item: never among the items, which are the transcript's alone. */
  const outEl = el("div", "conv-list conv-outgoing-list");
  outEl.hidden = true;
  /** The last rows of the agent's screen, under the working line: what it is drawing now, to look at only. */
  const peekEl = el("div", "conv-peek");
  peekEl.hidden = true;
  peekEl.setAttribute("aria-hidden", "true");
  const peekText = el("pre", "conv-peek-text");
  peekEl.append(peekText);
  body.append(older, list, outEl, workingEl, peekEl, empty);
  const newBtn = button("conv-new", "New messages ↓");
  newBtn.hidden = true;
  /** The tab's terminal, read-only, over the list: from `⋯`, the card's offer, or in place of a tab with no agent. */
  const screenView = createScreen({ send: (m) => deps.send(m), toast: (m) => deps.toast(m), windowId: () => windowId });
  const backBtn = button("conv-new conv-back", "Back to latest ↓");
  backBtn.hidden = true;

  // Links, Search and Changes share one sheet over the list.
  const sheet = el("section", "conv-sheet");
  sheet.hidden = true;
  const sheetBar = el("div", "conv-sheet-bar");
  const sheetTitle = el("div", "conv-sheet-title");
  const sheetClose = button("conv-sheet-btn", "Close");
  sheetBar.append(sheetTitle, sheetClose);
  const linksPane = el("div", "conv-sheet-pane");
  const searchPane = el("div", "conv-sheet-pane");
  const sheetBody = el("div", "conv-sheet-body");
  const changes = createChanges({ send: (m) => deps.send(m), windowId: () => windowId });
  const statusPane = el("div", "conv-sheet-pane conv-status");
  /** One message's words, selectable. */
  const textPane = el("div", "conv-sheet-pane");
  sheetBody.append(linksPane, searchPane, changes.pane, statusPane, textPane);
  sheet.append(sheetBar, sheetBody);
  const main = el("div", "conv-main");
  main.append(body, newBtn, backBtn, screenView.el, sheet);

  /** Where the text box sits: the waiting card takes its place. */
  const slot = el("div", "conv-slot");
  const draftEl = el("div", "conv-draft");
  draftEl.hidden = true;
  const waiting = createWaitingCard({
    send: (m) => deps.send(m),
    toast: (m) => deps.toast(m),
    target: () => (windowId ? { windowId, conversation } : null),
    openScreen: () => screenView.open(false),
  });
  /** Over the box while its words were written for the conversation the tab held before (a /clear, a resume at the desk). */
  const boundEl = el("div", "conv-bound");
  boundEl.hidden = true;
  const boundYes = button("conv-bound-yes", "Send it to the new conversation?");
  boundEl.append(el("span", "conv-bound-text", "Written for the previous conversation in this tab."), boundYes);
  const compose = el("div", "conv-compose");
  const input = el("textarea", "conv-input");
  input.rows = 1;
  input.placeholder = "Message";
  // No enterkeyhint "send": on touch Enter makes a new line, and Send is the button.
  input.setAttribute("aria-label", "Message the agent");
  const stopBtn = button("conv-stop", "Stop");
  stopBtn.title = "Interrupt the agent (Esc at the desk)";
  const sendBtn = button("conv-send", "Send");
  const attachBtn = button("conv-attach");
  attachBtn.innerHTML = PAPERCLIP;
  attachBtn.setAttribute("aria-label", "Attach a photo or a file");
  attachBtn.title = "Attach a photo or a file";
  // No `accept`: a phone then offers its photos, its camera and its files.
  const picker = el("input", "conv-picker");
  picker.type = "file";
  picker.multiple = true;
  picker.hidden = true;
  compose.append(attachBtn, input, stopBtn, sendBtn, picker);
  /** The files attached to the next message, over the text box. */
  const tray = el("div", "conv-tray");
  tray.hidden = true;
  /** The slash commands that match what is typed, to tap rather than remember. */
  const cmdsEl = el("div", "conv-cmds");
  cmdsEl.hidden = true;
  slot.append(draftEl, boundEl, waiting.el, cmdsEl, tray, compose);
  host.replaceChildren(head, info, main, slot);

  // ---- the header ----
  const shownSession = (): SessionInfo | undefined =>
    sessions.find((s) => s.name === session) ?? sessions.find((s) => s.windows.some((w) => w.id === windowId));
  const shownWindow = (): WindowInfo | undefined => shownSession()?.windows.find((w) => w.id === windowId);

  function paintHead() {
    paintInfo();
    const w = shownWindow();
    const g = w ? windowGlyph(w) : "none";
    stateGlyph.className = `glyph ${g}`;
    stateGlyph.textContent = GLYPH[g];
    stateGlyph.title = GLYPH_TITLE[g];
    stateText.textContent = agent === null ? "No agent" : stateWords(w?.agent, Date.now());
    const profile = w?.agent?.profile;
    badge.hidden = !profile || !badgesShown();
    if (profile && !badge.hidden) {
      const b = profileBadge(profile, deps.profiles());
      badge.className = `pbadge${b.slot === null ? "" : ` p${b.slot}`}`;
      badge.textContent = b.initial;
      badge.title = `${b.profile} profile`;
    }
    // Archived workspaces ask for nothing: the sidebar's count, without the one on screen.
    const live = sessions.filter((s) => !isArchived(s, sessionLabel(s)));
    const here = shownSession()?.name ?? session;
    const n = needsYouCount(live.filter((s) => s.name !== here));
    nextCount.textContent = String(n);
    nextCount.hidden = n === 0;
    nextBtn.disabled = nextAttention(visualOrder(live, sessionLabel), here) === null;
    nextBtn.setAttribute("aria-label", n > 0 ? `Next waiting (${n} waiting for you)` : "Next waiting");
  }

  const TOOLS: MenuItem[] = [
    { action: "note", label: "Note", hint: "this tab's" },
    { action: "changes", label: "Changes", hint: "uncommitted" },
    { action: "links", label: "Links" },
    { action: "screen", label: "Screen", hint: "the terminal, read-only" },
  ];
  /** A pick from the conversation's own items; false for any other action. */
  function pickTool(action: MenuAction): boolean {
    if (action === "screen") showScreen();
    else if (action === "links") showLinks();
    else if (action === "search") showSearch();
    else if (action === "changes") {
      if (!windowId) return true;
      openSheet("Changes", changes.pane);
      changes.show();
    }
    else if (action === "note") { if (windowId) deps.openNote(windowId); }
    else return false;
    return true;
  }
  findBtn.onclick = () => { if (windowId) showSearch(); };

  function showScreen() {
    // A tab with no agent already shows it: read it again.
    screenView.open(screenView.state() === "fixed");
  }

  // ---- Links and Search ----
  function openSheet(title: string, pane: HTMLElement) {
    sheetTitle.textContent = title;
    linksPane.hidden = pane !== linksPane;
    searchPane.hidden = pane !== searchPane;
    changes.pane.hidden = pane !== changes.pane;
    statusPane.hidden = pane !== statusPane;
    textPane.hidden = pane !== textPane;
    sheet.hidden = false;
  }

  // ---- where the conversation stands ----
  /** The quota that speaks for this agent: Codex's own, as its transcript reports it, else its account's. */
  function quotaNow(): { text: string; percent: number; resets: string; of: string } | null {
    const own = fullestLimit(status?.limits);
    if (own) {
      return { text: `${limitName(own.minutes)} ${Math.round(own.used)}%`, percent: own.used, of: "Codex", resets: own.resetsAt ? formatReset(new Date(own.resetsAt * 1000).toISOString(), Date.now()) : "" };
    }
    const profile = shownWindow()?.agent?.profile;
    const w = profile ? deps.quota?.(profile) : undefined;
    return w && profile ? { text: `${kindLabel(w.kind)} ${Math.round(w.percent)}%`, percent: w.percent, of: profile, resets: formatReset(w.resetsAt, Date.now()) } : null;
  }

  function paintInfo() {
    const words = status ? statusLine(status) : "";
    const plan = status?.plan?.length ? planLine(status.plan) : null;
    const quota = agent ? quotaNow() : null;
    info.hidden = !windowId || !agent || (!words && !plan && !quota);
    if (info.hidden) return;
    const profile = shownWindow()?.agent?.profile;
    infoBadge.hidden = !profile;
    if (profile) {
      const b = profileBadge(profile, deps.profiles());
      infoBadge.className = `pbadge conv-info-badge${b.slot === null ? "" : ` p${b.slot}`}`;
      infoBadge.textContent = b.initial;
    }
    // A mode that changes what Claude does unasked is worth the strip's room; the usual one isn't.
    const mode = status?.mode && !["default", "manual mode", "auto mode"].includes(status.mode) ? status.mode.replace(/ mode$/, "") : "";
    infoText.textContent = [words, mode, status?.update ? "update ready" : ""].filter(Boolean).join(" · ");
    infoText.hidden = !words;
    infoQuota.textContent = quota?.text ?? "";
    infoQuota.className = `conv-info-quota${quota ? ` ${trafficLight(quota.percent)}` : ""}`;
    infoQuota.hidden = !quota;
    infoPlan.textContent = plan ? `${plan.done}/${plan.total}${plan.now ? ` · ${plan.now}` : ""}` : "";
    infoPlan.hidden = !plan;
    info.setAttribute("aria-label", ["Status", words, quota?.text, plan ? `plan ${plan.done} of ${plan.total} done` : ""].filter(Boolean).join(", "));
    if (!sheet.hidden && !statusPane.hidden) paintStatus();
  }

  /**
   * Claude quit and opened again on this conversation, as `/exit` and `claude --resume` at the desk: an update
   * installed runs. Background work stops with it, so with any the user sees it first and agrees, or doesn't.
   */
  function restartRow(row: (label: string, ...value: (string | Node)[]) => HTMLElement, s: ConvStatus): HTMLElement {
    const send = (stop?: string[]) => {
      if (!windowId || restartReq) return;
      const req = `restart-${++seq}`;
      restartReq = { req, tab: windowId };
      deps.send({ t: "conv-restart", req, windowId, conversation, ...(stop ? { stop } : {}) });
      // The server answers within a minute (an exit, then a resume); an answer lost with the connection never comes.
      setTimeout(() => {
        if (restartReq?.req !== req) return;
        restartReq = null;
        deps.toast("No word on the restart: look at the tab");
        if (!sheet.hidden && !statusPane.hidden) paintStatus();
      }, RESTART_WAIT_MS);
      restartWork = null;
      deps.toast("Restarting Claude…");
      paintStatus();
    };
    const box = el("div", "conv-choices");
    if (restartWork) {
      const list = el("ul", "conv-restart-work");
      for (const w of restartWork) list.append(el("li", undefined, w));
      const work = restartWork;
      const go = button("conv-choice", "Stop it and restart");
      go.onclick = () => send(work);
      const no = button("conv-choice", "Cancel");
      no.onclick = () => {
        restartWork = null;
        paintStatus();
      };
      box.append(go, no);
      return row("Claude", "Restarting stops this background work:", list, box);
    }
    const again = button("conv-choice", restartReq ? "Restarting…" : s.update ? "Restart to update" : "Restart");
    again.disabled = asked() || restartReq !== null || working;
    again.onclick = () => send();
    box.append(again);
    const what = s.update ? "An update is installed" : "Running";
    return row("Claude", what, el("div", "conv-status-dim", "quits it and opens this conversation again"), box);
  }

  const MARK: Record<string, string> = { completed: "✓", in_progress: "◐", pending: "○" };
  /** The plan's steps shown, across the sheet's redraws. */
  let planOpen = false;
  function paintStatus() {
    const row = (label: string, ...value: (string | Node)[]) => {
      const r = el("div", "conv-status-row");
      const v = el("div", "conv-status-value");
      v.append(...value);
      r.append(el("div", "conv-status-label", label), v);
      return r;
    };
    // Three groups, in this order: what it stands at (read only), what you change often, then upkeep.
    const parts: HTMLElement[] = [];
    const s = status ?? {};
    const group = (title: string, rows: HTMLElement[]) => { if (rows.length) parts.push(el("h3", "conv-status-group", title), ...rows); };
    const now: HTMLElement[] = [];
    if (s.context !== undefined) {
      const of = s.window ? ` of ${s.window.toLocaleString()} (${Math.round((s.context / s.window) * 100)}%)` : "";
      now.push(row("Context", `${s.context.toLocaleString()} tokens${of}`, el("div", "conv-status-dim", "what the last request sent the model")));
    }
    const quota = quotaNow();
    if (quota) {
      const v: (string | Node)[] = [`${quota.of} · ${quota.text} used`];
      if (quota.resets) v.push(el("div", "conv-status-dim", `resets ${quota.resets}`));
      now.push(row("Quota", ...v));
    }
    if (s.plan?.length) {
      const p = planLine(s.plan);
      const list = el("ol", "conv-plan");
      for (const item of s.plan) {
        const li = el("li", `conv-plan-item ${item.status}`);
        li.append(el("span", "conv-plan-mark", MARK[item.status] ?? "○"), el("span", "conv-plan-text", item.text));
        list.append(li);
      }
      // Folded: the count says where it stands, the steps are a tap away.
      const fold = el("details", "conv-plan-fold");
      fold.open = planOpen;
      fold.ontoggle = () => { planOpen = fold.open; };
      fold.append(el("summary", "", `${p.done} of ${p.total} done`), list);
      now.push(row("Plan", fold));
    }
    const change: HTMLElement[] = [];
    if (s.model) {
      const v: (string | Node)[] = [`${modelName(s.model)}${s.effort ? ` · ${s.effort} effort` : ""}`, el("div", "conv-status-dim", s.model)];
      // Claude takes `/model <id>` and `/effort <level>` typed with their argument: no picker to answer.
      if (agent === "claude") {
        v.push(choices("Model", CLAUDE_MODELS.map((m) => ({ label: modelName(m), on: s.model === m, text: `/model ${m}` }))));
        v.push(choices("Effort", EFFORTS.map((e) => ({ label: e, on: s.effort === e, text: `/effort ${e}` }))));
      }
      change.push(row("Model", ...v));
    }
    if (s.mode) {
      const next = button("conv-choice", "Next mode");
      next.title = "Shift+Tab: default → accept edits → plan → auto";
      next.disabled = asked() || modeReq !== null;
      next.onclick = () => {
        if (!windowId || modeReq) return;
        modeReq = `mode-${++seq}`;
        deps.send({ t: "conv-mode", req: modeReq, windowId, conversation });
        paintStatus();
      };
      const box = el("div", "conv-choices");
      box.append(next);
      change.push(row("Mode", s.mode, el("div", "conv-status-dim", "what Claude may do without asking"), box));
    }
    const id = windowId;
    const maintenance: HTMLElement[] = [];
    if (agent === "claude" && shownWindow()?.conversation) maintenance.push(restartRow(row, s));
    if (deps.changeAccount && id && agent === "claude" && shownWindow()?.conversation) {
      const move = button("conv-sheet-btn conv-status-move", "Change account…");
      move.onclick = () => deps.changeAccount?.(id);
      maintenance.push(row("Account", move));
    }
    group("Now", now);
    group("Change", change);
    group("Upkeep", maintenance);
    statusPane.replaceChildren(...(parts.length ? parts : [sheetNote("Nothing read yet")]));
  }

  /** A row of buttons, each typing its command: off while the agent works or waits (a command then would queue, or answer). */
  function choices(label: string, options: { label: string; on: boolean; text: string }[]): HTMLElement {
    const box = el("div", "conv-choices");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", label);
    for (const o of options) {
      const b = button(`conv-choice${o.on ? " on" : ""}`, o.label);
      b.disabled = o.on || working || asked() || !target() || pending !== null;
      b.title = working ? "After this turn" : o.text;
      b.onclick = () => runCommand(o.text);
      box.append(b);
    }
    return box;
  }

  /** A slash command sent as a message: its answer comes back as a notice under it. */
  function runCommand(text: string) {
    const to = target();
    if (!to || working || asked() || pending) return;
    if (attachedNow().length > 0) return deps.toast("Send or remove the attached files first");
    closeSheet();
    sendTo(text, to);
  }

  info.onclick = () => {
    if (!windowId) return;
    openSheet("Status", statusPane);
    paintStatus();
  };
  const closeSheet = () => { sheet.hidden = true; };
  sheetClose.onclick = closeSheet;

  const sheetNote = (text: string) => el("div", "conv-sheet-note", text);

  let linksReq: string | null = null;

  function showLinks() {
    if (!windowId) return;
    linksReq = `links-${++seq}`;
    linksPane.replaceChildren(sheetNote("Reading links…"));
    openSheet("Links", linksPane);
    deps.send({ t: "conv-links", req: linksReq, windowId });
  }

  function drawLinks(links: { url: string; pr: boolean }[]) {
    const rows = linkRows(links);
    if (rows.length === 0) {
      linksPane.replaceChildren(sheetNote("No links in this conversation"));
      return;
    }
    linksPane.replaceChildren(...rows.map((r) => {
      const row = el("div", `conv-link${r.pr ? " pr" : ""}`);
      const label = el("div", "conv-link-label", r.label);
      const full = el("div", "conv-link-url", r.url);
      const open = button("conv-sheet-btn", "Open");
      open.onclick = () => {
        // Only a web address leaves for a new tab; the address came from the conversation.
        if (/^https?:\/\//i.test(r.url) && SAFE_LINK.test(r.url)) window.open(r.url, "_blank", "noopener");
        else deps.toast("Not a web address");
      };
      const copy = button("conv-sheet-btn", "Copy");
      copy.onclick = () => { void copyText(r.url).then((ok) => deps.toast(ok ? "Copied" : "Couldn't copy")); };
      const buttons = el("div", "conv-link-buttons");
      buttons.append(open, copy);
      row.append(label, full, buttons);
      return row;
    }));
  }

  const searchForm = el("form", "conv-search-form");
  const searchInput = el("input", "conv-search-input");
  searchInput.type = "search";
  searchInput.placeholder = "Search this conversation";
  searchInput.maxLength = SEARCH_LIMITS.query;
  searchInput.setAttribute("enterkeyhint", "search");
  searchInput.setAttribute("aria-label", "Search this conversation");
  searchInput.autocomplete = "off";
  const searchGo = button("conv-sheet-btn", "Search");
  searchGo.type = "submit";
  searchForm.append(searchInput, searchGo);
  const searchNote = sheetNote("");
  searchNote.hidden = true;
  const searchHits = el("div", "conv-hits");
  const searchMore = button("conv-sheet-btn conv-hits-more", "Older matches");
  searchMore.hidden = true;
  searchPane.append(searchForm, searchNote, searchHits, searchMore);
  /** The search out, and the cursor its older matches continue from. */
  let searchReq: { req: string; more: boolean } | null = null;
  let searchNext: number | undefined;
  let searchedFor = "";

  function showSearch() {
    openSheet("Search", searchPane);
    searchInput.focus();
  }

  function runSearch(more: boolean) {
    const query = more ? searchedFor : searchInput.value.trim();
    if (!windowId || !query) return;
    searchedFor = query;
    const req = `search-${++seq}`;
    searchReq = { req, more };
    searchNote.textContent = "Searching…";
    searchNote.hidden = false;
    searchMore.disabled = true;
    if (!more) {
      searchHits.replaceChildren();
      searchMore.hidden = true;
    }
    deps.send({ t: "conv-search", req, windowId, query, ...(more && searchNext !== undefined ? { cursor: searchNext } : {}) });
  }
  searchForm.onsubmit = (e) => {
    e.preventDefault();
    searchInput.blur();
    runSearch(false);
  };
  searchMore.onclick = () => runSearch(true);

  function drawHits(m: Extract<ServerMessage, { t: "conv-search-result" }>) {
    searchNext = m.next;
    const find = searchedFor;
    searchHits.append(...m.hits.map((h) => {
      const row = button("conv-hit-row", h.snippet);
      row.onclick = () => goTo(h.id, h.offset, find);
      return row;
    }));
    const any = searchHits.childElementCount > 0;
    // A long conversation is searched a stretch at a time: none found yet is not none at all.
    searchNote.textContent = any ? "" : m.next !== undefined ? `No matches for "${searchedFor}" in the latest part` : `No matches for "${searchedFor}"`;
    searchNote.hidden = any;
    searchMore.hidden = m.next === undefined;
    searchMore.disabled = false;
  }

  /**
   * Shows the item a search hit for `find` names: scrolled to if it is on screen with the match, else the page around
   * it replaces the list (a step listed without the result the match is in, too).
   */
  function goTo(id: string, offset: number, find: string) {
    if (!windowId) return;
    closeSheet();
    // A jump tapped while another is out replaces it, one to a hit already on screen too: the earlier one's page, if
    // it comes, is dropped rather than shown over this one.
    aroundFor = null;
    if (hitShown(drawn.get(id)?.item, find)) {
      reveal(id, find);
      return;
    }
    const req = `around-${++seq}`;
    aroundFor = { req, id, find };
    deps.send({ t: "conv-around", req, windowId, offset });
  }

  let hitTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Scrolls item `id` to the middle of the list and marks it for a moment; false when it isn't listed. A step is
   * opened, its input and output shown around `find` (a window of them, for a match past the clip), and the match
   * scrolled to.
   */
  function reveal(id: string, find?: string): boolean {
    const shown = drawn.get(id);
    if (!shown) return false;
    const e = shown.el;
    let target: HTMLElement = e;
    // A step in a folded run: the run opens first.
    const run = e.closest<HTMLDetailsElement>("details.conv-steps");
    if (run) run.open = true;
    // A step that sent files is drawn with them, its own row first.
    const step = e instanceof HTMLDetailsElement ? e : e.querySelector<HTMLDetailsElement>(":scope > details.conv-step");
    if (find && shown.item.kind === "step" && step) {
      step.querySelector(":scope > .conv-step-body")?.remove();
      step.append(stepBody(shown.item, find));
      step.open = true;
      const match = step.querySelector<HTMLElement>(".conv-match");
      const pre = match?.closest<HTMLElement>(".conv-pre");
      if (match && pre) {
        // The output scrolls in its own box: the match to its middle first.
        pre.scrollTop += match.getBoundingClientRect().top - pre.getBoundingClientRect().top - pre.clientHeight / 2;
        target = pre;
      }
    }
    const room = body.clientHeight - target.offsetHeight;
    body.scrollTop += target.getBoundingClientRect().top - body.getBoundingClientRect().top - Math.max(0, room) / 2;
    list.querySelector(".conv-found")?.classList.remove("conv-found");
    e.classList.add("conv-found");
    clearTimeout(hitTimer);
    hitTimer = setTimeout(() => e.classList.remove("conv-found"), 2400);
    return true;
  }

  backBtn.onclick = () => {
    if (!windowId) return;
    backBtn.disabled = true;
    // Opened again for the same tab, the newest page replaces everything shown (a `conv`).
    deps.send({ t: "conv-open", windowId });
  };

  /** Back to the newest page and the live list: a tab switch, a close, or a `conv`. */
  function attached() {
    detached = false;
    aroundFor = null;
    backBtn.hidden = true;
    backBtn.disabled = false;
  }

  function resetSheet() {
    closeSheet();
    linksReq = null;
    searchReq = null;
    searchNext = undefined;
    searchedFor = "";
    searchInput.value = "";
    searchHits.replaceChildren();
    searchNote.hidden = true;
    searchMore.hidden = true;
  }

  // ---- the items ----
  /** A step's input or output: from the start, or around `find` (a search's match), the match marked. Text, never markup. */
  function stepPre(text: string, find?: string): HTMLPreElement {
    const { text: shown, at } = clipAround(text, CLIP, find);
    const pre = el("pre", "conv-pre");
    if (at === undefined || !find) pre.textContent = shown;
    else pre.append(shown.slice(0, at), el("mark", "conv-match", shown.slice(at, at + find.length)), shown.slice(at + find.length));
    return pre;
  }

  /** An edit as its lines out and in, scrolling sideways together as the Changes sheet's diffs do. */
  function editEl(edit: Edit): HTMLElement {
    const lines = el("div", "conv-diff-lines conv-step-diff");
    const inner = el("div", "conv-diff-inner");
    for (const r of edit.rows) {
      const row = el("div", `conv-diff-row ${r.kind}`);
      row.append(el("span", "conv-diff-sign", r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""), el("span", "conv-diff-text", r.text));
      inner.append(row);
    }
    lines.append(inner);
    return lines;
  }

  function stepBody(it: Step, find?: string): HTMLElement {
    const box = el("div", "conv-step-body");
    // An edit reads as the lines it changed; opened from a search hit, as its input, where the match is marked.
    const edit = find ? null : editOf(it.tool, it.input);
    if (edit) box.append(el("div", "conv-step-label", "Change"), editEl(edit));
    // A step listed from its result alone (its call too far back to read) has no input to show.
    else if (it.input) box.append(el("div", "conv-step-label", "Input"), stepPre(shownInput(it), find));
    if (it.result) {
      box.append(el("div", "conv-step-label", it.result.ok ? "Output" : "Output · failed"));
      box.append(it.result.output ? stepPre(it.result.output, find) : el("pre", "conv-pre", "(no output)"));
    } else box.append(el("div", "conv-step-label", "No result yet"));
    return box;
  }

  function stepEl(it: Step): HTMLElement {
    const d = el("details", `conv-item conv-step ${it.result ? (it.result.ok ? "ok" : "failed") : "pending"}`);
    const line = el("summary", "conv-step-line");
    line.append(el("span", "conv-step-mark", it.result ? (it.result.ok ? "✓" : "✗") : "·"), el("span", "conv-step-text", stepLine(it)));
    // An edit's size in lines, as the Changes sheet counts a file's.
    const edit = editOf(it.tool, it.input);
    if (edit) {
      const delta = el("span", "conv-change-counts conv-step-delta");
      if (edit.added) delta.append(el("span", "conv-change-add", `+${edit.added}`));
      if (edit.removed) delta.append(el("span", "conv-change-del", `−${edit.removed}`));
      line.append(delta);
    }
    const time = it.result ? took(it.at, it.result.at) : "";
    if (time) line.append(el("span", "conv-step-time", time));
    d.append(line);
    // Built on the first open: a long conversation holds hundreds of steps nobody opens.
    d.addEventListener("toggle", () => { if (d.open && d.childElementCount === 1) d.append(stepBody(it)); });
    return d;
  }

  /** The time a message was written, small in its bubble's corner, as a messenger shows it. */
  function stamp(bubble: HTMLElement, at: string) {
    const t = clockTime(at);
    if (t) bubble.append(el("span", "conv-time", t));
  }

  function itemEl(it: ConvItem): HTMLElement {
    let e: HTMLElement;
    switch (it.kind) {
      case "you": {
        e = el("div", "conv-item conv-you");
        if (it.queued) e.append(el("div", "conv-meta", queuedTag(it.images ?? 0)));
        const b = el("div", "conv-bubble", it.text);
        stamp(b, it.at);
        e.append(b);
        break;
      }
      case "peer": {
        e = el("div", "conv-item conv-peer");
        const b = el("div", "conv-bubble", it.text);
        stamp(b, it.at);
        e.append(el("div", "conv-meta", `from @${it.from}`), b);
        break;
      }
      case "agent": {
        e = el("div", "conv-item conv-agent");
        const b = el("div", "conv-bubble");
        b.append(renderMarkdown(it.text, windowId ?? undefined));
        stamp(b, it.at);
        // The images the reply links to, shown under it: a path on the agent's machine, read through this server.
        const linked = [...b.querySelectorAll<HTMLAnchorElement>("a[href]")].map((a) => linkedPath(a.getAttribute("href") ?? "") ?? "");
        const thumbs = thumbnails(linked.filter(isImagePath), windowId);
        if (thumbs) b.append(thumbs);
        e.append(b);
        break;
      }
      case "step": {
        const sent = sentFiles(it);
        const thumbs = sent.length > 0 ? thumbnails(sent, windowId) : null;
        if (thumbs) {
          // Files the agent sent the user: the pictures stay in sight, the step under them as any other.
          e = el("div", "conv-item conv-sent");
          e.append(stepEl(it), thumbs);
        } else e = stepEl(it);
        break;
      }
      case "images":
        e = el("div", "conv-item conv-you conv-images");
        e.append(thumbnails(it.paths, windowId) ?? el("div", "conv-meta", `${it.paths.length} image${it.paths.length === 1 ? "" : "s"}`));
        break;
      case "notice":
        e = el("div", "conv-item conv-notice", it.text);
        break;
    }
    e.dataset.id = it.id;
    return e;
  }

  /** What each listed item was drawn from: an item that changed (a step's result came) is drawn again. */
  const drawn = new Map<string, { item: ConvItem; el: HTMLElement }>();

  /** A run of steps folded into one line, its steps listed under it. */
  interface Run { el: HTMLDetailsElement; mark: HTMLElement; text: HTMLElement; failed: HTMLElement; time: HTMLElement; box: HTMLElement }
  /** The run each folded step is in: a run that grows keeps its block, open or folded. */
  let runOf = new Map<string, Run>();

  function runEl(): Run {
    const d = el("details", "conv-item conv-steps");
    const line = el("summary", "conv-step-line");
    const r: Run = {
      el: d, mark: el("span", "conv-step-mark"), text: el("span", "conv-step-text"), failed: el("span", "conv-steps-failed"),
      time: el("span", "conv-step-time"), box: el("div", "conv-steps-list"),
    };
    line.append(r.mark, r.text, r.failed, r.time);
    d.append(line, r.box);
    return r;
  }

  function paintRun(r: Run, steps: Step[]) {
    const failed = steps.filter((s) => s.result && !s.result.ok).length;
    const done = steps.every((s) => s.result);
    r.el.className = `conv-item conv-steps ${failed ? "failed" : done ? "ok" : "pending"}`;
    r.mark.textContent = failed ? "✗" : done ? "✓" : "·";
    r.text.textContent = `${steps.length} steps · ${runLine(steps)}`;
    r.failed.textContent = `${failed} failed`;
    r.failed.hidden = !failed;
    // Steps run side by side finish in any order: the run took until its last result, once all are in.
    const end = done ? steps.reduce((m, s) => (s.result!.at > m ? s.result!.at : m), "") : "";
    r.time.textContent = end ? took(steps[0]!.at, end) : "";
  }

  /** Puts `want` in `parent` in that order, moving only what is out of place (a moved box loses its scroll). */
  function place(parent: HTMLElement, want: HTMLElement[]) {
    want.forEach((e, i) => { if (parent.children[i] !== e) parent.insertBefore(e, parent.children[i] ?? null); });
    while (parent.children.length > want.length) parent.lastElementChild!.remove();
  }

  /** Lays the drawn items out in `items`' order, steps in a row folded into their run's block. */
  function layout() {
    const next = new Map<string, Run>();
    const taken = new Set<Run>();
    const folded = foldSteps(items, (s) => sentFiles(s).length > 0);
    // A line naming the day wherever the day changes, as a messenger's list has.
    const days: (HTMLElement | null)[] = [];
    let lastDay = "";
    for (const x of folded) {
      const day = dayKey(Array.isArray(x) ? x[0]!.at : x.at);
      if (!day || day === lastDay) days.push(null);
      else {
        lastDay = day;
        let sep = daySeps.get(day);
        if (!sep) daySeps.set(day, (sep = el("div", "conv-day", dayLabel(day, new Date()))));
        days.push(sep);
      }
    }
    const top = folded.map((x) => {
      if (!Array.isArray(x)) return drawn.get(x.id)!.el;
      let r = x.map((s) => runOf.get(s.id)).find((y) => y && !taken.has(y));
      if (!r) {
        r = runEl();
        // A step opened to watch it stays in sight when the next one folds it into a run.
        r.el.open = x.some((s) => drawn.get(s.id)!.el.matches("details[open]"));
      }
      taken.add(r);
      place(r.box, x.map((s) => drawn.get(s.id)!.el));
      paintRun(r, x);
      for (const s of x) next.set(s.id, r);
      return r.el;
    });
    place(list, top.flatMap((e, i) => (days[i] ? [days[i]!, e] : [e])));
    runOf = next;
  }
  /** The day lines drawn, by day: kept, so a list laid out again moves none it needn't. */
  const daySeps = new Map<string, HTMLElement>();

  /** Shows `next`, new items going at the end or the top; returns how many were new. */
  function paintItems(next: ConvItem[], where: "append" | "prepend" | "all"): number {
    if (where === "all") {
      drawn.clear();
      runOf.clear();
      list.replaceChildren();
    }
    let fresh = 0;
    for (const it of next) {
      const had = drawn.get(it.id);
      if (!had) {
        drawn.set(it.id, { item: it, el: itemEl(it) });
        fresh++;
      } else if (had.item !== it) {
        const e = itemEl(it);
        // A step that sent files is drawn with them: its own row is the details inside.
        const stepOf = (x: HTMLElement) => (x instanceof HTMLDetailsElement ? x : x.querySelector<HTMLDetailsElement>(":scope > details.conv-step"));
        const was = stepOf(had.el);
        const now = stepOf(e);
        if (was?.open && now) now.open = true;
        had.el.replaceWith(e);
        drawn.set(it.id, { item: it, el: e });
      }
    }
    items = next;
    layout();
    return fresh;
  }

  /** Results still waiting for their step, once `incoming` is merged. */
  function keepOrphans(incoming: (ConvItem | StepResult)[]) {
    const steps = new Set(items.flatMap((i) => (i.kind === "step" ? [i.id] : [])));
    const results = incoming.filter((i): i is StepResult => i.kind === "step-result");
    orphans = [...orphans, ...results].filter((r) => !steps.has(r.id));
  }

  const atEnd = () => stuckToBottom(body.scrollTop, body.scrollHeight, body.clientHeight);
  /** A scroll to the end asked for while the list had no height (a chat over it): done once it has one. */
  let endWhenShown = false;
  const toEnd = () => {
    if (body.clientHeight === 0) endWhenShown = true;
    else body.scrollTop = body.scrollHeight;
  };

  function paintBody() {
    // A tab with no agent shows its Screen in place of all this.
    const none = agent === null;
    list.hidden = none;
    empty.hidden = none || !(agent === undefined || (items.length === 0 && outgoingNow().length === 0));
    empty.textContent = agent === undefined ? "Loading…" : "Nothing said yet";
    older.hidden = none || agent === undefined || (start === 0 && items.length === 0);
    older.disabled = asking !== null || start === 0;
    older.textContent = asking !== null ? "Loading earlier messages…" : start > 0 ? "Show earlier messages" : "Start of the conversation";
  }

  /** No rows of the agent's screen are shown any more. */
  function dropPeek() {
    peek = [];
    peekUntil = 0;
  }

  /** The agent stopped, or its screen shows nothing to read: rows on show stay a moment for their item to take their place. */
  function lingerPeek() {
    if (peek.length === 0 || peekUntil !== 0) return;
    if (Date.now() - arrivedAt < PEEK_SAME_LOOK_MS) dropPeek();
    else peekUntil = Date.now() + PEEK_LINGER_MS;
  }

  function paintWorking() {
    const stuck = atEnd();
    const on = working && !!agent && !detached;
    workingEl.hidden = !on;
    if (on) workingText.textContent = liveLine(items, live, liveSince, Date.now());
    if (peekUntil !== 0 && Date.now() >= peekUntil) dropPeek();
    const rows = (on || peekUntil !== 0) && !!agent && !detached ? peek.join("\n") : "";
    peekEl.hidden = rows === "";
    if (peekText.textContent !== rows) peekText.textContent = rows;
    // Taller than its room, its top fades: the newest rows are the ones in sight.
    peekEl.classList.toggle("clipped", rows !== "" && peekText.scrollHeight > peekEl.clientHeight + 1);
    if (stuck && !detached) toEnd();
  }

  /** The page before what is shown, when the reader is near the top or the list doesn't fill the screen. */
  function fill(force = false) {
    if (!windowId || !agent || asking !== null || start <= 0 || Date.now() < retryAt) return;
    // Hidden, everything reads 0 and "near the top": it would page through the whole file.
    if (body.clientHeight === 0) return;
    if (!force && body.scrollTop > NEAR_TOP && body.scrollHeight > body.clientHeight) return;
    asking = `more-${++seq}`;
    paintBody();
    deps.send({ t: "conv-more", req: asking, windowId, before: start });
  }

  body.addEventListener("scroll", () => {
    if (atEnd()) newBtn.hidden = true;
    fill();
  }, { passive: true });
  older.onclick = () => fill(true);
  new ResizeObserver(() => {
    if (body.clientHeight === 0) return;
    if (endWhenShown) {
      endWhenShown = false;
      toEnd();
    }
    fill();
  }).observe(body);
  newBtn.onclick = () => {
    toEnd();
    newBtn.hidden = true;
  };

  // ---- a message's actions: held down on a phone, right-clicked at a desk ----
  const LONG_PRESS_MS = 450;
  let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | null = null;
  /** A press just opened the menu: the tap it ends in must not also follow a link or fold a step. */
  let swallowClick = false;
  let menuAt = 0;
  const cancelPress = () => {
    if (press) clearTimeout(press.timer);
    press = null;
  };
  const actionable = (t: EventTarget | null): Element | null =>
    t instanceof Element ? t.closest(".conv-bubble, .conv-step-line") : null;
  body.addEventListener("pointerdown", (e) => {
    swallowClick = false;
    cancelPress();
    if (e.pointerType !== "touch" || !e.isPrimary || !actionable(e.target)) return;
    const target = e.target as Element;
    const at = { x: e.clientX, y: e.clientY };
    press = {
      x: e.clientX, y: e.clientY,
      timer: setTimeout(() => {
        press = null;
        if (openActions(target, at)) {
          swallowClick = true;
          navigator.vibrate?.(10);
        }
      }, LONG_PRESS_MS),
    };
  });
  body.addEventListener("pointermove", (e) => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cancelPress();
  });
  for (const type of ["pointerup", "pointercancel"]) body.addEventListener(type, cancelPress);
  body.addEventListener("scroll", cancelPress, { passive: true });
  body.addEventListener("click", (e) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  body.addEventListener("contextmenu", (e) => {
    if (!actionable(e.target)) return;
    // Text selected with the mouse keeps the browser's own menu, with its Copy.
    if (e instanceof PointerEvent && e.pointerType === "mouse" && window.getSelection()?.toString()) return;
    e.preventDefault();
    // A phone that also says contextmenu on a long press: the press's own menu is up already.
    if (Date.now() - menuAt < 800) return;
    openActions(e.target as Element, { x: e.clientX, y: e.clientY });
  });

  /** What was held: a message (its words as written), an outgoing one, or a step. */
  function heldOf(t: Element): { text: string; title: string; step?: Step } | null {
    const row = t.closest<HTMLElement>(".conv-item");
    if (!row) return null;
    if (row.dataset.req) {
      const o = outgoingNow().find((x) => x.req === row.dataset.req);
      return o ? { text: o.text, title: "Your message" } : null;
    }
    const it = row.dataset.id ? drawn.get(row.dataset.id)?.item : undefined;
    if (!it) return null;
    if (it.kind === "you") return { text: it.text, title: "Your message" };
    if (it.kind === "peer") return { text: it.text, title: `From @${it.from}` };
    if (it.kind === "agent") return { text: it.text, title: agent === "codex" ? "Codex" : "Claude" };
    if (it.kind === "step") return { text: shownInput(it), title: stepLine(it), step: it };
    return null;
  }

  /** Opens the menu for what `t` is in; false when it is in nothing that has one. */
  function openActions(t: Element, at: { x: number; y: number }): boolean {
    const held = heldOf(t);
    if (!held) return false;
    const link = t.closest<HTMLAnchorElement>("a[href]")?.href ?? null;
    const items: MenuItem[] = [];
    if (link) items.push({ action: "msg-copy-link", label: "Copy link" });
    if (held.step) {
      if (held.text) items.push({ action: "msg-copy", label: "Copy input" });
      if (held.step.result?.output) items.push({ action: "msg-copy-output", label: "Copy output" });
    } else {
      items.push({ action: "msg-copy", label: "Copy" });
      if (target() && !asked()) items.push({ action: "msg-reply", label: "Reply", hint: "quote it in the box" });
      items.push({ action: "msg-select", label: "Select text…" });
      if (typeof navigator.share === "function") items.push({ action: "msg-share", label: "Share…" });
    }
    if (items.length === 0) return false;
    menuAt = Date.now();
    openMenu(at, { title: held.title.length > 60 ? `${held.title.slice(0, 59)}…` : held.title, sub: "", sections: [items] }, (action) => {
      if (action === "msg-copy" || action === "msg-copy-link" || action === "msg-copy-output") {
        const text = action === "msg-copy" ? held.text : action === "msg-copy-link" ? link! : held.step!.result!.output;
        void copyText(text).then((ok) => deps.toast(ok ? "Copied" : "Couldn't copy"));
      } else if (action === "msg-reply") quote(held.text);
      else if (action === "msg-select") showText(held.title, held.text);
      else if (action === "msg-share") void navigator.share({ text: held.text }).catch(() => {});
    });
    return true;
  }

  /** The message quoted at the top of the box, as a reply: the words after it are the user's. */
  function quote(text: string) {
    // A reply's quote says which message, not all of it: its first words, up to three lines.
    const QUOTE = 200;
    const words = text.trim();
    const cut = words.length > QUOTE ? `${words.slice(0, QUOTE).replace(/\s+\S*$/, "")} …` : words;
    const shown = cut.split("\n").filter((l) => l.trim() !== "").slice(0, 3).map((l) => `> ${l}`.trimEnd());
    const had = input.value.replace(/^\n+/, "");
    setTyped(`${shown.join("\n")}\n\n${had}`);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  /** A message's words in the sheet, to select any part of: a bubble held down opens its menu instead. */
  function showText(title: string, text: string) {
    textPane.replaceChildren(el("pre", "conv-select", text));
    openSheet(title.length > 40 ? `${title.slice(0, 39)}…` : title, textPane);
  }
  // A Markdown file an agent linked to opens in the reader; anything else in a new tab.
  list.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    const href = a?.getAttribute("href");
    if (!href || !markdownPath(href)) return;
    e.preventDefault();
    deps.openFile(href);
  });

  // ---- messages on their way ----
  const outgoingNow = (): Outgoing[] => (windowId ? outgoingIn.get(windowId) ?? [] : []);

  /** `next` as the messages on their way from `tab`, drawn if it is the tab shown. */
  function setOutgoing(tab: string, next: Outgoing[]) {
    if (next.length > 0) outgoingIn.set(tab, next);
    else outgoingIn.delete(tab);
    if (tab === windowId) paintOutgoing();
  }

  /** Each as a bubble under where it is on its way; none over a page found by search, which is not the list's end. */
  function paintOutgoing() {
    const outs = detached || !agent ? [] : outgoingNow();
    // Waiting in the queue with no bubble here: typed at the desk, or sent from this page before it was reloaded.
    const waits = detached || !agent ? [] : queuedOnly(queued, outs);
    const drawing = JSON.stringify([outs.map((o) => [o.req, outgoingTag(o, working), o.state]), waits]);
    if (drawing === outgoingDrawn) return;
    outgoingDrawn = drawing;
    const stuck = atEnd();
    outEl.hidden = outs.length === 0 && waits.length === 0;
    outEl.replaceChildren(...waits.map((q) => {
      const e = el("div", "conv-item conv-you conv-outgoing conv-queued");
      e.append(el("div", "conv-meta", queuedTag(q.images)), el("div", "conv-bubble", q.text));
      return e;
    }), ...outs.map((o) => {
      const e = el("div", `conv-item conv-you conv-outgoing${o.state === "sending" ? " sending" : ""}`);
      e.dataset.req = o.req;
      const tag = outgoingTag(o, working);
      if (tag) e.append(el("div", "conv-meta", tag));
      e.append(el("div", "conv-bubble", outgoingText(o)));
      return e;
    }));
    paintBody();
    if (stuck) toEnd();
  }

  /** The outgoing message `req` taken out of its tab's, with that tab; null when it is no longer there (its item came). */
  function takeOutgoing(req: string): { tab: string; out: Outgoing } | null {
    for (const [tab, outs] of outgoingIn) {
      const out = outs.find((o) => o.req === req);
      if (!out) continue;
      setOutgoing(tab, outs.filter((o) => o !== out));
      return { tab, out };
    }
    return null;
  }

  /**
   * A message that didn't go: its bubble comes down and its words are back in its tab's text box, for the conversation
   * they were sent to, ahead of anything typed since. False when there was no bubble or no words to hand back.
   */
  function handBack(req: string): boolean {
    const back = takeOutgoing(req);
    if (!back || back.out.text.trim() === "") return false;
    const { tab, out } = back;
    const had = tab === windowId ? composed : typed.get(tab) ?? { text: "", for: null };
    const next: Composed = had.text.trim() === "" ? { text: out.text, for: out.to } : { text: `${out.text}\n${had.text}`, for: had.for };
    typed.set(tab, next);
    saveTyped(typed);
    if (tab !== windowId) return true;
    composed = next;
    input.value = next.text;
    grow();
    paintSlot();
    return true;
  }

  /** The server said the words went in: the bubble waits for its item (at once, or once the agent takes a queued one). */
  function markSent(req: string) {
    for (const [tab, outs] of outgoingIn) {
      if (outs.some((o) => o.req === req)) setOutgoing(tab, outs.map((o) => (o.req === req ? { ...o, state: "sent" as const } : o)));
    }
  }

  /** Once a second: a sent message whose item never came is taken down once the agent has been idle a while. */
  function tickOutgoing() {
    if (!windowId || !agent || detached) return;
    const outs = outgoingNow();
    // An agent waiting on a dialog takes no queued message: no time runs then either.
    const next = expireOutgoing(outs, working || asked(), Date.now());
    if (next !== outs) setOutgoing(windowId, next);
  }

  // ---- the text box ----
  /**
   * What the words go to: the conversation shown, or for a fresh agent the one its first message starts (none yet,
   * sent as null; a draft bound to it is asked about once the agent has a conversation of its own). Null: nothing.
   */
  const target = (): string | null => conversation ?? (fresh ? NONE_YET : null);
  /** Typed digits would pick options: while a dialog is up, the card stands in for the text box. */
  const asked = () => !!card || screen;

  function paintSlot() {
    // A tab with no agent has nothing to type to: its Screen's keys are the way in.
    slot.hidden = agent === null && !asked();
    compose.hidden = asked() || agent === null;
    input.disabled = !target();
    input.placeholder = target() || agent === undefined ? "Message" : "Nothing to send to yet";
    // A Stop names the conversation it is for; with none to name, only a fresh Codex's "none yet" binds it.
    stopBtn.hidden = !working || asked() || (!conversation && agent !== "codex");
    stopBtn.disabled = stopping !== null;
    const files = attachedNow();
    const uploading = files.some((f) => !f.name);
    sendBtn.disabled = !target() || pending !== null || uploading || (input.value.trim() === "" && files.length === 0);
    attachBtn.disabled = !target() || pending !== null || files.length >= MAX_ATTACHMENTS;
    tray.hidden = compose.hidden || files.length === 0;
    const elsewhere = writtenElsewhere(composed, target());
    if (!elsewhere) confirming = false;
    boundEl.hidden = !elsewhere || compose.hidden;
    boundYes.hidden = !confirming;
    boundYes.disabled = pending !== null;
  }

  function grow() {
    // At most a quarter of what is visible (less with a phone's keyboard up), so the conversation stays in sight.
    const room = window.visualViewport?.height ?? window.innerHeight;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight + 2, Math.max(66, Math.min(180, Math.round(room / 4))))}px`;
  }
  // The keyboard coming up (or a turn of the phone) changes what is visible: the cap with it.
  window.visualViewport?.addEventListener("resize", () => { if (input.value) grow(); });

  /**
   * Forget the send in flight: answered, given up, or for a tab no longer shown. Unless `answered`, its give-up
   * still runs: a bubble whose answer never comes (the socket went while it was on its way) is not left
   * "Sending…" for good, but handed back to its tab's box.
   */
  function dropPending(answered = false) {
    if (pending && answered) clearTimeout(pending.timer);
    pending = null;
  }

  /** Whether message `req` still waits for the server's answer, in whichever tab it was sent from. */
  const stillSending = (req: string) => [...outgoingIn.values()].some((outs) => outs.some((o) => o.req === req && o.state === "sending"));

  /**
   * Send pressed: the words go to the conversation they were written for. Written for the one before (the tab
   * now holds another), they wait for the user to say they're for this one.
   */
  function send(text: string) {
    const to = target();
    if (!windowId || !to || pending || asked()) return;
    // Enter pressed with Send still off: say why rather than do nothing.
    if (attachedNow().some((f) => !f.name)) {
      deps.toast("Wait for the upload to finish");
      return;
    }
    // Files alone go to the conversation shown: there are no words written for another.
    if (text.trim() === "") {
      if (attachedNow().length > 0) sendTo(text, to);
      return;
    }
    const how = sendAs({ text, for: composed.for }, to);
    if (!how) return;
    if ("ask" in how) {
      confirming = true;
      paintSlot();
      return;
    }
    sendTo(text, how.send);
  }

  /**
   * `text` as a message to conversation `to`: the one it was written for, never just whichever the tab shows.
   * `replace`: the desk's draft to clear first, as the server fingerprinted it when it was shown.
   */
  function sendTo(text: string, to: string, replace?: string) {
    const files = attachedNow();
    if (!windowId || pending || asked() || (text.trim() === "" && files.length === 0) || files.some((f) => !f.name)) return;
    if (text.length > MAX_TEXT) {
      deps.toast(`Too long to send: ${text.length} characters, ${MAX_TEXT} at most`);
      return;
    }
    const req = `send-${++seq}`;
    const tab = windowId;
    const timer = setTimeout(() => {
      if (pending?.req === req) pending = null;
      // No answer: nothing says the words went in, so they are back in the box, as they were before this was a bubble.
      // Answered meanwhile (after the phone moved to another tab), its bubble was settled then.
      if (stillSending(req) && handBack(req)) gaveUp.set(req, { tab, text });
      paintSlot();
    }, SEND_GIVE_UP_MS + files.filter((f) => f.image).length * SEND_PER_IMAGE_MS);
    pending = { req, text, to, timer };
    setOutgoing(tab, [...outgoingNow(), { req, text, files: files.length, to, after: items[items.length - 1]?.id ?? null, state: "sending" }]);
    // The words are in the list now: the box is free for the next ones.
    if (input.value === text) setTyped("");
    toEnd();
    if (files.length > 0) filesSent.set(req, { tab: windowId, files: files.map((f) => f.id) });
    draftEl.hidden = true;
    const attachments = files.map((f) => f.name!);
    deps.send({ t: "conv-send", req, windowId, conversation: to === NONE_YET ? null : to, text, ...(replace !== undefined ? { replace } : {}), ...(attachments.length > 0 ? { attachments } : {}) });
    paintSlot();
  }

  boundYes.onclick = () => {
    const to = target();
    if (!to || !confirming) return;
    // Only now are the words for the conversation the tab holds.
    composed = { ...composed, for: to };
    if (windowId) typed.set(windowId, composed);
    saveTyped(typed);
    confirming = false;
    send(input.value);
  };

  /**
   * The desk's prompt holds text: show it, and let the user replace it or keep it. The words stay for conversation
   * `to`, and Replace clears only this draft (`print`): one changed at the desk since comes back to be shown instead.
   */
  function showDraft(draft: string, text: string, to: string, print: string) {
    const replace = button("conv-draft-replace", "Replace it");
    const cancel = button("conv-draft-cancel", "Cancel");
    replace.onclick = () => sendTo(text, to, print);
    cancel.onclick = () => { draftEl.hidden = true; };
    const buttons = el("div", "conv-draft-buttons");
    buttons.append(replace, cancel);
    // No text: the prompt couldn't be read, and may hold some.
    const said = draft
      ? [el("div", "conv-draft-text", "The desk's prompt already holds this, unsent:"), el("pre", "conv-pre", clip(draft))]
      : [el("div", "conv-draft-text", "The desk's prompt may hold unsent text that can't be read here.")];
    draftEl.replaceChildren(...said, buttons);
    draftEl.hidden = false;
  }

  /** What the text box holds now, typed or put there (a note): kept for the tab, and the buttons painted. */
  function setTyped(text: string) {
    if (input.value !== text) input.value = text;
    composed = composedAs(composed, input.value, target());
    if (windowId) typed.set(windowId, composed);
    saveTyped(typed);
    grow();
    paintSlot();
    paintCommands();
  }
  input.addEventListener("input", () => setTyped(input.value));

  /** While the box holds a slash command being typed, the ones that match, with what each does. */
  function paintCommands() {
    const typed = input.value;
    const known = agent === "codex" ? CODEX_COMMANDS : agent === "claude" ? CLAUDE_COMMANDS : [];
    const m = /^\/(\S*)$/.exec(typed);
    const shown = m && !compose.hidden ? known.filter((c) => c.name.startsWith(`/${m[1]}`)) : [];
    cmdsEl.hidden = shown.length === 0;
    cmdsEl.replaceChildren(...shown.map((c) => {
      const b = button("conv-cmd");
      b.append(el("span", "conv-cmd-name", c.name), el("span", "conv-cmd-what", c.what));
      b.onclick = () => {
        setTyped(c.args ? `${c.name} ` : c.name);
        paintCommands();
        input.focus();
      };
      return b;
    }));
  }

  // ---- attachments ----
  /** The files attached in the tab shown. */
  const attachedNow = (): Attachment[] => (windowId ? attachedIn.get(windowId) ?? [] : []);

  /** `files` as the tab's attachments: kept for the tab, and the tray and buttons painted if it is shown. */
  function setAttached(tab: string, files: Attachment[]) {
    if (files.length > 0) attachedIn.set(tab, files);
    else attachedIn.delete(tab);
    saveAttached(attachedIn);
    if (tab !== windowId) return;
    paintTray();
    paintSlot();
  }

  function paintTray() {
    tray.replaceChildren(...attachedNow().map((f) => {
      const chip = el("div", `conv-chip${f.name ? "" : " uploading"}`);
      const shown = f.image && f.path ? thumbnails([f.path])?.firstElementChild : null;
      if (shown) chip.append(shown);
      chip.append(el("span", "conv-chip-name", f.name ? f.label : `Uploading ${f.label}…`));
      const drop = button("conv-chip-drop", "✕");
      drop.setAttribute("aria-label", `Remove ${f.label}`);
      drop.onclick = () => {
        if (windowId) setAttached(windowId, attachedNow().filter((x) => x.id !== f.id));
      };
      chip.append(drop);
      return chip;
    }));
  }

  /** Uploads each file picked, for the tab shown when it was picked: each shows in the tray while it goes. */
  function attach(picked: File[]) {
    const tab = windowId;
    if (!tab) return;
    const room = MAX_ATTACHMENTS - (attachedIn.get(tab)?.length ?? 0);
    if (picked.length > room) deps.toast(`A message takes ${MAX_ATTACHMENTS} files at most`);
    for (const file of picked.slice(0, Math.max(0, room))) {
      const id = ++attachSeq;
      setAttached(tab, [...(attachedIn.get(tab) ?? []), { id, label: file.name || "file", image: file.type.startsWith("image/") }]);
      uploadFile(file).then(
        (up) => {
          // Removed while it uploaded: not attached after all.
          const now = attachedIn.get(tab) ?? [];
          if (now.some((f) => f.id === id)) setAttached(tab, now.map((f) => (f.id === id ? { ...f, ...up } : f)));
        },
        (err: Error) => {
          setAttached(tab, (attachedIn.get(tab) ?? []).filter((f) => f.id !== id));
          deps.toast(err.message);
        },
      );
    }
  }
  attachBtn.onclick = () => picker.click();
  // A picture or file pasted or dropped into the box goes with the message, as one picked with 📎 does; words pasted
  // stay the box's own.
  const filesIn = (dt: DataTransfer | null) => [...(dt?.files ?? [])];
  input.addEventListener("paste", (e) => {
    const files = filesIn(e.clipboardData);
    if (files.length === 0 || !target() || asked()) return;
    e.preventDefault();
    attach(files);
  });
  compose.addEventListener("dragover", (e) => {
    if ([...(e.dataTransfer?.types ?? [])].includes("Files")) e.preventDefault();
  });
  compose.addEventListener("drop", (e) => {
    const files = filesIn(e.dataTransfer);
    if (files.length === 0 || !target() || asked()) return;
    e.preventDefault();
    attach(files);
  });
  picker.addEventListener("change", () => {
    attach([...(picker.files ?? [])]);
    // The same file picked again is a change too.
    picker.value = "";
  });
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    // ⌘ or Ctrl+Enter sends anywhere. A bare Enter sends only without a touch screen: on one it is the only newline key.
    if (e.metaKey || e.ctrlKey || (!e.shiftKey && navigator.maxTouchPoints === 0)) {
      e.preventDefault();
      send(input.value);
    }
  });
  sendBtn.onclick = () => send(input.value);
  stopBtn.onclick = () => {
    if (!windowId || (!conversation && agent !== "codex") || stopping) return;
    stopping = `stop-${++seq}`;
    deps.send({ t: "conv-stop", windowId, conversation, req: stopping });
    paintSlot();
  };

  // ---- messages ----
  function loaded(m: Extract<ServerMessage, { t: "conv" }>) {
    agent = m.agent;
    fresh = m.fresh === true;
    // A yes asked for under another conversation is no yes for this one, and its search, links and waiting card
    // (with its field and armed state) are not this one's: the new conversation's card follows.
    if (m.conversation !== conversation) {
      confirming = false;
      // The new conversation's status follows its `conv`.
      status = null;
      queued = [];
      modeReq = null;
      restartWork = null;
      resetSheet();
      waiting.reset();
      card = null;
      screen = false;
      working = false;
      live = null;
      liveSince = null;
      dropPeek();
    }
    conversation = m.conversation;
    start = m.start;
    asking = null;
    retryAt = 0;
    orphans = [];
    attached();
    paintItems(mergeItems([], m.items, "append"), "all");
    keepOrphans(m.items);
    if (windowId) setOutgoing(windowId, unsettledOnLoad(outgoingNow(), items, m.conversation, NONE_YET));
    // A tab with no agent is its screen; one that has gained an agent is its conversation again.
    if (agent === null) screenView.open(true);
    else if (screenView.state() === "fixed") screenView.close();
    // A draft shown was for the conversation before.
    draftEl.hidden = true;
    newBtn.hidden = true;
    paintHead();
    paintBody();
    paintSlot();
    paintWorking();
    toEnd();
    fill();
  }

  function appended(incoming: (ConvItem | StepResult)[]) {
    const stuck = atEnd();
    const had = new Set(items.map((i) => i.id));
    const added = paintItems(mergeItems(items, incoming, "append"), "append");
    keepOrphans(incoming);
    // A message on its way whose own item just came: the item takes its place.
    const arrived = incoming.filter((i): i is ConvItem => i.kind !== "step-result" && !had.has(i.id));
    // Rows kept on show after the agent stopped: what they were of is listed now.
    if (arrived.length > 0) arrivedAt = Date.now();
    if (arrived.length > 0 && peekUntil !== 0) dropPeek();
    if (windowId && outgoingNow().length > 0 && arrived.length > 0) setOutgoing(windowId, unsettled(outgoingNow(), arrived));
    paintBody();
    paintWorking();
    if (stuck) toEnd();
    else if (added > 0) newBtn.hidden = false;
  }

  /** The page around a search hit replaces the list; what follows the page is not loaded, so the list stops being live. */
  function around(m: Extract<ServerMessage, { t: "conv-page" }>, want: { id: string; find: string }) {
    // A failed read answers with nothing and 0 to 0: the list stays as it was.
    if (m.items.length === 0 && m.start === 0 && m.end === 0) {
      deps.toast("Couldn't load that part of the conversation");
      return;
    }
    orphans = [];
    asking = null;
    retryAt = 0;
    detached = true;
    paintItems(mergeItems([], m.items, "append"), "all");
    keepOrphans(m.items);
    start = m.start;
    newBtn.hidden = true;
    backBtn.hidden = false;
    paintOutgoing();
    paintBody();
    paintWorking();
    if (!reveal(want.id, want.find)) deps.toast("That message is no longer in the conversation");
  }

  function page(m: Extract<ServerMessage, { t: "conv-page" }>) {
    // Each page names the request it answers: one no longer out (a jump replaced by a later tap) is dropped.
    const which = pageFor(m, { more: asking, around: aroundFor?.req ?? null, start });
    if (which === "around") {
      const want = aroundFor!;
      aroundFor = null;
      around(m, want);
      return;
    }
    if (which !== "more") return;
    asking = null;
    // Only the page that ends where the shown items begin; anything else (a failed read) is dropped.
    if (m.end !== start || m.start > start) {
      retryAt = Date.now() + RETRY_MS;
      paintBody();
      return;
    }
    const height = body.scrollHeight;
    const top = body.scrollTop;
    const incoming = [...m.items, ...orphans];
    paintItems(mergeItems(items, incoming, "prepend"), "prepend");
    orphans = [];
    keepOrphans(incoming);
    start = m.start;
    // The rows read stay where they were (iOS Safari has no scroll anchoring).
    body.scrollTop = top + (body.scrollHeight - height);
    paintBody();
    fill();
  }

  function result(m: Extract<ServerMessage, { t: "conv-result" }>) {
    if (m.req === restartReq?.req) {
      const tab = restartReq.tab;
      restartReq = null;
      if (m.ok) deps.toast("Claude restarted");
      else if (m.error === "background" && tab === windowId) {
        restartWork = m.work ?? [];
        openSheet("Status", statusPane);
      } else deps.toast(m.error ? CONV_ERROR[m.error] : "Couldn't restart Claude");
      if (!sheet.hidden && !statusPane.hidden) paintStatus();
      return;
    }
    if (m.req === modeReq) {
      modeReq = null;
      if (!m.ok) deps.toast(m.error ? CONV_ERROR[m.error] : "Couldn't change the mode");
      if (!sheet.hidden && !statusPane.hidden) paintStatus();
      return;
    }
    const went = filesSent.get(m.req);
    if (went) {
      filesSent.delete(m.req);
      // Sent: the files leave the tab's tray, even when the answer comes after the phone gave up on it or moved on.
      if (m.ok) setAttached(went.tab, (attachedIn.get(went.tab) ?? []).filter((f) => !went.files.includes(f.id)));
    }
    // An answer to a send given up on: gone after all, its words handed back then are not to be sent again.
    const late = gaveUp.get(m.req);
    if (late) {
      gaveUp.delete(m.req);
      if (m.ok && late.tab === windowId && input.value === late.text) setTyped("");
      else if (m.ok && late.tab !== windowId && typed.get(late.tab)?.text === late.text) {
        typed.delete(late.tab);
        saveTyped(typed);
      }
    }
    // The message's own bubble, in whichever tab it was sent from: waiting for its item, or down with its words handed back.
    const back = m.ok ? (markSent(m.req), false) : handBack(m.req);
    if (pending && m.req === pending.req) {
      const sent = pending;
      dropPending(true);
      if (m.ok) {
        // The box was emptied when the bubble went up.
      } else if (m.draft !== undefined) showDraft(m.draft, sent.text, sent.to, m.draftFingerprint ?? "unknown");
      else if (m.error) deps.toast(CONV_ERROR[m.error]);
      // Neither: the action threw, and an `error` message says why.
      paintSlot();
    } else if (stopping !== null && m.req === stopping) {
      stopping = null;
      if (!m.ok && m.error) deps.toast(CONV_ERROR[m.error]);
      paintSlot();
    } else if (back && m.error) deps.toast(CONV_ERROR[m.error]);
  }

  function onMessage(m: ServerMessage): boolean {
    switch (m.t) {
      case "conv":
        if (m.windowId === windowId) loaded(m);
        return true;
      case "conv-items":
        if (m.windowId === windowId && agent && !detached) appended(m.items);
        return true;
      case "conv-page":
        // Read for a conversation no longer shown (a /clear meanwhile): dropped, as the `conv` for the new one resets the list.
        if (readForShown(m, { windowId, conversation }) && agent) page(m);
        return true;
      case "conv-card":
        // Read for the conversation shown: one for the conversation before (or after: its `conv` comes first) is dropped.
        if (readForShown(m, { windowId, conversation })) {
          // The card is taller than the text box it replaces: a reader at the end stays there.
          const stuck = atEnd();
          card = m.card;
          screen = m.screen;
          working = m.working;
          // What its screen showed was of the turn that ended.
          if (!working) {
            live = null;
            liveSince = null;
            lingerPeek();
          }
          waiting.show(card, screen, agent, m.conversation);
          // A dialog is up: the desk's draft and its Replace are for later.
          if (asked()) draftEl.hidden = true;
          paintSlot();
          paintWorking();
          paintOutgoing();
          if (stuck && !detached) toEnd();
        }
        return true;
      case "conv-queue":
        if (readForShown(m, { windowId, conversation })) {
          queued = m.queued;
          paintOutgoing();
        }
        return true;
      case "conv-status":
        if (readForShown(m, { windowId, conversation })) {
          status = m.status;
          paintInfo();
        }
        return true;
      case "conv-live":
        // As for a card: one read for a conversation no longer shown is dropped.
        if (readForShown(m, { windowId, conversation })) {
          live = m.live;
          if (!live) {
            liveSince = null;
            lingerPeek();
          } else {
            if (live.elapsed !== undefined) liveSince = { elapsed: live.elapsed, at: Date.now() };
            peek = live.rows;
            peekUntil = 0;
          }
          paintWorking();
        }
        return true;
      case "conv-result":
        if (!waiting.result(m)) result(m);
        return true;
      case "conv-screen-result":
        screenView.result(m);
        return true;
      case "conv-search-result":
        if (searchReq?.req === m.req && readForShown(m, { windowId, conversation })) {
          searchReq = null;
          drawHits(m);
        }
        return true;
      case "conv-changes-result":
      case "conv-diff-result":
        return changes.onMessage(m);
      case "conv-links-result":
        if (linksReq === m.req && readForShown(m, { windowId, conversation })) {
          linksReq = null;
          drawLinks(m.links);
        }
        return true;
      default:
        return false;
    }
  }

  return {
    open(nextSession, nextWindow) {
      if (nextWindow === windowId) {
        session = nextSession;
        paintHead();
        return;
      }
      session = nextSession;
      windowId = nextWindow;
      agent = undefined;
      conversation = null;
      status = null;
      queued = [];
      modeReq = null;
      restartWork = null;
      fresh = false;
      items = [];
      orphans = [];
      start = 0;
      asking = null;
      retryAt = 0;
      attached();
      resetSheet();
      card = null;
      screen = false;
      working = false;
      live = null;
      liveSince = null;
      dropPeek();
      stopping = null;
      dropPending();
      waiting.reset();
      screenView.close();
      drawn.clear();
      runOf.clear();
      list.replaceChildren();
      draftEl.hidden = true;
      newBtn.hidden = true;
      composed = typed.get(nextWindow) ?? { text: "", for: null };
      input.value = composed.text;
      confirming = false;
      paintTray();
      grow();
      paintHead();
      paintBody();
      paintSlot();
      paintWorking();
      clearInterval(timer);
      paintOutgoing();
      timer = setInterval(() => { paintHead(); paintWorking(); tickOutgoing(); }, TICK_MS);
      deps.send({ t: "conv-open", windowId: nextWindow });
    },
    close() {
      if (windowId) deps.send({ t: "conv-close" });
      clearInterval(timer);
      timer = undefined;
      session = windowId = null;
      agent = undefined;
      conversation = null;
      status = null;
      queued = [];
      modeReq = null;
      restartWork = null;
      paintInfo();
      fresh = false;
      items = [];
      orphans = [];
      dropPending();
      stopping = null;
      attached();
      resetSheet();
      waiting.reset();
      screenView.close();
      drawn.clear();
      runOf.clear();
      list.replaceChildren();
    },
    onMessage,
    render(next) {
      sessions = next;
      // Files attached in a tab that is gone are not sent anywhere: a tab made later may reuse its id.
      if (next.length > 0) {
        const goneFiles = [...attachedIn.keys()].filter((tab) => !next.some((s) => s.windows.some((w) => w.id === tab)));
        for (const tab of goneFiles) attachedIn.delete(tab);
        if (goneFiles.length > 0) saveAttached(attachedIn);
        for (const tab of [...outgoingIn.keys()]) if (!next.some((s) => s.windows.some((w) => w.id === tab))) outgoingIn.delete(tab);
        // So are words typed there (kept across a reload, they could outlive it).
        const gone = [...typed.keys()].filter((tab) => !next.some((s) => s.windows.some((w) => w.id === tab)));
        for (const tab of gone) typed.delete(tab);
        if (gone.length > 0) saveTyped(typed);
      }
      if (windowId) paintHead();
    },
    compose(tab, text) {
      if (tab !== windowId || agent === undefined) return "not-shown";
      if (!agent || !target()) return "nothing-to-send-to";
      setTyped(input.value.trim() === "" ? text : `${input.value.replace(/\s+$/, "")}\n${text}`);
      return "composed";
    },
    tools() {
      // With no tab shown there is nothing for them to act on.
      return { items: windowId ? TOOLS : [], pick: pickTool };
    },
    find() { if (windowId) showSearch(); },
  };
}
