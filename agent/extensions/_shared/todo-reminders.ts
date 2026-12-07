import type { ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { cfgTodoReminders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { sessionSettings } from "./settings.ts";

type PriorTodoReminders = { readonly kind: "none" } | { readonly kind: "override"; readonly value: boolean };

type HoldRecord = {
	count: number;
	readonly prior: PriorTodoReminders;
};

const activeHolds = new WeakMap<Settings, HoldRecord>();

export type TodoReminderHold = {
	release(): void;
};

export function suppressTodoRemindersOn(settings: Settings): TodoReminderHold {
	const existing = activeHolds.get(settings);
	if (existing !== undefined) {
		existing.count++;
	} else {
		const prior: PriorTodoReminders =
			cfgTodoReminders.provenance(settings) === "runtime" ? { kind: "override", value: cfgTodoReminders.get(settings) } : { kind: "none" };
		activeHolds.set(settings, { count: 1, prior });
		cfgTodoReminders.override(settings, false);
	}
	let released = false;
	return {
		release(): void {
			if (released) return;
			released = true;
			const record = activeHolds.get(settings);
			if (record === undefined) return;
			record.count--;
			if (record.count > 0) return;
			activeHolds.delete(settings);
			switch (record.prior.kind) {
				case "none":
					cfgTodoReminders.clearOverride(settings);
					return;
				case "override":
					cfgTodoReminders.override(settings, record.prior.value);
					return;
				default: {
					const unreachable: never = record.prior;
					throw new Error(`Unexpected prior todo reminder state: ${String(unreachable)}`);
				}
			}
		},
	};
}

export function suppressTodoReminders(ctx: ExtensionContext): TodoReminderHold | undefined {
	const settings = sessionSettings(ctx);
	return settings === undefined ? undefined : suppressTodoRemindersOn(settings);
}
