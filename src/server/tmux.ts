// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import { closeSync, constants, existsSync, openSync, writeSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { AgentInfo, AgentSource, AgentState, ConversationInfo, SessionInfo } from "../shared/protocol";
import { FirstSeen, parseTurn, parseWait, resolveTiming, type Timing } from "./timing";
import { profileLabel } from "./usage";

/**
 * The swaps that rearrange `positions` into `wanted`, as pairs of window
 * indices. tmux refuses `move-window` onto an occupied index ("index in use"),
 * so reordering is done with `swap-window`; selection sort reaches any order in
 * at most n-1 swaps and every intermediate state is a valid arrangement.
 *
 * `positions` are the live window indices, ascending; they may have gaps. Any
 * entry of `wanted` that no longer exists is skipped -- a window can be killed
 * between the browser sending an order and the server applying it.
 */
export function swapPlan(positions: readonly number[], wanted: readonly number[]): [number, number][] {
  const at = [...positions];
  const plan: [number, number][] = [];
  let k = 0;
  for (const target of wanted) {
    if (k >= at.length) break;
    const j = at.indexOf(target, k);
    if (j === -1) continue; // gone since the client last looked
    if (j !== k) {
      plan.push([positions[k], positions[j]]);
      [at[k], at[j]] = [at[j], at[k]];
    }
    k++;
  }
  return plan;
}

/**
 * Sidebar order: `@muxnexus_order` when muxnexus has been told where a session
 * goes, then everything else by name. tmux has no session ordering of its own --
 * `list-sessions` sorts by name -- so a session created outside muxnexus has no
 * stamp, and belongs at the end rather than interleaved by an unrelated name.
 */
export function orderSessions<T extends { name: string; order?: number }>(sessions: readonly T[]): T[] {
  const rank = (s: T) => (s.order === undefined ? Number.MAX_SAFE_INTEGER : s.order);
  return [...sessions].sort((a, b) => {
    const d = rank(a) - rank(b);
    if (d !== 0) return d;
    if (a.order === undefined && b.order === undefined) return a.name.localeCompare(b.name);
    return 0; // equal stamps keep their incoming order
  });
}

/** The agent behind a window, as chat delivery needs it (`Tmux.agentOfWindow`). */
export interface WindowAgentInfo {
  paneId: string;
  kind: "claude" | "codex";
  /** The agent process, from the stamp. Absent for a daemon-run Codex tab. */
  pid?: number;
  configDir?: string;
  /** The stamp's own state, before the server's staleness guards. */
  state?: AgentState;
  /** When the stamp's state was set, in epoch seconds. */
  since?: number;
  cwd?: string;
  /** Codex: the thread `codex queue` addresses, and its rollout. */
  thread?: { id: string; path?: string };
  /** Claude: the conversation and its transcript. */
  conversation?: ConversationInfo;
  /** A Codex tab without `--no-daemon`: no stamp, unreachable by a chat. */
  daemon?: boolean;
  /** A `--no-daemon` Codex tab that hasn't started a conversation, so has no stamp or thread yet. */
  fresh?: boolean;
  /** The tmux server, as `<pid>-<start time>`: a window id means nothing under another. */
  server?: string;
}

const WINDOW_AGENT_FORMAT = "#{pane_id}\t#{pane_current_command}\t#{pane_current_path}\t#{@muxnexus_thread}\t#{@muxnexus_session}\t#{@muxnexus_agent}\t#{pane_pid}\t#{pid}-#{start_time}";

/**
 * A window's agent from its `list-panes` rows (`WINDOW_AGENT_FORMAT`): the
 * first stamped pane, or -- with none -- a pane running codex, which is a Codex
 * tab in the shared daemon. Its hooks never stamp, and a chat can't reach it.
 */
export function parseWindowAgent(rows: readonly string[], codexArgs: Readonly<Record<string, string>> = {}): WindowAgentInfo | null {
  let daemon: WindowAgentInfo | null = null;
  for (const row of rows) {
    const [paneId, command, cwd, thread, session, raw, , server] = row.split("\t");
    const stamp = parseStamp(raw ?? "");
    if (!stamp) {
      if (/(^|\/)codex$/i.test(command ?? "")) {
        // `--no-daemon` with no stamp: Codex stamps on its first turn, not at launch.
        const fresh = /(^|\s)--no-daemon(\s|$)/.test(codexArgs[paneId!] ?? "");
        daemon ??= { paneId: paneId!, kind: "codex", ...(fresh ? { fresh: true } : { daemon: true }), ...(cwd ? { cwd } : {}), ...(server ? { server } : {}) };
      }
      continue;
    }
    const kind = stamp.configDir && /\/\.codex[^/]*$/.test(stamp.configDir) ? "codex" : "claude";
    const t = /^(\S+)(?:\s+(.+))?$/.exec((thread ?? "").trim());
    const conversation = kind === "claude" ? parseSession(session ?? "") : null;
    return {
      paneId: paneId!,
      kind,
      pid: stamp.pid,
      state: stamp.state,
      since: stamp.since,
      ...(cwd ? { cwd } : {}),
      ...(stamp.configDir ? { configDir: stamp.configDir } : {}),
      ...(kind === "codex" && t ? { thread: { id: t[1]!, ...(t[2] ? { path: t[2] } : {}) } } : {}),
      ...(conversation ? { conversation } : {}),
      ...(server ? { server } : {}),
    };
  }
  return daemon;
}

/** The command line of the codex process at or under `root`, or "". One `ps`. */
async function codexArgsUnder(root: number): Promise<string> {
  if (!Number.isInteger(root) || root <= 0) return "";
  const p = Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,args="], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  const procs = out.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }));
  const seen = new Set<number>([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) if (!seen.has(p.pid) && seen.has(p.ppid)) { seen.add(p.pid); grew = true; }
  }
  return procs.find((p) => seen.has(p.pid) && /(^|\/)codex(\s|$)/.test(p.args))?.args ?? "";
}

/** A shell, as tmux names a pane's command: a login shell's leading dash allowed. */
const SHELL = /^-?(?:ba|z|fi|da|k|tc|c)?sh$/;

/** Every mouse mode and encoding switched off: what a program that asked for the mouse writes on its way out. */
export const MOUSE_OFF = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l";

/** A process, its group, and its terminal's foreground group (-1 with none), as `ps` gives them. */
export interface ProcessGroup { pid: number; pgid: number; tpgid: number }

/**
 * Whether a pane's own shell (`pid`, its root process) is back at its prompt: its group holds the terminal and
 * nothing else is in that group. A program the shell runs is a job with a group of its own, and a script running
 * one keeps it in the script's group, so neither reads as a prompt.
 */
export function shellAtPrompt(pid: number, procs: readonly ProcessGroup[]): boolean {
  const root = procs.find((p) => p.pid === pid);
  return root !== undefined && root.pgid === pid && root.tpgid === pid && !procs.some((p) => p.pid !== pid && p.pgid === pid);
}

/** Every process's group and foreground group, one `ps`; empty if it fails. */
async function processGroups(): Promise<ProcessGroup[]> {
  const p = Bun.spawn(["ps", "-A", "-o", "pid=,pgid=,tpgid="], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return out.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s*$/.exec(l)).filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), pgid: Number(m[2]), tpgid: Number(m[3]) }));
}

/**
 * Write to a pane's terminal as its program would, so tmux reads it as output: never as this process's
 * controlling terminal, and never waiting on a full one. False when it could not.
 */
function writeTerminal(tty: string, data: string): boolean {
  try {
    const fd = openSync(tty, constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK);
    try { writeSync(fd, data); } finally { closeSync(fd); }
    return true;
  } catch {
    return false;
  }
}

/** A pane's root process (`#{pane_pid}`), and the window it belongs to. */
export interface PaneRoot {
  windowId: string;
  paneId: string;
  pid: number;
  /** The tmux server it was read from, as `listState` names it: window ids mean nothing under another. */
  server: string;
}

/**
 * A window's `@muxnexus_agent` stamp: `"<state> <epoch> <pid> [<config dir>]"`,
 * written by the Claude Code hook. The config dir is the rest of the line, since
 * a path may hold spaces, and is absent from stamps written before it was added.
 * Anything else is no stamp at all rather than a guess -- the option is a string
 * tmux will hand back whatever is in it.
 */
