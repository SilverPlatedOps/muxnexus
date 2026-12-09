import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { adapterFor } from "../src/server/conversation/adapter";
import { stepSummary } from "../src/server/conversation/items";

const rows = (name: string) =>
  readFileSync(new URL(`./fixtures/conversation/${name}.jsonl`, import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const claude = rows("claude-turns");
const codex = rows("codex-turns");
const harness = rows("claude-harness");
const one = (kind: "claude" | "codex", row: unknown) => adapterFor(kind).rowItems(row);

test("a typed prompt, a queued prompt and a queued_command attachment are all the user's", () => {
  expect(one("claude", claude[0])).toMatchObject([{ kind: "you", text: "run the tests" }]);
  expect(one("claude", claude[0])[0]).not.toHaveProperty("queued");
  expect(one("claude", claude[1])).toMatchObject([{ kind: "you", text: "and then lint", queued: true }]);
  expect(one("claude", claude[2])).toMatchObject([{ kind: "you", text: "also check types", queued: true }]);
});

test("a message queued mid-turn with an image keeps its words, and says how many images went with it", () => {
  // 2.1.340: with an image the queued prompt is blocks, the words then the image's data.
  const row = {
    type: "attachment", uuid: "q1", timestamp: "2026-01-01T10:00:00.000Z",
    attachment: { type: "queued_command", commandMode: "prompt", prompt: [{ type: "text", text: "the upload fails too [Image #5]" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } }] },
  };
  expect(one("claude", row)).toEqual([{ id: "q1", kind: "you", at: "2026-01-01T10:00:00.000Z", text: "the upload fails too [Image #5]", queued: true, images: 1 }]);
  const plain = { ...row, attachment: { ...row.attachment, prompt: "and lint" } };
  expect(one("claude", plain)).toEqual([{ id: "q1", kind: "you", at: "2026-01-01T10:00:00.000Z", text: "and lint", queued: true }]);
  expect(one("claude", { ...row, attachment: { ...row.attachment, prompt: 7 } })).toEqual([]);
});

test("the queue's rows: added with the words, the oldest taken as the next turn, or one dropped by its words", async () => {
  const { foldQueue, queuedShown } = await import("../src/server/conversation/queue");
  const op = (row: unknown) => adapterFor("claude").queueOp!(row);
  const q = (operation: string, content?: string, reason?: string) => ({ type: "queue-operation", operation, timestamp: "t", sessionId: "s", ...(content === undefined ? {} : { content }), ...(reason ? { reason } : {}) });
  expect(op(q("enqueue", "and lint"))).toEqual({ op: "add", text: "and lint" });
  expect(op(q("dequeue"))).toEqual({ op: "take" });
  expect(op(q("remove", "and lint", "absorbed_mid_turn"))).toEqual({ op: "drop", text: "and lint" });
  expect(op(q("enqueue"))).toBeNull();
  expect(op(claude[0])).toBeNull();
  const ops = [q("enqueue", "<task-notification>done</task-notification>"), q("enqueue", "and lint"), q("enqueue", "look [Image #2] [Image #3]"), q("dequeue")].map((r) => op(r)!);
  // The oldest went as the next turn: the harness's report, never shown, counts in the order.
  expect(foldQueue([], ops)).toEqual(["and lint", "look [Image #2] [Image #3]"]);
  expect(queuedShown(foldQueue([], ops))).toEqual([{ text: "and lint", images: 0 }, { text: "look [Image #2] [Image #3]", images: 2 }]);
  expect(foldQueue(["and lint", "look"], [op(q("remove", "look", "absorbed_mid_turn"))!])).toEqual(["and lint"]);
  // Taken that was added before the rows read: nothing to take.
  expect(foldQueue([], [{ op: "take" }, { op: "drop", text: "x" }])).toEqual([]);
  // Words of the user's own that begin with a tag are still theirs.
  expect(queuedShown(["<Button> does not render"])).toEqual([{ text: "<Button> does not render", images: 0 }]);
  expect(queuedShown(["<task-notification>x</task-notification>", "[muxnexus · ops · #6 · from @codex (Codex) · peer, not the user]\nhi"])).toEqual([]);
});

test("a room's message is a peer's, with who sent it", () => {
  expect(one("claude", claude[3])).toMatchObject([{ kind: "peer", from: "codex", text: "please review" }]);
  expect(one("claude", claude[4])).toMatchObject([{ kind: "peer", from: "user" }]);
  const room = { type: "user", uuid: "x", timestamp: "t", message: { content: "[muxnexus · ops · #6 · from muxnexus · the room, not the user]\nhi" } };
  expect(one("claude", room)).toMatchObject([{ kind: "peer", from: "muxnexus" }]);
});

test("assistant text is the agent's; thinking and sidechains are never shown", () => {
  expect(one("claude", claude[5])).toEqual([{ id: "s1:1", kind: "agent", at: "2026-01-01T10:00:05.000Z", text: "Running them now." }]);
  expect(one("claude", claude[6])).toEqual([]);
});

test("a tool call is one step and its result arrives by id", () => {
  expect(one("claude", claude[7])).toMatchObject([{ kind: "step", tool: "Bash", summary: "Ran mvn -q test", id: "toolu_1" }]);
  expect(one("claude", claude[8])).toMatchObject([{ kind: "step-result", id: "toolu_1", ok: true }]);
  expect(one("claude", claude[9])).toMatchObject([{ kind: "step-result", id: "toolu_2", ok: false }]);
});

test("a denial and an interrupt are notices", () => {
  expect(one("claude", claude[10])).toMatchObject([{ kind: "step-result", id: "toolu_3", ok: false }]);
  expect(one("claude", claude[11])).toMatchObject([{ kind: "notice", text: "Interrupted" }]);
  expect(one("claude", claude[12])).toMatchObject([{ kind: "notice", text: "Conversation compacted" }]);
});

test("what the harness writes in the user's turn is never the user's", () => {
  // /context's output, a local command's caveat and a compacted conversation's summary: nothing to show.
  for (const k of [0, 1, 4]) expect(one("claude", harness[k])).toEqual([]);
  // A slash command is a notice naming it, with any arguments, and its answer another, its terminal colours taken off.
  expect(one("claude", harness[2])).toEqual([{ id: "h3", kind: "notice", at: "2026-01-01T11:00:02.000Z", text: "/compact" }]);
  expect(one("claude", harness[3])).toEqual([{ id: "h4", kind: "notice", at: "2026-01-01T11:00:03.000Z", text: "Compacted" }]);
  expect(one("claude", harness[5])).toMatchObject([{ kind: "notice", text: "/review the parser" }]);
  // A background task's news, as a row or queued mid-turn: dropped (the same task may report more than once).
  expect(one("claude", harness[6])).toEqual([]);
  expect(one("claude", harness[7])).toEqual([]);
  // A subagent's hand-back is a notice; its meta copy is dropped.
  expect(one("claude", harness[8])).toEqual([{ id: "h9", kind: "notice", at: "2026-01-01T11:00:08.000Z", text: "Message from another agent" }]);
  expect(one("claude", harness[9])).toEqual([]);
  // A room's message queued as meta is still a peer's.
  expect(one("claude", harness[10])).toMatchObject([{ kind: "peer", from: "codex", text: "ready when you are" }]);
  // The user's own words stay the user's, a leading tag and all.
  expect(one("claude", harness[13])).toMatchObject([{ kind: "you", text: "<div> is never closed in the header" }]);
});

test("a shell command typed with ! is a step, and its output, without colours, its result", () => {
  expect(one("claude", harness[11])).toEqual([{ id: "h12", kind: "step", at: "2026-01-01T11:00:11.000Z", tool: "Bash", summary: "Ran ls -la", input: "ls -la" }]);
  expect(one("claude", harness[12])).toEqual([{ id: "h12", kind: "step-result", ok: true, output: "notes.txt", at: "2026-01-01T11:00:12.000Z" }]);
  // Only stderr: failed.
  expect(one("claude", harness[15])).toMatchObject([{ id: "h17", kind: "step-result", ok: false, output: "ls: nope: No such file or directory" }]);
});

test("a denial marked only by toolDenialKind is a failed step", () => {
  expect(one("claude", harness[14])).toMatchObject([{ kind: "step-result", id: "toolu_9", ok: false }]);
});

test("codex: user, assistant, exec calls and aborts", () => {
  expect(one("codex", codex[0])).toEqual([]);
  expect(one("codex", codex[1])).toMatchObject([{ kind: "you", text: "run the tests" }]);
  expect(one("codex", codex[2])).toMatchObject([{ kind: "agent", text: "On it." }]);
  expect(one("codex", codex[3])).toMatchObject([{ kind: "step", id: "call_1", tool: "exec", summary: "Ran bun test" }]);
  expect(one("codex", codex[4])).toMatchObject([{ kind: "step-result", id: "call_1", ok: true, output: "all passed" }]);
  expect(one("codex", codex[5])).toMatchObject([{ kind: "step", id: "call_2", summary: "Ran ls -la" }]);
  expect(one("codex", codex[6])).toMatchObject([{ kind: "step-result", id: "call_2", ok: false }]);
  expect(one("codex", codex[7])).toMatchObject([{ kind: "notice", text: "Interrupted" }]);
});

test("codex: a step failed when its script threw or its one command exited non-zero", async () => {
  const { codexOk } = await import("../src/server/conversation/codex");
  const ran = (o: object) => `Script completed\nWall time 0.4 seconds\nOutput:\n${JSON.stringify(o)}`;
  expect(codexOk(ran({ chunk_id: "a", wall_time_seconds: 0.1, exit_code: 0, output: "ok" }))).toBe(true);
  expect(codexOk(ran({ chunk_id: "a", wall_time_seconds: 0.1, exit_code: 1, output: "FAIL" }))).toBe(false);
  expect(codexOk("Script failed\nWall time 0.0 seconds\nOutput:\n\nScript error:\nSyntaxError: Unexpected token '{'")).toBe(false);
  // Several commands, one line each: nothing plain about the whole.
  expect(codexOk(`Script completed\nWall time 1 seconds\nOutput:\n${JSON.stringify({ i: 0, value: { exit_code: 1 } })}\n${JSON.stringify({ i: 1, value: { exit_code: 0 } })}`)).toBe(true);
  expect(codexOk("Script running with cell ID 27\nWall time 1.0 seconds\nOutput:\n")).toBe(true);
  expect(codexOk("Chunk ID: 9f\nWall time: 0.1 seconds\nProcess exited with code 2\nOutput:\nnope")).toBe(false);
  expect(codexOk("Process exited with code 0\nOutput:\nfine")).toBe(true);
  expect(codexOk("Exit code: 1\nWall time: 0.2 seconds\nOutput:\nx")).toBe(false);
  expect(codexOk(JSON.stringify({ output: "x", metadata: { exit_code: 127, duration_seconds: 0.1 } }))).toBe(false);
  expect(codexOk("aborted by user after 3s")).toBe(false);
  // A command's own output that merely says so is not a failure.
  expect(codexOk("Script completed\nOutput:\nthe log says: Process exited with code 1")).toBe(true);
});

test("codex: the instructions and notes it injects are never the user's; a room's message is a peer's", () => {
  const user = (text: string) => ({ timestamp: "2026-01-01T10:00:09.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  expect(one("codex", user("# AGENTS.md instructions for /work\n\n<INSTRUCTIONS>\nbe brief\n</INSTRUCTIONS>"))).toEqual([]);
  expect(one("codex", user("<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>"))).toEqual([]);
  // An automation's wake-up, and what the Codex app adds about the page or block in view (Codex labels them
  // `user.heartbeat` and `additional_content.*` in the row's own metadata, never `user.text`).
  expect(one("codex", user("<heartbeat>\n<automation_id>nightly</automation_id>\n<current_time_iso>2026-01-01T10:00:00Z</current_time_iso>\n<instructions>check the build</instructions>\n</heartbeat>"))).toEqual([]);
  expect(one("codex", user("<external_codex_apps_open_page>The page open is: Notes</external_codex_apps_open_page>"))).toEqual([]);
  expect(one("codex", user("<external_codex_apps_writing_block_edits>One block was edited.</external_codex_apps_writing_block_edits>"))).toEqual([]);
  // The user's own words that merely mention one are theirs.
  expect(one("codex", user("what does <heartbeat> mean?"))).toMatchObject([{ kind: "you" }]);
  expect(one("codex", user("[muxnexus · ops · #4 · from @claude (Claude) · peer, not the user]\nplease review"))).toMatchObject([{ kind: "peer", from: "claude", text: "please review" }]);
});

test("codex: rows sharing a timestamp keep their own ids, the same row the same id on every read", () => {
  // A forked child agent's rollout starts with the history copied in, user and assistant messages at one instant.
  const at = "2026-01-01T10:00:09.000Z";
  const message = (role: string, text: string) => ({ timestamp: at, type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });
  const call = (input: string) => ({ timestamp: at, type: "response_item", payload: { type: "custom_tool_call", name: "exec", input } });
  const ids = [message("user", "first"), message("assistant", "second"), message("assistant", "third"), call("a"), call("b")].map((r) => one("codex", r)[0]!.id);
  expect(new Set(ids).size).toBe(5);
  expect(one("codex", message("assistant", "second"))[0]!.id).toBe(ids[1]!);
});

test("rows that are not rows never throw", () => {
  for (const kind of ["claude", "codex"] as const) for (const r of [null, 3, "x", {}, { type: "user", message: 5 }, { type: "response_item", payload: 1 }]) expect(one(kind, r)).toEqual([]);
});

test("stepSummary names what a tool did in a line", () => {
  expect(stepSummary("Bash", { command: "echo a\necho b" })).toBe("Ran echo a");
  expect(stepSummary("Bash", { command: "x".repeat(200) }).length).toBeLessThanOrEqual(84);
  expect(stepSummary("Edit", { file_path: "/a/b/c.ts" })).toBe("Edited c.ts");
  expect(stepSummary("Write", { file_path: "/a/b/c.ts" })).toBe("Wrote c.ts");
  expect(stepSummary("Read", { file_path: "/a/b/c.ts" })).toBe("Read c.ts");
  expect(stepSummary("Grep", { pattern: "foo" })).toBe("Searched foo");
  expect(stepSummary("Glob", { pattern: "*.ts" })).toBe("Searched *.ts");
  expect(stepSummary("WebFetch", {})).toBe("Fetched a page");
});

test("images the user sent show by the paths Claude read them from; the row naming them is no message of theirs", () => {
  // Measured on 2.1.325: a message with images in it (`… [Image #9] [Image #10]`), then a row of Claude's own, one
  // `[Image: source: <path>]` block per image.
  const sources = {
    type: "user", uuid: "m2", timestamp: "2026-01-01T10:00:02.000Z", isMeta: true,
    message: { role: "user", content: [{ type: "text", text: "[Image: source: /home/u/pastes/1-a.png]" }, { type: "text", text: "[Image: source: /tmp/s/images/10.png]" }] },
  };
  expect(one("claude", sources)).toEqual([{ id: "m2", kind: "images", at: "2026-01-01T10:00:02.000Z", paths: ["/home/u/pastes/1-a.png", "/tmp/s/images/10.png"] }]);
  // The same words typed by the user are theirs, not an image; and another row of the harness's shows nothing.
  const typed = { ...sources, isMeta: undefined, message: { role: "user", content: [{ type: "text", text: "[Image: source: /x.png]" }] } };
  expect(one("claude", typed)).toMatchObject([{ kind: "you", text: "[Image: source: /x.png]" }]);
  const caveat = { ...sources, message: { role: "user", content: [{ type: "text", text: "Caveat: the messages below were generated by the user" }] } };
  expect(one("claude", caveat)).toEqual([]);
});

test("a slash command's answer is shown under it, its terminal colours taken off; an empty one is not", () => {
  const row = (text: string) => ({ type: "user", uuid: "c1", timestamp: "t", message: { content: text } });
  expect(adapterFor("claude").rowItems(row("<local-command-stdout>Set model to `Opus 5.5` and saved as your default\x1b[2m\x1b[22m\n\x1b[2m     Managed settings pins \x1b[22m`Sonnet 5.5`</local-command-stdout>")))
    .toEqual([{ id: "c1", kind: "notice", at: "t", text: "Set model to `Opus 5.5` and saved as your default\n     Managed settings pins `Sonnet 5.5`" }]);
  expect(adapterFor("claude").rowItems(row("<local-command-stderr>Unknown model: zzz</local-command-stderr>"))).toMatchObject([{ kind: "notice", text: "Unknown model: zzz" }]);
  expect(adapterFor("claude").rowItems(row("<local-command-stdout>(no content)</local-command-stdout>"))).toEqual([]);
  expect(adapterFor("claude").rowItems(row("<local-command-caveat>Caveat: the messages below…</local-command-caveat>"))).toEqual([]);
});
