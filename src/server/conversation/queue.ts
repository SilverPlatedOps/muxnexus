// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import type { QueuedMessage } from "../../shared/conversation";
import type { QueueOp } from "./adapter";
import { peerOf } from "./items";

/** The queue after `ops`, in order: one taken that isn't there (added before the rows read) changes nothing. */
export function foldQueue(queue: string[], ops: QueueOp[]): string[] {
  let out = queue;
  for (const o of ops) {
    if (o.op === "add") out = [...out, o.text];
    else if (o.op === "take") out = out.slice(1);
    else {
      const i = out.indexOf(o.text);
      if (i >= 0) out = [...out.slice(0, i), ...out.slice(i + 1)];
    }
  }
  return out;
}

/** What the harness itself queues, as a tag of its own: a background task's report, a command's output. */
const HARNESS = /^<(?:task-notification|agent-message|local-command-[a-z-]+|command-[a-z-]+|bash-[a-z-]+)>/u;

/**
 * The queue as the phone shows it: the user's own messages. What the harness queues (a task's report, as
 * `<task-notification>`) and a peer's message from a room are not the user's words, and come in as their own items.
 */
export function queuedShown(queue: string[]): QueuedMessage[] {
  return queue
    .filter((text) => !HARNESS.test(text.trimStart()) && peerOf(text) === null)
    .map((text) => ({ text, images: (text.match(/\[Image #\d+\]/gu) ?? []).length }));
}
