/**
 * Провайдер «1С:Напарник (публичный API)» для Pi.
 *
 * Публичный API 1С (https://code.1c.ai/public-api/) stateful: история диалога
 * живёт на сервере, клиент присылает только новое сообщение с parent_uuid.
 * Pi stateless и каждый раз передаёт весь транскрипт. Этот модуль держит мост:
 *
 *   - новый ход пользователя  -> POST /messages {role:"user"}  (parent = прошлый assistant)
 *   - результаты инструментов -> POST /messages {role:"tool"}, сгруппированные по
 *     сообщению-владельцу вызова: один запрос не может ссылаться на два разных
 *     родителя, поэтому лишние группы уходят с no_generate=true
 *   - system prompt Pi вкладывается в первое user-сообщение диалога
 *   - при расхождении истории (rewind, ветка, компактизация Pi) диалог пересоздаётся
 *
 * Отладка: ONEC_DEBUG=0 выключает лог; по умолчанию запросы, пакеты и решения
 * пишутся в onec-debug.log рядом с этим файлом.
 */

import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import type {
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
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// =============================================================================
// Конфигурация
// =============================================================================

const API_ROOT = "https://code.1c.ai/public/v1";

/**
 * Реальный предел контекста сервер сообщает в каждом финальном пакете
 * (details.max_context_length); 384000 — наблюдаемое значение для тарифа.
 * Занижать его нельзя: Pi начнёт компактить сессию раньше времени.
 */
const CONTEXT_WINDOW = Number(process.env.ONEC_CONTEXT_WINDOW ?? 384_000);
const MAX_TOKENS = Number(process.env.ONEC_MAX_TOKENS ?? 8_192);

/**
 * Публичный API ограничивает частоту: на всплеск запросов приходит 429
 * («Rate limit exceeded ... Try again in N seconds»), иногда не HTTP-кодом, а
 * пакетом внутри потока. Ход длится минуты и состоит из нескольких запросов,
 * поэтому такие ответы повторяются с паузой, а не роняют сессию.
 *
 * ONEC_RETRY_ATTEMPTS      — сколько всего попыток на один запрос (по умолчанию 6)
 * ONEC_RETRY_BASE_DELAY_MS — первая пауза, дальше удваивается (2000)
 * ONEC_RETRY_MAX_DELAY_MS  — потолок одной паузы (120000)
 */
const RETRY_MAX_ATTEMPTS = Math.max(1, Number(process.env.ONEC_RETRY_ATTEMPTS ?? 6));
const RETRY_BASE_DELAY_MS = Math.max(0, Number(process.env.ONEC_RETRY_BASE_DELAY_MS ?? 2_000));
const RETRY_MAX_DELAY_MS = Math.max(RETRY_BASE_DELAY_MS, Number(process.env.ONEC_RETRY_MAX_DELAY_MS ?? 120_000));

type AnyRecord = Record<string, any>;

/** Минимальная форма объявления инструмента, которую понимает публичный API. */
type ToolLike = { name: string; description: string; parameters: unknown };

// =============================================================================
// Отладочный лог
// =============================================================================

function moduleDir(): string {
	try {
		return dirname(fileURLToPath(import.meta.url));
	} catch {
		return process.cwd();
	}
}

const DEBUG_LOG = join(moduleDir(), "onec-debug.log");
const DEBUG_ENABLED = process.env.ONEC_DEBUG !== "0";

function debugLog(event: string, data: unknown): void {
	if (!DEBUG_ENABLED) return;
	try {
		if (statSync(DEBUG_LOG).size > 4_000_000) writeFileSync(DEBUG_LOG, "");
	} catch {
		// файла ещё нет — не страшно
	}
	try {
		const line = JSON.stringify({ time: new Date().toISOString(), event, data });
		appendFileSync(DEBUG_LOG, `${line}\n`);
	} catch {
		// логирование не должно ломать запрос
	}
}

// =============================================================================
// Мост состояния
// =============================================================================

interface Bridge {
	conversation: string;
	lastAssistant: string | null;
	/** Сколько user-сообщений уже лежит в серверном диалоге. */
	userTurns: number;
	systemPrompt: string;
	/** tool_call_id -> uuid assistant-сообщения, запросившего этот вызов. */
	toolParents: Map<string, string>;
}

let bridge: Bridge | null = null;

/** Диагностика 402: какой ключ ушёл в запрос и откуда он взялся (без полного значения). */
let keyInfo = "";

function describeKey(apiKey: string, source: string): string {
	return `${apiKey.slice(0, 6)}… (${apiKey.length} симв., источник: ${source})`;
}

/** ctx последней сессии — нужен, чтобы писать в подвал Pi. */
let uiCtx: { ui?: { setStatus?: (key: string, text: string | undefined) => void } } | null = null;
let budgetTimer: ReturnType<typeof setInterval> | null = null;
/** Готовая строка лимитов: `1C H12% W34%`. */
let budgetStatus: string | null = null;
/** Свой подвал установлен — тогда статус рисуем в нём, а не отдельной строкой. */
let footerInstalled = false;
let footerTui: { requestRender?: () => void } | null = null;
/** Реплики пользователя, из которых собирается название диалога. */
const namePhrases: string[] = [];
/** Имя, которое поставили мы сами: только его разрешено перезаписывать. */
let autoSessionName: string | null = null;
/** Название зафиксировано по первым двум репликам. */
let autoNameDone = false;

/**
 * Ключ из локального файла secrets.local.ts (он в .gitignore и в поставку не входит).
 * Файла может не быть — например, при установке пакета из git: тогда ключ берётся
 * только из окружения. Спецификатор в переменной, чтобы не требовать файл на этапе tsc.
 */
async function loadLocalKey(): Promise<{ apiKey: string; source: string } | null> {
	try {
		const specifier = "./secrets.local.ts";
		const local = (await import(specifier)) as { ONEC_API_KEY?: unknown };
		const apiKey = typeof local.ONEC_API_KEY === "string" ? local.ONEC_API_KEY.trim() : "";
		return apiKey ? { apiKey, source: "secrets.local.ts" } : null;
	} catch {
		return null;
	}
}

async function resolveKey(): Promise<{ apiKey: string; source: string }> {
	const envKey = process.env.ONEC_API_KEY?.trim();
	if (envKey) return { apiKey: envKey, source: "env ONEC_API_KEY" };
	const local = await loadLocalKey();
	if (local) return local;
	return { apiKey: "", source: "ключ не задан" };
}

/** Лимиты публичного API: скользящее 5-часовое окно и неделя, в процентах. */
async function refreshBudget(apiKey: string): Promise<void> {
	try {
		const response = await fetch(`${API_ROOT}/budget`, { headers: headers(apiKey) });
		if (!response.ok) return;
		const data = (await response.json()) as AnyRecord;
		const limits = (data.limits ?? {}) as AnyRecord;
		const pct = (value: unknown): number => (typeof value === "number" ? Math.round(value) : 0);
		const five = pct((limits.sliding_5h as AnyRecord | undefined)?.used_percent);
		const week = pct((limits.weekly as AnyRecord | undefined)?.used_percent);
		budgetStatus = `1C H${five}% W${week}%`;
		if (footerInstalled) footerTui?.requestRender?.();
		else uiCtx?.ui?.setStatus?.("onec-budget", budgetStatus);
		debugLog("budget", { five, week });
	} catch {
		// статус — не критичная часть работы
	}
}

function formatTokens(value: number): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
	if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
	return `${value}`;
}

