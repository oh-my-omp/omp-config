import { z, type zod } from "@oh-my-pi/pi-coding-agent";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import type { EditToolDetails, EditToolPerFileResult } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import type { EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import type { ToolCommandRenderDispatch } from "@oh-my-pi/pi-coding-agent/tools/details/tool-commands";
import type { WriteToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/write";

export type ExecutedToolDispatch = Pick<ToolCommandRenderDispatch, "tool" | "args" | "inner"> & {
	readonly mode: "execute";
	readonly exitCode: 0;
};

type RawDispatch = Pick<ToolCommandRenderDispatch, "tool" | "mode" | "exitCode" | "args" | "inner">;

const rawDispatchSchema: zod.ZodLikeSchema<RawDispatch> = z.object({
	tool: z.string(),
	mode: z.enum(["help", "execute"]),
	exitCode: z.number(),
	args: z.record(z.string(), z.unknown()).optional(),
	inner: z.unknown().optional(),
});

type DetailsWithChanges = Pick<BashToolDetails, "changes"> & Pick<EvalToolDetails, "changes">;
type DetailsWithToolCommands = Pick<BashToolDetails, "toolCommands">;

const changesSchema: zod.ZodLikeSchema<DetailsWithChanges> = z.object({
	changes: z.array(rawDispatchSchema).optional(),
});

const toolCommandsSchema: zod.ZodLikeSchema<DetailsWithToolCommands> = z.object({
	toolCommands: z.array(rawDispatchSchema).optional(),
});

type WriteDetailsPaths = Pick<WriteToolDetails, "resolvedPath">;

const writeDetailsSchema: zod.ZodLikeSchema<WriteDetailsPaths> = z.object({
	resolvedPath: z.string().optional(),
});

type EditDetailsPaths = Pick<EditToolDetails, "path" | "sourcePath"> & {
	readonly perFileResults?: readonly Pick<EditToolPerFileResult, "path" | "sourcePath">[];
};

const editDetailsSchema: zod.ZodLikeSchema<EditDetailsPaths> = z.object({
	path: z.string().optional(),
	sourcePath: z.string().optional(),
	perFileResults: z.array(z.object({ path: z.string(), sourcePath: z.string().optional() })).optional(),
});

const pathArgSchema = z.object({ path: z.string() });

function isExecutedDispatch(dispatch: RawDispatch): dispatch is ExecutedToolDispatch {
	return dispatch.mode === "execute" && dispatch.exitCode === 0;
}

export function editDetailsPaths(details: unknown): string[] {
	const parsed = editDetailsSchema.safeParse(details);
	if (!parsed.success) return [];
	const paths = new Set<string>();
	for (const entry of [parsed.data, ...(parsed.data.perFileResults ?? [])]) {
		if (entry.path !== undefined) paths.add(entry.path);
		if (entry.sourcePath !== undefined) paths.add(entry.sourcePath);
	}
	return [...paths];
}

export function writeDispatchPaths(args: unknown, inner: unknown): string[] {
	const parsedInner = writeDetailsSchema.safeParse(inner);
	if (parsedInner.success && parsedInner.data.resolvedPath !== undefined) return [parsedInner.data.resolvedPath];
	const parsedArgs = pathArgSchema.safeParse(args);
	return parsedArgs.success ? [parsedArgs.data.path] : [];
}

function mutatedDispatchPaths(dispatch: ExecutedToolDispatch): string[] {
	switch (dispatch.tool) {
		case "write":
			return writeDispatchPaths(dispatch.args, dispatch.inner);
		case "edit": {
			const fromInner = editDetailsPaths(dispatch.inner);
			if (fromInner.length > 0) return fromInner;
			const parsedArgs = pathArgSchema.safeParse(dispatch.args);
			return parsedArgs.success ? [parsedArgs.data.path] : [];
		}
		default:
			return [];
	}
}

export function executedToolCommands(details: unknown): ExecutedToolDispatch[] {
	const parsed = toolCommandsSchema.safeParse(details);
	if (!parsed.success || parsed.data.toolCommands === undefined) return [];
	return parsed.data.toolCommands.filter(isExecutedDispatch);
}

export function changedFilePaths(details: unknown): string[] {
	const parsed = changesSchema.safeParse(details);
	if (!parsed.success || parsed.data.changes === undefined) return [];
	const paths = new Set<string>();
	for (const dispatch of parsed.data.changes) {
		if (!isExecutedDispatch(dispatch)) continue;
		for (const file of mutatedDispatchPaths(dispatch)) paths.add(file);
	}
	return [...paths];
}

export function mutatedToolCommandPaths(details: unknown): string[] {
	const paths = new Set<string>();
	for (const dispatch of executedToolCommands(details)) {
		for (const file of mutatedDispatchPaths(dispatch)) paths.add(file);
	}
	return [...paths];
}
