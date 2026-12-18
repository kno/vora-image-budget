import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Keeps requests to image-limited providers (Vora Compute by default) inside
// their per-request image budget. Pi resends the whole history every turn, so
// once it holds more images than the provider accepts, every later request
// fails. The `context` hook edits only the request copy: the stored session
// keeps every image, and other providers receive the messages untouched.

export interface ImageBudgetConfig {
	enabled: boolean;
	providers: string[];
	maxImages: number;
	maxBytes: number;
}

export const DEFAULT_CONFIG: ImageBudgetConfig = {
	enabled: true,
	providers: ["vora"],
	maxImages: 8,
	maxBytes: 9_961_472, // 9.5 MiB, a margin under Vora's 10 MiB
};

const SETTINGS_KEY = "voraImageBudget";
const MiB = 1024 * 1024;

type Part = { type: string; data?: string; text?: string };
type ContextHandler = (
	event: ContextEvent,
	ctx: ExtensionContext,
) => { messages: ContextEvent["messages"] } | undefined;

/** Merge the optional `voraImageBudget` settings block over the defaults, ignoring invalid values. */
export function readConfig(settings: unknown): ImageBudgetConfig {
	const raw = (settings as Record<string, unknown> | undefined)?.[SETTINGS_KEY] as Record<string, unknown> | undefined;
	if (!raw || typeof raw !== "object") return DEFAULT_CONFIG;
	const positive = (value: unknown, fallback: number) =>
		typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
		providers:
			Array.isArray(raw.providers) && raw.providers.every((p) => typeof p === "string")
				? (raw.providers as string[])
				: DEFAULT_CONFIG.providers,
		maxImages: Math.floor(positive(raw.maxImages, DEFAULT_CONFIG.maxImages)),
		maxBytes: positive(raw.maxBytes, DEFAULT_CONFIG.maxBytes),
	};
}

/** Decoded byte size of a base64 payload, with or without a `data:` URL prefix. */
export function decodedSize(data: string): number {
	const comma = data.startsWith("data:") ? data.indexOf(",") : -1;
	const body = (comma >= 0 ? data.slice(comma + 1) : data).replace(/\s/g, "");
	const padding = body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((body.length * 3) / 4) - padding);
}

const providerLabel = (provider: string) => provider.charAt(0).toUpperCase() + provider.slice(1);
const limitLabel = (config: ImageBudgetConfig, provider: string) =>
	`${providerLabel(provider)} accepts at most ${config.maxImages} images / ${Math.ceil(config.maxBytes / MiB)} MiB per request`;

/** Image parts from newest to oldest (last message first, last part first). */
function imagesNewestFirst(messages: unknown[]): Part[] {
	const images: Part[] = [];
	for (let m = messages.length - 1; m >= 0; m--) {
		const content = (messages[m] as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (let p = content.length - 1; p >= 0; p--) {
			if ((content[p] as Part)?.type === "image") images.push(content[p] as Part);
		}
	}
	return images;
}

/**
 * Decide which images stay: the newest ones while both limits hold. Once one
 * does not fit, every older image is omitted too; an image larger than
 * `maxBytes` on its own is always omitted and marked oversized.
 */
function selectImages(images: Part[], config: ImageBudgetConfig) {
	const keep = new Map<Part, boolean>();
	const oversized = new Set<Part>();
	let count = 0;
	let bytes = 0;
	let full = false;
	for (const part of images) {
		const size = decodedSize(typeof part.data === "string" ? part.data : "");
		if (size > config.maxBytes) {
			oversized.add(part);
			keep.set(part, false);
			continue;
		}
		full ||= count + 1 > config.maxImages || bytes + size > config.maxBytes;
		keep.set(part, !full);
		if (!full) {
			count++;
			bytes += size;
		}
	}
	return { keep, oversized };
}

/**
 * Replace every image that falls outside the budget with a text placeholder,
 * keeping the rest of each message (text, tool call ids, order) intact.
 * Returns `undefined` when nothing changes. Never mutates `messages`.
 */
export function pruneImages<M>(
	messages: M[],
	config: ImageBudgetConfig,
	provider: string,
): { messages: M[]; omitted: number } | undefined {
	const { keep, oversized } = selectImages(imagesNewestFirst(messages), config);
	let omitted = 0;
	for (const kept of keep.values()) if (!kept) omitted++;
	if (omitted === 0) return undefined;

	const limit = limitLabel(config, provider);
	const out = messages.map((message) => {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content) || !content.some((part) => keep.get(part) === false)) return message;
		return {
			...message,
			content: content.map((part: Part) => {
				if (keep.get(part) !== false) return part;
				const text = oversized.has(part)
					? `[image omitted: too large (${(decodedSize(part.data ?? "") / MiB).toFixed(1)} MiB); ${limit}]`
					: `[earlier image omitted: ${limit}]`;
				return { type: "text", text };
			}),
		};
	});
	return { messages: out, omitted };
}

/** Build the `context` handler; exported so tests can call it with a fake context. */
export function createContextHandler(getConfig: () => ImageBudgetConfig): ContextHandler {
	const notifiedSessions = new Set<string>();
	return (event, ctx) => {
		const config = getConfig();
		const provider = ctx.model?.provider;
		if (!config.enabled || !provider || !config.providers.includes(provider)) return undefined;

		const result = pruneImages(event.messages, config, provider);
		if (!result) return undefined;

		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
		if (ctx.hasUI && !notifiedSessions.has(sessionId)) {
			notifiedSessions.add(sessionId);
			const noun = result.omitted === 1 ? "image" : "images";
			ctx.ui.notify(
				`vora-image-budget: ${result.omitted} ${noun} omitted from the request (${limitLabel(config, provider)}). The session still keeps every image.`,
				"warning",
			);
		}
		return { messages: result.messages };
	};
}

export default function (pi: ExtensionAPI) {
	const handler = createContextHandler(() => readConfig(pi.getSettings()));
	pi.on("context", (event, ctx) => handler(event, ctx));
}
