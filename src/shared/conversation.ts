// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

/**
 * What the phone's conversation view shows: a transcript boiled down to a few
 * kinds of item. Thinking is never one of them.
 */

export type ConvItem =
  /** `images`: how many went with a message queued mid-turn, which keeps them in itself rather than by path. */
  | { id: string; kind: "you"; at: string; text: string; queued?: boolean; images?: number }
  | { id: string; kind: "peer"; at: string; text: string; from: string }
  | { id: string; kind: "agent"; at: string; text: string }
  /** `detail`: what the agent said the step is for, in its own words (a command's description), shown in place of `summary`. */
  | { id: string; kind: "step"; at: string; tool: string; summary: string; detail?: string; input: string; result?: { ok: boolean; output: string; at: string } }
  | { id: string; kind: "notice"; at: string; text: string }
  /** Images the user sent, by the paths the agent read them from: shown under their message. */
  | { id: string; kind: "images"; at: string; paths: string[] };

/** A later sighting of a step's result, merged by id. */
export interface StepResult {
  id: string;
  kind: "step-result";
  ok: boolean;
  output: string;
  at: string;
}

/** One choice in a dialog, numbered as the agent's screen numbers it. */
export interface CardOption {
  index: number;
  label: string;
  /** What the agent says about it, under its label (a question's answers): plain text. */
  description?: string;
  /** Changes more than this one prompt (a lasting rule, a mode switch): offered, but not as the main button. */
  secondary?: boolean;
  /** Choosing it asks for the user's words ("No, and tell Claude what to do differently"). */
  takesText?: boolean;
  /** A multi-select question's row: whether it is ticked. Choosing it ticks or unticks it. */
  checked?: boolean;
}

/** A dialog the agent is waiting on, read from its pane. */
export interface Card {
  /**
   * `trust`: the agent's first screen in a folder not trusted yet, before it runs anything (its hooks included).
   * `exit`: Claude asked to exit (`/exit`) with background work running, which exiting stops.
   * `account`: Claude resumed under another login asks whether to copy the conversation to it (and confirms: the
   * history and the files Claude read go with it), change login, or exit.
   */
  kind: "permission" | "plan" | "question" | "approval" | "trust" | "exit" | "account";
  title: string;
  /** What the agent says the request does, in its words (a Bash permission's description): plain text. */
  description?: string;
  detail?: string;
  options: CardOption[];
  /** Of the dialog as read; an answer is refused once the pane no longer matches it. */
  fingerprint: string;
  /** Which of several questions is on screen. */
  question?: { at: number; of: number };
  /** A question that takes any number of answers: its rows tick, and option 0 (Next, or Submit on the last) moves on. */
  multiSelect?: true;
  /** The option the agent's screen highlights, where a move to another row starts. Not part of the fingerprint. */
  selected?: number;
}

/**
 * What an agent at work shows on its own screen, read to be looked at and nothing else (no key is ever sent on
 * it): whether it is thinking, its own count of the turn's seconds and of the tokens written (as drawn: `240`,
 * `1.2k`), and the last few rows of what it is drawing now, wraps joined. Any of it may be missing.
 */
/** A message waiting in the agent's queue, typed while it worked: its words, image tokens and all, and how many images. */
export interface QueuedMessage { text: string; images: number }

export interface Live {
  phase: "thinking" | "working";
  elapsed?: number;
  tokens?: string;
  rows: string[];
}

/**
 * `working`: the desk's draft can't be cleared while the agent works (the key that clears it would interrupt).
 * `unsent`: the words were pasted, but Enter wasn't pressed: the screen changed, or the prompt never showed them, so
 * they may be waiting in the desk's prompt. `attachment`: a file attached is no longer on the server.
 */
export type ConvError = "another-conversation" | "prompt-changed" | "waiting" | "no-agent" | "working" | "unsent" | "attachment"
  /**
   * Restart: words in the prompt at the desk; work that exiting would stop (`work` names it); Claude not back;
   * Claude started with options Restart can't repeat.
   */
  | "draft" | "background" | "not-restarted" | "options"
  /** Change account: Claude didn't quit, so nothing was resumed. */
  | "not-quit";
export type GenericKey = "1" | "2" | "3" | "4" | "5" | "Enter" | "Escape" | "Up" | "Down" | "Tab";

/**
 * A file in the uncommitted changes of the folder a tab's agent works in (the Changes sheet), against the last
 * commit. `untracked`: new and not added to git yet. A count is null when it is not known (an untracked file too
 * large to count); a binary file has none.
 */
export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted" | "untracked";
  added: number | null;
  removed: number | null;
  binary: boolean;
}
export type ChangesError = "no-folder" | "not-git" | "git" | "gone";

/** One entry of the agent's own to-do list (Claude's tasks or TodoWrite, Codex's update_plan). */
export interface PlanItem { text: string; status: "pending" | "in_progress" | "completed" }

/** A quota the agent's own transcript reports (Codex's rate limits): how much of a window is spent. */
export interface ConvLimit { minutes: number; used: number; resetsAt?: number }

/**
 * What the conversation runs on and where it stands, as its transcript last said: the model and effort that ran
 * (never what was asked for), how much of the model's window the last request filled, and the agent's plan.
 */
export interface ConvStatus {
  model?: string;
  effort?: string;
  /** Tokens the last request sent, the conversation's size as the model saw it. */
  context?: number;
  /** The model's window in tokens, where the transcript says (Codex). */
  window?: number;
  plan?: PlanItem[];
  limits?: ConvLimit[];
  /** Claude's permission mode, from its screen: `default`, `accept edits`, `plan mode`, `auto mode`… */
  mode?: string;
  /** Claude says an update is installed and waits for a restart to run it (`Restart to update`). */
  update?: true;
}

