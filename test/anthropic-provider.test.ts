import { afterEach, describe, expect, it } from "bun:test";
import {
	createAssistantMessageEventStream,
	normalizeContext,
} from "@earendil-works/pi-ai";
import type {
	AnthropicOptions,
	Api,
	Model,
	Provider,
	SimpleStreamOptions,
	StreamOptions,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { Type } from "typebox";
import { Writable } from "node:stream";
import { createAnthropicStreamOverlay } from "../src/anthropic-provider.ts";
import type { AnthropicStreamOverlay } from "../src/anthropic-provider.ts";
import { closeLogger, initLogger } from "../src/logger.ts";
import { parseJson, parseShape } from "./helpers/shape.ts";

type RecordedCall =
	| { method: "stream"; options: StreamOptions | undefined }
	| { method: "streamSimple"; options: SimpleStreamOptions | undefined };

type RecordingProvider = Provider & { calls: Array<RecordedCall> };

const MODEL: Model<Api> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200_000,
	maxTokens: 64_000,
};

const EMPTY_CONTEXT = normalizeContext({ messages: [] });

const BUILTIN_ANTHROPIC = (() => {
	const provider = builtinProviders().find((entry) => entry.id === "anthropic");
	if (!provider) {
		throw new Error("pi-ai has no built-in anthropic provider");
	}
	return provider;
})();

/**
 * A provider that records delegated calls and answers with an empty stream.
 * Only `id`/`stream`/`streamSimple` matter for the overlay; auth comes from
 * pi's built-in Anthropic provider.
 */
function recordingProvider(id = "anthropic"): RecordingProvider {
	const calls: Array<RecordedCall> = [];
	return {
		id,
		name: id,
		auth: BUILTIN_ANTHROPIC.auth,
		getModels: () => [],
		stream(_model, _context, options) {
			calls.push({ method: "stream", options });
			return createAssistantMessageEventStream();
		},
		streamSimple(_model, _context, options) {
			calls.push({ method: "streamSimple", options });
			return createAssistantMessageEventStream();
		},
		calls,
	};
}

function overlayOver(fake: RecordingProvider): AnthropicStreamOverlay {
	return createAnthropicStreamOverlay(fake);
}

/** The options of the one delegated call, checked to have used `method`. */
function onlyCallOptions(
	fake: RecordingProvider,
	method: RecordedCall["method"],
): StreamOptions | undefined {
	expect(fake.calls).toHaveLength(1);
	const [call] = fake.calls;
	expect(call.method).toBe(method);
	return call.options;
}

/**
 * Api-shaped options: Anthropic-specific fields on the simple entry point,
 * which pi's composer routes to one handler. `toolChoice` differs between the
 * two shapes and no test sets it.
 */
type ApiShapedOptions = Omit<AnthropicOptions, "toolChoice">;

function apiShaped(options: ApiShapedOptions): ApiShapedOptions {
	return options;
}