export interface Stamp {
  state: AgentState;
  /** Unix seconds: when the pane entered this state. */
  since: number;
  /** The agent process, so a stamp outliving its process can be dropped. */
  pid: number;
  /** The agent's `CLAUDE_CONFIG_DIR`: which account, and so which quota, it spends. */
  configDir?: string;
}

export function parseStamp(raw: string): Stamp | null {
  const m = /^(\S+)\s+(\S+)\s+(\S+)(?:\s+(.+))?$/.exec(raw.trim());
  if (!m) return null;
  const [, state, since, pid, configDir] = m;
  if (state !== "input" && state !== "running" && state !== "done") return null;
  const at = Number(since);
  const process = Number(pid);
  if (!Number.isInteger(at) || !Number.isInteger(process) || process <= 0) return null;
  return { state, since: at, pid: process, ...(configDir ? { configDir } : {}) };
}

/**
 * A window's `@muxnexus_session` stamp: `"<session id> <transcript path>"`. The
 * path is the rest of the line, since it may hold spaces. Unlike the agent
 * stamp this one is never cleared, so it is parsed on its own and survives the
 * agent exiting -- which is the case the switcher exists for.
 */
export function parseSession(raw: string): ConversationInfo | null {
  const m = /^(\S+)\s+(.+)$/.exec(raw.trim());
  if (!m) return null;
  const [, sessionId, transcriptPath] = m;
  return { sessionId, transcriptPath };
}

/**
 * Every conversation id a window answers to: the one it holds, and -- for a
 * fork made by a move -- the one the fork was made from, named by its
 * transcript's file. A note is matched to a window by any of them.
 */
export function conversationIds(session: ConversationInfo | null, from: ConversationInfo | null): string[] {
  const fileId = (p: string) => p.split("/").pop()?.replace(/\.jsonl$/, "") ?? "";
  const ids = [session?.sessionId, from?.sessionId, from ? fileId(from.transcriptPath) : ""];
  return [...new Set(ids.filter((x): x is string => !!x))];
}

/**
 * The transcript to resume a tab's conversation from.
 *
 * Normally the stamped one. But a fork's file is written on its first message,
 * not at startup, so a tab moved and then moved again before anyone typed in it
 * is stamped with a path that does not exist yet. `from` is the pane's record of
 * what its current fork was made from (`@muxnexus_from`, same shape as the
 * session stamp) and stands in -- only for the session it was recorded for, since
 * the pane may have held other conversations since.
 */
export function resolveTranscript(
  conversation: ConversationInfo,
  from: ConversationInfo | null,
  exists: (path: string) => boolean,
): string | null {
  if (exists(conversation.transcriptPath)) return conversation.transcriptPath;
  if (from?.sessionId === conversation.sessionId && exists(from.transcriptPath)) return from.transcriptPath;
  return null;
}

/**
 * POSIX single-quoting: everything is literal inside single quotes, and an
 * embedded quote closes, escapes and reopens. Transcript paths hold the project
 * directory's name, which on this machine is a path with its separators turned
 * into dashes -- but a quote or a space in a repo name would otherwise end the
 * argument early and resume the wrong thing.
 */
export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** Attention first: a window wanting the human outranks one merely working. */
const RANK: Record<AgentState, number> = { input: 0, running: 1, done: 2 };

export function worstState(states: readonly AgentState[]): AgentState | undefined {
  let worst: AgentState | undefined;
  for (const s of states) if (worst === undefined || RANK[s] < RANK[worst]) worst = s;
  return worst;
}

/** A `running` stamp this long without the window redrawing is not running. */
export const STALE_SECONDS = 10;

/**
 * The state to believe, given a stamp and the window's last activity.
 *
 * Two known ways a stamp lies. A killed agent never fires `SessionEnd`, so its
 * stamp would sit there forever: a dead pid is no stamp. And `Stop` does not
 * fire when the user interrupts a turn, so `running` would stick: a running
 * Claude redraws several times a second, so a `running` window that has not
 * moved in STALE_SECONDS is reported as done. That guard is blind to a status
 * line with a `refreshInterval`, which redraws an idle pane for ever, and
 * `Notification[idle_prompt]` never follows an interrupt -- `interruptedAfter`
 * is the answer that holds.
 */
export function guardStamp(
  stamp: Stamp,
  activity: number,
  now: number,
  alive: (pid: number) => boolean,
): AgentState | null {
  if (!alive(stamp.pid)) return null;
  if (stamp.state === "running" && now - activity > STALE_SECONDS) return "done";
  return stamp.state;
}

/** How much of a transcript's end `interruptedAfter` is shown. */
export const TRANSCRIPT_TAIL_BYTES = 64 * 1024;

/**
 * Whether the conversation's last turn was interrupted after the stamp was
 * written, read from the end of its transcript.
 *
 * No hook fires for Esc, but Claude Code writes the fact down: a user line
 * `[Request interrupted by user]` (`... for tool use` when a tool was cut off
 * or a permission prompt refused). It counts only as the main thread's last
 * word -- a prompt typed since is a new turn -- and only if it is no older than
 * the stamp, so the `UserPromptSubmit` that starts the next turn wins even
 * before its prompt reaches the file. System lines written after it (a recap)
 * say nothing about the turn and are skipped.
 */
export function interruptedAfter(tail: string, since: number): boolean {
  const rows = tail.split("\n");
  // A line cut off where the tail began fails to parse, and is skipped like one
  // Claude Code was still writing.
  for (let i = rows.length - 1; i >= 0; i--) {
    let row: { type?: string; isSidechain?: boolean; timestamp?: string; message?: { content?: unknown } };
    try {
      row = JSON.parse(rows[i]);
    } catch {
      continue;
    }
    if ((row.type !== "user" && row.type !== "assistant") || row.isSidechain) continue;
    if (row.type === "assistant") return false;
    const content = row.message?.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content) ? content.find((c) => c?.type === "text")?.text : undefined;
    if (typeof text !== "string" || !text.startsWith("[Request interrupted by user")) return false;
    return Date.parse(row.timestamp ?? "") >= since * 1000;
  }
  return false;
}

/**
 * `interruptedAfter` for a Codex rollout: the thread's last turn event is a
 * `turn_aborted` no older than the stamp. A `task_started` after it is a new
 * turn, a `task_complete` one that finished; anything else written after it
 * (a token count, the note Codex leaves the model) says nothing about the turn.
 */
export function abortedAfter(tail: string, since: number): boolean {
  const rows = tail.split("\n");
  for (let i = rows.length - 1; i >= 0; i--) {
    let row: { type?: string; timestamp?: string; payload?: { type?: string } };
    try {
      row = JSON.parse(rows[i]);
    } catch {
      continue;
    }
    if (row.type !== "event_msg") continue;
    const event = row.payload?.type;
    if (event === "task_started" || event === "task_complete") return false;
    if (event === "turn_aborted") return Date.parse(row.timestamp ?? "") >= since * 1000;
  }
  return false;
}

/** The end of a conversation file, as much as `interruptedAfter` is shown. */
export async function transcriptTail(path: string): Promise<string> {
  const file = Bun.file(path);
  return file.slice(Math.max(0, file.size - TRANSCRIPT_TAIL_BYTES)).text();
}

/**
 * A window agent's state, believed as the sidebar believes it: no hook fires
 * when a turn is interrupted, so a `running` or `input` stamp is `done` once
 * the agent's own conversation file records the interrupt since the stamp was
 * set (Esc mid-turn, or on a permission prompt). A stamp with no time, or a
 * file that can't be read, is taken as it stands.
 */
export async function believedState(info: WindowAgentInfo): Promise<AgentState | undefined> {
  const path = info.kind === "claude" ? info.conversation?.transcriptPath : info.thread?.path;
  if (!info.state || info.state === "done" || info.since === undefined || !path) return info.state;
  try {
    const tail = await transcriptTail(path);
    return (info.kind === "claude" ? interruptedAfter : abortedAfter)(tail, info.since) ? "done" : info.state;
  } catch {
    return info.state;
  }
}

