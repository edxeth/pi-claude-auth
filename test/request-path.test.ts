import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context, JsonObject } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DeviceIdentity } from "../src/device-id.ts";
import { createClaudeAuthExtension } from "../src/index.ts";
import { AMBIENT_EXTENSION_ENV, scopeEnv } from "./helpers/env.ts";
import { fakeFetch } from "./helpers/fake-fetch.ts";
import { createRuntimePi } from "./helpers/fake-pi.ts";
import { parseJson } from "./helpers/shape.ts";

// A fixed identity keeps the request shape independent of whether the machine
// running the tests has Claude Code installed or signed in.
const FIXTURE_IDENTITY: DeviceIdentity = {
	deviceId: "d".repeat(64),
	accountUuid: "00000000-0000-4000-8000-000000000001",
};
const loadExtension = createClaudeAuthExtension(async () => FIXTURE_IDENTITY);

/**
 * Request-behavior regression tests through the real composition layer: after
 * the extension registers its stream overlay, OAuth requests leaving pi must
 * carry the Claude Code billing header with a resolved `cch` checksum, while
 * API-key requests must stay untouched. A stubbed global fetch captures the
 * outgoing request; no network is used.
 */

const OAUTH_TOKEN = "sk-ant-oat01-test-token";
const API_KEY = "sk-ant-api03-test-key";

interface CapturedRequest {
	url: string;
	body: string;
	headers: Headers;
}

const originalFetch = globalThis.fetch;

/** Record what reached the transport: URL, body text and headers. */
async function capture(
	input: string | URL | Request,
	init?: RequestInit,
): Promise<CapturedRequest> {
	// A Request carries its own body and headers; a URL or string uses init's.
	const request = typeof input === "object" && "method" in input ? input : null;
	return {
		url: String(input),
		body:
			typeof init?.body === "string"
				? init.body
				: request
					? await request.clone().text()
					: "",
		headers: new Headers(request ? request.headers : init?.headers),
	};
}

function stubFetch(captured: Array<CapturedRequest>): typeof fetch {
	return fakeFetch(async (input, init) => {
		captured.push(await capture(input, init));
		return new Response(
			JSON.stringify({
				type: "error",
				error: { type: "api_error", message: "request-path test stub" },
			}),
			{ status: 500, headers: { "content-type": "application/json" } },
		);
	});
}

function sseEvent(type: string, fields: JsonObject = {}): string {
	return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

/** A transport that answers every request with a short successful stream. */
function successfulSseFetch(captured: Array<CapturedRequest>): typeof fetch {
	return fakeFetch(async (input, init) => {
		captured.push(await capture(input, init));
		const body =
			sseEvent("message_start", {
				message: {
					id: `msg_fixture_${captured.length}`,
					type: "message",
					role: "assistant",
					model: "claude-haiku-4-5",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 0 },
				},
			}) +
			sseEvent("content_block_start", {
				index: 0,
				content_block: { type: "text", text: "" },
			}) +
			sseEvent("content_block_delta", {
				index: 0,
				delta: { type: "text_delta", text: "OK" },
			}) +
			sseEvent("content_block_stop", { index: 0 }) +
			sseEvent("message_delta", {
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			}) +
			sseEvent("message_stop");
		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	});
}

function helloContext(): Context {
	return {
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: "hello" }],
				timestamp: 1,
			},
		],
		systemPrompt: "You are a helpful assistant.",
	};
}

