import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface InstructionFiles {
	read(path: string, signal?: AbortSignal): Promise<string>;
	realpath(path: string): Promise<string>;
}

export interface Instructions {
	sections: string[];
	paths: string[];
}

export interface InstructionBudget {
	bytes: number;
	lines: number;
}

const MAX_BYTES = 50 * 1024;
const MAX_LINES = 2000;

export const localFiles: InstructionFiles = {
	read: (path, signal) => readFile(path, { encoding: "utf8", signal }),
	realpath,
};

export function resolveFilePath(path: string, cwd: string): string {
	let input = path.startsWith("@") ? path.slice(1) : path;
	if (input === "~") input = homedir();
	else if (input.startsWith("~/")) input = join(homedir(), input.slice(2));
	else if (input.startsWith("file://")) input = fileURLToPath(input);
	return resolve(cwd, input);
}

export function isProjectFile(root: string, filePath: string): boolean {
	const fromRoot = relative(resolve(root), dirname(filePath));
	return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

function instructionPaths(root: string, filePath: string): string[] {
	if (!isProjectFile(root, filePath)) return [];
	const directory = dirname(filePath);
	const paths: string[] = [];
	let current = directory;
	while (true) {
		paths.unshift(join(current, "AGENTS.md"));
		if (relative(root, current) === "") return paths;
		current = dirname(current);
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Read instruction files on the real project file's directory chain. */
export async function loadInstructions(
	root: string,
	filePath: string,
	loaded: ReadonlySet<string>,
	files: InstructionFiles = localFiles,
	signal?: AbortSignal,
	budget: InstructionBudget = { bytes: 0, lines: 0 },
): Promise<Instructions> {
	const sections: string[] = [];
	const paths: string[] = [];

	for (const candidate of instructionPaths(resolve(root), resolveFilePath(filePath, root))) {
		if (loaded.has(candidate)) continue;
		if (signal?.aborted) break;

		let path: string;
		let content: string;
		try {
			path = await files.realpath(candidate);
			if (loaded.has(path) || paths.includes(path)) continue;
			content = await files.read(path, signal);
		} catch (error) {
			if (signal?.aborted) break;
			if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") continue;
			sections.push(`[Cannot read directory instructions: ${candidate}: ${errorText(error)}]`);
			continue;
		}

		if (signal?.aborted) break;
		const section = [
			`## Directory instructions: ${path}`,
			`These instructions apply only to ${dirname(candidate)} and its subdirectories.`,
			"",
			content,
		].join("\n");
		const sectionBytes = Buffer.byteLength(section, "utf8") + 2;
		const sectionLines = section.split("\n").length + 2;
		if (budget.bytes + sectionBytes > MAX_BYTES || budget.lines + sectionLines > MAX_LINES) {
			sections.push(
				`[Instructions not attached: ${path}. The added instructions exceed 50 KiB or 2000 lines. Use read to load this file.]`,
			);
			continue;
		}

		sections.push(section);
		paths.push(path);
		budget.bytes += sectionBytes;
		budget.lines += sectionLines;
	}

	return { sections, paths };
}
