import { describe, expect, it, vi } from "vitest";

import {
	BridgeStore,
	bridgeKey,
	hashText,
	renderToolResults,
	textOf,
	toClientTool,
} from "../src/bridge.ts";
import type { ChatMessageLike } from "../src/bridge.ts";

function store(): { store: BridgeStore; created: ReturnType<typeof vi.fn> } {
	const created = vi.fn(async () => `conv-${created.mock.calls.length + 1}`);
	return { store: new BridgeStore({ createConversation: created as never, maxEntries: 4 }), created };
}

const system = "system prompt";

function user(text: string): ChatMessageLike {
	return { role: "user", content: text };
}

function assistant(text: string): ChatMessageLike {
	return { role: "assistant", content: [{ type: "text", text }] };
}

function toolResult(toolCallId: string, content: string): ChatMessageLike {
	return { role: "toolResult", toolCallId, content, isError: false } as ChatMessageLike;
}

describe("textOf", () => {
	it("handles strings, block arrays and objects", () => {
		expect(textOf("hello")).toBe("hello");
		expect(textOf([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
		expect(textOf({ text: "c" })).toBe("c");
		expect(textOf(null)).toBe("");
	});
});

describe("hashText / bridgeKey", () => {
	it("is stable and short", () => {
		expect(hashText("abc")).toBe(hashText("abc"));
		expect(hashText("abc")).not.toBe(hashText("abd"));
		expect(hashText("abc")).toHaveLength(16);
	});

	it("separates sessions by system prompt and first message", () => {
		expect(bridgeKey("a", "b")).not.toBe(bridgeKey("a", "c"));
		expect(bridgeKey("a", "b")).not.toBe(bridgeKey("x", "b"));
	});
});

describe("renderToolResults", () => {
	it("marks errors and keeps call ids", () => {
		const text = renderToolResults([
			{ toolCallId: "call-1", content: "ok result", isError: false },
			{ toolCallId: "call-2", content: "boom", isError: true },
		]);
		expect(text).toContain("[call-1] (ok)");
		expect(text).toContain("[call-2] (ошибка)");
	});
});

describe("toClientTool", () => {
	it("passes name, description and schema as is", () => {
		const schema = { type: "object", properties: { path: { type: "string" } } };
		expect(toClientTool({ name: "read", description: "read file", parameters: schema })).toEqual({
			name: "read",
			description: "read file",
			parameters: schema,
		});
	});
});

describe("BridgeStore.prepareTurn", () => {
	it("creates a conversation and embeds the system prompt in the first message", async () => {
		const { store: bridges, created } = store();
		const key = bridgeKey(system, "привет");
		const turn = await bridges.prepareTurn(key, {
			messages: [user("привет")],
			systemPrompt: system,
			tools: [],
		}, "key");

		expect(created).toHaveBeenCalledTimes(1);
		expect(turn.fresh).toBe(true);
		expect(turn.bodies).toHaveLength(1);
		expect(turn.bodies[0]).toMatchObject({ parent_uuid: null, role: "user" });
		expect(String(turn.bodies[0]?.content)).toContain(system);
		expect(String(turn.bodies[0]?.content)).toContain("привет");
	});

	it("keeps the conversation for the next user turn", async () => {
		const { store: bridges, created } = store();
		const key = bridgeKey(system, "привет");
		const first = await bridges.prepareTurn(key, { messages: [user("привет")], systemPrompt: system, tools: [] }, "key");
		bridges.commit(first, "uuid-1");

		const second = await bridges.prepareTurn(
			key,
			{ messages: [user("привет"), assistant("здравствуйте"), user("ещё вопрос")], systemPrompt: system, tools: [] },
			"key",
		);

		expect(created).toHaveBeenCalledTimes(1);
		expect(second.fresh).toBe(false);
		expect(second.bodies[0]).toMatchObject({ parent_uuid: "uuid-1", role: "user" });
		expect(String(second.bodies[0]?.content)).toBe("ещё вопрос");
	});

	it("groups tool results by owning message and generates only on the last batch", async () => {
		const { store: bridges } = store();
		const key = bridgeKey(system, "go");
		const first = await bridges.prepareTurn(key, { messages: [user("go")], systemPrompt: system, tools: [] }, "key");
		first.bridge.lastAssistant = "uuid-1";
		bridges.commit(first, "uuid-1");
		first.bridge.toolParents.set("call-a", "uuid-1");
		first.bridge.toolParents.set("call-b", "uuid-2");

		const turn = await bridges.prepareTurn(
			key,
			{
				messages: [user("go"), assistant(""), toolResult("call-a", "a"), toolResult("call-b", "b")],
				systemPrompt: system,
				tools: [],
			},
			"key",
		);

		expect(turn.bodies).toHaveLength(2);
		const parents = turn.bodies.map((body) => body.parent_uuid);
		expect(parents).toContain("uuid-1");
		expect(parents).toContain("uuid-2");
		// генерация только у последней пачки
		expect(turn.bodies[0]?.no_generate).toBe(true);
		expect(turn.bodies[1]?.no_generate).toBeUndefined();
		expect(turn.bodies[1]?.parent_uuid).toBe("uuid-1");
		expect(turn.fallbackBody).toBeDefined();
	});

	it("recreates the conversation when history is rewound", async () => {
		const { store: bridges, created } = store();
		const key = bridgeKey(system, "один");
		const first = await bridges.prepareTurn(key, { messages: [user("один")], systemPrompt: system, tools: [] }, "key");
		bridges.commit(first, "uuid-1");

		// Pi отмотал историю: user-сообщений стало меньше, чем на сервере
		const turn = await bridges.prepareTurn(key, { messages: [user("один")], systemPrompt: system, tools: [] }, "key");
		expect(created).toHaveBeenCalledTimes(2);
		expect(turn.fresh).toBe(true);
	});

	it("recreates the conversation when the user text diverges at the same count", async () => {
		const { store: bridges, created } = store();
		const key = bridgeKey(system, "один");
		const first = await bridges.prepareTurn(key, { messages: [user("один")], systemPrompt: system, tools: [] }, "key");
		bridges.commit(first, "uuid-1");

		const turn = await bridges.prepareTurn(key, { messages: [user("совсем другое")], systemPrompt: system, tools: [] }, "key");
		expect(created).toHaveBeenCalledTimes(2);
		expect(turn.fresh).toBe(true);
	});

	it("recreates the conversation when the system prompt changed", async () => {
		const { store: bridges, created } = store();
		const key = bridgeKey(system, "один");
		const first = await bridges.prepareTurn(key, { messages: [user("один")], systemPrompt: system, tools: [] }, "key");
		bridges.commit(first, "uuid-1");

		await bridges.prepareTurn(key, { messages: [user("один")], systemPrompt: "другой", tools: [] }, "key");
		expect(created).toHaveBeenCalledTimes(2);
	});

	it("recreates the conversation when the previous request is uncertain", async () => {
		const { store: bridges, created } = store();
		const key = bridgeKey(system, "один");
		const first = await bridges.prepareTurn(key, { messages: [user("один")], systemPrompt: system, tools: [] }, "key");
		bridges.commit(first, "uuid-1");
		bridges.markUncertain(first.bridge);

		const turn = await bridges.prepareTurn(
			key,
			{ messages: [user("один"), assistant("ok"), user("два")], systemPrompt: system, tools: [] },
			"key",
		);
		expect(created).toHaveBeenCalledTimes(2);
		expect(turn.fresh).toBe(true);
	});

	it("moves tool results into the text when the conversation is fresh", async () => {
		const { store: bridges } = store();
		const key = bridgeKey(system, "go");
		const turn = await bridges.prepareTurn(
			key,
			{ messages: [user("go"), toolResult("call-x", "data")], systemPrompt: system, tools: [] },
			"key",
		);
		expect(turn.bodies).toHaveLength(1);
		expect(String(turn.bodies[0]?.content)).toContain("Результаты инструментов");
		expect(String(turn.bodies[0]?.content)).toContain("data");
	});

	it("throws when there is no user message", async () => {
		const { store: bridges } = store();
		await expect(
			bridges.prepareTurn("k", { messages: [assistant("hi")], systemPrompt: system, tools: [] }, "key"),
		).rejects.toThrow();
	});

	it("keeps only the configured number of bridges", async () => {
		const { store: bridges } = store();
		for (let index = 0; index < 6; index++) {
			await bridges.prepareTurn(`k${index}`, { messages: [user(`m${index}`)], systemPrompt: system, tools: [] }, "key");
		}
		expect(bridges.size).toBe(4);
		expect(bridges.peek("k0")).toBeUndefined();
		expect(bridges.peek("k5")).toBeDefined();
	});

	it("forgets a bridge on demand", async () => {
		const { store: bridges, created } = store();
		await bridges.prepareTurn("k", { messages: [user("a")], systemPrompt: system, tools: [] }, "key");
		expect(bridges.forget("k")).toBe(true);
		await bridges.prepareTurn("k", { messages: [user("a")], systemPrompt: system, tools: [] }, "key");
		expect(created).toHaveBeenCalledTimes(2);
	});
});
