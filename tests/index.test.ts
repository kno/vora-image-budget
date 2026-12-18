import assert from "node:assert/strict";
import { test } from "node:test";
import { createContextHandler, DEFAULT_CONFIG, readConfig } from "../src/index.ts";

const MiB = 1024 * 1024;

/** Base64 payload whose decoded size is exactly `bytes`. */
const payload = (bytes: number) => Buffer.alloc(bytes, 7).toString("base64");
const image = (bytes = 100) => ({ type: "image", data: payload(bytes), mimeType: "image/png" });
const userWithImage = (n: number, bytes = 100) => ({
	role: "user",
	content: [{ type: "text", text: `msg ${n}` }, image(bytes)],
	timestamp: n,
});

function fakeCtx(provider: string, sessionId = "s1") {
	const notes: Array<{ message: string; level?: string }> = [];
	return {
		notes,
		ctx: {
			model: { provider, id: "qwen4-35b-a3b" },
			hasUI: true,
			ui: { notify: (message: string, level?: string) => notes.push({ message, level }) },
			sessionManager: { getSessionId: () => sessionId },
		} as any,
	};
}

const run = (messages: any[], provider = "vora", config = DEFAULT_CONFIG) => {
	const handler = createContextHandler(() => config);
	const { ctx, notes } = fakeCtx(provider);
	const result = handler({ type: "context", messages } as any, ctx);
	return { result, notes };
};

const imageCount = (messages: any[]) =>
	messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p.type === "image").length;
const placeholders = (messages: any[]) =>
	messages
		.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
		.filter((p: any) => p.type === "text" && p.text.startsWith("[earlier image omitted"));

test("1. non-vora provider with 20 images is left unchanged", () => {
	const messages = Array.from({ length: 20 }, (_, i) => userWithImage(i));
	const { result, notes } = run(messages, "anthropic");
	assert.equal(result, undefined);
	assert.equal(notes.length, 0);
});

test("2. vora with 5 small images is left unchanged", () => {
	const messages = Array.from({ length: 5 }, (_, i) => userWithImage(i));
	const { result } = run(messages);
	assert.equal(result, undefined);
});

test("3. vora with 12 small images keeps the 8 newest, text and order preserved", () => {
	const messages = Array.from({ length: 12 }, (_, i) => userWithImage(i));
	const { result } = run(messages);
	const out = result!.messages as any[];
	assert.equal(out.length, 12);
	assert.equal(imageCount(out), 8);
	for (let i = 0; i < 12; i++) {
		assert.deepEqual(out[i].content[0], { type: "text", text: `msg ${i}` });
		assert.equal(out[i].content.length, 2);
		if (i < 4) {
			assert.equal(out[i].content[1].type, "text");
			assert.equal(
				out[i].content[1].text,
				"[earlier image omitted: Vora accepts at most 8 images / 10 MiB per request]",
			);
		} else {
			assert.equal(out[i].content[1].type, "image");
		}
	}
});

test("4. vora with 3 images of 4 MiB keeps the 2 newest (byte limit)", () => {
	const messages = Array.from({ length: 3 }, (_, i) => userWithImage(i, 4 * MiB));
	const { result } = run(messages);
	const out = result!.messages as any[];
	assert.equal(out[0].content[1].type, "text");
	assert.equal(out[1].content[1].type, "image");
	assert.equal(out[2].content[1].type, "image");
	assert.equal(placeholders(out).length, 1);
});

test("5. tool-result images are counted and pruned, toolCallId and text kept", () => {
	const messages: any[] = [
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
			provider: "vora",
			model: "m",
			timestamp: 0,
		},
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "Read image file" }, image()],
			isError: false,
			timestamp: 1,
		},
		...Array.from({ length: 8 }, (_, i) => userWithImage(i + 2)),
	];
	const { result } = run(messages);
	const out = result!.messages as any[];
	assert.equal(out.length, messages.length);
	assert.equal(imageCount(out), 8);
	assert.deepEqual(out[0], messages[0]);
	assert.equal(out[1].role, "toolResult");
	assert.equal(out[1].toolCallId, "call_1");
	assert.deepEqual(out[1].content[0], { type: "text", text: "Read image file" });
	assert.equal(out[1].content[1].type, "text");
	assert.match(out[1].content[1].text, /^\[earlier image omitted/);
});

