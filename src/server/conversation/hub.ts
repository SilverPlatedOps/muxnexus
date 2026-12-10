// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import { stat } from "node:fs/promises";
import type { AgentKind } from "../../shared/chat";
import type { Card, GenericKey, Live } from "../../shared/conversation";
import type { ServerMessage } from "../../shared/protocol";
import { believedState, type Tmux, type WindowAgentInfo } from "../tmux";
import { adapterFor } from "./adapter";
import { afterStop, answer, conversationOf, cycleMode, pressKey, quitForMove, restart, screenNow, sendText, stop, stoppedSince, type Attached } from "./actions";
import { aroundPrompt } from "./claude";
import { paneLines } from "./pane";
import { changesIn, diffOf } from "./changes";
import { foldQueue, queuedShown } from "./queue";
import { linksIn, queueAt, readPage, readSince, searchFile } from "./reader";
import { createStatusReader } from "./status";

/**
 * The conversation view's live side. A socket has at most one tab's
 * conversation open; while any socket has one, a timer reads what each agent
 * appended to its file and the dialog it waits on, and pushes both. Nothing
 * here attaches, selects a window or resizes: the desk's terminal never
 * changes because the phone looked.
 */

export type HubTmux = Pick<Tmux, "agentOfWindow" | "activePane" | "capturePane" | "snapshot" | "pasteInto" | "sendKeys" | "paneSize" | "isShell" | "type">;

/** What the hub needs of a socket; Bun's ServerWebSocket is one. */
export interface HubSocket {
  readonly readyState: number;
  sendText(data: string): unknown;
}

export type ConversationHub = ReturnType<typeof createConversationHub>;

interface Sub {
  windowId: string;
  kind: AgentKind | null;
  conversation: string | null;
  /** The agent's pane: with no conversation yet (a fresh agent), all that says which agent the view shows. */
  pane: string | null;
  path: string | null;
  /** Byte offset read up to; null while the file can't be read (not written yet). */
  end: number | null;
  /** The last `conv-card` sent, as `conversation|fingerprint|selected|screen|working`. */
  card: string | null;
  /** The last `conv-live` sent, as JSON ("" for null); null before any. */
  live: string | null;
  /**
   * The block the agent's screen showed when the list last got items, timers aside (`steadyRows`): shown again it
   * is no news, since the list has it. Null until the first look of a turn, which is taken as told.
   */
  told: string | null;
  /** A read for it is under way: the timer skips it rather than read twice. */
  busy: boolean;
  /** The last `conv-status` sent, as JSON; null before any. */
  status: string | null;
  /** The agent's queue of messages typed while it worked, as the transcript has it; `queueSent` the last sent, as JSON. */
  queue: string[];
  queueSent: string | null;
  /** When it was last read: the mode, on the screen alone, is read again now and then with no news. */
  statusAt: number;
  /**
   * A write was just refused for what the screen showed, under a stamp that says nothing waits: the pane is read on
   * each look, so a card or Screen shows what is in the way, until it reads as the prompt box again.
   */
  doubt: boolean;
  /**
   * Until when a message just sent has the pane looked at: a question Claude asks before the turn starts (2.1.341's
   * "This session belongs to another account") changes no stamp. A dialog seen then is doubted as above.
   */
  lookUntil: number;
}

/** How long after a send the pane is looked at for a dialog the stamp doesn't tell of. */
const LOOK_AFTER_SEND_MS = 6000;

/** A row's timer, which the agent redraws each second: `Running the tests · 15s`, `$ make (15s · 15 lines)`. */
const ROW_TIMER = /(?: · (?:\d+[hms] ?)+|\s*\((?:\d+[hms] ?)+(?: · [^)]*)?\))$/u;
/** The rows with their timers taken off: what they say, however long it has run. */
const steadyRows = (rows: string[]): string => rows.map((r) => r.replace(ROW_TIMER, "")).join("\n");

/** How often where a conversation stands is read with nothing new in its transcript. */
const STATUS_AGAIN_MS = 5000;
/** A second answer to the same dialog this soon is a double tap: it would answer whatever came next. */
const ANSWER_AGAIN_MS = 2000;
const OPEN = 1;

