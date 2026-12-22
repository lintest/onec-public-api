/**
 * Провайдер 1С:Напарник: `streamSimple` для публичного API.
 *
 * Pi stateless и каждый раз передаёт весь транскрипт, API 1С stateful: история
 * живёт на сервере, клиент присылает только новое сообщение с `parent_uuid`.
 * Мост (см. bridge.ts) держит соответствие, здесь — обмен с сервером:
 *
 *   - новый ход пользователя  -> POST /messages {role:"user"}  (parent = прошлый assistant)
 *   - результаты инструментов -> POST /messages {role:"tool"}, сгруппированные по
 *     сообщению-владельцу вызова: один запрос не может ссылаться на два разных
 *     родителя, поэтому лишние группы уходят с no_generate=true
 *   - system prompt Pi вкладывается в первое user-сообщение диалога
 *   - при расхождении истории диалог пересоздаётся
 *
 * Здесь же: повторы при 429/5xx, watchdog простоя потока, обновление лимита
 * контекста от сервера и процентов бюджета в подвале.
 */

import {
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
	SimpleStreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
	TranscriptContext,
	Usage,
} from "@earendil-works/pi-ai";

import {
	createConversation,
	drain,
	fetchBudget,
	fetchContextTokens,
	httpError,
	readPackets,
	sendMessage,
} from "./api.ts";
import { BridgeStore, bridgeKey, textOf } from "./bridge.ts";
import type { AnyRecord, ChatMessageLike, ToolLike, Turn } from "./bridge.ts";
import { config } from "./config.ts";
import { describeKey, resolveKey } from "./key.ts";
import { debugLog } from "./log.ts";
import { RateLimitFailure, isAbortError, isRateLimitError, retryDelayMs, sleepAbortable } from "./retry.ts";
import { markBudgetExceeded, setBudget } from "./ui.ts";

/** Мосты всех сессий процесса: ключ — system prompt + первое сообщение. */
export const bridges = new BridgeStore({ createConversation, maxEntries: config.maxBridges });

/** Фактический предел контекста: сервер сообщает его в финальном пакете. */
let contextWindow = config.contextWindow;
let contextLimitHandler: ((limit: number) => void) | null = null;

export function currentContextWindow(): number {
	return contextWindow;
}

/** Куда сообщить о новом лимите (index.ts перерегистрирует провайдера). */
export function onContextLimit(handler: ((limit: number) => void) | null): void {
	contextLimitHandler = handler;
}

