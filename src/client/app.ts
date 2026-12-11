// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import { createSidebar, sessionLabel } from "./sidebar";
import { groupNames, isArchived, visualOrder } from "./groups";
import { openNewAgent, type NewAgentHandle } from "./new-agent";
import { knownFolders } from "./chat/model";
import { createMenuActions, kindOf, type MenuExtra } from "./menu-actions";
import type { MenuAction } from "./menus";
import { onContextMenu, openMenu } from "./popover";
import { createTabs } from "./tabs";
import { openMove, openStopFirst, targets } from "./move";
import { Connection } from "./socket";
import { createTerminal, type TerminalView } from "./terminal";
import { createSplit } from "./split";
import { markdownPath } from "./file-links";
import { createNotes } from "./notes";
import { makeResizable, makeSplit } from "./resize";
import { crumb, tabLabel } from "./labels";
import { applyPendingOrder, orderSatisfied } from "./reorder";
import { badgedLabels, renderUsage, summaryWindow } from "./usage";
import { followWorkspaces, memoryShown, offersViewSwitch, openDisplay, setWorkspaceView, workspaceView, type DeviceView, type DisplayHandle } from "./display";
import { CONV_ERROR, conversationWindow, TERMINAL_MESSAGES, withLocalActive } from "./conversation/model";
import { createConversationView } from "./conversation/view";
import { createReader, type Reader } from "./reader";
import { memoryStore } from "./memory";
import { createNudge } from "./nudge";
import { createSystemPanel, setSystemCollapsed, systemCollapsed } from "./system";
import { createDockerPanel, loadTab, type OverviewTab, saveTab } from "./docker";
import { GLYPH, GLYPH_TITLE, needsYouCount, nextAttention, sessionGlyph } from "./agent";
import type { SessionInfo, SwapNotice, SystemStats, UsageSource, WindowInfo } from "../shared/protocol";
import { createFolded } from "./folded";
import { createChatUI, type ChatUI } from "./chat/ui";
import { createGlobalSearch } from "./global-search";
import { currentEndpoint, currentSubscription, pushBlocked, turnOff, turnOn } from "./push";

const SESSION_KEY = "muxnexus.session";
/** The tab to show after a reload into the other view (sessionStorage): the one shown before it. */
const VIEW_WINDOW_KEY = "muxnexus.view-window";
const PHONE = "(max-width: 720px)";

// A notification tapped opens the tab it names (`/?open=<workspace>&tab=<window>`): taken as a reload into it is,
// before the page picks its view, and taken off the address so a later reload doesn't jump back there.
(() => {
  const q = new URLSearchParams(location.search);
  const open = q.get("open");
  if (!open) return;
  try {
    localStorage.setItem(SESSION_KEY, open);
    const tab = q.get("tab");
    if (tab) sessionStorage.setItem(VIEW_WINDOW_KEY, tab);
  } catch { /* storage blocked: the page opens where it would */ }
  history.replaceState(null, "", location.pathname);
})();
// The Home Screen app's description, which an iPhone wants before it offers notifications.
if (!document.querySelector('link[rel="manifest"]')) {
  const manifest = document.createElement("link");
  manifest.rel = "manifest";
  manifest.href = "/manifest.webmanifest";
  document.head.append(manifest);
}

const layout = document.getElementById("layout")!;
const overlay = document.getElementById("overlay")!;
const sessionsEl = document.getElementById("sessions")!;
const footEl = document.getElementById("side-foot")!;
const usageEl = document.getElementById("usage")!;
const topbar = document.getElementById("topbar")!;
const chipDot = document.getElementById("chip-dot")!;
const chipName = document.getElementById("chip-name")!;
const connDot = document.getElementById("conn")!;
const statusEl = document.getElementById("status")!;
const statusText = document.getElementById("status-text")!;
const retryBtn = document.getElementById("retry")!;
const emptyEl = document.getElementById("empty")!;
const emptyNew = document.getElementById("empty-new")!;
const wrapEl = document.getElementById("wrap")!;
const tabsEl = document.getElementById("tabs")!;
const termEl = document.getElementById("terminal")!;
const collapseBtn = document.getElementById("collapse")!;
const expandBtn = document.getElementById("expand")!;
const displayBtn = document.getElementById("display")!;
const hamburger = document.getElementById("hamburger")!;
const nextBtn = document.getElementById("next-waiting") as HTMLButtonElement;
/** Next waiting in the title bar: shown only by a phone's conversation view, whose own header row it stands in for. */
const topNext = document.getElementById("top-next") as HTMLButtonElement;
const topNextCount = document.getElementById("top-next-count")!;
const nextCount = document.getElementById("next-count")!;
const drawerClose = document.getElementById("drawer-close")!;
const findEl = document.getElementById("find")!;
const findInput = document.getElementById("find-input") as HTMLInputElement;
const findCount = document.getElementById("find-count")!;
const findPrevBtn = document.getElementById("find-prev")!;
const findNextBtn = document.getElementById("find-next")!;
const findCloseBtn = document.getElementById("find-close")!;
const chatEl = document.getElementById("chat")!;
const convEl = document.getElementById("conv")!;
/**
 * Whether this browser shows conversations instead of terminals, read once at
 * load. In it the page never attaches a terminal: attaching from a phone or an
 * iPad resizes the agent's screen at the desk. The workspace and tab it shows
 * are chosen here, not in tmux (`current`, `convWindow`).
 */
// Built for the view of the workspace it opens with: one switched on this device has its own (its title bar's menu).
const pageView: DeviceView = workspaceView(localStorage.getItem(SESSION_KEY));
const convMode = pageView === "conversation";
/** The tab the page was reloaded to show, taken once; null with none. */
let handedOff: string | null = (() => {
  try {
    const id = sessionStorage.getItem(VIEW_WINDOW_KEY);
    sessionStorage.removeItem(VIEW_WINDOW_KEY);
    return id;
  } catch {
    return null;
  }
})();
const takeHandedOff = () => {
  const id = handedOff;
  handedOff = null;
  return id;
};
if (convMode) document.body.classList.add("conv-mode");
/** In conversation mode, the tab shown in `current`: this page's own pick, tmux's active window left alone. */
let convWindow: string | null = null;
/**
 * In conversation mode, tmux's id for the workspace in `current` (`$3`), which a rename keeps. This page never
 * attaches, so no `renamed` comes to it: a workspace renamed anywhere (the desk, another browser, a move between
 * groups) is followed by this id, and a rename refused or altered by tmux changes nothing here.
 */
let convSessionId: string | null = null;
/** The conversation screen in #conv; its deps are called only once the page is running. */
const convView = convMode
  ? createConversationView(convEl, {
    send: (m) => { conn.send(m); },
    toast: (m) => sidebar.toast(m),
    openFile: (target) => openReader(target),
    nextWaiting: () => {
      nextJump()?.();
      if (onPhone()) setDrawer(false);
    },
    openNote: (id) => tabsOpenNote(id),
    profiles: () => badgedLabels(usageSources),
    quota: (profile) => {
      const source = usageSources.find((u) => u.provider === "claude" && u.label === profile);
      return source ? summaryWindow(source.windows) : undefined;
    },
    changeAccount: (id) => { if (current) changeAccount(current, id); },
  })
  : null;
/** Made last, once the connection and the panes it uses exist; everything before it asks with `?.`. */
let chatUI: ChatUI | null = null;
/**
 * In a chat, the member whose tab note the right panel shows (Agent note), in
 * place of the chat's own panel; null outside a chat or when none is picked.
 */
let agentNote: { session: string; windowId: string } | null = null;
let globalSearch: ReturnType<typeof createGlobalSearch> | null = null;
/** The last Settings and New agent forms opened, told what the server answers them; one that closed ignores it. */
let displayDialog: DisplayHandle | null = null;
let newAgentDialog: NewAgentHandle | null = null;

let desired: string | null = localStorage.getItem(SESSION_KEY);
let current: string | null = null;
let sessions: SessionInfo[] = [];
let countdown: ReturnType<typeof setInterval> | undefined;
/** The order the user just dragged into, held until the server confirms it. */
let pendingOrder: string[] | null = null;
let pendingUntil = 0;
/**
 * Same idea for the tab strip. Keyed by tmux window id, not index: the server
 * reorders with swap-window, which moves windows between indices, so the order
 * we asked for would never look satisfied if we compared positions.
 */