/**
 * Whether a rung bell still means "nobody has looked".
 *
 * `links` is every winlink pointing at one window: the base session's and each
 * grouped tab session's. Reading only the base's flag is not enough, which the
 * live server showed while this was being built -- a bell sat on a tab
 * session's winlink with the base's flag clear, because the base had been
 * viewing the window when it rang. So the bell counts from any winlink, and it
 * has been seen only if some *attached* session currently has the window
 * current. With cmux closed there is one winlink and the flag is exact.
 */
export function unreadWindow(links: readonly { bell: boolean; attached: boolean; active: boolean }[]): boolean {
  if (!links.some((l) => l.bell)) return false;
  return !links.some((l) => l.attached && l.active);
}

/**
 * The state of every window that has a live stamp, from the raw `list-panes`
 * rows. A window with two panes running two agents takes the more urgent of
 * them, since the row has one glyph and the question it answers is "does
 * anything in here want me". Each state says where it came from, and `seen`,
 * when given, dates turns and waits the hook marked no boundary for.
 */
export function windowStates(
  panes: readonly { id: string; raw: string; cwd?: string; interrupted?: boolean; pane?: string; turn?: string; wait?: string }[],
  activity: ReadonlyMap<string, number>,
  now: number,
  alive: (pid: number) => boolean,
  seen?: FirstSeen,
): Map<string, WindowAgent> {
  const found = new Map<string, WindowAgent[]>();
  for (const pane of panes) {
    const stamp = parseStamp(pane.raw);
    if (!stamp) continue;
    const guarded = guardStamp(stamp, activity.get(pane.id) ?? 0, now, alive);
    if (guarded === null) continue;
    const state = pane.interrupted ? "done" : guarded;
    const source: AgentSource = pane.interrupted ? "transcript" : guarded !== stamp.state ? "quiet" : "hook";
    const known = seen && pane.pane ? seen.observe(pane.pane, state, stamp.since) : {};
    const timing = resolveTiming(state, stamp.since, parseTurn(pane.turn ?? ""), parseWait(pane.wait ?? ""), known);
    const list = found.get(pane.id) ?? [];
    list.push({
      state,
      since: stamp.since,
      source,
      ...timing,
      ...(stamp.configDir ? { configDir: stamp.configDir } : {}),
      ...(pane.cwd ? { cwd: pane.cwd } : {}),
    });
    found.set(pane.id, list);
  }
  const out = new Map<string, WindowAgent>();
  for (const [id, list] of found) {
    const state = worstState(list.map((x) => x.state));
    if (state === undefined) continue;
    // The oldest pane in that state: "waiting 12m" should be the longest wait,
    // and the rest of what the window says comes from that same pane.
    const oldest = list.filter((x) => x.state === state).sort((a, b) => a.since - b.since)[0]!;
    out.set(id, oldest);
  }
  return out;
}

/** What `windowStates` reports for one window: the pane speaking for it. */
export interface WindowAgent extends Timing {
  state: AgentState;
  since: number;
  source: AgentSource;
  configDir?: string;
  /** The agent's pane's working directory: the one the agent is editing in. */
  cwd?: string;
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/** A window's agent as the wire carries it. `since` stays the stamp's own time, as older clients read it. */
function agentInfo(state: WindowAgent, checkout: string | null): AgentInfo {
  return {
    state: state.state,
    since: iso(state.since),
    source: state.source,
    ...(state.configDir ? { profile: profileLabel(state.configDir) } : {}),
    ...(checkout ? { checkout } : {}),
    ...(state.turnStartedAt !== undefined ? { turnStartedAt: iso(state.turnStartedAt), turnSource: state.turnSource } : {}),
    ...(state.turnEndedAt !== undefined ? { turnEndedAt: iso(state.turnEndedAt) } : {}),
    ...(state.waitingSince !== undefined ? { waitingSince: iso(state.waitingSince), waitSource: state.waitSource } : {}),
  };
}

/**
 * The git checkout a directory is in: the nearest directory up from it holding
 * a `.git`, whether that is a repository's directory or a worktree's file. A
 * worktree is its own checkout on purpose -- two agents in two worktrees of one
 * repository are the fix for sharing, not an instance of it. Null outside git.
 */
export function checkoutOf(dir: string, hasGit: (dir: string) => boolean): string | null {
  let at = dir.replace(/\/+$/, "") || "/";
  for (;;) {
    if (hasGit(at)) return at;
    if (at === "/") return null;
    const up = at.slice(0, at.lastIndexOf("/")) || "/";
    if (up === at) return null;
    at = up;
  }
}

/** Whether a process exists. EPERM means it does and is not ours, which is still alive. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * The status mark Claude Code puts before its title (`✳ Banner migration`), or
 * a braille spinner frame. Only a mark from this set, and only as a word of
 * its own, so a title's own punctuation, like `[WIP] x`, is never cut.
 */
const TITLE_MARK = /^(?:[\u2800-\u28FF]|[✳✶✻✽✢·])(?:\s+|$)/u;

/**
 * What to call a window. tmux names one after the command running in it, which
 * for an agent is its version and so identical for every tab; the title the
 * program sets is the part that differs. Claude's own status mark is dropped
 * from it: the tab's glyph already says the state, and the mark said it again.
 * tmux seeds the title with the hostname, which names the machine rather than
 * the window, so that is ignored.
 */
export function windowLabel(windowName: string, paneTitle: string, host: string): string {
  const title = paneTitle.trim().replace(TITLE_MARK, "").trim();
  if (!title || title === windowName) return windowName;
  const lower = title.toLowerCase();
  if (lower === host.toLowerCase() || lower === host.split(".")[0].toLowerCase()) return windowName;
  return title;
}

export class TmuxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TmuxError";
  }
}

export const NO_SERVER = /no server running|no sessions|error connecting to/;
const NOT_FOUND = /can't find session/;
const WINDOW_ID = /^@\d+$/;

/** Foreground commands that mean nothing owns the keyboard -- anything else is a program. */
export const SHELLS = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh"]);

/** One `list-sessions` row. `id` is `#{session_id}` without its `$`. */
interface SessionRow {
  name: string;
  attached: number;
  grouped: boolean;
  group: string;
  id: number;
  workspaceId: string;
  order?: number;
  customName: string;
  /** Put away by the user (`@muxnexus_archived`): kept running, out of the way. */
  archived: boolean;
  /** A split pane's private view of the group (`@muxnexus_view`), never a sidebar row or a client of its own. */
  view: boolean;
  /** The tmux server, as `<pid>-<start time>`: the same on every row. */
  server: string;
}

export class Tmux {
  /** Counts pastes, so each gets a buffer name of its own. */
  private pastes = 0;
  /**
   * @param socketName  tmux `-L` socket name (default socket directory)
   * @param socketPath  tmux `-S` socket path; takes precedence over `socketName`
   */
  constructor(
    private readonly socketName?: string,
    private readonly socketPath?: string,
  ) {}

  /**
   * `checkoutOf`, remembered per directory: it is asked for every agent on
   * every poll, and a directory's checkout only changes when one is created or
   * removed. Forgotten wholesale past a few hundred directories.
   */
  private checkouts = new Map<string, string | null>();

  /** Turns and waits the hook marked no boundary for, as this server first saw them. */
  private seen = new FirstSeen();

  /** Panes found at a prompt with the mouse on: read once (1), or switched off already (2). `clearLeftoverMouse`. */
  private mouseLeft = new Map<string, 1 | 2>();

  private checkout(dir: string): string | null {
    let root = this.checkouts.get(dir);
    if (root === undefined) {
      if (this.checkouts.size > 500) this.checkouts.clear();
      root = checkoutOf(dir, (d) => existsSync(join(d, ".git")));
      this.checkouts.set(dir, root);
    }
    return root;
  }

  private argv(args: string[]): string[] {
    return ["tmux", ...socketArgs(this.socketName, this.socketPath), ...args];
  }

  /** Run a tmux command, `input` on its stdin. Resolves stdout, rejects with TmuxError(stderr) on nonzero exit. */
  async run(args: string[], input?: string): Promise<string> {
    const stdin = input === undefined ? {} : { stdin: new TextEncoder().encode(input) };
    const proc = Bun.spawn(this.argv(args), { stdout: "pipe", stderr: "pipe", ...stdin });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new TmuxError(stderr.trim() || `tmux exited with code ${code}`);
    return stdout;
  }

