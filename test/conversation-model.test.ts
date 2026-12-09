import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { deviceView, followWorkspaces, offersViewSwitch, setDeviceView, setWorkspaceView, workspaceView, type Store } from "../src/client/display";
import {
  answerMessage, CONV_ERROR, hitShown, pageFor, CARD_ARM_MS, cardArmedAt, cardButtons, cardTitle, clipAround, composedAs, conversationWindow, foldSteps, linkRows, mergeItems, readForShown, runLine, sendAs, stepLine, stuckToBottom, TERMINAL_MESSAGES,
  withLocalActive, wordsOptional, workingLine, writtenElsewhere,
  expireOutgoing, liveLine, OUTGOING_IDLE_MS, outgoingTag, outgoingText, settles, unsettled, unsettledOnLoad, type Outgoing,
} from "../src/client/conversation/model";
import { adapterFor } from "../src/server/conversation/adapter";
import type { AgentKind } from "../src/shared/chat";
import type { Card, ConvItem, StepResult } from "../src/shared/conversation";
import type { SessionInfo, WindowInfo } from "../src/shared/protocol";

const memory = (): Store => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
};

test("touch devices default to conversation, others to terminal, a choice wins", () => {
  const s = memory();
  expect(deviceView(s, 0)).toBe("terminal");
  expect(deviceView(s, 5)).toBe("conversation");
  setDeviceView("terminal", s);
  expect(deviceView(s, 5)).toBe("terminal");
  setDeviceView("conversation", s);
  expect(deviceView(s, 0)).toBe("conversation");
});

test("the switch is offered wherever chat is in use, so a workspace switched to terminal can always switch back", () => {
  const s = memory();
  // A computer showing terminals, never set to chat: its menu as it was.
  expect(offersViewSwitch("terminal", s, 0)).toBe(false);
  expect(offersViewSwitch("terminal", s, 5)).toBe(true);
  expect(offersViewSwitch("conversation", s, 0)).toBe(true);
  // A computer set to chat in Settings, with this workspace switched to terminal: the way back is there.
  setDeviceView("conversation", s);
  expect(setWorkspaceView("api", "terminal", s, 0)).toBe(true);
  expect(workspaceView("api", s, 0)).toBe("terminal");
  expect(offersViewSwitch(workspaceView("api", s, 0), s, 0)).toBe(true);
});

test("a store that throws falls back to the default", () => {
  const broken: Store = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  expect(deviceView(broken, 3)).toBe("conversation");
  expect(deviceView(broken, 0)).toBe("terminal");
  expect(() => setDeviceView("terminal", broken)).not.toThrow();
});

test("a workspace switched on this device opens in its own view, the others in the device's", () => {
  const s = memory();
  expect(workspaceView("api", s, 5)).toBe("conversation");
  expect(setWorkspaceView("api", "terminal", s, 5)).toBe(true);
  expect(workspaceView("api", s, 5)).toBe("terminal");
  expect(workspaceView("web", s, 5)).toBe("conversation");
  expect(workspaceView(null, s, 5)).toBe("conversation");
  // Switched back to what the device shows anyway, it follows the device again, a later change of that included.
  expect(setWorkspaceView("api", "conversation", s, 5)).toBe(true);
  setDeviceView("terminal", s);
  expect(workspaceView("api", s, 5)).toBe("terminal");
  // A name that is also an object's own key is a workspace like any other.
  setWorkspaceView("constructor", "conversation", s, 5);
  setWorkspaceView("__proto__", "conversation", s, 5);
  expect(workspaceView("constructor", s, 5)).toBe("conversation");
  expect(workspaceView("__proto__", s, 5)).toBe("conversation");
  expect(workspaceView("toString", s, 5)).toBe("terminal");
});

test("a workspace's view kept in a store that throws, or holds junk, is the device's", () => {
  const broken: Store = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  expect(workspaceView("api", broken, 3)).toBe("conversation");
  expect(setWorkspaceView("api", "terminal", broken, 3)).toBe(false);
  const junk = memory();
  junk.setItem("muxnexus.workspace-view", "{not json");
  expect(workspaceView("api", junk, 0)).toBe("terminal");
  junk.setItem("muxnexus.workspace-view", JSON.stringify({ api: "sideways" }));
  expect(workspaceView("api", junk, 0)).toBe("terminal");
  junk.setItem("muxnexus.workspace-view", JSON.stringify(["api"]));
  expect(workspaceView("api", junk, 0)).toBe("terminal");
  expect(setWorkspaceView("api", "conversation", junk, 0)).toBe(true);
  expect(workspaceView("api", junk, 0)).toBe("conversation");
});

