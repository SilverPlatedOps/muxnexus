// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import type { ConversationInfo, UsageSource, WindowInfo } from "../shared/protocol";
import { bar, formatReset, kindLabel, windowTone } from "./usage";

/**
 * "Move to...": carry the conversation a tab holds to another account.
 *
 * The modal asks where to, with each account's quota beside it, because the answer
 * depends on the cost of the move. A resume
 * re-reads the whole transcript once on arrival, so moving a large conversation
 * to an account that is nearly spent defeats the move; the quota bars sit beside
 * the targets so that is visible before the click rather than after it.
 *
 * Only Resume is built, so the modal asks only where to: a Hand off card (summarise,
 * carry a file, start fresh) stood beside it, disabled, and was one more thing to
 * read on every move. It comes back when it is built.
 */

export interface MoveActions {
  moveTo(windowId: string, profile: string): void;
}

/** A target account, as the modal lists it. */
export interface Target {
  label: string;
  /** Percent of the short window spent, when the account reports one. */
  percent?: number;
  resetsAt?: string;
  tone?: string;
  /** This is the account the conversation is already on. */
  here: boolean;
}

const SHORT = "5h";

/**
 * The quota panel's own rows, reduced to what the picker needs. Sources the
 * panel shows but that are not Claude profiles (a foreign CLI reporting usage)
 * are left out: resuming a Claude transcript on one is not a thing that exists.
 */
export function targets(sources: readonly UsageSource[], profiles: readonly string[], on?: string): Target[] {
  return profiles.map((label) => {
    const src = sources.find((s) => s.label === label);
    // Found through the short-window label rather than a key: providers name it
    // differently (`session`, `5h`), as the quota panel already handles.
    const w = src?.windows.find((x) => kindLabel(x.kind) === SHORT) ?? src?.windows[0];
    return {
      label,
      ...(w ? { percent: w.percent, tone: windowTone(w) } : {}),
      ...(w?.resetsAt ? { resetsAt: w.resetsAt } : {}),
      here: label === on,
    };
  });
}

/**
 * Which target the modal lands on: the first account that is neither the one we
 * are already on nor out of room. Falling back to the first other account means
 * the keyboard default is never "nowhere" when every account is spent.
 */
