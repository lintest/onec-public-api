/**
 * Мелочи для интерфейса без зависимостей от Pi: форматирование чисел и
 * автоназвание диалога. Вынесено отдельно, чтобы это можно было тестировать
 * без установленного Pi.
 */

export function formatTokens(value: number): string {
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
export function makeSessionName(phrases: readonly string[]): string {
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
