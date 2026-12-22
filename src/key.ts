/**
 * Разрешение ключа доступа.
 *
 * Порядок: явный ключ (--api-key или credential из Pi) → ONEC_API_KEY →
 * secrets.local.ts рядом с index.ts. Локальный файл необязателен: при
 * установке пакета из git его нет, и ключ приходит из окружения или из
 * хранилища Pi.
 */

import { registerSecret } from "./log.ts";

export interface ResolvedKey {
	apiKey: string;
	source: string;
}

/**
 * Ключ из локального файла secrets.local.ts (в .gitignore и в поставку не
 * входит). Спецификатор в переменной, чтобы файл не требовался на этапе tsc.
 */
export async function loadLocalKey(): Promise<ResolvedKey | null> {
	try {
		const specifier = "./../secrets.local.ts";
		const local = (await import(specifier)) as { ONEC_API_KEY?: unknown };
		const apiKey = typeof local.ONEC_API_KEY === "string" ? local.ONEC_API_KEY.trim() : "";
		return apiKey ? { apiKey, source: "secrets.local.ts" } : null;
	} catch {
		return null;
	}
}

export async function resolveKey(explicit?: string): Promise<ResolvedKey> {
	const explicitKey = explicit?.trim();
	if (explicitKey) return { apiKey: explicitKey, source: "переданный ключ" };

	const envKey = process.env.ONEC_API_KEY?.trim();
	if (envKey) return { apiKey: envKey, source: "env ONEC_API_KEY" };

	const local = await loadLocalKey();
	if (local) return local;

	return { apiKey: "", source: "ключ не задан" };
}

/** Описание ключа для диагностики: без префикса, только длина и источник. */
export function describeKey(apiKey: string, source: string): string {
	registerSecret(apiKey);
	return `ключ ${apiKey.length} симв., источник: ${source}`;
}
