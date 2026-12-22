/**
 * Всё, что видно пользователю: подвал Pi, статус бюджета, автоназвание диалога.
 *
 * Подвал встроенный дополнить нельзя — он заменяется целиком, поэтому cwd,
 * ветку, заполнение контекста и модель рисуем сами. Установка идемпотентна:
 * повторный вызов возвращает прежний dispose, а на session_shutdown подвал
 * снимается вместе с таймером бюджета.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { AnyRecord } from "./bridge.ts";
import { debugLog } from "./log.ts";

export { formatTokens, makeSessionName } from "./naming.ts";
import { formatTokens } from "./naming.ts";

// =============================================================================

let budgetText: string | null = null;
let budgetExceeded = false;

export function setBudget(five: number, week: number): void {
	budgetText = `1C H${five}% W${week}%`;
	budgetExceeded = false;
	render();
}

export function markBudgetExceeded(): void {
	budgetExceeded = true;
	render();
}

export function budgetStatus(): string | null {
	if (!budgetText) return budgetExceeded ? "1C: лимит исчерпан" : null;
	return budgetExceeded ? `${budgetText} · лимит` : budgetText;
}

// =============================================================================
// Подвал
// =============================================================================

interface FooterTui {
	requestRender?: () => void;
}

interface ThemeLike {
	fg(color: string, text: string): string;
}

interface FooterData {
	onBranchChange?: (callback: () => void) => (() => void) | undefined;
	getGitBranch?: () => string | undefined;
}

interface FooterWidget {
	invalidate(): void;
	render(width: number): string[];
}

/** Подмножество ctx Pi, которое использует подвал: описываем сами, без импорта типов. */
interface CtxLike {
	ui?: {
		setFooter?: (
			factory: (tui: FooterTui, theme: ThemeLike, footerData: FooterData) => FooterWidget,
		) => (() => void) | undefined;
	};
	sessionManager?: { getSessionName?: () => string | undefined };
	getContextUsage?: () => unknown;
	model?: { id?: string };
	thinkingLevel?: string;
	getThinkingLevel?: () => string | undefined;
}

interface FooterHandle {
	tui?: FooterTui;
	dispose(): void;
}

let footer: FooterHandle | null = null;

function render(): void {
	footer?.tui?.requestRender?.();
}

/** Перерисовать подвал (после смены названия диалога или ветки). */
export function rerenderFooter(): void {
	render();
}

/**
 * Ставит свой подвал. Повторный вызов (например, после /reload) сначала снимает
 * прежний, чтобы не копить подписки на смену ветки.
 */
export function installFooter(rawCtx: AnyRecord): FooterHandle | null {
	const ctx = rawCtx as CtxLike;
	const ui = ctx.ui;
	if (!ui?.setFooter) return null;
	if (footer) footer.dispose();

	try {
		const unsubscribe = ui.setFooter((tui: FooterTui, theme: ThemeLike, footerData: FooterData) => {
			const handle: FooterHandle = {
				tui,
				dispose() {
					try {
						footerData.onBranchChange?.(() => {})?.();
					} catch {
						// подписка уже снята
					}
				},
			};
			footer = handle;
			const off = footerData.onBranchChange?.(() => tui.requestRender?.());
			handle.dispose = () => {
				try {
					off?.();
				} catch {
					// ignore
				}
			};
			return {
				dispose: off,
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
					const budget = budgetStatus();
					if (budget) parts.push(budget);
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
		debugLog("footer_installed", { ok: typeof unsubscribe === "function" });
		return footer;
	} catch (error) {
		debugLog("footer_failed", { message: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** Снимает подвал и забывает бюджет: вызывается на session_shutdown. */
export function resetUi(): void {
	try {
		footer?.dispose();
	} catch {
		// ignore
	}
	footer = null;
	budgetText = null;
	budgetExceeded = false;
}