test("6. a single 11 MiB image is omitted and the placeholder says it was too large", () => {
	const { result } = run([userWithImage(0, 11 * MiB)]);
	const out = result!.messages as any[];
	assert.equal(imageCount(out), 0);
	assert.equal(out[0].content[0].text, "msg 0");
	assert.match(out[0].content[1].text, /too large/);
});

test("7. the input array is not mutated", () => {
	const messages = Array.from({ length: 12 }, (_, i) => userWithImage(i));
	const before = structuredClone(messages);
	run(messages);
	assert.deepEqual(messages, before);
});

test("8. the omission notification fires once per session across several calls", () => {
	const handler = createContextHandler(() => DEFAULT_CONFIG);
	const { ctx, notes } = fakeCtx("vora", "session-a");
	const messages = Array.from({ length: 10 }, (_, i) => userWithImage(i));
	for (let i = 0; i < 3; i++) handler({ type: "context", messages: structuredClone(messages) } as any, ctx);
	assert.equal(notes.length, 1);
	assert.match(notes[0].message, /2 images? omitted/);

	const other = fakeCtx("vora", "session-b");
	handler({ type: "context", messages: structuredClone(messages) } as any, other.ctx);
	assert.equal(other.notes.length, 1);
});

test("config: disabled or provider not listed leaves messages unchanged; providers list is honoured", () => {
	const messages = Array.from({ length: 12 }, (_, i) => userWithImage(i));
	assert.equal(run(messages, "vora", { ...DEFAULT_CONFIG, enabled: false }).result, undefined);
	const other = run(messages, "acme", { ...DEFAULT_CONFIG, providers: ["vora", "acme"] });
	assert.equal(imageCount(other.result!.messages as any[]), 8);
});

const bytesOf = (messages: any[]) => Buffer.byteLength(JSON.stringify(messages), "utf8");
const bigText = (role: string, chars: number) => ({ role, content: "x".repeat(chars), timestamp: 0 });

test("9. request size: a big text history makes the oldest images go until the estimate fits", () => {
	const config = { ...DEFAULT_CONFIG, maxRequestBytes: 1_000_000 };
	const messages: any[] = [
		bigText("user", 400_000),
		...Array.from({ length: 4 }, (_, i) => userWithImage(i + 1, 200_000)),
	];
	const { result, notes } = run(messages, "vora", config);
	const out = result!.messages as any[];
	assert.equal(out.length, messages.length);
	assert.equal(imageCount(out), 2);
	assert.equal(out[1].content[1].text, "[earlier image omitted: Vora accepts at most 1 MiB per request]");
	assert.equal(out[2].content[1].text, "[earlier image omitted: Vora accepts at most 1 MiB per request]");
	assert.equal(out[3].content[1].type, "image");
	assert.equal(out[4].content[1].type, "image");
	assert.ok(bytesOf(out) <= config.maxRequestBytes);
	assert.equal(notes.length, 1);
	assert.match(notes[0].message, /2 images omitted/);
});

