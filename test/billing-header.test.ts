import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Type } from "typebox";
import { injectBillingHeader } from "../src/transforms.ts";
import { parseShape } from "./helpers/shape.ts";

const LEGACY_IDENTITY =
	"You are Claude Code, Anthropic's official CLI for Claude.";
const AGENT_SDK_IDENTITY =
	"You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const BILLING_PREFIX = "x-anthropic-billing-header";

const TextBlocks = Type.Array(Type.Object({ text: Type.String() }));
const SystemOnly = Type.Object({ system: TextBlocks });
const WithMetadata = Type.Object({
	metadata: Type.Optional(
		Type.Object({
			trace: Type.Optional(Type.String()),
			user_id: Type.Optional(Type.String()),
		}),
	),
});
const Relocated = Type.Object({
	system: TextBlocks,
	messages: Type.Array(
		Type.Object({
			role: Type.String(),
			content: Type.Array(
				Type.Object({ type: Type.String(), text: Type.String() }),
			),
		}),
	),
});

interface WireMessage {
	role: string;
	content:
		| string
		| Array<{ type: string; text?: string; tool_use_id?: string }>;
}

interface PayloadOverrides {
	model?: string;
	messages?: Array<WireMessage>;
	metadata?: { trace: string };
}

function claudePayload(overrides: PayloadOverrides = {}) {
	return {
		model: "claude-sonnet-4-5",
		system: [{ type: "text", text: LEGACY_IDENTITY }],
		messages: [
			{ role: "user", content: [{ type: "text", text: "Say hello." }] },
		],
		...overrides,
	};
}

function promptIdOf(block: { text: string }): string | undefined {
	return block.text.match(/cc_prompt_id=([0-9a-f-]{36});/)?.[1];
}

