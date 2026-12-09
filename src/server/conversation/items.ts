// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import { basename } from "node:path";
import { toolName } from "../../shared/steps";

/** The handle in a muxnexus room header at the start of `text`, else null. */
export function peerOf(text: string): string | null {
  const m = /^\[muxnexus · [^\]]*? · #\d+ · (?:from @([^\s]+) \([^)]*\) · peer, not the user|from @user · the human, via muxnexus|from muxnexus · the room, not the user)\]/.exec(text);
  if (!m) return null;
  if (m[1]) return m[1];
  return m[0].includes("from @user") ? "user" : "muxnexus";
}

/** The text after a room header line. */
export function afterHeader(text: string): string {
  return text.replace(/^\[muxnexus · [^\n]*\]\n*/, "");
}

export const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Text written for a terminal, without its escapes (colours, links) and other control characters but newlines and tabs. */
export function plain(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]?/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** One line saying what a tool did, starting with a verb in the past tense where it has one (the page counts by it). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function stepSummary(tool: string, input: any): string {
  const file = typeof input?.file_path === "string" ? basename(input.file_path) : "";
  const text = (k: string) => (typeof input?.[k] === "string" ? (input[k] as string).trim() : "");
  switch (tool) {
    case "Bash": {
      const cmd = typeof input?.command === "string" ? input.command : typeof input?.cmd === "string" ? input.cmd : "";
      return cmd ? `Ran ${clip(cmd.split("\n")[0]!, 80)}` : tool;
    }
    case "Edit":
    case "MultiEdit": return file ? `Edited ${file}` : tool;
    case "Write": return file ? `Wrote ${file}` : tool;
    case "Read": return file ? `Read ${file}` : tool;
    case "NotebookEdit": return text("notebook_path") ? `Edited ${basename(text("notebook_path"))}` : tool;
    case "Grep":
    case "Glob": return typeof input?.pattern === "string" ? `Searched ${clip(input.pattern, 80)}` : tool;
    case "WebSearch": return text("query") ? `Searched the web for ${clip(text("query"), 70)}` : tool;
    case "WebFetch": {
      try { return `Fetched ${clip(new URL(text("url")).host + new URL(text("url")).pathname.replace(/\/$/, ""), 70)}`; } catch { return "Fetched a page"; }
    }
    case "Agent":
    case "Task": return text("description") ? `Delegated ${clip(text("description"), 70)}` : "Delegated to an agent";
    case "TaskCreate": return text("subject") ? `Added task ${clip(text("subject"), 70)}` : "Added a task";
    case "TaskUpdate": {
      const id = input?.taskId !== undefined ? ` #${String(input.taskId)}` : "";
      const verb = ({ in_progress: "Started", completed: "Finished", deleted: "Removed" } as Record<string, string>)[text("status")] ?? "Updated";
      return `${verb} task${id}`;
    }
    case "TodoWrite":
    case "update_plan": {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const list: any[] = Array.isArray(input?.todos) ? input.todos : Array.isArray(input?.plan) ? input.plan : [];
      const done = list.filter((t) => t?.status === "completed").length;
      return list.length ? `Updated the plan (${done}/${list.length} done)` : "Updated the plan";
    }
    case "Skill": return text("skill") ? `Used skill ${text("skill")}` : tool;
    case "ToolSearch": return "Loaded tools";
    case "AskUserQuestion": {
      const q = Array.isArray(input?.questions) && typeof input.questions[0]?.question === "string" ? input.questions[0].question : "";
      return q ? `Asked ${clip(q, 70)}` : "Asked a question";
    }
    case "SendMessage": return text("to") ? `Messaged ${clip(text("to"), 40)}` : "Sent a message";
    case "SendUserFile": {
      const files = Array.isArray(input?.files) ? input.files.filter((f: unknown) => typeof f === "string").map((f: string) => basename(f)) : [];
      return files.length ? `Sent ${clip(files.join(", "), 70)}` : "Sent a file";
    }
    // Codex's own tools, by the names its rollout gives them.
    case "spawn_agent": return text("task_name") ? `Delegated ${clip(text("task_name"), 60)}` : "Delegated to an agent";
    case "send_message": return text("target") ? `Messaged ${clip(text("target"), 40)}` : "Sent a message";
    case "wait": return "Waited for a script";
    case "list_agents": return "Listed agents";
    case "view_image": return text("path") ? `Viewed ${basename(text("path"))}` : "Viewed an image";
    default: return toolName(tool);
  }
}

/**
 * What the agent said a step is for, in its own words, where it said: a command's `description`, an agent's task.
 * The page shows it in place of the line; the line is still what is counted and searched.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function stepDetail(tool: string, input: any): string | undefined {
  const d = typeof input?.description === "string" ? input.description.trim() : "";
  if (!d) return undefined;
  if (tool === "Bash") return clip(d.split("\n")[0]!, 120);
  if (tool === "Agent" || tool === "Task") return clip(`Agent: ${d.split("\n")[0]!}`, 120);
  return undefined;
}

/** A tool result's text, whether a string or a list of text blocks. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : "")).join("");
}

/** The raw input, shown when a step is opened. */
export function inputText(input: unknown): string {
  if (typeof input === "string") return input;
  try { return JSON.stringify(input ?? {}, null, 2); } catch { return ""; }
}

/** A stable short id for rows that carry none. */
export function hashId(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
