import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkoutOf, orderSessions, shellAtPrompt, swapPlan, Tmux, TmuxError, windowLabel } from "../src/server/tmux";
import { waitFor } from "./helpers";

const SOCKET = "cmux-viewer-test-tmux";
const tmux = new Tmux(SOCKET);

/** tmux's own id for an exact session name, to check what target() resolved to. */
const idOf = async (name: string) =>
  (await tmux.run(["display-message", "-p", "-t", `=${name}:`, "#{session_id}"])).trim();

beforeEach(async () => { await tmux.killServer(); });
afterEach(async () => { await tmux.killServer(); });

describe("Tmux.listPaneRoots", () => {
  test("returns [] when no server is running", async () => {
    expect(await tmux.listPaneRoots()).toEqual([]);
  });

  test("lists every pane's root process once, grouped tab sessions adding none", async () => {
    await tmux.newSession("work");
    await tmux.run(["new-window", "-t", "=work:"]);
    await tmux.run(["split-window", "-t", "=work:"]);
    await tmux.run(["new-session", "-d", "-t", "=work", "-s", "work-tab"]);
    const roots = await tmux.listPaneRoots();
    expect(roots).toHaveLength(3);
    expect(new Set(roots.map((r) => r.paneId)).size).toBe(3);
    expect(new Set(roots.map((r) => r.windowId)).size).toBe(2);
    const { tmuxServer } = await tmux.listState();
    for (const r of roots) {
      expect(r.server).toBe(tmuxServer!);
      expect(r.windowId).toMatch(/^@\d+$/);
      expect(r.paneId).toMatch(/^%\d+$/);
      expect(Number.isInteger(r.pid) && r.pid > 1).toBe(true);
    }
  });
});

describe("shellAtPrompt", () => {
  test("a shell holding its terminal alone is at its prompt", () => {
    expect(shellAtPrompt(100, [{ pid: 100, pgid: 100, tpgid: 100 }, { pid: 7, pgid: 7, tpgid: -1 }])).toBe(true);
  });

  test("a program it runs holds the terminal: not at its prompt", () => {
    expect(shellAtPrompt(100, [{ pid: 100, pgid: 100, tpgid: 200 }, { pid: 200, pgid: 200, tpgid: 200 }])).toBe(false);
  });

  test("a script running a program shares the script's group: not a prompt", () => {
    expect(shellAtPrompt(100, [{ pid: 100, pgid: 100, tpgid: 100 }, { pid: 101, pgid: 100, tpgid: 100 }])).toBe(false);
  });

  test("a process gone, or not leading its group, is no prompt", () => {
    expect(shellAtPrompt(100, [])).toBe(false);
    expect(shellAtPrompt(100, [{ pid: 100, pgid: 90, tpgid: 90 }])).toBe(false);
  });
});

describe("Tmux.clearLeftoverMouse", () => {
  const flag = (pane: string) => tmux.run(["display-message", "-p", "-t", pane, "#{mouse_any_flag}"]).then((s) => s.trim());
  /** A pane whose program asked for every mouse movement, as Claude does, then left `then` running. */
  const mouseLeftOn = async (then = "") => {
    await tmux.newSession("work");
    const pane = (await tmux.run(["display-message", "-p", "-t", "=work:", "#{pane_id}"])).trim();
    // Typed again until it lands: a shell still reading its rc files can drop what is typed at it.
    await waitFor(async () => {
      await tmux.run(["send-keys", "-t", pane, `printf '\\033[?1003h\\033[?1006h'${then}`, "Enter"]);
      return (await waitFor(async () => (await flag(pane)) === "1", 1000, "mouse on").catch(() => false));
    }, 5000, "mouse left on");
    return pane;
  };

  test("returns [] when no server is running", async () => {
    expect(await tmux.clearLeftoverMouse()).toEqual([]);
  });

  test("switches it off at a shell's prompt on the second read, once", async () => {
    const pane = await mouseLeftOn();
    expect(await tmux.clearLeftoverMouse()).toEqual([]);
    expect(await flag(pane)).toBe("1");
    expect(await tmux.clearLeftoverMouse()).toEqual([pane]);
    await waitFor(async () => (await flag(pane)) === "0", 2000, "mouse off");
    expect(await tmux.run(["display-message", "-p", "-t", pane, "#{mouse_sgr_flag}"])).toBe("0\n");
    expect(await tmux.clearLeftoverMouse()).toEqual([]);
  });

  test("leaves a program the shell runs alone", async () => {
    const pane = await mouseLeftOn("; cat");
    await waitFor(async () => (await tmux.run(["display-message", "-p", "-t", pane, "#{pane_current_command}"])).trim() === "cat", 2000, "cat running");
    expect(await tmux.clearLeftoverMouse()).toEqual([]);
    expect(await tmux.clearLeftoverMouse()).toEqual([]);
    expect(await flag(pane)).toBe("1");
  });

  test("leaves a script running a program alone, though tmux names it a shell", async () => {
    await tmux.newSession("work");
    const pane = (await tmux.run(["display-message", "-p", "-t", "=work:", "#{pane_id}"])).trim();
    await waitFor(async () => {
      await tmux.run(["send-keys", "-t", pane, `bash -c "printf '\\033[?1003h'; cat; true"`, "Enter"]);
      return (await waitFor(async () => (await flag(pane)) === "1", 1000, "mouse on").catch(() => false));
    }, 5000, "script's mouse on");
    expect((await tmux.run(["display-message", "-p", "-t", pane, "#{pane_current_command}"])).trim()).toBe("bash");
    expect(await tmux.clearLeftoverMouse()).toEqual([]);
    expect(await tmux.clearLeftoverMouse()).toEqual([]);
    expect(await flag(pane)).toBe("1");
  });
});