  /** All sessions, one tmux call. Returns [] when no server is running. */
  private async rows(): Promise<SessionRow[]> {
    let out: string;
    try {
      out = await this.run([
        "list-sessions", "-F",
        "#{session_name}\t#{session_attached}\t#{session_grouped}\t#{session_group}\t#{session_id}\t#{@muxnexus_workspace}\t#{@muxnexus_order}\t#{@muxnexus_name}\t#{@muxnexus_view}\t#{@muxnexus_archived}\t#{pid}-#{start_time}",
      ]);
    } catch (e) {
      if (e instanceof TmuxError && NO_SERVER.test(e.message)) return [];
      throw e;
    }
    return lines(out).map((l) => l.split("\t")).filter((p) => p.length === 11).map(([name, attached, grouped, group, id, workspaceId, order, customName, view, archived, server]) => ({
      name, attached: Number(attached), grouped: grouped === "1", group, id: Number(id.replace(/^\$/, "")), workspaceId,
      order: order === "" ? undefined : Number(order),
      customName,
      view: view === "1",
      archived: archived === "1",
      server,
    }));
  }

  /**
   * Each pane's root process -- its shell, or whatever tmux started in it -- with
   * the window it is in, once per pane: grouped tab sessions list the same panes
   * again, and a process is a tab's only once. What the memory reader attributes
   * processes by.
   */
  async listPaneRoots(): Promise<PaneRoot[]> {
    let out: string;
    try {
      out = await this.run(["list-panes", "-a", "-F", "#{window_id}\t#{pane_id}\t#{pane_pid}\t#{pid}-#{start_time}"]);
    } catch (e) {
      if (e instanceof TmuxError && NO_SERVER.test(e.message)) return [];
      throw e;
    }
    const roots = new Map<string, PaneRoot>();
    for (const l of lines(out)) {
      const [windowId, paneId, pid, server] = l.split("\t");
      const n = Number(pid);
      if (windowId && paneId && server && Number.isInteger(n) && n > 0 && !roots.has(paneId)) roots.set(paneId, { windowId, paneId, pid: n, server });
    }
    return [...roots.values()];
  }

  /**
   * Mouse reporting left on by a program that is gone. A crashed Claude leaves every movement reported, and with
   * tmux's `mouse` off tmux hands each one to the pane, where the shell prints it: `35;27;13M`. Switched off for a
   * pane whose shell has been at its prompt with the mouse on for two reads in a row, by writing to its terminal
   * what the program would have written on its way out: the shell reads nothing, the screen keeps what it shows.
   * Once a stretch: a pane is written to again only after its mouse has read off. Returns the panes switched off.
   */
  async clearLeftoverMouse(): Promise<string[]> {
    let out: string;
    try {
      out = await this.run(["list-panes", "-a", "-F",
        "#{pane_id}\t#{pane_pid}\t#{pane_tty}\t#{pane_dead}\t#{mouse_any_flag}#{mouse_button_flag}#{mouse_standard_flag}\t#{pane_current_command}"]);
    } catch (e) {
      if (e instanceof TmuxError && NO_SERVER.test(e.message)) {
        this.mouseLeft.clear();
        return [];
      }
      throw e;
    }
    // Once per pane: grouped tab sessions list the same panes again.
    const on = new Map<string, { pid: number; tty: string }>();
    for (const l of lines(out)) {
      const [paneId, pid, tty, dead, flags, command] = l.split("\t");
      const n = Number(pid);
      if (!paneId || dead !== "0" || !flags?.includes("1") || !SHELL.test(command ?? "")) continue;
      if (Number.isInteger(n) && n > 1 && /^\/dev\/(pts\/\d+|ttys\d+)$/.test(tty ?? "")) on.set(paneId, { pid: n, tty: tty! });
    }
    for (const id of this.mouseLeft.keys()) if (!on.has(id)) this.mouseLeft.delete(id);
    if (on.size === 0) return [];
    const procs = await processGroups();
    const done: string[] = [];
    for (const [id, pane] of on) {
      if (!shellAtPrompt(pane.pid, procs)) {
        this.mouseLeft.delete(id);
        continue;
      }
      const seen = this.mouseLeft.get(id);
      if (seen === undefined) this.mouseLeft.set(id, 1);
      // A write that failed (a full terminal, say) is tried again at the next read.
      else if (seen === 1 && writeTerminal(pane.tty, MOUSE_OFF)) {
        this.mouseLeft.set(id, 2);
        done.push(id);
      }
    }
    return done;
  }

  /**
   * Agent state per window, in one `list-panes` call (~5 ms) rather than
   * anything per session. Panes are the unit because the hook knows its pane;
   * grouped tab sessions share the pane, so they are covered for free.
   */
  private async agentStates(
    rows: readonly { id: string; activity: number }[],
  ): Promise<{ agents: Map<string, WindowAgent>; conversations: Map<string, ConversationInfo>; forks: Map<string, string> }> {
    let out: string;
    try {
      out = await this.run(["list-panes", "-a", "-F",
        "#{window_id}\t#{pane_id}\t#{pane_current_path}\t#{@muxnexus_session}\t#{@muxnexus_from}\t#{@muxnexus_turn}\t#{@muxnexus_wait}\t#{@muxnexus_agent}"]);
    } catch (e) {
      if (e instanceof TmuxError && NO_SERVER.test(e.message)) {
        return { agents: new Map(), conversations: new Map(), forks: new Map() };
      }
      throw e;
    }
    // The agent stamp goes last so it keeps the "rest of the line" treatment it
    // had before the options in front of it were added.
    const panes = lines(out).map((l) => {
      const [id, pane, cwd, session, from, turn, wait, ...rest] = l.split("\t");
      return { id, pane, cwd, session, from, turn, wait, raw: rest.join("\t") };
    });
    // Gathered per window rather than per pane: two panes in one window would
    // each hold their own conversation, and the tab offers one. First stamp wins,
    // matching how the window takes one pane's agent rather than merging them.
    const conversations = new Map<string, ConversationInfo>();
    for (const pane of panes) {
      if (!pane.session || conversations.has(pane.id)) continue;
      const parsed = parseSession(pane.session);
      if (parsed) conversations.set(pane.id, parsed);
    }
    const forks = new Map<string, string>();
    for (const pane of panes) {
      if (!pane.from || forks.has(pane.id)) continue;
      const parsed = parseSession(pane.from);
      if (parsed) forks.set(pane.id, parsed.sessionId);
    }
    // Only a stamp claiming a turn is under way needs its transcript read; a
    // missing file (a fork before its first message) is no evidence either way.
    const checked = await Promise.all(panes.map(async (pane) => {
      const stamp = parseStamp(pane.raw);
      const transcript = pane.session ? parseSession(pane.session)?.transcriptPath : undefined;
      if (!stamp || stamp.state === "done" || !transcript) return pane;
      try {
        return { ...pane, interrupted: interruptedAfter(await transcriptTail(transcript), stamp.since) };
      } catch {
        return pane;
      }
    }));
    const activity = new Map(rows.map((r) => [r.id, r.activity]));
    const agents = windowStates(checked, activity, Math.floor(Date.now() / 1000), processAlive, this.seen);
    this.seen.keep(new Set(panes.map((p) => p.pane)));
    return { agents, conversations, forks };
  }

  /** Members of the group `row` belongs to (just `row` when ungrouped), oldest first. */
  private groupOf(row: SessionRow, all: SessionRow[]): SessionRow[] {
    if (!row.grouped) return [row];
    return all.filter((r) => r.grouped && r.group === row.group).sort((a, b) => a.id - b.id);
  }

  /** The representative of a group: the member named like the group if present, else the oldest. */
  private representative(members: SessionRow[]): SessionRow {
    const groupName = members[0].grouped ? members[0].group : members[0].name;
    return members.find((m) => m.name === groupName) ?? members[0];
  }

