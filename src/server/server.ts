// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Aditya Wirya Darma. Additional terms: see NOTICE.

import type { HTMLBundle, ServerWebSocket } from "bun";
import type { ClientMessage, DetachReason, NewWindowAgent, ServerMessage, ServerSettings, SessionInfo, SwapHolder, SwapNotice, SystemStats } from "../shared/protocol";
import { createSettingsStore, scanRepos, type SettingsStore } from "./settings";
import { categoryProfile, profileLabel, type UsageReader } from "./usage";
import { splitCategory } from "../shared/category";
import { SEARCH_LIMITS } from "../shared/chat";
import { stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { CmuxMirror } from "./cmux";
import { attachSession, type PtyHandle } from "./pty";
import { shellQuote, Tmux } from "./tmux";
import { createNoteStore, isNoteId, pickOrphan } from "./notes";
import { claudeAdapter, codexAdapter } from "./chat/adapters";
import { boardMessage } from "./board";
import { isThisMachine, parseFocusRequest } from "./focus";
import { createChatService, isLoopback, parseChatMessage, parseHookRequest, type ChatService, type WindowLive } from "./chat/service";
import { createImageStore, sniff } from "./chat/images";
import { createPasteStore } from "./pastes";
import { createUploadStore, MAX_UPLOAD } from "./uploads";
import type { Attached } from "./conversation/actions";
import { GENERIC_KEYS } from "./conversation/actions";
import { createConversationHub } from "./conversation/hub";
import { readPage } from "./conversation/reader";
import { isSubscription, type Pusher } from "./push";
import { createAgentWatch } from "./push-watch";
import type { ConvError, ConvItem } from "../shared/conversation";
import { createChatStore, isChatId } from "./chat/store";
import type { DockerReader } from "./docker";
import type { MemoryReader, MemoryReading } from "./memory";
import type { VitalsSampler } from "./vitals";

/**
 * What a new window runs for each agent the client may ask for. The client only
 * ever names one: with no authentication in front of this server, a command
 * line taken from the wire would be a shell for anyone who can reach it.
 */
// `--no-daemon` because Codex otherwise runs hooks in its shared daemon, which
// holds another terminal's $TMUX_PANE: the tab would never show its status.
// Inline, because its alternate screen never reaches tmux's history, so there
// would be nothing to scroll. `command` skips scripts/codex-tmux.zsh, which
// would add the same flags again -- and Codex refuses --no-daemon twice.
// A new Claude tab takes its account from the session's environment, which a
// `[Work]`-style tag set when the session was made (categoryProfile).
const AGENTS: Record<NewWindowAgent, string> = { codex: `command codex --no-daemon -c 'tui.alternate_screen="never"'`, claude: "claude" };

/** A tab as the conversation view names it: tmux's window id (`@12`), never a position or a name. */
const isWindowId = (x: unknown): x is string => typeof x === "string" && /^@\d+$/.test(x);
/** A request id the client picks, echoed in its answer. */
const isReq = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 64;
/** A byte offset into a conversation file. */
const isOffset = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
/** A message's words: as much as a note may paste. */
const isText = (x: unknown): x is string => typeof x === "string" && x.length <= 100_000;
/** A conversation id or a dialog's fingerprint: short tokens the server sent. */
const isToken = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 256;
/** A message's attachments: the names the upload route gave, a few at most. */
const isAttachments = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 10 && x.every((n) => typeof n === "string" && n.length > 0 && n.length <= 200);

/** What a Codex started from a chat is told first: enough to start its thread, nothing to do. */
const CODEX_OPENING = "You've been added to a muxnexus group chat. Nothing to do yet: reply only with the word ready. Chat messages will arrive here, each headed [muxnexus · …].";

export interface ServerOptions {
  /** Addresses to listen on, all sharing one port. The first is the one reported. */
  hosts: string[];
  port: number;
  socketName?: string;
  /** tmux `-S` socket path; takes precedence over `socketName`. */
  socketPath?: string;
  pollMs?: number;
  index?: HTMLBundle;
  /** Optional cmux parity: mirror browser-created sessions as cmux workspaces. */
  mirror?: CmuxMirror;
  /** Extra names this server answers to, beyond `host` and loopback (`--allow-host`). */
  allowHosts?: string[];
  /**
   * Optional quota panel. Absent, no timer runs and nothing is read: the tests
   * create servers constantly and must not spawn `security` or reach the network.
   */
  usage?: UsageReader;
  usageMs?: number;
  /**
   * The cheap readings -- memory, swap, CPU, the alarm level -- taken whether or
   * not anyone is looking, so the swap nudge can fire with every panel shut.
   * Absent, nothing is sampled and no notice is sent: the tests create servers
   * constantly and must not spawn `vm_stat`.
   */
  vitals?: VitalsSampler;
  /**
   * The costly reading -- every process and its footprint, charged to tabs --
   * made from this server's tmux. Read only on demand: while a client's app list
   * is in view (every `systemMs`), while one shows memory on its tabs (every
   * `memoryMs`), and while urgent (every `urgentMemoryMs`, to name the biggest).
   */
  memory?: (tmux: Tmux) => MemoryReader;
  systemMs?: number;
  memoryMs?: number;
  urgentMemoryMs?: number;
  /** The overview's Docker tab, on the same terms: read only while some client has the tab open. */
  docker?: DockerReader;
  dockerMs?: number;
  /**
   * The Claude config dirs on this machine. A session created here whose tag
   * names one (`[Work] ...`) starts with `CLAUDE_CONFIG_DIR` set to it, so
   * `claude` inside it spends that account. Absent, nothing is set: the tests
   * must not depend on which profiles the machine running them has.
   */
  profiles?: () => string[];
  /**
   * Asked as each client connects: one line worth telling them, or null. Used
   * for the waiting-restore notice. Absent, nothing is sent and nothing is read,
   * so the tests never touch the snapshot directory.
   */
  hint?: () => Promise<string | null>;
  /** Where window notes are kept; `~/.local/share/muxnexus/notes` when absent. */
  notesDir?: string;
  /**
   * Where group chats are kept. Absent, chats are off: no hook endpoint, no
   * delivery timer -- the tests create servers constantly and must not read
   * or deliver anything of the user's.
   */
  chatsDir?: string;
  /** Notifications to the devices that asked: absent, no push. */
  push?: Pusher;
  /** Where images pasted into a terminal are saved. Absent, there is no paste route. */
  pastesDir?: string;
  /** Where files attached in the conversation view that aren't images are saved. Absent (or no `pastesDir`), there is no upload route. */
  uploadsDir?: string;
  /** This server's settings; `~/.config/muxnexus/settings.json` when absent. */
  settings?: SettingsStore;
}

export interface RunningServer {
  port: number;
  stop(): void;
}

interface ConnData {
  /** Opened from this machine, so POST /api/focus may move it. */
  local: boolean;
  pty: PtyHandle | null;
  session: string | null;
  /** The attached session's id (`$3`): what `session` is re-derived from after a rename. */
  sessionId: string | null;
  /** The last `state` this socket was sent, so each gets every change exactly once. */
  sentState: string | null;
  cols: number;
  rows: number;
  attachSeq: number;
  /** The split-pane view this socket is attached through (`$7`), removed when it detaches. */
  view: string | null;
  /** The wheel opened the pane's history; the next keystroke closes it first. */
  scrolled: boolean;
  /** Keystrokes held while that closes, so they still arrive in order. */
  typing: Promise<void> | null;
  /** This client has the system overview open. */
  system: boolean;
  /** ...and its app list in view, which is what the process list is read for. */
  list: boolean;
  /** This client shows memory on its tabs. */
  memory: boolean;
  /** This client has the overview's Docker tab open. */
  docker: boolean;
  /** This client shows the chat list, and which chat it has open. */
  chats: boolean;
  chatOpen: string | null;
  /** What it was last sent of each, so a change goes out once. */
  sentChats: string | null;
  sentChat: string | null;
  /** Its user is at it now (the page in front, touched lately): no notification goes out while one is. */
  active: boolean;
  /** When it last said so: a phone locked without a word (iOS keeps the socket looking open) stops counting soon after. */
  activeAt: number;
}

type Socket = ServerWebSocket<ConnData>;

/** How often the agents' states are read for notifications, with a device subscribed. */
const PUSH_WATCH_MS = 3000;
/** A page says it is in use every 15 s while it is: one silent for longer than this is taken as away. */
const PRESENCE_MS = 45_000;
/** How long after Change account the tab's pane is looked at for Claude's account question: its start and a first send. */
const MOVE_LOOK_MS = 30_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * The name part of a Host header or a configured address: lowercased, port
 * removed, IPv6 unbracketed. A bare IPv6 address has no port to strip -- only
 * the bracketed form may carry one.
 */
function hostOnly(value: string): string {
  const v = value.trim().toLowerCase();
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    return end === -1 ? v.slice(1) : v.slice(1, end);
  }
  const first = v.indexOf(":");
  if (first === -1) return v;
  if (v.indexOf(":", first + 1) !== -1) return v; // bare IPv6
  return v.slice(0, first);
}

/** Every name this server answers to: what it is bound to, loopback, and `--allow-host`. */
export function allowedHostList(hosts: readonly string[], extra: readonly string[] = []): string[] {
  return [...hosts, "localhost", "127.0.0.1", "::1", ...extra];
}

/**
 * Whether a request's Host header names this server.
 *
 * Bun's dev server does this check itself, but it accepts only the address the
 * server is bound to -- never the MagicDNS name a phone actually types -- so we
 * turn it off (`development.hmr`) and do our own. It is not authentication: it
 * is the DNS-rebinding guard that check was providing. Comparing Origin to Host
 * cannot replace it, because an attacker serving from their own domain on this
 * port controls both headers and they agree.
 */
