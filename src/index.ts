import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Keeps requests to image-limited providers (Vora Compute by default) inside
// their per-request limits: image count, decoded image bytes, JSON request
// size and image formats. Pi resends the whole history every turn, so once it
// holds more than the provider accepts, every later request fails. The
// `context` hook edits only the request copy: the stored session keeps every
// image, and other providers receive the messages untouched.

export interface ImageBudgetConfig {
	enabled: boolean;
	providers: string[];
	maxImages: number;
	maxBytes: number;
	maxRequestBytes: number;
	allowedMimeTypes: string[];
}

export const DEFAULT_CONFIG: ImageBudgetConfig = {
	enabled: true,
	providers: ["vora"],
	maxImages: 8,
	maxBytes: 9_961_472, // 9.5 MiB, a margin under Vora's 10 MiB
	maxRequestBytes: 14_680_064, // 14 MiB, a margin under Vora's 15 MiB
	allowedMimeTypes: ["image/jpeg", "image/png", "image/webp"],
};

const SETTINGS_KEY = "voraImageBudget";
const MiB = 1024 * 1024;

type Part = { type: string; data?: string; text?: string; mimeType?: string };
type Reason = "unsupported" | "oversized" | "budget" | "request";
type ContextHandler = (
	event: ContextEvent,
	ctx: ExtensionContext,
) => { messages: ContextEvent["messages"] } | undefined;

const positive = (value: unknown, fallback: number) =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
const stringList = (value: unknown, fallback: string[]) =>
	Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string") ? (value as string[]) : fallback;

/** Merge the optional `voraImageBudget` settings block over the defaults, ignoring invalid values. */
export function readConfig(settings: unknown): ImageBudgetConfig {
	const raw = (settings as Record<string, unknown> | undefined)?.[SETTINGS_KEY] as Record<string, unknown> | undefined;
	if (!raw || typeof raw !== "object") return DEFAULT_CONFIG;
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
		providers:
			Array.isArray(raw.providers) && raw.providers.every((p) => typeof p === "string")
				? (raw.providers as string[])
				: DEFAULT_CONFIG.providers,
		maxImages: Math.floor(positive(raw.maxImages, DEFAULT_CONFIG.maxImages)),
		maxBytes: positive(raw.maxBytes, DEFAULT_CONFIG.maxBytes),
		maxRequestBytes: positive(raw.maxRequestBytes, DEFAULT_CONFIG.maxRequestBytes),
		allowedMimeTypes: stringList(raw.allowedMimeTypes, DEFAULT_CONFIG.allowedMimeTypes),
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
const requestLabel = (config: ImageBudgetConfig, provider: string) =>
	`${providerLabel(provider)} accepts at most ${Math.ceil(config.maxRequestBytes / MiB)} MiB per request`;

const normalizeMime = (mime: string) => {
	const lower = mime.trim().toLowerCase();
	return lower === "image/jpg" ? "image/jpeg" : lower;
};
/** An image without a `mimeType` is given the benefit of the doubt. */
const isSupported = (part: Part, allowed: Set<string>) =>
	typeof part.mimeType !== "string" || allowed.has(normalizeMime(part.mimeType));

/** Estimated provider request size: UTF-8 bytes of the messages as JSON (no system prompt, no tool declarations). */
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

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
 * Decide which images stay: unsupported formats never do and cost no budget;
 * of the rest, the newest ones while both limits hold. Once one does not fit,
 * every older image is omitted too; an image larger than `maxBytes` on its own
 * is always omitted and marked oversized. `omit` holds why each omitted image
 * goes; `kept` lists the others, newest first.
 */
function selectImages(images: Part[], config: ImageBudgetConfig) {
	const allowed = new Set(config.allowedMimeTypes.map(normalizeMime));
	const omit = new Map<Part, Reason>();
	const kept: Part[] = [];
	let bytes = 0;
	let full = false;
	for (const part of images) {
		if (!isSupported(part, allowed)) {
			omit.set(part, "unsupported");
			continue;
		}
		const size = decodedSize(typeof part.data === "string" ? part.data : "");
		if (size > config.maxBytes) {
			omit.set(part, "oversized");
			continue;
		}
		full ||= kept.length + 1 > config.maxImages || bytes + size > config.maxBytes;
		if (full) {
			omit.set(part, "budget");
		} else {
			kept.push(part);
			bytes += size;
		}
	}
	return { omit, kept };
}

function placeholderText(part: Part, reason: Reason, config: ImageBudgetConfig, provider: string): string {
	switch (reason) {
		case "unsupported":
			return `[image omitted: ${part.mimeType} not supported by ${providerLabel(provider)}]`;
		case "oversized":
			return `[image omitted: too large (${(decodedSize(part.data ?? "") / MiB).toFixed(1)} MiB); ${limitLabel(config, provider)}]`;
		case "request":
			return `[earlier image omitted: ${requestLabel(config, provider)}]`;
		default:
			return `[earlier image omitted: ${limitLabel(config, provider)}]`;
	}
}

/** Copy of `messages` with each image in `omit` replaced by its text placeholder; same array when `omit` is empty. */
function applyOmissions<M>(messages: M[], omit: Map<Part, Reason>, config: ImageBudgetConfig, provider: string): M[] {
	if (omit.size === 0) return messages;
	return messages.map((message) => {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content) || !content.some((part) => omit.has(part))) return message;
		return {
			...message,
			content: content.map((part: Part) => {
				const reason = omit.get(part);
				return reason ? { type: "text", text: placeholderText(part, reason, config, provider) } : part;
			}),
		};
	});
}