// =============================================================================
// Автоназвание диалога: суть из первых двух реплик пользователя
// =============================================================================

const NAME_STOP_WORDS = new Set(
	`а без бы был была были быть в вам вас весь во вот все всего вы где да даже для до его ее если есть ещё еще же за здесь и из или им их к как какая какие какой когда кто ли мне может можно мы на надо наш не него нее нет ни них но ну нужно о об однако он она они оно от по под при с со так также там те тем то того тоже той только том ты у уже хотя чего чем что чтобы чуть эта эти это я
	расскажи подскажи помоги сделай давай можешь хочу хотелось пожалуйста объясни покажи напиши дай нужен нужна нужны сейчас про над через
	the a an to of and or for how what please can you i me my is it in on with`.split(/\s+/),
);

/** Название из реплик: убираем код, ссылки, пути и служебные слова, берём суть. */
function makeSessionName(phrases: string[]): string {
	const text = phrases
		.join(" ")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`]*`/g, " ")
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[A-Za-z]:\\\S+/g, " ")
		.replace(/[^\p{L}\p{N}\s:_.-]/gu, " ");
	const words: string[] = [];
	for (const raw of text.split(/\s+/)) {
		const word = raw.replace(/^[.:_-]+|[.:_-]+$/g, "");
		if (word.length < 2 || NAME_STOP_WORDS.has(word.toLowerCase())) continue;
		words.push(word);
		if (words.length >= 6) break;
	}
	if (!words.length) return "";
	const name = words.join(" ").slice(0, 60).trim();
	return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Свой подвал: лимиты в одной строке с заполнением контекста.
 * Встроенный подвал Pi дополнить нельзя — он заменяется целиком,
 * поэтому cwd, ветку, контекст и модель рисуем сами.
 */
