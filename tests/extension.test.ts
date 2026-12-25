import assert from "node:assert/strict";
import test from "node:test";

import type {
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
	ToolResultEvent,
	ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { createNestedAgentsExtension } from "../extensions/nested-agents-md/index.ts";
import type { InstructionFiles } from "../extensions/nested-agents-md/instructions.ts";

type Handler = (event: never, ctx: ExtensionContext) => unknown;

function reader(
	files: Record<string, string | Error> = {},
	links: Record<string, string | Error> = {},
): InstructionFiles {
	return {
		read: async (path) => {
			const content = files[path];
			if (typeof content === "string") return content;
			throw content ?? Object.assign(new Error("File not found"), { code: "ENOENT" });
		},
		realpath: async (path) => {
			const target = links[path] ?? path;
			if (target instanceof Error) throw target;
			return target;
		},
	};
}

function readResult(overrides: Partial<ToolResultEvent> = {}): ToolResultEvent {
	return {
		type: "tool_result",
		toolName: "read",
		toolCallId: "read-1",
		input: { path: "src/code.ts" },
		content: [{ type: "text", text: "Source content" }],
		details: undefined,
		isError: false,
		...overrides,
	};
}

function savedResult(): SessionEntry {
	return {
		type: "message",
		id: "saved-result",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: "saved-read",
			toolName: "read",
			content: [{ type: "text", text: "Source and instructions" }],
			details: { nestedAgentsMd: { paths: ["/project/src/AGENTS.md"] } },
			isError: false,
			timestamp: 0,
		},
	};
}

function harness(files: InstructionFiles = reader({ "/project/src/AGENTS.md": "Source rules" }), cwd = "/project") {
	const handlers = new Map<string, Handler>();
	let branch: SessionEntry[] = [];
	let context: SessionEntry[] = [];
	const ctx = {
		cwd,
		sessionManager: { getBranch: () => branch, buildContextEntries: () => context },
	} as ExtensionContext;
	const pi = {
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
	} as unknown as ExtensionAPI;
	createNestedAgentsExtension(files)(pi);

	async function emit(name: string, event: unknown = {}): Promise<unknown> {
		return handlers.get(name)?.(event as never, ctx);
	}

	return {
		emit,
		setBranch(entries: SessionEntry[]) {
			branch = entries;
			context = entries;
		},
		setContext(entries: SessionEntry[]) {
			context = entries;
		},
		async start(contextFiles = [{ path: "/project/AGENTS.md", content: "Root rules" }]) {
			await emit("before_agent_start", { systemPromptOptions: { contextFiles } });
		},
		async run(event = readResult()): Promise<ToolResultEvent> {
			const patch = (await emit("tool_result", event)) as ToolResultEventResult | undefined;
			return { ...event, ...patch } as ToolResultEvent;
		},
	};
}

test("read results retain file content and details beside local instructions", async () => {
	const h = harness();
	await h.start();
	const event = readResult({ details: { custom: "keep" }, structuredContent: "Source content" });

	const result = await h.run(event);

	assert.match(JSON.stringify(result.content), /Source content.*Source rules/s);
	assert.deepEqual(result.details, { custom: "keep", nestedAgentsMd: { paths: ["/project/src/AGENTS.md"] } });
	assert.match(String(result.structuredContent), /Source content.*Source rules/s);
	assert.equal(result.isError, false);
});

test("instructions already loaded in the same run are not repeated", async () => {
	const h = harness();
	await h.start();
	await h.run();

	const event = readResult({ toolCallId: "read-2", input: { path: "src/other.ts" } });
	const result = await h.run(event);

	assert.deepEqual(result, event);
});

test("parallel reads attach shared instructions only once", async () => {
	const h = harness();
	await h.start();
	const first = readResult();
	const second = readResult({ toolCallId: "read-2" });

	const [firstResult, secondResult] = await Promise.all([h.run(first), h.run(second)]);

	assert.match(JSON.stringify(firstResult.content), /Source rules/);
	assert.deepEqual(secondResult, second);
});