export function defaultTarget(list: readonly Target[]): string | null {
  const others = list.filter((t) => !t.here);
  return (others.find((t) => (t.percent ?? 0) < 100) ?? others[0])?.label ?? null;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Bytes as the transcript's weight. Honest where a token count would be a guess. */
export function weigh(bytes: number | undefined): string | null {
  if (!bytes || bytes <= 0) return null;
  const mb = bytes / 1_000_000;
  return mb >= 1 ? `${mb.toFixed(mb >= 10 ? 0 : 1)} MB transcript` : `${Math.round(bytes / 1000)} KB transcript`;
}

export function openMove(
  host: HTMLElement,
  w: WindowInfo,
  conversation: ConversationInfo,
  list: readonly Target[],
  actions: MoveActions,
  now: number,
  bytes?: number,
): void {
  // "done" is the hook's word for idle. Running or waiting-on-input means a turn
  // is under way and the keyboard belongs to the agent.
  const busy = w.agent !== undefined && w.agent.state !== "done";
  const back = el("div", "modal-back");
  const box = el("div", "move");

  const head = el("div", "move-head");
  head.append(el("span", "move-title", `Change account: ${w.customName ?? w.label ?? w.name}`));
  const weight = weigh(bytes);
  head.append(el("span", "move-sub", [w.agent?.profile ? `on ${w.agent.profile}` : null, weight]
    .filter(Boolean).join(" · ")));
  // Every dialog closes the same three ways: ✕, Esc, a click outside.
  const x = el("button", "icon-btn move-close", "✕");
  (x as HTMLButtonElement).type = "button";
  x.setAttribute("aria-label", "Close");
  x.onclick = () => close();
  head.append(x);
  box.append(head);

  box.append(el("div", "move-cap", "RESUME ON"));
  const pick = defaultTarget(list);
  for (const t of list) {
    const row = el("div", `urow${t.here ? " off" : ""}${t.label === pick ? " pick" : ""}`);
    row.append(el("span", "ucaret", t.label === pick ? "▸" : ""));
    row.append(el("span", "uname", t.label));
    if (t.percent === undefined) {
      row.append(el("span", "ustat", "no quota reported"));
    } else {
      row.append(el("span", "ukind", SHORT));
      const b = bar(t.percent);
      const meter = el("span", "umeter");
      meter.append(el("span", `ufill${t.tone ? " " + t.tone : ""}`, b.fill));
      meter.append(el("span", "utrack", b.track));
      row.append(meter);
      row.append(el("span", "upct", `${Math.round(t.percent)}%`));
      row.append(el("span", "ureset", formatReset(t.resetsAt, now)));
    }
    if (t.here) row.append(el("span", "ustat", "here"));
    if (!t.here && !busy) {
      row.onclick = () => { close(); actions.moveTo(w.id, t.label); };
    }
    if (busy) row.classList.add("off");
    box.append(row);
  }

  // Said once, plainly: the transcript is read by the account it moves to, and
  // the conversation it started in keeps its own copy.
  // A busy tab's rows are greyed out, and this is the only place that says why.
  box.append(el("div", "move-foot", busy
    ? "The agent here is mid-turn. Let it finish or interrupt it, then move it."
    : "Quits the agent here and resumes the conversation in this tab on the account you pick. The original stays put."));

  back.append(box);
  const close = () => { back.remove(); document.removeEventListener("keydown", keys); };
  back.onclick = (e) => { if (e.target === back) close(); };
  // Esc closes; ⌘↵ takes the marked target, as clicking it would.
  function keys(e: KeyboardEvent) {
    if (e.key === "Escape") close();
    else if (e.key === "Enter" && e.metaKey && pick && !busy && list.some((t) => t.label === pick && !t.here)) {
      e.preventDefault();
      close();
      actions.moveTo(w.id, pick);
    }
  }
  document.addEventListener("keydown", keys);
  host.append(back);
}

/**
 * Changing the account quits Claude, and that stops the background work it runs: named as Claude named it, and stopped
 * only on the user's word (the move is asked again with the work they saw). Restart's same question, for the move.
 */
export function openStopFirst(host: HTMLElement, name: string, profile: string, work: readonly string[], yes: () => void): void {
  const back = el("div", "modal-back");
  const box = el("div", "move");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Background work is running");
  const head = el("div", "move-head");
  head.append(el("span", "move-title", "Background work is running"), el("span", "move-sub", `${name} → ${profile}`));
  const x = el("button", "icon-btn move-close", "✕");
  (x as HTMLButtonElement).type = "button";
  x.setAttribute("aria-label", "Close");
  x.onclick = () => close();
  head.append(x);
  const list = el("ul", "conv-restart-work");
  for (const w of work) list.append(el("li", undefined, w));
  const foot = el("div", "na-foot");
  const no = el("button", "chat-btn", "Cancel");
  (no as HTMLButtonElement).type = "button";
  no.onclick = () => close();
  const go = el("button", "chat-btn pri", "Stop it and change account");
  (go as HTMLButtonElement).type = "button";
  go.onclick = () => { close(); yes(); };
  foot.append(no, go);
  box.append(head, el("div", "move-foot", "Changing the account quits Claude, and that stops this work:"), list, foot);
  back.append(box);
  const close = () => { back.remove(); document.removeEventListener("keydown", keys); };
  back.onclick = (e) => { if (e.target === back) close(); };
  function keys(e: KeyboardEvent) { if (e.key === "Escape") close(); }
  document.addEventListener("keydown", keys);
  host.append(back);
  (no as HTMLButtonElement).focus();
}
