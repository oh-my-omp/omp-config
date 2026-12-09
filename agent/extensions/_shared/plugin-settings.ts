import { promises as fsPromises, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z, type zod } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import type { PluginManifest, PluginSettingSchema } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import { CONFIG_DIR_NAME, getPluginsLockfile } from "@oh-my-pi/pi-utils";
import { errorText } from "./errors.ts";

export const PLUGIN = "omp-config";

export type SettingsScope = { readonly kind: "project"; readonly cwd: string } | { readonly kind: "machine" };

export type SettingsSection<T> = { readonly id: string; readonly schema: zod.ZodLikeSchema<T> };

export type SettingsRead<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "invalid"; readonly reason: string };

type Scalar = NonNullable<PluginSettingSchema["default"]>;

const settingSchema: zod.ZodLikeSchema<PluginSettingSchema> = z.union([
	z.object({ type: z.literal("string"), default: z.string().optional() }).passthrough(),
	z.object({ type: z.literal("number"), default: z.number().optional() }).passthrough(),
	z.object({ type: z.literal("boolean"), default: z.boolean().optional() }).passthrough(),
	z.object({ type: z.literal("enum"), values: z.array(z.string()), default: z.string().optional() }).passthrough(),
]);
type ManifestShape = { name: string; omp: Pick<PluginManifest, "settings"> & { settings: Record<string, PluginSettingSchema> } };
const manifestSchema: zod.ZodLikeSchema<ManifestShape> = z
	.object({ name: z.literal(PLUGIN), omp: z.object({ settings: z.record(z.string(), settingSchema) }) })
	.passthrough();

type ManifestRead =
	| { readonly kind: "ok"; readonly defaults: ReadonlyMap<string, Scalar | undefined> }
	| { readonly kind: "invalid"; readonly reason: string };

let declared: ManifestRead | undefined;

function readManifest(): ManifestRead {
	const path = join(import.meta.dir, "package.json");
	let json: unknown;
	try {
		json = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return { kind: "invalid", reason: `${path}: ${errorText(error)}` };
	}
	const parsed = manifestSchema.safeParse(json);
	if (!parsed.success)
		return {
			kind: "invalid",
			reason: `${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
		};
	return { kind: "ok", defaults: new Map(Object.entries(parsed.data.omp.settings).map(([key, setting]) => [key, setting.default])) };
}

function manifestDefaults(): ManifestRead {
	declared ??= readManifest();
	return declared;
}

export function defineSettings<T>(extensionDir: string, schema: zod.ZodLikeSchema<T>): SettingsSection<T> {
	return { id: basename(extensionDir), schema };
}

type Tree = { [key: string]: Scalar | Tree };

function place(target: Tree, path: readonly string[], value: Scalar): void {
	const [head, ...rest] = path;
	if (head === undefined) return;
	if (rest.length === 0) {
		target[head] = value;
		return;
	}
	const existing = target[head];
	const child: Tree = typeof existing === "object" ? existing : {};
	target[head] = child;
	place(child, rest, value);
}

export async function readSettings<T>(section: SettingsSection<T>, scope: SettingsScope): Promise<SettingsRead<T>> {
	let stored: Record<string, unknown>;
	try {
		stored = await getPluginSettings(PLUGIN, scope.kind === "project" ? scope.cwd : "/");
	} catch (error) {
		return { kind: "invalid", reason: errorText(error) };
	}
	const manifest = manifestDefaults();
	if (manifest.kind === "invalid") return manifest;
	const prefix = `${section.id}.`;
	const raw: Tree = {};
	for (const [key, fallback] of manifest.defaults) {
		if (!key.startsWith(prefix)) continue;
		const value = Object.hasOwn(stored, key) ? stored[key] : fallback;
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
			place(raw, key.slice(prefix.length).split("."), value);
		else if (value !== undefined) return { kind: "invalid", reason: `${key}: expected a string, number or boolean` };
	}
	const parsed = section.schema.safeParse(raw);
	if (parsed.success) return { kind: "ok", value: parsed.data };
	return {
		kind: "invalid",
		reason: parsed.error.issues.map((issue) => `${section.id}.${issue.path.join(".")}: ${issue.message}`).join("; "),
	};
}

// @upstream adapted @oh-my-pi/pi-coding-agent@19.4.5 src/extensibility/plugins/loader.ts#getPluginSettings
// Lists the files getPluginSettings reads instead of reading them; the project path repeats getConfigDirPaths from src/config.ts, which the binary does not export.
function settingsFiles(scope: SettingsScope): readonly string[] {
	return [getPluginsLockfile(), resolve(scope.kind === "project" ? scope.cwd : "/", CONFIG_DIR_NAME, "plugin-overrides.json")];
}
// @upstream-end

export async function settingsSignature(scope: SettingsScope): Promise<string> {
	const stamps = await Promise.all(
		settingsFiles(scope).map(async (file) => {
			try {
				const stats = await fsPromises.stat(file);
				return `${file}\0${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
			} catch {
				return `${file}\0none`;
			}
		}),
	);
	return stamps.join("\n");
}

export async function writeSetting(key: string, value: Scalar): Promise<void> {
	const manifest = manifestDefaults();
	if (manifest.kind === "invalid") throw new Error(`${PLUGIN}: ${manifest.reason}`);
	if (!manifest.defaults.has(key)) throw new Error(`${PLUGIN}: unknown setting ${key}`);
	await new PluginManager("/").setPluginSetting(PLUGIN, key, value);
}