test("Pi's system context instructions are not attached again", async () => {
	const h = harness(reader({ "/project/AGENTS.md": "Root rules", "/project/src/AGENTS.md": "Source rules" }));
	await h.start();

	const result = await h.run();

	assert.doesNotMatch(JSON.stringify(result.content), /Root rules/);
	assert.deepEqual(result.details, { nestedAgentsMd: { paths: ["/project/src/AGENTS.md"] } });
});

test("a failed file read does not consume local instructions", async () => {
	const h = harness();
	await h.start();
	const failed = readResult({ isError: true });

	const failedResult = await h.run(failed);
	const successfulResult = await h.run(readResult({ toolCallId: "read-2" }));

	assert.deepEqual(failedResult, failed);
	assert.match(JSON.stringify(successfulResult.content), /Source rules/);
});

test("tools other than read do not start instruction discovery", async () => {
	const h = harness();
	await h.start();
	const event = readResult({ toolName: "bash", input: { command: "pwd" } });

	const result = await h.run(event);

	assert.deepEqual(result, event);
});

test("files outside the project do not receive instructions or state", async () => {
	const h = harness(reader({ "/other/AGENTS.md": "Outside" }));
	await h.start();
	const event = readResult({ input: { path: "/other/AGENTS.md" } });

	const result = await h.run(event);

	assert.deepEqual(result, event);
});

test("resuming a session restores loaded instruction paths", async () => {
	const h = harness();
	h.setBranch([savedResult()]);
	await h.emit("session_start");
	await h.start();
	const event = readResult();

	const result = await h.run(event);

	assert.deepEqual(result, event);
});

test("tree navigation can load instructions absent from the selected branch", async () => {
	const h = harness();
	h.setBranch([savedResult()]);
	await h.start();

	h.setBranch([]);
	await h.emit("session_tree");
	const result = await h.run();

	assert.match(JSON.stringify(result.content), /Source rules/);
});

test("instructions removed by compaction are loaded again on the next read", async () => {
	const h = harness();
	h.setBranch([savedResult()]);
	await h.start();

	h.setContext([]);
	await h.emit("session_compact");
	const result = await h.run();

	assert.match(JSON.stringify(result.content), /Source rules/);
	assert.deepEqual(result.details, { nestedAgentsMd: { paths: ["/project/src/AGENTS.md"] } });
});

test("instructions retained after compaction are not repeated", async () => {
	const h = harness();
	h.setBranch([savedResult()]);
	await h.start();
	const event = readResult();

	await h.emit("session_compact");
	const result = await h.run(event);

	assert.deepEqual(result, event);
});

test("resuming a compacted session does not restore instructions absent from retained context", async () => {
	const h = harness();
	h.setBranch([savedResult()]);
	h.setContext([]);

	await h.emit("session_start");
	await h.start();
	const result = await h.run();

	assert.match(JSON.stringify(result.content), /Source rules/);
});

test("file aliases load the target directory's instructions only once", async () => {
	const h = harness(
		reader({ "/project/src/AGENTS.md": "Target rules" }, { "/project/alias/code.ts": "/project/src/code.ts" }),
	);
	await h.start();
	const direct = readResult({ toolCallId: "read-2" });

	const aliasResult = await h.run(readResult({ input: { path: "alias/code.ts" } }));
	const directResult = await h.run(direct);

	assert.match(JSON.stringify(aliasResult.content), /Target rules/);
	assert.deepEqual(aliasResult.details, { nestedAgentsMd: { paths: ["/project/src/AGENTS.md"] } });
	assert.deepEqual(directResult, direct);
});

test("a linked project root uses real paths for native and local instructions", async () => {
	const h = harness(
		reader(
			{ "/project/AGENTS.md": "Root rules", "/project/src/AGENTS.md": "Source rules" },
			{
				"/linked-project": "/project",
				"/linked-project/AGENTS.md": "/project/AGENTS.md",
				"/linked-project/src/code.ts": "/project/src/code.ts",
			},
		),
		"/linked-project",
	);
	await h.start([{ path: "/linked-project/AGENTS.md", content: "Root rules" }]);

	const result = await h.run();

	assert.doesNotMatch(JSON.stringify(result.content), /Root rules/);
	assert.deepEqual(result.details, { nestedAgentsMd: { paths: ["/project/src/AGENTS.md"] } });
});