  /** One entry per session group (or per ungrouped session), and which tmux server they are on. */
  async listState(): Promise<{ sessions: SessionInfo[]; tmuxServer: string | null }> {
    const all = await this.rows();
    if (all.length === 0) {
      this.seen.forgetIfNew(null);
      return { sessions: [], tmuxServer: null };
    }
    const tmuxServer = all[0].server;
    this.seen.forgetIfNew(tmuxServer);
    let winOut: string;
    try {
      winOut = await this.run([
        "list-windows", "-a", "-F",
        "#{session_name}\t#{window_index}\t#{window_name}\t#{window_active}\t#{window_panes}\t#{pane_title}\t#{@muxnexus_surface}\t#{window_id}\t#{window_bell_flag}\t#{window_activity}\t#{@muxnexus_window_name}\t#{@muxnexus_note}\t#{@muxnexus_note_empty}",
      ]);
    } catch (e) {
      if (e instanceof TmuxError && NO_SERVER.test(e.message)) return { sessions: [], tmuxServer: null };
      throw e;
    }

    // A group key can never collide with a plain session's key: an ungrouped
    // session named `ws` can coexist with an orphaned group whose group name
    // is `ws`, and both must appear.
    const groups = new Map<string, { info: SessionInfo; rep: SessionRow }>();
    for (const row of all) {
      const key = row.grouped ? `g ${row.group}` : `s ${row.name}`;
      if (groups.has(key)) continue;
      // A split pane's view is the browser looking twice, not a session of its
      // own: it must neither name the group nor light the "someone else is
      // attached" dot. Kept when nothing else is left, so the windows still show.
      const group = this.groupOf(row, all);
      const members = group.some((m) => !m.view) ? group.filter((m) => !m.view) : group;
      const rep = this.representative(members);
      groups.set(key, {
        info: {
          name: rep.name,
          id: idTarget(rep.id),
          attached: members.reduce((n, m) => n + m.attached, 0),
          windows: [],
          ...(rep.workspaceId ? { workspaceId: rep.workspaceId } : {}),
          ...(rep.customName ? { customName: rep.customName } : {}),
          ...(rep.archived ? { archived: true } : {}),
          ...(rep.order === undefined || Number.isNaN(rep.order) ? {} : { order: rep.order }),
        },
        rep,
      });
    }
    const byRep = new Map<string, SessionInfo>();
    for (const g of groups.values()) byRep.set(g.rep.name, g.info);

    // Every winlink, including the tab sessions that share these windows: a
    // window's bell means "unseen" only if no attached tab session is showing it.
    const rows = lines(winOut)
      .map((l) => l.split("\t"))
      .filter((p) => p.length === 13)
      .map(([session, index, name, active, panes, paneTitle, surfaceId, id, bell, activity, customName, noteId, noteEmpty]) => ({
        session, index, name, paneTitle, surfaceId, id, customName, noteId, noteEmpty,
        active: active === "1",
        panes: Number(panes),
        bell: bell === "1",
        activity: Number(activity),
        attached: (all.find((r) => r.name === session)?.attached ?? 0) > 0,
      }));

    const { agents, conversations, forks } = await this.agentStates(rows);

    for (const row of rows) {
      const s = byRep.get(row.session);
      if (!s) continue; // a tab session: it contributed its viewing above, nothing more
      const state = agents.get(row.id);
      const checkout = state?.cwd ? this.checkout(state.cwd) : null;
      s.windows.push({
        id: row.id,
        index: Number(row.index),
        name: windowLabel(row.name, row.paneTitle, hostname()),
        active: row.active,
        panes: row.panes,
        ...(row.customName ? { customName: row.customName } : {}),
        ...(row.surfaceId ? { surfaceId: row.surfaceId } : {}),
        ...(row.noteId ? { noteId: row.noteId, ...(row.noteEmpty === "0" ? {} : { noteEmpty: true }) } : {}),
        ...(state ? { agent: agentInfo(state, checkout) } : {}),
        ...(conversations.has(row.id) ? { conversation: conversations.get(row.id)! } : {}),
        ...(forks.has(row.id) ? { forkedFrom: forks.get(row.id)! } : {}),
        ...(unreadWindow(rows.filter((o) => o.id === row.id)) ? { unread: true } : {}),
      });
    }
    // Creation order was only ever a stand-in; `@muxnexus_order` is the real one
    // once the sidebar has been arranged. Unstamped sessions keep falling back to
    // oldest-first, which is what orderSessions's name tiebreak would otherwise
    // disturb, so feed it the list already in id order.
    const byAge = [...groups.values()].sort((a, b) => a.rep.id - b.rep.id).map((g) => g.info);
    return { sessions: orderSessions(byAge), tmuxServer };
  }

  /** One entry per session group (or per ungrouped session), named after its representative. */
  async listSessions(): Promise<SessionInfo[]> {
    return (await this.listState()).sessions;
  }

  /** The session a sidebar name refers to, by exact name. */
  private async row(name: string): Promise<SessionRow> {
    const r = (await this.rows()).find((x) => x.name === name);
    if (!r) throw new TmuxError(`can't find session: ${name}`);
    return r;
  }

  /**
   * The tmux target for a sidebar name: the session's id (`$3`), never its name.
   * tmux accepts '.' and ':' in a session name yet splits a target on them, so
   * `=api.v2` is session `api`, window `v2` -- set-option stamped the wrong
   * session with it, and kill-session could not find the right one. An id has
   * neither character.
   * Rejects with TmuxError("can't find session: <name>") when it does not exist.
   */
  async target(name: string): Promise<string> {
    return idTarget((await this.row(name)).id);
  }

  async hasSession(name: string): Promise<boolean> {
    try {
      await this.target(name);
      return true;
    } catch (e) {
      if (e instanceof TmuxError && (NO_SERVER.test(e.message) || NOT_FOUND.test(e.message))) return false;
      throw e;
    }
  }

  /**
   * Whether a session id (`$3`) still names a live session. By id rather than
   * name, so a session renamed since it was looked up still counts.
   */
  async alive(target: string): Promise<boolean> {
    try {
      await this.run(["has-session", "-t", target]);
      return true;
    } catch (e) {
      if (e instanceof TmuxError && (NO_SERVER.test(e.message) || NOT_FOUND.test(e.message))) return false;
      throw e;
    }
  }

  /** `env` lands in the session's environment, so every window made in it later inherits it too. */
  async newSession(name: string, cwd: string = homedir(), env: Record<string, string> = {}, command?: string): Promise<void> {
    const vars = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    // -c is read as a format: a folder's own # is doubled to stay a #.
    const base = ["new-session", "-d", "-s", name, "-c", cwd.replaceAll("#", "##"), ...vars];
    if (!command) {
      await this.run(base);
      return;
    }
    // As a new tab runs one: in the login shell, which stays when the agent quits.
    // With no tmux server yet there is no default-shell to ask for; tmux itself
    // would start the server on $SHELL, so this does too.
    const shell = (await this.run(["show-options", "-gv", "default-shell"]).catch(() => "")).trim()
      || process.env.SHELL || "/bin/sh";
    await this.run([...base, "--", shell, "-lic", `${command}; exec ${shellQuote(shell)} -l`]);
  }