test("10. request size: text alone over the limit is sent as is, one notification per session", () => {
	const config = { ...DEFAULT_CONFIG, maxRequestBytes: 1_000_000 };
	const messages = [bigText("user", 400_000), bigText("assistant", 400_000), bigText("user", 400_000)];
	const before = structuredClone(messages);
	const handler = createContextHandler(() => config);
	const { ctx, notes } = fakeCtx("vora", "session-t");
	for (let i = 0; i < 3; i++) {
		const result = handler({ type: "context", messages } as any, ctx);
		assert.ok(result === undefined || JSON.stringify(result.messages) === JSON.stringify(before));
	}
	assert.deepEqual(messages, before);
	assert.equal(notes.length, 1);
	assert.match(notes[0].message, /text history/);
	const other = fakeCtx("vora", "session-u");
	handler({ type: "context", messages } as any, other.ctx);
	assert.equal(other.notes.length, 1);
});

test("10b. request size: images dropped and text still over the limit keeps the text and notifies twice", () => {
	const config = { ...DEFAULT_CONFIG, maxRequestBytes: 500_000 };
	const messages: any[] = [bigText("user", 400_000), bigText("assistant", 400_000), userWithImage(1, 1000)];
	const { result, notes } = run(messages, "vora", config);
	const out = result!.messages as any[];
	assert.equal(imageCount(out), 0);
	assert.equal(out[0].content.length, 400_000);
	assert.equal(notes.length, 2);
	assert.match(notes[0].message, /1 image omitted/);
	assert.match(notes[1].message, /text history/);
});

test("11. a GIF among PNGs is replaced by the unsupported-format placeholder and costs no budget", () => {
	const messages: any[] = Array.from({ length: 8 }, (_, i) => userWithImage(i));
	messages.push({
		role: "user",
		content: [{ type: "text", text: "gif" }, { type: "image", data: payload(100), mimeType: "image/gif" }],
		timestamp: 99,
	});
	const { result, notes } = run(messages);
	const out = result!.messages as any[];
	assert.equal(imageCount(out), 8);
	assert.deepEqual(out[8].content[1], { type: "text", text: "[image omitted: image/gif not supported by Vora]" });
	assert.equal(out.slice(0, 8).every((m) => m.content[1].type === "image"), true);
	assert.match(notes[0].message, /1 image omitted/);
});

test("12. image/jpg, image/jpeg, image/webp and upper-case mime types are accepted", () => {
	const mimes = ["image/jpg", "image/jpeg", "IMAGE/PNG", "image/webp"];
	const messages = mimes.map((mimeType, i) => ({
		role: "user",
		content: [{ type: "image", data: payload(100), mimeType }],
		timestamp: i,
	}));
	assert.equal(run(messages).result, undefined);
});

test("12b. allowedMimeTypes is honoured and the jpg alias matches a listed jpeg", () => {
	const config = { ...DEFAULT_CONFIG, allowedMimeTypes: ["image/png"] };
	const { result } = run([{ role: "user", content: [{ type: "image", data: payload(10), mimeType: "image/jpg" }] }], "vora", config);
	assert.equal((result!.messages as any[])[0].content[0].text, "[image omitted: image/jpg not supported by Vora]");
});

test("13. readConfig reads maxRequestBytes and allowedMimeTypes and ignores invalid values", () => {
	const valid = readConfig({ voraImageBudget: { maxRequestBytes: 123456, allowedMimeTypes: ["image/png"] } });
	assert.equal(valid.maxRequestBytes, 123456);
	assert.deepEqual(valid.allowedMimeTypes, ["image/png"]);
	assert.equal(DEFAULT_CONFIG.maxRequestBytes, 14 * MiB);
	assert.deepEqual(DEFAULT_CONFIG.allowedMimeTypes, ["image/jpeg", "image/png", "image/webp"]);
	for (const bad of [-1, 0, "big", null, Number.NaN]) {
		assert.equal(readConfig({ voraImageBudget: { maxRequestBytes: bad } }).maxRequestBytes, DEFAULT_CONFIG.maxRequestBytes);
	}
	for (const bad of ["image/png", [1], [], null]) {
		assert.deepEqual(readConfig({ voraImageBudget: { allowedMimeTypes: bad } }).allowedMimeTypes, DEFAULT_CONFIG.allowedMimeTypes);
	}
});