test("file links whose real targets leave the project root are ignored", async () => {
	const h = harness(
		reader(
			{ "/project/src/AGENTS.md": "Local rules", "/outside/AGENTS.md": "Outside rules" },
			{ "/project/src/code.ts": "/outside/code.ts" },
		),
	);
	await h.start();
	const event = readResult();

	const result = await h.run(event);

	assert.deepEqual(result, event);
});

test("native instruction file links are not loaded twice", async () => {
	const h = harness(reader({ "/project/rules.md": "Root rules" }, { "/project/AGENTS.md": "/project/rules.md" }));
	await h.start();
	const event = readResult();

	const result = await h.run(event);

	assert.deepEqual(result, event);
});

test("a real path error is reported without failing the project file read", async () => {
	const h = harness(
		reader({}, { "/project/src/code.ts": Object.assign(new Error("Permission denied"), { code: "EACCES" }) }),
	);
	await h.start();

	const result = await h.run();

	assert.match(JSON.stringify(result.content), /Cannot resolve instruction scope: \/project\/src\/code\.ts/);
	assert.equal(result.isError, false);
});

test("a new session does not retain loaded paths from the old session", async () => {
	const h = harness();
	await h.start();
	await h.run();

	await h.emit("session_start");
	await h.start();
	const result = await h.run();

	assert.match(JSON.stringify(result.content), /Source rules/);
});

test("reading @types/code.ts attaches instructions from @types, not types", async () => {
	const h = harness(
		reader({
			"/project/@types/AGENTS.md": "Scoped rules",
			"/project/types/AGENTS.md": "Other rules",
		}),
	);
	await h.start();
	const event = readResult({ input: { path: "@types/code.ts" } });

	const result = await h.run(event);

	assert.match(JSON.stringify(result.content), /Scoped rules/);
	assert.doesNotMatch(JSON.stringify(result.content), /Other rules/);
	assert.deepEqual(result.details, { nestedAgentsMd: { paths: ["/project/@types/AGENTS.md"] } });
});

test("a full direct read of AGENTS.md is not duplicated in its own result", async () => {
	const h = harness();
	await h.start();
	const event = readResult({
		input: { path: "src/AGENTS.md" },
		content: [{ type: "text", text: "Source rules" }],
	});

	const result = await h.run(event);
	const next = readResult({ toolCallId: "read-2" });
	const nextResult = await h.run(next);

	assert.deepEqual(result.content, event.content);
	assert.deepEqual(result.details, { nestedAgentsMd: { paths: ["/project/src/AGENTS.md"] } });
	assert.deepEqual(nextResult, next);
});

test("a partial direct read of AGENTS.md still attaches the complete instructions", async () => {
	const h = harness();
	await h.start();
	const event = readResult({
		input: { path: "src/AGENTS.md", limit: 1 },
		content: [{ type: "text", text: "Partial rules" }],
	});

	const result = await h.run(event);

	assert.match(JSON.stringify(result.content), /Partial rules.*Source rules/s);
});

