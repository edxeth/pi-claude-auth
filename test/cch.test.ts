import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Type } from "typebox";
import {
	createClaudeCodeFetch,
	patchClaudeCodeCch,
	xxHash64,
} from "../src/cch.ts";
import { injectBillingHeader } from "../src/transforms.ts";
import { fakeFetch } from "./helpers/fake-fetch.ts";
import { parseJson, parseShape } from "./helpers/shape.ts";

const SystemTexts = Type.Object({
	system: Type.Array(Type.Object({ text: Type.String() })),
});

const encoder = new TextEncoder();

describe("xxHash64", () => {
	// Standard XXH64 reference vectors (also used by the pi-black reference).
	it("matches the empty-input vector", () => {
		expect(xxHash64(encoder.encode("")).toString(16)).toBe("ef46db3751d8e999");
	});

	it('matches the "hello" vector', () => {
		expect(xxHash64(encoder.encode("hello")).toString(16)).toBe(
			"26c7827d889f6da3",
		);
	});
});

describe("patchClaudeCodeCch", () => {
	it("resolves the placeholder to the recovered normalized-body checksum", () => {
		// Body + seed recovered from real Claude Code traffic; pi-black asserts
		// the same `cch=7ba34` value.
		const body =
			'{"model":"claude-opus-5","messages":[{"role":"user","content":"A"}],"max_tokens":64000,"stream":true,"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.224.000; cc_entrypoint=sdk-cli; cch=00000;"}]}';
		expect(patchClaudeCodeCch(body)).toContain("cch=7ba34");
	});

	it("patches only system[0] despite placeholder and nested-field collisions", () => {
		// `model`, `max_tokens`, and `cch=00000` appear inside user content, a
		// second system block, and a tool description. Only the real top-level
		// fields must feed the checksum; everything else stays byte-for-byte.
		const body = {
			model: "claude-opus-5",
			messages: [
				{
					role: "user",
					content: "cch=00000",
					model: "nested-model",
					max_tokens: 7,
				},
			],
			max_tokens: 64_000,
			stream: true,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.224.000; cc_entrypoint=sdk-cli; cch=00000;",
				},
				{ type: "text", text: "fake cch=00000" },
			],
			tools: [
				{
					name: "probe",
					description: "model max_tokens cch=00000",
					input_schema: { type: "object" },
				},
			],
		};
		const patched = parseJson(
			Type.Object({
				...SystemTexts.properties,
				messages: Type.Array(Type.Unknown()),
				tools: Type.Array(Type.Unknown()),
			}),
			patchClaudeCodeCch(JSON.stringify(body)),
		);
		expect(patched.system[0].text).toMatch(/cch=[0-9a-f]{5};$/u);
		expect(patched.system[0].text).not.toContain("cch=00000");
		expect(patched.messages[0]).toEqual(body.messages[0]);
		expect(patched.system[1]).toEqual(body.system[1]);
		expect(patched.tools).toEqual(body.tools);
	});

	it("is idempotent: a body whose billing block already has a valid cch is unchanged", () => {
		const body = JSON.stringify({
			model: "claude-haiku-4-5",
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 128,
			stream: true,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.224.f97; cc_entrypoint=cli; cch=7ba34;",
				},
			],
		});
		expect(patchClaudeCodeCch(body)).toBe(body);
	});

	it("passes a deeply nested already-signed body through byte-for-byte", () => {
		// Regression: a recursive walk of the parsed body overflowed the stack
		// before the already-resolved fast path, although JSON.parse accepted it.
		// Bun overflowed such a walk near 30 000 levels; 100 000 leaves margin.
		const depth = 100_000;
		const body = `{"model":"claude-haiku-4-5","max_tokens":1,"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.224.f97; cc_entrypoint=cli; cch=7ba34;"}],"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":${"[".repeat(depth)}0${"]".repeat(depth)}}]}]}`;
		expect(patchClaudeCodeCch(body)).toBe(body);
	});

	it("throws when the billing system block is missing", () => {
		expect(() =>
			patchClaudeCodeCch(
				JSON.stringify({
					model: "claude-haiku-4-5",
					max_tokens: 1,
					messages: [],
				}),
			),
		).toThrow();
	});
});

