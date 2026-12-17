import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Provider } from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { createClaudeAuthExtension } from "../src/index.ts";
import { normalizeTransportError } from "../src/transport-errors.ts";
import { AMBIENT_EXTENSION_ENV, scopeEnv } from "./helpers/env.ts";
import { fakeFetch } from "./helpers/fake-fetch.ts";
import { createFakePi, fakeContext } from "./helpers/fake-pi.ts";
import type { HandlerRegistry } from "./helpers/fake-pi.ts";

const ENV_KEYS = [
	...AMBIENT_EXTENSION_ENV,
	"PI_CODING_AGENT_DIR",
	"ANTHROPIC_CLI_VERSION",
	"PI_OFFLINE",
] as const;

const originalFetch = globalThis.fetch;

function plainEof(): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-sonnet-4-5",
		stopReason: "error",
		errorMessage: "unexpected EOF",
		timestamp: 1,
		content: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

/** Event names with at least one registered handler. */
function registeredEvents(handlers: HandlerRegistry): Array<string> {
	return Object.entries(handlers)
		.filter(([, list]) => list.length > 0)
		.map(([event]) => event);
}

describe("PI_CLAUDE_AUTH_TRANSPORT_ONLY startup", () => {
	let dir: string;
	let restoreEnv: () => void;
	let fetchCalls: number;
	let identityLoads: number;
	let providerRegistrations: Array<string>;

	beforeEach(() => {
		restoreEnv = scopeEnv(ENV_KEYS);
		dir = mkdtempSync(join(tmpdir(), "pi-claude-auth-transport-only-"));
		process.env.PI_CODING_AGENT_DIR = dir;
		fetchCalls = 0;
		identityLoads = 0;
		providerRegistrations = [];
		globalThis.fetch = fakeFetch(async () => {
			fetchCalls++;
			throw new Error("network disabled in test");
		});
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		rmSync(dir, { recursive: true, force: true });
		restoreEnv();
	});

	function load() {
		const spy = createFakePi({
			registerProvider(
				nameOrProvider: string | Provider,
				_config?: ProviderConfig,
			) {
				providerRegistrations.push(
					typeof nameOrProvider === "string"
						? nameOrProvider
						: nameOrProvider.id,
				);
			},
		});
		const extension = createClaudeAuthExtension(async () => {
			identityLoads++;
			return null;
		});
		return { spy, done: extension(spy.api) };
	}

	// Requirement: the exact value 1 registers only the transport normalizer,
	// with no provider, identity, version fetch, logger or refusal setup.
	it("registers only normalizeTransportError for exact value 1", async () => {
		// Debug logging on: an initialized logger would create its log file here.
		process.env.PI_CLAUDE_AUTH_DEBUG = "1";
		process.env.PI_CLAUDE_AUTH_TRANSPORT_ONLY = "1";
		const { spy, done } = load();
		await done;

		expect(registeredEvents(spy.handlers)).toEqual(["message_end"]);
		expect(spy.handlers.message_end).toEqual([normalizeTransportError]);
		expect(spy.commands).toEqual({});
		expect(providerRegistrations).toEqual([]);
		expect(identityLoads).toBe(0);
		expect(fetchCalls).toBe(0);
		// No debug log file and no version cache were written.
		expect(readdirSync(dir)).toEqual([]);

		// The registered handler still classifies a plain unexpected EOF.
		const [handler] = spy.handlers.message_end;
		const result = await handler(
			{ type: "message_end", message: plainEof() },
			// Throws on any context use: the normalizer needs none.
			fakeContext({}),
		);
		expect(result).toEqual({
			message: {
				...plainEof(),
				errorMessage: "connection error: unexpected EOF",
			},
		});
	});

	// Requirement: any other value keeps the default startup unchanged.
	it.each(["true", "0", " 1", "1 ", ""])(
		"keeps the default startup for value %p",
		async (value) => {
			process.env.PI_CLAUDE_AUTH_TRANSPORT_ONLY = value;
			// Avoid the registry fetch on the default path.
			process.env.ANTHROPIC_CLI_VERSION = "1.2.3";
			const { spy, done } = load();
			await done;

			expect(providerRegistrations).toEqual(["anthropic"]);
			expect(identityLoads).toBe(1);
			expect(spy.handlers.message_end).toContain(normalizeTransportError);
			expect(spy.handlers.session_start.length).toBeGreaterThan(0);
		},
	);
});
