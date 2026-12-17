import {
	buildBillingHeaderValue,
	getCliVersion,
	getEntrypoint,
} from "./signing.ts";
import type { DeviceIdentity } from "./device-id.ts";
import { nextTurn } from "./turn.ts";

const BILLING_PREFIX = "x-anthropic-billing-header";
// Identity line pi's built-in provider emits for OAuth tokens (our trigger).
const LEGACY_IDENTITY =
	"You are Claude Code, Anthropic's official CLI for Claude.";
// Identity line current Claude Code sends in SDK/non-interactive mode; we
// substitute this for pi's legacy line so the request matches real CC traffic.
// (Interactive CC sends the legacy line itself; the SDK shape is the
// internally consistent choice for our sdk-cli entrypoint.)
const AGENT_SDK_IDENTITY =
	"You are a Claude agent, built on Anthropic's Claude Agent SDK.";

interface ContentBlock {
	type?: string;
	text?: string;
}

/** A message in the shape the Anthropic Messages API accepts. */
interface WireMessage {
	role?: string;
	content?: string | Array<ContentBlock>;
}

/**
 * The parts of a Claude request that the billing transform reads and
 * rewrites. `payload` is the request object itself, mutated in place.
 */
interface ClaudeRequest {
	readonly payload: { system: unknown };
	readonly system: ReadonlyArray<unknown>;
	readonly messages: Array<WireMessage>;
}

/** A system block that moves into the first user message. */
interface RelocatedText {
	readonly text: string;
	readonly cacheControl: CacheControl | undefined;
}

/** An Anthropic `cache_control` value, passed through as sent. */
type CacheControl = object | null;

/**
 * Per-request billing context resolved by the overlay: the session id (also
 * sent as X-Claude-Code-Session-Id) and the discovered device identity (null
 * when ~/.claude.json is absent, in which case no metadata is sent).
 */
interface BillingContext {
	sessionId?: string;
	device: DeviceIdentity | null;
}

function isObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

function isClaudeModel(model: unknown): model is string {
	return typeof model === "string" && model.toLowerCase().includes("claude");
}

function isOptionalString(value: unknown): value is string | undefined {
	return value === undefined || typeof value === "string";
}

function isContentBlock(value: unknown): value is ContentBlock {
	return (
		isObject(value) &&
		isOptionalString("type" in value ? value.type : undefined) &&
		isOptionalString("text" in value ? value.text : undefined)
	);
}

function isWireContent(value: unknown): value is WireMessage["content"] {
	return (
		isOptionalString(value) ||
		(Array.isArray(value) && value.every(isContentBlock))
	);
}

function isWireMessage(value: unknown): value is WireMessage {
	return (
		isObject(value) &&
		isOptionalString("role" in value ? value.role : undefined) &&
		isWireContent("content" in value ? value.content : undefined)
	);
}

function entryText(entry: unknown): string {
	if (typeof entry === "string") {
		return entry;
	}
	if (isObject(entry) && "text" in entry && typeof entry.text === "string") {
		return entry.text;
	}
	return "";
}

function cacheControlOf(entry: unknown): CacheControl | undefined {
	if (!isObject(entry) || !("cache_control" in entry)) {
		return undefined;
	}
	const cacheControl = entry.cache_control;
	return isObject(cacheControl) || cacheControl === null
		? cacheControl
		: undefined;
}

/** Narrow a payload to a Claude model request with a system array. */
function parseClaudeRequest(payload: unknown): ClaudeRequest | undefined {
	if (!isObject(payload) || !("model" in payload)) {
		return undefined;
	}
	if (!isClaudeModel(payload.model) || !("messages" in payload)) {
		return undefined;
	}
	const messages = payload.messages;
	if (!Array.isArray(messages) || !messages.every(isWireMessage)) {
		return undefined;
	}
	// A missing or non-array system has no legacy identity: not OAuth.
	if (!("system" in payload) || !Array.isArray(payload.system)) {
		return undefined;
	}
	const system: ReadonlyArray<unknown> = payload.system;
	return { payload, system, messages };
}

/**
 * Whether the system blocks mark an OAuth request that still needs signing.
 * pi's legacy identity signals OAuth mode (a plain API-key request has no such
 * block); a billing header means the request was already transformed.
 */
function needsBilling(system: ReadonlyArray<unknown>): boolean {
	if (system.some((e) => entryText(e).startsWith(BILLING_PREFIX))) {
		return false;
	}
	return system.some((e) => entryText(e) === LEGACY_IDENTITY);
}

