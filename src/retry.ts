/**
 * Повторы и таймауты.
 *
 * Публичный API ограничивает частоту: на всплеск приходит 429 («Rate limit
 * exceeded ... Try again in N seconds»), иногда не HTTP-кодом, а пакетом
 * внутри потока. Здесь собрано всё, что относится к ожиданию и повторам:
 * распознавание, пауза с разбросом, ожидание с отменой, fetch с повторами
 * (включая сетевые сбои, а не только HTTP-статусы).
 */

import type { RetryConfig } from "./config.ts";
import { debugLog } from "./log.ts";

/** Коды, которые имеет смысл повторить: лимит частоты и временные сбои шлюза. */
export function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/** Признак ограничения частоты — в типе ошибки или в её тексте. */
export function isRateLimitError(type: string, text: string): boolean {
	const pattern = /rate[\s_-]?limit|too many requests/i;
	return pattern.test(type) || pattern.test(text);
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	const name = (error as { name?: string } | null)?.name;
	if (name === "AbortError") return true;
	const message = error instanceof Error ? error.message : String(error ?? "");
	return /aborted|cancell?ed|отмен/i.test(message);
}

interface HeadersLike {
	headers?: { get(name: string): string | null } | undefined;
}

/**
 * Пауза перед повтором. Приоритет: Retry-After (секунды или HTTP-дата), затем
 * подсказка сервера «Try again in N seconds», затем экспоненциальный откат.
 */
export function retryHintMs(response?: HeadersLike | null, text = ""): number | null {
	const header = response?.headers?.get("retry-after")?.trim();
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

/**
 * Задержка перед повтором. Подсказка сервера используется как есть, а
 * собственный экспоненциальный откат разбрасывается на ±jitter, чтобы
 * клиенты не били синхронно после общего лимита.
 */
export function retryDelayMs(
	attempt: number,
	retry: RetryConfig,
	response?: HeadersLike | null,
	text = "",
	random: () => number = Math.random,
): number {
	const hinted = retryHintMs(response, text);
	if (hinted !== null) return Math.min(retry.maxDelayMs, Math.max(250, hinted));
	const backoff = retry.baseDelayMs * 2 ** (attempt - 1);
	const spread = backoff * retry.jitter * (2 * random() - 1);
	return Math.min(retry.maxDelayMs, Math.max(250, backoff + spread));
}

/** Ожидание, прерываемое отменой: Esc в Pi не должен ждать паузу до конца. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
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
export class RateLimitFailure extends Error {
	constructor(
		message: string,
		readonly hint: string,
	) {
		super(message);
		this.name = "RateLimitFailure";
	}
}

export interface FetchRetryOptions {
	/** Метка операции для лога: conversations, messages. */
	what: string;
	retry: RetryConfig;
	signal?: AbortSignal;
	/** Вызывается перед каждым повтором (номер следующей попытки). */
	onRetry?: (nextAttempt: number) => void;
}

export interface FetchResult {
	response: Response;
	/** Сколько попыток реально потребовалось. */
	attempts: number;
}

/**
 * fetch с повторами на сетевых сбоях и на 429/5xx. Тело ответа читается копией,
 * поэтому вызывающий код получает исходный Response и разбирает ошибку как раньше.
 */
export async function fetchWithRetry(
	url: string,
	init: RequestInit,
	options: FetchRetryOptions,
): Promise<FetchResult> {
	const { retry, signal, what } = options;
	for (let attempt = 1; ; attempt++) {
		let response: Response;
		try {
			response = await fetch(url, init);
		} catch (error) {
			if (isAbortError(error, signal) || attempt >= retry.attempts) throw error;
			const delay = retryDelayMs(attempt, retry);
			debugLog("retry_network", {
				what,
				attempt,
				delay,
				message: error instanceof Error ? error.message : String(error),
			});
			await sleepAbortable(delay, signal);
			options.onRetry?.(attempt + 1);
			continue;
		}

		if (response.ok || !isRetryableStatus(response.status)) return { response, attempts: attempt };
		if (attempt >= retry.attempts) return { response, attempts: attempt };

		const text = await response.clone().text().catch(() => "");
		const delay = retryDelayMs(attempt, retry, response, text);
		debugLog("retry", { what, status: response.status, attempt, delay, body: text.slice(0, 200) });
		await sleepAbortable(delay, signal);
		options.onRetry?.(attempt + 1);
	}
}