export function hostAllowed(host: string | null, allowed: readonly string[]): boolean {
  if (host === null) return false;
  const name = hostOnly(host);
  if (name === "") return false;
  return allowed.some((a) => hostOnly(a) === name);
}

/** Sent as their own type: a browser shows these and runs nothing in them. */
const SHOWN_AS_IS = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]);

/**
 * A local file a program linked to (`file:///...`), for the browser to show.
 * Anything but a picture or a PDF goes as plain text -- Bun would call a `.ts`
 * file MPEG video -- and all of it in a sandbox: an HTML or SVG file served as
 * itself would run as this page, and this page can type into every terminal.
 */
async function serveFile(path: string | null): Promise<Response> {
  const notFound = new Response("Not found", { status: 404 });
  if (!path || !isAbsolute(path)) return notFound;
  if (!(await stat(path).catch(() => null))?.isFile()) return notFound;
  const file = Bun.file(path);
  const type = file.type.split(";")[0];
  return new Response(file, {
    headers: {
      "Content-Type": SHOWN_AS_IS.has(type) ? type : "text/plain; charset=utf-8",
      "Content-Security-Policy": "sandbox",
      "X-Content-Type-Options": "nosniff",
      // Where a relative reference led: a pane re-reading the file asks for
      // this, not the reference, which moves with the window's directory.
      "X-File-Path": encodeURIComponent(path),
    },
  });
}

/**
 * NOTICE then LICENSE, as one plain-text page: where the Display modal's About
 * links. Read from this checkout rather than linked to gnu.org, so it works
 * offline and carries the additional terms the GNU copy doesn't have.
 */
async function licencePage(): Promise<Response> {
  const root = new URL("../../", import.meta.url);
  const [notice, licence] = await Promise.all(
    ["NOTICE", "LICENSE"].map((name) => Bun.file(new URL(name, root)).text()),
  );
  return new Response(`${notice}\n\n${licence}`, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" },
  });
}

/**
 * How a chat starts a Claude as `profile`. None chosen inherits the
 * workspace's: a `[Work]` workspace sets its tabs' CLAUDE_CONFIG_DIR. The
 * default profile is started with the variable unset, never pointed at
 * ~/.claude: its config is ~/.claude.json, outside that folder, and a Claude
 * pointed there finds none and starts as a fresh install.
 */
/**
 * A new Claude tab's command: the account its workspace's group names *now*.
 * The session's environment was set from the tag it had when it was made, and
 * Move to group changes the tag, not that environment.
 */
/** The lines holding `query` (any case), the last `limit` of them, each cut to 300 characters. */
export function historyMatches(text: string, query: string, limit = 40): { lines: string[]; total: number } {
  const q = query.toLowerCase();
  const hits = text.split("\n").filter((l) => l.toLowerCase().includes(q)).map((l) => l.trimEnd().slice(0, 300));
  return { lines: hits.slice(-limit), total: hits.length };
}

export function tabClaudeCommand(label: string, dirs: readonly string[], home: string = homedir()): string {
  const want = splitCategory(label)?.category.toLowerCase();
  return want && dirs.some((d) => profileLabel(d) === want) ? claudeCommand(want, dirs, home) : "claude";
}

export function claudeCommand(profile: string | undefined, dirs: readonly string[], home: string = homedir()): string {
  if (!profile) return "claude";
  const dir = dirs.find((d) => profileLabel(d) === profile);
  if (!dir) throw new Error(`no Claude profile named ${profile}`);
  return dir === join(home, ".claude") ? "env -u CLAUDE_CONFIG_DIR claude" : `CLAUDE_CONFIG_DIR=${shellQuote(dir)} claude`;
}

/**
 * Where an agent started from a chat opens: a full path, or `~` for home; null
 * for its workspace's own folder, the way a new tab opens.
 */
export async function spawnFolder(folder: string, home: string = homedir()): Promise<string | null> {
  const f = folder.trim();
  if (!f) return null;
  const path = f === "~" || f.startsWith("~/") ? join(home, f.slice(2)) : f;
  if (!isAbsolute(path)) throw new Error(`not a folder: ${f}. Use a full path like ~/github/shop-orders, or leave it empty for the workspace's own folder`);
  if (!(await stat(path).catch(() => null))?.isDirectory()) throw new Error(`no such folder: ${path}`);
  return path;
}