/** Лимиты бюджета: обновляются на старте сессии и после каждого хода. */
export async function refreshBudget(apiKey: string): Promise<void> {
	const budget = await fetchBudget(apiKey);
	if (!budget) return;
	setBudget(budget.five, budget.week);
	debugLog("budget", budget);
}

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function parseArguments(raw: unknown): { args: AnyRecord; error?: string } {
	if (raw && typeof raw === "object") return { args: raw as AnyRecord };
	if (typeof raw !== "string" || !raw.trim()) return { args: {} };
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { args: parsed as AnyRecord };
		return { args: {}, error: "Аргументы инструмента — не объект JSON" };
	} catch (error) {
		return { args: {}, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Сервер присылает usage прямо в финальном пакете — это точнее, чем context_tokens. */
function applyPacketUsage(message: AssistantMessage, packet: AnyRecord): boolean {
	const usage = packet.usage as AnyRecord | null | undefined;
	if (!usage) return false;
	const num = (value: unknown): number => (typeof value === "number" ? value : 0);
	const input = num(usage.prompt_tokens);
	const output = num(usage.completion_tokens);
	const cacheRead = num(usage.cached_tokens);
	const reasoning = num(usage.reasoning_tokens);
	message.usage.input = input;
	message.usage.output = output;
	message.usage.cacheRead = cacheRead;
	message.usage.totalTokens = num(usage.total_tokens) || input + output;
	if (reasoning > 0) message.usage.reasoning = reasoning;
	return true;
}

function firstUserText(messages: readonly ChatMessageLike[]): string {
	const message = messages.find((item) => item.role === "user");
	return textOf(message?.content);
}

export function streamOneC(
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();

	void (async () => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage(),
			stopReason: "pending",
			timestamp: Date.now(),
		};

		// Свой контроллер: нужен и для отмены из Pi, и для watchdog простоя.
		const controller = new AbortController();
		const parentSignal = options?.signal;
		const onParentAbort = () => controller.abort();
		parentSignal?.addEventListener("abort", onParentAbort, { once: true });
		const signal = controller.signal;
		const sendOptions: SimpleStreamOptions = { ...(options ?? {}), signal };

		let idleTimer: ReturnType<typeof setTimeout> | null = null;
		let idleFired = false;
		const stopIdle = () => {
			if (idleTimer) clearTimeout(idleTimer);
			idleTimer = null;
		};
		const touchIdle = () => {
			stopIdle();
			idleTimer = setTimeout(() => {
				idleFired = true;
				debugLog("idle_timeout", { ms: config.idleTimeoutMs });
				controller.abort();
			}, config.idleTimeoutMs);
			(idleTimer as unknown as { unref?: () => void }).unref?.();
		};

		try {
			const resolved = await resolveKey(options?.apiKey);
			const apiKey = resolved.apiKey;
			if (!apiKey) {
				throw new Error(
					"Нет ключа доступа 1С. Задайте переменную окружения ONEC_API_KEY " +
						"или положите ключ в secrets.local.ts рядом с index.ts.",
				);
			}
			const keyInfo = describeKey(apiKey, resolved.source);

			const systemPrompt = getCurrentSystemPrompt(context.messages);
			const tools = getCurrentTools(context.messages) as unknown as ToolLike[];
			const messages = context.messages.filter((item) => item.role !== "system") as ChatMessageLike[];
			const key = bridgeKey(systemPrompt, firstUserText(messages));
			const turn = await bridges.prepareTurn(
				key,
				{ messages, systemPrompt, tools, signal },
				apiKey,
			);
			if (turn.fresh) debugLog("bridge_created", { key, conversation: turn.bridge.conversation });

			// --- отправка: пачки tool-результатов + генерация на последнем ---------
			let response: Response | null = null;
			// Последнее отправленное тело: по нему повторяется запрос, если
			// ограничитель частоты сработает уже внутри потока.
			let sentBody: AnyRecord | null = null;
			// Повтор после 5xx мог создать дубль сообщения на сервере.
			let uncertain = false;

			for (let index = 0; index < turn.bodies.length; index++) {
				const isLast = index === turn.bodies.length - 1;
				sentBody = turn.bodies[index];
				const attempt = await sendMessage(apiKey, turn.bridge.conversation, sentBody, model, sendOptions);
				if (attempt.attempts > 1) uncertain = true;

				if (attempt.response.ok) {
					if (isLast) response = attempt.response;
					else await drain(attempt.response, signal);
					continue;
				}

				const error = await httpError(attempt.response);
				if (turn.fallbackBody === undefined) throw error;
				debugLog("tool_fallback", {
					reason: error.message,
					batchIndex: index,
					batchCount: turn.bodies.length,
				});
				break;
			}

			if (!response) {
				if (turn.fallbackBody === undefined) {
					throw new Error("1С API отклонил запрос и запасной вариант недоступен");
				}
				sentBody = turn.fallbackBody;
				const fallback = await sendMessage(apiKey, turn.bridge.conversation, sentBody, model, sendOptions);
				if (fallback.attempts > 1) uncertain = true;
				if (!fallback.response.ok) throw await httpError(fallback.response);
				response = fallback.response;
			}

			stream.push({ type: "start", partial: message });

			// --- сборка блоков ответа -------------------------------------------
			let textIndex = -1;
			let thinkingIndex = -1;
			const toolIndexes = new Map<number, number>();
			const toolArguments = new Map<number, string>();
			let finalPacket: AnyRecord | null = null;
			let usageFromPacket = false;

			// Ограничитель частоты приходит и пакетом внутри потока, а не только
			// HTTP-кодом. Пока из потока не пришло ни одного пакета, запрос
			// безопасно повторить: контента ещё нет, дубля сообщения не будет.
			// Если лимит сработал на середине ответа — повторов нет, ошибка уходит
			// наверх: склеивать два разных ответа в один нельзя.
			async function* readPacketsWithRetry(): AsyncGenerator<AnyRecord> {
				for (let round = 1; ; round++) {
					let emitted = 0;
					try {
						for await (const packet of readPackets(response!)) {
							touchIdle();
							if (packet.error && emitted === 0 && round < config.retry.attempts) {
								const type = typeof packet.error_type === "string" ? packet.error_type : "error";
								const text =
									typeof packet.error === "string" ? packet.error : JSON.stringify(packet.error);
								if (isRateLimitError(type, text)) {
									throw new RateLimitFailure(`1С API ${type}: ${text}`, text);
								}
							}
							emitted++;
							yield packet;
						}
						return;
					} catch (error) {
						if (!(error instanceof RateLimitFailure) || round >= config.retry.attempts) throw error;
						if (!sentBody) throw error;
						const delay = retryDelayMs(round, config.retry, undefined, error.hint);
						debugLog("stream_retry", { round, delay, reason: error.message });
						await sleepAbortable(delay, signal);
						const retried = await sendMessage(
							apiKey,
							turn.bridge.conversation,
							sentBody,
							model,
							sendOptions,
						);
						if (retried.attempts > 1) uncertain = true;
						if (!retried.response.ok) throw await httpError(retried.response);
						response = retried.response;
					}
				}
			}

			for await (const packet of readPacketsWithRetry()) {
				await options?.onProviderStreamEvent?.(packet, model);
				debugLog("packet", packet);

				if (packet.error) {
					const type = typeof packet.error_type === "string" ? packet.error_type : "error";
					const text = typeof packet.error === "string" ? packet.error : JSON.stringify(packet.error);
					throw new Error(`1С API ${type}: ${text}`);
				}
				// эхо пользовательского сообщения и подтверждения tool-сообщений
				if (packet.role === "user" || packet.role === "tool") continue;
				if (packet.role !== "assistant") continue; // служебный пакет прогресса

				if (typeof packet.uuid === "string" && packet.uuid) message.responseId = packet.uuid;

				if (packet.finished) {
					finalPacket = packet;
					if (applyPacketUsage(message, packet)) usageFromPacket = true;
					const limit = (packet.details as AnyRecord | null | undefined)?.max_context_length;
					if (typeof limit === "number" && limit > 0 && limit !== contextWindow) {
						debugLog("context_limit", { server: limit, declared: contextWindow });
						contextWindow = limit;
						contextLimitHandler?.(limit);
					}
					continue;
				}

				const delta = packet.content_delta as AnyRecord | null | undefined;
				if (!delta) continue;

				if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
					if (thinkingIndex < 0) {
						message.content.push({ type: "thinking", thinking: "" });
						thinkingIndex = message.content.length - 1;
						stream.push({ type: "thinking_start", contentIndex: thinkingIndex, partial: message });
					}
					const block = message.content[thinkingIndex] as ThinkingContent;
					block.thinking += delta.reasoning_content;
					stream.push({
						type: "thinking_delta",
						contentIndex: thinkingIndex,
						delta: delta.reasoning_content,
						partial: message,
					});
				}

				if (typeof delta.content === "string" && delta.content) {
					if (textIndex < 0) {
						message.content.push({ type: "text", text: "" });
						textIndex = message.content.length - 1;
						stream.push({ type: "text_start", contentIndex: textIndex, partial: message });
					}
					const block = message.content[textIndex] as TextContent;
					block.text += delta.content;
					stream.push({
						type: "text_delta",
						contentIndex: textIndex,
						delta: delta.content,
						partial: message,
					});
				}

				for (const call of (delta.tool_calls ?? []) as AnyRecord[]) {
					const serverIndex = typeof call.index === "number" ? call.index : 0;
					let contentIndex = toolIndexes.get(serverIndex);
					if (contentIndex === undefined) {
						message.content.push({ type: "toolCall", id: "", name: "", arguments: {} });
						contentIndex = message.content.length - 1;
						toolIndexes.set(serverIndex, contentIndex);
						stream.push({ type: "toolcall_start", contentIndex, partial: message });
					}
					const block = message.content[contentIndex] as ToolCall;
					if (typeof call.id === "string" && call.id) block.id = call.id;
					const fn = call.function as AnyRecord | undefined;
					if (typeof fn?.name === "string" && fn.name) block.name = fn.name;
					const fragment = fn?.arguments;
					if (typeof fragment === "string" && fragment) {
						toolArguments.set(serverIndex, (toolArguments.get(serverIndex) ?? "") + fragment);
						stream.push({ type: "toolcall_delta", contentIndex, delta: fragment, partial: message });
					}
				}
			}

			stopIdle();

			// --- финализация блоков ---------------------------------------------
			if (thinkingIndex >= 0) {
				const block = message.content[thinkingIndex] as ThinkingContent;
				stream.push({
					type: "thinking_end",
					contentIndex: thinkingIndex,
					content: block.thinking,
					partial: message,
				});
			}
			if (textIndex >= 0) {
				const block = message.content[textIndex] as TextContent;
				stream.push({ type: "text_end", contentIndex: textIndex, content: block.text, partial: message });
			}
			for (const [serverIndex, contentIndex] of toolIndexes) {
				const block = message.content[contentIndex] as ToolCall;
				const parsed = parseArguments(toolArguments.get(serverIndex) ?? "");
				block.arguments = parsed.args as ToolCall["arguments"];
				if (parsed.error) block.argumentsError = parsed.error;
				stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: message });
			}

			// --- финальный пакет приоритетнее накопленных дельт ------------------
			const finalContent = finalPacket?.content as AnyRecord | null | undefined;
			if (finalContent) {
				const rebuilt: (TextContent | ThinkingContent | ToolCall)[] = [];
				if (typeof finalContent.reasoning_content === "string" && finalContent.reasoning_content) {
					rebuilt.push({ type: "thinking", thinking: finalContent.reasoning_content });
				}
				if (typeof finalContent.content === "string" && finalContent.content) {
					rebuilt.push({ type: "text", text: finalContent.content });
				}
				for (const call of (finalContent.tool_calls ?? []) as AnyRecord[]) {
					const fn = call.function as AnyRecord | undefined;
					const parsed = parseArguments(fn?.arguments);
					const toolCall: ToolCall = {
						type: "toolCall",
						id: typeof call.id === "string" ? call.id : "",
						name: typeof fn?.name === "string" ? fn.name : "",
						arguments: parsed.args as ToolCall["arguments"],
					};
					if (parsed.error) toolCall.argumentsError = parsed.error;
					rebuilt.push(toolCall);
				}
				if (rebuilt.length > 0) message.content = rebuilt;
			}

			message.stopReason = message.content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";

			// --- учёт владельцев tool-вызовов -----------------------------------
			const finalUuid = typeof finalPacket?.uuid === "string" ? finalPacket.uuid : "";
			const finalCalls = ((finalContent?.tool_calls ?? []) as AnyRecord[]).filter(
				(call) => typeof call.id === "string" && call.id,
			);
			const streamedCalls = message.content.filter((block) => block.type === "toolCall") as ToolCall[];

			if (finalUuid) {
				for (const call of finalCalls) {
					turn.bridge.toolParents.set(call.id as string, finalUuid);
				}
				// Если финальный пакет пришёл без content, id берём из потока.
				if (finalCalls.length === 0) {
					for (const call of streamedCalls) {
						if (call.id) turn.bridge.toolParents.set(call.id, finalUuid);
					}
				}
				if (turn.bridge.toolParents.size > 500) {
					const oldest = turn.bridge.toolParents.keys().next().value;
					if (oldest) turn.bridge.toolParents.delete(oldest);
				}
			}

			debugLog("final", {
				uuid: finalUuid,
				stopReason: message.stopReason,
				toolCalls: streamedCalls.map((call) => call.id),
				usageFromPacket,
				uncertain,
			});
			if (!turn.bridge.lastAssistant && !finalUuid) {
				throw new Error("1С API не вернул uuid сообщения ассистента");
			}

			bridges.commit(turn, finalUuid || null);
			// Повтор мог продублировать сообщение на сервере: следующий ход
			// начнёт новый диалог, а не привяжется к неизвестному состоянию.
			if (uncertain) bridges.markUncertain(turn.bridge);

			if (!usageFromPacket) {
				const tokens = await fetchContextTokens(apiKey, turn.bridge.conversation);
				if (tokens !== null) {
					message.usage.input = tokens;
					message.usage.totalTokens = tokens;
				}
			}

			stream.push({
				type: "done",
				reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
				message,
			});

			void refreshBudget(apiKey);
		} catch (error) {
			stopIdle();
			const aborted = isAbortError(error, parentSignal);
			const status = (error as { status?: number } | null)?.status;
			if (status === 402) markBudgetExceeded();
			message.stopReason = aborted ? "aborted" : "error";
			message.errorMessage = aborted
				? idleFired
					? `1С API не присылает данные ${Math.round(config.idleTimeoutMs / 1000)} с, запрос прерван`
					: "Запрос прерван"
				: error instanceof Error
					? error.message
					: String(error);
			debugLog("error", { message: message.errorMessage, idleFired });
			stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
		} finally {
			stopIdle();
			parentSignal?.removeEventListener("abort", onParentAbort);
			stream.end();
		}
	})();

	return stream;
}

/** Сбросить мосты (используется командой /onec new и session_shutdown). */
export function resetBridges(): void {
	bridges.clear();
}

export type { Turn };