let pendingTabs: { session: string; ids: string[] } | null = null;
let pendingTabsUntil = 0;
const PENDING_MS = 5000;
/** The tmux server the last state came from; a change means its ids were handed out again. */
let tmuxServer: string | null = null;
/** Whether a session is attached and the terminal is what the main area would show. */
let terminalOn = false;
const folded = createFolded();
const winKey = (w: { id: string }) => w.id;

const mainWindowId = () => sessions.find((s) => s.name === current)?.windows.find((w) => w.active)?.id;
const term = createTerminal(termEl, {
  windowId: mainWindowId,
  onInput: (d) => conn.sendInput(d),
  onResize: (cols, rows) => { if (!convMode) conn.send({ t: "resize", cols, rows }); },
  onScroll: (lines) => conn.send({ t: "scroll", lines }),
  onSearch: (s) => { if (!findEl.hidden) paintFind(s); },
  toast: (m) => sidebar.toast(m),
  // A plan an agent linked to is read beside it, with its note alongside.
  onLink: (target) => {
    const from = mainWindowId();
    if (!current || !from || !markdownPath(target)) return false;
    split.openFile(current, { target, from }, split.state?.side ?? "right");
    return true;
  },
});

function onPhone(): boolean {
  return window.matchMedia(PHONE).matches;
}

function setDrawer(open: boolean) {
  const was = layout.classList.contains("drawer-open");
  layout.classList.toggle("drawer-open", open);
  overlay.hidden = !open;
  // Its System line reads CPU and memory while the drawer shows (syncSystem); a closed one costs the phone nothing.
  if (was !== open) syncSystem();
}

function showTerminal(on: boolean) {
  terminalOn = on;
  if (!on) closeFind();
  paintMain();
  if (on && !convMode && !chatUI?.isShowing()) {
    term.fit();
    term.focus();
  }
}

/** What the main area shows: a chat while one is open, else the terminal or the empty prompt. */
/** Whether a chat showed at the last paint, and whether a workspace note was open as it came up. */
let wasChatting = false;
let notesBeforeChat = false;

function paintMain() {
  const chatting = chatUI?.isShowing() ?? false;
  // One right panel: a chat brings its own, so the workspace's note steps aside
  // while it shows and comes back after; a member's note shown in the chat goes with it.
  if (chatting !== wasChatting) {
    wasChatting = chatting;
    agentNote = null;
    if (chatting) {
      notesBeforeChat = notes.open;
      if (notes.open) notes.close();
    } else {
      // A member's note opened in the chat goes with it; a note open before the chat comes back.
      if (notesBeforeChat && !notes.open) notes.show(notes.tab, false);
      else if (!notesBeforeChat && notes.open) notes.close();
      else notes.sync();
      notesBeforeChat = false;
    }
  }
  chatEl.hidden = !chatting;
  wrapEl.hidden = chatting || !terminalOn;
  emptyEl.hidden = chatting || terminalOn;
  // Conversation mode keeps the bar, and its ☰, with nothing selected: the drawer is the only way in.
  topbar.hidden = chatting || (!terminalOn && !convMode);
  convEl.hidden = !(convMode && terminalOn);
}

/** The attached session, as one chip. Its windows are the tab strip. */
function updateChip() {
  const session = sessions.find((s) => s.name === current);
  // The whole name, tag included: the sidebar row drops the tag under its
  // group's header, and up here there is no header to carry it.
  chipName.replaceChildren(...crumb(session ? sessionLabel(session) : current ?? ""));
  // The chip says only that the session you are looking at is waiting on you.
  // Its other states are already on the tabs right under it, and with the
  // drawer closed the hamburger's count covers every other session; the red is
  // kept here because a tab that needs you can be scrolled out of the strip.
  const glyph = session ? sessionGlyph(session.windows) : "none";
  chipDot.hidden = glyph !== "input";
  chipDot.className = `glyph ${glyph}`;
  chipDot.textContent = GLYPH[glyph];
  chipDot.title = GLYPH_TITLE[glyph];
}

/**
 * How many sessions are blocked, on the hamburger. With the drawer closed --
 * most of the time on a phone -- this is the only thing on screen that can say
 * something elsewhere needs you.
 */
/** Archived workspaces keep running but ask for nothing: no counts, no ⌘J. */
const liveSessions = (): SessionInfo[] => sessions.filter((s) => !isArchived(s, sessionLabel(s)));

function updateAttention() {
  const live = liveSessions();
  const n = needsYouCount(live) + (chatUI?.asking().length ?? 0);
  hamburger.dataset.count = n > 0 ? String(n) : "";
  hamburger.setAttribute(
    "aria-label",
    n > 0 ? `Show workspaces (${n} waiting for you)` : "Show workspaces",
  );
  // Live whenever ⌘J would go somewhere, counted only when someone elsewhere
  // is blocked: the one on screen says so on its own chip. A chat is on no
  // one session, so there every one counts.
  const chatting = chatUI?.isShowing() ?? false;
  const elsewhere = needsYouCount(chatting ? live : live.filter((s) => s.name !== current)) + (chatUI?.asking().length ?? 0);
  nextBtn.disabled = !nextJump();
  nextCount.hidden = elsewhere === 0;
  nextCount.textContent = String(elsewhere);
  topNext.disabled = nextBtn.disabled;
  topNextCount.hidden = elsewhere === 0;
  topNextCount.textContent = String(elsewhere);
  topNext.setAttribute("aria-label", elsewhere > 0 ? `Next waiting (${elsewhere} more waiting for you)` : "Next waiting");
}

/**
 * Where ⌘J and "Next waiting" go: the next session that wants you, in the order
 * the sidebar draws, so it walks down the list you can see. Null when nothing
 * wants you, so neither moves you somewhere arbitrary.
 */
function nextJump(): (() => void) | null {
  const chatting = chatUI?.isShowing() ?? false;
  const next = nextAttention(visualOrder(liveSessions(), sessionLabel), chatting ? null : current);
  if (next) return () => attach(next);
  // Then a chat with a question for you.
  const ask = chatUI?.asking()[0];
  return ask ? () => { chatUI?.setTab("chats"); chatUI?.open(ask.id); } : null;
}

/**
 * Move the rows now and tell the server after. The server answers in tens of
 * milliseconds -- it re-polls straight after writing -- but a `state` already in
 * flight when the drag ended still carries the old order, and applying it would
 * snap the list back for a frame. So the wanted order is held until a `state`
 * agrees with it, or until PENDING_MS passes and the server's truth wins.
 */
function reorderSessions(names: string[]) {
  pendingOrder = names;
  pendingUntil = Date.now() + PENDING_MS;
  sessions = applyPendingOrder(sessions, names);
  paintAll();
  conn.send({ t: "reorder-sessions", names });
}

function reorderWindows(ids: string[]) {
  if (!current) return;
  pendingTabs = { session: current, ids };
  pendingTabsUntil = Date.now() + PENDING_MS;
  sessions = withTabOrder(sessions);
  paintAll();
  conn.send({ t: "reorder-windows", session: current, ids });
}

/** The pending tab order applied to whichever session it was made for. */
function withTabOrder(list: SessionInfo[]): SessionInfo[] {
  const p = pendingTabs;
  if (!p) return list;
  return list.map((s) => (s.name === p.session ? { ...s, windows: applyPendingOrder(s.windows, p.ids, winKey) } : s));
}

function paintAll() {
  sidebar.render(sessions, current);
  tabs.render(sessions, current);
  // While the main socket is reconnecting `current` is null for a moment; the
  // session it is re-attaching to is `desired`, and the split should outlive that.
  split.render(sessions, current ?? desired);
  notes.sync();
  updateChip();
  updateAttention();
  convView?.render(sessions);
}

// ---- find in scrollback ----

function paintFind(s: { total: number; index: number }) {
  findCount.textContent = findInput.value === "" ? "" : s.total === 0 ? "0" : s.index ? `${s.index}/${s.total}` : `${s.total}`;
  findCount.classList.toggle("none", findInput.value !== "" && s.total === 0);
}

/**
 * The terminal the find bar searches: the pane that last had the keys, fixed
 * while the bar is open so a click elsewhere doesn't split one search in two.
 */
let findIn: TerminalView | null = null;
// A beside pane closed or swapped while the bar was open falls back to the main one.
const findTerm = (): TerminalView => (findIn && findIn !== term && findIn !== split.sideTerminal() ? term : findIn ?? term);

