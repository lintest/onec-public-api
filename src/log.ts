/**
 * Диагностический лог расширения.
 *
 * Пишется в `~/.pi/logs/onec.log` (переопределяется ONEC_LOG_DIR), а не рядом
 * с пакетом: при установке из git каталог пакета принадлежит Pi. Секреты и
 * тела запросов маскируются и усекаются, файл ротируется на 4 МБ с одним
 * архивом. Всё логирование — best effort, ошибки записи глушатся.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

import { config } from "./config.ts";

const MAX_LOG_BYTES = 4_000_000;
const MAX_STRING_LENGTH = 4_000;
const SECRET_KEYS = /^(authorization|api[-_]?key|key|token|secret|password)$/i;
const secrets = new Set<string>();

/** Значение, которое нельзя печатать даже частично (ключ доступа). */
export function registerSecret(value: string | undefined): void {
	const trimmed = value?.trim();
	if (trimmed && trimmed.length >= 8) secrets.add(trimmed);
}

function truncate(value: string): string {
	let text = value;
	for (const secret of secrets) text = text.split(secret).join("•••");
	return text.length > MAX_STRING_LENGTH ? `${text.slice(0, MAX_STRING_LENGTH)}… (+${text.length - MAX_STRING_LENGTH})` : text;
}

function redact(value: unknown, depth = 0): unknown {
	if (typeof value === "string") return truncate(value);
	if (value === null || typeof value !== "object") return value;
	if (depth > 6) return "…";
	if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
	const result: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		result[key] = SECRET_KEYS.test(key) ? "•••" : redact(item, depth + 1);
	}
	return result;
}

export function logFile(): string {
	return join(config.logDir, "onec.log");
}

function rotateIfNeeded(file: string): void {
	try {
		if (statSync(file).size < MAX_LOG_BYTES) return;
		renameSync(file, `${file}.1`);
	} catch {
		// файла ещё нет — ротировать нечего
	}
}

export function debugLog(event: string, data?: unknown): void {
	if (!config.debug) return;
	try {
		mkdirSync(config.logDir, { recursive: true });
		const file = logFile();
		rotateIfNeeded(file);
		const line = JSON.stringify({ time: new Date().toISOString(), event, data: redact(data) });
		appendFileSync(file, `${line}\n`);
	} catch {
		// логирование не должно ломать запрос
	}
}
