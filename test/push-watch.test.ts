import { expect, test } from "bun:test";
import type { ConvItem } from "../src/shared/conversation";
import type { AgentState, SessionInfo } from "../src/shared/protocol";
import { createAgentWatch, lastReply, plainLine, waitingOn } from "../src/server/push-watch";
import type { PushMessage } from "../src/server/push";

const session = (name: string, wins: { id: string; state?: AgentState; started?: string; ended?: string }[], extra: Partial<SessionInfo> = {}): SessionInfo => ({
  name, windows: wins.map((w) => ({ id: w.id, name: "claude", active: false, ...(w.state ? { agent: { state: w.state, since: "", ...(w.started ? { turnStartedAt: w.started } : {}), ...(w.ended ? { turnEndedAt: w.ended } : {}) } } : {}) })),
  ...extra,
} as unknown as SessionInfo);

function harness() {
  let sessions: SessionInfo[] = [];
  let present = false;
  let items: ConvItem[] = [];
  const sent: PushMessage[] = [];
  const check = createAgentWatch({
    sessions: async () => sessions,
    items: async () => items,
    present: () => present,
    send: async (m) => { sent.push(m); },
    now: () => Date.parse("2026-12-09T10:00:00Z"),
  });
  return { check, sent, set: (s: SessionInfo[]) => { sessions = s; }, setPresent: (p: boolean) => { present = p; }, setItems: (i: ConvItem[]) => { items = i; } };
}

test("a wait that starts, and a long turn that ends, are sent; what was already so when watching began is not", async () => {
  const h = harness();
  h.set([session("[Personal] muxnexus", [{ id: "@1", state: "input" }, { id: "@2", state: "running" }])]);
  await h.check();
  expect(h.sent).toEqual([]);
  h.setItems([{ id: "s", kind: "step", at: "", tool: "Bash", summary: "Ran git push", detail: "Push the branch", input: "{}" }]);
  h.set([session("[Personal] muxnexus", [{ id: "@1", state: "running" }, { id: "@2", state: "input" }])]);
  await h.check();
  expect(h.sent).toEqual([{ title: "muxnexus › claude needs you", body: "Wants to: Push the branch", tag: "@2", url: "/?open=%5BPersonal%5D%20muxnexus&tab=%402" }]);
  h.setItems([{ id: "a", kind: "agent", at: "", text: "## Done\\nAll **tests** pass." }]);
  h.set([session("[Personal] muxnexus", [{ id: "@1", state: "done", started: "2026-12-09T09:58:00Z", ended: "2026-12-09T09:59:59Z" }, { id: "@2", state: "input" }])]);
  await h.check();
  expect(h.sent.at(-1)).toMatchObject({ title: "muxnexus › claude finished", tag: "@1" });
});

test("a short turn, an archived workspace, and anything while someone is at a screen send nothing", async () => {
  const h = harness();
  h.set([session("solo", [{ id: "@1", state: "running" }]), session("old", [{ id: "@9", state: "running" }], { archived: true } as Partial<SessionInfo>)]);
  await h.check();
  h.set([session("solo", [{ id: "@1", state: "done", started: "2026-12-09T09:59:50Z", ended: "2026-12-09T10:00:00Z" }]), session("old", [{ id: "@9", state: "input" }], { archived: true } as Partial<SessionInfo>)]);
  expect(await h.check()).toEqual([]);
  h.setPresent(true);
  h.set([session("solo", [{ id: "@1", state: "input" }])]);
  expect(await h.check()).toEqual([]);
  h.setPresent(false);
  h.set([session("solo", [{ id: "@1", state: "running" }])]);
  await h.check();
  h.set([session("solo", [{ id: "@1", state: "input" }])]);
  expect(await h.check()).toMatchObject([{ title: "solo needs you", body: "Waiting for your answer" }]);
});

test("what a note says", () => {
  expect(plainLine("## Title\n- **bold** and `code` and [a link](https://x)\n```\nskipped\n```\nend")).toBe("Title bold and code and a link end");
  expect(plainLine("x".repeat(300)).length).toBe(180);
  const ask: ConvItem = { id: "q", kind: "step", at: "", tool: "AskUserQuestion", summary: "Asked …", input: JSON.stringify({ questions: [{ question: "Ship it?" }] }) };
  expect(waitingOn([ask])).toBe("Ship it?");
  expect(waitingOn([{ ...ask, result: { ok: true, output: "", at: "" } }, { id: "a", kind: "agent", at: "", text: "Which one?" }])).toBe("Which one?");
  expect(waitingOn([{ id: "u", kind: "you", at: "", text: "go" }])).toBeNull();
  expect(lastReply([{ id: "a", kind: "agent", at: "", text: "Done." }, { id: "s", kind: "step", at: "", tool: "Bash", summary: "Ran x", input: "", result: { ok: true, output: "", at: "" } }])).toBe("Done.");
});

test("after a reset, the next look only learns the states again", async () => {
  const h = harness();
  h.set([session("solo", [{ id: "@1", state: "running" }])]);
  await h.check();
  h.check.reset();
  h.set([session("solo", [{ id: "@1", state: "input" }])]);
  expect(await h.check()).toEqual([]);
});