function installFooter(ctx: AnyRecord): void {
	const ui = ctx?.ui;
	if (!ui?.setFooter) return;
	try {
		ui.setFooter((tui: AnyRecord, theme: AnyRecord, footerData: AnyRecord) => {
			footerTui = tui;
			footerInstalled = true;
			const unsubscribe = footerData.onBranchChange?.(() => tui.requestRender?.());
			return {
				dispose: unsubscribe,
				invalidate() {},
				render(width: number): string[] {
					const branch = footerData.getGitBranch?.();
					const sessionName = ctx.sessionManager?.getSessionName?.();
					const headParts = [`${process.cwd()}${branch ? ` (${branch})` : ""}`];
					if (sessionName) headParts.push(sessionName);
					const head = theme.fg("dim", headParts.join(" • "));

					const usage = ctx.getContextUsage?.() as
						| { tokens: number | null; percent: number | null; contextWindow: number }
						| undefined;
					const parts: string[] = [];
					if (budgetStatus) parts.push(budgetStatus);
					if (usage && typeof usage.tokens === "number" && typeof usage.percent === "number") {
						parts.push(
							`↑${formatTokens(usage.tokens)} ${usage.percent.toFixed(1)}%/${formatTokens(usage.contextWindow)} (auto)`,
						);
					}
					const left = theme.fg("dim", parts.join(" • "));

					const modelId = ctx.model?.id ?? "no-model";
					const level = ctx.thinkingLevel ?? ctx.getThinkingLevel?.();
					const right = theme.fg("dim", level ? `${modelId} • ${level}` : modelId);

					const pad = " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right)));
					return [truncateToWidth(head, width), truncateToWidth(left + pad + right, width)];
				},
			};
		});
	} catch (error) {
		footerInstalled = false;
		debugLog("footer_failed", { message: error instanceof Error ? error.message : String(error) });
	}
}

interface Turn {
	bridge: Bridge;
	/** Диалог создан прямо сейчас — system prompt надо вложить в первое сообщение. */
	fresh: boolean;
	/** Запросы по порядку; генерацию запускает только последний. */
	bodies: AnyRecord[];
	/** Запасное тело, если сервер не признает tool_call_id: результаты текстом. */
	fallbackBody?: AnyRecord;
	userCount: number;
}

type ToolResultLike = { toolCallId?: string; content?: unknown; isError?: boolean };

// =============================================================================
// Вспомогательное
// =============================================================================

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

function headers(apiKey: string, extra?: Record<string, string>): Record<string, string> {
	return {
		Authorization: `Bearer ${apiKey}`,
		"Content-Type": "application/json",
		...(extra ?? {}),
	};
}

