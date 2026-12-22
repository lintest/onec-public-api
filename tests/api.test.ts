import { describe, expect, it } from "vitest";

import { headers, readPackets } from "../src/api.ts";

function sse(chunks: string[]): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function collect(response: Response): Promise<Record<string, unknown>[]> {
	const packets: Record<string, unknown>[] = [];
	for await (const packet of readPackets(response)) packets.push(packet);
	return packets;
}

describe("readPackets", () => {
	it("reads one packet", async () => {
		const packets = await collect(sse(['data: {"type":"text","text":"привет"}\n\n']));
		expect(packets).toEqual([{ type: "text", text: "привет" }]);
	});

	it("reads several packets from a single chunk", async () => {
		const packets = await collect(sse(['data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n":3}\n\n']));
		expect(packets).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
	});

	it("assembles a packet split between chunks", async () => {
		const packets = await collect(sse(['data: {"te', 'xt":"склеено"}\n\n']));
		expect(packets).toEqual([{ text: "склеено" }]);
	});

	it("splits exactly on the blank line boundary", async () => {
		const packets = await collect(sse(['data: {"a":1}\n', '\ndata: {"a":2}\n\n']));
		expect(packets).toEqual([{ a: 1 }, { a: 2 }]);
	});

	it("tolerates CRLF line endings", async () => {
		const packets = await collect(sse(['data: {"a":1}\r\n\r\ndata: {"a":2}\r\n\r\n']));
		expect(packets).toEqual([{ a: 1 }, { a: 2 }]);
	});

	it("joins multiple data lines of one packet", async () => {
		const packets = await collect(sse(['data: {"a":\ndata: 1}\n\n']));
		expect(packets).toEqual([{ a: 1 }]);
	});

	it("skips comments, events and empty data", async () => {
		const packets = await collect(sse([": keep-alive\n\nevent: ping\n\n", 'data: {"a":1}\n\n']));
		expect(packets).toEqual([{ a: 1 }]);
	});

	it("throws on a response without a body", async () => {
		const response = new Response(null, { status: 204 });
		await expect(collect(response)).rejects.toThrow();
	});

	it("propagates invalid JSON", async () => {
		await expect(collect(sse(["data: {oops}\n\n"]))).rejects.toThrow();
	});
});

describe("headers", () => {
	it("adds authorization and merges extras", () => {
		const result = headers("secret", { Accept: "text/event-stream" });
		expect(result.Authorization).toContain("secret");
		expect(result.Accept).toBe("text/event-stream");
		expect(result["Content-Type"]).toBe("application/json");
	});
});