/** The older history's matches for what the bar holds, asked of the server a moment after typing stops. */
const findHistory = document.getElementById("find-history")!;
let historySeq = 0;
let historyTimer: ReturnType<typeof setTimeout> | undefined;
/** The tab the find bar is searching: the beside pane's, or the main pane's active one. */
function findWindow(): { session: string; id: string } | null {
  if (findIn && findIn !== term && split.state?.windowId) {
    const owner = sessions.find((s) => s.windows.some((w) => w.id === split.state!.windowId));
    if (owner) return { session: owner.name, id: split.state.windowId };
  }
  const w = currentWindows().find((x) => x.active);
  return current && w ? { session: current, id: w.id } : null;
}
function askHistory() {
  clearTimeout(historyTimer);
  const q = findInput.value.trim();
  const at = findWindow();
  if (q.length < 2 || !at || findEl.hidden) { historySeq++; findHistory.hidden = true; return; }
  historyTimer = setTimeout(() => conn.send({ t: "history-search", session: at.session, id: at.id, query: q, seq: ++historySeq }), 250);
}
function paintHistory(m: { seq: number; lines: string[]; total: number }) {
  if (m.seq !== historySeq || findEl.hidden) return;
  if (m.total === 0) { findHistory.hidden = true; return; }
  const head = document.createElement("div");
  head.className = "fh-head";
  head.textContent = `${m.total} line${m.total === 1 ? "" : "s"} in this tab's whole history${m.total > m.lines.length ? ` (last ${m.lines.length})` : ""}`;
  const list = document.createElement("div");
  list.className = "fh-list";
  for (const line of m.lines) {
    const row = document.createElement("div");
    row.className = "fh-line";
    // Links in it open, as they do in the terminal.
    for (const part of line.split(/(https?:\/\/[^\s<>"')\]]+)/)) {
      if (/^https?:\/\//.test(part)) {
        const a = document.createElement("a");
        a.href = part; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = part;
        row.append(a);
      } else row.append(part);
    }
    list.append(row);
  }
  findHistory.replaceChildren(head, list);
  findHistory.hidden = false;
  list.scrollTop = list.scrollHeight;
}

function openFind() {
  const side = notePane === "side" ? split.sideTerminal() : null;
  if (findIn && findIn !== (side ?? term)) findIn.clearSearch();
  findIn = side ?? term;
  findEl.hidden = false;
  findInput.focus();
  findInput.select();
  paintFind(findTerm().search(findInput.value));
  askHistory();
}

function closeFind() {
  if (findEl.hidden) return;
  findEl.hidden = true;
  findHistory.hidden = true;
  clearTimeout(historyTimer);
  const t = findTerm();
  findIn = null;
  t.clearSearch();
  if (t !== term && split.sideTerminal() === t) split.focusSide();
  else term.focus();
}

// ---- connection status ----

function showReconnect(nextMs: number) {
  connDot.classList.add("down");
  connDot.title = "Reconnecting";
  statusEl.hidden = false;
  let left = Math.max(1, Math.round(nextMs / 1000));
  const paint = () => { statusText.textContent = `Reconnecting · ${left}s`; };
  paint();
  clearInterval(countdown);
  countdown = setInterval(() => {
    left = Math.max(0, left - 1);
    paint();
  }, 1000);
}

function hideReconnect() {
  clearInterval(countdown);
  connDot.classList.remove("down");
  connDot.title = "Connected";
  statusEl.hidden = true;
}

/** `rejoin`: the socket came back, and the workspace is taken up again behind whatever was showing, a chat included. */
function attach(session: string, rejoin = false) {
  if (!rejoin && reloadedFor(session, null)) return;
  // A workspace picked while a chat is open leaves the chat (it can be gone back to).
  if (!rejoin) chatUI?.leaveForWorkspace();
  desired = session;
  localStorage.setItem(SESSION_KEY, session);
  if (onPhone()) setDrawer(false);
  if (convMode) {
    if (session !== current || rejoin) showConversation(session, session === current ? convWindow : takeHandedOff());
    return;
  }
  // The row of the workspace on screen: the keys go back to its terminal.
  if (session === current) { if (!rejoin) focusNotePane(); return; }
  showTerminal(true);
  conn.send({ t: "resize", cols: term.cols, rows: term.rows });
  conn.send({ t: "attach", session });
}

/**
 * Conversation mode's way of opening a workspace and tab: a local pick, never a
 * message to tmux. The tab's agent is shown as a conversation in its place.
 */
function showConversation(session: string, windowId: string | null) {
  const s = sessions.find((x) => x.name === session);
  current = session;
  convSessionId = s?.id ?? null;
  convWindow = conversationWindow(s?.windows ?? [], windowId);
  sessions = withLocalActive(sessions, current, convWindow);
  terminalOn = true;
  if (convWindow) convView?.open(session, convWindow);
  else convView?.close();
  paintMain();
  paintAll();
}

/** Conversation mode's reader: a Markdown file an agent linked to, over the whole page, with a way back. */
let readerSheet: { el: HTMLElement; name: HTMLElement; reader: Reader } | null = null;
function openReader(target: string) {
  if (!readerSheet) {
    const el = document.createElement("div");
    el.className = "conv-reader";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    const head = document.createElement("header");
    head.className = "conv-reader-head";
    const name = document.createElement("span");
    name.className = "conv-reader-name";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "conv-reader-close";
    close.textContent = "Close";
    const reader = createReader();
    const shut = () => {
      reader.close();
      el.hidden = true;
    };
    close.onclick = shut;
    el.addEventListener("keydown", (e) => { if (e.key === "Escape") shut(); });
    head.append(name, close);
    el.append(head, reader.el);
    document.body.append(el);
    readerSheet = { el, name, reader };
  }
  const path = markdownPath(target) ?? target;
  readerSheet.name.textContent = path.slice(path.lastIndexOf("/") + 1);
  readerSheet.name.title = path;
  readerSheet.el.hidden = false;
  readerSheet.reader.open(target);
  readerSheet.reader.focus();
}

/**
 * Conversation mode, after each `state`: take up the remembered workspace once
 * the list has it, follow the tab if it vanished, drop the workspace if it did.
 */
function syncConversation() {
  if (current === null && desired && sessions.some((s) => s.name === desired)) return attach(desired, true);
  if (current === null) return;
  // By its id first: a workspace renamed, and another then made under its old name, is still the one shown.
  const s = convSessionId !== null ? sessions.find((x) => x.id === convSessionId) : sessions.find((x) => x.name === current);
  if (s && s.name !== current) {
    // The same workspace under another name: follow it, the remembered pick too.
    if (desired === current) {
      desired = s.name;
      localStorage.setItem(SESSION_KEY, s.name);
    }
    current = s.name;
  }
  if (!s) {
    convView?.close();
    current = null;
    convSessionId = null;
    convWindow = null;
    desired = null;
    localStorage.removeItem(SESSION_KEY);
    terminalOn = false;
    return paintMain();
  }
  const w = conversationWindow(s.windows, convWindow);
  if (w !== convWindow) showConversation(current, w);
  else sessions = withLocalActive(sessions, current, convWindow);
}

const sidebar = createSidebar(sessionsEl, layout, {
  attach,
  newSession: (name) => conn.send({ t: "new-session", name }),
  killSession: (session) => conn.send({ t: "kill-session", session }),
  // In conversation mode the new name is followed by the session's id once tmux has it (`syncConversation`).
  renameSession: (session, name) => conn.send({ t: "rename-session", session, name }),
  reorderSessions,
  openWindow,
  openMenu: (session, at) => menus.session(session, at),
  openGroupMenu: (category, at) => menus.group(category, at),
  openTabMenu: (session, id, at) => menus.tab(session, id, at),
  newInGroup: (category) => newAgent(category),
}, footEl, document.getElementById("side-search-input") as HTMLInputElement, folded);

/** The last quota snapshot, so the account picker can list the same rows the panel shows. */
let usageSources: UsageSource[] = [];
/** Claude's accounts in the panel's order, which is also the picker's order. */
let profileLabels: string[] = [];

const tabs = createTabs(tabsEl, {
  // The beside pane's tab is already on screen: clicking it goes there rather
  // than pulling its window into the main pane as well.
  selectWindow: (id) => {
    if (split.state?.windowId === id) return split.focusSide();
    if (convMode) { if (current) showConversation(current, id); return; }
    if (current) conn.send({ t: "select-window", session: current, id });
  },
  newWindow: (agent) => { if (current) conn.send({ t: "new-window", session: current, ...(agent ? { agent } : {}) }); },
  renameWindow: (id, name) => { if (current) conn.send({ t: "rename-window", session: current, id, name }); },
  killWindow: (id) => { if (current) conn.send({ t: "kill-window", session: current, id }); },
  reorderWindows,
  moveWindow: (id) => { if (current) changeAccount(current, id); },
  openNote: (id) => tabsOpenNote(id),
  openBeside: (id) => openBeside(id),
  openMenu: (id, at) => { if (current) menus.tab(current, id, at); },
  dragOut: {
    over: (id, x, y) => split.over(id, x, y),
    leave: () => split.leave(),
    drop: (id, x, y) => split.drop(id, x, y),
  },
}, document.getElementById("top-solo")!);

/** A tab's note, beside the pane that shows the tab. */
function tabsOpenNote(id: string) {
  if (!current) return;
  if (split.state?.windowId === id) {
    split.focusSide();
    notePane = "side";
  } else {
    notePane = "main";
    if (convMode) showConversation(current, id);
    else if (!currentWindows().find((w) => w.id === id)?.active) conn.send({ t: "select-window", session: current, id });
  }
  notes.show("window");
}

/** A tab beside the one on screen: of this workspace, or of another (it stays as you move about). */
function openBeside(id: string) {
  if (!current) return;
  if (convMode) return sidebar.toast("Split is part of the Terminal view");
  if (onPhone()) return sidebar.toast("Split needs a wider screen");
  const owner = sessions.find((s) => s.windows.some((w) => w.id === id))?.name ?? current;
  if (chatUI?.isShowing()) attach(current);
  split.open(owner, id, split.state?.side ?? "right");
}

/** The account picker for a tab: carry its conversation to another account. */
function changeAccount(session: string, id: string) {
  const win = sessions.find((s) => s.name === session)?.windows.find((w) => w.id === id);
  if (!win?.conversation) return sidebar.toast("Nothing to carry yet: this tab's agent hasn't started a conversation");
  openMove(
    document.body,
    win,
    win.conversation,
    targets(usageSources, profileLabels, win.agent?.profile),
    { moveTo: (wid, profile) => { conn.send({ t: "move-window-to", session, id: wid, profile }); sidebar.toast(`Changing to ${profile}…`); } },
    Date.now(),
  );
}

/** The New agent form, from the ＋ at the top, a group's ＋ or its menu, and the empty page. */
function newAgent(group: string | null = null) {
  conn.send({ t: "repos" });
  newAgentDialog = openNewAgent(document.body, {
    group,
    groups: groupNames(sessions.map(sessionLabel)),
    folders: knownFolders(sessions),
    profiles: profileLabels,
    submit: (r) => { conn.send({ t: "new-session", ...r }); },
  });
}

/** One menu per thing, whichever row, tab or title it is opened from (menu-actions.ts). */
const menus = createMenuActions({
  sessions: () => sessions,
  current: () => current,
  // "Open" on a tab attaches its workspace and then selects it: here, one local pick.
  send: (m) => { if (convMode && m.t === "select-window") openWindow(m.session, m.id); else conn.send(m); },
  attach,
  openBeside,
  canSplit: () => !onPhone() && !convMode,
  openNote: (session, id) => {
    if (session === current) return tabsOpenNote(id);
    // Another workspace: go there, show the tab, and the note follows it.
    if (convMode) openWindow(session, id);
    else {
      attach(session);
      conn.send({ t: "select-window", session, id });
    }
    notePane = "main";
    notes.show("window");
  },
  startChat: (id) => chatUI?.newChat(id),
  changeAccount,
  renameWorkspace: (session, seed) => sidebar.startRename(session, seed),
  renameTab: (id) => tabs.startRename(id),
  renameGroup: (category, commit) => sidebar.startGroupRename(category, commit),
  newInGroup: (category) => newAgent(category),
  isFolded: (category) => sidebar.isFolded(category),
  toggleFold: (category) => sidebar.toggleFold(category),
});

const topMenu = document.getElementById("top-menu") as HTMLButtonElement;
/**
 * The agent's one ⋯, at every width. Over a conversation it holds what is used all day (Note, Changes, Links, Screen)
 * and Details…, the agent's own menu: its view, notifications, name, group, account, archive and kill. Over a
 * terminal it is that menu straight away.
 */
topMenu.onclick = () => {
  if (!current) return;
  const session = current;
  const tools = convView && !chatting() ? convView.tools() : undefined;
  // Note is the first of the tools: Details leaves it out.
  const details = (omit: MenuAction[] = []) => menus.session(session, topMenu, withViewSwitch(undefined), omit);
  if (!tools || tools.items.length === 0) return details();
  const head = menus.heading(session);
  openMenu(topMenu, { ...head, sections: [tools.items, [{ action: "details", label: "Details…", hint: "name, group, account" }]] }, (action) => {
    if (action === "details") details(["note"]);
    else tools.pick(action);
  });
};
(document.getElementById("top-find") as HTMLButtonElement).onclick = () => convView?.find();

/** The title bar's switch to the other view, first, wherever chat is in use on this device (`offersViewSwitch`). */
function withViewSwitch(tools: MenuExtra | undefined): MenuExtra | undefined {
  // This device's notifications live in Settings, with the other things set once per device.
  const pick = (action: MenuAction) => tools?.pick(action) ?? false;
  if (!offersViewSwitch(pageView)) return tools;
  return {
    items: [{ action: "switch-view", label: convMode ? "Show as terminal" : "Show as chat", hint: "this workspace" }, ...(tools?.items ?? [])],
    pick: (action) => (action === "switch-view" ? (switchView(), true) : pick(action)),
  };
}

// ---- notifications on this device ----
/** The server's push key; null while unknown, or when it sends none. */
let pushKey: string | null = null;
/** This device is subscribed, as the server knows it. */
let pushOn = false;
/** The user just asked to turn them on: the answer is theirs to hear (a quiet re-subscribe isn't). */
let pushAsked = false;

/** Asks the server whether this device is subscribed (and for its key), on every connect. */
async function askPush() {
  const endpoint = await currentEndpoint().catch(() => null);
  conn.send({ t: "push-key", ...(endpoint ? { endpoint } : {}) });
}

/** From Settings' tap: the permission prompt must come straight from it. Resolves once the answer is in. */
function toggleNotifications(): Promise<void> {
  const blocked = pushBlocked();
  if (blocked) { sidebar.toast(blocked); return Promise.resolve(); }
  if (pushOn) {
    return turnOff().then((endpoint) => {
      if (endpoint) conn.send({ t: "push-unsubscribe", endpoint });
      pushOn = false;
      sidebar.toast("Notifications off on this device");
    }, (e: Error) => sidebar.toast(e.message));
  }
  const key = pushKey;
  if (!key) return Promise.resolve();
  pushAsked = true;
  return turnOn(key).then((subscription) => {
    conn.send({ t: "push-subscribe", subscription });
  }, (e: Error) => sidebar.toast(e.message || "Couldn't turn notifications on"));
}

// Someone at the page now (in front, touched in the last two minutes): no notification while anyone is.
const PRESENT_MS = 120_000;
let touchedAt = Date.now();
let presenceSent: boolean | null = null;
/** Said when it changes, and again on each tick while in use: the server stops counting a page that goes quiet. */
function presence(tick = false) {
  const active = document.visibilityState === "visible" && Date.now() - touchedAt < PRESENT_MS;
  if ((active !== presenceSent || (tick && active)) && conn.send({ t: "presence", active })) presenceSent = active;
}
for (const type of ["pointerdown", "keydown", "wheel", "touchstart"]) {
  document.addEventListener(type, () => {
    touchedAt = Date.now();
    if (presenceSent !== true) presence();
  }, { capture: true, passive: true });
}
document.addEventListener("visibilitychange", () => presence());
setInterval(() => presence(true), 15_000);
// A tapped notification for a page already open, where the worker couldn't steer it.
navigator.serviceWorker?.addEventListener("message", (e) => {
  const open = (e.data as { open?: unknown } | null)?.open;
  if (typeof open === "string" && new URL(open, location.href).origin === location.origin) location.href = open;
});

/** This workspace in the other view on this device from now on: the page reloads built for it, on the same tab. */
function switchView() {
  if (!current) return;
  const s = sessions.find((x) => x.name === current);
  const tab = convMode ? convWindow : s?.windows.find((w) => w.active)?.id ?? null;
  if (!setWorkspaceView(current, convMode ? "terminal" : "conversation") || !reloadInto(current, tab)) {
    sidebar.toast("This browser can't remember that: its storage is blocked");
  }
}

/**
 * A workspace set to the other view on this device opens in it: the page is
 * built for one, so it reloads built for that one, on `tab` (null: the one it
 * would pick). True when it does; false, nothing to do or nothing remembered,
 * and this page shows it.
 */
function reloadedFor(session: string, tab: string | null): boolean {
  return workspaceView(session) !== pageView && reloadInto(session, tab);
}

function reloadInto(session: string, tab: string | null): boolean {
  try {
    localStorage.setItem(SESSION_KEY, session);
  } catch {
    return false;
  }
  // The tab is a nicety: without it the page opens the one it would pick.
  try {
    if (tab) sessionStorage.setItem(VIEW_WINDOW_KEY, tab);
    else sessionStorage.removeItem(VIEW_WINDOW_KEY);
  } catch {
    /* not kept */
  }
  location.reload();
  return true;
}
onContextMenu(chipName, (at) => { if (current) menus.session(current, at); });
// The name in the title bar renames, like the row: one name for a one-tab agent.
chipName.ondblclick = () => { if (current) sidebar.startRename(current); };

const wsUrl = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

const split = createSplit({
  shell: document.getElementById("term-shell")!,
  mainPane: document.getElementById("pane-main")!,
  sidePane: document.getElementById("pane-side")!,
  sideTerm: document.getElementById("terminal-side")!,
  divider: document.getElementById("divider")!,
}, {
  wsUrl,
  enabled: () => !onPhone() && !convMode,
  selectMain: (id) => { if (current) conn.send({ t: "select-window", session: current, id }); },
  focusMain: () => term.focus(),
  toast: (m) => sidebar.toast(m),
  changed: () => tabs.setBeside(split.state?.windowId ?? null),
});

const currentWindows = (): WindowInfo[] => sessions.find((s) => s.name === current)?.windows ?? [];

/**
 * The terminal pane the note belongs to: the one that last had the keys.
 * Focus moving into the note itself is not a move, so it is not listened for.
 */
let notePane: "main" | "side" = "main";
/** Keys back to the pane that last had them. */
function focusNotePane() {
  if (notePane === "side" && split.state) split.focusSide();
  else term.focus();
}
document.getElementById("pane-main")!.addEventListener("focusin", () => { notePane = "main"; notes.sync(); });
document.getElementById("pane-side")!.addEventListener("focusin", () => { notePane = "side"; notes.sync(); });

const notesPanel = document.getElementById("notes-panel")!;
const notes = createNotes({
  layout,
  panel: notesPanel,
  button: document.getElementById("note-btn")!,
  tabWindow: document.getElementById("notes-tab-window")!,
  tabAll: document.getElementById("notes-tab-all")!,
  tabSystem: document.getElementById("notes-tab-system")!,
  close: document.getElementById("notes-close")!,
  windowView: document.getElementById("notes-window")!,
  heading: document.getElementById("note-heading")!,
  text: document.getElementById("note-text")!,
  allView: document.getElementById("notes-all")!,
}, {
  send: (m) => conn.send(m),
  session: () => noteSession(),
  owner: () => notesOwner(),
  ownerPlace: () => {
    const s = sessions.find((x) => x.name === noteSession());
    const w = notesOwner();
    return s && w ? { session: sessionLabel(s), window: tabLabel(w) } : null;
  },
  phone: onPhone,
  focusTerminal: () => focusNotePane(),
  sendToAgent: (text) => {
    const w = notesOwner();
    const session = noteSession();
    if (!w || !session) return sidebar.toast("This note has no tab to send to");
    // Conversation mode types into no terminal: the note goes to the open conversation's text box, to be sent from there.
    if (convMode) {
      const put = chatting() ? "not-shown" : convView?.compose(w.id, text) ?? "not-shown";
      if (put === "composed") return sidebar.toast("In the message box: check it, then Send");
      return sidebar.toast(put === "not-shown" ? `Open ${tabLabel(w)}'s conversation to send this note` : `${tabLabel(w)} has no conversation to send to`);
    }
    // An agent's prompt takes a bracketed paste whole; a plain shell would run each line.
    const body = kindOf(w) === "shell" ? text.replace(/\s*\n\s*/g, " ") : text;
    conn.send({ t: "paste-to-window", session, id: w.id, text: body });
    sidebar.toast(`In ${tabLabel(w)}'s prompt: press Enter there to send`);
    if (!chatting()) focusNotePane();
  },
  toast: (m) => sidebar.toast(m),
  goTo: ({ session, windowId }) => {
    openWindow(session, windowId);
    notes.show("window");
  },
  opened: (open) => {
    // One right panel: a note (or All notes, System) opening in a chat closes the chat's own.
    if (open && chatting()) chatUI?.closeDock();
    syncSystem();
  },
});

const systemEl = document.getElementById("system")!;
const systemBody = document.getElementById("system-body")!;
const system = createSystemPanel(systemBody, document.getElementById("system-summary")!, {
  sessions: () => sessions,
  tmuxServer: () => tmuxServer,
  // A tab in any session: the list ranks them all, not just this one's.
  goTo: (windowId) => {
    const s = sessions.find((x) => x.windows.some((w) => w.id === windowId));
    if (s) openWindow(s.name, windowId);
  },
  listToggled: () => syncSystem(),
});
const systemToggle = document.getElementById("system-toggle")!;
/** One line, or the figures and the apps: this browser's choice. */
let systemFolded = systemCollapsed();
function paintSystemToggle() {
  systemEl.classList.toggle("collapsed", systemFolded);
  systemToggle.setAttribute("aria-expanded", String(!systemFolded));
  systemToggle.title = systemFolded ? "Show the figures and the apps" : "Collapse to one line";
}
paintSystemToggle();
systemToggle.onclick = () => {
  systemFolded = !systemFolded;
  setSystemCollapsed(systemFolded);
  paintSystemToggle();
  syncSystem();
};
/** What this socket was last told about the overview: the server reads the machine only while it is on. */
let systemSent = false;
/** ...and whether its app list is in view, which is what the server reads the process list for. */
let listSent = false;
/** Whether this socket asked for every tab's memory, for the chips the Display switch puts on. */
let memorySent = false;
function syncMemory() {
  const on = memoryShown();
  if (on === memorySent) return;
  if (!on) memoryStore.clear();
  if (conn.send({ t: "memory", on })) memorySent = on;
}
systemEl.hidden = !(notes.open && notes.tab === "system");
const dockerBody = document.getElementById("docker-body")!;
const docker = createDockerPanel(dockerBody);
const overviewTabs = { system: document.getElementById("system-tab-system")!, docker: document.getElementById("system-tab-docker")! };
let overviewTab = loadTab();
/** Likewise for the Docker tab, which the server reads only while it is the tab showing. */
let dockerSent = false;

function showOverviewTab() {
  systemBody.hidden = overviewTab !== "system";
  dockerBody.hidden = overviewTab !== "docker";
  for (const [tab, b] of Object.entries(overviewTabs)) {
    b.classList.toggle("on", tab === overviewTab);
    b.setAttribute("aria-selected", String(tab === overviewTab));
  }
}
showOverviewTab();
for (const [tab, b] of Object.entries(overviewTabs)) {
  b.onclick = () => {
    overviewTab = tab as OverviewTab;
    saveTab(overviewTab);
    showOverviewTab();
    syncSystem();
  };
}

// The System tab keeps reading behind the Docker one, so its CPU line still
// has its last minute when you come back to it.
function syncSystem() {
  const panel = notes.open && notes.tab === "system";
  systemEl.hidden = !panel;
  // The footer's CPU and memory line wants the cheap readings on a desktop, and on a phone while its drawer is open;
  // the costly ones (Docker, the process list) still need the panel.
  const on = panel || !onPhone() || layout.classList.contains("drawer-open");
  // Docker is read only while its list shows: one line never shows it.
  const dockerOn = panel && !systemFolded && overviewTab === "docker";
  if (dockerOn !== dockerSent) {
    if (dockerOn) docker.reset();
    if (conn.send({ t: "docker", on: dockerOn })) dockerSent = dockerOn;
  }
  const list = panel && !systemFolded && overviewTab === "system" && system.listOpen();
  if (on === systemSent && list === listSent) return;
  if (on && !systemSent) system.reset();
  if (conn.send({ t: "system", on, list })) {
    systemSent = on;
    listSent = list;
  }
}
// The urgent nudge, and Show list: the ranked list in view however the panel
// was left -- notes open, the overview on and unfolded, its System tab, by memory.
let lastSwap: SwapNotice | null = null;
const nudge = createNudge(document.body, {
  ack: (episode) => { conn.send({ t: "swap-ack", episode }); },
  showList: () => {
    unfoldSystem();
    notes.show("system", false);
    setSystemCollapsed(false);
    paintSystemToggle();
    overviewTab = "system";
    saveTab(overviewTab);
    showOverviewTab();
    system.openList();
    system.sortBy("mem");
    syncSystem();
  },
});
/** The footer's line: CPU and memory now, coloured as the overview colours pressure. */
const sideSystemText = document.getElementById("side-system-text")!;
function paintSideSystem(st: SystemStats) {
  const gb = (b: number) => (b / 1024 ** 3).toFixed(b < 10 * 1024 ** 3 ? 1 : 0);
  const parts = [st.cpu === undefined ? null : `CPU ${Math.round(st.cpu)}%`, st.mem ? `Mem ${gb(st.mem.used)}/${gb(st.mem.total)} GB` : null].filter(Boolean);
  sideSystemText.textContent = parts.join(" · ") || "…";
  sideSystemText.dataset.pressure = st.mem?.pressure ?? "normal";
}
/** As a tab, System is shown whole: its one-line folded form was for sharing the panel with a note. */
function unfoldSystem() {
  if (!systemFolded) return;
  systemFolded = false;
  setSystemCollapsed(false);
  paintSystemToggle();
}
/** System in view, from the footer: the right panel's System tab. */
document.getElementById("side-system")!.onclick = () => {
  if (notes.open && notes.tab === "system") return notes.toggle();
  unfoldSystem();
  overviewTab = "system";
  saveTab(overviewTab);
  showOverviewTab();
  notes.show("system", false);
};
document.getElementById("system-close")!.onclick = () => notes.toggle();
// The footer line's readings stop on a phone layout and start again on a wide one.
matchMedia(PHONE).addEventListener("change", () => syncSystem());

const chatting = () => chatUI?.isShowing() ?? false;
/** The session the note panel is about: the member's in a chat, else the one attached. */
const noteSession = (): string | null => (chatting() ? agentNote?.session ?? null : current);

function notesOwner(): WindowInfo | undefined {
  if (chatting()) {
    if (!agentNote) return undefined;
    return sessions.find((s) => s.name === agentNote!.session)?.windows.find((w) => w.id === agentNote!.windowId);
  }
  const ws = currentWindows();
  // A file beside is read against the note of the window it was opened from.
  const side = split.state?.windowId ?? split.state?.file.from;
  if (notePane === "side" && side) return ws.find((w) => w.id === side) ?? ws.find((w) => w.active);
  return ws.find((w) => w.active);
}

makeResizable({
  grip: document.getElementById("sidebar-grip")!, panel: document.getElementById("sidebar")!, host: layout,
  cssVar: "--sidebar", storageKey: "muxnexus.sidebar-width", min: 180, max: 480, fallback: 280, edge: "right",
});
makeResizable({
  grip: document.getElementById("notes-grip")!, panel: notesPanel, host: layout,
  cssVar: "--notes", storageKey: "muxnexus.notes-width", min: 260, max: 640, fallback: 380, edge: "left",
});
makeSplit({
  grip: document.getElementById("system-grip")!, panel: systemEl,
  area: () => ({ top: document.getElementById("notes-head")!.getBoundingClientRect().bottom, bottom: notesPanel.getBoundingClientRect().bottom }),
  // The tab showing, scrolled to its end; a pixel over, as the layout rounds these down.
  natural: () => {
    const body = overviewTab === "docker" ? dockerBody : systemBody;
    return systemEl.offsetHeight - body.clientHeight + body.scrollHeight + 1;
  },
  floor: 96, cssVar: "--system-share", storageKey: "muxnexus.system-share", fallback: 0.4,
});

/** Show a window: its session attached, the window selected in the main pane. */
function openWindow(session: string, id: string) {
  if (reloadedFor(session, id)) return;
  if (convMode) {
    // As attach does on the desk: a workspace's tab picked while a chat is open leaves the chat.
    chatUI?.leaveForWorkspace();
    if (onPhone()) setDrawer(false);
    return showConversation(session, id);
  }
  conn.send({ t: "select-window", session, id });
  notePane = "main";
  if (session !== current) attach(session);
  else if (onPhone()) setDrawer(false);
}

const conn = new Connection(wsUrl, {
  onOpen() {
    hideReconnect();
    presenceSent = null;
    presence();
    void askPush();
    notes.reconnected();
    chatUI?.connected();
    // A new socket starts with the overview off on the server's side.
    systemSent = false;
    listSent = false;
    dockerSent = false;
    memorySent = false;
    syncSystem();
    syncMemory();
    reportViewport("open");
    refitShortViewport();
    // Conversation mode took its workspace from the page, not from the server: the list that follows is enough.
    // The tab it showed is asked for again: the server forgot it with the old socket.
    if (convMode) {
      if (current && convWindow) {
        convView?.close();
        convView?.open(current, convWindow);
      }
      return;
    }
    // Taken whatever happens: a tab id left over would be selected on some later reconnect.
    const tab = takeHandedOff();
    if (desired) {
      attach(desired, true);
      if (tab) conn.send({ t: "select-window", session: desired, id: tab });
    } else conn.send({ t: "resize", cols: term.cols, rows: term.rows });
  },
  onClose(nextDelayMs) {
    showReconnect(nextDelayMs);
    globalSearch?.disconnected();
    chatUI?.failed("Connection lost. Your text is kept here; reconnect before trying again.");
    // The server-side attachment is gone with the socket; clear `current` so
    // the reconnect's onOpen re-sends `attach` instead of treating it as a
    // same-session no-op (attach()'s current === session guard).
    if (!convMode) current = null;
  },
  onMessage(m) {
    if (convView?.onMessage(m)) return;
    switch (m.t) {
      case "state": {
        // A workspace switched to the other view keeps it through a rename, before anything opens one by its name.
        followWorkspaces(m.sessions, m.tmuxServer ?? null);
        if (pendingOrder && (orderSatisfied(m.sessions, pendingOrder) || Date.now() > pendingUntil)) {
          pendingOrder = null;
        }
        const p = pendingTabs;
        if (p) {
          const live = m.sessions.find((s) => s.name === p.session);
          if (!live || orderSatisfied(live.windows, p.ids, winKey) || Date.now() > pendingTabsUntil) {
            pendingTabs = null;
          }
        }
        // tmux hands its window ids out again after a restart: the chips' table is the old server's.
        // Its session ids too: the workspace shown is then found by its name again, never by a `$3` now another's.
        if ((m.tmuxServer ?? null) !== tmuxServer) {
          memoryStore.clear();
          convSessionId = null;
        }
        tmuxServer = m.tmuxServer ?? null;
        sessions = withTabOrder(applyPendingOrder(m.sessions, pendingOrder));
        if (convMode) syncConversation();
        paintAll();
        globalSearch?.refresh();
        // The nudge names tabs by session and tab, which may just have changed.
        if (lastSwap) nudge.update(lastSwap, sessions);
        break;
      }
      case "push-key":
        pushKey = m.key;
        pushOn = m.on === true;
        displayDialog?.notified();
        // Subscribed here but unknown to the server (its file was lost): told again, quietly.
        if (pushKey && !pushOn) void currentSubscription().then((sub) => { if (sub) conn.send({ t: "push-subscribe", subscription: sub }); }).catch(() => {});
        break;
      case "move-refused": {
        const win = sessions.find((s) => s.name === m.session)?.windows.find((w) => w.id === m.id);
        const name = win ? tabLabel(win) : m.session;
        if (m.error === "background" && m.work?.length) {
          const work = m.work;
          openStopFirst(document.body, name, m.profile, work, () => conn.send({ t: "move-window-to", session: m.session, id: m.id, profile: m.profile, stop: work }));
        } else sidebar.toast(`Account not changed: ${m.error === "working" ? "the agent is busy" : CONV_ERROR[m.error]}`);
        break;
      }
      case "push-result":
        if (m.ok) {
          const was = pushOn;
          pushOn = m.on;
          displayDialog?.notified();
          if (m.on && !was && pushAsked) sidebar.toast("Notifications on: you'll hear when an agent needs you or finishes a long turn");
        } else if (pushAsked) sidebar.toast(m.error ?? "Couldn't turn notifications on");
        pushAsked = false;
        break;
      case "usage":
        // Kept, not just rendered: the "Move to..." picker lists the same
        // accounts with the same bars, and it opens between usage updates.
        usageSources = m.sources;
        renderUsage(usageEl, m.sources);
        // Claude's accounts, in the panel's order: the only places a
        // conversation can be moved to. Codex's tabs still wear its badge.
        profileLabels = m.sources.filter((s) => s.provider === "claude").map((s) => s.label);
        tabs.setProfiles(badgedLabels(m.sources));
        break;
      case "focus":
        // The desk board asked to show this agent (POST /api/focus): what a click in the sidebar does.
        openWindow(m.session, m.windowId);
        break;
      case "attached":
        current = m.session;
        term.reset();
        showTerminal(true);
        paintAll();
        break;
      case "renamed":
        // Same terminal, new name: follow it without re-attaching, which would
        // reset the screen for nothing.
        if (desired === current) {
          desired = m.session;
          localStorage.setItem(SESSION_KEY, m.session);
        }
        current = m.session;
        paintAll();
        break;
      case "detached":
        current = null;
        desired = null;
        localStorage.removeItem(SESSION_KEY);
        showTerminal(false);
        paintAll();
        break;
      case "note":
        notes.receive(m);
        globalSearch?.update(m.noteId, m.text, m.updated);
        break;
      case "history-result":
        paintHistory(m);
        break;
      case "system":
        if (systemSent) system.receive(m.stats);
        paintSideSystem(m.stats);
        break;
      case "swap":
        lastSwap = m.notice;
        system.notice(m.notice);
        nudge.update(m.notice, sessions);
        // A notice comes every few seconds while memory is tight; the tabs are
        // redrawn only when it changes which chip is coloured, or how.
        if (memoryStore.setNotice(m.notice) && memoryShown()) paintAll();
        break;
      case "memory":
        if (!memorySent) break;
        memoryStore.set(m, tmuxServer);
        paintAll();
        break;
      case "docker":
        if (dockerSent) docker.receive(m.stats);
        break;
      case "settings":
        displayDialog?.settings(m.settings, m.error);
        break;
      case "repos":
        newAgentDialog?.repos(m.repos);
        break;
      case "notes":
        notes.list(m.notes);
        globalSearch?.receive(m.notes);
        break;
      case "note-deleted":
        notes.deleted(m.noteId);
        globalSearch?.deleted(m.noteId);
        break;
      case "chats":
        chatUI?.setChats(m.chats);
        if (chatUI) tabs.setChatMarks(chatUI.tabChats(), (anchor, list, windowId) => chatUI?.tabMenu(anchor, list, windowId));
        updateAttention();
        break;
      case "chat":
        chatUI?.setChat(m.chat, m.agents);
        break;
      case "chat-created":
        chatUI?.created(m.id);
        break;
      case "chat-search-result":
        globalSearch?.chatResult(m);
        break;
      case "chat-notes-result":
        chatUI?.notesResult(m);
        break;
      case "notice":
      case "error":
        chatUI?.failed(m.message);
        sidebar.toast(m.message);
        break;
    }
  },
  onOutput: (b) => term.write(b),
});

collapseBtn.onclick = () => {
  sidebar.toggle();
  term.fit();
};
expandBtn.onclick = () => {
  sidebar.toggle();
  term.fit();
};
hamburger.onclick = () => setDrawer(true);
nextBtn.onclick = () => {
  nextJump()?.();
  if (onPhone()) setDrawer(false);
};
topNext.onclick = () => nextJump()?.();
drawerClose.onclick = () => setDrawer(false);
// ＋ beside the filter: something new in the list on show.
document.getElementById("side-new")!.onclick = () => {
  if (chatUI?.tab() === "chats") chatUI.newChat();
  else newAgent();
};
// The badges are worn by the tabs and legended by the quota panel; the checkout
// mark by the tabs and the sidebar. A switch redraws all of them.
displayBtn.onclick = () => {
  displayDialog = openDisplay(document.body, () => {
    syncMemory();
    paintAll();
    renderUsage(usageEl, usageSources);
    syncSystem();
  }, (m) => { conn.send(m); }, {
    state: () => (pushKey === null ? null : pushOn ? "on" : "off"),
    toggle: toggleNotifications,
  });
};
overlay.onclick = () => setDrawer(false);
emptyNew.onclick = () => {
  if (onPhone()) setDrawer(true);
  newAgent();
};
retryBtn.onclick = () => conn.retryNow();

findInput.oninput = () => { paintFind(findTerm().search(findInput.value)); askHistory(); };
findInput.onkeydown = (e) => {
  e.stopPropagation();
  if (e.key === "Enter") { e.preventDefault(); paintFind(e.shiftKey ? findTerm().findPrev() : findTerm().findNext()); }
  else if (e.key === "Escape") { e.preventDefault(); closeFind(); }
};
findPrevBtn.onclick = () => paintFind(findTerm().findPrev());
findNextBtn.onclick = () => paintFind(findTerm().findNext());
findCloseBtn.onclick = () => closeFind();

// Every running arc turns in step: each is pinned to the page's clock as it
// starts. The tabs are rebuilt on every state push, which with agents running
// is often, and left alone each rebuild restarted its arcs from the top.
document.addEventListener("animationstart", (e) => {
  if (e.animationName !== "spin") return;
  for (const a of (e.target as Element).getAnimations({ subtree: true })) {
    if (a instanceof CSSAnimation && a.animationName === "spin") a.startTime = 0;
  }
});

document.addEventListener("keydown", (e) => {
  if (!e.metaKey) return;
  // Typing a draft or a search must not search the terminal or leave the session.
  const inNote = e.target instanceof Element && e.target.closest("#notes-panel, #side-search") !== null;
  if (e.shiftKey && (e.key === "f" || e.key === "F")) {
    e.preventDefault();
    if (onPhone()) setDrawer(false);
    notes.show("all");
  } else if (e.shiftKey && (e.key === "e" || e.key === "E")) {
    if (chatting()) {
      // In a chat: the picked member's note, in the one right panel.
      e.preventDefault();
      if (notes.open && notes.tab === "window") notes.close();
      else chatUI?.agentNote();
      return;
    }
    if (wrapEl.hidden) return;
    e.preventDefault();
    if (notes.open && notes.tab === "window") notes.toggle();
    else notes.show("window");
  } else if (e.key === "k") {
    e.preventDefault();
    if (onPhone()) setDrawer(true);
    sidebar.focusSearch();
    term.fit();
  } else if (e.key === "j" || (e.shiftKey && e.key === "J")) {
    // Jump to whatever wants you next, from a note too. ⌘⇧J as well, in case iPad
    // Safari keeps ⌘J for itself -- it costs one clause and saves finding out the hard way.
    const go = nextJump();
    if (!go) return;
    e.preventDefault();
    go();
  } else if (inNote) {
    return;
  } else if (e.key === "b") {
    e.preventDefault();
    sidebar.toggle();
    term.fit();
  } else if (e.key === "f" && !wrapEl.hidden && !convMode) {
    e.preventDefault();
    openFind();
  }
});

chatUI = createChatUI({
  tabsBar: document.getElementById("side-tabs")!,
  tabChats: document.getElementById("side-tab-chats") as HTMLButtonElement,
  tabWorkspaces: document.getElementById("side-tab-workspaces") as HTMLButtonElement,
  tabDot: document.getElementById("side-tab-dot")!,
  sessions: sessionsEl,
  list: document.getElementById("chats")!,
  main: chatEl,
  back: document.getElementById("chat-back") as HTMLButtonElement,
  search: document.getElementById("side-search-input") as HTMLInputElement,
}, {
  send: (m) => conn.send(m),
  wsUrl,
  sessions: () => sessions,
  profiles: () => profileLabels,
  currentSession: () => current,
  openWorkspace: (session, windowId) => openWindow(session, windowId),
  changed: () => { paintMain(); updateAttention(); if (terminalOn && !chatUI?.isShowing()) term.fit(); },
  toast: (message) => sidebar.toast(message),
  onPhone,
  conversationMode: convMode,
  find: () => globalSearch?.open(true),
  agentFor: (windowId) => menus.forWindow(windowId),
  showAgentNote: (windowId) => {
    const s = windowId ? sessions.find((x) => x.windows.some((w) => w.id === windowId)) : undefined;
    agentNote = s && windowId ? { session: s.name, windowId } : null;
    notes.show("window");
    notes.sync();
  },
  agentNoteShowing: () => chatting() && notes.open && notes.tab === "window",
  dockOpened: () => { if (chatting() && notes.open) notes.close(); },
});
chatUI.init();

globalSearch = createGlobalSearch({
  sessions: () => sessions,
  requestNotes: () => conn.send({ t: "notes-list" }),
  searchChats: (req, query, chatId, cursor) => conn.send({ t: "chat-search", req, query, ...(chatId ? { chatId } : {}), ...(cursor ? { cursor } : {}) }),
  currentChat: () => chatUI?.current() ?? null,
  open(hit) {
    if (hit.kind === "note") { notes.openNote(hit.noteId); return; }
    if (hit.kind === "chat" || hit.kind === "chat-message" || hit.kind === "chat-note") {
      chatUI?.reveal({ chatId: hit.chatId, ...(hit.messageId !== undefined ? { messageId: hit.messageId } : {}), ...(hit.kind === "chat-note" ? { notes: true } : {}) });
      return;
    }
    if (hit.kind === "workspace") attach(hit.session);
    else {
      chatUI?.leaveForWorkspace();
      openWindow(hit.session, hit.windowId);
    }
  },
});
document.getElementById("global-search-open")!.onclick = () => globalSearch?.open();
// Capture before xterm or the chat composer consumes the shortcut. Cmd+K keeps
// its existing scoped sidebar search; Shift opens the cross-workspace search.
document.addEventListener("keydown", (e) => {
  if (!(e.metaKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === "k")) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  globalSearch?.open();
}, true);
// Cmd+F in a chat finds in it; a terminal, an editor or a dialog keeps its own.
document.addEventListener("keydown", (e) => {
  if (!(e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") || !chatUI?.isShowing()) return;
  const at = document.activeElement;
  if (at instanceof Element && at.closest(".xterm, .chat-dock, dialog, .cm-editor, #notes")) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  globalSearch?.open(true);
}, true);

if (convMode) {
  // The last line of defence for "the desk's terminal never changes size because the phone looked":
  // whatever path asks, nothing that attaches, sizes or types into a terminal leaves this page.
  const send = conn.send.bind(conn);
  conn.send = (m) => (TERMINAL_MESSAGES.has(m.t) ? false : send(m));
  conn.sendInput = () => {};
}

// The bar (and its ☰) is there from the start, before any workspace is chosen.
if (convMode) paintMain();

// A phone's keyboard covers the bottom of the page without making it shorter (iOS): the page is sized to what is
// still visible, so the text box sits just above the keyboard, and the page itself is never left scrolled under it
// (the conversation scrolls inside).
if (convMode && window.visualViewport) {
  const vv = window.visualViewport;
  const fit = () => {
    // Up, the keyboard covers the home indicator: the text box needs no room kept for it (style.css --safe-bottom).
    // Read zoomed or not, so a keyboard put away while zoomed gives the room back.
    document.documentElement.classList.toggle("keyboard-up", window.innerHeight - vv.height * vv.scale > 150);
    // Pinch-zoomed, the visible part is smaller for another reason: the page keeps its size, and pans as zoom does.
    if (Math.abs(vv.scale - 1) > 0.01) return;
    document.documentElement.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
    if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  fit();
}

/**
 * TEMPORARY, until the gap under an iPhone's home-screen app is understood (remove with the server's `viewport` case):
 * the sizes a touch screen gives the page, as numbers in the server's log. Sent on connecting, on a resize (the keyboard,
 * a turn) and on coming back from the background; at most 40 a page.
 */
let viewportReports = 0;
let viewportTimer: ReturnType<typeof setTimeout> | undefined;
/** A fixed box the page's height, with the safe areas (style.css --safe-top, --safe-bottom) as its borders. */
function viewportProbe() {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;top:0;bottom:0;left:0;width:1px;visibility:hidden;pointer-events:none;"
    + "border-top:var(--safe-top) solid transparent;border-bottom:var(--safe-bottom) solid transparent";
  document.body.append(probe);
  const cs = getComputedStyle(probe);
  const read = {
    height: Math.round(probe.getBoundingClientRect().height),
    safeTop: Math.round(parseFloat(cs.borderTopWidth)),
    safeBottom: Math.round(parseFloat(cs.borderBottomWidth)),
  };
  probe.remove();
  return read;
}
function reportViewport(why: string, extra: Record<string, string | number | boolean> = {}) {
  if (!matchMedia("(pointer: coarse)").matches || viewportReports >= 40) return;
  const probe = viewportProbe();
  const bottom = (sel: string) => { const e = document.querySelector(sel); return e ? Math.round(e.getBoundingClientRect().bottom) : -1; };
  const vv = window.visualViewport;
  const v: Record<string, string | number | boolean> = {
    why,
    standalone: matchMedia("(display-mode: standalone)").matches,
    inner: innerHeight, outer: outerHeight, screen: screen.height, client: document.documentElement.clientHeight,
    fixed: probe.height,
    vv: vv ? Math.round(vv.height) : -1, vvTop: vv ? Math.round(vv.offsetTop) : -1, scale: vv ? Math.round(vv.scale * 100) / 100 : -1,
    safeTop: probe.safeTop, safeBottom: probe.safeBottom,
    appHeight: document.documentElement.style.getPropertyValue("--app-height") || "-",
    body: bottom("body"), layout: bottom("#layout"), sidebar: bottom("#sidebar"),
    keyboard: document.documentElement.classList.contains("keyboard-up"), conv: convMode, drawer: layout.classList.contains("drawer-open"),
    ...extra,
  };
  if (conn.send({ t: "viewport", v })) viewportReports++;
}
window.visualViewport?.addEventListener("resize", () => {
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(() => reportViewport("resize"), 600);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") setTimeout(() => { reportViewport("visible"); refitShortViewport(); }, 800);
});

/**
 * TEMPORARY, an experiment with the report above: an iPhone's home-screen app can open short, laid out as if the status
 * bar took its strip, though the app runs under it, so an empty band is left at the bottom (measured: 793 of 852 tall,
 * the status bar 59). Turning the phone puts it right until the next launch. Here two changes to the viewport tag, each
 * put back at once, ask iOS to lay the page out again, the second only if the first did not; what each did goes to
 * the log as a `refit` report. Only on a launch that is short by just the status bar, the keyboard down, unzoomed.
 */
let refits = 0;
function refitShortViewport() {
  const vv = window.visualViewport;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!vv || !meta || refits >= 3 || !matchMedia("(display-mode: standalone)").matches) return;
  const short = () => {
    const gap = outerHeight - innerHeight;
    return gap > 0 && Math.abs(gap - viewportProbe().safeTop) <= 1 && Math.abs(vv.scale - 1) < 0.01 && vv.height >= innerHeight - 1;
  };
  if (!short()) return;
  refits++;
  const content = meta.content;
  const tries: [string, string][] = [
    ["fit", content.replace("viewport-fit=cover", "viewport-fit=auto")],
    ["height", `${content}, height=device-height`],
  ];
  const seen: Record<string, number> = { before: innerHeight };
  const next = (i: number) => {
    const [name, poke] = tries[i] ?? [];
    if (!name || !poke || !short()) return reportViewport("refit", seen);
    meta.content = poke;
    requestAnimationFrame(() => {
      meta.content = content;
      setTimeout(() => {
        seen[name] = innerHeight;
        next(i + 1);
      }, 300);
    });
  };
  next(0);
}

conn.connect();
// Added to a home screen the page has no reload: back from the background, a socket that closed meanwhile is
// opened again at once, not after the backoff. (One iOS left looking open is found dead by the next ping.)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") conn.retryNow();
});