const transcriptOf = (info: WindowAgentInfo | null): string | null =>
  (info?.kind === "claude" ? info.conversation?.transcriptPath : info?.thread?.path) ?? null;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A Claude asking to trust its folder, read from the pane it is in: it has run no hook yet, so no stamp says so. */
const trusting = (paneId: string, ansi: string): WindowAgentInfo | null =>
  adapterFor("claude").readPane(ansi).dialog?.kind === "trust" ? { paneId, kind: "claude", fresh: true } : null;

/**
 * The tmux the hub and its actions see: a tab with no stamp whose pane shows
 * Claude's trust question holds a fresh Claude while it is up, so the question
 * is a card, answered through the same guard as any other. Chat delivery reads
 * tmux itself, and sees no agent there until the hook stamps.
 */
export function withTrustingClaude(tmux: HubTmux): HubTmux {
  return {
    async agentOfWindow(windowId) {
      const info = await tmux.agentOfWindow(windowId);
      if (info) return info;
      try {
        const pane = await tmux.activePane(windowId);
        return trusting(pane, await tmux.capturePane(pane));
      } catch {
        return null;
      }
    },
    async snapshot(windowId, paneId) {
      const snap = await tmux.snapshot(windowId, paneId);
      return snap.agent || paneId !== snap.active ? snap : { ...snap, agent: trusting(paneId, snap.ansi) };
    },
    activePane: (windowId) => tmux.activePane(windowId),
    capturePane: (paneId) => tmux.capturePane(paneId),
    // Handed on as they are: the guard stays the one place a write is made.
    pasteInto: tmux.pasteInto.bind(tmux),
    sendKeys: tmux.sendKeys.bind(tmux),
    paneSize: (paneId) => tmux.paneSize(paneId),
    isShell: (target) => tmux.isShell(target),
    // A line at a shell, the agent gone: Restart's resume, after its guarded `/exit`.
    type: tmux.type.bind(tmux),
  };
}

/** Nothing drawn yet: an agent still starting. */
const unpainted = (ansi: string) => paneLines(ansi).every((l) => l.text.trim() === "");

