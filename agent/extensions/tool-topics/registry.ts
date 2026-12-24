import {
	addSessionToolTopics,
	registerToolTopics,
	type SessionToolTopicsResult,
	type ToolTopicDoc,
	type ToolTopicSession,
} from "../_shared/omomp-shared/internal-url.ts";
import type { ToolDocs } from "./catalog.ts";

const OWNER = "omp-config/tool-topics";

export type Warn = (message: string, error: unknown) => void;

function topicDocs(docs: readonly ToolDocs[]): ToolTopicDoc[] {
	return docs.flatMap(({ tool, topics }) =>
		topics.map(
			(topic): ToolTopicDoc => ({
				tool,
				topic: topic.name,
				title: topic.title,
				when: topic.when,
				body: topic.body,
				hiddenFromIndex: topic.hiddenFromIndex,
			}),
		),
	);
}

export function publishTopics(docs: readonly ToolDocs[]): void {
	registerToolTopics(OWNER, topicDocs(docs));
}

export function addTopicsToSession(session: ToolTopicSession, docs: readonly ToolDocs[]): SessionToolTopicsResult {
	return addSessionToolTopics(session, OWNER, topicDocs(docs));
}
