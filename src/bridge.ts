/**
 * Мост между stateless-транскриптом Pi и stateful-диалогом публичного API.
 *
 * Pi каждый раз передаёт всю историю, API 1С принимает только новое сообщение
 * с `parent_uuid`. Мост помнит, что уже лежит на сервере, и пересоздаёт
 * серверный диалог, когда транскрипт разошёлся с ним: rewind, смена ветки,
 * компактизация, изменение system prompt, подозрительный повтор запроса.
 *
 * Состояние хранится по ключу, выведенному из system prompt и первого
 * user-сообщения, поэтому несколько сессий в одном процессе не перетирают
 * друг друга.
 */

import { createHash } from "node:crypto";

/** Сколько user-сообщений помним для сверки истории. */
const MAX_HASHES = 500;

export interface ChatMessageLike {
	role: string;
	content?: unknown;
}

export interface ToolResultLike {
	toolCallId?: string;
	content?: unknown;
	isError?: boolean;
}

export interface ToolLike {
	name?: string;
	description?: string;
	parameters?: unknown;
}

export interface Bridge {
	conversation: string;
	lastAssistant: string | null;
	/** Сколько user-сообщений уже лежит в серверном диалоге. */
	userTurns: number;
	systemPrompt: string;
	/** Хэши user-сообщений, отправленных на сервер, — для сверки истории. */
	userHashes: string[];
	/** tool_call_id -> uuid assistant-сообщения, запросившего этот вызов. */
	toolParents: Map<string, string>;
	/** Сервер мог принять сообщение, ответ которого мы не увидели. */
	uncertain: boolean;
}

export interface Turn {
	bridge: Bridge;
	/** Диалог создан прямо сейчас — system prompt надо вложить в первое сообщение. */
	fresh: boolean;
	/** Запросы по порядку; генерацию запускает только последний. */
	bodies: AnyRecord[];
	/** Запасное тело, если сервер не признает tool_call_id: результаты текстом. */
	fallbackBody?: AnyRecord;
	userCount: number;
	userHashes: string[];
}

export type AnyRecord = Record<string, unknown>;

export function hashText(text: string): string {
	return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** Ключ моста: одинаков внутри сессии, разный между сессиями и промптами. */
export function bridgeKey(systemPrompt: string, firstUserText: string): string {
	return `${hashText(systemPrompt)}:${hashText(firstUserText)}`;
}

/** Текст сообщения Pi: строка или массив блоков с `text`. */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => {
				if (typeof block === "string") return block;
				const item = block as AnyRecord | null;
				if (item && typeof item.text === "string") return item.text;
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	if (content && typeof content === "object") {
		const text = (content as AnyRecord).text;
		if (typeof text === "string") return text;
	}
	return "";
}

export function renderToolResults(results: readonly ToolResultLike[]): string {
	return results
		.map((result) => {
			const status = result.isError ? "ошибка" : "ok";
			return `[${result.toolCallId ?? "?"}] (${status})\n${textOf(result.content)}`;
		})
		.join("\n\n");
}

function lastUserIndex(messages: readonly ChatMessageLike[]): number {
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index]?.role === "user") return index;
	}
	return -1;
}

export interface PrepareTurnInput {
	messages: readonly ChatMessageLike[];
	systemPrompt: string;
	tools: readonly ToolLike[];
	signal?: AbortSignal;
}

export interface BridgeStoreOptions {
	/** Создать серверный диалог. */
	createConversation(apiKey: string, signal?: AbortSignal): Promise<string>;
	maxEntries?: number;
}

export class BridgeStore {
	private readonly entries = new Map<string, Bridge>();

	constructor(private readonly options: BridgeStoreOptions) {}

	get size(): number {
		return this.entries.size;
	}

	peek(key: string): Bridge | undefined {
		return this.entries.get(key);
	}

	/** Все известные диалоги: uuid и число ходов (для /onec status). */
	list(): Array<{ key: string; conversation: string; userTurns: number }> {
		return [...this.entries.entries()].map(([key, bridge]) => ({
			key,
			conversation: bridge.conversation,
			userTurns: bridge.userTurns,
		}));
	}

	/** Забыть диалог: следующее сообщение создаст новый (для /onec new). */
	forget(key: string): boolean {
		return this.entries.delete(key);
	}

	clear(): void {
		this.entries.clear();
	}