test("image read results keep their image and structured output", async () => {
	const h = harness();
	await h.start();
	const event = readResult({
		input: { path: "src/image.png" },
		content: [
			{ type: "text", text: "Image note" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		],
		structuredContent: { type: "image", data: "AAAA", mimeType: "image/png", note: "Image note" },
	});

	const result = await h.run(event);

	assert.deepEqual(result.content[1], { type: "image", data: "AAAA", mimeType: "image/png" });
	assert.match(JSON.stringify(result.structuredContent), /Image note.*Source rules/s);
	assert.match(JSON.stringify(result.structuredContent), /"data":"AAAA"/);
});

test("nested read instructions reach the outer result even when a script filters the file content", async () => {
	const h = harness();
	await h.start();
	const nested = readResult({ toolCallId: "script/1", parentToolCallId: "script" });
	const outer = readResult({
		toolName: "codemode",
		toolCallId: "script",
		input: { code: "Read and filter" },
		content: [{ type: "text", text: "Filtered output" }],
		details: { duration: 1 },
	});

	const nestedResult = await h.run(nested);
	const outerResult = await h.run(outer);

	assert.deepEqual(nestedResult, nested);
	assert.match(JSON.stringify(outerResult.content), /Filtered output.*Source rules/s);
	assert.deepEqual(outerResult.details, {
		duration: 1,
		nestedAgentsMd: { paths: ["/project/src/AGENTS.md"] },
	});
});

test("codemode results keep their header intact and append instructions after script output", async () => {
	const h = harness();
	await h.start();
	const header = "Script completed\nWall time 0.1 seconds\nOutput:\n";
	const nested = readResult({ toolCallId: "script/1", parentToolCallId: "script" });
	const outer = readResult({
		toolName: "codemode",
		toolCallId: "script",
		input: { code: "Read and filter" },
		content: [
			{ type: "text", text: header },
			{ type: "text", text: "Filtered output" },
		],
		details: { calls: [] },
	});

	await h.run(nested);
	const outerResult = await h.run(outer);

	assert.deepEqual(outerResult.content[0], { type: "text", text: header });
	assert.deepEqual(outerResult.content[1], { type: "text", text: "Filtered output" });
	assert.equal(outerResult.content.length, 3);
	assert.equal(outerResult.content[2]?.type, "text");
	assert.match(
		outerResult.content[2]?.type === "text" ? outerResult.content[2].text : "",
		/^## Directory instructions: .*Source rules$/s,
	);
});

test("codemode results with only a header append instructions as a new block", async () => {
	const h = harness();
	await h.start();
	const header = "Script completed\nWall time 0.1 seconds\nOutput:\n";
	const nested = readResult({ toolCallId: "script/1", parentToolCallId: "script" });
	const outer = readResult({
		toolName: "codemode",
		toolCallId: "script",
		input: { code: "Read only" },
		content: [{ type: "text", text: header }],
		details: { calls: [] },
	});

	await h.run(nested);
	const outerResult = await h.run(outer);

	assert.deepEqual(outerResult.content[0], { type: "text", text: header });
	assert.equal(outerResult.content.length, 2);
	assert.match(
		outerResult.content[1]?.type === "text" ? outerResult.content[1].text : "",
		/^## Directory instructions: .*Source rules$/s,
	);
});

test("multi-block results append instructions as a new block after existing blocks", async () => {
	const h = harness();
	await h.start();
	const nested = readResult({ toolCallId: "outer/1", parentToolCallId: "outer" });
	const outer = readResult({
		toolName: "custom",
		toolCallId: "outer",
		input: {},
		content: [
			{ type: "text", text: "First block" },
			{ type: "text", text: "Second block" },
		],
	});

	await h.run(nested);
	const outerResult = await h.run(outer);

	assert.deepEqual(outerResult.content[0], { type: "text", text: "First block" });
	assert.deepEqual(outerResult.content[1], { type: "text", text: "Second block" });
	assert.equal(outerResult.content.length, 3);
	assert.match(
		outerResult.content[2]?.type === "text" ? outerResult.content[2].text : "",
		/^## Directory instructions: .*Source rules$/s,
	);
});

test("a nested direct read of AGENTS.md also reaches the outer result", async () => {
	const h = harness();
	await h.start();
	const nested = readResult({
		toolCallId: "script/1",
		parentToolCallId: "script",
		input: { path: "src/AGENTS.md" },
	});
	const outer = readResult({ toolName: "codemode", toolCallId: "script", input: {} });

	await h.run(nested);
	const result = await h.run(outer);

	assert.match(JSON.stringify(result.content), /Source rules/);
});

test("instructions pass through more than one level of nested tools", async () => {
	const h = harness();
	await h.start();
	const nested = readResult({ toolCallId: "outer/1/1", parentToolCallId: "outer/1" });
	const middle = readResult({ toolName: "custom", toolCallId: "outer/1", parentToolCallId: "outer", input: {} });
	const outer = readResult({ toolName: "custom", toolCallId: "outer", input: {} });

	await h.run(nested);
	await h.run(middle);
	const result = await h.run(outer);

	assert.match(JSON.stringify(result.content), /Source rules/);
});

test("instructions are retained when the outer tool returns an error", async () => {
	const h = harness();
	await h.start();
	const nested = readResult({ toolCallId: "script/1", parentToolCallId: "script" });
	const outer = readResult({ toolName: "codemode", toolCallId: "script", input: {}, isError: true });

	await h.run(nested);
	const result = await h.run(outer);

	assert.match(JSON.stringify(result.content), /Source rules/);
	assert.equal(result.isError, true);
});

test("instructions from a discarded nested result can be loaded on the next run", async () => {
	const h = harness();
	await h.start();
	await h.run(readResult({ toolCallId: "script/1", parentToolCallId: "script" }));

	await h.emit("agent_end");
	const result = await h.run();

	assert.match(JSON.stringify(result.content), /Source rules/);
});

test("nested reads share the instruction budget of the outer result", async () => {
	const h = harness(
		reader({
			"/project/src/a/AGENTS.md": "x".repeat(30 * 1024),
			"/project/src/b/AGENTS.md": "y".repeat(30 * 1024),
		}),
	);
	await h.start();
	const first = readResult({
		toolCallId: "script/1",
		parentToolCallId: "script",
		input: { path: "src/a/code.ts" },
	});
	const second = readResult({
		toolCallId: "script/2",
		parentToolCallId: "script",
		input: { path: "src/b/code.ts" },
	});
	const outer = readResult({ toolName: "codemode", toolCallId: "script", input: {} });

	await h.run(first);
	await h.run(second);
	const result = await h.run(outer);

	assert.deepEqual(result.details, { nestedAgentsMd: { paths: ["/project/src/a/AGENTS.md"] } });
	assert.match(JSON.stringify(result.content), /Instructions not attached: \/project\/src\/b\/AGENTS\.md/);
	assert.doesNotMatch(JSON.stringify(result.content), /y{100}/);
});

test("a new agent turn can load instructions omitted by the previous turn's budget", async () => {
	const h = harness(
		reader({
			"/project/src/a/AGENTS.md": "x".repeat(30 * 1024),
			"/project/src/b/AGENTS.md": "y".repeat(30 * 1024),
		}),
	);
	await h.start();
	await h.run(readResult({ input: { path: "src/a/code.ts" } }));
	await h.run(readResult({ toolCallId: "read-2", input: { path: "src/b/code.ts" } }));

	await h.emit("turn_start");
	const result = await h.run(readResult({ toolCallId: "read-3", input: { path: "src/b/code.ts" } }));

	assert.deepEqual(result.details, { nestedAgentsMd: { paths: ["/project/src/b/AGENTS.md"] } });
	assert.match(JSON.stringify(result.content), /y{100}/);
});

test("a later read can load an instruction file after a read error", async () => {
	const files: Record<string, string | Error> = {
		"/project/src/AGENTS.md": Object.assign(new Error("Permission denied"), { code: "EACCES" }),
	};
	const h = harness(reader(files));
	await h.start();
	await h.run();

	files["/project/src/AGENTS.md"] = "Recovered rules";
	const result = await h.run(readResult({ toolCallId: "read-2" }));

	assert.match(JSON.stringify(result.content), /Recovered rules/);
	assert.deepEqual(result.details, { nestedAgentsMd: { paths: ["/project/src/AGENTS.md"] } });
});

test("unreadable instruction files produce a warning but do not turn a successful read into an error", async () => {
	const h = harness(
		reader({ "/project/src/AGENTS.md": Object.assign(new Error("Permission denied"), { code: "EACCES" }) }),
	);
	await h.start();

	const result = await h.run();

	assert.match(JSON.stringify(result.content), /Cannot read directory instructions: \/project\/src\/AGENTS\.md/);
	assert.equal(result.isError, false);
	assert.deepEqual(result.details, { nestedAgentsMd: { paths: [] } });
});
