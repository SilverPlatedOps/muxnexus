// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import type { ConvItem } from "../shared/conversation";
import type { AgentInfo, AgentState, SessionInfo, WindowInfo } from "../shared/protocol";
import { isArchived } from "../client/groups";
import { crumbParts, sessionLabel, tabLabel } from "../client/labels";
import type { PushMessage } from "./push";

/**
 * What is worth a notification, read from the agents' states each look: an agent that starts waiting on the user,
 * and one that ends a turn long enough to have been left alone. Nothing for what the states already were when the
 * watch started, nothing for an archived workspace, and nothing while the user is at a screen showing muxnexus.
 */

/** A turn shorter than this was watched, or not worth a buzz. */
export const LONG_TURN_MS = 30_000;
const BODY = 180;

export interface WatchDeps {
  sessions(): Promise<SessionInfo[]>;
  /** The newest items of a tab's conversation, for what the note says. */
  items(windowId: string): Promise<ConvItem[]>;
  /** Someone is using muxnexus right now, on a screen that shows it. */
  present(): boolean;
  send(m: PushMessage): Promise<void>;
  now?(): number;
}

/** Markdown read as plain words, on one line, clipped. */
export function plainLine(text: string, max = BODY): string {
  const s = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|>\s?|\d+\.\s+)/gm, "")
    .replace(/(\*\*|__|\*|_|~~)(\S(?:[\s\S]*?\S)?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** What the agent waits on, as its conversation shows it: the question it asked, or the step it wants to take. */
export function waitingOn(items: readonly ConvItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "step" && !it.result) {
      if (it.tool === "AskUserQuestion") {
        try {
          const q = (JSON.parse(it.input) as { questions?: { question?: unknown }[] }).questions?.[0]?.question;
          if (typeof q === "string") return plainLine(q);
        } catch { /* fall through */ }
      }
      if (it.tool === "ExitPlanMode") return "Wants to go ahead with its plan";
      return plainLine(`Wants to: ${it.detail ?? it.summary}`);
    }
    if (it.kind === "agent") return plainLine(it.text);
    if (it.kind === "you") return null;
  }
  return null;
}

/** The agent's last words in the turn that just ended. */
export function lastReply(items: readonly ConvItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "agent") return plainLine(it.text);
    if (it.kind === "you") return null;
  }
  return null;
}

function turnMs(agent: AgentInfo, runningSince: number | undefined, now: number): number | null {
  const start = agent.turnStartedAt ? Date.parse(agent.turnStartedAt) : runningSince;
  if (start === undefined || Number.isNaN(start)) return null;
  const end = agent.turnEndedAt ? Date.parse(agent.turnEndedAt) : now;
  return Number.isNaN(end) ? null : end - start;
}

export function createAgentWatch(deps: WatchDeps) {
  const seen = new Map<string, AgentState>();
  /** When a turn was first seen running, for a stamp that carries no start. */
  const runningSince = new Map<string, number>();
  let primed = false;

  const name = (s: SessionInfo, w: WindowInfo) => {
    const workspace = crumbParts(sessionLabel(s)).name;
    // A workspace of one agent is named by itself; of several, which tab.
    return s.windows.filter((x) => x.agent).length > 1 ? `${workspace} › ${tabLabel(w)}` : workspace;
  };
  const url = (s: SessionInfo, w: WindowInfo) => `/?open=${encodeURIComponent(s.name)}&tab=${encodeURIComponent(w.id)}`;

  /** One look: the notes its changes call for, sent unless someone is at a screen. Returns what it sent. */
  async function check(): Promise<PushMessage[]> {
    const now = deps.now?.() ?? Date.now();
    const sessions = await deps.sessions();
    const due: { s: SessionInfo; w: WindowInfo; what: "input" | "done" }[] = [];
    const live = new Set<string>();
    for (const s of sessions) {
      const archived = isArchived(s, sessionLabel(s));
      for (const w of s.windows) {
        const state = w.agent?.state;
        if (!state) continue;
        live.add(w.id);
        const was = seen.get(w.id);
        seen.set(w.id, state);
        if (state === "running" && was !== "running") runningSince.set(w.id, now);
        if (!primed || archived || state === was) continue;
        if (state === "input") due.push({ s, w, what: "input" });
        else if (state === "done" && was === "running") {
          const took = turnMs(w.agent!, runningSince.get(w.id), now);
          if (took !== null && took >= LONG_TURN_MS) due.push({ s, w, what: "done" });
        }
      }
    }
    for (const id of [...seen.keys()]) if (!live.has(id)) seen.delete(id);
    for (const id of [...runningSince.keys()]) if (seen.get(id) !== "running") runningSince.delete(id);
    primed = true;
    if (due.length === 0 || deps.present()) return [];
    const notes = await Promise.all(due.map(async ({ s, w, what }): Promise<PushMessage> => {
      const items = await deps.items(w.id).catch(() => [] as ConvItem[]);
      const said = what === "input" ? waitingOn(items) : lastReply(items);
      return {
        title: `${name(s, w)} ${what === "input" ? "needs you" : "finished"}`,
        body: said ?? (what === "input" ? "Waiting for your answer" : "Its turn is over"),
        tag: w.id,
        url: url(s, w),
      };
    }));
    for (const n of notes) await deps.send(n);
    return notes;
  }
  /** Forget what was seen: the next look only learns the states again, as the first did. */
  check.reset = () => {
    seen.clear();
    runningSince.clear();
    primed = false;
  };
  return check;
}