  /**
   * Type a resume into the window's shell, so the conversation continues under
   * another account in the tab it is already in. `send-keys` rather than
   * `respawn-window` on purpose: the pane is never replaced, so its scrollback
   * -- the last thing the agent said before it was stopped -- stays readable
   * while the new one starts.
   *
   * `configDir` null means the default profile, and the variable is *unset*
   * rather than set to `~/.claude`: Claude Code keys its credentials on its
   * absence, so an explicit path there reads as signed out. The session's own
   * tmux environment may already hold a `CLAUDE_CONFIG_DIR` from its `[Work]`
   * tag, which is exactly why neither branch can rely on inheriting it.
   *
   * `--fork-session` because a plain resume keeps appending to the transcript
   * where it was found, i.e. in the *old* profile's `projects/`. The target
   * account then never lists the conversation in its own `/resume`, and the
   * status line, which names the profile from `.transcript_path`, badges it as
   * the account it left. A fork writes a new session under the current config
   * dir and leaves the original file as it was.
   */
  async resumeIn<R extends { ok: boolean }>(
    session: string,
    id: string,
    configDir: string | null,
    conversation: ConversationInfo,
    quit?: () => Promise<R | null>,
  ): Promise<R | void> {
    const target = await this.windowTarget(session, id);
    // Settled before anything is quit: an agent stopped for a resume that cannot
    // run is a tab lost for nothing.
    const from = parseSession(await this.run(["display", "-p", "-t", target, "#{@muxnexus_from}"]).catch(() => ""));
    const transcript = resolveTranscript(conversation, from, existsSync);
    if (!transcript) throw new TmuxError(`no transcript on disk for that conversation: ${conversation.transcriptPath}`);
    // An agent owns the keyboard: typed at a running Claude Code, the resume
    // lands in its prompt box and is sent as a message rather than run. Ask the
    // pane what is in the foreground rather than the hook stamp -- a pane whose
    // agent started before the hook existed carries no stamp at all, and that
    // is exactly the pane this used to type straight into.
    // `quit` first (Claude quit as Restart quits it: background work named, stopped only once agreed); its refusal
    // is the answer, and nothing is typed. A plain `/exit` where it has none to quit.
    const quitting = quit && !(await this.isShell(target)) ? await quit() : null;
    if (quitting && !quitting.ok) return quitting;
    if (!(await this.isShell(target))) {
      await this.type(target, "/exit");
      if (!(await this.waitForShell(target))) {
        throw new TmuxError("the agent in that tab did not exit; quit it and try again");
      }
    }
    const prefix = configDir ? `CLAUDE_CONFIG_DIR=${shellQuote(configDir)} ` : "env -u CLAUDE_CONFIG_DIR ";
    await this.type(target, `${prefix}claude --resume ${shellQuote(transcript)} --fork-session`);
    // The new agent's SessionStart stamp is the only proof the line actually ran.
    // Without this a command left sitting on the prompt -- swallowed Enter, a
    // shell that was not ready -- looks identical to a switch that worked, and
    // the user finds out by staring at the tab. An agent merely appearing is not
    // proof: one that cannot load the transcript starts, prints why, and exits.
    const fork = await this.waitForSession(target, conversation.sessionId);
    if (!fork) {
      throw new TmuxError("typed the resume, but no conversation started in that tab -- check its terminal");
    }
    await this.run(["set-option", "-p", "-t", target, "@muxnexus_from", `${fork.sessionId} ${transcript}`]);
  }

  /**
   * Type a line at a shell and run it.
   *
   * Three calls, not one. `send-keys "<cmd>" Enter` looks equivalent and is not:
   * zsh reads a long string as a bracketed paste and holds the Enter that
   * arrives inside it, leaving the command sitting on the prompt unrun -- which
   * is exactly what it did. `-l` sends the text literally, the Enter goes
   * separately as a key, and `C-u` first clears whatever half-typed line the
   * pane was left with, which would otherwise be submitted instead.
   *
   * `run: false` stops before the Enter: the line waits on the prompt for
   * whoever opens the tab to run it, or not.
   */
  async type(target: string, line: string, run = true): Promise<void> {
    await this.run(["send-keys", "-t", target, "C-u"]);
    await this.run(["send-keys", "-t", target, "-l", "--", line]);
    if (run) await this.run(["send-keys", "-t", target, "Enter"]);
  }

  /**
   * Whether the pane's foreground process is a plain shell.
   *
   * The hook stamp cannot answer this: it outlives the agent it describes (a
   * pane reads `done` while Claude Code is still on screen) and is absent for
   * any agent started before the hook was installed. `pane_current_command` is
   * the kernel's own answer and needs no cooperation from the agent.
   */
  async isShell(target: string): Promise<boolean> {
    const raw = await this.run(["display", "-p", "-t", target, "#{pane_current_command}"]).catch(() => "");
    return SHELLS.has(raw.trim());
  }

  /** Poll until a session other than `previous` stamps the pane, meaning the resume really started. */
  private async waitForSession(target: string, previous: string, ms = 20000, step = 250): Promise<ConversationInfo | null> {
    for (let waited = 0; waited < ms; waited += step) {
      await new Promise((r) => setTimeout(r, step));
      const raw = await this.run(["display", "-p", "-t", target, "#{@muxnexus_session}"]).catch(() => "");
      const now = parseSession(raw);
      if (now && now.sessionId !== previous) return now;
    }
    return null;
  }

  /**
   * Poll until the pane's agent stamp is gone, meaning SessionEnd has fired and
   * the shell is back. Bounded rather than indefinite: a wedged agent must not
   * leave the switch hanging, and the caller says so instead.
   */
  private async waitForShell(target: string, ms = 6000, step = 150): Promise<boolean> {
    for (let waited = 0; waited < ms; waited += step) {
      await new Promise((r) => setTimeout(r, step));
      if (await this.isShell(target)) return true;
    }
    return false;
  }

  /**
   * A new window, running `command` when given (an agent, from the server's
   * own list). It runs in an interactive login shell -- the user's PATH and
   * aliases, as if typed -- and that shell hands over to a plain one when the
   * command exits, so quitting the agent leaves a prompt rather than closing
   * the tab. Spawned rather than typed into a fresh shell: a shell still
   * reading its rc files can drop what is typed at it.
   */
  async newWindow(session: string, command?: string): Promise<void> {
    const base = await this.target(session);
    const target = `${base}:`;
    // Beside the tab you were in, not in the server's own folder: without -c,
    // tmux starts a window where the tmux client -- this server -- runs.
    const here = (await this.run(["display-message", "-p", "-t", base, "#{pane_current_path}"]).catch(() => "")).trim();
    const cwd = here && (await stat(here).catch(() => null))?.isDirectory() ? ["-c", here] : [];
    if (!command) {
      await this.run(["new-window", "-t", target, ...cwd]);
      return;
    }
    const shell = (await this.run(["show-options", "-gv", "default-shell"])).trim() || "/bin/sh";
    await this.run(["new-window", "-t", target, ...cwd, "--", shell, "-lic", `${command}; exec ${shellQuote(shell)} -l`]);
  }

  /**
   * Scroll the pane a client is showing through its history: negative is up.
   * For a program that did not ask for the mouse, the browser would otherwise
   * turn the wheel into arrow keys -- which a shell or Codex reads as "recall
   * the last command". Up opens copy mode with `-e`, so scrolling back to the
   * bottom closes it again; down outside copy mode has nothing below to show.
   * `target` is a session id (`$3`), the tmux client's own session.
   */
  async scroll(target: string, lines: number): Promise<void> {
    const n = String(Math.abs(Math.trunc(lines)));
    if (n === "0") return;
    const [pane, inMode] = (await this.run(["display-message", "-p", "-t", target, "#{pane_id} #{pane_in_mode}"])).trim().split(" ");
    if (lines < 0) {
      if (inMode !== "1") await this.run(["copy-mode", "-e", "-t", pane]);
      await this.run(["send-keys", "-X", "-N", n, "-t", pane, "scroll-up"]);
    } else if (inMode === "1") {
      await this.run(["send-keys", "-X", "-N", n, "-t", pane, "scroll-down"]);
    }
  }

  /** Close the history `scroll` opened, so what is typed next reaches the program. */
  async leaveScroll(target: string): Promise<void> {
    const [pane, inMode] = (await this.run(["display-message", "-p", "-t", target, "#{pane_id} #{pane_in_mode}"])).trim().split(" ");
    if (inMode === "1") await this.run(["send-keys", "-X", "-t", pane, "cancel"]);
  }

  async killSession(session: string): Promise<void> {
    const all = await this.rows();
    const row = all.find((r) => r.name === session);
    if (!row) throw new TmuxError(`can't find session: ${session}`);
    for (const m of this.groupOf(row, all)) {
      await this.run(["kill-session", "-t", idTarget(m.id)]).catch((e) => {
        if (e instanceof TmuxError && NOT_FOUND.test(e.message)) return; // already gone
        throw e;
      });
    }
  }

  /**
   * A window of a session, by tmux's window id (`@3`). Never by index: an index
   * is a slot that swap-window moves windows through, so a kill confirmed
   * against one tab could land on whatever another device reordered into it.
   * The session part keeps select-window acting on this session alone, not on
   * a grouped cmux tab session that shares the window.
   */
  private async windowTarget(session: string, id: string): Promise<string> {
    if (!WINDOW_ID.test(id)) throw new TmuxError(`invalid window id: ${id}`);
    return `${await this.target(session)}:${id}`;
  }