/** Текст из Pi-контента (строка или массив блоков). Картинки API не принимает. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (part && typeof part === "object" && "type" in part) {
			const block = part as { type: string; text?: string };
			if (block.type === "text") parts.push(block.text ?? "");
			else if (block.type === "image") parts.push("[изображение не передаётся в API 1С]");
		}
	}
	return parts.join("\n");
}

function lastUserIndex(messages: readonly { role: string }[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") return i;
	}
	return -1;
}

function toClientTool(tool: ToolLike): AnyRecord {
	return {
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters ?? { type: "object", properties: {} })),
	};
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/** Аргументы инструмента приходят то строкой JSON, то уже готовым объектом. */
function parseArguments(raw: unknown): { args: AnyRecord; error?: string } {
	if (raw === undefined || raw === null || raw === "") return { args: {} };
	if (typeof raw === "object") return { args: raw as AnyRecord };
	if (typeof raw !== "string") return { args: {} };
	try {
		const parsed = JSON.parse(raw);
		return { args: typeof parsed === "object" && parsed !== null ? parsed : {} };
	} catch {
		return { args: {}, error: `Невалидный JSON аргументов инструмента: ${raw.slice(0, 500)}` };
	}
}

function renderToolResults(results: readonly ToolResultLike[]): string {
	return results
		.map((result) => `- ${result.toolCallId ?? "?"}: ${textOf(result.content)}`)
		.join("\n");
}

async function httpError(response: Response): Promise<Error> {
	let detail = "";
	let errorType = "";
	try {
		const data = (await response.json()) as AnyRecord;
		errorType = typeof data.error_type === "string" ? data.error_type : "";
		const text = typeof data.error === "string" ? data.error : JSON.stringify(data.error ?? "");
		detail = [errorType, text].filter(Boolean).join(": ");
	} catch {
		detail = await response.text().catch(() => "");
	}

	const hint =
		response.status === 429
			? " (превышена частота запросов: повторы уже исчерпаны, повторите позже)"
			: response.status === 402 && errorType === "no_active_tariff"
			? " (у токена нет активной подписки на публичный API — проверьте тариф в личном кабинете)"
			: response.status === 402
				? " (исчерпан бюджет: 5-часовое окно или недельный лимит)"
				: response.status === 409
					? " (генерация уже идёт)"
					: response.status === 404 && /Tool call/i.test(detail)
						? " (результат инструмента не совпал с вызовом ассистента)"
						: "";

	const requestId = response.headers.get("x-request-id") ?? response.headers.get("x-trace-id") ?? "";
	const tail = [
		response.status === 402 && keyInfo ? `[ключ ${keyInfo}]` : "",
		requestId ? `[request-id ${requestId}]` : "",
	]
		.filter(Boolean)
		.join(" ");

	return new Error(`1С API ${response.status}${hint} ${detail} ${tail}`.trim());
}

/** Коды, которые имеет смысл повторить: лимит частоты и временные сбои шлюза. */
function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/** Признак ограничения частоты — в типе ошибки или в её тексте. */
function isRateLimitError(type: string, text: string): boolean {
	return /rate[\s_-]?limit|too many requests/i.test(type) || /rate[\s_-]?limit|too many requests/i.test(text);
}

/**
 * Пауза перед повтором. Приоритет: Retry-After (секунды или HTTP-дата), затем
 * подсказка сервера «Try again in N seconds», затем экспоненциальный откат.
 * Всё ограничено потолком: один ответ не должен усыпить ход на часы.
 */
function retryHintMs(response?: Response, text = ""): number | null {
	const header = response?.headers.get("retry-after")?.trim();
	if (header) {
		const seconds = Number(header);
		if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
		const date = Date.parse(header);
		if (Number.isFinite(date)) return Math.max(0, date - Date.now());
	}
	const match = /try again in\s+([\d.]+)\s*(ms|milliseconds?|seconds?|s)\b/i.exec(text);
	if (match) {
		const value = Number(match[1]);
		if (Number.isFinite(value)) return /^m/i.test(match[2]) ? value : value * 1000;
	}
	return null;
}

function retryDelayMs(attempt: number, response?: Response, text = ""): number {
	const backoff = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
	const delay = retryHintMs(response, text) ?? backoff;
	return Math.min(RETRY_MAX_DELAY_MS, Math.max(250, delay));
}

/** Ожидание, прерываемое отменой: Esc в Pi не должен ждать паузу до конца. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Запрос отменён"));
			return;
		}
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			cleanup();
			reject(new Error("Запрос отменён"));
		};
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Ошибка ограничения частоты, пришедшая пакетом внутри потока. */
class RateLimitFailure extends Error {
	constructor(
		message: string,
		readonly hint: string,
	) {
		super(message);
		this.name = "RateLimitFailure";
	}
}