describe("Tmux.listSessions", () => {
  test("returns [] when no server is running", async () => {
    expect(await tmux.listSessions()).toEqual([]);
  });

  test("lists a new session with its single window", async () => {
    await tmux.newSession("work");
    const sessions = await tmux.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].name).toBe("work");
    expect(sessions[0].attached).toBe(0);
    expect(sessions[0].windows).toHaveLength(1);
    expect(sessions[0].windows[0]).toMatchObject({ index: 0, active: true, panes: 1 });
  });

  test("reports an agent's profile, named as the quota panel names it", async () => {
    await tmux.newSession("work");
    const pane = (await tmux.run(["display-message", "-p", "-t", "=work:", "#{pane_id}"])).trim();
    const now = Math.floor(Date.now() / 1000);
    await tmux.run(["set-option", "-p", "-t", pane, "@muxnexus_agent", `done ${now} ${process.pid} /Users/me/.claude-work`]);
    const [s] = await tmux.listSessions();
    expect(s.windows[0].agent).toMatchObject({ state: "done", profile: "work" });
  });

  test("reports the git checkout an agent works in", async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "mxn-checkout-")));
    try {
      mkdirSync(join(repo, ".git"));
      mkdirSync(join(repo, "src"));
      await tmux.run(["new-session", "-d", "-s", "work", "-c", join(repo, "src")]);
      const pane = (await tmux.run(["display-message", "-p", "-t", "=work:", "#{pane_id}"])).trim();
      await tmux.run(["set-option", "-p", "-t", pane, "@muxnexus_agent", `done ${Math.floor(Date.now() / 1000)} ${process.pid}`]);
      const [s] = await tmux.listSessions();
      expect(s.windows[0].agent?.checkout).toBe(repo);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("reports a turn and a wait the hook marked, and leaves the stamp's own time alone", async () => {
    await tmux.newSession("work");
    const pane = (await tmux.run(["display-message", "-p", "-t", "=work:", "#{pane_id}"])).trim();
    const now = Math.floor(Date.now() / 1000);
    await tmux.run(["set-option", "-p", "-t", pane, "@muxnexus_agent", `input ${now} ${process.pid} /Users/me/.claude`]);
    await tmux.run(["set-option", "-p", "-t", pane, "@muxnexus_turn", String(now - 300)]);
    await tmux.run(["set-option", "-p", "-t", pane, "@muxnexus_wait", String(now - 60)]);
    const [s] = await tmux.listSessions();
    const iso = (t: number) => new Date(t * 1000).toISOString();
    // toMatchObject: the session starts in the test's cwd, a git checkout, so `checkout` is also there.
    // `since` must still be the stamp's own time -- what a browser on the old client reads.
    expect(s.windows[0].agent).toMatchObject({
      state: "input",
      since: iso(now),
      source: "hook",
      profile: "personal",
      turnStartedAt: iso(now - 300),
      turnSource: "hook",
      waitingSince: iso(now - 60),
      waitSource: "hook",
    });
  });

  test("a turn with no mark is dated from the server's first sight of it", async () => {
    await tmux.newSession("work");
    const pane = (await tmux.run(["display-message", "-p", "-t", "=work:", "#{pane_id}"])).trim();
    const now = Math.floor(Date.now() / 1000);
    await tmux.run(["set-option", "-p", "-t", pane, "@muxnexus_agent", `running ${now} ${process.pid}`]);
    const [s] = await tmux.listSessions();
    expect(s.windows[0].agent).toMatchObject({ state: "running", turnStartedAt: new Date(now * 1000).toISOString(), turnSource: "first-seen" });
  });

  test("reports the conversation a window's fork was made from", async () => {
    await tmux.newSession("work");
    const pane = (await tmux.run(["display-message", "-p", "-t", "=work:", "#{pane_id}"])).trim();
    await tmux.run(["set-option", "-p", "-t", pane, "@muxnexus_from", "abc-123 /Users/me/.claude/projects/x/abc-123.jsonl"]);
    const [s] = await tmux.listSessions();
    expect(s.windows[0].forkedFrom).toBe("abc-123");
  });

  test("names the tmux server the state came from", async () => {
    expect((await tmux.listState()).tmuxServer).toBeNull();
    await tmux.newSession("work");
    const first = (await tmux.listState()).tmuxServer;
    expect(first).toMatch(/^\d+-\d+$/);
    expect((await tmux.listState()).tmuxServer).toBe(first);
  });

  test("handles names with spaces and groups windows by session", async () => {
    await tmux.newSession("a b");
    await tmux.newSession("c");
    await tmux.newWindow("a b");
    const sessions = await tmux.listSessions();
    const ab = sessions.find((s) => s.name === "a b")!;
    const c = sessions.find((s) => s.name === "c")!;
    expect(ab.windows.map((w) => w.index)).toEqual([0, 1]);
    expect(c.windows).toHaveLength(1);
  });
});