describe("request behavior under the registered overlay", () => {
	let dir: string;
	let runtime: ModelRuntime;
	let captured: Array<CapturedRequest>;
	let restoreEnv: () => void;

	beforeEach(async () => {
		// Ambient debug/transport-only settings must neither redirect writes
		// nor change the wiring under test; prior values come back afterwards.
		restoreEnv = scopeEnv([
			...AMBIENT_EXTENSION_ENV,
			"PI_CODING_AGENT_DIR",
			"ANTHROPIC_CLI_VERSION",
		]);
		dir = mkdtempSync(join(tmpdir(), "pi-claude-auth-request-"));
		process.env.PI_CODING_AGENT_DIR = dir;
		process.env.ANTHROPIC_CLI_VERSION = "1.2.3";
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "models.json"), "{}");
		captured = [];
		globalThis.fetch = stubFetch(captured);

		runtime = await ModelRuntime.create({
			authPath: join(dir, "auth.json"),
			modelsPath: join(dir, "models.json"),
			modelsStorePath: join(dir, "models-store.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		await loadExtension(createRuntimePi(runtime).api);
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		rmSync(dir, { recursive: true, force: true });
		restoreEnv();
	});

	async function captureRequest(
		apiKey: string,
		sessionId = "req-path-session",
	): Promise<CapturedRequest> {
		const model = runtime
			.getModels("anthropic")
			.find((entry) => entry.id === "claude-haiku-4-5");
		if (!model) {
			throw new Error("static anthropic model missing");
		}
		const stream = runtime.streamSimple(model, helloContext(), {
			apiKey,
			sessionId,
			maxRetries: 0,
		});
		await stream.result().catch(() => undefined); // the 500 stub errors the stream; the request is what we assert on
		const request = captured[0];
		if (!request) {
			throw new Error("no request reached the transport");
		}
		return request;
	}

	it("sends Claude Code billing headers with a resolved cch on OAuth requests", async () => {
		const request = await captureRequest(OAUTH_TOKEN);

		expect(request.url).toContain("api.anthropic.com");
		expect(request.body).toContain("x-anthropic-billing-header: cc_version=");
		// The cch placeholder must be resolved to a real digest before send.
		expect(request.body).toMatch(/cch=[0-9a-f]{5};/u);
		expect(request.body).not.toContain("cch=00000");
		expect(request.headers.get("user-agent") ?? "").toMatch(
			/^claude-cli\/\d+\.\d+\.\d+ \(external, /u,
		);
		expect(request.headers.get("x-app")).toBe("cli");
	});

	it("carries the prompt/turn stamps in the billing block, matching headers, and the device fingerprint in the body", async () => {
		const request = await captureRequest(OAUTH_TOKEN, "req-path-stamps");

		expect(request.body).toMatch(
			/cc_prompt_id=[0-9a-f-]{36}; cc_turn_origin=sdk; cc_prompt_index=0; cc_turn_index=1;/u,
		);
		// The transport header mirrors the billing block's prompt id.
		const bodyPromptId = request.body.match(
			/cc_prompt_id=([0-9a-f-]{36});/,
		)?.[1];
		if (bodyPromptId === undefined) {
			throw new Error("the billing block carries no cc_prompt_id");
		}
		expect(request.headers.get("x-claude-code-prompt-id")).toBe(bodyPromptId);
		expect(request.headers.get("x-claude-code-request-class")).toBe("main");
		// metadata.user_id carries the injected identity (the ~/.claude.json
		// mapping is covered by the device-id unit tests), and the session id
		// matches the transport session header.
		const { metadata } = parseJson(
			Type.Object({ metadata: Type.Object({ user_id: Type.String() }) }),
			request.body,
		);
		expect(JSON.parse(metadata.user_id)).toMatchObject({
			device_id: FIXTURE_IDENTITY.deviceId,
			account_uuid: FIXTURE_IDENTITY.accountUuid,
			session_id: "req-path-stamps",
		});
		expect(request.headers.get("x-claude-code-session-id")).toBe(
			"req-path-stamps",
		);
	});

	// Pi >= 1.5.1 enables Anthropic message threads on api.anthropic.com: a
	// `continue` request omits `system` and older messages. Every OAuth request
	// must still carry the billing block and the full history across turns,
	// because the billing block (and the plan routing that depends on it) lives
	// in system[0].
	it("keeps the billing block and full history on every OAuth request of a threaded session", async () => {
		globalThis.fetch = successfulSseFetch(captured);
		const model = runtime
			.getModels("anthropic")
			.find((entry) => entry.id === "claude-haiku-4-5");
		if (!model) {
			throw new Error("static anthropic model missing");
		}
		const messages: Context["messages"] = [
			{
				role: "user",
				content: [{ type: "text", text: "hello" }],
				timestamp: 1,
			},
		];
		for (let turn = 0; turn < 3; turn++) {
			const reply = await runtime
				.streamSimple(
					model,
					{ systemPrompt: "You are a helpful assistant.", messages },
					{
						apiKey: OAUTH_TOKEN,
						sessionId: "req-path-threads",
						maxRetries: 0,
					},
				)
				.result();
			expect(reply.stopReason).toBe("stop");
			messages.push(reply, {
				role: "user",
				content: [{ type: "text", text: `follow-up ${turn}` }],
				timestamp: turn + 2,
			});
		}

		expect(captured).toHaveLength(3);
		captured.forEach((request, index) => {
			const body = parseJson(
				Type.Object({
					system: Type.Optional(
						Type.Array(Type.Object({ text: Type.Optional(Type.String()) })),
					),
					messages: Type.Array(Type.Unknown()),
					thread: Type.Optional(
						Type.Object({ type: Type.Optional(Type.String()) }),
					),
				}),
				request.body,
			);
			expect(body.thread?.type).not.toBe("continue");
			expect(body.system?.[0]?.text ?? "").toMatch(
				/^x-anthropic-billing-header: cc_version=.*; cch=[0-9a-f]{5};/u,
			);
			expect(body.messages).toHaveLength(1 + index * 2);
		});
	});

	// Owner decision: real Claude Code sends no message thread, so OAuth
	// requests opt out of Pi's default Anthropic threads; API keys keep them.
	it("sends OAuth requests without a message thread, and API-key requests with Pi's default thread", async () => {
		const oauth = await captureRequest(OAUTH_TOKEN, "req-path-oauth-thread");
		expect(JSON.parse(oauth.body)).not.toHaveProperty("thread");
		expect(oauth.headers.get("anthropic-beta") ?? "").not.toContain(
			"message-threads",
		);

		captured.length = 0;
		const apiKey = await captureRequest(API_KEY, "req-path-api-thread");
		expect(JSON.parse(apiKey.body).thread).toEqual({ type: "create" });
		expect(apiKey.headers.get("anthropic-beta") ?? "").toContain(
			"message-threads-2026-08-12",
		);
	});

	it("leaves API-key requests untouched", async () => {
		const request = await captureRequest(API_KEY);

		expect(request.url).toContain("api.anthropic.com");
		expect(request.body).not.toContain("x-anthropic-billing-header");
		expect(request.headers.get("x-app")).not.toBe("cli");
	});
});