/**
 * fetch с повторами на 429/5xx. Тело ответа читается копией, поэтому
 * вызывающий код получает исходный Response и разбирает ошибку как раньше.
 */
async function fetchWithRetry(url: string, init: RequestInit, what: string): Promise<Response> {
	for (let attempt = 1; ; attempt++) {
		const response = await fetch(url, init);
		if (response.ok || !isRetryableStatus(response.status)) return response;
		if (attempt >= RETRY_MAX_ATTEMPTS) return response;

		const text = await response.clone().text().catch(() => "");
		const delay = retryDelayMs(attempt, response, text);
		debugLog("retry", { what, status: response.status, attempt, delay, body: text.slice(0, 200) });
		await sleepAbortable(delay, init.signal ?? undefined);
	}
}

async function createConversation(apiKey: string, signal?: AbortSignal): Promise<string> {
	const response = await fetchWithRetry(`${API_ROOT}/conversations`, {
		method: "POST",
		headers: headers(apiKey),
		body: JSON.stringify({
			ui_language: "ru",
			programming_language: "1c",
			script_language: "ru",
			title: null,
		}),
		signal,
	}, "conversations");
	if (!response.ok) throw await httpError(response);
	const data = (await response.json()) as AnyRecord;
	if (typeof data.uuid !== "string") throw new Error("1С API не вернул uuid диалога");
	debugLog("conversation_created", { uuid: data.uuid });
	return data.uuid;
}

async function sendMessage(
	apiKey: string,
	conversation: string,
	body: AnyRecord,
	model: Model,
	options?: SimpleStreamOptions,
): Promise<Response> {
	const payload = (await options?.onPayload?.(body, model)) ?? body;
	debugLog("request", {
		conversation,
		role: body.role,
		parent_uuid: body.parent_uuid,
		no_generate: body.no_generate,
		toolCallIds: Array.isArray(body.content)
			? body.content.map((item: AnyRecord) => item.tool_call_id)
			: undefined,
		tools: Array.isArray(body.tools) ? body.tools.map((tool: AnyRecord) => tool.name) : undefined,
		contentLength: typeof body.content === "string" ? body.content.length : undefined,
	});

	const response = await fetchWithRetry(
		`${API_ROOT}/conversations/${conversation}/messages`,
		{
			method: "POST",
			headers: headers(apiKey, { Accept: "text/event-stream", ...(options?.headers ?? {}) }),
			body: JSON.stringify(payload),
			signal: options?.signal,
		},
		"messages",
	);
	await options?.onResponse?.(
		{ status: response.status, headers: Object.fromEntries(response.headers) },
		model,
	);
	debugLog("response", { status: response.status, requestId: response.headers.get("x-request-id") });
	return response;
}

/** Читает и выбрасывает поток (нужен для запросов с no_generate). */
async function drain(response: Response): Promise<void> {
	try {
		for await (const packet of readPackets(response)) {
			if (packet.error) debugLog("drain_error", packet);
		}
	} catch (error) {
		debugLog("drain_failed", { message: error instanceof Error ? error.message : String(error) });
	}
}

/**
 * Приводит серверный диалог в соответствие с транскриптом Pi и собирает запросы.
 * Пересоздаёт диалог, если Pi отмотал историю, сменил system prompt или начал ветку.
 */
async function prepareTurn(
	apiKey: string,
	context: TranscriptContext,
	systemPrompt: string,
	tools: readonly ToolLike[],
	signal?: AbortSignal,
): Promise<Turn> {
	const messages = context.messages.filter((m) => m.role !== "system");
	const userIndex = lastUserIndex(messages);
	if (userIndex < 0) throw new Error("В транскрипте нет ни одного user-сообщения");

	const userCount = messages.filter((m) => m.role === "user").length;
	const toolResults = messages.slice(userIndex + 1).filter((m) => m.role === "toolResult") as ToolResultLike[];
	const isToolTurn = toolResults.length > 0;
	const userText = textOf((messages[userIndex] as { content: unknown }).content);

	const expectedUsers = bridge ? (isToolTurn ? bridge.userTurns : bridge.userTurns + 1) : userCount;
	const systemChanged = bridge !== null && bridge.systemPrompt !== systemPrompt;

	let fresh = false;
	if (!bridge || userCount !== expectedUsers || systemChanged) {
		const conversation = await createConversation(apiKey, signal);
		bridge = {
			conversation,
			lastAssistant: null,
			userTurns: 0,
			systemPrompt,
			toolParents: new Map<string, string>(),
		};
		fresh = true;
		debugLog("bridge_reset", { userCount, expectedUsers, systemChanged });
	}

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

			return { bridge: state, fresh, userCount, bodies, fallbackBody: fallback };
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
	return { bridge: state, fresh, userCount, bodies: [body] };
}

