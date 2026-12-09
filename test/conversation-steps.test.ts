import { expect, test } from "bun:test";
import { codexScript, editOf, EDIT_ROWS, patchFiles, toolName } from "../src/shared/steps";
import { stepDetail, stepSummary } from "../src/server/conversation/items";
import { adapterFor } from "../src/server/conversation/adapter";
import { runLine, shownInput, stepLine, workingLine, type Step } from "../src/client/conversation/model";

test("a tool's name reads as words: an MCP tool as its server and what it does", () => {
  expect(toolName("mcp__claude_ai_Trello__trelloWriteCard")).toBe("Trello: write card");
  expect(toolName("mcp__claude-in-chrome__computer")).toBe("claude-in-chrome: computer");
  expect(toolName("mcp__plugin_enclave_enclave__enclave_plan_list")).toBe("enclave: plan list");
  expect(toolName("mcp__claude_ai_Google_Drive__search_files")).toBe("Google Drive: search files");
  expect(toolName("ToolSearch")).toBe("Tool search");
  expect(toolName("exec")).toBe("Exec");
});

test("a Codex script's commands, with their labels, and its patches", () => {
  const script = `const jobs = [\n  ["repo status", {cmd:"git status --short"}],\n  ["tests", {cmd:"bun test \\"a b\\""}],\n];\ntext(await tools.exec_command({cmd:"ls -la"}));\ntext(await tools.apply_patch("*** Begin Patch\\n*** Update File: /w/src/a.ts\\n@@\\n-old\\n+new\\n*** End Patch"));`;
  const s = codexScript(script);
  expect(s.commands).toEqual([{ label: "repo status", cmd: "git status --short" }, { label: "tests", cmd: 'bun test "a b"' }, { cmd: "ls -la" }]);
  expect(s.patches).toHaveLength(1);
  expect(patchFiles(s.patches[0]!)).toEqual(["a.ts"]);
});

test("an edit reads as the lines it changed, with a little context", () => {
  const e = editOf("Edit", JSON.stringify({ file_path: "/w/view.ts", old_string: "a\nb\nc\nd\ne", new_string: "a\nb\nc\nD\ne" }))!;
  expect(e.rows).toEqual([
    { kind: "hunk", text: "view.ts" }, { kind: "ctx", text: "b" }, { kind: "ctx", text: "c" },
    { kind: "del", text: "d" }, { kind: "add", text: "D" }, { kind: "ctx", text: "e" },
  ]);
  expect([e.added, e.removed]).toEqual([1, 1]);
  const w = editOf("Write", JSON.stringify({ file_path: "/w/new.md", content: "x\ny" }))!;
  expect(w.rows).toEqual([{ kind: "hunk", text: "new.md (whole file)" }, { kind: "add", text: "x" }, { kind: "add", text: "y" }]);
  const m = editOf("MultiEdit", JSON.stringify({ file_path: "/w/m.ts", edits: [{ old_string: "1", new_string: "2" }, { old_string: "3", new_string: "4", replace_all: true }] }))!;
  expect(m.rows.filter((r) => r.kind === "hunk").map((r) => r.text)).toEqual(["m.ts", "m.ts (every match)"]);
  const p = editOf("apply_patch", "*** Begin Patch\n*** Add File: docs/x.md\n+hello\n*** Delete File: old.txt\n*** Update File: a.ts\n*** Move to: b.ts\n@@ function f\n ctx\n-gone\n+here\n*** End Patch")!;
  expect(p.rows).toEqual([
    { kind: "hunk", text: "x.md (new file)" }, { kind: "add", text: "hello" }, { kind: "hunk", text: "old.txt (deleted)" },
    { kind: "hunk", text: "a.ts" }, { kind: "note", text: "moved to b.ts" }, { kind: "note", text: "function f" },
    { kind: "ctx", text: "ctx" }, { kind: "del", text: "gone" }, { kind: "add", text: "here" },
  ]);
  expect(editOf("Bash", '{"command":"ls"}')).toBeNull();
  expect(editOf("exec", 'text(await tools.exec_command({cmd:"ls"}))')).toBeNull();
  expect(editOf("Edit", "not json")).toBeNull();
  const big = editOf("Write", JSON.stringify({ file_path: "/w/big", content: Array.from({ length: 1000 }, (_, i) => `l${i}`).join("\n") }))!;
  expect(big.rows).toHaveLength(EDIT_ROWS + 1);
  expect(big.rows.at(-1)).toEqual({ kind: "note", text: `${1001 - EDIT_ROWS} more lines not shown` });
  expect(big.added).toBe(1000);
});

