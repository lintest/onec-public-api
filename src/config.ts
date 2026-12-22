/**
 * Конфигурация провайдера. Всё, что можно переопределить, читается из окружения
 * один раз при загрузке модуля.
 */

import { homedir } from "node:os";
import { join } from "node:path";

export const API_ROOT = "https://code.1c.ai/public/v1";
export const PROVIDER_ID = "onec";
export const PROVIDER_NAME = "1С:Напарник (публичный API)";
export const API_ID = "onec-public-v1";
export const MODEL_ID = "naparnik";

function numberFromEnv(name: string, fallback: number, min = 0): number {
	const raw = process.env[name]?.trim();
	if (!raw) return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= min ? value : fallback;
}

function stringFromEnv(name: string, fallback: string): string {
	const raw = process.env[name]?.trim();
	return raw ? raw : fallback;
}

export interface RetryConfig {
	/** Всего попыток на один запрос. */
	attempts: number;
	/** Первая пауза перед повтором, дальше удваивается. */
	baseDelayMs: number;
	/** Потолок одной паузы. */
	maxDelayMs: number;
	/** Доля случайного разброса: 0.2 = ±20 %. */
	jitter: number;
}

const retryBaseDelayMs = numberFromEnv("ONEC_RETRY_BASE_DELAY_MS", 2_000);

export const config = {
	/** Предел контекста, который заявляется Pi. Сервер сообщает фактический. */
	contextWindow: numberFromEnv("ONEC_CONTEXT_WINDOW", 384_000, 1),
	maxTokens: numberFromEnv("ONEC_MAX_TOKENS", 8_192, 1),
	/** Сколько ждать следующего пакета потока, прежде чем считать ход зависшим. */
	idleTimeoutMs: numberFromEnv("ONEC_IDLE_TIMEOUT_MS", 120_000, 1_000),
	uiLanguage: stringFromEnv("ONEC_UI_LANGUAGE", "ru"),
	programmingLanguage: stringFromEnv("ONEC_PROGRAMMING_LANGUAGE", "1c"),
	scriptLanguage: stringFromEnv("ONEC_SCRIPT_LANGUAGE", "ru"),
	retry: {
		attempts: Math.max(1, numberFromEnv("ONEC_RETRY_ATTEMPTS", 6, 1)),
		baseDelayMs: retryBaseDelayMs,
		maxDelayMs: Math.max(retryBaseDelayMs, numberFromEnv("ONEC_RETRY_MAX_DELAY_MS", 120_000)),
		jitter: Math.min(1, numberFromEnv("ONEC_RETRY_JITTER", 0.2)),
	} satisfies RetryConfig,
	/** Подробный лог: ONEC_DEBUG=1. По умолчанию выключен. */
	debug: /^(1|true|yes|on)$/i.test(process.env.ONEC_DEBUG ?? ""),
	logDir: process.env.ONEC_LOG_DIR?.trim() || join(homedir(), ".pi", "logs"),
	/** Сколько серверных диалогов держим одновременно (по ключу сессии). */
	maxBridges: Math.max(1, numberFromEnv("ONEC_MAX_BRIDGES", 8, 1)),
};