test("a switched workspace keeps its view through a rename, by its tmux id", () => {
  const s = memory();
  let writes = 0;
  const counted: Store = { getItem: (k) => s.getItem(k), setItem: (k, v) => { writes++; s.setItem(k, v); } };
  setWorkspaceView("api", "terminal", counted, 5);
  followWorkspaces([{ name: "api", id: "$1" }, { name: "web", id: "$2" }], "srv-1", counted);
  writes = 0;
  // Nothing new: nothing written.
  followWorkspaces([{ name: "api", id: "$1" }, { name: "web", id: "$2" }], "srv-1", counted);
  expect(writes).toBe(0);
  followWorkspaces([{ name: "api-v2", id: "$1" }, { name: "web", id: "$2" }], "srv-1", counted);
  expect(workspaceView("api-v2", counted, 5)).toBe("terminal");
  expect(workspaceView("api", counted, 5)).toBe("conversation");
  // Gone from the list (killed, or not restored yet): kept.
  followWorkspaces([{ name: "web", id: "$2" }], "srv-1", counted);
  expect(workspaceView("api-v2", counted, 5)).toBe("terminal");
  // Kept as the first version did, a bare view by name: still read, and given its id.
  const old = memory();
  old.setItem("muxnexus.workspace-view", JSON.stringify({ api: "terminal", __proto__x: "terminal" }));
  expect(workspaceView("api", old, 5)).toBe("terminal");
  followWorkspaces([{ name: "api", id: "$7" }], "srv-1", old);
  followWorkspaces([{ name: "renamed", id: "$7" }], "srv-1", old);
  expect(workspaceView("renamed", old, 5)).toBe("terminal");
  // A workspace named like an object's own key moves like any other.
  const odd = memory();
  setWorkspaceView("__proto__", "terminal", odd, 5);
  followWorkspaces([{ name: "__proto__", id: "$3" }], "srv-1", odd);
  followWorkspaces([{ name: "plain", id: "$3" }], "srv-1", odd);
  expect(workspaceView("plain", odd, 5)).toBe("terminal");
  expect(workspaceView("__proto__", odd, 5)).toBe("conversation");
  // After tmux restarts, its ids are handed out again: one now another workspace's moves nothing.
  const restarted = memory();
  setWorkspaceView("api", "terminal", restarted, 5);
  followWorkspaces([{ name: "api", id: "$3" }], "srv-1", restarted);
  followWorkspaces([{ name: "web", id: "$3" }], "srv-2", restarted);
  expect(workspaceView("web", restarted, 5)).toBe("conversation");
  // Restored under its own name, it is found by that, and learns the new server's id.
  followWorkspaces([{ name: "web", id: "$3" }, { name: "api", id: "$4" }], "srv-2", restarted);
  expect(workspaceView("api", restarted, 5)).toBe("terminal");
  followWorkspaces([{ name: "api-v2", id: "$4" }], "srv-2", restarted);
  expect(workspaceView("api-v2", restarted, 5)).toBe("terminal");
  // Renamed, and a new workspace made under its old name, both while this device was away: the id wins.
  const away = memory();
  setWorkspaceView("api", "terminal", away, 5);
  followWorkspaces([{ name: "api", id: "$1" }], "srv-1", away);
  followWorkspaces([{ name: "api", id: "$2" }, { name: "api-v2", id: "$1" }], "srv-1", away);
  expect(workspaceView("api-v2", away, 5)).toBe("terminal");
  expect(workspaceView("api", away, 5)).toBe("conversation");
  // Two kept, one found by id and one by name: read again, nothing to write, whatever order they are put in.
  let rewrites = 0;
  const two = memory();
  const counting: Store = { getItem: (k) => two.getItem(k), setItem: (k, v) => { rewrites++; two.setItem(k, v); } };
  setWorkspaceView("b", "terminal", counting, 5);
  setWorkspaceView("a", "terminal", counting, 5);
  followWorkspaces([{ name: "a", id: "$1" }, { name: "b", id: "$2" }], "srv-1", counting);
  followWorkspaces([{ name: "a", id: "$1" }, { name: "b", id: "$2" }], "srv-1", counting);
  rewrites = 0;
  followWorkspaces([{ name: "a", id: "$1" }, { name: "b", id: "$2" }], "srv-1", counting);
  expect(rewrites).toBe(0);
});

const win = (id: string, over: Partial<WindowInfo> = {}): WindowInfo => ({ id, index: 0, name: "sh", active: false, panes: 1, ...over });

test("the window shown is the asked one, else a waiting one, else tmux's active, else the first", () => {
  const ws = [win("@1"), win("@2", { active: true }), win("@3", { agent: { state: "input" } as WindowInfo["agent"] })];
  expect(conversationWindow(ws, "@1")).toBe("@1");
  expect(conversationWindow(ws, "@9")).toBe("@3");
  expect(conversationWindow(ws, null)).toBe("@3");
  expect(conversationWindow([win("@1"), win("@2", { active: true })], null)).toBe("@2");
  expect(conversationWindow([win("@1"), win("@2")], null)).toBe("@1");
  expect(conversationWindow([], null)).toBeNull();
});

test("a conversation page sends nothing that attaches, sizes or types into a terminal", () => {
  // The note's ⌘Enter pastes into the tab's prompt at the desk: in conversation mode it goes to the composer instead.
  expect([...TERMINAL_MESSAGES].sort()).toEqual(["attach", "attach-view", "paste-to-window", "resize", "scroll", "select-window"]);
});

