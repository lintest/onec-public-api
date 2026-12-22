import { describe, expect, it } from "vitest";

import { formatTokens, makeSessionName } from "../src/naming.ts";

describe("formatTokens", () => {
	it("keeps small numbers as is", () => {
		expect(formatTokens(0)).toBe("0");
		expect(formatTokens(999)).toBe("999");
	});

	it("formats thousands and millions", () => {
		expect(formatTokens(1000)).toBe("1.0k");
		expect(formatTokens(1536)).toBe("1.5k");
		expect(formatTokens(1_000_000)).toBe("1.0M");
		expect(formatTokens(2_345_678)).toBe("2.3M");
	});
});

describe("makeSessionName", () => {
	it("keeps the essence of the request", () => {
		const name = makeSessionName(["помоги сделать отчёт по продажам"]);
		expect(name.toLowerCase()).toContain("отчёт");
		expect(name.toLowerCase()).toContain("продажам");
		expect(name.toLowerCase()).not.toContain("помоги");
	});

	it("drops code, links and paths", () => {
		const name = makeSessionName([
			"посмотри ```const x = 1;``` на https://example.com/a?b=1 и в C:\\work\\file.txt что не так",
		]);
		expect(name).not.toContain("example");
		expect(name).not.toContain("work");
		expect(name).not.toContain("const");
	});

	it("limits the length and the number of words", () => {
		const name = makeSessionName(["альфа бета гамма дельта эпсилон дзета эта тета йота"]);
		expect(name.split(" ")).toHaveLength(6);
		expect(name.length).toBeLessThanOrEqual(60);
	});

	it("capitalises the first letter", () => {
		expect(makeSessionName(["настройка обмена"])).toBe("Настройка обмена");
	});

	it("returns an empty string when there is nothing meaningful", () => {
		expect(makeSessionName(["а и но что"])).toBe("");
		expect(makeSessionName([])).toBe("");
	});
});
