import { describe, expect, it, vi } from "vitest";

import type { RetryConfig } from "../src/config.ts";
import {
	RateLimitFailure,
	fetchWithRetry,
	isAbortError,
	isRateLimitError,
	isRetryableStatus,
	retryDelayMs,
	retryHintMs,
	sleepAbortable,
} from "../src/retry.ts";

const retry: RetryConfig = { attempts: 3, baseDelayMs: 100, maxDelayMs: 10_000, jitter: 0.2 };

describe("isRetryableStatus", () => {
	it("retries rate limit and gateway failures", () => {
		for (const status of [408, 429, 500, 502, 503, 504]) expect(isRetryableStatus(status)).toBe(true);
	});

	it("does not retry client errors and success", () => {
		for (const status of [200, 201, 400, 401, 402, 404, 422]) expect(isRetryableStatus(status)).toBe(false);
	});
});

describe("isRateLimitError", () => {
	it("detects rate limit by type or text", () => {
		expect(isRateLimitError("rate_limit_exceeded", "")).toBe(true);
		expect(isRateLimitError("error", "Rate limit exceeded, try again in 5 seconds")).toBe(true);
		expect(isRateLimitError("error", "Too many requests")).toBe(true);
		expect(isRateLimitError("budget_exceeded", "quota spent")).toBe(false);
	});
});

describe("retryHintMs", () => {
	it("reads Retry-After in seconds", () => {
		const response = { headers: { get: (name: string) => (name === "retry-after" ? "7" : null) } };
		expect(retryHintMs(response)).toBe(7000);
	});

	it("reads Retry-After as HTTP date", () => {
		const when = new Date(Date.now() + 3000).toUTCString();
		const response = { headers: { get: () => when } };
		const hint = retryHintMs(response);
		expect(hint).not.toBeNull();
		expect(hint!).toBeGreaterThan(0);
		expect(hint!).toBeLessThanOrEqual(3000);
	});

	it("reads the server hint from the body text", () => {
		expect(retryHintMs(undefined, "Try again in 2.5 seconds")).toBe(2500);
		expect(retryHintMs(undefined, "try again in 750 ms")).toBe(750);
	});

	it("returns null when there is no hint", () => {
		expect(retryHintMs(undefined, "boom")).toBeNull();
		expect(retryHintMs({ headers: { get: () => null } }, "")).toBeNull();
	});
});

describe("retryDelayMs", () => {
	it("uses the server hint as is", () => {
		expect(retryDelayMs(1, retry, undefined, "try again in 3 seconds", () => 0.5)).toBe(3000);
	});

	it("grows exponentially without a hint", () => {
		const first = retryDelayMs(1, retry, undefined, "", () => 0.5);
		const second = retryDelayMs(2, retry, undefined, "", () => 0.5);
		const third = retryDelayMs(3, retry, undefined, "", () => 0.5);
		expect(first).toBe(250);
		expect(second).toBe(250);
		expect(third).toBe(400);
	});

	it("never goes below the floor", () => {
		const low = retryDelayMs(1, retry, undefined, "", () => 0);
		const high = retryDelayMs(1, retry, undefined, "", () => 1);
		expect(low).toBe(250);
		expect(high).toBe(250);
	});

	it("caps the delay", () => {
		const capped = retryDelayMs(30, { ...retry, jitter: 0 }, undefined, "", () => 0.5);
		expect(capped).toBe(retry.maxDelayMs);
	});
});

describe("sleepAbortable", () => {
	it("rejects when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(sleepAbortable(1000, controller.signal)).rejects.toThrow();
	});

	it("resolves after the delay", async () => {
		await expect(sleepAbortable(1)).resolves.toBeUndefined();
	});
});

describe("isAbortError", () => {
	it("detects abort by signal, name and message", () => {
		const controller = new AbortController();
		controller.abort();
		expect(isAbortError(new Error("whatever"), controller.signal)).toBe(true);
		expect(isAbortError(Object.assign(new Error("x"), { name: "AbortError" }))).toBe(true);
		expect(isAbortError(new Error("The operation was aborted"))).toBe(true);
		expect(isAbortError(new Error("boom"))).toBe(false);
	});
});

describe("fetchWithRetry", () => {
	it("returns the response on success", async () => {
		const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const result = await fetchWithRetry("https://example.test", {}, { what: "test", retry });
		expect(result.attempts).toBe(1);
		expect(result.response.status).toBe(200);
		vi.unstubAllGlobals();
	});

	it("retries 429 and reports the attempt count", async () => {
		const fetchMock = vi
			.fn<() => Promise<Response>>()
			.mockResolvedValueOnce(new Response("slow down", { status: 429 }))
			.mockResolvedValueOnce(new Response("ok", { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const result = await fetchWithRetry("https://example.test", {}, {
			what: "test",
			retry: { ...retry, baseDelayMs: 1 },
		});
		expect(result.attempts).toBe(2);
		expect(result.response.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		vi.unstubAllGlobals();
	});

	it("gives up after the configured attempts", async () => {
		const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
		vi.stubGlobal("fetch", fetchMock);
		const result = await fetchWithRetry("https://example.test", {}, {
			what: "test",
			retry: { ...retry, baseDelayMs: 1 },
		});
		expect(result.attempts).toBe(3);
		expect(result.response.status).toBe(503);
		vi.unstubAllGlobals();
	});

	it("retries network failures", async () => {
		const fetchMock = vi
			.fn<() => Promise<Response>>()
			.mockRejectedValueOnce(new TypeError("fetch failed"))
			.mockResolvedValueOnce(new Response("ok", { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const result = await fetchWithRetry("https://example.test", {}, {
			what: "test",
			retry: { ...retry, baseDelayMs: 1 },
		});
		expect(result.attempts).toBe(2);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		vi.unstubAllGlobals();
	});

	it("does not retry non-retryable errors", async () => {
		const fetchMock = vi.fn(async () => new Response("bad key", { status: 401 }));
		vi.stubGlobal("fetch", fetchMock);
		const result = await fetchWithRetry("https://example.test", {}, { what: "test", retry });
		expect(result.attempts).toBe(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		vi.unstubAllGlobals();
	});
});

describe("RateLimitFailure", () => {
	it("keeps the server hint", () => {
		const error = new RateLimitFailure("1С API rate_limit: slow", "try again in 4 seconds");
		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("RateLimitFailure");
		expect(error.hint).toBe("try again in 4 seconds");
	});
});
