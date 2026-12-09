import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStatusReader } from "../src/server/conversation/status";
import { fullestLimit, limitName, modelName, planLine, statusLine, tokenCount } from "../src/client/conversation/model";

const root = mkdtempSync(join(tmpdir(), "mxn-status-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const line = (o: object) => JSON.stringify(o) + "\n";
const assistant = (model: string, effort: string, input: number, content: object[] = [], extra: object = {}) =>
  line({ type: "assistant", effort, isSidechain: false, message: { model, content, usage: { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: input } }, ...extra });

test("Claude: the model, effort and context of the newest main-thread request; its tasks from the config folder", async () => {
  const project = join(root, "claude", "projects", "p");
  mkdirSync(project, { recursive: true });
  const path = join(project, "sess-1.jsonl");
  writeFileSync(path, assistant("claude-sonnet-5-5", "low", 100) + assistant("claude-opus-5-5", "xhigh", 5000)
    + line({ type: "assistant", isSidechain: true, message: { model: "claude-haiku-5-5", content: [], usage: { input_tokens: 9 } } }));
  const read = createStatusReader();
  expect(await read("claude", path)).toEqual({ model: "claude-opus-5-5", effort: "xhigh", context: 5012 });
  const tasks = join(root, "claude", "tasks", "sess-1");
  mkdirSync(tasks, { recursive: true });
  writeFileSync(join(tasks, "2.json"), JSON.stringify({ id: "2", subject: "Second", status: "in_progress" }));
  writeFileSync(join(tasks, "10.json"), JSON.stringify({ id: "10", subject: "Tenth", status: "pending" }));
  writeFileSync(join(tasks, "1.json"), JSON.stringify({ id: "1", subject: "First", status: "completed" }));
  writeFileSync(join(tasks, "3.json"), "not json");
  // Grown: only the new rows are read, the rest kept; the tasks read whole.
  appendFileSync(path, line({ type: "user", message: { content: "hi" } }));
  const s = await read("claude", path);
  expect(s.model).toBe("claude-opus-5-5");
  expect(s.plan).toEqual([{ text: "First", status: "completed" }, { text: "Second", status: "in_progress" }, { text: "Tenth", status: "pending" }]);
});

test("Claude without tasks: the newest TodoWrite is the plan; a row still being written is read once whole", async () => {
  const path = join(root, "todo.jsonl");
  const todos = [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }, { content: "c", status: "bogus" }];
  writeFileSync(path, assistant("claude-opus-5-5", "high", 50, [{ type: "tool_use", name: "TodoWrite", input: { todos } }]));
  const read = createStatusReader();
  expect((await read("claude", path)).plan).toEqual([{ text: "a", status: "completed" }, { text: "b", status: "in_progress" }]);
  const half = assistant("claude-fable-5-2", "max", 70);
  appendFileSync(path, half.slice(0, 30));
  expect((await read("claude", path)).model).toBe("claude-opus-5-5");
  appendFileSync(path, half.slice(30));
  expect((await read("claude", path)).model).toBe("claude-fable-5-2");
});

test("Codex: model and effort from the turn context, the window and quota from the token count, the plan from update_plan", async () => {
  const path = join(root, "rollout.jsonl");
  writeFileSync(path,
    line({ type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "max" } })
    + line({ type: "response_item", payload: { type: "function_call", name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "x", status: "completed" }, { step: "y", status: "pending" }] }) } })
    + line({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 47500 }, model_context_window: 475000 }, rate_limits: { primary: { used_percent: 66, window_minutes: 300, resets_at: 1796803795 }, secondary: { used_percent: 35, window_minutes: 10080 } } } }));
  expect(await createStatusReader()("codex", path)).toEqual({
    model: "gpt-6.2-sol", effort: "max", context: 47500, window: 475000,
    limits: [{ minutes: 300, used: 66, resetsAt: 1796803795 }, { minutes: 10080, used: 35 }],
    plan: [{ text: "x", status: "completed" }, { text: "y", status: "pending" }],
  });
});

test("the strip's words", () => {
  expect(modelName("claude-opus-5-5")).toBe("Opus 5.5");
  expect(modelName("claude-fable-5-2[1m]")).toBe("Fable 5.2");
  expect(modelName("gpt-6.2-sol")).toBe("GPT-6.2 Sol");
  expect(modelName("o9")).toBe("o9");
  expect([950, 24_400, 244_108, 1_200_000, 2_000_000].map(tokenCount)).toEqual(["950", "24k", "244k", "1.2M", "2M"]);
  expect(statusLine({ model: "claude-opus-5-5", effort: "xhigh", context: 244_108 })).toBe("Opus 5.5 · xhigh · 244k");
  expect(statusLine({ model: "gpt-6.2-sol", effort: "max", context: 47_500, window: 475_000 })).toBe("GPT-6.2 Sol · max · 10% full");
  expect(statusLine({})).toBe("");
  expect([300, 10080, 1440, 45].map(limitName)).toEqual(["5h", "week", "1d", "45m"]);
  expect(fullestLimit([{ minutes: 300, used: 20 }, { minutes: 10080, used: 80 }])).toEqual({ minutes: 10080, used: 80 });
  expect(planLine([{ text: "a", status: "completed" }, { text: "b", status: "pending" }, { text: "c", status: "in_progress" }])).toEqual({ done: 1, total: 3, now: "c" });
  expect(planLine([{ text: "a", status: "completed" }])).toEqual({ done: 1, total: 1, now: null });
});