describe("Tmux mutators", () => {
  test("newSession rejects duplicates with tmux's message", async () => {
    await tmux.newSession("dup");
    await expect(tmux.newSession("dup")).rejects.toBeInstanceOf(TmuxError);
    await expect(tmux.newSession("dup")).rejects.toThrow(/duplicate session/);
  });

  /** Window ids of a session, in tab order. */
  const windowIds = async (name: string) =>
    (await tmux.listSessions()).find((s) => s.name === name)!.windows.map((w) => w.id);

  test("newWindow with a command runs it in the user's shell, and leaves a shell behind", async () => {
    await tmux.newSession("s");
    await tmux.run(["set-option", "-g", "default-shell", "/bin/sh"]);
    await tmux.newWindow("s", "echo agent-$((40+2)) ran");
    const [, id] = await windowIds("s");
    await waitFor(async () => (await tmux.run(["capture-pane", "-p", "-t", id])).includes("agent-42 ran"), 3000, "command output");
    const now = (await tmux.run(["display-message", "-p", "-t", id, "#{pane_current_command}"])).trim();
    expect(["sh", "bash"]).toContain(now);
  });

  test("newSession with a command runs it in the first tab, and leaves a shell behind", async () => {
    await tmux.run(["start-server"]).catch(() => {});
    await tmux.newSession("seed");
    await tmux.run(["set-option", "-g", "default-shell", "/bin/sh"]);
    await tmux.newSession("cmd", tmpdir(), {}, "echo agent-$((40+2)) ran");
    const [id] = await windowIds("cmd");
    await waitFor(async () => (await tmux.run(["capture-pane", "-p", "-t", id])).includes("agent-42 ran"), 3000, "command output");
  });

  test("newSession with a command and no tmux server yet runs it in $SHELL, not /bin/sh", async () => {
    // beforeEach killed the server, so this call is the one that starts it, as the
    // first new agent after a boot does. There is no default-shell to ask for yet.
    const saved = process.env.SHELL;
    process.env.SHELL = "/bin/bash";
    try {
      await tmux.newSession("first", tmpdir(), {}, "true");
      const start = (await tmux.run(["display-message", "-p", "-t", "=first:", "#{pane_start_command}"])).trim();
      expect(start).toStartWith("/bin/bash -lic");
    } finally {
      process.env.SHELL = saved;
    }
  });

  test("pasteText puts text in the window without pressing Enter", async () => {
    await tmux.newSession("p");
    const [id] = await windowIds("p");
    await tmux.pasteText("p", id, "two\nlines");
    await waitFor(async () => (await tmux.run(["capture-pane", "-p", "-t", id])).includes("lines"), 3000, "pasted text");
    const shown = await tmux.run(["capture-pane", "-p", "-t", id]);
    expect(shown).toContain("two");
  });

  test("setArchived stamps and clears the flag", async () => {
    await tmux.newSession("a");
    await tmux.setArchived("a", true);
    expect((await tmux.listSessions()).find((s) => s.name === "a")!.archived).toBe(true);
    await tmux.setArchived("a", false);
    expect((await tmux.listSessions()).find((s) => s.name === "a")!.archived).toBeUndefined();
  });

  test("newWindow opens in the active pane's folder", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "mx-cwd-")));
    await tmux.newSession("s", dir);
    await tmux.newWindow("s");
    const [, id] = await windowIds("s");
    const cwd = (await tmux.run(["display-message", "-p", "-t", id, "#{pane_current_path}"])).trim();
    expect(realpathSync(cwd)).toBe(dir);
    rmSync(dir, { recursive: true });
  });

  test("newWindow still opens when that folder is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mx-gone-"));
    await tmux.newSession("g", dir);
    rmSync(dir, { recursive: true });
    await tmux.newWindow("g");
    expect((await windowIds("g")).length).toBe(2);
  });

  test("renameWindow, selectWindow, killWindow target the window by id", async () => {
    await tmux.newSession("s");
    await tmux.newWindow("s");
    await tmux.newWindow("s");
    const [, one, two] = await windowIds("s");
    await tmux.renameWindow("s", one, "renamed one");
    await tmux.selectWindow("s", one);
    await tmux.killWindow("s", two);
    const [s] = await tmux.listSessions();
    expect(s.windows.map((w) => [w.id, w.name, w.active])).toEqual([
      [expect.any(String), expect.any(String), false],
      [one, "renamed one", true],
    ]);
  });

  // An index is a slot: swap-window moves windows between them. A kill confirmed
  // against the tab you saw must not land on whatever another device moved there.
  test("killWindow follows the window after a reorder moved it to another index", async () => {
    await tmux.newSession("s");
    await tmux.newWindow("s");
    const [first, second] = await windowIds("s");
    await tmux.reorderWindows("s", [second, first]);
    expect(await windowIds("s")).toEqual([second, first]);
    await tmux.killWindow("s", first);
    expect(await windowIds("s")).toEqual([second]);
  });

  test("reorderWindows ignores a window id that is gone", async () => {
    await tmux.newSession("s");
    await tmux.newWindow("s");
    const [first, second] = await windowIds("s");
    await tmux.reorderWindows("s", ["@9999", second, first]);
    expect(await windowIds("s")).toEqual([second, first]);
  });

  test("a window action rejects anything that is not a window id", async () => {
    await tmux.newSession("s");
    await expect(tmux.killWindow("s", "0")).rejects.toThrow(/invalid window id/);
  });

  test("rename to a name starting with a dash", async () => {
    await tmux.newSession("s");
    await tmux.renameSession("s", "-dash");
    expect((await tmux.listSessions()).map((s) => s.name)).toEqual(["-dash"]);
    await tmux.newWindow("-dash");
    const [, second] = await windowIds("-dash");
    await tmux.renameWindow("-dash", second, "-w");
    const [session] = await tmux.listSessions();
    expect(session.windows.find((w) => w.id === second)?.name).toBe("-w");
  });

  test("renameSession and killSession", async () => {
    await tmux.newSession("old name");
    await tmux.renameSession("old name", "new name");
    expect((await tmux.listSessions()).map((s) => s.name)).toEqual(["new name"]);
    await tmux.killSession("new name");
    expect(await tmux.listSessions()).toEqual([]);
  });

  test("rename stamps the custom name, which is reported ahead of any title", async () => {
    await tmux.newSession("s");
    await tmux.renameWindow("s", (await windowIds("s"))[0], "user name");
    expect((await tmux.listSessions())[0].windows[0].customName).toBe("user name");
    await tmux.renameSession("s", "proj");
    const [renamed] = await tmux.listSessions();
    expect(renamed.customName).toBe("proj");
    expect(renamed.name).toBe("proj");
  });

  // tmux reads `api.v2` in a target as session `api`, window `v2`, and `a:b` as
  // session `a`, window `b` -- yet it accepts both as session names. Found live:
  // set-option on `=api.v2` stamped `api`, and kill-session could not find it.
  test("a name with '.' or ':' never reaches the session it starts with", async () => {
    await tmux.newSession("api");
    await tmux.newSession("api.v2");
    await tmux.newSession("a");
    await tmux.newSession("a:b");
    await tmux.setSessionOrder(["api.v2", "a:b", "api", "a"]);
    expect((await tmux.listSessions()).map((s) => s.name)).toEqual(["api.v2", "a:b", "api", "a"]);

    await tmux.renameSession("api.v2", "api.v3");
    const byName = new Map((await tmux.listSessions()).map((s) => [s.name, s]));
    expect(byName.get("api.v3")?.customName).toBe("api.v3");
    expect(byName.get("api")?.customName).toBeUndefined();

    await tmux.newWindow("a:b");
    expect((await tmux.listSessions()).find((s) => s.name === "a:b")?.windows).toHaveLength(2);
    expect((await tmux.listSessions()).find((s) => s.name === "a")?.windows).toHaveLength(1);

    await tmux.killSession("api.v3");
    await tmux.killSession("a:b");
    expect((await tmux.listSessions()).map((s) => s.name)).toEqual(["api", "a"]);
  });

  test("setSessionOrder skips a name that has gone since the drag", async () => {
    await tmux.newSession("x");
    await tmux.newSession("y");
    await tmux.setSessionOrder(["y", "gone", "x"]);
    expect((await tmux.listSessions()).map((s) => s.name)).toEqual(["y", "x"]);
  });

  test("hasSession", async () => {
    await tmux.newSession("here");
    expect(await tmux.hasSession("here")).toBe(true);
    expect(await tmux.hasSession("gone")).toBe(false);
  });

  test("hasSession returns false when no server is running", async () => {
    await tmux.killServer();
    expect(await tmux.hasSession("any")).toBe(false);
  });

  test("an empty name is no session, rather than a target tmux misreads", async () => {
    await tmux.newSession("s");
    expect(await tmux.hasSession("")).toBe(false);
  });
});

