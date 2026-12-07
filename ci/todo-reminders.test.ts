import { describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTracker, type TodoTrackerHost } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import { cfgTodoReminders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { suppressTodoRemindersOn } from "../agent/extensions/_shared/todo-reminders.ts";

function stopMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "test",
		model: "test-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function makeTracker(settings: Settings): { tracker: TodoTracker; scheduled: string[] } {
	const manager = SessionManager.inMemory("/tmp/omp-config-todo-reminders");
	const scheduled: string[] = [];
	const host: TodoTrackerHost = {
		agent: { appendMessage: () => {} } as unknown as TodoTrackerHost["agent"],
		sessionManager: manager,
		settings,
		model: () => undefined,
		agentKind: () => "main",
		emitSessionEvent: async () => {},
		scheduleAgentContinue: (options) => {
			scheduled.push(options.source);
		},
		promptGeneration: () => 1,
		hasWakeSources: () => false,
		getActiveToolNames: () => ["todo"],
		getEnabledToolNames: () => ["todo"],
		toolRegistry: () => new Map(),
		planModeEnabled: () => false,
		goalBudgetLimited: () => false,
		prewalkWillHandoff: () => false,
		consumeLastServedToolChoiceLabel: () => undefined,
	};
	const tracker = new TodoTracker(host);
	tracker.setPhases([
		{
			name: "Work",
			tasks: [{ content: "Finish task", status: "in_progress" }],
		},
	]);
	return { tracker, scheduled };
}

describe("suppressTodoRemindersOn", () => {
	test("suppresses host TodoTracker completion reminders while held and restores default on release", async () => {
		const settings = Settings.isolated({});
		expect(cfgTodoReminders.get(settings)).toBe(true);
		const { tracker, scheduled } = makeTracker(settings);

		const hold = suppressTodoRemindersOn(settings);
		expect(cfgTodoReminders.get(settings)).toBe(false);
		expect(await tracker.checkCompletion(stopMessage("Restart queued."))).toBe(false);
		expect(scheduled).toEqual([]);

		hold.release();
		hold.release();
		expect(cfgTodoReminders.get(settings)).toBe(true);
		expect(cfgTodoReminders.provenance(settings)).not.toBe("runtime");
		expect(await tracker.checkCompletion(stopMessage("Stopped with open work."))).toBe(true);
		expect(scheduled).toEqual(["todo-reminder"]);
	});

	test("ref-counts overlapping holds and preserves an explicit prior runtime override", () => {
		const settings = Settings.isolated({});
		cfgTodoReminders.override(settings, true);
		expect(cfgTodoReminders.provenance(settings)).toBe("runtime");

		const first = suppressTodoRemindersOn(settings);
		const second = suppressTodoRemindersOn(settings);
		expect(cfgTodoReminders.get(settings)).toBe(false);

		first.release();
		expect(cfgTodoReminders.get(settings)).toBe(false);

		second.release();
		expect(cfgTodoReminders.get(settings)).toBe(true);
		expect(cfgTodoReminders.provenance(settings)).toBe("runtime");
	});
});