describe("injectBillingHeader", () => {
	beforeEach(() => {
		process.env.ANTHROPIC_CLI_VERSION = "1.2.3";
	});
	afterEach(() => {
		delete process.env.ANTHROPIC_CLI_VERSION;
	});

	describe("guard clauses", () => {
		it("does nothing for non-Claude models", () => {
			expect(
				injectBillingHeader(claudePayload({ model: "gpt-5" })),
			).toBeUndefined();
		});

		it("does nothing when messages is not an array", () => {
			expect(
				injectBillingHeader({
					model: "claude-sonnet-4-5",
					system: [],
					messages: "nope",
				}),
			).toBeUndefined();
		});

		it("does nothing outside OAuth mode (no legacy identity block)", () => {
			// A plain API-key request: system has pi's own prompt, not the identity.
			expect(
				injectBillingHeader({
					model: "claude-sonnet-4-5",
					system: [{ type: "text", text: "You are a helpful assistant." }],
					messages: [{ role: "user", content: "hi" }],
				}),
			).toBeUndefined();
		});

		it("is idempotent (does not inject twice)", () => {
			const once = parseShape(SystemOnly, injectBillingHeader(claudePayload()));
			expect(once).toBeDefined();
			// Running the already-injected payload through again must be a no-op.
			expect(injectBillingHeader(once)).toBeUndefined();
		});
	});

	describe("injection + system handling", () => {
		it("prepends the billing header and swaps the legacy identity for the Agent SDK line", () => {
			const out = parseShape(
				Type.Object({
					system: Type.Array(
						Type.Object({ type: Type.String(), text: Type.String() }),
					),
				}),
				injectBillingHeader(claudePayload()),
			);
			expect(out.system[0].text.startsWith(BILLING_PREFIX)).toBe(true);
			expect(out.system[1].text).toBe(AGENT_SDK_IDENTITY);
			// The legacy identity pi sent is dropped entirely.
			expect(out.system.some((e) => e.text === LEGACY_IDENTITY)).toBe(false);
		});

		it("formats the header as cc_version / cc_entrypoint / cch plus prompt and turn stamps", () => {
			const out = parseShape(SystemOnly, injectBillingHeader(claudePayload()));
			const header = out.system[0].text;
			// Field order matches real 2.1.295 first-party traffic. The cch is a
			// placeholder; the wrapped transport resolves it post-serialization.
			expect(header).toMatch(
				/^x-anthropic-billing-header: cc_version=1\.2\.3\.\d{3}; cc_entrypoint=sdk-cli; cch=00000; cc_prompt_id=[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}; cc_turn_origin=sdk; cc_prompt_index=\d+; cc_turn_index=\d+;$/,
			);
		});

		it("stamps the first prompt of a session as index 0, turn 1", () => {
			const out = parseShape(
				SystemOnly,
				injectBillingHeader(claudePayload(), {
					sessionId: "turn-shape",
					device: null,
				}),
			);
			expect(out.system[0].text).toContain("cc_prompt_index=0;");
			expect(out.system[0].text).toContain("cc_turn_index=1;");
		});

		it("advances the turn within one prompt and starts a new one per user message", () => {
			const ctx = { sessionId: "turn-tracking", device: null };
			const first = parseShape(
				SystemOnly,
				injectBillingHeader(claudePayload(), ctx),
			);
			// Tool-result continuation: same prompt, next turn.
			const continuation = parseShape(
				SystemOnly,
				injectBillingHeader(
					claudePayload({
						messages: [
							{ role: "user", content: [{ type: "text", text: "Say hello." }] },
							{ role: "assistant", content: [{ type: "text", text: "Hi." }] },
							{
								role: "user",
								content: [{ type: "tool_result", tool_use_id: "t1" }],
							},
						],
					}),
					ctx,
				),
			);
			// A new user text prompt: prompt index advances, prompt id changes.
			const second = parseShape(
				SystemOnly,
				injectBillingHeader(
					claudePayload({
						messages: [
							{ role: "user", content: [{ type: "text", text: "Say hello." }] },
							{ role: "assistant", content: [{ type: "text", text: "Hi." }] },
							{
								role: "user",
								content: [{ type: "text", text: "Now goodbye." }],
							},
						],
					}),
					ctx,
				),
			);

			expect(first.system[0].text).toContain("cc_prompt_index=0;");
			expect(continuation.system[0].text).toContain("cc_turn_index=2;");
			expect(promptIdOf(continuation.system[0])).toBe(
				promptIdOf(first.system[0]),
			);
			expect(second.system[0].text).toContain("cc_prompt_index=1;");
			expect(second.system[0].text).toContain("cc_turn_index=1;");
			expect(promptIdOf(second.system[0])).not.toBe(
				promptIdOf(first.system[0]),
			);
		});

		it("relocates third-party system text into the first user message (array content)", () => {
			const payload = {
				model: "claude-sonnet-4-5",
				system: [
					{ type: "text", text: LEGACY_IDENTITY },
					{ type: "text", text: "You are pi, a coding agent." },
				],
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: "Do the thing." }],
					},
				],
			};
			const out = parseShape(Relocated, injectBillingHeader(payload));
			// Only billing header + Agent SDK identity remain in system[].
			expect(out.system.map((e) => e.text)).toEqual([
				expect.stringMatching(new RegExp(`^${BILLING_PREFIX}`)),
				AGENT_SDK_IDENTITY,
			]);
			// pi's prompt was prepended to the first user message's content blocks.
			const firstUserContent = out.messages[0].content;
			expect(firstUserContent[0].text).toBe("You are pi, a coding agent.");
			expect(firstUserContent[1].text).toBe("Do the thing.");
		});

		it("relocates third-party system text into the first user message (string content)", () => {
			const payload = {
				model: "claude-sonnet-4-5",
				system: [
					{ type: "text", text: LEGACY_IDENTITY },
					{ type: "text", text: "Extra system instructions." },
				],
				messages: [{ role: "user", content: "Hello there." }],
			};
			const out = parseShape(Relocated, injectBillingHeader(payload));
			expect(out.system.length).toBe(2);
			const firstUser = out.messages.find((m) => m.role === "user");
			expect(firstUser).toBeDefined();
			if (!firstUser) {
				return;
			}
			expect(firstUser.content.map((block) => block.text)).toEqual([
				"Extra system instructions.",
				"Hello there.",
			]);
		});

		it("preserves one-hour cache controls while relocating system text", () => {
			const oneHour = { type: "ephemeral", ttl: "1h" };
			const payload = {
				model: "claude-sonnet-4-5",
				system: [
					{
						type: "text",
						text: LEGACY_IDENTITY,
						cache_control: oneHour,
					},
					{
						type: "text",
						text: "Stable Pi system prompt.",
						cache_control: oneHour,
					},
				],
				messages: [{ role: "user", content: "Hello." }],
			};

			const CacheControl = Type.Object({
				type: Type.String(),
				ttl: Type.String(),
			});
			const out = parseShape(
				Type.Object({
					system: Type.Array(
						Type.Object({
							text: Type.String(),
							cache_control: Type.Optional(CacheControl),
						}),
					),
					messages: Type.Array(
						Type.Object({
							content: Type.Array(
								Type.Object({
									type: Type.String(),
									text: Type.String(),
									cache_control: Type.Optional(CacheControl),
								}),
							),
						}),
					),
				}),
				injectBillingHeader(payload),
			);

			expect(out.system[0].cache_control).toBeUndefined();
			expect(out.system[1].cache_control).toEqual(oneHour);
			expect(out.messages[0].content[0]).toEqual({
				type: "text",
				text: "Stable Pi system prompt.",
				cache_control: oneHour,
			});
		});
	});

	describe("payload boundary (behavior kept from before the typed refactor)", () => {
		it("still signs a payload with a message whose role is not a string", () => {
			// Regression: whole-message type guards declined to sign payloads the
			// transform had always signed.
			const out = parseShape(
				SystemOnly,
				injectBillingHeader({
					model: "claude-sonnet-4-5",
					system: [{ type: "text", text: LEGACY_IDENTITY }],
					messages: [
						{ role: 17, content: "ignored" },
						{ role: "user", content: "hi" },
					],
				}),
			);
			expect(out.system[0].text.startsWith(BILLING_PREFIX)).toBe(true);
			expect(out.system[1].text).toBe(AGENT_SDK_IDENTITY);
		});

		it("reads message roles with a plain member read, not an 'in' probe", () => {
			// Regression: roles were probed with the `has` trap first, so a message
			// whose `has` denies the role lost the relocated system text.
			const message: { role: string; content: unknown } = {
				role: "user",
				content: "hello",
			};
			const user = new Proxy(message, {
				has: (target, key) => key !== "role" && Reflect.has(target, key),
			});
			injectBillingHeader({
				model: "claude-sonnet-4-5",
				system: [
					{ type: "text", text: LEGACY_IDENTITY },
					{ type: "text", text: "Pi prompt." },
				],
				messages: [user],
			});
			expect(user.content).toEqual([
				{ type: "text", text: "Pi prompt." },
				{ type: "text", text: "hello" },
			]);
		});

		it("passes a primitive cache_control value through unchanged", () => {
			// Regression: cache_control values that were not objects were dropped
			// from the identity and from the relocated system text.
			const out = parseShape(
				Type.Object({
					system: Type.Array(
						Type.Object({ cache_control: Type.Optional(Type.Unknown()) }),
					),
					messages: Type.Array(
						Type.Object({
							content: Type.Array(
								Type.Object({ cache_control: Type.Optional(Type.Unknown()) }),
							),
						}),
					),
				}),
				injectBillingHeader({
					model: "claude-sonnet-4-5",
					system: [
						{ type: "text", text: LEGACY_IDENTITY, cache_control: "opaque" },
						{ type: "text", text: "Pi prompt.", cache_control: "relocated" },
					],
					messages: [{ role: "user", content: "hi" }],
				}),
			);
			expect(out.system[1].cache_control).toBe("opaque");
			expect(out.messages[0].content[0].cache_control).toBe("relocated");
		});
	});

	describe("metadata.user_id device fingerprint", () => {
		it("adds the device identity with the session id, real-CC key order", () => {
			const out = parseShape(
				WithMetadata,
				injectBillingHeader(claudePayload(), {
					sessionId: "sess-1",
					device: { deviceId: "ab".repeat(32), accountUuid: "" },
				}),
			);
			expect(out.metadata?.user_id).toBe(
				JSON.stringify({
					device_id: "ab".repeat(32),
					account_uuid: "",
					session_id: "sess-1",
				}),
			);
		});

		it("sends no metadata without a device identity", () => {
			const out = parseShape(
				Type.Object({ metadata: Type.Optional(Type.Unknown()) }),
				injectBillingHeader(claudePayload(), { device: null }),
			);
			expect(out.metadata).toBeUndefined();
		});

		it("merges into existing payload metadata instead of replacing it", () => {
			const out = parseShape(
				WithMetadata,
				injectBillingHeader(claudePayload({ metadata: { trace: "keep" } }), {
					device: { deviceId: "cd".repeat(32), accountUuid: "u-1" },
				}),
			);
			expect(out.metadata?.trace).toBe("keep");
			expect(out.metadata?.user_id).toContain('"account_uuid":"u-1"');
		});
	});
});
