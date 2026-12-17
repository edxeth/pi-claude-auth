import {
	buildBillingHeaderValue,
	getCliVersion,
	getEntrypoint,
} from "./signing.ts";
import type { DeviceIdentity } from "./device-id.ts";
import { nextTurn } from "./turn.ts";
import { roleIs, wireObject } from "./wire-message.ts";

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

/**
 * The parts of a Claude request that the billing transform reads and
 * rewrites. `payload` is the request object itself, mutated in place.
 */
interface ClaudeRequest {
	readonly payload: { system?: unknown };
	readonly system: ReadonlyArray<unknown>;
	readonly messages: ReadonlyArray<unknown>;
}

/** The request fields the transform reads, each with one plain member read. */
interface PayloadFields {
	system?: unknown;
	readonly model?: unknown;
	readonly messages?: unknown;
	readonly metadata?: unknown;
}

/** A system block that moves into the first user message. */
interface RelocatedText {
	readonly text: string;
	/** The block's `cache_control` as sent (any value), if it had one. */
	readonly cacheControl: unknown;
}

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

function entryText(entry: unknown): string {
	if (typeof entry === "string") {
		return entry;
	}
	if (isObject(entry)) {
		const block: { readonly text?: unknown } = entry;
		const text = block.text;
		if (typeof text === "string") {
			return text;
		}
	}
	return "";
}

/** Text with its block's `cache_control` as sent (any value; undefined when absent). */
function withCacheControl(entry: unknown, text: string): RelocatedText {
	if (!isObject(entry)) {
		return { text, cacheControl: undefined };
	}
	const block: { readonly cache_control?: unknown } = entry;
	return { text, cacheControl: block.cache_control };
}

/** Narrow a payload to a Claude model request with a system array. */
function parseClaudeRequest(payload: unknown): ClaudeRequest | undefined {
	if (!isObject(payload)) {
		return undefined;
	}
	const fields: PayloadFields = payload;
	if (!isClaudeModel(fields.model)) {
		return undefined;
	}
	const messages = fields.messages;
	if (!Array.isArray(messages)) {
		return undefined;
	}
	const wireMessages: ReadonlyArray<unknown> = messages;
	// A missing or non-array system has no legacy identity: not OAuth.
	const system: unknown = fields.system;
	if (!Array.isArray(system)) {
		return undefined;
	}
	const systemEntries: ReadonlyArray<unknown> = system;
	return { payload: fields, system: systemEntries, messages: wireMessages };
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
			moved.push(withCacheControl(entry, text));
		}
	}
	return moved;
}

/**
 * The new system array: the billing block, then the Agent SDK identity with
 * the cache breakpoint pi had put on its legacy identity.
 */
function signedSystem(billingHeader: string, legacyIdentity: unknown) {
	const identityCacheControl = withCacheControl(
		legacyIdentity,
		LEGACY_IDENTITY,
	).cacheControl;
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
	messages: ReadonlyArray<unknown>,
	moved: ReadonlyArray<RelocatedText>,
): void {
	if (moved.length === 0) {
		return;
	}
	const found = messages.find((m) => roleIs(m, "user"));
	if (found === undefined) {
		return;
	}
	// Defined here, so only a primitive is skipped; its fields read undefined.
	const firstUser = wireObject(found, "content");
	if (firstUser === undefined) {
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
	const message: { content?: unknown } = firstUser;
	const content = message.content;
	if (typeof content === "string") {
		message.content = [prefixBlock, { type: "text", text: content }];
	} else if (Array.isArray(content)) {
		content.unshift(prefixBlock);
	}
}

/**
 * Body fingerprint real CC sends; the cch digest covers it because the
 * checksum is resolved after serialization over this exact body.
 */
function addDeviceMetadata(
	payload: PayloadFields,
	device: DeviceIdentity,
	sessionId: string | undefined,
): void {
	const userId = JSON.stringify({
		device_id: device.deviceId,
		account_uuid: device.accountUuid,
		session_id: sessionId ?? "",
	});
	const metadata = payload.metadata;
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
	const legacyIdentity = system.find(
		(entry) => entryText(entry) === LEGACY_IDENTITY,
	);
	const moved = relocatedTexts(system);
	request.payload.system = signedSystem(billingHeader, legacyIdentity);
	prependToFirstUserMessage(messages, moved);

	if (ctx.device) {
		addDeviceMetadata(request.payload, ctx.device, ctx.sessionId);
	}
	return request.payload;
}