test("withLocalActive marks only the chosen window of the chosen session active", () => {
  const sessions = [
    { name: "a", windows: [win("@1", { active: true }), win("@2")] },
    { name: "b", windows: [win("@3", { active: true })] },
  ] as SessionInfo[];
  const out = withLocalActive(sessions, "a", "@2");
  expect(out[0]!.windows.map((w) => w.active)).toEqual([false, true]);
  expect(out[1]).toBe(sessions[1]);
  expect(withLocalActive(sessions, null, null)).toBe(sessions);
});

const T0 = Date.parse("2026-11-13T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const you = (id: string, s = 0): ConvItem => ({ id, kind: "you", at: at(s), text: id });
const said = (id: string, s = 0): ConvItem => ({ id, kind: "agent", at: at(s), text: id });
const step = (id: string, summary = "Ran mvn -q test", s = 0): ConvItem => ({ id, kind: "step", at: at(s), tool: "Bash", summary, input: "{}" });
const result = (id: string, ok = true, output = "done", s = 1): StepResult => ({ id, kind: "step-result", ok, output, at: at(s) });
const ids = (list: ConvItem[]) => list.map((i) => i.id);
const resultOf = (list: ConvItem[], id: string) => {
  const it = list.find((i) => i.id === id);
  return it?.kind === "step" ? it.result : undefined;
};

test("merging appends, prepends, dedupes and applies a step's late result", () => {
  let list = mergeItems([], [you("u1"), step("s1")], "append");
  expect(ids(list)).toEqual(["u1", "s1"]);
  expect(resultOf(list, "s1")).toBeUndefined();

  // The result arrives with the next poll: the step shown takes it, nothing new is listed.
  const before = list;
  list = mergeItems(list, [result("s1", false, "1 test failed"), said("a1")], "append");
  expect(ids(list)).toEqual(["u1", "s1", "a1"]);
  expect(resultOf(list, "s1")).toEqual({ ok: false, output: "1 test failed", at: at(1) });
  expect(resultOf(before, "s1")).toBeUndefined();

  // An older page goes on top; what is already listed is not listed twice.
  list = mergeItems(list, [you("u0"), you("u1")], "prepend");
  expect(ids(list)).toEqual(["u0", "u1", "s1", "a1"]);
  list = mergeItems(list, [said("a1"), you("u2")], "append");
  expect(ids(list)).toEqual(["u0", "u1", "s1", "a1", "u2"]);

  // A result in the same batch as its step, and one for a step the older page brings.
  expect(resultOf(mergeItems([], [step("s2"), result("s2")], "append"), "s2")?.ok).toBe(true);
  const older = mergeItems([said("a9")], [step("s9"), result("s9", true, "ok")], "prepend");
  expect(ids(older)).toEqual(["s9", "a9"]);
  expect(resultOf(older, "s9")?.output).toBe("ok");
  // A result with no step to apply to is not an item.
  expect(ids(mergeItems([said("a1")], [result("gone")], "append"))).toEqual(["a1"]);
});

test("two or more steps in a row fold into one run; one alone, or one set apart, stands alone", () => {
  const shape = (out: ReturnType<typeof foldSteps>) => out.map((x) => (Array.isArray(x) ? x.map((s) => s.id) : x.id));
  const none = () => false;
  const list = [said("a1"), step("s1"), step("s2"), step("s3"), said("a2"), step("s4"), you("u1"), step("s5"), step("s6")];
  expect(shape(foldSteps(list, none))).toEqual(["a1", ["s1", "s2", "s3"], "a2", "s4", "u1", ["s5", "s6"]]);
  // A step set apart (one that sent files) breaks the run around it.
  const apart = (s: { id: string }) => s.id === "s2";
  expect(shape(foldSteps(list, apart))).toEqual(["a1", "s1", "s2", "s3", "a2", "s4", "u1", ["s5", "s6"]]);
  expect(shape(foldSteps([], none))).toEqual([]);
});

test("a run's line counts what it did, in the order first done", () => {
  const steps = [
    step("s1", "Ran ls"), step("s2", "Read Banner.java"), step("s3", "Ran mvn -q test"),
    step("s4", "Edited Banner.java"), step("s5", "Wrote Note.md"), step("s6", "Searched TODO"),
    { ...step("s7", "TaskUpdate"), tool: "TaskUpdate" }, { ...step("s8", "TaskUpdate"), tool: "TaskUpdate" }, { ...step("s9", "TaskCreate"), tool: "TaskCreate" },
  ] as Extract<ConvItem, { kind: "step" }>[];
  expect(runLine(steps)).toBe("2 commands, 1 file read, 2 edits, 1 search, Task update ×2, Task create");
  expect(runLine(steps.slice(0, 1))).toBe("1 command");
  expect(runLine([steps[1]!, { ...steps[1]!, id: "r2" }])).toBe("2 files read");
  // Steps listed from their result alone have no tool to name.
  const earlier = { ...steps[0]!, tool: "", summary: "Output of an earlier step" };
  expect(runLine([earlier, { ...earlier, id: "e2" }, steps[0]!])).toBe("2 earlier steps, 1 command");
});

test("the working line names the step still running", () => {
  const items = [you("u1"), step("s0", "Ran ls"), said("a1"), step("s1", "Ran mvn -q test")];
  const done = mergeItems([], [...items.slice(0, 2), result("s0")], "append").concat(items.slice(2));
  expect(workingLine(done, T0 + 125_000)).toBe("Running mvn -q test · 2m");
  // Under a minute there is no time to give.
  expect(workingLine(done, T0 + 30_000)).toBe("Running mvn -q test");
  expect(workingLine([step("e1", "Edited Banner.java")], T0 + 60_000)).toBe("Editing Banner.java · 1m");
  // Once it has its result, nothing is running.
  expect(workingLine(mergeItems(done, [result("s1")], "append"), T0 + 125_000)).toBeNull();
  // A step that never got a result, with the agent writing after it, is not what runs now.
  expect(workingLine([step("old"), said("a2")], T0 + 125_000)).toBeNull();
  expect(workingLine([], T0)).toBeNull();
});

test("new items don't move a reader who scrolled up", () => {
  // scrollTop, scrollHeight, clientHeight
  expect(stuckToBottom(600, 1000, 400)).toBe(true);
  expect(stuckToBottom(560, 1000, 400)).toBe(true);
  expect(stuckToBottom(559, 1000, 400)).toBe(false);
  expect(stuckToBottom(0, 1000, 400)).toBe(false);
  // Less than a screenful is always at its end.
  expect(stuckToBottom(0, 300, 400)).toBe(true);
});

/** The card a real agent's pane reads as (Task 3's captures). */
const paneCard = (kind: AgentKind, name: string): Card => {
  const ansi = readFileSync(new URL(`./fixtures/conversation/pane-${kind}-${name}.ansi`, import.meta.url), "utf8");
  const card = adapterFor(kind).readPane(ansi).dialog;
  if (!card) throw new Error(`no card in pane-${kind}-${name}`);
  return card;
};
const indexes = (options: { index: number }[]) => options.map((o) => o.index);

test("don't-ask-again options are never the primary button", () => {
  // Bash: 2 always allows a folder, 3 switches to auto mode.
  const bash = cardButtons(paneCard("claude", "bash-permission"));
  expect(bash.primary[0]).toEqual({ index: 1, label: "Yes" });
  expect(indexes(bash.primary)).toEqual([1, 4]);
  expect(indexes(bash.secondary)).toEqual([2, 3]);
  // Codex: 2 stops asking for commands like this one.
  const codex = cardButtons(paneCard("codex", "approval"));
  expect(codex.primary[0]).toEqual({ index: 1, label: "Yes, proceed" });
  expect(indexes(codex.primary)).toEqual([1, 3]);
  expect(indexes(codex.secondary)).toEqual([2]);
  // A plan's first row switches to auto mode: the main button is the first row that doesn't.
  const plan = cardButtons(paneCard("claude", "plan"));
  expect(plan.primary[0]).toEqual({ index: 2, label: "Yes, manually approve edits" });
  expect(indexes(plan.secondary)).toEqual([1]);
  for (const b of [bash, codex, plan]) {
    expect(b.primary.some((o) => o.secondary)).toBe(false);
    expect(b.secondary.every((o) => o.secondary)).toBe(true);
  }
});

test("a card's title says what it asks in plain words", () => {
  expect(cardTitle(paneCard("claude", "bash-permission"))).toBe("Allow Bash command: touch probe.txt && sleep 20?");
  expect(cardTitle(paneCard("claude", "write-permission"))).toBe("Allow Create file: notes.txt?");
  // An Edit's first line is the file; the diff stays in the detail.
  expect(cardTitle(paneCard("claude", "edit-permission"))).toBe("Allow Edit file: notes.txt?");
  expect(cardTitle(paneCard("codex", "approval"))).toBe("Would you like to run the following command?");
  expect(cardTitle(paneCard("claude", "question"))).toBe("Pick a colour");
  const bash = paneCard("claude", "bash-permission");
  expect(cardTitle({ ...bash, detail: undefined })).toBe("Allow Bash command?");
  // A long command is cut in the title; the detail holds it whole.
  const long = cardTitle({ ...bash, detail: `echo ${"x".repeat(200)}\nls` });
  expect(long.length).toBeLessThan(110);
  expect(long).toEndWith("…?");
});

test("a No that takes words may go without them; a question's or plan's field may not", () => {
  // The permission's No and Codex's decline say No outright; the others are no answer blank (the server's keysFor).
  expect(wordsOptional(paneCard("claude", "bash-permission"))).toBe(true);
  expect(wordsOptional(paneCard("codex", "approval"))).toBe(true);
  expect(wordsOptional(paneCard("claude", "plan"))).toBe(false);
  expect(wordsOptional(paneCard("claude", "question"))).toBe(false);
});

test("a dialog not shown before takes taps only after a moment", () => {
  // Q1 answered and Q2 drawn in its place, its options where Q1's were: a second tap meant for Q1 must not answer Q2.
  const q1 = cardArmedAt(null, "q1", T0);
  expect(q1).toBe(T0 + CARD_ARM_MS);
  const q2 = cardArmedAt({ fingerprint: "q1", at: q1 }, "q2", T0 + 1000);
  expect(q2).toBe(T0 + 1000 + CARD_ARM_MS);
  expect(T0 + 1000 + 150 < q2).toBe(true);
  // The same dialog again (its highlight moved, the agent's state changed) keeps the time it had.
  expect(cardArmedAt({ fingerprint: "q2", at: q2 }, "q2", T0 + 1100)).toBe(q2);
  expect(CARD_ARM_MS).toBeGreaterThanOrEqual(300);
});

test("PR links read as owner/repo#number", () => {
  const rows = linkRows([
    { url: "https://github.com/o/r/pull/12", pr: true },
    { url: "https://github.com/o/r/pull/12/files#diff", pr: true },
    { url: "https://gitlab.example.com/g/p/-/merge_requests/3", pr: true },
    { url: "https://example.com/", pr: false },
    { url: "https://docs.example.com/a/very/long/path/that/keeps/going/and/going/forever/index.html?q=1", pr: false },
    { url: "not a url", pr: false },
  ]);
  expect(rows[0]).toEqual({ url: "https://github.com/o/r/pull/12", label: "o/r#12", pr: true });
  expect(rows[1]!.label).toBe("o/r#12");
  expect(rows[2]!.label).toBe("gitlab.example.com/g/p/-/merge_requests/3");
  expect(rows[3]!.label).toBe("example.com");
  expect(rows[4]!.label.length).toBe(48);
  expect(rows[4]!.label.endsWith("…")).toBe(true);
  expect(rows[5]!.label).toBe("not a url");
});

test("a step that failed or was denied reads as what was tried, not as done", () => {
  const step = (summary: string, ok?: boolean): Extract<ConvItem, { kind: "step" }> => ({
    id: "s", kind: "step", at: "2026-01-01T10:00:00.000Z", tool: "Write", summary, input: "",
    ...(ok === undefined ? {} : { result: { ok, output: "", at: "2026-01-01T10:00:01.000Z" } }),
  });
  expect(stepLine(step("Wrote note.txt", false))).toBe("Write note.txt");
  expect(stepLine(step("Ran mvn -q test", false))).toBe("Run mvn -q test");
  expect(stepLine(step("Edited a.ts", false))).toBe("Edit a.ts");
  expect(stepLine(step("Searched foo", false))).toBe("Search foo");
  expect(stepLine(step("WebFetch", false))).toBe("WebFetch");
  // Done, or not done yet: as the server words it.
  expect(stepLine(step("Wrote note.txt", true))).toBe("Wrote note.txt");
  expect(stepLine(step("Wrote note.txt"))).toBe("Wrote note.txt");
});

test("the text box's words are bound to the conversation they were begun for", () => {
  const none = { text: "", for: null };
  // Begun (empty to some text) while A shows: for A.
  const a = composedAs(none, "fix the", "A");
  expect(a).toEqual({ text: "fix the", for: "A" });
  // More words, even once B shows (a /clear at the desk): still for A.
  expect(composedAs(a, "fix the tests", "B")).toEqual({ text: "fix the tests", for: "A" });
  // Emptied: for nothing, and the next words are for whatever shows then.
  const emptied = composedAs(a, "  ", "B");
  expect(emptied).toEqual({ text: "  ", for: null });
  expect(composedAs(emptied, "new", "B")).toEqual({ text: "new", for: "B" });
});

test("Send goes to the conversation the words were written for, and asks first when the tab now holds another", () => {
  const forA = { text: "fix the tests", for: "A" };
  expect(sendAs(forA, "A")).toEqual({ send: "A" });
  expect(writtenElsewhere(forA, "A")).toBe(false);
  // B in the tab now: ask, and only a yes rebinds (the caller sends with { ...c, for: "B" }).
  expect(sendAs(forA, "B")).toEqual({ ask: true });
  expect(writtenElsewhere(forA, "B")).toBe(true);
  expect(sendAs({ ...forA, for: "B" }, "B")).toEqual({ send: "B" });
  // Words with no conversation to them are asked about too; nothing to send, or nothing to send to, is no send.
  expect(sendAs({ text: "x", for: null }, "B")).toEqual({ ask: true });
  expect(sendAs({ text: " ", for: "A" }, "A")).toBeNull();
  expect(sendAs(forA, null)).toBeNull();
  // While the tab's conversation isn't known yet (opening), the words aren't said to be for another.
  expect(writtenElsewhere(forA, null)).toBe(false);
  expect(writtenElsewhere({ text: "", for: "A" }, "B")).toBe(false);
});

test("a card's answer names the conversation the card was read for, never the one shown by then", () => {
  const card = adapterFor("claude").readPane(readFileSync(new URL("./fixtures/conversation/pane-claude-bash-no-card.ansi", import.meta.url), "utf8")).dialog!;
  const yes = card.options[0]!;
  const no = card.options.at(-1)!;
  // Drawn for A; the view shows B by the tap (a /clear at the desk, its `conv` in before the card's reset).
  const shown = { card, for: "A" };
  expect(answerMessage(shown, { windowId: "@1", conversation: "B" }, "r1", yes)).toEqual({ t: "conv-answer", req: "r1", windowId: "@1", conversation: "A", fingerprint: card.fingerprint, option: 1 });
  expect(answerMessage(shown, { windowId: "@1", conversation: "B" }, "r2", no, "use the other folder")).toMatchObject({ conversation: "A", option: no.index, text: "use the other folder" });
  // A card read for no conversation answers nothing.
  expect(answerMessage({ card, for: null }, { windowId: "@1", conversation: "B" }, "r3", yes)).toBeNull();
  // But a trust question, which an agent asks before it has one: answered for none.
  const trust: Card = {
    kind: "trust", title: "Trust this folder?", detail: "/srv/shop", fingerprint: "f", selected: 1,
    options: [{ index: 2, label: "Yes, I trust this folder" }, { index: 1, label: "No, exit" }],
  };
  expect(answerMessage({ card: trust, for: null }, { windowId: "@1", conversation: null }, "r4", trust.options[0]!))
    .toEqual({ t: "conv-answer", req: "r4", windowId: "@1", conversation: null, fingerprint: "f", option: 2 });
});

test("the unsent refusal says only what is known: the words may be in the desk's prompt, or never showed", () => {
  // Refused before Enter: a dialog drew over them, or they never showed (Claude's survey took a digit, a leading `!`
  // switched it to bash mode), or the desk's own words took their place.
  expect(CONV_ERROR.unsent).toBe("Not sent. Your words may be in the prompt at the desk: check Screen.");
});

test("a card counts only for the tab and conversation shown now", () => {
  const shown = { windowId: "@1", conversation: "A" };
  expect(readForShown({ windowId: "@1", conversation: "A" }, shown)).toBe(true);
  // A card read for the conversation before (a /clear meanwhile), or for none.
  expect(readForShown({ windowId: "@1", conversation: "B" }, shown)).toBe(false);
  expect(readForShown({ windowId: "@1", conversation: null }, shown)).toBe(false);
});

test("a hit in a step's result that isn't loaded yet is fetched, though the step is listed", () => {
  const call: ConvItem = { id: "t1", kind: "step", at: "2026-01-01T10:00:00.000Z", tool: "Bash", summary: "Ran make all", input: '{"command":"make all"}' };
  // The call is listed, its result (where the match is) on a page not loaded: the page around the hit is read.
  expect(hitShown(call, "needle")).toBe(false);
  expect(hitShown(undefined, "needle")).toBe(false);
  // The match is in what is listed: shown at once.
  expect(hitShown(call, "MAKE ALL")).toBe(true);
  expect(hitShown({ ...call, result: { ok: true, output: "build done: needle here", at: "2026-01-01T10:09:00.000Z" } }, "needle")).toBe(true);
  expect(hitShown({ id: "a1", kind: "agent", at: "", text: "the needle" }, "needle")).toBe(true);
});

test("a page is taken only for the request it answers: two search jumps each get their own", () => {
  // Hit 1 tapped, then hit 2 before hit 1's page came: only hit 2's page is wanted, for hit 2.
  const out = { more: null, around: "around-2", start: 5000 };
  expect(pageFor({ req: "around-1", start: 100, end: 900 }, out)).toBeNull();
  expect(pageFor({ req: "around-2", start: 2000, end: 2600 }, out)).toBe("around");
  // An older page out while a jump is too: each answer goes to its own request, wherever its page ends.
  const both = { more: "more-3", around: "around-4", start: 5000 };
  expect(pageFor({ req: "more-3", start: 4000, end: 5000 }, both)).toBe("more");
  expect(pageFor({ req: "around-4", start: 4400, end: 5000 }, both)).toBe("around");
  expect(pageFor({ req: "more-1", start: 4000, end: 5000 }, both)).toBeNull();
  expect(pageFor({ req: "more-3", start: 0, end: 0 }, { more: null, around: null, start: 5000 })).toBeNull();
});

test("a page, search or links answer counts only for the tab and conversation shown now", () => {
  const shown = { windowId: "@1", conversation: "A" };
  expect(readForShown({ windowId: "@1", conversation: "A" }, shown)).toBe(true);
  // Read before a /clear (the tab holds B now), or for the tab shown before: dropped.
  expect(readForShown({ windowId: "@1", conversation: "A" }, { windowId: "@1", conversation: "B" })).toBe(false);
  expect(readForShown({ windowId: "@2", conversation: "A" }, shown)).toBe(false);
  expect(readForShown({ windowId: "@1", conversation: null }, shown)).toBe(false);
  // A tab with no conversation yet: an answer read for none is its own.
  expect(readForShown({ windowId: "@1", conversation: null }, { windowId: "@1", conversation: null })).toBe(true);
});

test("a step's text is cut to the clip, or, for a search match past it, to a window around the match", () => {
  const long = `${"a".repeat(5000)}NEEDLE${"b".repeat(5000)}`;
  // Short, or the match inside the clip: from the start, as always, the match where it is.
  expect(clipAround("short needle text", 4000, "needle")).toEqual({ text: "short needle text", at: 6 });
  expect(clipAround(`x needle ${"c".repeat(5000)}`, 4000, "NEEDLE")).toEqual({ text: `x needle ${"c".repeat(3991)}\n… 1009 more characters`, at: 2 });
  // No query, or none found: the clip from the start.
  expect(clipAround(long, 4000)).toEqual({ text: `${"a".repeat(4000)}\n… 6006 more characters` });
  expect(clipAround(long, 4000, "missing")).toEqual({ text: `${"a".repeat(4000)}\n… 6006 more characters` });
  // Past the clip: a window of the clip's length around the match, each cut end marked.
  const w = clipAround(long, 4000, "needle");
  expect(w.text.startsWith("… 3003 characters before\n")).toBe(true);
  expect(w.text.endsWith("\n… 3003 more characters")).toBe(true);
  expect(w.text.slice(w.at!, w.at! + 6)).toBe("NEEDLE");
  expect(w.text.length - "… 3003 characters before\n".length - "\n… 3003 more characters".length).toBe(4000);
  // Near the end: the window ends with the text, unmarked there.
  const tail = clipAround(`${"a".repeat(9000)}NEEDLE`, 4000, "needle");
  expect(tail.text).toBe(`… 5006 characters before\n${"a".repeat(3994)}NEEDLE`);
  expect(tail.text.slice(tail.at!, tail.at! + 6)).toBe("NEEDLE");
});

const out = (o: Partial<Outgoing> = {}): Outgoing => ({ req: "send-1", text: "run the tests", files: 0, to: "c1", after: null, state: "sent", ...o });
const mine = (id: string, text: string, queued = false): ConvItem => ({ id, kind: "you", at: "", text, ...(queued ? { queued: true } : {}) });

test("a sent message is settled by the user's own words in the transcript, however they were spaced", () => {
  expect(settles(out(), mine("a", "run the tests"))).toBe(true);
  expect(settles(out(), mine("a", " run  the tests \n", true))).toBe(true);
  expect(settles(out(), mine("a", "run the linter"))).toBe(false);
  // Words merely found inside another message are not it: a short one is in most sentences.
  expect(settles(out({ text: "k" }), mine("a", "make a file"))).toBe(false);
  expect(settles(out({ text: "ok" }), mine("a", "look at this"))).toBe(false);
  expect(settles(out(), mine("a", "do not run the tests yet"))).toBe(false);
  // The agent's own words, or a step, are never the user's message.
  expect(settles(out(), { id: "a", kind: "agent", at: "", text: "run the tests" })).toBe(false);
  expect(settles(out(), { id: "a", kind: "step", at: "", tool: "Bash", summary: "Ran run the tests", input: "run the tests" })).toBe(false);
});

test("words sent with files, and messages queued together, are found inside the one item they became", () => {
  expect(settles(out({ files: 1 }), mine("a", "run the tests\n/home/me/uploads/log.txt"))).toBe(true);
  expect(settles(out({ files: 1 }), mine("a", "run the tests [Image #3]"))).toBe(true);
  const both = mine("a", "run the tests\nthen push", true);
  expect(unsettled([out(), out({ req: "send-2", text: "then push" })], [both])).toEqual([]);
});

test("files sent alone are settled by the user's next message or images, a slash command by anything", () => {
  const files = out({ text: "", files: 2 });
  expect(settles(files, { id: "a", kind: "images", at: "", paths: ["/tmp/a.png"] })).toBe(true);
  expect(settles(files, mine("a", "[Image #1]"))).toBe(true);
  expect(settles(files, { id: "a", kind: "agent", at: "", text: "ok" })).toBe(false);
  expect(settles(out({ text: "/compact" }), { id: "a", kind: "notice", at: "", text: "Conversation compacted" })).toBe(true);
  // What the agent was already writing is not the command's.
  expect(settles(out({ text: "/compact" }), { id: "a", kind: "agent", at: "", text: "ok" })).toBe(false);
});

test("the same words sent twice: the second is not settled by the first's item", () => {
  const first = out({ text: "continue" });
  const listed = [mine("a", "continue")];
  // Appended items: only what arrived after the send is looked at, so nothing here settles the second.
  const second = out({ req: "send-2", text: "continue", after: "a" });
  expect(unsettled([second], [])).toEqual([second]);
  expect(unsettledOnLoad([second], listed, "c1", "none")).toEqual([second]);
  expect(unsettledOnLoad([second], [...listed, mine("b", "continue")], "c1", "none")).toEqual([]);
  expect(unsettledOnLoad([first], listed, "c1", "none")).toEqual([]);
});

test("a list read anew drops what was sent to another conversation, and keeps a fresh agent's first message", () => {
  expect(unsettledOnLoad([out({ to: "c0" })], [], "c1", "none")).toEqual([]);
  const first = out({ to: "none" });
  expect(unsettledOnLoad([first], [], null, "none")).toEqual([first]);
  expect(unsettledOnLoad([first], [mine("a", "run the tests")], "c1", "none")).toEqual([]);
  // The item it was sent after is no longer listed: an older message with the same words can't be told from it, so it stays.
  const paged = out({ after: "gone" });
  expect(unsettledOnLoad([paged], [mine("z", "run the tests")], "c1", "none")).toEqual([paged]);
});

test("a sent message with no item is dropped once the agent has been idle ten seconds, never while it works or is still sending", () => {
  const sending = out({ state: "sending" });
  expect(expireOutgoing([sending], false, 0)).toEqual([sending]);
  const idle = expireOutgoing([out()], false, 1000);
  expect(idle).toEqual([out({ idleSince: 1000 })]);
  // Nothing changed: the same array, so nothing is drawn again.
  expect(expireOutgoing(idle, false, 1000 + OUTGOING_IDLE_MS - 1)).toBe(idle);
  const busy = [out()];
  expect(expireOutgoing(busy, true, 2000)).toBe(busy);
  expect(expireOutgoing(idle, false, 1000 + OUTGOING_IDLE_MS)).toEqual([]);
  // The agent works again: the wait starts over.
  expect(expireOutgoing(idle, true, 5000)).toEqual([out({ idleSince: undefined })]);
});

test("an outgoing bubble says where it is, and the files that went with its words", () => {
  expect(outgoingTag(out({ state: "sending" }), false)).toBe("Sending…");
  expect(outgoingTag(out(), true)).toBe("queued");
  expect(outgoingTag(out(), false)).toBe("");
  expect(outgoingTag(out({ files: 2 }), true)).toBe("queued · 2 files");
  expect(outgoingTag(out({ text: "", files: 1 }), false)).toBe("");
  expect(outgoingText(out({ text: "", files: 1 }))).toBe("1 file");
  expect(outgoingText(out({ text: " ", files: 3 }))).toBe("3 files");
  expect(outgoingText(out())).toBe("run the tests");
});

test("the working line: the running step names itself, else what the agent's own screen says, its seconds counted on", () => {
  const step: ConvItem = { id: "s", kind: "step", at: "2026-11-13T10:00:00.000Z", tool: "Bash", summary: "Ran bun test", input: "bun test" };
  const t = Date.parse("2026-11-13T10:00:05.000Z");
  // A step still running says what runs, whatever the screen's row says.
  expect(liveLine([step], { phase: "working", elapsed: 9, tokens: "240", rows: [] }, { elapsed: 9, at: t }, t)).toBe("Running bun test");
  expect(liveLine([], null, null, t)).toBe("Working");
  expect(liveLine([], { phase: "thinking", elapsed: 12, tokens: "1.2k", rows: [] }, { elapsed: 12, at: t }, t)).toBe("Thinking · 12s · 1.2k tokens");
  // Read three seconds ago: the count carries on between reads.
  expect(liveLine([], { phase: "working", elapsed: 21, tokens: "1.6k", rows: [] }, { elapsed: 21, at: t - 3400 }, t)).toBe("Working · 24s · 1.6k tokens");
  // A reply being drawn shows no row to read the seconds from: the turn's count from before goes on.
  expect(liveLine([], { phase: "working", rows: ["Tea is"] }, { elapsed: 58, at: t - 6000 }, t)).toBe("Working · 1m04s");
  expect(liveLine([], { phase: "working", rows: [] }, null, t)).toBe("Working");
  expect(liveLine([], { phase: "working", rows: [] }, { elapsed: 3725, at: t }, t)).toBe("Working · 1h02m");
});

test("times as a messenger shows them", async () => {
  const { clockTime, dayKey, dayLabel } = await import("../src/client/conversation/model");
  const at = new Date(2026, 11, 9, 14, 5).toISOString();
  expect(clockTime(at)).toBe("14:05");
  expect(clockTime("")).toBe("");
  expect(dayKey(at)).toBe("2026-12-09");
  expect(dayKey("nope")).toBe("");
  const now = new Date(2026, 11, 9, 23, 59);
  expect(dayLabel("2026-12-09", now)).toBe("Today");
  expect(dayLabel("2026-12-08", now)).toBe("Yesterday");
  expect(dayLabel("2026-12-07", now)).toBe("Mon 7 Dec");
  expect(dayLabel("2025-12-07", now)).toBe("Sun 7 Dec 2025");
});

test("the queue shows only what no bubble on this page stands for, with the images that went with it", async () => {
  const { queuedOnly, queuedTag } = await import("../src/client/conversation/model");
  const queued = [{ text: "run the tests [Image #3]", images: 1 }, { text: "typed at the desk", images: 0 }];
  // Sent from here with an image: its bubble stands for it; the desk's has none.
  expect(queuedOnly(queued, [out({ files: 1 })])).toEqual([{ text: "typed at the desk", images: 0 }]);
  // A page reloaded since keeps no bubble: the queue shows both.
  expect(queuedOnly(queued, [])).toEqual(queued);
  // A slash command, files alone, or words that only begin a queued message stand for none of them.
  expect(queuedOnly(queued, [out({ text: "/model haiku" }), out({ text: "", files: 2 }), out({ text: "typed" })])).toEqual(queued);
  // Images alone stand for a queued message of image tokens alone; a file's path follows the words on a line of its own.
  expect(queuedOnly([{ text: "[Image #4] [Image #5]", images: 2 }], [out({ text: "", files: 2 })])).toEqual([]);
  expect(queuedOnly([{ text: "run the tests\n/srv/a.log", images: 0 }], [out({ files: 1 })])).toEqual([]);
  expect(queuedTag(0)).toBe("queued");
  expect(queuedTag(1)).toBe("queued · 1 image");
  expect(queuedTag(3)).toBe("queued · 3 images");
});