/** Резервный источник расхода: размер контекста диалога. */
async function applyContextUsage(
	apiKey: string,
	conversation: string,
	message: AssistantMessage,
): Promise<void> {
	try {
		const response = await fetch(`${API_ROOT}/conversations/${conversation}/context_tokens`, {
			headers: headers(apiKey),
		});
		if (!response.ok) return;
		const data = (await response.json()) as AnyRecord;
		if (typeof data.token_count === "number") {
			message.usage.input = data.token_count;
			message.usage.totalTokens = data.token_count;
		}
	} catch {
		// расход — не критичная часть ответа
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

/** Разбор SSE-потока публичного API. */
async function* readPackets(response: Response): AsyncGenerator<AnyRecord> {
	const body = response.body;
	if (!body) throw new Error("1С API вернул пустой поток");
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
			let separator = buffer.indexOf("\n\n");
			while (separator >= 0) {
				const chunk = buffer.slice(0, separator);
				buffer = buffer.slice(separator + 2);
				const data = chunk
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trim())
					.join("");
				if (data) yield JSON.parse(data) as AnyRecord;
				separator = buffer.indexOf("\n\n");
			}
		}
	} finally {
		reader.releaseLock();
	}
}

// =============================================================================
// streamSimple
// =============================================================================

export function streamOneC(
	model: Model,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();

	(async () => {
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

		try {
			const resolved = await resolveKey();
			const apiKey = options?.apiKey ?? resolved.apiKey;
			if (!apiKey) {
				throw new Error(
					"Нет ключа доступа 1С. Задайте переменную окружения ONEC_API_KEY " +
						"или положите ключ в secrets.local.ts рядом с index.ts.",
				);
			}
			keyInfo = describeKey(apiKey, options?.apiKey ? "--api-key" : resolved.source);

			const systemPrompt = getCurrentSystemPrompt(context.messages);
			const tools = getCurrentTools(context.messages);
			const turn = await prepareTurn(apiKey, context, systemPrompt, tools, options?.signal);

			// --- отправка: пачки tool-результатов + генерация на последнем ---------
			let response: Response | null = null;
			// Последнее отправленное тело: по нему повторяется запрос, если
			// ограничитель частоты сработает уже внутри потока.
			let sentBody: AnyRecord | null = null;
			for (let index = 0; index < turn.bodies.length; index++) {
				const isLast = index === turn.bodies.length - 1;
				sentBody = turn.bodies[index];
				const attempt = await sendMessage(
					apiKey,
					turn.bridge.conversation,
					turn.bodies[index],
					model,
					options,
				);

				if (attempt.ok) {
					if (isLast) response = attempt;
					else await drain(attempt);
					continue;
				}

				const error = await httpError(attempt);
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
				response = await sendMessage(
					apiKey,
					turn.bridge.conversation,
					turn.fallbackBody,
					model,
					options,
				);
				if (!response.ok) throw await httpError(response);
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
							if (packet.error && emitted === 0 && round < RETRY_MAX_ATTEMPTS) {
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
						if (!(error instanceof RateLimitFailure) || round >= RETRY_MAX_ATTEMPTS) throw error;
						if (!sentBody) throw error;
						const delay = retryDelayMs(round, undefined, error.hint);
						debugLog("stream_retry", { round, delay, reason: error.message });
						await sleepAbortable(delay, options?.signal);
						const retried = await sendMessage(apiKey, turn.bridge.conversation, sentBody, model, options);
						if (!retried.ok) throw await httpError(retried);
						response = retried;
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
					if (typeof limit === "number" && limit !== CONTEXT_WINDOW) {
						debugLog("context_limit", { server: limit, declared: CONTEXT_WINDOW });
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
					if (typeof call.function?.name === "string" && call.function.name) {
						block.name = call.function.name;
					}
					const fragment = call.function?.arguments;
					if (typeof fragment === "string" && fragment) {
						toolArguments.set(serverIndex, (toolArguments.get(serverIndex) ?? "") + fragment);
						stream.push({ type: "toolcall_delta", contentIndex, delta: fragment, partial: message });
					}
				}
			}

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
				block.arguments = parsed.args;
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
					const parsed = parseArguments(call.function?.arguments);
					const toolCall: ToolCall = {
						type: "toolCall",
						id: typeof call.id === "string" ? call.id : "",
						name: typeof call.function?.name === "string" ? call.function.name : "",
						arguments: parsed.args,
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
				turn.bridge.lastAssistant = finalUuid;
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
			});
			if (!turn.bridge.lastAssistant) {
				throw new Error("1С API не вернул uuid сообщения ассистента");
			}
			turn.bridge.userTurns = turn.userCount;

			if (!usageFromPacket) {
				await applyContextUsage(apiKey, turn.bridge.conversation, message);
			}

			stream.push({
				type: "done",
				reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
				message,
			});

			void refreshBudget(apiKey);
		} catch (error) {
			const aborted = isAbort(error, options?.signal);
			message.stopReason = aborted ? "aborted" : "error";
			message.errorMessage = aborted
				? "Запрос прерван"
				: error instanceof Error
					? error.message
					: String(error);
			debugLog("error", { message: message.errorMessage });
			stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
		} finally {
			stream.end();
		}
	})();

	return stream;
}

