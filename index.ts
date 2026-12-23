/**
 * Провайдер «1С:Напарник (публичный API)» для Pi — точка входа расширения.
 *
 * Публичный API 1С (https://code.1c.ai/public-api/) stateful: история диалога
 * живёт на сервере, клиент присылает только новое сообщение с parent_uuid.
 * Pi stateless и каждый раз передаёт весь транскрипт. Мост между ними — в
 * src/bridge.ts, обмен с сервером — в src/stream.ts.
 *
 * Здесь: регистрация провайдера (с авторизацией через Pi), жизненный цикл
 * сессии (подвал, таймер бюджета), автоназвание диалога и команда /onec.
 */

import { createProvider } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { AnyRecord } from "./src/bridge.ts";
import { API_ID, MODEL_ID, PROVIDER_ID, PROVIDER_NAME, config } from "./src/config.ts";
import { loadLocalKey } from "./src/key.ts";
import { debugLog, logFile } from "./src/log.ts";
import {
	bridges,
	currentContextWindow,
	onContextLimit,
	refreshBudget,
	resetBridges,
	streamOneC,
} from "./src/stream.ts";
import { budgetStatus, installFooter, makeSessionName, rerenderFooter, resetUi } from "./src/ui.ts";

/** Модель одна: её определяет сервер, выбирать нечего. */
function buildModels(contextWindow: number): AnyRecord[] {
	return [
		{
			id: MODEL_ID,
			name: "Напарник",
			provider: PROVIDER_ID,
			api: API_ID,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens: config.maxTokens,
		},
	];
}

/**
 * Регистрирует провайдера. Основной путь — полноценный Provider с api-key
 * авторизацией: ключ хранится в Pi, работает /login. Если конструктор недоступен
 * в текущей версии Pi, откатываемся на декларативную регистрацию.
 */
function registerProvider(pi: ExtensionAPI, contextWindow: number): void {
	const models = buildModels(contextWindow);
	try {
		const provider = createProvider({
			id: PROVIDER_ID,
			name: PROVIDER_NAME,
			baseUrl: "https://code.1c.ai",
			auth: {
				apiKey: {
					name: "1С:Напарник API key",
					async login({ prompt }) {
						const key = await prompt({
							type: "secret",
							message: "Ключ доступа 1С:Напарник (portal.1c.ai → токены)",
						});
						return { type: "api_key" as const, key: key.trim() };
					},
					async resolve({ credential }) {
						const stored = credential?.key?.trim();
						const key = stored || process.env.ONEC_API_KEY?.trim() || (await loadLocalKey())?.apiKey;
						if (!key) return undefined;
						return {
							auth: { apiKey: key },
							source: stored ? "сохранённый ключ" : "ONEC_API_KEY/secrets.local.ts",
						};
					},
				},
			},
			models: models as never,
			api: { stream: streamOneC as never, streamSimple: streamOneC as never },
		});
		pi.registerProvider(provider as never);
		debugLog("provider_registered", { mode: "provider", contextWindow });
	} catch (error) {
		debugLog("provider_fallback", {
			message: error instanceof Error ? error.message : String(error),
		});
		pi.registerProvider(PROVIDER_ID, {
			name: PROVIDER_NAME,
			baseUrl: "https://code.1c.ai",
			// Маркер «провайдер настроен»: настоящий ключ резолвится в streamOneC.
			apiKey: process.env.ONEC_API_KEY?.trim() || "onec-public-api",
			api: API_ID,
			models,
			streamSimple: streamOneC,
		} as never);
	}
}

export default function (pi: ExtensionAPI): void {
	let budgetTimer: ReturnType<typeof setInterval> | null = null;
	const namePhrases: string[] = [];
	let autoSessionName: string | null = null;
	let autoNameDone = false;

	registerProvider(pi, currentContextWindow());

	// Сервер сообщил фактический предел контекста — перерегистрируем провайдера,
	// чтобы Pi считал заполнение контекста по реальному лимиту, а не по ONEC_CONTEXT_WINDOW.
	onContextLimit((limit) => {
		try {
			pi.unregisterProvider(PROVIDER_ID);
			registerProvider(pi, limit);
			debugLog("provider_reregistered", { contextWindow: limit });
		} catch (error) {
			debugLog("provider_reregister_failed", {
				message: error instanceof Error ? error.message : String(error),
			});
		}
	});

	// Автоматическая компактизация для 1С не нужна: история диалога живёт на
	// сервере (мост отправляет только новое сообщение), а оценка токенов Pi по
	// локальному транскрипту завышена. Отменяем только авто-триггеры (порог и
	// overflow), ручной /compact оставляем рабочим. На остальных провайдерах
	// поведение Pi не меняется.
	pi.on("session_before_compact", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_ID) return;
		if (event.reason === "manual") return;
		debugLog("compaction_cancelled", { reason: event.reason, willRetry: event.willRetry });
		if (event.reason === "overflow") {
			ctx.ui.notify("1С: контекст переполнен — начните новый диалог командой /onec new.", "warning");
		}
		return { cancel: true };
	});

	const stopBudgetTimer = () => {
		if (budgetTimer) clearInterval(budgetTimer);
		budgetTimer = null;
	};

	pi.on("session_start", async (_event, ctx) => {
		installFooter(ctx as unknown as AnyRecord);
		const key = process.env.ONEC_API_KEY?.trim() || (await loadLocalKey())?.apiKey || "";
		if (!key) return;
		await refreshBudget(key);
		stopBudgetTimer();
		budgetTimer = setInterval(() => void refreshBudget(key), 300_000);
		(budgetTimer as unknown as { unref?: () => void }).unref?.();
	});

	// Выход, /reload, /new, /resume: снимаем таймер, подвал и серверные диалоги.
	pi.on("session_shutdown", () => {
		stopBudgetTimer();
		resetUi();
		resetBridges();
		debugLog("session_shutdown", {});
	});

	// Название диалога меняется по ходу (/name, авто-заголовок) — перерисовываем подвал.
	pi.on("session_info_changed", () => rerenderFooter());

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

	pi.registerCommand("onec", {
		description: "1С:Напарник: статус, бюджет, новый серверный диалог",
		handler: async (args, ctx) => {
			const command = (args ?? "").trim().toLowerCase();
			const notify = (text: string) => ctx.ui.notify(text, "info");

			if (command === "new" || command === "reset") {
				const count = bridges.size;
				resetBridges();
				notify(`1С: следующий запрос начнёт новый диалог (сброшено мостов: ${count}).`);
				return;
			}

			if (command === "budget") {
				const key = process.env.ONEC_API_KEY?.trim() || (await loadLocalKey())?.apiKey || "";
				if (!key) {
					notify("1С: ключ доступа не задан (ONEC_API_KEY или secrets.local.ts).");
					return;
				}
				await refreshBudget(key);
				notify(`1С: ${budgetStatus() ?? "бюджет недоступен"}`);
				return;
			}

			const lines = [
				`провайдер: ${PROVIDER_ID}/${MODEL_ID}`,
				`лимит контекста: ${currentContextWindow()}`,
				`бюджет: ${budgetStatus() ?? "нет данных"}`,
				`серверных диалогов: ${bridges.size}`,
				...bridges.list().map((item) => `  ${item.conversation} — ходов: ${item.userTurns}`),
				`лог: ${config.debug ? logFile() : "выключен (ONEC_DEBUG=1)"}`,
			];
			notify(lines.join("\n"));
		},
	});
}