test("each tool's line says what it did; a command's description is the agent's own words for it", () => {
  expect(stepSummary("TaskCreate", { subject: "Fix the socket" })).toBe("Added task Fix the socket");
  expect(stepSummary("TaskUpdate", { taskId: "9", status: "completed" })).toBe("Finished task #9");
  expect(stepSummary("TaskUpdate", { taskId: "9", status: "in_progress" })).toBe("Started task #9");
  expect(stepSummary("TodoWrite", { todos: [{ status: "completed" }, { status: "pending" }] })).toBe("Updated the plan (1/2 done)");
  expect(stepSummary("update_plan", { plan: [{ step: "a", status: "completed" }] })).toBe("Updated the plan (1/1 done)");
  expect(stepSummary("WebFetch", { url: "https://example.com/a/b/" })).toBe("Fetched example.com/a/b");
  expect(stepSummary("WebSearch", { query: "bun websockets" })).toBe("Searched the web for bun websockets");
  expect(stepSummary("Agent", { description: "Review the diff" })).toBe("Delegated Review the diff");
  expect(stepSummary("Skill", { skill: "code-review" })).toBe("Used skill code-review");
  expect(stepSummary("mcp__claude_ai_Trello__trelloWriteCard", {})).toBe("Trello: write card");
  expect(stepDetail("Bash", { command: "bun test", description: "Run the tests" })).toBe("Run the tests");
  expect(stepDetail("Agent", { description: "Review the diff", prompt: "…" })).toBe("Agent: Review the diff");
  expect(stepDetail("Read", { file_path: "/a", description: "x" })).toBeUndefined();
});

test("Claude's step carries its description; Codex's script its labels, an edit its files", () => {
  const claude = adapterFor("claude").rowItems({
    type: "assistant", uuid: "u", timestamp: "t",
    message: { content: [{ type: "tool_use", id: "toolu_x", name: "Bash", input: { command: "bun test", description: "Run the tests" } }] },
  });
  expect(claude).toMatchObject([{ kind: "step", summary: "Ran bun test", detail: "Run the tests" }]);
  const codex = (input: string) => adapterFor("codex").rowItems({ timestamp: "t", type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "c1", input } });
  expect(codex('const j=[["status", {cmd:"git status"}],["log", {cmd:"git log -1"}]];')).toMatchObject([{ summary: "Ran 2 commands", detail: "status · log" }]);
  expect(codex('text(await tools.exec_command({cmd:"bun test"}))')[0]).toMatchObject({ summary: "Ran bun test" });
  expect(codex('text(await tools.exec_command({cmd:"bun test"}))')[0]).not.toHaveProperty("detail");
  expect(codex('text(await tools.apply_patch("*** Begin Patch\\n*** Update File: /w/a.ts\\n@@\\n-x\\n+y\\n*** End Patch"))')).toMatchObject([{ summary: "Edited a.ts" }]);
});

test("the page shows the description, counts a script's commands, and names an MCP tool in words", () => {
  const step = (s: Partial<Step>): Step => ({ id: "x", kind: "step", at: "2026-01-01T00:00:00Z", tool: "Bash", summary: "Ran ls", input: "", ...s });
  expect(stepLine(step({ detail: "List the files" }))).toBe("List the files");
  expect(runLine([step({ summary: "Ran 3 commands", tool: "exec" }), step({})])).toBe("4 commands");
  expect(runLine([step({ tool: "mcp__claude_ai_Trello__trelloWriteCard", summary: "Trello: write card" }), step({ tool: "mcp__claude_ai_Trello__trelloWriteCard", summary: "Trello: write card" })])).toBe("Trello: write card ×2");
  expect(runLine([step({ summary: "Added task A", tool: "TaskCreate" }), step({ summary: "Finished task #2", tool: "TaskUpdate" })])).toBe("2 task updates");
  expect(workingLine([step({ detail: "Run the tests", at: new Date(Date.now() - 125_000).toISOString() })], Date.now())).toMatch(/^Run the tests · 2m/);
  expect(shownInput({ tool: "Bash", input: '{"command":"ls -la","description":"List"}' })).toBe("ls -la");
  expect(shownInput({ tool: "exec", input: "const x = 1" })).toBe("const x = 1");
});