export function createServer(opts: ServerOptions): RunningServer {
  const tmux = new Tmux(opts.socketName, opts.socketPath);

  function manifest(): Response {
    const m = {
      name: "muxnexus", short_name: "muxnexus", start_url: "/", scope: "/", display: "standalone",
      background_color: "#1e2127", theme_color: "#1e2127",
      icons: [{ src: "/icon-180.png", sizes: "180x180", type: "image/png" }],
    };
    return new Response(JSON.stringify(m), { headers: { "content-type": "application/manifest+json", "cache-control": "no-cache" } });
  }

  async function linkedFile(url: URL): Promise<Response> {
    let path = url.searchParams.get("path");
    if (path?.startsWith("~/")) path = resolve(homedir(), path.slice(2));
    if (path && !isAbsolute(path)) {
      const id = url.searchParams.get("window");
      if (!id || !/^@\d+$/.test(id)) return new Response("Not found", { status: 404 });
      // Resolve on the execution host, against this terminal's active pane.
      // An absent/deleted window must never fall back to the server's own cwd.
      const cwd = (await tmux.run(["display-message", "-p", "-t", id, "#{pane_current_path}"]).catch(() => "")).replace(/\r?\n$/, "");
      if (!isAbsolute(cwd)) return new Response("Not found", { status: 404 });
      path = resolve(cwd, path);
    }
    return serveFile(path);
  }
  const notes = createNoteStore(opts.notesDir);
  const settings = opts.settings ?? createSettingsStore();
  /**
   * Note requests run one at a time, in the order they arrived: a save sent a
   * moment before the list is asked for must be in the list, and the socket's
   * messages are otherwise handled side by side.
   */
  let noteQueue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = noteQueue.then(fn, fn);
    noteQueue = run.catch(() => {});
    return run;
  };
  // A server stopped between opening a view and its first output never let tmux
  // clean it up; nothing can be attached through one of ours before we start.
  void tmux.sweepViews().catch(() => {});
  const clients = new Set<Socket>();
  const allowedHosts = allowedHostList(opts.hosts, opts.allowHosts ?? []);
  /** The last quota read, so a socket opening between polls is not blank for a minute. */
  let lastUsage: ServerMessage | null = null;

  /**
   * The note a window wears, stamping one the first time. A window whose note
   * is blank and whose conversation an earlier tab left a written note beside
   * -- a tab that died, its conversation resumed here -- wears that one
   * instead. A note a live window wears is never taken, and a written one is
   * never replaced.
   */
  async function noteFor(session: string, id: string): Promise<string> {
    const { noteId, conversations } = await tmux.noteStamp(session, id);
    if (conversations.length) {
      if (!noteId || (await notes.read(noteId)).text.trim() === "") {
        const orphan = pickOrphan(await notes.list(), await tmux.wornNotes(), conversations);
        if (orphan) {
          await tmux.stampNote(session, id, orphan, false);
          return orphan;
        }
      }
      if (noteId) await notes.link(noteId, conversations);
    }
    return noteId ?? (await tmux.noteOf(session, id)).noteId;
  }

  // Notes written before conversations were recorded: tied to their windows'
  // now, so a tab that dies from here on still leaves one that can be found.
  void inTurn(async () => {
    for (const s of await tmux.listSessions().catch(() => [])) {
      for (const w of s.windows) {
        if (!w.noteId || !w.conversation) continue;
        const { conversations } = await tmux.noteStamp(s.name, w.id).catch(() => ({ conversations: [] as string[] }));
        await notes.link(w.noteId, conversations).catch(() => {});
      }
    }
  });

  function send(ws: Socket, m: ServerMessage) {
    if (ws.readyState === WebSocket.OPEN) ws.sendText(JSON.stringify(m));
  }

  /**
   * Show each session under its cmux workspace's current title, so renaming a
   * workspace is reflected straight away instead of waiting for a new tab. A
   * stamped session whose workspace is gone is marked: it still runs, but
   * nothing in cmux corresponds to it any more.
   */
  async function label(sessions: SessionInfo[]): Promise<SessionInfo[]> {
    const mirror = opts.mirror;
    const known = sessions.some((s) => s.workspaceId || s.windows.some((w) => w.surfaceId));
    if (!mirror || !known) return sessions;
    const [titles, tabs] = await Promise.all([
      mirror.workspaceTitles().catch(() => new Map<string, string>()),
      mirror.surfaceTitles().catch(() => new Map<string, string>()),
    ]);
    if (titles.size === 0 && tabs.size === 0) return sessions; // cmux unreachable
    return sessions.map((s) => {
      const windows = s.windows.map((w) => {
        const tab = w.surfaceId ? tabs.get(w.surfaceId) : undefined;
        return tab ? { ...w, label: tab } : w;
      });
      if (!s.workspaceId) return { ...s, windows };
      const title = titles.get(s.workspaceId);
      return title ? { ...s, windows, label: title } : { ...s, windows, orphan: true };
    });
  }

  /**
   * Point each attached client at its session's current name. The tmux client in
   * the PTY follows a rename by itself; the name every other command addresses
   * does not, so it is re-derived from the id on every read. Runs before the
   * `state` broadcast, so no client sees a list its own session is missing from.
   */
  function followRenames(sessions: SessionInfo[]) {
    for (const ws of clients) {
      const s = ws.data.sessionId ? sessions.find((x) => x.id === ws.data.sessionId) : undefined;
      if (!s || s.name === ws.data.session) continue;
      ws.data.session = s.name;
      send(ws, { t: "renamed", session: s.name });
    }
  }

  /** The tmux server the last `state` was read from: window ids mean something only under it. */
  let tmuxServerId: string | null = null;

  /** Re-read tmux state and send it to each socket that has not seen it yet. */
  async function readState(): Promise<void> {
    const read = await tmux.listState().catch(() => ({ sessions: [] as SessionInfo[], tmuxServer: null }));
    tmuxServerId = read.tmuxServer;
    lastSessions = read.sessions;
    lastSessionsAt = Date.now();
    const sessions = await label(read.sessions);
    followRenames(sessions);
    const json = JSON.stringify({
      t: "state",
      sessions,
      ...(read.tmuxServer ? { tmuxServer: read.tmuxServer } : {}),
    } satisfies ServerMessage);
    for (const ws of clients) {
      if (ws.data.sentState === json || ws.readyState !== WebSocket.OPEN) continue;
      ws.data.sentState = json;
      ws.sendText(json);
    }
    // A member's state shows in its chat: what changed here may change a chat view.
    void pushChats();
  }

  // ---------------------------------------------------------------------------
  // Group chats. The room is the chat service; this is its plumbing: the
  // agents' states it waits on, the timer that delivers whether or not a
  // browser is open, and what each browser is sent.

  /** The last state read, so delivery doesn't read tmux twice in a second. */
  let lastSessions: SessionInfo[] = [];
  let lastSessionsAt = 0;

  async function chatStates(): Promise<Map<string, WindowLive>> {
    if (Date.now() - lastSessionsAt > 1000) {
      const read = await tmux.listState().catch(() => null);
      if (read) {
        lastSessions = read.sessions;
        lastSessionsAt = Date.now();
      }
    }
    const out = new Map<string, WindowLive>();
    for (const s of lastSessions) {
      for (const w of s.windows) out.set(w.id, { ...(w.agent ? { state: w.agent.state } : {}), session: s.name });
    }
    return out;
  }

  const chat: ChatService | null = opts.chatsDir
    ? createChatService({
        store: createChatStore(opts.chatsDir),
        tmux,
        states: chatStates,
        windows: async () => {
          await chatStates();
          return lastSessions.flatMap((s) => s.windows.map((w) => w.id));
        },
        adapters: { claude: claudeAdapter(), codex: codexAdapter() },
        closeWindow: async (windowId) => {
          // By the session it is in now: it may have moved since it joined.
          lastSessionsAt = 0;
          await chatStates();
          const s = lastSessions.find((x) => x.windows.some((w) => w.id === windowId));
          if (s) await tmux.killWindow(s.name, windowId);
        },
        spawn: async (req) => {
          const folder = await spawnFolder(req.folder);
          // Codex starts its thread on its first turn, and a chat can only queue to a
          // thread: a spawned Codex gets one short opening turn so the chat can reach it.
          let command = `${AGENTS.codex} ${shellQuote(CODEX_OPENING)}`;
          if (req.kind === "claude") command = claudeCommand(req.profile, opts.profiles?.() ?? []);
          return tmux.spawnWindow(req.session, folder, command);
        },
      })
    : null;

  /** Send each chat subscriber the list, and each open chat its view, when they changed. */
  async function pushChats(): Promise<void> {
    if (!chat) return;
    const want = [...clients].filter((ws) => ws.readyState === WebSocket.OPEN && (ws.data.chats || ws.data.chatOpen));
    if (want.length === 0) return;
    const list = JSON.stringify({ t: "chats", chats: await chat.summaries() } satisfies ServerMessage);
    const views = new Map<string, string>();
    for (const ws of want) {
      if (ws.data.chats && ws.data.sentChats !== list) {
        ws.data.sentChats = list;
        ws.sendText(list);
      }
      const id = ws.data.chatOpen;
      if (!id) continue;
      if (!views.has(id)) {
        const v = await chat.view(id);
        views.set(id, v ? JSON.stringify({ t: "chat", ...v } satisfies ServerMessage) : "");
      }
      const json = views.get(id)!;
      if (json && ws.data.sentChat !== json) {
        ws.data.sentChat = json;
        ws.sendText(json);
      }
    }
  }

  let chatTicking = false;
  /** One delivery pass, unless one is running or (unforced) there is nothing to do. */
  async function chatTick(force = false): Promise<void> {
    if (!chat || chatTicking || (!force && !chat.busy())) return;
    chatTicking = true;
    try {
      const changed = await chat.tick();
      if (changed.length) await pushChats();
    } catch (e) {
      console.warn(`chat delivery: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      chatTicking = false;
    }
  }
  // Agents talk while no browser is open, so delivery has its own timer; it
  // reads nothing while nothing waits. A restart picks up where it left off.
  const chatTimer = chat ? setInterval(() => void chatTick(), 1500) : undefined;
  if (chat) void chat.ready().then(() => chatTick(true));

  /** The tab hook's door: loopback only, never a browser page. */
  async function chatHook(req: Request, ip: { address: string } | null): Promise<Response> {
    if (!chat) return new Response("Not found", { status: 404 });
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    if (req.headers.get("origin") !== null || !isLoopback(ip?.address)) return new Response("Forbidden", { status: 403 });
    const body = parseHookRequest(await req.json().catch(() => null));
    if (!body) return new Response("Bad request", { status: 400 });
    const r = await chat.hook(body);
    void chatTick(true);
    void pushChats();
    return Response.json(r);
  }

  /**
   * POST /api/focus { pane }: show that pane's window in the pages open on this machine,
   * as a click in the sidebar would. For a program on this Mac (the desk board's feeder),
   * never a browser page; a page on a phone or tablet is not moved.
   */
  async function focusPane(req: Request, ip: { address: string } | null): Promise<Response> {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    // The same rebinding guard as the socket's, then: no browser page, and only this machine
    // (over loopback or its own Tailscale address, whichever the server listens on).
    if (!hostAllowed(req.headers.get("host"), allowedHosts)) return new Response("Forbidden: unrecognised Host", { status: 403 });
    if (req.headers.get("origin") !== null || !isThisMachine(ip?.address)) return new Response("Forbidden", { status: 403 });
    const body = parseFocusRequest(await req.json().catch(() => null));
    if (!body) return new Response("Bad request", { status: 400 });
    const where = await tmux.windowOfPane(body.pane);
    if (!where) return new Response("No such pane", { status: 404 });
    // tmux names whichever session holding the window it likes, which can be a split pane's
    // hidden view or a grouped tab; the page needs the session its sidebar lists.
    const shown = (await tmux.listState()).sessions.find((s) => s.windows.some((w) => w.id === where.windowId));
    const session = shown?.name ?? where.session;
    const message: ServerMessage = { t: "focus", session, windowId: where.windowId };
    const json = JSON.stringify(message);
    let pages = 0;
    for (const ws of clients) {
      if (!ws.data.local || ws.readyState !== WebSocket.OPEN) continue;
      ws.sendText(json);
      pages++;
    }
    return Response.json({ session, windowId: where.windowId, pages });
  }

  const images = opts.chatsDir ? createImageStore(opts.chatsDir) : null;

  /**
   * Pasted chat images: POST /api/chat/image/<chat> with the bytes, GET
   * /api/chat/image/<chat>/<name>. A page of this server only: no other site
   * may post one or learn that one exists.
   */
  async function chatImage(req: Request, url: URL): Promise<Response> {
    if (!chat || !images) return new Response("Not found", { status: 404 });
    if (!hostAllowed(req.headers.get("host"), allowedHosts)) return new Response("Forbidden: unrecognised Host", { status: 403 });
    const site = req.headers.get("sec-fetch-site");
    if (site !== null && site !== "same-origin" && site !== "none") return new Response("Forbidden: cross-site", { status: 403 });
    const [, , , , id, name] = url.pathname.split("/");
    if (!id || !isChatId(id) || !(await chat.view(id))) return new Response("No such chat", { status: 404 });
    if (req.method === "POST" && !name) {
      const origin = req.headers.get("origin");
      if (origin !== null) {
        try { if (new URL(origin).host !== req.headers.get("host")) return new Response("Forbidden: cross-origin", { status: 403 }); } catch { return new Response("Forbidden", { status: 403 }); }
      }
      const length = Number(req.headers.get("content-length") ?? 0);
      if (length > 11 * 1024 * 1024) return Response.json({ ok: false, error: "That image is too large." }, { status: 413 });
      const saved = await images.save(id, new Uint8Array(await req.arrayBuffer()));
      return saved.ok ? Response.json({ ok: true, name: saved.name, path: saved.path, url: `/api/chat/image/${id}/${saved.name}` }) : Response.json({ ok: false, error: saved.error }, { status: saved.status });
    }
    if (req.method === "GET" && name) {
      const got = await images.read(id, name);
      return got ? new Response(got.bytes as unknown as BodyInit, { headers: { "content-type": got.type, "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable" } }) : new Response("Not found", { status: 404 });
    }
    return new Response("Method not allowed", { status: 405 });
  }

  const pastes = opts.pastesDir ? createPasteStore(opts.pastesDir) : null;
  const uploads = opts.uploadsDir ? createUploadStore(opts.uploadsDir) : null;

  /** The conversation view's subscriptions: its timer runs only while some socket has one open. */
  const conv = createConversationHub({ tmux });

  // ---------------------------------------------------------------------------
  // Notifications: with a device subscribed, the agents' states are read whether or not a browser is open.
  const watch = opts.push ? createAgentWatch({
    async sessions() {
      if (Date.now() - lastSessionsAt > 1000) {
        const read = await tmux.listState();
        lastSessions = read.sessions;
        lastSessionsAt = Date.now();
      }
      return label(lastSessions);
    },
    async items(windowId) {
      const info = await tmux.agentOfWindow(windowId);
      const path = info?.kind === "claude" ? info.conversation?.transcriptPath : info?.thread?.path;
      if (!info?.kind || !path) return [];
      const page = await readPage(info.kind, path, { limit: 30 });
      // Raw rows: a step's result is its own row, joined here so a step answered is not taken as waiting.
      const done = new Set(page.items.filter((i) => i.kind === "step-result").map((i) => i.id));
      return page.items.flatMap((i): ConvItem[] => (i.kind === "step-result" ? [] : i.kind === "step" && done.has(i.id) ? [{ ...i, result: { ok: true, output: "", at: i.at } }] : [i]));
    },
    present: () => [...clients].some((ws) => ws.data.active && Date.now() - ws.data.activeAt < PRESENCE_MS && ws.readyState === WebSocket.OPEN),
    send: (m) => opts.push!.send(m),
  }) : null;
  let watching = false;
  let subscribed = 0;
  const pushTimer = watch ? setInterval(() => {
    // Not watched with nobody subscribed: what changed meanwhile is no news to the first device that subscribes.
    const now = opts.push!.count();
    if (now > 0 && subscribed === 0) watch.reset();
    subscribed = now;
    if (watching || now === 0) return;
    watching = true;
    void watch().catch(() => {}).finally(() => { watching = false; });
  }, PUSH_WATCH_MS) : undefined;

  /**
   * An image pasted into a terminal: POST /api/paste-image with the bytes, and
   * the answer is the path it was saved at, on this machine. A page of this
   * server only, as for chat images.
   */
  async function pasteImage(req: Request): Promise<Response> {
    if (!pastes) return new Response("Not found", { status: 404 });
    const refused = postRefused(req);
    if (refused) return refused;
    const length = Number(req.headers.get("content-length") ?? 0);
    if (length > 11 * 1024 * 1024) return Response.json({ ok: false, error: "That image is too large." }, { status: 413 });
    const saved = await pastes.save(new Uint8Array(await req.arrayBuffer()));
    return saved.ok ? Response.json({ ok: true, path: saved.path }) : Response.json({ ok: false, error: saved.error }, { status: saved.status });
  }

  /** Why a POST of a file is refused, or null: a page of this server only, never another site's. */
  function postRefused(req: Request): Response | null {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    if (!hostAllowed(req.headers.get("host"), allowedHosts)) return new Response("Forbidden: unrecognised Host", { status: 403 });
    const site = req.headers.get("sec-fetch-site");
    if (site !== null && site !== "same-origin" && site !== "none") return new Response("Forbidden: cross-site", { status: 403 });
    const origin = req.headers.get("origin");
    if (origin !== null) {
      try { if (new URL(origin).host !== req.headers.get("host")) return new Response("Forbidden: cross-origin", { status: 403 }); } catch { return new Response("Forbidden", { status: 403 }); }
    }
    return null;
  }

  /**
   * A file attached in the conversation view: POST /api/upload?name=<its own name> with the bytes. An image (by its
   * bytes) goes to the paste store, as a path an agent takes as the image; anything else to the upload store, as a
   * path it reads. The answer is the name a Send attaches it by, its path (for the page to show it), and which it is.
   */
  async function upload(req: Request, url: URL): Promise<Response> {
    if (!pastes || !uploads) return new Response("Not found", { status: 404 });
    const refused = postRefused(req);
    if (refused) return refused;
    const length = Number(req.headers.get("content-length") ?? 0);
    if (length > MAX_UPLOAD + 1024) return Response.json({ ok: false, error: "That file is too large." }, { status: 413 });
    const bytes = new Uint8Array(await req.arrayBuffer());
    const image = sniff(bytes) !== null;
    const saved = image ? await pastes.save(bytes) : await uploads.save(bytes, (url.searchParams.get("name") ?? "").slice(0, 255));
    return saved.ok ? Response.json({ ok: true, name: saved.name, path: saved.path, image }) : Response.json({ ok: false, error: saved.error }, { status: saved.status });
  }

  /**
   * The files a message's attachments name, each looked up in the store whose name it is: images to paste as paths,
   * other files to name in the words. Null when a name is neither store's, or its file is gone (a week old).
   */
  async function attachedOf(names: string[]): Promise<Attached | null> {
    const images: string[] = [];
    const files: string[] = [];
    for (const name of names) {
      const image = pastes?.pathOf(name) ?? null;
      const path = image ?? uploads?.pathOf(name) ?? null;
      if (!path || !(await stat(path).catch(() => null))?.isFile()) return null;
      (image ? images : files).push(path);
    }
    return { images, files };
  }

  let polling: Promise<void> | null = null;
  let pollAgain: Promise<void> | null = null;

  /**
   * One read at a time. Reads overlapped when cmux was slow, and the older one
   * could finish last and broadcast state from before the newer. A call that
   * arrives mid-read may be reporting a change that read began too early to
   * see, so it gets exactly one more read after it -- shared by every caller
   * that arrives meanwhile.
   */
  function poll(): Promise<void> {
    if (!polling) {
      polling = readState().finally(() => { polling = null; });
      return polling;
    }
    // After the current read however it ended: a failed one must not strand
    // every later caller on a promise that never re-polls.
    pollAgain ??= polling.catch(() => {}).then(() => {
      pollAgain = null;
      return poll();
    });
    return pollAgain;
  }

  function detach(ws: Socket) {
    const pty = ws.data.pty;
    ws.data.pty = null;
    ws.data.session = null;
    ws.data.sessionId = null;
    pty?.kill();
    dropView(ws);
  }

  function dropView(ws: Socket) {
    const view = ws.data.view;
    ws.data.view = null;
    if (view) void tmux.closeView(view).catch(() => {});
  }

  async function attach(ws: Socket, session: string) {
    if (ws.data.session === session && ws.data.pty && !ws.data.pty.exited) return;
    const seq = ++ws.data.attachSeq;
    let target: string;
    try {
      target = await tmux.target(session);
    } catch (e) {
      return send(ws, { t: "error", message: e instanceof Error ? e.message : String(e) });
    }
    // a newer attach superseded this one, or the socket closed while resolving
    if (seq !== ws.data.attachSeq || !clients.has(ws)) return;
    detach(ws);
    startClient(ws, target, session);
  }

  /**
   * A split pane's terminal: a tmux client on a private view of window `id`.
   * The view is made before the old client goes, and dropped again if the
   * socket moved on meanwhile -- the same race `attach` guards against, except
   * that losing it here would leave a session behind rather than a client.
   */
  async function attachView(ws: Socket, session: string, id: string) {
    const seq = ++ws.data.attachSeq;
    let view: string;
    try {
      view = await tmux.openView(session, id);
    } catch (e) {
      return send(ws, { t: "error", message: e instanceof Error ? e.message : String(e) });
    }
    if (seq !== ws.data.attachSeq || !clients.has(ws)) {
      await tmux.closeView(view).catch(() => {});
      return;
    }
    detach(ws);
    ws.data.view = view;
    // tmux only redraws for an attached client, so output means the view has
    // one -- and from then on tmux may remove it, which it must not do before.
    startClient(ws, view, session, () => void tmux.releaseView(view).catch(() => {}));
  }

  /** Run a tmux client for `ws` on `target`, a session id; `session` is its sidebar name. */
  function startClient(ws: Socket, target: string, session: string, onFirstOutput?: () => void) {
    let seen = false;
    const handle: PtyHandle = attachSession({
      target,
      socketName: opts.socketName,
      socketPath: opts.socketPath,
      cols: ws.data.cols,
      rows: ws.data.rows,
      onData: (d) => {
        if (!seen) {
          seen = true;
          onFirstOutput?.();
        }
        if (ws.readyState === WebSocket.OPEN) ws.sendBinary(encoder.encode(d));
      },
      onExit: () => {
        // Ignore exits from a client we already replaced or dropped.
        if (ws.data.pty !== handle) return;
        ws.data.pty = null;
        ws.data.session = null;
        ws.data.sessionId = null;
        dropView(ws);
        // By id: the session may have been renamed while attached.
        void tmux
          .alive(target)
          .catch(() => true)
          .then((alive) => {
            const reason: DetachReason = alive ? "exited" : "session-killed";
            send(ws, { t: "detached", reason });
            void poll();
          });
      },
    });
    ws.data.pty = handle;
    ws.data.session = session; // the sidebar name, not the tmux target
    ws.data.sessionId = target;
    send(ws, { t: "attached", session });
    void poll();
  }

  /** Run a cmux mirror step; a failure is a toast, never a failure of the tmux command itself. */
  async function mirrorStep(ws: Socket, step: (m: CmuxMirror) => Promise<void>): Promise<void> {
    if (!opts.mirror) return;
    try {
      await step(opts.mirror);
    } catch (e) {
      send(ws, { t: "error", message: `cmux: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  async function handleControl(ws: Socket, text: string): Promise<void> {
    let m: ClientMessage;
    try {
      m = JSON.parse(text);
    } catch {
      return send(ws, { t: "error", message: "invalid JSON" });
    }
    try {
      switch (m.t) {
        case "ping":
          // Answered, so a phone can tell a socket iOS left looking open from one that works.
          return send(ws, { t: "pong" });
        case "presence":
          ws.data.active = m.active === true;
          ws.data.activeAt = Date.now();
          return;
        case "push-key":
          return send(ws, { t: "push-key", key: opts.push?.publicKey ?? null, ...(opts.push && typeof m.endpoint === "string" ? { on: opts.push.has(m.endpoint) } : {}) });
        case "push-subscribe":
          if (!opts.push) return send(ws, { t: "push-result", ok: false, on: false, error: "This server sends no notifications" });
          if (!isSubscription(m.subscription)) return send(ws, { t: "push-result", ok: false, on: false, error: "invalid subscription" });
          opts.push.add(m.subscription);
          return send(ws, { t: "push-result", ok: true, on: true });
        case "push-unsubscribe":
          if (typeof m.endpoint === "string") opts.push?.remove(m.endpoint);
          return send(ws, { t: "push-result", ok: true, on: false });
        case "viewport": {
          // TEMPORARY (app.ts reportViewport): numbers only, a line in the log, nothing kept.
          const v = m.v;
          const fine = v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length <= 40
            && Object.entries(v).every(([k, x]) => k.length <= 20 && (typeof x === "number" || typeof x === "boolean" || (typeof x === "string" && x.length <= 20)));
          if (fine) console.log(`viewport ${JSON.stringify(v)}`);
          return;
        }
        case "system":
          if (typeof m.on !== "boolean" || (m.list !== undefined && typeof m.list !== "boolean")) return send(ws, { t: "error", message: "invalid system" });
          ws.data.system = m.on;
          ws.data.list = m.on && (m.list ?? true);
          syncFast();
          if (!m.on) return;
          // What is known now, so the box is not empty; the list follows its read.
          if (opts.vitals?.latest()) sendSystem([ws]);
          // The list's first read, sent when it lands rather than at the next sample.
          if (ws.data.list && memoryAge() > systemMs) void pollMemory().then(() => { if (ws.data.list && open(ws)) sendSystem([ws]); });
          // Not a change to tmux: no session poll.
          return;
        case "memory":
          if (typeof m.on !== "boolean") return send(ws, { t: "error", message: "invalid memory" });
          ws.data.memory = m.on;
          if (!m.on) return;
          if (lastMemory && memoryAge() <= memoryMs) ws.sendText(memoryJson(lastMemory));
          else void pollMemory();
          return;
        case "swap-ack":
          if (!Number.isFinite(m.episode)) return send(ws, { t: "error", message: "invalid swap-ack" });
          // The sampler tells its listeners, and the notice goes to everyone from there.
          opts.vitals?.acknowledge(m.episode);
          return;
        case "docker":
          if (typeof m.on !== "boolean") return send(ws, { t: "error", message: "invalid docker" });
          ws.data.docker = m.on;
          if (!m.on) return;
          // A reading still fresh is shown as it is: unlike the overview's CPU,
          // nothing here is a delta that a second read so soon would spoil.
          if (lastDocker && Date.now() - lastDocker.at <= dockerMs) return void ws.sendText(lastDocker.json);
          void pollDocker();
          return;
        case "attach":
          await attach(ws, m.session);
          return;
        case "attach-view":
          await attachView(ws, m.session, m.id);
          return;
        case "scroll": {
          const ok = Number.isInteger(m.lines) && Math.abs(m.lines) <= 1000;
          if (!ok) return send(ws, { t: "error", message: "invalid scroll" });
          // The tmux client's own session: a split pane's view, else the attached one.
          const target = ws.data.view ?? ws.data.sessionId;
          if (!target) return;
          if (m.lines < 0) ws.data.scrolled = true;
          await tmux.scroll(target, m.lines);
          return;
        }
        case "resize": {
          const ok =
            Number.isInteger(m.cols) &&
            Number.isInteger(m.rows) &&
            m.cols > 0 &&
            m.rows > 0 &&
            m.cols <= 1000 &&
            m.rows <= 1000;
          if (!ok) return send(ws, { t: "error", message: "invalid resize" });
          ws.data.cols = m.cols;
          ws.data.rows = m.rows;
          ws.data.pty?.resize(m.cols, m.rows);
          return;
        }
        case "move-window-to": {
          const win = (await tmux.listSessions().catch(() => []))
            .find((x) => x.name === m.session)?.windows.find((w) => w.id === m.id);
          // Refuse rather than guess: without a stamp there is no transcript to
          // resume, and typing a bare `claude` would start an empty session over
          // the one the user meant to carry.
          // The phone said "Changing to…": a refusal is answered, never left silent.
          const early = (error: ConvError) => send(ws, { t: "move-refused", session: m.session, id: m.id, profile: m.profile, error });
          if (!win?.conversation) { early("no-agent"); break; }
          // Mid-turn, "/exit" would be queued as the agent's next prompt rather
          // than quitting it -- the same mistake as typing the resume itself.
          // An idle agent is quit for the user; a busy one is theirs to interrupt.
          if (win.agent && win.agent.state !== "done") { early("working"); break; }
          if (m.stop !== undefined && !(Array.isArray(m.stop) && m.stop.length <= 50 && m.stop.every((w) => typeof w === "string" && w.length <= 1000))) {
            return send(ws, { t: "error", message: "invalid move-window-to" });
          }
          const dirs = opts.profiles ? opts.profiles() : [];
          const target = dirs.find((d) => profileLabel(d) === m.profile) ?? null;
          const refused = await tmux.resumeIn(
            m.session,
            m.id,
            target === join(homedir(), ".claude") ? null : target,
            win.conversation,
            () => conv.quitForMove(m.id, m.stop ?? null),
          );
          // Background work to stop, or a Claude not at its prompt: the phone says so, and asks again with `stop`.
          if (refused && !refused.ok) send(ws, { t: "move-refused", session: m.session, id: m.id, profile: m.profile, error: refused.error, ...("work" in refused ? { work: refused.work } : {}) });
          // Resumed on another account, Claude may ask at once whether to copy the conversation over: the card shows it.
          else conv.lookAt(m.id, MOVE_LOOK_MS);
          break;
        }
        case "new-session": {
          if ((m.folder !== undefined && typeof m.folder !== "string") || (m.agent !== undefined && !Object.hasOwn(AGENTS, m.agent)) || (m.profile !== undefined && typeof m.profile !== "string")) {
            return send(ws, { t: "error", message: "invalid new-session" });
          }
          const cat = splitCategory(m.name);
          const dirs = opts.profiles?.() ?? [];
          const dir = cat && opts.profiles ? categoryProfile(cat.category, dirs, homedir()) : null;
          let cwd: string | undefined;
          let command: string | undefined;
          try {
            cwd = m.folder ? (await spawnFolder(m.folder)) ?? undefined : undefined;
            if (m.agent === "codex") command = AGENTS.codex;
            // A picked account wins; else the group's, as a new Claude tab takes it.
            else if (m.agent === "claude") command = m.profile ? claudeCommand(m.profile, dirs) : tabClaudeCommand(m.name, dirs);
          } catch (e) {
            return send(ws, { t: "error", message: e instanceof Error ? e.message : String(e) });
          }
          await tmux.newSession(m.name, cwd, dir ? { CLAUDE_CONFIG_DIR: dir } : {}, command);
          await mirrorStep(ws, (mirror) => mirror.sessionCreated(m.name));
          break;
        }
        case "kill-session": {
          // The stamp, read before the session and its options are gone: the
          // title lookup would close whichever workspace shares the name.
          const wsId = opts.mirror
            ? (await tmux.listSessions().catch(() => [])).find((x) => x.name === m.session)?.workspaceId
            : undefined;
          await tmux.killSession(m.session);
          await mirrorStep(ws, (mirror) => mirror.sessionKilled(m.session, wsId));
          break;
        }
        case "chats":
          ws.data.chats = m.on === true;
          ws.data.sentChats = null;
          if (ws.data.chats) await pushChats();
          return;
        case "chat-open":
          ws.data.chatOpen = isChatId(m.id) ? m.id : null;
          ws.data.sentChat = null;
          await pushChats();
          return;
        case "chat-search": {
          const q = m as unknown as Record<string, unknown>;
          const req = typeof q.req === "string" && q.req.length <= 64 ? q.req : "";
          const ok = req && typeof q.query === "string" && q.query.length <= SEARCH_LIMITS.query
            && (q.chatId === undefined || typeof q.chatId === "string")
            && (q.cursor === undefined || (Number.isSafeInteger(q.cursor) && (q.cursor as number) >= 0));
          if (!ok) return send(ws, { t: "chat-search-result", req, ok: false, error: `A search is at most ${SEARCH_LIMITS.query} characters.` });
          if (!chat) return send(ws, { t: "chat-search-result", req, ok: false, error: "Chats are off on this server." });
          try {
            const r = await chat.search(q.query as string, { ...(q.chatId ? { chatId: q.chatId as string } : {}), ...(q.cursor ? { cursor: q.cursor as number } : {}) });
            send(ws, { t: "chat-search-result", req, ok: true, hits: r.hits, ...(r.next !== undefined ? { next: r.next } : {}) });
          } catch (e) {
            send(ws, { t: "chat-search-result", req, ok: false, error: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
        case "chat-notes": {
          // Answered by request, ok or not: the editor says Saved only on this.
          if (!chat) return send(ws, { t: "chat-notes-result", id: m.id, req: m.req, ok: false, error: "Chats are off on this server." });
          const parsed = parseChatMessage(m as unknown as { t: string } & Record<string, unknown>);
          if (!parsed || parsed.t !== "chat-notes") return send(ws, { t: "chat-notes-result", id: String(m.id), req: String(m.req), ok: false, error: "invalid chat-notes" });
          const r = await chat.handle(parsed).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e), notes: undefined, conflict: undefined }));
          send(ws, r.ok
            ? { t: "chat-notes-result", id: parsed.id, req: parsed.req, ok: true, notes: r.notes }
            : { t: "chat-notes-result", id: parsed.id, req: parsed.req, ok: false, error: r.error, notes: r.notes, ...(r.conflict ? { conflict: true } : {}) });
          if (r.ok) await pushChats();
          return;
        }
        case "chat-create":
        case "chat-post":
        case "chat-add":
        case "chat-remove":
        case "chat-role":
        case "chat-settings":
        case "chat-archive":
        case "chat-delete":
        case "chat-discard-held":
        case "chat-mode":
        case "chat-brief":
        case "chat-handoff":
        case "chat-round":
        case "chat-reconnect": {
          if (!chat) return send(ws, { t: "error", message: "Chats are off on this server." });
          const parsed = parseChatMessage(m as unknown as { t: string } & Record<string, unknown>);
          if (!parsed) return send(ws, { t: "error", message: `invalid ${m.t}` });
          const r = await chat.handle(parsed);
          if (!r.ok) return send(ws, { t: "error", message: r.error });
          if (m.t === "chat-create" && r.chatId) send(ws, { t: "chat-created", id: r.chatId });
          if (r.notice) send(ws, { t: "notice", message: r.notice });
          await pushChats();
          void chatTick(true);
          return;
        }
        case "new-window": {
          if (m.agent !== undefined && !Object.hasOwn(AGENTS, m.agent)) {
            return send(ws, { t: "error", message: "invalid new-window" });
          }
          let command = m.agent === undefined ? undefined : AGENTS[m.agent];
          if (m.agent === "claude") {
            const s = (await tmux.listSessions()).find((x) => x.name === m.session);
            command = tabClaudeCommand(s?.customName ?? m.session, opts.profiles?.() ?? []);
          }
          await tmux.newWindow(m.session, command);
          break;
        }
        case "kill-window":
          if (typeof m.id !== "string") return send(ws, { t: "error", message: "invalid kill-window" });
          await tmux.killWindow(m.session, m.id);
          break;
        case "select-window":
          if (typeof m.id !== "string") return send(ws, { t: "error", message: "invalid select-window" });
          await tmux.selectWindow(m.session, m.id);
          break;
        case "history-search": {
          if (typeof m.session !== "string" || typeof m.id !== "string" || typeof m.query !== "string" || typeof m.seq !== "number" || m.query.trim().length < 2) return send(ws, { t: "error", message: "invalid history-search" });
          const text = await tmux.history(m.session, m.id).catch(() => "");
          return send(ws, { t: "history-result", seq: m.seq, ...historyMatches(text, m.query.trim()) });
        }
        case "paste-to-window":
          if (typeof m.session !== "string" || typeof m.id !== "string" || typeof m.text !== "string" || m.text.length > 100_000) return send(ws, { t: "error", message: "invalid paste-to-window" });
          await tmux.pasteText(m.session, m.id, m.text).catch((e) => send(ws, { t: "error", message: e instanceof Error ? e.message : String(e) }));
          break;
        case "archive-session":
          if (typeof m.archived !== "boolean") return send(ws, { t: "error", message: "invalid archive-session" });
          await tmux.setArchived(m.session, m.archived);
          break;
        case "rename-session": {
          // Grab the stamped workspace id before the rename: cmux's own lookup
          // falls back to matching on the old name, which is precisely wrong
          // once the workspace title and the session name have diverged.
          const wsId = opts.mirror
            ? (await tmux.listSessions().catch(() => [])).find((x) => x.name === m.session)?.workspaceId
            : undefined;
          await tmux.renameSession(m.session, m.name);
          await mirrorStep(ws, (mirror) => mirror.sessionRenamed(m.session, m.name, wsId));
          break;
        }
        case "rename-window":
          if (typeof m.id !== "string") return send(ws, { t: "error", message: "invalid rename-window" });
          await tmux.renameWindow(m.session, m.id, m.name);
          break;
        case "reorder-sessions": {
          if (!Array.isArray(m.names) || m.names.some((n) => typeof n !== "string")) {
            return send(ws, { t: "error", message: "invalid reorder-sessions" });
          }
          await tmux.setSessionOrder(m.names);
          break;
        }
        case "reorder-windows": {
          if (!Array.isArray(m.ids) || m.ids.some((i) => typeof i !== "string")) {
            return send(ws, { t: "error", message: "invalid reorder-windows" });
          }
          await tmux.reorderWindows(m.session, m.ids);
          break;
        }
        case "note-open": {
          if (typeof m.id !== "string") return send(ws, { t: "error", message: "invalid note-open" });
          const noteId = await inTurn(() => noteFor(m.session, m.id));
          const note = await notes.read(noteId);
          send(ws, { t: "note", noteId, windowId: m.id, ...note });
          break; // the poll after carries the stamp to every tab strip
        }
        case "note-save": {
          if (!isNoteId(m.noteId) || typeof m.text !== "string") {
            return send(ws, { t: "error", message: "invalid note-save" });
          }
          // Queued as it arrives, the lookup included: a list asked for after
          // this save must find it written.
          const { note, w } = await inTurn(async () => {
            // Where it was written, while that is still known: what a note
            // whose window is gone will be found by.
            const sessions = await tmux.listSessions().catch(() => []);
            const s = sessions.find((x) => x.windows.some((v) => v.noteId === m.noteId));
            const w = s?.windows.find((x) => x.noteId === m.noteId);
            const conversations = s && w ? (await tmux.noteStamp(s.name, w.id).catch(() => null))?.conversations ?? [] : [];
            const meta = s && w
              ? {
                session: s.customName ?? s.label ?? s.name,
                window: w.customName ?? w.label ?? w.name,
                ...(w.agent?.checkout ? { cwd: w.agent.checkout } : {}),
                ...(conversations.length ? { conversations } : {}),
              }
              : null;
            return { note: await notes.write(m.noteId, m.text, meta), w };
          });
          const json = JSON.stringify({ t: "note", noteId: m.noteId, ...note } satisfies ServerMessage);
          for (const other of clients) if (other !== ws && other.readyState === WebSocket.OPEN) other.sendText(json);
          // Only a note turning empty or not changes what a tab shows.
          const empty = m.text.trim() === "";
          if (!w || (w.noteEmpty ?? false) === empty) return;
          await tmux.markNote(m.noteId, empty);
          break;
        }
        case "notes-list": {
          const [stored, sessions] = await inTurn(() => Promise.all([notes.list(), tmux.listSessions().catch(() => [])]));
          const where = new Map<string, { s: SessionInfo; w: SessionInfo["windows"][number] }>();
          for (const s of sessions) for (const w of s.windows) if (w.noteId) where.set(w.noteId, { s, w });
          const list = stored
            .filter((n) => n.text.trim() !== "")
            .map((n) => {
              const at = where.get(n.noteId);
              return {
                noteId: n.noteId,
                session: at ? at.s.customName ?? at.s.label ?? at.s.name : n.meta.session ?? "",
                window: at ? at.w.customName ?? at.w.label ?? at.w.name : n.meta.window ?? "",
                text: n.text,
                updated: n.updated,
                ...(at ? { live: { session: at.s.name, windowId: at.w.id } } : {}),
              };
            })
            .sort((a, b) => b.updated.localeCompare(a.updated));
          return send(ws, { t: "notes", notes: list });
        }
        case "note-delete": {
          if (!isNoteId(m.noteId)) return send(ws, { t: "error", message: "invalid note-delete" });
          await inTurn(() => notes.remove(m.noteId));
          await tmux.dropNote(m.noteId);
          const json = JSON.stringify({ t: "note-deleted", noteId: m.noteId } satisfies ServerMessage);
          for (const c of clients) if (c.readyState === WebSocket.OPEN) c.sendText(json);
          break;
        }
        // The conversation view. Each case returns: none changes tmux's sessions, so none needs the session poll.
        case "conv-open":
          if (!isWindowId(m.windowId)) return send(ws, { t: "error", message: "invalid conv-open" });
          return await conv.open(ws, m.windowId);
        case "conv-close":
          return conv.close(ws);
        case "conv-more":
          if (!isReq(m.req) || !isWindowId(m.windowId) || !isOffset(m.before)) return send(ws, { t: "error", message: "invalid conv-more" });
          return await conv.more(ws, m.req, m.windowId, m.before);
        case "conv-around":
          if (!isReq(m.req) || !isWindowId(m.windowId) || !isOffset(m.offset)) return send(ws, { t: "error", message: "invalid conv-around" });
          return await conv.around(ws, m.req, m.windowId, m.offset);
        case "conv-search":
          if (!isReq(m.req) || !isWindowId(m.windowId) || typeof m.query !== "string" || m.query.length > SEARCH_LIMITS.query || (m.cursor !== undefined && !isOffset(m.cursor))) return send(ws, { t: "error", message: "invalid conv-search" });
          return await conv.search(ws, m.req, m.windowId, m.query, m.cursor);
        case "conv-links":
          if (!isReq(m.req) || !isWindowId(m.windowId)) return send(ws, { t: "error", message: "invalid conv-links" });
          return await conv.links(ws, m.req, m.windowId);
        case "conv-changes":
          if (!isReq(m.req) || !isWindowId(m.windowId)) return send(ws, { t: "error", message: "invalid conv-changes" });
          return await conv.changes(ws, m.req, m.windowId);
        case "conv-diff":
          if (!isReq(m.req) || !isWindowId(m.windowId) || typeof m.path !== "string" || m.path.length === 0 || m.path.length > 4096) return send(ws, { t: "error", message: "invalid conv-diff" });
          return await conv.diff(ws, m.req, m.windowId, m.path);
        case "conv-send": {
          if (!isReq(m.req) || !isWindowId(m.windowId) || (m.conversation !== null && !isToken(m.conversation)) || !isText(m.text) || (m.replace !== undefined && !isToken(m.replace)) || (m.attachments !== undefined && !isAttachments(m.attachments))) return send(ws, { t: "error", message: "invalid conv-send" });
          const attached = await attachedOf(m.attachments ?? []);
          if (!attached) return send(ws, { t: "conv-result", req: m.req, ok: false, error: "attachment" });
          return await conv.send(ws, m.req, m.windowId, m.conversation, m.text, m.replace ?? null, attached);
        }
        case "conv-answer":
          if (!isReq(m.req) || !isWindowId(m.windowId) || (m.conversation !== null && !isToken(m.conversation)) || !isToken(m.fingerprint) || !Number.isInteger(m.option) || m.option < 0 || m.option > 99 || (m.text !== undefined && !isText(m.text))) return send(ws, { t: "error", message: "invalid conv-answer" });
          return await conv.answer(ws, m.req, m.windowId, m.conversation, m.fingerprint, m.option, m.text);
        case "conv-stop":
          if (!isWindowId(m.windowId) || (m.conversation !== null && !isToken(m.conversation)) || (m.req !== undefined && !isReq(m.req))) return send(ws, { t: "error", message: "invalid conv-stop" });
          return await conv.interrupt(ws, m.req ?? "", m.windowId, m.conversation);
        case "conv-restart":
          if (!isReq(m.req) || !isWindowId(m.windowId) || (m.conversation !== null && !isToken(m.conversation))
            || (m.stop !== undefined && !(Array.isArray(m.stop) && m.stop.length <= 50 && m.stop.every((w) => typeof w === "string" && w.length <= 1000)))) {
            return send(ws, { t: "error", message: "invalid conv-restart" });
          }
          return await conv.restart(ws, m.req, m.windowId, m.conversation, m.stop ?? null);
        case "conv-mode":
          if (!isReq(m.req) || !isWindowId(m.windowId) || (m.conversation !== null && !isToken(m.conversation))) return send(ws, { t: "error", message: "invalid conv-mode" });
          return await conv.cycleMode(ws, m.req, m.windowId, m.conversation);
        case "conv-screen":
          if (!isReq(m.req) || !isWindowId(m.windowId)) return send(ws, { t: "error", message: "invalid conv-screen" });
          return await conv.screen(ws, m.req, m.windowId);
        case "conv-key":
          if (!isReq(m.req) || !isWindowId(m.windowId) || !isToken(m.token) || !GENERIC_KEYS.includes(m.key)) return send(ws, { t: "error", message: "invalid conv-key" });
          return await conv.key(ws, m.req, m.windowId, m.token, m.key);
        case "settings-get":
          return send(ws, { t: "settings", settings: await settings.read() });
        case "settings-save": {
          let saved: ServerSettings;
          try {
            saved = await settings.save(m.settings);
          } catch (e) {
            return send(ws, { t: "settings", settings: await settings.read(), error: (e as Error).message });
          }
          const json = JSON.stringify({ t: "settings", settings: saved } satisfies ServerMessage);
          for (const c of clients) if (c.readyState === WebSocket.OPEN) c.sendText(json);
          break;
        }
        case "repos":
          return send(ws, { t: "repos", repos: await scanRepos((await settings.read()).scanFolders, settings.home) });
        default:
          return send(ws, { t: "error", message: `unknown message type: ${String((m as { t?: unknown }).t)}` });
      }
      await poll();
    } catch (e) {
      send(ws, { t: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }

  const usageMs = opts.usageMs ?? 60_000;
  /** When quota was last asked for, whether or not the answer was good. */
  let usageAskedAt = -Infinity;
  let usageReading: Promise<void> | null = null;
  const usageDue = () => Date.now() - usageAskedAt >= usageMs;

  /**
   * Quota moves slowly, so it gets its own timer rather than riding the session
   * poll. A failed read is already folded into the reader's own last-good
   * values; the catch here is for the read throwing outright, which must not
   * become an unhandled rejection inside an interval. Never two at once: the
   * timer and a connecting socket can both find a read due.
   */
  function pollUsage(): Promise<void> {
    usageReading ??= readUsage().finally(() => { usageReading = null; });
    return usageReading;
  }

  async function readUsage(): Promise<void> {
    if (!opts.usage) return;
    usageAskedAt = Date.now();
    const sources = await opts.usage.read().catch(() => null);
    if (!sources) return;
    const message = { t: "usage", sources } satisfies ServerMessage;
    lastUsage = message;
    const json = JSON.stringify(message);
    for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.sendText(json);
  }

  const systemMs = opts.systemMs ?? 2000;
  const memoryMs = opts.memoryMs ?? 5000;
  const urgentMemoryMs = opts.urgentMemoryMs ?? 30_000;
  const memoryReader = opts.memory?.(tmux);
  const open = (ws: Socket) => ws.readyState === WebSocket.OPEN;
  const watchingSystem = () => [...clients].filter((ws) => ws.data.system && open(ws));
  const watchingList = () => [...clients].filter((ws) => ws.data.list && open(ws));
  const watchingMemory = () => [...clients].filter((ws) => ws.data.memory && open(ws));

  // The sampler runs every five seconds for the nudge; every two while someone
  // has the overview open, which is the cadence its CPU line is drawn at.
  let fastSent = false;
  function syncFast() {
    const on = watchingSystem().length > 0;
    if (on === fastSent) return;
    fastSent = on;
    opts.vitals?.setFast(on);
  }

  let lastMemory: MemoryReading | null = null;
  let lastMemoryAt = 0;
  let memoryReading: Promise<void> | null = null;
  const memoryAge = () => (lastMemory ? Date.now() - lastMemoryAt : Infinity);
  const memoryJson = (m: MemoryReading) =>
    JSON.stringify({ t: "memory", tmuxServer: m.tmuxServer, at: m.at, metric: m.metric, windows: m.windows } satisfies ServerMessage);

  /** Never two at once: the list, the tab chips and an urgent notice all share one reading. */
  function pollMemory(): Promise<void> {
    memoryReading ??= readMemory().finally(() => { memoryReading = null; });
    return memoryReading;
  }

  async function readMemory(): Promise<void> {
    if (!memoryReader) return;
    const reading = await memoryReader.read().catch(() => null);
    if (!reading) return;
    lastMemory = reading;
    lastMemoryAt = Date.now();
    const json = memoryJson(reading);
    for (const ws of watchingMemory()) ws.sendText(json);
  }

  function systemStats(list: boolean): SystemStats {
    const v = opts.vitals?.latest();
    const m = list ? lastMemory : null;
    return {
      ...(v?.cpu === undefined ? {} : { cpu: v.cpu }),
      load: v?.load ?? [0, 0, 0],
      ...(v?.mem ? { mem: v.mem } : {}),
      ...(v?.swap ? { swap: v.swap } : {}),
      ...(v?.split ? { split: v.split } : {}),
      apps: m?.apps ?? [],
      // Stamped with the tmux server the windows were read from, not today's: after a
      // restart the old ids would otherwise wear the new server's name.
      ...(m ? { appsCpu: m.appsCpu, metric: m.metric, windows: m.windows, ...(m.tmuxServer ? { tmuxServer: m.tmuxServer } : {}) } : {}),
      history: opts.vitals?.history() ?? [],
      rate: v?.rate ?? null,
      written: v?.written ?? null,
      bootTime: v?.bootTime ?? null,
    };
  }

  /**
   * GET /api/board: the desk board's read-only view of this machine, polled over
   * Wi-Fi through a Cloudflare Access service token. No page may be open here
   * (warrior, mostly), so it refreshes tmux and quota itself, at the rates a page
   * would: tmux at most once a second, quota through the same 429-safe due check.
   */
  async function boardResponse(req: Request): Promise<Response> {
    if (req.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    if (!hostAllowed(req.headers.get("host"), allowedHosts)) return new Response("Forbidden: unrecognised Host", { status: 403 });
    if (Date.now() - lastSessionsAt > 1000) {
      const read = await tmux.listState().catch(() => null);
      if (read) {
        lastSessions = read.sessions;
        lastSessionsAt = Date.now();
      }
    }
    if (opts.usage && usageDue()) void pollUsage();
    const body = boardMessage({
      src: hostname().split(".")[0].slice(0, 24),
      now: Math.floor(Date.now() / 1000),
      sessions: lastSessions,
      usage: lastUsage?.t === "usage" ? lastUsage.sources : null,
      vitals: opts.vitals?.latest() ?? null,
      memory: lastMemory ? { at: lastMemoryAt, apps: lastMemory.apps } : null,
    });
    return new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }

  /** Two bodies at most: with the list, for those who show it, and without. */
  function sendSystem(targets: Socket[]) {
    let withList: string | null = null;
    let without: string | null = null;
    for (const ws of targets) {
      ws.sendText(ws.data.list
        ? (withList ??= JSON.stringify({ t: "system", stats: systemStats(true) } satisfies ServerMessage))
        : (without ??= JSON.stringify({ t: "system", stats: systemStats(false) } satisfies ServerMessage)));
    }
  }

  /** The four biggest holders, apps and tabs on one scale, for the urgent nudge. */
  function holders(): SwapHolder[] {
    if (!lastMemory) return [];
    const all: SwapHolder[] = [
      ...lastMemory.apps.filter((a) => !a.unreadable).map((a) => ({ kind: "app" as const, name: a.name, bytes: a.mem })),
      // Tabs only from a reading of the tmux server the clients see now: theirs is what names them.
      ...(lastMemory.tmuxServer !== null && lastMemory.tmuxServer === tmuxServerId
        ? lastMemory.windows.map((w) => ({ kind: "tab" as const, name: w.windowId, bytes: w.bytes }))
        : []),
    ];
    return all.sort((a, b) => b.bytes - a.bytes).slice(0, 4);
  }

  function notice(): SwapNotice {
    const v = opts.vitals!.latest();
    const l = opts.vitals!.level();
    return {
      episode: l.episode, severity: l.severity, reason: l.reason,
      rate: v?.rate ?? null, swapUsed: v?.swap?.used ?? null, written: v?.written ?? null, bootTime: v?.bootTime ?? null,
      holders: l.severity === "urgent" ? holders() : [], acked: l.acked, at: v?.at ?? Date.now(),
    };
  }

  // While calm, a notice is news only when it changes; otherwise every sample
  // is, so the banner's rate never goes stale.
  const keyOf = (n: SwapNotice) => `${n.severity} ${n.episode} ${n.acked}`;
  /** What every client was last told, starting from the sampler's own start: calm, no episode. */
  let noticeKey = opts.vitals ? keyOf(notice()) : "";
  function broadcastNotice() {
    const n = notice();
    if (n.severity === "calm" && keyOf(n) === noticeKey) return;
    noticeKey = keyOf(n);
    const json = JSON.stringify({ t: "swap", notice: n } satisfies ServerMessage);
    for (const ws of clients) if (open(ws)) ws.sendText(json);
  }

  function onVitals(): void {
    const age = memoryAge();
    // 0.8: samples land a little either side of their period, and a read that
    // just missed being due would wait a whole extra period.
    const due = (watchingList().length > 0 && age >= systemMs * 0.8)
      || (watchingMemory().length > 0 && age >= memoryMs * 0.8)
      || (opts.vitals!.level().severity === "urgent" && age >= urgentMemoryMs * 0.8);
    // Never waited on: the notice and the figures go now, with the last reading's
    // list. A reading that lands while urgent names the biggest holders afresh.
    if (due && memoryReader) {
      void pollMemory().then(() => { if (opts.vitals!.level().severity === "urgent") broadcastNotice(); });
    }
    broadcastNotice();
    const watching = watchingSystem();
    if (watching.length > 0) sendSystem(watching);
  }
  const offVitals = opts.vitals?.onSample(onVitals);
  opts.vitals?.start();
  void opts.vitals?.sampleNow().catch(() => {});

  const dockerMs = opts.dockerMs ?? 5000;
  let dockerReading: Promise<void> | null = null;
  let lastDocker: { json: string; at: number } | null = null;
  const watchingDocker = () => [...clients].filter((ws) => ws.data.docker && ws.readyState === WebSocket.OPEN);

  /** One at a time, as for the overview: `docker stats` alone takes two seconds. */
  function pollDocker(): Promise<void> {
    dockerReading ??= readDocker().finally(() => { dockerReading = null; });
    return dockerReading;
  }

  async function readDocker(): Promise<void> {
    if (!opts.docker || watchingDocker().length === 0) return;
    const stats = await opts.docker.read().catch(() => null);
    if (!stats) return;
    const json = JSON.stringify({ t: "docker", stats } satisfies ServerMessage);
    lastDocker = { json, at: Date.now() };
    for (const ws of watchingDocker()) ws.sendText(json);
  }

  // Nobody connected, nothing read: a server left running in the background
  // would otherwise shell out to tmux and cmux every couple of seconds, and ask
  // the Keychain and the usage API every minute, for no one. A socket that
  // connects triggers its own read.
  const timer = setInterval(() => { if (clients.size > 0) { void poll(); tidyMouse(); } }, opts.pollMs ?? 2000);
  // A program gone with the mouse on (a crashed Claude): every movement over its pane would be typed at the shell.
  // Only seen with someone connected, so only looked for then (Tmux.clearLeftoverMouse).
  let tidying = false;
  function tidyMouse() {
    if (tidying) return;
    tidying = true;
    void tmux.clearLeftoverMouse()
      .then((panes) => { if (panes.length > 0) console.log(`mouse switched off where a program left it on: ${panes.join(" ")}`); })
      .catch(() => {})
      .finally(() => { tidying = false; });
  }
  // Checked four times an interval so that a read triggered by a connecting
  // socket moves the schedule rather than being followed moments later by the
  // timer's own.
  const usageTimer = opts.usage
    ? setInterval(() => { if (clients.size > 0 && usageDue()) void pollUsage(); }, usageMs / 4)
    : undefined;
  const dockerTimer = opts.docker
    ? setInterval(() => { if (watchingDocker().length > 0) void pollDocker(); }, dockerMs)
    : undefined;
  // setInterval does not fire at zero, and a cold load would show an empty
  // footer until it did.
  if (opts.usage) void pollUsage();

  const serveOn = (hostname: string, port: number) => Bun.serve<ConnData>({
    hostname,
    port,
    // Bun's dev server refuses any Host header that is not the bound address,
    // which is every name you reach this machine by over Tailscale. Turning HMR
    // off turns that check off with it; `hostAllowed` below replaces it. Nothing
    // is lost -- `bun run dev` reloads by restarting the process (`--watch`).
    development: { hmr: false },
    routes: opts.index ? { "/": opts.index } : {},
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/file") {
        // The same rebinding guard as the socket's: a name pointed at this
        // machine must not be able to read its files.
        if (!hostAllowed(req.headers.get("host"), allowedHosts)) return new Response("Forbidden: unrecognised Host", { status: 403 });
        // Opened from this page or typed in; never embedded by another site's,
        // which could otherwise learn whether a file exists and its size.
        const site = req.headers.get("sec-fetch-site");
        if (site !== null && site !== "same-origin" && site !== "none") return new Response("Forbidden: cross-site", { status: 403 });
        return linkedFile(url);
      }
      if (url.pathname === "/licence") return licencePage();
      // The notifications' worker, and what a Home Screen app is: fixed addresses, outside the page's bundle.
      if (url.pathname === "/sw.js") {
        return new Response(Bun.file(join(import.meta.dir, "../client/sw.js")), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
      }
      if (url.pathname === "/manifest.webmanifest") return manifest();
      if (url.pathname === "/icon-180.png") return new Response(Bun.file(join(import.meta.dir, "../client/apple-touch-icon.png")), { headers: { "content-type": "image/png" } });
      if (url.pathname === "/api/chat/hook") return chatHook(req, srv.requestIP(req));
      if (url.pathname === "/api/focus") return focusPane(req, srv.requestIP(req));
      if (url.pathname === "/api/board") return boardResponse(req);
      if (url.pathname.startsWith("/api/chat/image/")) return chatImage(req, url);
      if (url.pathname === "/api/paste-image") return pasteImage(req);
      if (url.pathname === "/api/upload") return upload(req, url);
      if (url.pathname === "/ws") {
        // WebSocket handshakes are not subject to the browser's same-origin
        // policy, so any page open in the user's browser could otherwise
        // connect and send keystrokes. Neither check is authentication: the
        // first stops another origin's page, the second stops a rebound name
        // pointed at this machine.
        const origin = req.headers.get("origin");
        const host = req.headers.get("host");
        let sameOrigin = false;
        try {
          sameOrigin = origin !== null && host !== null && new URL(origin).host === host;
        } catch {
          sameOrigin = false;
        }
        if (!sameOrigin) return new Response("Forbidden: cross-origin WebSocket", { status: 403 });
        if (!hostAllowed(host, allowedHosts)) {
          console.warn(`refused a WebSocket for Host "${host}"; pass --allow-host ${hostOnly(host ?? "")} to allow it`);
          return new Response("Forbidden: unrecognised Host", { status: 403 });
        }
        const ok = srv.upgrade(req, { data: { local: isThisMachine(srv.requestIP(req)?.address), pty: null, session: null, sessionId: null, sentState: null, cols: 80, rows: 24, attachSeq: 0, view: null, scrolled: false, typing: null, system: false, list: false, memory: false, docker: false, chats: false, chatOpen: null, sentChats: null, sentChat: null, active: false, activeAt: 0 } });
        return ok ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
      }
      return new Response("Not found", { status: 404 });
    },
    websocket: {
      idleTimeout: 120,
      open(ws) {
        clients.add(ws);
        void poll();
        // The first of its two reads now: a page back from sleep, its mouse over a crashed agent's pane, waits one tick.
        tidyMouse();
        // Reconnects are routine on a phone that slept; send what we already
        // know rather than making this client wait out the usage interval. Ask
        // again only if that is stale -- a read per reconnect is how the usage
        // endpoint came to answer 429.
        if (lastUsage && ws.readyState === WebSocket.OPEN) ws.sendText(JSON.stringify(lastUsage));
        if (opts.usage && usageDue()) void pollUsage();
        // The swap level, whatever it is: the nudge and the title need it with every panel shut.
        // To this client only: what the others were last told is not changed by it.
        if (opts.vitals && ws.readyState === WebSocket.OPEN) send(ws, { t: "swap", notice: notice() });
        // Asked per connection rather than once at startup: at login tmux may not
        // be up yet, and the answer stops being true the moment a restore runs.
        void opts.hint?.().then((message) => {
          if (message && ws.readyState === WebSocket.OPEN) send(ws, { t: "notice", message });
        }).catch(() => {});
      },
      message(ws, msg) {
        if (typeof msg === "string") return void handleControl(ws, msg);
        const text = decoder.decode(msg);
        const write = () => { ws.data.pty?.write(text); };
        // Typed into copy mode, keys would be copy-mode commands rather than
        // input: leave the history the wheel opened, then type.
        if (ws.data.scrolled) {
          ws.data.scrolled = false;
          const target = ws.data.view ?? ws.data.sessionId;
          if (target) ws.data.typing = tmux.leaveScroll(target).catch(() => {});
        }
        if (!ws.data.typing) return write();
        const held = ws.data.typing.then(write);
        ws.data.typing = held;
        void held.then(() => { if (ws.data.typing === held) ws.data.typing = null; });
      },
      close(ws) {
        clients.delete(ws);
        ws.data.attachSeq++; // invalidate any in-flight attach for this socket
        detach(ws);
        conv.close(ws);
        syncFast();
      },
    },
  });

  // One listener per address rather than a wildcard bind: a wildcard would also
  // answer on whatever network the laptop joins next. The first listener settles
  // the port (`port: 0` picks one), and the rest join it.
  const servers = [serveOn(opts.hosts[0], opts.port)];
  const port = servers[0].port ?? opts.port;
  try {
    for (const h of opts.hosts.slice(1)) servers.push(serveOn(h, port));
  } catch (e) {
    for (const s of servers) s.stop(true);
    throw e;
  }

  return {
    port,
    stop() {
      clearInterval(timer);
      clearInterval(usageTimer);
      offVitals?.();
      opts.vitals?.stop();
      clearInterval(dockerTimer);
      clearInterval(chatTimer);
      clearInterval(pushTimer);
      conv.stop();
      for (const ws of clients) {
        ws.data.attachSeq++; // invalidate any in-flight attach
        detach(ws);
      }
      clients.clear();
      for (const s of servers) s.stop(true);
    },
  };
}