/** Every non-empty system text except pi's legacy identity, in order. */
function relocatedTexts(system: ReadonlyArray<unknown>): Array<RelocatedText> {
	const moved: Array<RelocatedText> = [];
	for (const entry of system) {
		const text = entryText(entry);
		if (text.length > 0 && text !== LEGACY_IDENTITY) {
			moved.push({ text, cacheControl: cacheControlOf(entry) });
		}
	}
	return moved;
}

/**
 * The new system array: the billing block, then the Agent SDK identity with
 * the cache breakpoint pi had put on its legacy identity.
 */
function signedSystem(
	billingHeader: string,
	identityCacheControl: CacheControl | undefined,
) {
	return [
		{ type: "text", text: billingHeader },
		{
			type: "text",
			text: AGENT_SDK_IDENTITY,
			...(identityCacheControl
				? { cache_control: identityCacheControl }
				: null),
		},
	];
}

/**
 * Prepend the relocated system text to the first user message as one block
 * that carries the last relocated cache breakpoint.
 */
function prependToFirstUserMessage(
	messages: Array<WireMessage>,
	moved: ReadonlyArray<RelocatedText>,
): void {
	if (moved.length === 0) {
		return;
	}
	const firstUser = messages.find((m) => m.role === "user");
	if (!firstUser) {
		return;
	}
	const prefixCacheControl = moved.findLast(
		(entry) => entry.cacheControl !== undefined,
	)?.cacheControl;
	const prefixBlock = {
		type: "text",
		text: moved.map((entry) => entry.text).join("\n\n"),
		...(prefixCacheControl ? { cache_control: prefixCacheControl } : null),
	};
	const content = firstUser.content;
	if (typeof content === "string") {
		firstUser.content = [prefixBlock, { type: "text", text: content }];
	} else if (Array.isArray(content)) {
		content.unshift(prefixBlock);
	}
}

/**
 * Body fingerprint real CC sends; the cch digest covers it because the
 * checksum is resolved after serialization over this exact body.
 */
function addDeviceMetadata(
	payload: object,
	device: DeviceIdentity,
	sessionId: string | undefined,
): void {
	const userId = JSON.stringify({
		device_id: device.deviceId,
		account_uuid: device.accountUuid,
		session_id: sessionId ?? "",
	});
	const metadata = "metadata" in payload ? payload.metadata : undefined;
	Object.assign(payload, {
		metadata: isObject(metadata)
			? { ...metadata, user_id: userId }
			: { user_id: userId },
	});
}

/**
 * Transform an Anthropic OAuth request so Anthropic bills it to the Claude
 * Pro/Max subscription instead of pay-as-you-go / "extra usage".
 *
 * pi opens OAuth requests with its legacy Claude Code identity at system[0],
 * followed by whatever system prompt the agent supplied. This function:
 *
 * - Prepends the `x-anthropic-billing-header` block as system[0], including
 *   the prompt/turn stamps real CC sends (cc_prompt_id and friends).
 * - Swaps pi's legacy identity for the Agent SDK identity Claude Code sends
 *   (system[1]).
 * - Relocates every other system block (pi's prompt, other extensions' prompts)
 *   into the first user message. This move is mandatory: a live test confirmed
 *   that leaving any third-party system block in system[] makes Anthropic bill
 *   the request as extra usage.
 * - Adds `metadata.user_id` (device_id/account_uuid/session_id) when a device
 *   identity was discovered, matching the body fingerprint real CC sends.
 *
 * Returns the mutated payload when transformed, or undefined to leave it
 * unchanged (non-Claude requests, non-OAuth requests, already-transformed).
 */
export function injectBillingHeader(
	payload: unknown,
	ctx: BillingContext = { device: null },
): object | undefined {
	const request = parseClaudeRequest(payload);
	if (!request || !needsBilling(request.system)) {
		return undefined;
	}
	const { system, messages } = request;

	const turn = nextTurn(ctx.sessionId ?? "session", messages);
	const billingHeader = buildBillingHeaderValue(
		messages,
		getCliVersion(),
		getEntrypoint(),
		turn,
	);

	// Drop pi's legacy identity and relocate every other system block (pi's real
	// prompt, etc.) into the first user message. Preserve Pi's cache breakpoints:
	// the identity marker moves to the replacement identity, while the final
	// relocated system marker moves with the combined prompt prefix.
	const identityCacheControl = cacheControlOf(
		system.find((entry) => entryText(entry) === LEGACY_IDENTITY),
	);
	const moved = relocatedTexts(system);
	request.payload.system = signedSystem(billingHeader, identityCacheControl);
	prependToFirstUserMessage(messages, moved);

	if (ctx.device) {
		addDeviceMetadata(request.payload, ctx.device, ctx.sessionId);
	}
	return request.payload;
}