describe("Tmux socket selection", () => {
  test("an explicit socket path (-S) runs its own server, isolated from -L sockets", async () => {
    const path = `${tmpdir()}/cmux-viewer-test-${process.pid}.sock`;
    const byPath = new Tmux(undefined, path);
    try {
      await byPath.newSession("p");
      expect(existsSync(path)).toBe(true);
      expect((await byPath.listSessions()).map((s) => s.name)).toEqual(["p"]);
      expect(await tmux.listSessions()).toEqual([]);
    } finally {
      await byPath.killServer();
    }
  });
});

describe("Tmux session groups", () => {
  /** base with two windows, plus two grouped tab sessions viewing different windows */
  async function makeGroup() {
    await tmux.run(["new-session", "-d", "-s", "ws", "-x", "80", "-y", "24"]);
    await tmux.run(["new-window", "-d", "-t", "=ws"]);
    await tmux.run(["new-session", "-d", "-t", "ws", "-s", "ws~a1b2c3d4"]);
    await tmux.run(["new-session", "-d", "-t", "ws", "-s", "ws~e5f6a7b8"]);
    await tmux.run(["select-window", "-t", "=ws~e5f6a7b8:1"]);
  }

  test("a group lists once, named after the base, with the base's windows", async () => {
    await makeGroup();
    const sessions = await tmux.listSessions();
    expect(sessions.map((s) => s.name)).toEqual(["ws"]);
    expect(sessions[0].windows.map((w) => w.index)).toEqual([0, 1]);
    expect(sessions[0].attached).toBe(0);
  });

  test("attached counts every member of the group", async () => {
    await makeGroup();
    // A detached "attach" is impossible; simulate one client via a PTY.
    const { attachSession } = await import("../src/server/pty");
    const pty = attachSession({ target: "=ws~a1b2c3d4", socketName: SOCKET, cols: 80, rows: 24, onData: () => {}, onExit: () => {} });
    try {
      await waitFor(async () => (await tmux.listSessions())[0]?.attached === 1, 3000, "group attached");
    } finally {
      pty.kill();
    }
  });

  test("target() is the base when present, else the sidebar shows the oldest surviving member", async () => {
    await makeGroup();
    expect(await tmux.target("ws")).toBe(await idOf("ws"));
    await tmux.run(["kill-session", "-t", "=ws"]);
    const sessions = await tmux.listSessions();
    // the group still answers to "ws", but only real session names are shown
    expect(sessions.map((s) => s.name)).toEqual(["ws~a1b2c3d4"]);
    expect(await tmux.target("ws~a1b2c3d4")).toBe(await idOf("ws~a1b2c3d4"));
    await expect(tmux.target("ws")).rejects.toThrow(/can't find session/);
    expect(await tmux.hasSession("ws")).toBe(false);
    await tmux.newWindow("ws~a1b2c3d4");
    expect((await tmux.listSessions())[0].windows).toHaveLength(3);
  });

  test("killSession removes every member", async () => {
    await makeGroup();
    await tmux.killSession("ws");
    expect(await tmux.listSessions()).toEqual([]);
  });

  test("a comma in a group name never touches another session", async () => {
    await tmux.newSession("a");
    await tmux.run(["new-session", "-d", "-s", "a,b"]);
    await tmux.run(["new-session", "-d", "-t", "=a,b", "-s", "a,b~t1"]);
    await tmux.killSession("a,b");
    expect((await tmux.listSessions()).map((s) => s.name)).toEqual(["a"]);
  });

  test("renaming a group's base renames the sidebar entry", async () => {
    await makeGroup();
    await tmux.renameSession("ws", "proj");
    expect((await tmux.listSessions()).map((s) => s.name)).toEqual(["proj"]);
    expect(await tmux.target("proj")).toBe(await idOf("proj"));
    // still one group: a window added through the new name reaches every member
    await tmux.newWindow("proj");
    expect((await tmux.listSessions())[0].windows).toHaveLength(3);
    expect((await tmux.run(["list-windows", "-t", "=ws~a1b2c3d4", "-F", "#{window_index}"])).trim().split("\n")).toHaveLength(3);
  });

  test("plain sessions are unaffected", async () => {
    await tmux.newSession("plain");
    const [s] = await tmux.listSessions();
    expect(s.name).toBe("plain");
    expect(await tmux.target("plain")).toBe(await idOf("plain"));
  });
});

describe("checkoutOf", () => {
  const gits = new Set(["/r/app", "/r/app-CEE-1"]);
  const has = (d: string) => gits.has(d);

  test("is the nearest directory up holding a .git", () => {
    expect(checkoutOf("/r/app/src/main", has)).toBe("/r/app");
    expect(checkoutOf("/r/app", has)).toBe("/r/app");
    expect(checkoutOf("/r/app/", has)).toBe("/r/app");
  });

  test("a worktree is its own checkout, not its repository's", () => {
    expect(checkoutOf("/r/app-CEE-1/src", has)).toBe("/r/app-CEE-1");
  });

  test("is null outside git", () => {
    expect(checkoutOf("/Users/me", has)).toBeNull();
    expect(checkoutOf("/", has)).toBeNull();
  });
});

describe("windowLabel", () => {
  const HOST = "Demo-MacBook-Pro.local";

  test("prefers a title the program set over tmux's command-derived name", () => {
    // Claude Code names every window after its version, so the pane title is
    // the only thing that distinguishes one tab from another.
    expect(windowLabel("2.1.278", "Sonar issues review", HOST)).toBe("Sonar issues review");
  });

  test("drops Claude's status mark, which the tab's glyph already shows", () => {
    expect(windowLabel("2.1.278", "✳ Sonar issues review", HOST)).toBe("Sonar issues review");
    expect(windowLabel("2.1.278", "⠐ Image analysis", HOST)).toBe("Image analysis");
    // A mark alone is no title at all.
    expect(windowLabel("2.1.278", "✳", HOST)).toBe("2.1.278");
  });

  test("keeps a title's own leading punctuation", () => {
    expect(windowLabel("zsh", "[WIP] migration", HOST)).toBe("[WIP] migration");
    expect(windowLabel("zsh", "✳Banner", HOST)).toBe("✳Banner");
  });

  test("ignores the hostname tmux seeds pane_title with", () => {
    expect(windowLabel("zsh", HOST, HOST)).toBe("zsh");
    expect(windowLabel("zsh", "demo-macbook-pro", HOST)).toBe("zsh");
    expect(windowLabel("zsh", "Demo-MacBook-Pro", HOST)).toBe("zsh");
  });

  test("falls back to the window name when the title adds nothing", () => {
    expect(windowLabel("zsh", "", HOST)).toBe("zsh");
    expect(windowLabel("zsh", "   ", HOST)).toBe("zsh");
    expect(windowLabel("vim", "vim", HOST)).toBe("vim");
  });
});

describe("swapPlan", () => {
  // tmux refuses `move-window` onto an occupied index ("index in use"), so any
  // reordering is done with swap-window. These are the swaps that get from the
  // current arrangement to the wanted one; each pair is a pair of *positions*.
  const apply = (positions: number[], plan: [number, number][]) => {
    const at = [...positions];
    for (const [a, b] of plan) {
      const i = positions.indexOf(a);
      const j = positions.indexOf(b);
      [at[i], at[j]] = [at[j], at[i]];
    }
    return at;
  };

  test("no swaps when already in the wanted order", () => {
    expect(swapPlan([0, 1, 2], [0, 1, 2])).toEqual([]);
  });

  test("moves the last window to the front in one swap", () => {
    const plan = swapPlan([0, 1, 2], [2, 1, 0]);
    expect(apply([0, 1, 2], plan)).toEqual([2, 1, 0]);
  });

  test("reaches an arbitrary order and never exceeds n-1 swaps", () => {
    const plan = swapPlan([0, 1, 2, 3], [3, 0, 2, 1]);
    expect(apply([0, 1, 2, 3], plan)).toEqual([3, 0, 2, 1]);
    expect(plan.length).toBeLessThanOrEqual(3);
  });

  test("works when window indices have gaps, as they do after a window is killed", () => {
    const plan = swapPlan([0, 1, 5], [5, 0, 1]);
    expect(apply([0, 1, 5], plan)).toEqual([5, 0, 1]);
    for (const [a, b] of plan) expect([0, 1, 5]).toContain(a), expect([0, 1, 5]).toContain(b);
  });

  test("ignores a wanted order naming a window that is gone", () => {
    const plan = swapPlan([0, 1], [9, 1, 0]);
    expect(apply([0, 1], plan)).toEqual([1, 0]);
  });
});

describe("orderSessions", () => {
  const s = (name: string, order?: number) => ({ name, order }) as any;

  test("sorts by @muxnexus_order when it is set", () => {
    expect(orderSessions([s("c", 2), s("a", 0), s("b", 1)]).map((x) => x.name)).toEqual(["a", "b", "c"]);
  });

  test("puts unordered sessions after ordered ones, by name", () => {
    // A session made outside muxnexus has no stamp; it belongs at the end
    // rather than wherever tmux's name sort happens to drop it.
    expect(orderSessions([s("zed"), s("amy"), s("keep", 5)]).map((x) => x.name)).toEqual(["keep", "amy", "zed"]);
  });

  test("is stable for equal orders", () => {
    expect(orderSessions([s("b", 1), s("a", 1)]).map((x) => x.name)).toEqual(["b", "a"]);
  });
});

describe("Tmux wheel scrolling", () => {
  /** A session whose pane has 200 lines of history, as `cat` waits for input. */
  async function tall(name = "s") {
    await tmux.run(["new-session", "-d", "-s", name, "-x", "80", "-y", "24", "sh -c 'seq 1 200; exec cat'"]);
    await waitFor(async () => (await tmux.run(["capture-pane", "-p", "-t", `=${name}:`])).includes("200"), 3000, "history");
  }
  const mode = async (t: string) =>
    (await tmux.run(["display-message", "-p", "-t", t, "#{pane_in_mode} #{scroll_position}"])).trim();

  test("scrolling up opens the pane's history; back to the bottom closes it", async () => {
    await tall();
    const t = await tmux.target("s");
    await tmux.scroll(t, -5);
    expect(await mode("=s:")).toBe("1 5");
    await tmux.scroll(t, 3);
    expect(await mode("=s:")).toBe("1 2");
    await tmux.scroll(t, 10);
    expect((await mode("=s:")).split(" ")[0]).toBe("0");
  });

  test("scrolling down at the bottom does nothing: there is nothing below", async () => {
    await tall();
    await tmux.scroll(await tmux.target("s"), 3);
    expect((await mode("=s:")).split(" ")[0]).toBe("0");
  });

  test("leaving the history puts the pane back where typing reaches the program", async () => {
    await tall();
    const t = await tmux.target("s");
    await tmux.scroll(t, -5);
    await tmux.leaveScroll(t);
    expect((await mode("=s:")).split(" ")[0]).toBe("0");
    await tmux.leaveScroll(t); // not in the history: harmless
  });
});

describe("Tmux split views", () => {
  /** A base session with two windows; returns their ids, first window current. */
  async function base(name = "ws") {
    await tmux.run(["new-session", "-d", "-s", name, "-x", "80", "-y", "24"]);
    await tmux.run(["new-window", "-d", "-t", `=${name}:`]);
    const ids = lines(await tmux.run(["list-windows", "-t", `=${name}:`, "-F", "#{window_id}"]));
    return { first: ids[0], second: ids[1] };
  }
  const lines = (s: string) => s.split("\n").filter(Boolean);
  const sessionIds = async () => lines(await tmux.run(["list-sessions", "-F", "#{session_id}"]));
  const windowIds = async () => lines(await tmux.run(["list-windows", "-a", "-F", "#{window_id}"])).sort();

  test("a view shows its own window and leaves the base's current one alone", async () => {
    const w = await base();
    const view = await tmux.openView("ws", w.second);
    expect((await tmux.run(["display-message", "-p", "-t", view, "#{window_id}"])).trim()).toBe(w.second);
    expect((await tmux.run(["display-message", "-p", "-t", "=ws:", "#{window_id}"])).trim()).toBe(w.first);
  });

  test("a view is neither a sidebar row nor another attached client", async () => {
    const w = await base();
    const view = await tmux.openView("ws", w.second);
    const { attachSession } = await import("../src/server/pty");
    const pty = attachSession({ target: view, socketName: SOCKET, cols: 80, rows: 24, onData: () => {}, onExit: () => {} });
    try {
      await waitFor(async () => (await tmux.run(["list-clients", "-t", view])).trim() !== "", 3000, "view attached");
      const sessions = await tmux.listSessions();
      expect(sessions.map((s) => s.name)).toEqual(["ws"]);
      expect(sessions[0].attached).toBe(0);
    } finally {
      pty.kill();
    }
  });

  test("a base whose name has '.' or ':' still gets its own view", async () => {
    const w = await base("api.v2");
    const view = await tmux.openView("api.v2", w.second);
    expect((await tmux.run(["display-message", "-p", "-t", view, "#{session_group}"])).trim()).toBe("api.v2");
  });

  test("closing a view removes it and never a window", async () => {
    const w = await base();
    const before = await windowIds();
    const view = await tmux.openView("ws", w.second);
    await tmux.closeView(view);
    expect(await sessionIds()).not.toContain(view);
    expect(await windowIds()).toEqual(before);
  });

  test("a view that is the last of its group is left standing, windows and all", async () => {
    const w = await base();
    const before = await windowIds();
    const view = await tmux.openView("ws", w.second);
    await tmux.run(["kill-session", "-t", "=ws"]);
    await tmux.closeView(view);
    expect(await sessionIds()).toEqual([view]);
    expect(await windowIds()).toEqual(before);
  });

  test("once released, a view goes when its client does", async () => {
    const w = await base();
    const before = await windowIds();
    const view = await tmux.openView("ws", w.second);
    const { attachSession } = await import("../src/server/pty");
    const pty = attachSession({ target: view, socketName: SOCKET, cols: 80, rows: 24, onData: () => {}, onExit: () => {} });
    await waitFor(async () => (await tmux.run(["list-clients", "-t", view])).trim() !== "", 3000, "view attached");
    await tmux.releaseView(view);
    pty.kill();
    await waitFor(async () => !(await sessionIds()).includes(view), 3000, "view destroyed");
    expect(await windowIds()).toEqual(before);
  });

  test("a sweep removes views nobody is attached to", async () => {
    const w = await base();
    const view = await tmux.openView("ws", w.second);
    await tmux.sweepViews();
    expect(await sessionIds()).not.toContain(view);
    expect(await sessionIds()).toHaveLength(1);
  });
});

describe("Tmux.resumeIn", () => {
  test("refuses a conversation with no transcript before typing anything", async () => {
    await tmux.newSession("move");
    const [s] = await tmux.listSessions();
    const gone = { sessionId: "f0", transcriptPath: join(tmpdir(), "mxn-no-such-transcript.jsonl") };
    await expect(tmux.resumeIn("move", s.windows[0].id, null, gone)).rejects.toThrow(/transcript/);
    const screen = await tmux.run(["capture-pane", "-p", "-t", "=move:"]);
    expect(screen).not.toContain("--resume");
  });

  test("an agent the quit step refuses to leave (background work to stop) is the answer, and nothing is typed", async () => {
    await tmux.run(["new-session", "-d", "-s", "move", "-x", "80", "-y", "24", "cat"]);
    const [s] = await tmux.listSessions();
    const transcript = join(tmpdir(), `mxn-move-${process.pid}.jsonl`);
    writeFileSync(transcript, "{}\n");
    try {
      const refusal = { ok: false as const, error: "background", work: ["shell · Sleep 900 seconds in background"] };
      let asked = 0;
      const r = await tmux.resumeIn("move", s.windows[0].id, null, { sessionId: "f1", transcriptPath: transcript }, async () => { asked++; return refusal; });
      expect(r).toEqual(refusal);
      expect(asked).toBe(1);
      const screen = await tmux.run(["capture-pane", "-p", "-t", "=move:"]);
      expect(screen).not.toContain("/exit");
      expect(screen).not.toContain("--resume");
    } finally {
      rmSync(transcript, { force: true });
    }
  });
});

describe("Tmux.capturePane, pasteInto, sendKeys and activePane", () => {
  /** A pane running `cat` under a line drawn dim, and its id. */
  async function catPane(): Promise<string> {
    await tmux.run(["new-session", "-d", "-s", "conv", "-x", "80", "-y", "24", "sh -c 'printf \"\\033[2mghost\\033[0m plain\\n\"; exec cat'"]);
    const id = (await tmux.run(["display-message", "-p", "-t", "=conv:", "#{pane_id}"])).trim();
    await waitFor(async () => (await tmux.capturePane(id)).includes("plain"), 3000, "printf");
    return id;
  }
  /** `cat` echoes a line as typed, then prints it: the line twice. */
  const twice = (line: string) => new RegExp(`^${line.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\n${line.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`, "m");

  test("capturePane keeps the escapes: a reader tells dim text from plain", async () => {
    const id = await catPane();
    const screen = await tmux.capturePane(id);
    expect(screen).toContain("\x1b[2mghost");
    expect(screen).toMatch(/ghost\x1b\[0m plain/);
    await expect(tmux.capturePane("@0")).rejects.toThrow(/pane id/);
  });

  test("keys and pastes reach the program, leaving the history first if the pane is in it", async () => {
    const id = await catPane();
    const mode = async () => (await tmux.run(["display-message", "-p", "-t", id, "#{pane_in_mode}"])).trim();
    await tmux.run(["copy-mode", "-t", id]);
    expect(await mode()).toBe("1");
    await tmux.sendKeys(id, ["a", "b", "Enter"]);
    expect(await mode()).toBe("0");
    await waitFor(async () => twice("ab").test(await tmux.capturePane(id)), 3000, "keys");
    await tmux.run(["copy-mode", "-t", id]);
    await tmux.pasteInto(id, "pasted text");
    expect(await mode()).toBe("0");
    await tmux.sendKeys(id, ["Enter"]);
    await waitFor(async () => twice("pasted text").test(await tmux.capturePane(id)), 3000, "paste");
    // Its buffer went with the paste.
    expect(await tmux.run(["list-buffers", "-F", "#{buffer_name}"])).not.toContain("muxnexus");
    await expect(tmux.sendKeys("@0", ["a"])).rejects.toThrow(/pane id/);
  });

  test("a paste arrives as written, a trailing ; included", async () => {
    // Raw, so the line discipline leaves every byte alone; the paste's newlines arrive as CR, as an agent gets them.
    const out = join(mkdtempSync(join(tmpdir(), "conv-paste-")), "out");
    await tmux.run(["new-session", "-d", "-s", "raw", "-x", "80", "-y", "24", `sh -c 'stty raw -echo; exec cat > ${out}'`]);
    const id = (await tmux.run(["display-message", "-p", "-t", "=raw:", "#{pane_id}"])).trim();
    await waitFor(async () => (await tmux.run(["display-message", "-p", "-t", id, "#{pane_current_command}"])).trim() === "cat", 3000, "cat");
    // As arguments, tmux reads a last `;` as the end of a command, and `\;` as an escaped one.
    const texts = ["echo hi;", "a\;", ";", "two;\nlines;"];
    for (const text of texts) await tmux.pasteInto(id, text);
    const expected = texts.join("").replaceAll("\n", "\r");
    await waitFor(() => existsSync(out) && readFileSync(out, "utf8") === expected, 3000, "the pasted bytes");
    rmSync(dirname(out), { recursive: true, force: true });
  });

  test("activePane names the pane a window's keys go to", async () => {
    const id = await catPane();
    const windowId = (await tmux.run(["display-message", "-p", "-t", "=conv:", "#{window_id}"])).trim();
    expect(await tmux.activePane(windowId)).toBe(id);
    const second = (await tmux.run(["split-window", "-P", "-F", "#{pane_id}", "-t", windowId, "cat"])).trim();
    expect(await tmux.activePane(windowId)).toBe(second);
    await expect(tmux.activePane(id)).rejects.toThrow(/window id/);
  });

  test("snapshot reads the window's agent, its active pane and a pane's screen in one call", async () => {
    const id = await catPane();
    const windowId = (await tmux.run(["display-message", "-p", "-t", "=conv:", "#{window_id}"])).trim();
    await tmux.run(["set-option", "-p", "-t", id, "@muxnexus_agent", `done ${Math.floor(Date.now() / 1000)} ${process.pid} /Users/me/.claude`]);
    await tmux.run(["set-option", "-p", "-t", id, "@muxnexus_session", "sess-1 /tmp/sess-1.jsonl"]);
    const second = (await tmux.run(["split-window", "-P", "-F", "#{pane_id}", "-t", windowId, "cat"])).trim();
    const snap = await tmux.snapshot(windowId, id);
    expect(snap.agent).toEqual(await tmux.agentOfWindow(windowId));
    expect(snap.agent).toMatchObject({ paneId: id, kind: "claude", conversation: { sessionId: "sess-1", transcriptPath: "/tmp/sess-1.jsonl" } });
    expect(snap.active).toBe(second);
    expect(snap.ansi).toBe(await tmux.capturePane(id));
    expect(snap.ansi).toContain("\x1b[2mghost");
    await expect(tmux.snapshot(id, id)).rejects.toThrow(/window id/);
    await expect(tmux.snapshot(windowId, windowId)).rejects.toThrow(/pane id/);
  });
});