export function createConversationHub({ tmux: given, pollMs = 1000 }: { tmux: HubTmux; pollMs?: number }) {
  const tmux = withTrustingClaude(given);
  const subs = new Map<HubSocket, Sub>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const send = (ws: HubSocket, m: ServerMessage) => {
    if (ws.readyState === OPEN) ws.sendText(JSON.stringify(m));
  };
  const readStatus = createStatusReader();
  /** Where the conversation stands (model, context, plan), sent when it changed. */
  async function status(ws: HubSocket, sub: Sub) {
    if (!sub.kind || !sub.path) return;
    sub.statusAt = Date.now();
    const read = await readStatus(sub.kind, sub.path).catch(() => null);
    // Claude's permission mode is on its screen alone: read with the transcript, so it is as fresh as the rest.
    const ansi = read && sub.kind === "claude" && sub.pane ? await tmux.capturePane(sub.pane).catch(() => null) : null;
    // Read only with the prompt box on screen (around it, never in the conversation): a dialog up says neither.
    const around = ansi === null ? null : aroundPrompt(ansi);
    const now = read && around ? { ...read, mode: around.mode, ...(around.update ? { update: true as const } : {}) } : read;
    if (!now || !current(ws, sub)) return;
    const json = JSON.stringify(now);
    if (json === sub.status) return;
    sub.status = json;
    send(ws, { t: "conv-status", windowId: sub.windowId, conversation: sub.conversation, status: now });
  }
  /** Still the socket's open conversation: a newer open or a close makes a read in flight moot. */
  const current = (ws: HubSocket, sub: Sub) => subs.get(ws) === sub;

  /** The timer runs only while some socket has a conversation open. */
  function sync() {
    if (subs.size > 0 && !timer) timer = setInterval(() => { for (const [ws, sub] of subs) void tick(ws, sub); }, pollMs);
    else if (subs.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  /**
   * The tab's newest page as a fresh `conv`, replacing whatever the socket
   * showed; the card is sent anew after it. `retry`: the file couldn't be read
   * before, and still unreadable there is nothing new to say.
   */
  async function load(ws: HubSocket, sub: Sub, info: WindowAgentInfo | null, retry = false) {
    const kind = info?.kind ?? null;
    const path = transcriptOf(info);
    // The last page, never a read from 0 forward: a file can be tens of megabytes.
    const page = kind && path ? await readPage(kind, path, {}).catch(() => null) : null;
    // The queue up to the same byte: what is appended after it comes with the next read.
    const queue = kind && path && page ? await queueAt(kind, path, page.end).catch(() => []) : [];
    if (!current(ws, sub) || (retry && !page)) return;
    Object.assign(sub, {
      kind, conversation: info ? conversationOf(info) : null, pane: info?.paneId ?? null, path, end: page?.end ?? null, card: null, live: null,
      // `lookUntil` stays: it is the tab's, and a move puts a new conversation in the tab it was set for.
      told: null, status: null, statusAt: 0, doubt: false, queue, queueSent: null,
    });
    send(ws, {
      t: "conv", windowId: sub.windowId, agent: sub.kind, conversation: sub.conversation, ...(info?.fresh ? { fresh: true } : {}),
      items: page?.items ?? [], start: page?.start ?? 0, end: page?.end ?? 0,
    });
    sendQueue(ws, sub);
  }

  /** The messages waiting in the agent's queue, sent when they changed (and after every `conv`, which clears them). */
  function sendQueue(ws: HubSocket, sub: Sub) {
    const queued = queuedShown(sub.queue);
    const json = JSON.stringify(queued);
    if (json === sub.queueSent) return;
    sub.queueSent = json;
    send(ws, { t: "conv-queue", windowId: sub.windowId, conversation: sub.conversation, queued });
  }

  /**
   * Rows appended since the last read, as `conv-items`. A file shorter than what was read was replaced: sent afresh.
   * True when the list may have got something.
   */
  async function appended(ws: HubSocket, sub: Sub, info: WindowAgentInfo | null): Promise<boolean> {
    const afresh = async (retry = false) => {
      await load(ws, sub, info, retry);
      return true;
    };
    if (!sub.kind || !sub.path) return false;
    const size = (await stat(sub.path).catch(() => null))?.size;
    if (size === undefined) return false;
    if (sub.end === null) return afresh(true);
    if (size < sub.end) return afresh();
    if (size === sub.end) return false;
    const page = await readSince(sub.kind, sub.path, sub.end);
    if (!current(ws, sub)) return false;
    // readSince starts over from 0 on a file shorter than asked: it was replaced between the two looks.
    if (page.start !== sub.end) return afresh();
    sub.end = page.end;
    if (page.items.length > 0) send(ws, { t: "conv-items", windowId: sub.windowId, items: page.items });
    // After the items: a message taken into the turn shows as its item first, then leaves the queue.
    if (page.queue && page.queue.length > 0) {
      sub.queue = foldQueue(sub.queue, page.queue);
      sendQueue(ws, sub);
    }
    return page.items.length > 0;
  }

  /**
   * What the tab waits on, sent when it changed. The pane is read only while
   * the stamp says waiting, or says running after a Stop the server sent
   * (`afterStop`: an Esc before any output leaves nothing else to go by);
   * anything a card can't answer shows Screen.
   */
  /** A write refused for the screen in the way: the next looks read it, so the phone sees what is there. */
  function doubted(ws: HubSocket, windowId: string, r: { ok: boolean; error?: string }) {
    const sub = subs.get(ws);
    if (!r.ok && (r.error === "waiting" || r.error === "not-restarted") && sub?.windowId === windowId) sub.doubt = true;
  }

  async function card(ws: HubSocket, sub: Sub, info: WindowAgentInfo | null, news: boolean) {
    let card: Card | null = null;
    let screen = false;
    /** The pane as captured in this look, once it has been: null when that failed. */
    let shot: string | null | undefined;
    // Not the raw stamp: an interrupt leaves it `running` (or `input`, Esc on a prompt) with no hook to move it.
    const state = info ? await believedState(info) : undefined;
    let working = state === "running";
    if (info && state === "running" && stoppedSince(sub.windowId, info)) {
      shot = await tmux.capturePane(info.paneId).catch(() => null);
      const read = shot === null ? null : adapterFor(info.kind).readPane(shot);
      working = afterStop(sub.windowId, info, state, read) === "running";
    }
    // A fresh agent has no stamp to say it waits: its pane is read for whatever it shows (a trust question, an update
    // notice), and nothing drawn yet is an agent still starting, waiting on nothing.
    if (info && (state === "input" || info.fresh || (sub.doubt && state !== "running"))) {
      const ansi = shot !== undefined ? shot : await tmux.capturePane(info.paneId).catch(() => null);
      shot = ansi;
      const read = ansi === null ? null : adapterFor(info.kind).readPane(ansi);
      card = read?.dialog ?? null;
      working ||= read?.working ?? false;
      // A waiting stamp over a pane showing no dialog may be stale: Screen, never a guess. One over an agent plainly at
      // work (a dialog replaces the prompt box, which then reads unrecognised) was just answered: no Screen, Stop instead.
      // One over the prompt box itself, read whole, is stale too (Esc or a plain No ends a turn with no hook): no Screen,
      // the text box, which the server still refuses if a dialog comes up.
      const idle = !!read && !card && !read.unrecognised && !read.field && read.draft !== "unknown";
      if (idle) sub.doubt = false;
      screen = !read || read.unrecognised || !!read.field || (!card && !read.working && !idle);
      if (info.fresh && ansi !== null && unpainted(ansi)) screen = false;
      if (screen) card = null;
    } else if (info && state !== "running" && sub.lookUntil > Date.now()) {
      // Only a dialog read whole counts: a pane caught mid-redraw right after the Enter is no reason for Screen.
      const ansi = shot !== undefined ? shot : await tmux.capturePane(info.paneId).catch(() => null);
      shot = ansi;
      const read = ansi === null ? null : adapterFor(info.kind).readPane(ansi);
      if (read?.dialog) {
        card = read.dialog;
        sub.doubt = true;
      }
    }
    // The card is the conversation's the pane was read with: a tap on it answers that one only.
    const conversation = info ? conversationOf(info) : null;
    const key = `${conversation ?? ""}|${card?.fingerprint ?? ""}|${card?.selected ?? ""}|${screen}|${working}`;
    if (!current(ws, sub)) return;
    if (key !== sub.card) {
      sub.card = key;
      send(ws, { t: "conv-card", windowId: sub.windowId, conversation, card, screen, working });
    }
    await live(ws, sub, working && !card && !screen ? info : null, conversation, shot, news);
  }

  /**
   * What a working agent's own screen shows of its turn, sent when it changed: for the phone to show, never to key
   * on. `info`: the agent, while it works with no dialog up; null sends that there is nothing, once. `shot`: the
   * pane if this look captured it already. `news`: the list just got items, so the block on screen now is told.
   * Its rows go out only while they say more than the list has: a block not told yet, or one whose timer runs.
   */
  async function live(ws: HubSocket, sub: Sub, info: WindowAgentInfo | null, conversation: string | null, shot: string | null | undefined, news: boolean) {
    let now: Live | null = null;
    if (info) {
      const ansi = shot !== undefined ? shot : await tmux.capturePane(info.paneId).catch(() => null);
      // A pane that can't be read says nothing new: what was sent stands.
      if (ansi === null || !current(ws, sub)) return;
      now = adapterFor(info.kind).live(ansi);
    }
    if (!now) sub.told = null;
    else {
      const block = steadyRows(now.rows);
      if (news || sub.told === null) sub.told = block;
      if (block === sub.told && !now.rows.some((r) => ROW_TIMER.test(r))) now = { ...now, rows: [] };
    }
    const key = now ? JSON.stringify(now) : "";
    if (key === (sub.live ?? "")) return;
    sub.live = key;
    send(ws, { t: "conv-live", windowId: sub.windowId, conversation, live: now });
  }

  const sameTab = (sub: Sub, info: WindowAgentInfo | null) =>
    (info?.kind ?? null) === sub.kind && (info ? conversationOf(info) : null) === sub.conversation && transcriptOf(info) === sub.path
    && (info?.paneId ?? null) === sub.pane;

  /** The pane `ws` shows `windowId`'s agent in, or null: a write with no conversation goes to that agent only. */
  const shownPane = (ws: HubSocket, windowId: string): string | null => {
    const sub = subs.get(ws);
    return sub?.windowId === windowId ? sub.pane : null;
  };

  async function tick(ws: HubSocket, sub: Sub) {
    if (sub.busy) return;
    sub.busy = true;
    try {
      const info = await tmux.agentOfWindow(sub.windowId);
      if (!current(ws, sub)) return;
      let news = true;
      if (sameTab(sub, info)) news = await appended(ws, sub, info);
      else await load(ws, sub, info);
      // A Shift+Tab at the desk changes the mode with no row written: looked at again every few seconds.
      if ((news || Date.now() - sub.statusAt > STATUS_AGAIN_MS) && current(ws, sub)) await status(ws, sub);
      if (current(ws, sub)) await card(ws, sub, info, news);
    } catch {
      // A file or pane that vanished mid-read: the next tick reads again.
    } finally {
      sub.busy = false;
    }
  }

  /**
   * The conversation behind `windowId` and its file: the open one's while it
   * is open, so the offsets the socket holds mean that file. Every answer
   * names the conversation it was read for, and the client drops one for a
   * conversation it no longer shows. A tab that can't be looked up has none.
   */
  async function fileOf(ws: HubSocket, windowId: string): Promise<{ conversation: string | null; file: { kind: AgentKind; path: string } | null }> {
    const sub = subs.get(ws);
    if (sub?.windowId === windowId && sub.kind && sub.path) return { conversation: sub.conversation, file: { kind: sub.kind, path: sub.path } };
    const info = await tmux.agentOfWindow(windowId).catch(() => null);
    const path = transcriptOf(info);
    return { conversation: info ? conversationOf(info) : null, file: info && path ? { kind: info.kind, path } : null };
  }

  /** One action at a time per tab, in the order they came: each reads the pane the one before left. */
  const lanes = new Map<string, Promise<unknown>>();
  function inLane<T>(windowId: string, work: () => Promise<T>): Promise<T> {
    const run = (lanes.get(windowId) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => {});
    lanes.set(windowId, tail);
    void tail.then(() => { if (lanes.get(windowId) === tail) lanes.delete(windowId); });
    return run;
  }
  /**
   * Each tab's last answer in each conversation (`windowId|conversation`), by the dialog it was for: a double tap is
   * the same both. Keyed by conversation, so a stale tap for the one before a /clear can't take the real one's place.
   */
  const lastAnswer = new Map<string, { fingerprint: string; at: number }>();

  /** A screen that couldn't be read: answered empty (no token, so no key can follow), and the reason sent to show. */
  function unreadScreen(ws: HubSocket, req: string, e: unknown) {
    send(ws, { t: "conv-screen-result", req, ansi: "", cols: 0, rows: 0, token: "" });
    send(ws, { t: "error", message: errorText(e) });
  }

  /** An action that threw: its request is still answered, and the reason sent to show. */
  function failed(ws: HubSocket, req: string, e: unknown) {
    send(ws, { t: "conv-result", req, ok: false });
    send(ws, { t: "error", message: errorText(e) });
  }

  return {
    /** Shows `windowId`'s conversation on `ws`, in place of any other, then keeps it current. */
    async open(ws: HubSocket, windowId: string) {
      const sub: Sub = { windowId, kind: null, conversation: null, pane: null, path: null, end: null, card: null, live: null, told: null, busy: true, status: null, statusAt: 0, doubt: false, lookUntil: 0, queue: [], queueSent: null };
      subs.set(ws, sub);
      sync();
      try {
        const info = await tmux.agentOfWindow(windowId);
        if (!current(ws, sub)) return;
        await load(ws, sub, info);
        if (current(ws, sub)) await card(ws, sub, info, true);
        if (current(ws, sub)) await status(ws, sub);
      } finally {
        sub.busy = false;
      }
    },

    close(ws: HubSocket) {
      subs.delete(ws);
      sync();
    },

    // A request waits on its answer: one that can't look the tab up or read its file is still answered, with nothing found.
    async more(ws: HubSocket, req: string, windowId: string, before: number) {
      const { conversation, file } = await fileOf(ws, windowId);
      const page = file ? await readPage(file.kind, file.path, { before }).catch(() => null) : null;
      send(ws, { t: "conv-page", req, windowId, conversation, items: page?.items ?? [], start: page?.start ?? 0, end: page?.end ?? 0 });
    },

    async around(ws: HubSocket, req: string, windowId: string, offset: number) {
      const { conversation, file } = await fileOf(ws, windowId);
      const page = file ? await readPage(file.kind, file.path, { around: offset }).catch(() => null) : null;
      send(ws, { t: "conv-page", req, windowId, conversation, items: page?.items ?? [], start: page?.start ?? 0, end: page?.end ?? 0 });
    },

    async search(ws: HubSocket, req: string, windowId: string, query: string, cursor?: number) {
      const { conversation, file } = await fileOf(ws, windowId);
      const r = file ? await searchFile(file.kind, file.path, query, cursor === undefined ? {} : { cursor }).catch(() => null) : null;
      send(ws, { t: "conv-search-result", req, windowId, conversation, hits: r?.hits ?? [], ...(r?.next !== undefined ? { next: r.next } : {}) });
    },

    async links(ws: HubSocket, req: string, windowId: string) {
      const { conversation, file } = await fileOf(ws, windowId);
      const links = file ? await linksIn(file.kind, file.path).catch(() => []) : [];
      send(ws, { t: "conv-links-result", req, windowId, conversation, links });
    },

    /** The folder is the agent's (its pane's): a tab with no agent has none to read. */
    async changes(ws: HubSocket, req: string, windowId: string) {
      const cwd = (await tmux.agentOfWindow(windowId).catch(() => null))?.cwd;
      const r = cwd ? await changesIn(cwd).catch(() => ({ error: "git" as const })) : { error: "no-folder" as const };
      if ("error" in r) return send(ws, { t: "conv-changes-result", req, windowId, root: null, branch: null, files: [], more: 0, error: r.error });
      send(ws, { t: "conv-changes-result", req, windowId, ...r });
    },

    async diff(ws: HubSocket, req: string, windowId: string, path: string) {
      const cwd = (await tmux.agentOfWindow(windowId).catch(() => null))?.cwd;
      const r = cwd ? await diffOf(cwd, path).catch(() => ({ error: "git" as const })) : { error: "no-folder" as const };
      if ("error" in r) return send(ws, { t: "conv-diff-result", req, windowId, path, diff: "", truncated: false, binary: false, error: r.error });
      send(ws, { t: "conv-diff-result", req, windowId, path, ...r });
    },

    /** `replace`: the fingerprint of the desk's draft the user agreed to replace, or null. `attached`: the files that go with the words. */
    async send(ws: HubSocket, req: string, windowId: string, conversation: string | null, text: string, replace: string | null, attached?: Attached) {
      try {
        const pane = shownPane(ws, windowId);
        const r = await inLane(windowId, () => sendText(tmux, windowId, conversation, text, replace, attached, pane));
        doubted(ws, windowId, r);
        const sub = subs.get(ws);
        if (r.ok && sub?.windowId === windowId) sub.lookUntil = Date.now() + LOOK_AFTER_SEND_MS;
        send(ws, { t: "conv-result", req, ...r });
      } catch (e) {
        failed(ws, req, e);
      }
    },

    async answer(ws: HubSocket, req: string, windowId: string, conversation: string | null, fingerprint: string, option: number, text?: string) {
      // Counted from when an answer arrives, not when it is done: a double tap queued behind the first would answer the next
      // dialog. One for another conversation (a card from before a /clear, refused) is no first tap for this one's.
      const slot = `${windowId}|${conversation}`;
      const last = lastAnswer.get(slot);
      if (last?.fingerprint === fingerprint && Date.now() - last.at < ANSWER_AGAIN_MS) {
        return send(ws, { t: "conv-result", req, ok: false, error: "prompt-changed" });
      }
      // Only the last ANSWER_AGAIN_MS matters: older entries (conversations since cleared, tabs since closed) go.
      for (const [k, v] of lastAnswer) if (Date.now() - v.at >= ANSWER_AGAIN_MS) lastAnswer.delete(k);
      lastAnswer.set(slot, { fingerprint, at: Date.now() });
      try {
        const pane = shownPane(ws, windowId);
        const r = await inLane(windowId, () => answer(tmux, windowId, conversation, fingerprint, option, text, pane));
        send(ws, { t: "conv-result", req, ...r });
      } catch (e) {
        failed(ws, req, e);
      }
    },

    /**
     * Has the tab's pane looked at for `ms`, by every socket showing it: after Change account, the resumed Claude may ask
     * whose the conversation is before anything is sent (2.1.341), with no stamp saying it waits.
     */
    lookAt(windowId: string, ms: number) {
      for (const sub of subs.values()) if (sub.windowId === windowId) sub.lookUntil = Date.now() + ms;
    },

    /** Change account's first step, in the tab's lane: its Claude quit as Restart quits it (null: none to quit). */
    quitForMove(windowId: string, stop: string[] | null) {
      return inLane(windowId, () => quitForMove(tmux, windowId, stop));
    },

    /** Claude quit and resumed in its tab; its own pane is watched meanwhile, so a question it asks shows. */
    async restart(ws: HubSocket, req: string, windowId: string, conversation: string | null, stop: string[] | null) {
      try {
        const r = await inLane(windowId, () => restart(tmux, windowId, conversation, stop, shownPane(ws, windowId)));
        doubted(ws, windowId, r);
        send(ws, { t: "conv-result", req, ...r });
      } catch (e) {
        failed(ws, req, e);
      }
    },

    /** Shift+Tab for the tab's Claude, then where it stands with the mode it moved to. */
    async cycleMode(ws: HubSocket, req: string, windowId: string, conversation: string | null) {
      try {
        const r = await inLane(windowId, () => cycleMode(tmux, windowId, conversation, shownPane(ws, windowId)));
        doubted(ws, windowId, r);
        send(ws, { t: "conv-result", req, ...r });
        const sub = subs.get(ws);
        if (r.ok && sub?.windowId === windowId) {
          // The footer redraws a moment after the key.
          await Bun.sleep(250);
          if (current(ws, sub)) await status(ws, sub);
        }
      } catch (e) {
        failed(ws, req, e);
      }
    },

    /** Stop: always answered for `req`, so a refusal can be shown. */
    async interrupt(ws: HubSocket, req: string, windowId: string, conversation: string | null) {
      try {
        const r = await inLane(windowId, () => stop(tmux, windowId, conversation));
        doubted(ws, windowId, r);
        send(ws, { t: "conv-result", req, ...r });
      } catch (e) {
        failed(ws, req, e);
      }
    },

    async screen(ws: HubSocket, req: string, windowId: string) {
      try {
        send(ws, { t: "conv-screen-result", req, ...(await screenNow(tmux, windowId)) });
      } catch (e) {
        unreadScreen(ws, req, e);
      }
    },

    /** A Screen key, pressed only on the screen `token` was read from: answered with the screen after it, refused or not. */
    async key(ws: HubSocket, req: string, windowId: string, token: string, key: GenericKey) {
      try {
        const r = await inLane(windowId, () => pressKey(tmux, windowId, token, key));
        send(ws, { t: "conv-screen-result", req, ...r.screen, ...(r.error ? { error: r.error } : {}) });
      } catch (e) {
        unreadScreen(ws, req, e);
      }
    },

    /** Stops the timer; for the server's own stop. */
    stop() {
      subs.clear();
      sync();
    },
  };
}