  /**
   * A private grouped session showing one window of `session`, for a split
   * pane: a tmux client shows its session's current window, so two panes of one
   * session need two sessions. Addressed by the id it returns, never by name --
   * the name inherits any '.' or ':' of the base's. Stamped so a sweep can find
   * it and the sidebar can ignore it.
   */
  async openView(session: string, windowId: string): Promise<string> {
    if (!WINDOW_ID.test(windowId)) throw new TmuxError(`not a window id: ${windowId}`);
    const base = await this.target(session);
    // Named after the session so tmux's own status line reads the same in both
    // panes; the name is only ever shown, never used as a target.
    const name = `${session}~view-${crypto.randomUUID().slice(0, 6)}`;
    const id = (await this.run(["new-session", "-d", "-P", "-F", "#{session_id}", "-t", base, "-s", name])).trim();
    try {
      await this.run(["set-option", "-t", id, "@muxnexus_view", "1"]);
      await this.run(["select-window", "-t", `${id}:${windowId}`]);
    } catch (e) {
      await this.closeView(id);
      throw e;
    }
    return id;
  }

  /**
   * From here on tmux removes the view when its client goes, even if this
   * server dies first -- but never as the last member of its group, which would
   * take the windows with it. Only once a client is attached: set on a session
   * with none, it is destroyed on the spot.
   */
  async releaseView(id: string): Promise<void> {
    await this.run(["set-option", "-t", id, "destroy-unattached", "keep-last"]);
  }

  /** Remove a view, unless it is the last of its group: then it is all that holds the windows. */
  async closeView(id: string): Promise<void> {
    const all = await this.rows();
    const row = all.find((r) => idTarget(r.id) === id);
    if (!row || this.groupOf(row, all).length < 2) return;
    await this.run(["kill-session", "-t", id]).catch((e) => {
      if (!(e instanceof TmuxError && (NOT_FOUND.test(e.message) || NO_SERVER.test(e.message)))) throw e;
    });
  }

  /** Views left behind by a server that stopped before releasing them. */
  async sweepViews(): Promise<void> {
    for (const r of await this.rows()) {
      if (r.view && r.attached === 0) await this.closeView(idTarget(r.id));
    }
  }

  async killWindow(session: string, id: string): Promise<void> {
    await this.run(["kill-window", "-t", await this.windowTarget(session, id)]);
  }

  async selectWindow(session: string, id: string): Promise<void> {
    await this.run(["select-window", "-t", await this.windowTarget(session, id)]);
  }

  async renameSession(session: string, name: string): Promise<void> {
    const target = await this.target(session);
    await this.run(["rename-session", "-t", target, "--", name]);
    // The stamp is what the client displays: it survives cmux re-titling and, on
    // a session whose name is a cmux workspace, keeps the rename from racing the
    // guard's own name sync.
    await this.run(["set-option", "-t", target, "@muxnexus_name", name]);
  }

  /**
   * Paste `text` into a window as a bracketed paste: an agent's prompt takes it
   * whole, newlines included, and sends nothing -- the Enter stays the user's.
   */
  async pasteText(session: string, id: string, text: string): Promise<void> {
    const target = await this.windowTarget(session, id);
    // A buffer of its own per paste: two at once must not trade texts.
    const buffer = `muxnexus-note-${process.pid}-${++this.pastes}`;
    await this.run(["set-buffer", "-b", buffer, "--", text]);
    await this.run(["paste-buffer", "-p", "-d", "-b", buffer, "-t", target]);
  }

  /**
   * What a pane (`%5`) shows now, escapes included (`-e`): the screen an
   * agent's dialog is read from. A pane, not a window: in a split window the
   * active pane may be another agent's.
   */
  async capturePane(paneId: string): Promise<string> {
    return this.run(["capture-pane", "-p", "-e", "-t", paneIdTarget(paneId)]);
  }

  /** A pane's size in cells: what its capture is drawn at. */
  async paneSize(paneId: string): Promise<{ cols: number; rows: number }> {
    const [cols, rows] = (await this.run(["display-message", "-p", "-t", paneIdTarget(paneId), "#{pane_width} #{pane_height}"])).trim().split(" ").map(Number);
    return { cols: cols || 0, rows: rows || 0 };
  }

  /**
   * A bracketed paste into a pane, sending nothing. The text goes in on stdin:
   * as an argument, tmux would read a trailing `;` as the end of a command.
   */
  async pasteInto(paneId: string, text: string): Promise<void> {
    const target = paneIdTarget(paneId);
    const buffer = `muxnexus-conv-${process.pid}-${++this.pastes}`;
    await this.run(["load-buffer", "-b", buffer, "-"], text);
    await this.run(leavingHistory(target, ["paste-buffer", "-p", "-d", "-b", buffer, "-t", target]));
  }

  /** tmux key names (`Enter`, `C-c`, `1`) pressed in a pane, in turn. */
  async sendKeys(paneId: string, keys: string[]): Promise<void> {
    const target = paneIdTarget(paneId);
    if (keys.length > 0) await this.run(leavingHistory(target, ["send-keys", "-t", target, "--", ...keys]));
  }

  /** A window's active pane: where a key reaches a tab that runs no agent. */
  async activePane(windowId: string): Promise<string> {
    if (!WINDOW_ID.test(windowId)) throw new TmuxError(`not a window id: ${windowId}`);
    return (await this.run(["display-message", "-p", "-t", windowId, "#{pane_id}"])).trim();
  }

  /** A window's whole history as tmux keeps it, wrapped lines joined (`-J`). */
  async history(session: string, id: string, lines = 50_000): Promise<string> {
    return this.run(["capture-pane", "-p", "-J", "-S", `-${lines}`, "-t", await this.windowTarget(session, id)]);
  }

  /** Archive or bring back a workspace. Only a stamp: the session keeps running. */
  async setArchived(session: string, on: boolean): Promise<void> {
    const target = await this.target(session);
    await this.run(on ? ["set-option", "-t", target, "@muxnexus_archived", "1"] : ["set-option", "-u", "-t", target, "@muxnexus_archived"]);
  }

  async renameWindow(session: string, id: string, name: string): Promise<void> {
    const target = await this.windowTarget(session, id);
    await this.run(["rename-window", "-t", target, "--", name]);
    await this.run(["set-option", "-w", "-t", target, "@muxnexus_window_name", name]);
  }

  /**
   * The id of a window's note, stamping a fresh one the first time it is asked
   * for. Also where the window is, for the note's sidecar.
   */
  async noteOf(session: string, id: string): Promise<{ noteId: string; cwd: string }> {
    const target = await this.windowTarget(session, id);
    const [noteId, cwd] = (await this.run(["display", "-p", "-t", target, "#{@muxnexus_note}\t#{pane_current_path}"])).replace(/\n$/, "").split("\t");
    if (noteId) return { noteId, cwd: cwd ?? "" };
    const fresh = crypto.randomUUID();
    await this.run(["set-option", "-w", "-t", target, "@muxnexus_note", fresh]);
    await this.run(["set-option", "-w", "-t", target, "@muxnexus_note_empty", "1"]);
    return { noteId: fresh, cwd: cwd ?? "" };
  }

  /** The note a window wears, if any, and the conversations it answers to; nothing is stamped. */
  async noteStamp(session: string, id: string): Promise<{ noteId: string | null; conversations: string[] }> {
    const target = await this.windowTarget(session, id);
    const raw = await this.run(["display", "-p", "-t", target, "#{@muxnexus_note}\t#{@muxnexus_session}\t#{@muxnexus_from}"]);
    const [noteId, held, from] = raw.replace(/\n$/, "").split("\t");
    return { noteId: noteId || null, conversations: conversationIds(parseSession(held ?? ""), parseSession(from ?? "")) };
  }

  /** Every note some live window wears. */
  async wornNotes(): Promise<Set<string>> {
    const out = await this.run(["list-windows", "-a", "-F", "#{@muxnexus_note}"]).catch(() => "");
    return new Set(lines(out).filter(Boolean));
  }

