import assert from "node:assert/strict";
import test from "node:test";

import {
	type InstructionFiles,
	loadInstructions,
	resolveFilePath,
} from "../extensions/nested-agents-md/instructions.ts";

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

test("instructions are attached from the project root to the file directory", async () => {
	const read = reader({
		"/project/AGENTS.md": "Root rules",
		"/project/src/AGENTS.md": "Source rules",
		"/project/src/ui/AGENTS.md": "UI rules",
		"/project/other/AGENTS.md": "Other rules",
	});

	const result = await loadInstructions("/project", "src/ui/button.ts", new Set(), read);

	assert.deepEqual(result.paths, ["/project/AGENTS.md", "/project/src/AGENTS.md", "/project/src/ui/AGENTS.md"]);
	assert.deepEqual(result.sections, [
		"## Directory instructions: /project/AGENTS.md\nThese instructions apply only to /project and its subdirectories.\n\nRoot rules",
		"## Directory instructions: /project/src/AGENTS.md\nThese instructions apply only to /project/src and its subdirectories.\n\nSource rules",
		"## Directory instructions: /project/src/ui/AGENTS.md\nThese instructions apply only to /project/src/ui and its subdirectories.\n\nUI rules",
	]);
});

test("loaded instructions are not attached again", async () => {
	const read = reader({ "/project/AGENTS.md": "Root", "/project/src/AGENTS.md": "Source" });
	const loaded = new Set(["/project/AGENTS.md"]);

	const result = await loadInstructions("/project", "src/code.ts", loaded, read);

	assert.deepEqual(result.paths, ["/project/src/AGENTS.md"]);
	assert.equal(result.sections.length, 1);
	assert.match(result.sections[0] ?? "", /Source$/);
	assert.deepEqual([...loaded], ["/project/AGENTS.md"]);
});

test("missing AGENTS.md files do not produce warnings", async () => {
	const read = reader();

	const result = await loadInstructions("/project", "src/code.ts", new Set(), read);

	assert.deepEqual(result, { sections: [], paths: [] });
});

test("reads outside the project do not load any instructions", async () => {
	const read = reader({ "/AGENTS.md": "Outside", "/project-other/AGENTS.md": "Sibling" });

	const result = await loadInstructions("/project", "../project-other/code.ts", new Set(), read);

	assert.deepEqual(result, { sections: [], paths: [] });
});

test("a file directly in the project root gets only root instructions", async () => {
	const read = reader({ "/project/AGENTS.md": "Root", "/project/src/AGENTS.md": "Source" });

	const result = await loadInstructions("/project", "package.json", new Set(), read);

	assert.deepEqual(result.paths, ["/project/AGENTS.md"]);
});

test("absolute paths with dot segments use the correct directory chain", async () => {
	const read = reader({ "/project/src/AGENTS.md": "Source" });

	const result = await loadInstructions("/project", "/project/src/ui/../code.ts", new Set(), read);

	assert.deepEqual(result.paths, ["/project/src/AGENTS.md"]);
});

test("paths starting with @/ remain relative to the working directory", () => {
	const input = "@/src/code.ts";

	const result = resolveFilePath(input, "/project");

	assert.equal(result, "/project/@/src/code.ts");
});

test("file URLs are resolved as local paths", () => {
	const input = "file:///project/src/code%20file.ts";

	const result = resolveFilePath(input, "/project");

	assert.equal(result, "/project/src/code file.ts");
});

test("unreadable instructions report their path without preventing child instructions", async () => {
	const read = reader({
		"/project/AGENTS.md": Object.assign(new Error("Permission denied"), { code: "EACCES" }),
		"/project/src/AGENTS.md": "Source",
	});

	const result = await loadInstructions("/project", "src/code.ts", new Set(), read);

	assert.equal(result.sections[0], "[Cannot read directory instructions: /project/AGENTS.md: Permission denied]");
	assert.deepEqual(result.paths, ["/project/src/AGENTS.md"]);
});

test("an empty instruction file is loaded once", async () => {
	const read = reader({ "/project/src/AGENTS.md": "" });

	const result = await loadInstructions("/project", "src/code.ts", new Set(), read);

	assert.deepEqual(result.paths, ["/project/src/AGENTS.md"]);
});

test("an instruction file above the byte limit is reported and is not marked as loaded", async () => {
	const read = reader({ "/project/src/AGENTS.md": "x".repeat(50 * 1024) });

	const result = await loadInstructions("/project", "src/code.ts", new Set(), read);

	assert.deepEqual(result.paths, []);
	assert.match(result.sections[0] ?? "", /Instructions not attached: \/project\/src\/AGENTS\.md/);
	assert.match(result.sections[0] ?? "", /Use read to load this file/);
});

test("an instruction file above the line limit is reported and is not marked as loaded", async () => {
	const read = reader({ "/project/src/AGENTS.md": "\n".repeat(2000) });

	const result = await loadInstructions("/project", "src/code.ts", new Set(), read);

	assert.deepEqual(result.paths, []);
	assert.match(result.sections[0] ?? "", /2000 lines/);
});

test("the added instruction budget applies to the full directory chain", async () => {
	const read = reader({
		"/project/AGENTS.md": "x".repeat(30 * 1024),
		"/project/src/AGENTS.md": "y".repeat(30 * 1024),
	});

	const result = await loadInstructions("/project", "src/code.ts", new Set(), read);

	assert.deepEqual(result.paths, ["/project/AGENTS.md"]);
	assert.match(result.sections[1] ?? "", /Instructions not attached: \/project\/src\/AGENTS\.md/);
});

test("instruction file links use their real path to avoid repeated content", async () => {
	const files = reader(
		{ "/project/rules.md": "Shared rules" },
		{
			"/project/AGENTS.md": "/project/rules.md",
			"/project/src/AGENTS.md": "/project/rules.md",
		},
	);

	const result = await loadInstructions("/project", "src/code.ts", new Set(), files);

	assert.deepEqual(result.paths, ["/project/rules.md"]);
	assert.equal(result.sections.length, 1);
	assert.match(result.sections[0] ?? "", /Directory instructions: \/project\/rules\.md/);
});

test("an instruction link to an already loaded real file does not repeat instructions", async () => {
	const files = reader({ "/project/rules.md": "Shared rules" }, { "/project/src/AGENTS.md": "/project/rules.md" });

	const result = await loadInstructions("/project", "src/code.ts", new Set(["/project/rules.md"]), files);

	assert.deepEqual(result, { sections: [], paths: [] });
});

test("an instruction link that cannot be resolved reports its path", async () => {
	const files = reader(
		{},
		{ "/project/src/AGENTS.md": Object.assign(new Error("Permission denied"), { code: "EACCES" }) },
	);

	const result = await loadInstructions("/project", "src/code.ts", new Set(), files);

	assert.deepEqual(result.paths, []);
	assert.equal(result.sections[0], "[Cannot read directory instructions: /project/src/AGENTS.md: Permission denied]");
});

test("an aborted instruction request does not mark any files as loaded", async () => {
	const controller = new AbortController();
	controller.abort();
	const read = reader({ "/project/AGENTS.md": "Root" });

	const result = await loadInstructions("/project", "src/code.ts", new Set(), read, controller.signal);

	assert.deepEqual(result, { sections: [], paths: [] });
});