	private remember(key: string, bridge: Bridge): void {
		this.entries.delete(key);
		this.entries.set(key, bridge);
		const limit = Math.max(1, this.options.maxEntries ?? 8);
		while (this.entries.size > limit) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	/**
	 * Сверяет историю: на сервере должен лежать префикс текущих user-сообщений,
	 * и либо столько же сообщений (ход с инструментами), либо на одно меньше.
	 */
	private matches(bridge: Bridge, userHashes: readonly string[], isToolTurn: boolean): boolean {
		if (bridge.uncertain) return false;
		const expected = isToolTurn ? bridge.userHashes.length : bridge.userHashes.length + 1;
		if (userHashes.length !== expected) return false;
		for (let index = 0; index < bridge.userHashes.length; index++) {
			if (bridge.userHashes[index] !== userHashes[index]) return false;
		}
		return true;
	}

	async prepareTurn(key: string, input: PrepareTurnInput, apiKey: string): Promise<Turn> {
		const { messages, systemPrompt, tools, signal } = input;
		const userIndex = lastUserIndex(messages);
		if (userIndex < 0) throw new Error("В транскрипте нет ни одного user-сообщения");

		const userMessages = messages.filter((message) => message.role === "user");
		const userCount = userMessages.length;
		const userHashes = userMessages.map((message) => hashText(textOf(message.content)));
		const userText = textOf(messages[userIndex]?.content);
		const toolResults = messages
			.slice(userIndex + 1)
			.filter((message) => message.role === "toolResult") as ToolResultLike[];
		const isToolTurn = toolResults.length > 0;

		let bridge = this.entries.get(key);
		let fresh = false;
		if (bridge && (!this.matches(bridge, userHashes, isToolTurn) || bridge.systemPrompt !== systemPrompt)) {
			bridge = undefined;
		}
		if (!bridge) {
			bridge = {
				conversation: await this.options.createConversation(apiKey, signal),
				lastAssistant: null,
				userTurns: 0,
				systemPrompt,
				userHashes: [],
				toolParents: new Map<string, string>(),
				uncertain: false,
			};
			fresh = true;
		}
		this.remember(key, bridge);

		const state = bridge;

		if (isToolTurn && !fresh) {
			// Группируем результаты по сообщению, запросившему вызов: один запрос
			// не может ссылаться на двух разных родителей.
			const groups = new Map<string, ToolResultLike[]>();
			for (const result of toolResults) {
				const known = result.toolCallId ? state.toolParents.get(result.toolCallId) : undefined;
				const parent = known ?? state.lastAssistant;
				if (!parent) continue;
				const bucket = groups.get(parent);
				if (bucket) bucket.push(result);
				else groups.set(parent, [result]);
			}

			if (groups.size > 0) {
				const entries = [...groups.entries()].sort((a, b) => {
					const aLast = a[0] === state.lastAssistant ? 1 : 0;
					const bLast = b[0] === state.lastAssistant ? 1 : 0;
					return aLast - bLast;
				});

				const bodies = entries.map(([parent, results], index) => {
					const body: AnyRecord = {
						parent_uuid: parent,
						role: "tool",
						content: results.map((result) => ({
							tool_call_id: result.toolCallId,
							status: result.isError ? "error" : "ok",
							content: textOf(result.content),
						})),
					};
					if (index < entries.length - 1) body.no_generate = true;
					return body;
				});

				const fallback: AnyRecord = {
					parent_uuid: state.lastAssistant,
					role: "user",
					content: `${userText}\n\nРезультаты инструментов:\n${renderToolResults(toolResults)}`,
				};
				if (tools.length > 0) fallback.tools = tools.map(toClientTool);

				return { bridge: state, fresh, userCount, userHashes, bodies, fallbackBody: fallback };
			}
		}

		let text = userText;
		if (fresh && systemPrompt) text = `${systemPrompt}\n\n${text}`;
		// Привязать результаты некуда (диалог пересоздан): переносим их текстом.
		if (isToolTurn) {
			text = `${text}\n\nРезультаты инструментов:\n${renderToolResults(toolResults)}`;
		}

		const body: AnyRecord = {
			parent_uuid: state.lastAssistant,
			role: "user",
			content: text,
		};
		if (tools.length > 0) body.tools = tools.map(toClientTool);
		return { bridge: state, fresh, userCount, userHashes, bodies: [body] };
	}

	/** Ход успешно завершён: сервер принял сообщения, мост снова достоверен. */
	commit(turn: Turn, lastAssistant: string | null): void {
		const bridge = turn.bridge;
		bridge.userTurns = turn.userCount;
		bridge.userHashes = turn.userHashes.slice(-MAX_HASHES);
		bridge.uncertain = false;
		if (lastAssistant) bridge.lastAssistant = lastAssistant;
	}

	/** Запрос мог быть применён сервером дважды: следующий ход начнётся заново. */
	markUncertain(bridge: Bridge): void {
		bridge.uncertain = true;
	}
}

/** Инструменты Pi уходят как ClientTool: JSON Schema передаётся как есть. */
export function toClientTool(tool: ToolLike): AnyRecord {
	return {
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
	};
}
