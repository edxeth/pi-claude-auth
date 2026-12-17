import { afterEach, beforeEach, expect, test } from "bun:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { normalizeTransportError } from "../src/transport-errors.ts";
import { scopeEnv } from "./helpers/env.ts";

const TRANSPORT_ONLY = "PI_CLAUDE_AUTH_TRANSPORT_ONLY";

// Every test starts in the default mode, whatever the developer shell exports;
// transport-only tests opt in themselves.
let restoreEnv: () => void;
beforeEach(() => {
	restoreEnv = scopeEnv([TRANSPORT_ONLY]);
});
afterEach(() => {
	restoreEnv();
});

function failed(errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-sonnet-4-5",
		stopReason: "error",
		errorMessage,
		timestamp: 1,
		content: [{ type: "text", text: "Partial output" }],
		usage: {
			input: 10,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 11,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

// Source: the observed Anthropic SSE api_error contract. Text may be bare for
// transport exceptions; the provider's error type takes precedence in envelopes.
test.each([
	"connection reset by peer",
	"read tcp [2001:db8::1]:12345->[2001:db8::2]:443: read: connection reset by peer",
	"ECONNRESET",
	"read ECONNRESET",
	"unexpected EOF",
])("normalizes only the diagnostic for transport failure: %s", (text) => {
	for (const original of [
		text,
		JSON.stringify({
			type: "error",
			error: { type: "api_error", message: text },
		}),
	]) {
		const message = failed(original);
		const before = structuredClone(message);
		const result = normalizeTransportError({ type: "message_end", message });
		expect(result?.message).toEqual({
			...before,
			errorMessage: `connection error: ${original}`,
		});
		expect(message).toEqual(before);
		const normalized = result?.message;
		if (normalized?.role !== "assistant") {
			throw new Error(
				"Transport failure was not normalized to an assistant message",
			);
		}
		expect(normalized.content).toBe(message.content);
	}
});

test("normalization is idempotent and preserves the raw JSON diagnostic", () => {
	const message = failed(
		'{"type":"error","error":{"type":"api_error","message":"unexpected EOF"}}',
	);
	const result = normalizeTransportError({ type: "message_end", message });
	if (!result?.message) {
		throw new Error("Transport failure was not normalized");
	}
	expect(
		normalizeTransportError({ type: "message_end", message: result.message }),
	).toBeUndefined();
});

test.each([
	"",
	"Connection error.",
	"503 service unavailable",
	"The request was blocked by a safety classifier",
	"Anthropic performed an unsupported mid-output model fallback",
	"prompt is too long",
	"input contains the words connection reset by peer",
	"unexpected EOF while parsing input JSON",
	"401 authentication error: connection reset by peer",
	'{"type":"error","error":{"type":"authentication_error","message":"unexpected EOF"}}',
	'{"type":"error","error":{"type":"permission_error","message":"connection reset by peer"}}',
	'{"type":"error","error":{"type":"invalid_request_error","message":"ECONNRESET"}}',
	'{"type":"error","error":{"type":"rate_limit_error","message":"unexpected EOF"}}',
	'{"type":"error","error":{"type":"api_error","message":"billing: unexpected EOF"}}',
	'{"type":"error","error":{"type":"api_error","message":null}}',
	'{"type":"error","error":{"type":"api_error"}}',
	'{"type":"error","error":{"message":"unexpected EOF"}}',
	'{"type":"error","error":null}',
	'{"type":"error","error":[]}',
	'{"error":{"type":"api_error","message":"unexpected EOF"}}',
	'{"type":"other","error":{"type":"api_error","message":"unexpected EOF"}}',
	'{"type":"error","error":{"type":"api_error","message":"unexpected EOF"',
	'{"type":"content_block_delta","delta":{"type":"signature_delta","signature":"fixture"}}\n{"type":"error","error":{"type":"api_error","message":"connection reset by peer"}}',
	"null",
	'["unexpected EOF"]',
])("leaves unrelated, permanent or malformed errors unchanged: %s", (error) => {
	expect(
		normalizeTransportError({ type: "message_end", message: failed(error) }),
	).toBeUndefined();
});

test("does not change other providers, APIs, successful responses or cancellation", () => {
	const base = failed("unexpected EOF");
	const missingError = failed("");
	delete missingError.errorMessage;
	const messages: Array<AssistantMessage> = [
		{ ...base, provider: "openai" },
		{ ...base, provider: "anthropic-kiro" },
		{ ...base, api: "openai-responses" },
		{ ...base, stopReason: "stop" },
		{ ...base, stopReason: "toolUse" },
		{ ...base, stopReason: "aborted" },
		{ ...base, stopReason: "length" },
		missingError,
	];
	for (const message of messages) {
		expect(
			normalizeTransportError({ type: "message_end", message }),
		).toBeUndefined();
	}
});

test("does not treat user content or tool failures as model transport failures", () => {
	expect(
		normalizeTransportError({
			type: "message_end",
			message: {
				role: "user",
				content: "connection reset by peer",
				timestamp: 1,
			},
		}),
	).toBeUndefined();
	expect(
		normalizeTransportError({
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId: "call_fixture",
				toolName: "bash",
				content: [{ type: "text", text: "unexpected EOF" }],
				isError: true,
				timestamp: 1,
			},
		}),
	).toBeUndefined();
});

const TRANSPORT_FAILURES = [
	"connection reset by peer",
	"read tcp [2001:db8::1]:12345->[2001:db8::2]:443: read: connection reset by peer",
	"ECONNRESET",
	"read ECONNRESET",
	"unexpected EOF",
].flatMap((text) => [
	text,
	JSON.stringify({
		type: "error",
		error: { type: "api_error", message: text },
	}),
]);

// Requirement: with PI_CLAUDE_AUTH_TRANSPORT_ONLY=1 a transport failure the
// running Pi already retries stays byte-identical, and one it does not retry
// keeps the legacy normalization. Pi releases differ in which diagnostics they
// retry (older ones miss some, like a bare unexpected EOF), so the reference is
// Pi's public classifier, not a fixed list.
test.each(TRANSPORT_FAILURES)(
	"transport-only mode defers to Pi's retry classifier: %s",
	(text) => {
		process.env[TRANSPORT_ONLY] = "1";
		const message = failed(text);
		const result = normalizeTransportError({ type: "message_end", message });
		if (isRetryableAssistantError(message)) {
			expect(result).toBeUndefined();
		} else {
			expect(result?.message).toEqual({
				...failed(text),
				errorMessage: `connection error: ${text}`,
			});
		}
	},
);

// Pins the installed dev-dependency Pi (pi-ai 1.10.0): these it retries, so
// transport-only mode leaves them untouched.
test.each([
	"connection reset by peer",
	"ECONNRESET",
	"read ECONNRESET",
	'{"type":"error","error":{"type":"api_error","message":"unexpected EOF"}}',
])(
	"transport-only mode leaves errors the installed Pi retries untouched: %s",
	(text) => {
		expect(isRetryableAssistantError(failed(text))).toBe(true);
		process.env[TRANSPORT_ONLY] = "1";
		expect(
			normalizeTransportError({ type: "message_end", message: failed(text) }),
		).toBeUndefined();
	},
);

// Requirement: a bare "unexpected EOF" is not retryable for the installed Pi,
// so transport-only mode keeps the normalization that makes Pi retry it.
test("transport-only mode still normalizes a bare unexpected EOF", () => {
	expect(isRetryableAssistantError(failed("unexpected EOF"))).toBe(false);
	process.env[TRANSPORT_ONLY] = "1";
	expect(
		normalizeTransportError({
			type: "message_end",
			message: failed("unexpected EOF"),
		})?.message,
	).toEqual({
		...failed("unexpected EOF"),
		errorMessage: "connection error: unexpected EOF",
	});
});

// Requirement: only the exact value "1" opts in; any other value keeps the
// default normalization even for errors Pi already retries.
test.each(["", "0", "true", " 1", "1 "])(
	"other PI_CLAUDE_AUTH_TRANSPORT_ONLY values keep the default mode: %p",
	(value) => {
		expect(isRetryableAssistantError(failed("ECONNRESET"))).toBe(true);
		process.env[TRANSPORT_ONLY] = value;
		expect(
			normalizeTransportError({
				type: "message_end",
				message: failed("ECONNRESET"),
			})?.message,
		).toEqual({
			...failed("ECONNRESET"),
			errorMessage: "connection error: ECONNRESET",
		});
	},
);
