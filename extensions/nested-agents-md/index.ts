import { basename } from "node:path";

import type {
	ExtensionAPI,
	ExtensionContext,
	ToolResultEvent,
	ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import {
	type InstructionBudget,
	type InstructionFiles,
	type Instructions,
	isProjectFile,
	loadInstructions,
	localFiles,
	resolveFilePath,
} from "./instructions.ts";

const DETAILS_KEY = "nestedAgentsMd";

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function savedPaths(details: unknown): string[] {
	const paths = record(record(details)[DETAILS_KEY]).paths;
	return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : [];
}

function completeInstructionRead(event: ToolResultEvent, path: string): boolean {
	return (
		basename(path) === "AGENTS.md" &&
		(event.input.offset === undefined || event.input.offset === 1) &&
		event.input.limit === undefined &&
		record(record(event.details).truncation).truncated !== true
	);
}

function attachInstructions(event: ToolResultEvent, instructions: Instructions): ToolResultEventResult {
	const suffix = instructions.sections.length > 0 ? `\n\n${instructions.sections.join("\n\n")}` : "";
	const content = [...event.content];
	const firstText = content.findIndex((block) => block.type === "text");
	const block = content[firstText];
	if (suffix && block?.type === "text") {
		content[firstText] = { ...block, text: block.text + suffix };
	} else if (suffix) {
		content.push({ type: "text", text: suffix.trimStart() });
	}

	const details: Record<string, unknown> = {
		...record(event.details),
		[DETAILS_KEY]: { paths: [...savedPaths(event.details), ...instructions.paths] },
	};
	if (
		event.details !== undefined &&
		(event.details === null || typeof event.details !== "object" || Array.isArray(event.details))
	) {
		details.originalDetails = event.details;
	}

	// Keep programmatic read results consistent with the model-facing content.
	if (typeof event.structuredContent === "string") {
		return { content, details, structuredContent: event.structuredContent + suffix };
	}
	const structured = record(event.structuredContent);
	if (
		structured.type === "image" &&
		typeof structured.note === "string" &&
		typeof structured.data === "string" &&
		typeof structured.mimeType === "string"
	) {
		return {
			content,
			details,
			structuredContent: {
				type: "image",
				data: structured.data,
				mimeType: structured.mimeType,
				note: structured.note + suffix,
			},
		};
	}
	return suffix ? { content, details } : { details };
}

/** The file reader is an I/O boundary; Pi uses the local filesystem by default. */
export function createNestedAgentsExtension(files: InstructionFiles = localFiles) {
	return function nestedAgentsExtension(pi: ExtensionAPI): void {
		let loaded = new Set<string>();
		let systemPaths = new Set<string>();
		let budget: InstructionBudget = { bytes: 0, lines: 0 };
		const pending = new Map<string, Instructions>();
		let queue: Promise<unknown> = Promise.resolve();

		function restore(ctx: ExtensionContext): void {
			loaded = new Set(systemPaths);
			budget = { bytes: 0, lines: 0 };
			pending.clear();
			for (const entry of ctx.sessionManager.buildContextEntries()) {
				if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
				for (const path of savedPaths(entry.message.details)) loaded.add(path);
			}
		}

		pi.on("session_start", (_event, ctx) => {
			systemPaths = new Set();
			restore(ctx);
		});
		pi.on("session_tree", (_event, ctx) => restore(ctx));
		pi.on("session_compact", (_event, ctx) => restore(ctx));
		pi.on("turn_start", () => {
			budget = { bytes: 0, lines: 0 };
		});
		pi.on("agent_end", (_event, ctx) => restore(ctx));
		pi.on("before_agent_start", async (event, ctx) => {
			const paths = await Promise.all(
				event.systemPromptOptions.contextFiles.map(async (file) => {
					const path = resolveFilePath(file.path, ctx.cwd);
					// The content remains in Pi's prompt even if the file was removed.
					return files.realpath(path).catch(() => path);
				}),
			);
			systemPaths = new Set(paths);
			restore(ctx);
		});

		async function handleResult(
			event: ToolResultEvent,
			ctx: ExtensionContext,
		): Promise<ToolResultEventResult | undefined> {
			const instructions = pending.get(event.toolCallId) ?? { sections: [], paths: [] };
			pending.delete(event.toolCallId);

			if (event.toolName === "read" && !event.isError && typeof event.input.path === "string") {
				const requestedPath = resolveFilePath(event.input.path, ctx.cwd);
				try {
					const [root, path] = await Promise.all([files.realpath(ctx.cwd), files.realpath(requestedPath)]);
					if (isProjectFile(root, path)) {
						// A full, direct read already gives the model this instruction file.
						if (
							!event.parentToolCallId &&
							(completeInstructionRead(event, requestedPath) || completeInstructionRead(event, path)) &&
							!loaded.has(path)
						) {
							loaded.add(path);
							instructions.paths.push(path);
						}

						const added = await loadInstructions(root, path, loaded, files, ctx.signal, budget);
						instructions.sections.push(...added.sections);
						instructions.paths.push(...added.paths);
						for (const addedPath of added.paths) loaded.add(addedPath);
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					instructions.sections.push(`[Cannot resolve instruction scope: ${requestedPath}: ${message}]`);
				}
			}

			if (instructions.sections.length === 0 && instructions.paths.length === 0) return;

			// Nested tools do not have session entries. Attach their rules to the
			// outer result so a script cannot remove them when it filters read output.
			if (event.parentToolCallId) {
				const parent = pending.get(event.parentToolCallId) ?? { sections: [], paths: [] };
				parent.sections.push(...instructions.sections);
				parent.paths.push(...instructions.paths);
				pending.set(event.parentToolCallId, parent);
				return;
			}

			return attachInstructions(event, instructions);
		}

		pi.on("tool_result", (event, ctx) => {
			// Parallel reads must not claim the same instruction file twice.
			const result = queue.then(() => handleResult(event, ctx));
			queue = result.catch(() => undefined);
			return result;
		});
	};
}

export default createNestedAgentsExtension();
