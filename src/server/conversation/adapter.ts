// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import type { AgentKind } from "../../shared/chat";
import type { Card, ConvItem, Live, StepResult } from "../../shared/conversation";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import type { PaneLine, PaneRead } from "./pane";

/** What answering takes: keys, optionally the user's text pasted then Enter, optionally a follow-up message once the pane is idle again. */
/** `paste-then-up`: the field is left with Up once its words show (a multi-select question's: Enter would untick it). */
export interface KeyPlan { keys: string[]; text?: "paste-then-enter" | "paste-then-up"; followUp?: boolean }

export interface ConvAdapter {
  kind: AgentKind;
  /** One parsed JSONL row in, zero or more items out. */
  rowItems(row: unknown): (ConvItem | StepResult)[];
  /** A `capture-pane -p -e` of the agent's window: its dialog, draft and working state. Fails closed. */
  readPane(ansi: string): PaneRead;
  /**
   * What a working agent's screen shows of its work, for the phone to show and nothing else: null when it is not
   * working or the screen is not its prompt (a dialog). Fails soft: a layout not known costs detail, never a guess
   * that matters, since nothing is keyed on it.
   */
  live(ansi: string): Live | null;
  /** The keys that choose `option` on `card`, a card just read from the pane; null when the card offers no such choice. */
  keysFor(card: Card, option: number, hasText: boolean): KeyPlan | null;
  /** The keys that empty the prompt. Sent only to an idle prompt that holds text. */
  clearDraft: string[];
  /**
   * Whether the prompt `read` shows holds `words`, just pasted into it, then `images` images pasted after them as
   * paths, and nothing else (`shows`). False when that can't be told: Enter would send whatever the prompt holds.
   */
  owns(read: PaneRead, words: string, images?: number): boolean;
  /**
   * Whether `shown`, what a prompt or a dialog's field holds as drawn, is `words` and nothing else: the same text,
   * wrapping, indentation and the prompt glyphs aside, or the agent's own placeholder for a paste of their size;
   * then exactly `images` image tokens (`beforeImages`). `words` empty with images: the tokens alone.
   */
  shows(shown: string, words: string, images?: number): boolean;
  /**
   * The screen's rows as a Screen key's token sees them (`rowKey`: text and attributes), with what the agent
   * redraws on its own, unasked, made steady: a timer's redraw is no change while anything else is.
   */
  steady(lines: PaneLine[]): string[];
}

const ADAPTERS: Record<AgentKind, ConvAdapter> = { claude: claudeAdapter, codex: codexAdapter };

export function adapterFor(kind: AgentKind): ConvAdapter {
  return ADAPTERS[kind];
}