/** Call the wrapped fetch once and return the headers it sent on. */
async function sentHeaders(
	input: string | URL | Request,
	init: RequestInit,
): Promise<Headers> {
	const sent: Array<Headers> = [];
	const wrapped = createClaudeCodeFetch(
		fakeFetch(async (_input, sentInit) => {
			sent.push(new Headers(sentInit?.headers));
			return new Response("ok");
		}),
	);
	await wrapped(input, init);
	const [headers] = sent;
	if (!headers) {
		throw new Error("the wrapped fetch sent no request");
	}
	return headers;
}

describe("createClaudeCodeFetch input classification", () => {
	const unsignedBody = JSON.stringify({
		model: "claude-haiku-4-5",
		max_tokens: 5,
		system: [
			{
				type: "text",
				text: "x-anthropic-billing-header: cc_version=1.2.3.abc; cc_entrypoint=sdk-cli; cch=00000;",
			},
		],
		messages: [{ role: "user", content: "hi" }],
	});

	it("treats a URL with an own headers property as a URL, not a Request", async () => {
		// Regression: a structural "headers in input" check copied the URL's
		// unrelated property into the outgoing headers.
		const url = Object.assign(new URL("https://example.invalid/v1/messages"), {
			headers: { "x-extra": "from-url-property" },
		});
		const headers = await sentHeaders(url, {
			method: "POST",
			headers: { "x-client-request-id": "fixed" },
			body: unsignedBody,
		});
		expect(headers.get("x-extra")).toBeNull();
		expect(headers.get("x-client-request-id")).toBe("fixed");
	});

	it("keeps a real Request's own headers alongside the init headers", async () => {
		const request = new Request("https://example.invalid/v1/messages", {
			method: "POST",
			headers: { "x-from-request": "kept" },
		});
		const headers = await sentHeaders(request, {
			method: "POST",
			headers: { "x-client-request-id": "fixed" },
			body: unsignedBody,
		});
		expect(headers.get("x-from-request")).toBe("kept");
		expect(headers.get("x-client-request-id")).toBe("fixed");
	});
});

describe("billing -> cch end-to-end pipeline", () => {
	beforeEach(() => {
		process.env.ANTHROPIC_CLI_VERSION = "2.1.198";
	});
	afterEach(() => {
		delete process.env.ANTHROPIC_CLI_VERSION;
	});

	it("injects a placeholder billing header that patchClaudeCodeCch resolves", () => {
		// onPayload (injectBillingHeader) runs first, writing cch=00000; then the
		// SDK serializes; then the wrapped fetch runs patchClaudeCodeCch.
		const payload = {
			model: "claude-haiku-4-5",
			max_tokens: 128,
			stream: true,
			system: [
				{
					type: "text",
					text: "You are Claude Code, Anthropic's official CLI for Claude.",
				},
			],
			messages: [
				{ role: "user", content: [{ type: "text", text: "Say hi." }] },
			],
		};
		const injected = parseShape(SystemTexts, injectBillingHeader(payload));
		expect(injected).toBeDefined();
		expect(injected.system[0].text).toContain("cch=00000");

		const patched = parseJson(
			SystemTexts,
			patchClaudeCodeCch(JSON.stringify(injected)),
		);
		// The digest now sits mid-block: prompt/turn fields follow cch.
		expect(patched.system[0].text).toMatch(/cch=[0-9a-f]{5}; cc_prompt_id=/u);
		expect(patched.system[0].text).not.toContain("cch=00000");
	});

	it("passes a real-CC-shaped billing block (resolved cch, trailing fields) through unchanged", () => {
		// Shape recovered from live 2.1.295 first-party traffic: the cch digest
		// is mid-block and prompt/turn fields follow it.
		const real =
			"x-anthropic-billing-header: cc_version=2.1.295.cf5; cc_entrypoint=sdk-cli; cch=fa0a2; cc_prompt_id=631fca7c-d9fd-456c-b19e-21516a3fc319; cc_turn_origin=sdk; cc_prompt_index=0; cc_turn_index=1;";
		const body = JSON.stringify({
			model: "claude-haiku-4-5",
			max_tokens: 128,
			system: [{ type: "text", text: real }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "Say hi." }] },
			],
		});
		expect(patchClaudeCodeCch(body)).toBe(body);
	});
});