describe("createAnthropicStreamOverlay", () => {
	afterEach(() => {
		delete process.env.ENABLE_PROMPT_CACHING_1H;
	});

	it("rejects a non-anthropic base provider", () => {
		expect(() =>
			createAnthropicStreamOverlay(recordingProvider("openai")),
		).toThrow(/cannot overlay/);
	});

	it("declares the anthropic-messages api and only a streamSimple handler", () => {
		const overlay = overlayOver(recordingProvider());
		expect(overlay.api).toBe("anthropic-messages");
		expect(typeof overlay.streamSimple).toBe("function");
		// No models/baseUrl/oauth: the built-in provider must stay the base for
		// the catalog and /login.
		expect(overlay).not.toHaveProperty("models");
		expect(overlay).not.toHaveProperty("baseUrl");
		expect(overlay).not.toHaveProperty("oauth");
	});

	it("passes API-key requests through to the built-in provider unchanged", () => {
		const fake = recordingProvider();
		const overlay = overlayOver(fake);
		const opts = { apiKey: "sk-ant-api03-realapikey" };

		overlay.streamSimple(MODEL, EMPTY_CONTEXT, opts);

		// Same object reference: the overlay must not merge anything for API keys.
		expect(onlyCallOptions(fake, "streamSimple")).toBe(opts);
	});

	it("passes through when no options are given", () => {
		const fake = recordingProvider();
		const overlay = overlayOver(fake);

		overlay.streamSimple(MODEL, EMPTY_CONTEXT, undefined);

		expect(onlyCallOptions(fake, "streamSimple")).toBeUndefined();
	});

	it("routes simple-shaped OAuth requests through streamSimple with Claude Code options merged", () => {
		const fake = recordingProvider();
		const overlay = overlayOver(fake);

		overlay.streamSimple(MODEL, EMPTY_CONTEXT, {
			apiKey: "sk-ant-oat-xyz",
			reasoning: "high",
		});

		const merged = onlyCallOptions(fake, "streamSimple");
		expect(merged).toMatchObject({ reasoning: "high" }); // simple fields survive the merge
		expect(merged?.headers?.["user-agent"]).toMatch(
			/^claude-cli\/.*\(external, /,
		);
		expect(merged?.headers?.["x-app"]).toBe("cli");
		expect(typeof merged?.fetch).toBe("function");
		expect(typeof merged?.onPayload).toBe("function");
	});

	it("routes api-shaped options through the api-shaped stream entry point", () => {
		const fake = recordingProvider();
		const overlay = overlayOver(fake);

		overlay.streamSimple(
			MODEL,
			EMPTY_CONTEXT,
			apiShaped({
				apiKey: "sk-ant-api03-realapikey",
				thinkingEnabled: true,
				thinkingBudgetTokens: 2048,
			}),
		);

		// The api-shaped entry point keeps the caller's thinking options
		// authoritative instead of re-deriving them from a reasoning level.
		expect(onlyCallOptions(fake, "stream")).toMatchObject({
			thinkingEnabled: true,
			thinkingBudgetTokens: 2048,
		});
	});

	it("merges Claude Code options for api-shaped OAuth requests too", () => {
		const fake = recordingProvider();
		const overlay = overlayOver(fake);

		overlay.streamSimple(
			MODEL,
			EMPTY_CONTEXT,
			apiShaped({ apiKey: "sk-ant-oat-xyz", effort: "high" }),
		);

		const merged = onlyCallOptions(fake, "stream");
		expect(merged).toMatchObject({ effort: "high" });
		expect(merged?.headers?.["user-agent"]).toMatch(
			/^claude-cli\/.*\(external, /,
		);
		expect(typeof merged?.fetch).toBe("function");
		expect(typeof merged?.onPayload).toBe("function");
	});

	it("runs an existing onPayload before injecting the billing header", async () => {
		const fake = recordingProvider();
		const overlay = overlayOver(fake);

		const seen: Array<unknown> = [];
		const priorTransform = (payload: unknown) => {
			seen.push(payload);
			if (typeof payload !== "object" || payload === null) {
				throw new Error("onPayload received a non-object payload");
			}
			return { ...payload, priorRan: true };
		};

		overlay.streamSimple(MODEL, EMPTY_CONTEXT, {
			apiKey: "sk-ant-oat-xyz",
			onPayload: priorTransform,
		});
		const onPayload = fake.calls[0].options?.onPayload;
		if (!onPayload) {
			throw new Error("the merged options carry no onPayload");
		}

		const base = {
			model: "claude-haiku-4-5",
			max_tokens: 64,
			stream: true,
			system: [
				{
					type: "text",
					text: "You are Claude Code, Anthropic's official CLI for Claude.",
				},
			],
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
		};
		const result = parseShape(
			Type.Object({
				priorRan: Type.Boolean(),
				system: Type.Array(Type.Object({ text: Type.String() })),
			}),
			await onPayload(base, MODEL),
		);

		expect(seen).toHaveLength(1); // the prior transform ran on the original payload
		expect(result.priorRan).toBe(true); // its output was preserved
		expect(result.system[0].text).toContain("x-anthropic-billing-header"); // billing injected after
	});

	it("leaves a payload with a null message as is and logs a redacted billing error", async () => {
		// A null message fails the transform with the TypeError a plain `m.role`
		// read gives; the payload goes out unsigned rather than half-rewritten.
		const lines: Array<string> = [];
		initLogger({
			stream: new Writable({
				write(chunk, _encoding, done) {
					lines.push(String(chunk));
					done();
				},
			}),
		});
		const fake = recordingProvider();
		overlayOver(fake).streamSimple(MODEL, EMPTY_CONTEXT, {
			apiKey: "sk-ant-oat-xyz",
		});
		const onPayload = fake.calls[0].options?.onPayload;
		if (!onPayload) {
			throw new Error("the merged options carry no onPayload");
		}
		const system = [
			{
				type: "text",
				text: "You are Claude Code, Anthropic's official CLI for Claude.",
			},
			{ type: "text", text: "Pi prompt." },
		];
		const base = { model: "claude-haiku-4-5", system, messages: [null] };

		try {
			expect(await onPayload(base, MODEL)).toBeUndefined();
		} finally {
			// Close, never re-init: re-initializing would truncate a debug
			// file the caller's own PI_CLAUDE_AUTH_DEBUG names.
			closeLogger();
		}

		expect(base.system).toBe(system);
		expect(system).toHaveLength(2);
		// One error event per failed transform; the debug log is meant for bug
		// reports, so it records that the error had text but never the text, nor
		// the token.
		const LogLine = Type.Object(
			{
				ts: Type.String(),
				event: Type.Literal("billing_header_error"),
				error: Type.Literal("redacted"),
				errorLength: Type.Number({ exclusiveMinimum: 0 }),
			},
			{ additionalProperties: false },
		);
		expect(lines).toHaveLength(1);
		parseJson(LogLine, lines[0]);
		expect(lines[0]).not.toContain("role");
		expect(lines[0]).not.toContain("sk-ant-oat-xyz");
	});

	it("maps Claude Code's one-hour cache env var to Pi's long retention", () => {
		process.env.ENABLE_PROMPT_CACHING_1H = "1";
		const fake = recordingProvider();
		const overlay = overlayOver(fake);

		overlay.streamSimple(MODEL, EMPTY_CONTEXT, {
			apiKey: "sk-ant-oat-xyz",
			cacheRetention: "short",
		});

		expect(fake.calls[0].options?.cacheRetention).toBe("long");
	});

	it("does not change cache retention when the env var is disabled", () => {
		process.env.ENABLE_PROMPT_CACHING_1H = "0";
		const fake = recordingProvider();
		const overlay = overlayOver(fake);

		overlay.streamSimple(MODEL, EMPTY_CONTEXT, {
			apiKey: "sk-ant-oat-xyz",
			cacheRetention: "short",
		});

		expect(fake.calls[0].options?.cacheRetention).toBe("short");
	});
});
