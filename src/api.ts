/**
 * HTTP-слой публичного API 1С: заголовки, ошибки, диалоги, сообщения, поток.
 *
 * Все запросы идут через fetchWithRetry, поэтому 429/5xx и сетевые сбои
 * повторяются с паузой. Количество попыток возвращается наружу: повтор
 * POST /messages может означать, что сервер принял сообщение дважды.
 */

import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";

import type { AnyRecord } from "./bridge.ts";
import { API_ROOT, config } from "./config.ts";
import { debugLog } from "./log.ts";
import { fetchWithRetry } from "./retry.ts";

export function headers(apiKey: string, extra?: Record<string, string>): Record<string, string> {
	return {
		"Content-Type": "application/json",
		Authorization: `Bearer ${apiKey}`,
		...extra,
	};
}

function errorText(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

/** Разбирает тело ошибки API в понятный текст, сохраняя HTTP-код и тип. */
export async function httpError(response: Response): Promise<Error> {
	const status = response.status;
	let text = "";
	try {
		text = await response.text();
	} catch {
		text = "";
	}
	let detail = text.trim();
	let type = "";
	try {
		const parsed = JSON.parse(text) as AnyRecord;
		const error = parsed.error;
		if (error && typeof error === "object") {
			const nested = error as AnyRecord;
			type = typeof nested.type === "string" ? nested.type : "";
			detail = typeof nested.message === "string" ? nested.message : errorText(error);
		} else if (typeof error === "string") {
			type = typeof parsed.error_type === "string" ? parsed.error_type : "";
			detail = error;
		} else if (typeof parsed.message === "string") {
			detail = parsed.message;
		}
	} catch {
		// тело не JSON — оставляем как есть
	}

	const label = type || (status === 402 ? "budget_exceeded" : status === 401 ? "unauthorized" : "http_error");
	const hint =
		status === 402
			? "\nЛимит бюджета 1С исчерпан. Текущий расход: GET /public/v1/budget."
			: status === 401 || status === 403
				? "\nПроверьте ключ доступа (ONEC_API_KEY или /login)."
				: "";
	return Object.assign(new Error(`1С API ${label} (HTTP ${status}): ${detail || response.statusText}${hint}`), {
		status,
		errorType: label,
	});
}

export interface SendResult {
	response: Response;
	attempts: number;
}

export async function createConversation(apiKey: string, signal?: AbortSignal): Promise<string> {
	const { response } = await fetchWithRetry(
		`${API_ROOT}/conversations`,
		{
			method: "POST",
			headers: headers(apiKey),
			body: JSON.stringify({
				ui_language: config.uiLanguage,
				programming_language: config.programmingLanguage,
				script_language: config.scriptLanguage,
				title: null,
			}),
			signal,
		},
		{ what: "conversations", retry: config.retry, signal },
	);
	if (!response.ok) throw await httpError(response);
	const data = (await response.json()) as AnyRecord;
	if (typeof data.uuid !== "string") throw new Error("1С API не вернул uuid диалога");
	debugLog("conversation_created", { uuid: data.uuid });
	return data.uuid;
}

export async function sendMessage(
	apiKey: string,
	conversation: string,
	body: AnyRecord,
	model: Model<Api>,
	options?: SimpleStreamOptions,
): Promise<SendResult> {
	const payload = (await options?.onPayload?.(body, model)) ?? body;
	debugLog("request", {
		conversation,
		role: body.role,
		parent_uuid: body.parent_uuid,
		no_generate: body.no_generate,
		toolCallIds: Array.isArray(body.content)
			? (body.content as AnyRecord[]).map((item) => item.tool_call_id)
			: undefined,
		tools: Array.isArray(body.tools) ? (body.tools as AnyRecord[]).map((tool) => tool.name) : undefined,
		contentLength: typeof body.content === "string" ? body.content.length : undefined,
	});

	const { response, attempts } = await fetchWithRetry(
		`${API_ROOT}/conversations/${conversation}/messages`,
		{
			method: "POST",
			headers: headers(apiKey, { Accept: "text/event-stream", ...(options?.headers ?? {}) }),
			body: JSON.stringify(payload),
			signal: options?.signal,
		},
		{ what: "messages", retry: config.retry, signal: options?.signal },
	);
	await options?.onResponse?.(
		{ status: response.status, headers: Object.fromEntries(response.headers) },
		model,
	);
	debugLog("response", {
		status: response.status,
		attempts,
		requestId: response.headers.get("x-request-id"),
	});
	return { response, attempts };
}

/** Разбор SSE-потока публичного API. */
export async function* readPackets(response: Response): AsyncGenerator<AnyRecord> {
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
		await reader.cancel().catch(() => {});
	}
}

/** Читает и выбрасывает поток (нужен для запросов с no_generate). */
export async function drain(response: Response, signal?: AbortSignal): Promise<void> {
	try {
		for await (const packet of readPackets(response)) {
			if (signal?.aborted) break;
			if (packet.error) debugLog("drain_error", packet);
		}
	} catch (error) {
		debugLog("drain_failed", { message: error instanceof Error ? error.message : String(error) });
	}
}

/** Лимиты публичного API: скользящее 5-часовое окно и неделя, в процентах. */
export interface Budget {
	five: number;
	week: number;
}

export async function fetchBudget(apiKey: string): Promise<Budget | null> {
	try {
		const response = await fetch(`${API_ROOT}/budget`, { headers: headers(apiKey) });
		if (!response.ok) return null;
		const data = (await response.json()) as AnyRecord;
		const limits = (data.limits ?? {}) as AnyRecord;
		const pct = (value: unknown): number => (typeof value === "number" ? Math.round(value) : 0);
		return {
			five: pct((limits.sliding_5h as AnyRecord | undefined)?.used_percent),
			week: pct((limits.weekly as AnyRecord | undefined)?.used_percent),
		};
	} catch {
		return null;
	}
}

/** Резервный источник расхода: размер контекста диалога. */
export async function fetchContextTokens(apiKey: string, conversation: string): Promise<number | null> {
	try {
		const response = await fetch(`${API_ROOT}/conversations/${conversation}/context_tokens`, {
			headers: headers(apiKey),
		});
		if (!response.ok) return null;
		const data = (await response.json()) as AnyRecord;
		return typeof data.token_count === "number" ? data.token_count : null;
	} catch {
		return null;
	}
}