  /** Put `noteId` on a window, in place of whatever it wore. */
  async stampNote(session: string, id: string, noteId: string, empty: boolean): Promise<void> {
    const target = await this.windowTarget(session, id);
    await this.run(["set-option", "-w", "-t", target, "@muxnexus_note", noteId]);
    await this.run(["set-option", "-w", "-t", target, "@muxnexus_note_empty", empty ? "1" : "0"]);
  }

  /** Take a deleted note off whatever window wears it, so that window's next note starts afresh. */
  async dropNote(noteId: string): Promise<void> {
    const out = await this.run(["list-windows", "-a", "-F", "#{window_id}\t#{@muxnexus_note}"]).catch(() => "");
    const ids = new Set(lines(out).map((l) => l.split("\t")).filter(([, n]) => n === noteId).map(([w]) => w));
    for (const w of ids) {
      await this.run(["set-option", "-wu", "-t", w, "@muxnexus_note"]);
      await this.run(["set-option", "-wu", "-t", w, "@muxnexus_note_empty"]);
    }
  }

  /** Whether the window wearing `noteId` has anything in its note, for the tab's mark. Gone windows are skipped. */
  async markNote(noteId: string, empty: boolean): Promise<void> {
    const out = await this.run(["list-windows", "-a", "-F", "#{window_id}\t#{@muxnexus_note}"]).catch(() => "");
    const ids = new Set(lines(out).map((l) => l.split("\t")).filter(([, n]) => n === noteId).map(([w]) => w));
    for (const w of ids) await this.run(["set-option", "-w", "-t", w, "@muxnexus_note_empty", empty ? "1" : "0"]);
  }

  /**
   * Stamp the sidebar position of each name, in the order given. A name that is
   * gone -- killed between the drag and now -- is skipped, not an error.
   */
  async setSessionOrder(names: readonly string[]): Promise<void> {
    const all = await this.rows();
    for (const [i, name] of names.entries()) {
      const row = all.find((r) => r.name === name);
      if (row) await this.run(["set-option", "-t", idTarget(row.id), "@muxnexus_order", String(i)]);
    }
  }

  /**
   * Rearrange a session's windows into `wanted` (window ids, in order). The ids
   * are turned into the indices they sit at right now, so an order made before
   * another device moved things still means the windows the user dragged.
   * `move-window` cannot be used: tmux refuses an occupied target index.
   */
  async reorderWindows(session: string, wanted: readonly string[]): Promise<void> {
    const target = await this.target(session);
    const out = await this.run(["list-windows", "-t", target, "-F", "#{window_index}\t#{window_id}"]);
    const at = new Map(lines(out).map((l) => {
      const [index, id] = l.split("\t");
      return [id, Number(index)] as const;
    }));
    const positions = [...at.values()].sort((a, b) => a - b);
    const indices = wanted.map((id) => at.get(id)).filter((i): i is number => i !== undefined);
    for (const [a, b] of swapPlan(positions, indices)) {
      await this.run(["swap-window", "-s", `${target}:${b}`, "-t", `${target}:${a}`]);
    }
  }

  /**
   * A new tab in `session`, in `folder`, running `command` and then a login
   * shell, as `newWindow` does: the window id, so a chat can follow the agent
   * that starts in it.
   */
  async spawnWindow(session: string, folder: string | null, command: string): Promise<string> {
    const target = `${await this.target(session)}:`;
    const shell = (await this.run(["show-options", "-gv", "default-shell"])).trim() || "/bin/sh";
    // tmux reads -c as a format: a folder's own # is doubled to stay a #. With
    // none, the workspace's folder -- left out, tmux would use the server's.
    const cwd = folder === null ? "#{session_path}" : folder.replaceAll("#", "##");
    const out = await this.run(["new-window", "-d", "-P", "-F", "#{window_id}", "-t", target, "-c", cwd, "--", shell, "-lic", `${command}; exec ${shellQuote(shell)} -l`]);
    return out.trim();
  }

  /** The window and session a pane belongs to: how a chat hook's pane becomes a member. */
  async windowOfPane(paneId: string): Promise<{ windowId: string; session: string } | null> {
    if (!/^%\d+$/.test(paneId)) return null;
    const out = await this.run(["display-message", "-p", "-t", paneId, "#{window_id}\t#{session_name}"]).catch(() => "");
    const [windowId, session] = out.replace(/\r?\n$/, "").split("\t");
    return windowId && session ? { windowId, session } : null;
  }

  /**
   * The agent a window runs, from its pane stamps: what chat delivery needs to
   * reach it. A Codex tab started without `--no-daemon` runs its hooks in the
   * shared daemon, so it carries no stamp; it is reported with `daemon` set,
   * because a chat can neither reach it nor hear from it.
   */
  async agentOfWindow(windowId: string): Promise<WindowAgentInfo | null> {
    if (!/^@\d+$/.test(windowId)) return null;
    const out = await this.run(["list-panes", "-t", windowId, "-F", WINDOW_AGENT_FORMAT]).catch(() => "");
    const rows = out.split("\n").filter(Boolean);
    // Only an unstamped codex pane needs its process's arguments read.
    const args: Record<string, string> = {};
    for (const row of rows) {
      const f = row.split("\t");
      if (!parseStamp(f[5] ?? "") && /(^|\/)codex$/i.test(f[1] ?? "")) args[f[0]!] = await codexArgsUnder(Number(f[6]));
    }
    return parseWindowAgent(rows, args);
  }

  /**
   * The window's agent (as `agentOfWindow` reads it), its active pane, and
   * what pane `paneId` shows, in one tmux call: tmux runs the three commands
   * one after another with nothing in between, so no key, redraw or new
   * conversation lands between the look-up and the capture. What the phone
   * writes is checked against this, right before the write. An unstamped
   * codex pane reads as the daemon's here (its arguments aren't read): either
   * way it names no conversation.
   */
  async snapshot(windowId: string, paneId: string): Promise<{ agent: WindowAgentInfo | null; active: string; ansi: string }> {
    if (!WINDOW_ID.test(windowId)) throw new TmuxError(`not a window id: ${windowId}`);
    const target = paneIdTarget(paneId);
    const mark = `muxnexus-snapshot-${crypto.randomUUID()}`;
    const out = await this.run([
      "list-panes", "-t", windowId, "-F", `${WINDOW_AGENT_FORMAT}\t#{pane_active}`, ";",
      "display-message", "-p", mark, ";",
      "capture-pane", "-p", "-e", "-t", target,
    ]);
    const at = out.indexOf(`${mark}\n`);
    if (at < 0) throw new TmuxError("snapshot: no capture");
    const rows = out.slice(0, at).split("\n").filter(Boolean);
    const active = rows.map((r) => r.split("\t")).find((f) => f[f.length - 1] === "1")?.[0] ?? "";
    return { agent: parseWindowAgent(rows), active, ansi: out.slice(at + mark.length + 1) };
  }

  /** Kill the whole server on this socket. Never throws (used by tests). */
  async killServer(): Promise<void> {
    try {
      await this.run(["kill-server"]);
    } catch {
      /* no server: nothing to do */
    }
  }
}

/** A session id as a tmux target. */
function idTarget(id: number): string {
  return `$${id}`;
}

/** A pane id (`%5`) as a target. */
function paneIdTarget(paneId: string): string {
  if (!/^%\d+$/.test(paneId)) throw new TmuxError(`not a pane id: ${paneId}`);
  return paneId;
}

/**
 * `command`, run after leaving the history `scroll` opened, in one tmux call.
 * In the history, keys go to copy mode while a paste goes past it to the
 * program, and a capture shows the program's screen either way: an answer
 * would be read off one and typed into the other.
 */
function leavingHistory(target: string, command: string[]): string[] {
  return ["if-shell", "-F", "-t", target, "#{pane_in_mode}", `send-keys -X -t ${target} cancel`, ";", ...command];
}

/** tmux socket selection flags: `-S path` wins over `-L name`; neither means tmux's default. */
export function socketArgs(socketName?: string, socketPath?: string): string[] {
  if (socketPath) return ["-S", socketPath];
  if (socketName) return ["-L", socketName];
  return [];
}

function lines(out: string): string[] {
  return out.split("\n").filter((l) => l.length > 0);
}