/**
 * Omit kept images, oldest first, until the estimated request size fits
 * `maxRequestBytes`. Marks them in `omit` and returns whether the request is
 * still too large with no kept image left (text is never dropped).
 */
function fitRequestSize<M>(
	pruned: M[],
	kept: Part[],
	omit: Map<Part, Reason>,
	config: ImageBudgetConfig,
	provider: string,
): boolean {
	let total = jsonBytes(pruned);
	for (let i = kept.length - 1; i >= 0 && total > config.maxRequestBytes; i--) {
		const part = kept[i];
		const placeholder = { type: "text", text: placeholderText(part, "request", config, provider) };
		total += jsonBytes(placeholder) - jsonBytes(part);
		omit.set(part, "request");
	}
	return total > config.maxRequestBytes;
}

/**
 * Replace every image that falls outside the limits with a text placeholder,
 * keeping the rest of each message (text, tool call ids, order) intact.
 * `requestTooLarge` is set when the request stays over `maxRequestBytes` even
 * without any image. Returns `undefined` when nothing changes and the request
 * fits. Never mutates `messages`.
 */
export function pruneImages<M>(
	messages: M[],
	config: ImageBudgetConfig,
	provider: string,
): { messages: M[]; omitted: number; requestTooLarge: boolean } | undefined {
	const { omit, kept } = selectImages(imagesNewestFirst(messages), config);
	let out = applyOmissions(messages, omit, config, provider);
	const before = omit.size;
	const requestTooLarge = fitRequestSize(out, kept, omit, config, provider);
	if (omit.size > before) out = applyOmissions(messages, omit, config, provider);
	if (omit.size === 0 && !requestTooLarge) return undefined;
	return { messages: out, omitted: omit.size, requestTooLarge };
}

/** Build the `context` handler; exported so tests can call it with a fake context. */
export function createContextHandler(getConfig: () => ImageBudgetConfig): ContextHandler {
	const omissionNotified = new Set<string>();
	const requestNotified = new Set<string>();
	const notifyOnce = (seen: Set<string>, ctx: ExtensionContext, message: string) => {
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
		if (!ctx.hasUI || seen.has(sessionId)) return;
		seen.add(sessionId);
		ctx.ui.notify(`vora-image-budget: ${message}`, "warning");
	};
	return (event, ctx) => {
		const config = getConfig();
		const provider = ctx.model?.provider;
		if (!config.enabled || !provider || !config.providers.includes(provider)) return undefined;

		const result = pruneImages(event.messages, config, provider);
		if (!result) return undefined;

		if (result.omitted > 0) {
			const noun = result.omitted === 1 ? "image" : "images";
			notifyOnce(
				omissionNotified,
				ctx,
				`${result.omitted} ${noun} omitted from the request (${limitLabel(config, provider)}). The session still keeps every image.`,
			);
		}
		if (result.requestTooLarge) {
			notifyOnce(
				requestNotified,
				ctx,
				`the text history alone exceeds the request limit (${requestLabel(config, provider)}); sending it as is, the request may be rejected. Compact or start a new session.`,
			);
		}
		return result.omitted > 0 ? { messages: result.messages } : undefined;
	};
}

export default function (pi: ExtensionAPI) {
	const handler = createContextHandler(() => readConfig(pi.getSettings()));
	pi.on("context", (event, ctx) => handler(event, ctx));
}