// =============================================================================
// Регистрация провайдера
// =============================================================================

export default function (pi: ExtensionAPI) {
	// Лимиты публичного API в подвале: обновляем на старте сессии и раз в 5 минут.
	pi.on("session_start", async (_event, ctx) => {
		uiCtx = ctx as unknown as typeof uiCtx;
		installFooter(ctx as unknown as AnyRecord);
		const { apiKey } = await resolveKey();
		if (!apiKey) return;
		await refreshBudget(apiKey);
		if (budgetTimer) return;
		budgetTimer = setInterval(() => void refreshBudget(apiKey), 300_000);
		(budgetTimer as unknown as { unref?: () => void }).unref?.();
	});

	// Название диалога меняется по ходу (/name, авто-заголовок) — перерисовываем подвал.
	pi.on("session_info_changed", () => footerTui?.requestRender?.());

	// Автоназвание диалога: суть из первых двух реплик, имя заданное вручную не трогаем.
	pi.on("input", (event) => {
		if (autoNameDone || event.source === "extension") return;
		const text = event.text?.trim();
		if (!text || text.startsWith("/")) return;
		namePhrases.push(text);
		if (namePhrases.length > 2) {
			autoNameDone = true;
			return;
		}
		const current = pi.getSessionName();
		if (current !== undefined && current !== autoSessionName) {
			autoNameDone = true;
			return;
		}
		const name = makeSessionName(namePhrases);
		if (!name || name === current) return;
		pi.setSessionName(name);
		autoSessionName = name;
		if (namePhrases.length >= 2) autoNameDone = true;
	});

	pi.registerProvider("onec", {
		name: "1С:Напарник (публичный API)",
		baseUrl: "https://code.1c.ai",
		// Значение здесь — только маркер «провайдер настроен»: без него Pi считает
		// провайдер неконфигурированным и прячет модели. Настоящий ключ резолвится
		// в streamSimple: --api-key → ONEC_API_KEY → secrets.local.ts.
		apiKey: process.env.ONEC_API_KEY?.trim() || "onec-public-api",
		api: "onec-public-v1",
		models: [
			{
				id: "naparnik",
				name: "Напарник",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: CONTEXT_WINDOW,
				maxTokens: MAX_TOKENS,
			},
		],
		streamSimple: streamOneC,
	});
}
