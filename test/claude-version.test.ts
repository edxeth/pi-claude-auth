import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	initializeClaudeCodeVersion,
	revalidateClaudeCodeVersion,
} from "../src/claude-version.ts";
import {
	buildUserAgent,
	FALLBACK_CC_VERSION,
	getCliVersion,
	getEntrypoint,
	setDiscoveredCliVersion,
} from "../src/signing.ts";

const originalFetch = globalThis.fetch;

const STATE_FILE = "pi-claude-auth.json";
const LEGACY_CACHE_FILE = "claude-code-version.json";

function withCache(dir: string, version: string, updatedAt = Date.now()) {
	writeFileSync(
		join(dir, STATE_FILE),
		JSON.stringify({
			claudeCode: {
				version,
				source: "npm",
				updatedAt: new Date(updatedAt).toISOString(),
			},
		}),
	);
}

function withLegacyCache(dir: string, body: string) {
	writeFileSync(join(dir, LEGACY_CACHE_FILE), body);
}

function readState(dir: string): unknown {
	return JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8"));
}

/** claudeCode.version in the new file, or null when the file is missing or has none. */
function storedVersion(dir: string): string | null {
	if (!existsSync(join(dir, STATE_FILE))) {
		return null;
	}
	const state = readState(dir) as { claudeCode?: { version?: string } };
	return state.claudeCode?.version ?? null;
}

function failOnFetch(): () => boolean {
	let fetched = false;
	globalThis.fetch = (async () => {
		fetched = true;
		return new Response("nope", { status: 500 });
	}) as typeof fetch;
	return () => fetched;
}

describe("initializeClaudeCodeVersion", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-claude-auth-ver-"));
		process.env.PI_CODING_AGENT_DIR = dir;
		delete process.env.ANTHROPIC_CLI_VERSION;
		delete process.env.PI_OFFLINE;
		globalThis.fetch = originalFetch;
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.ANTHROPIC_CLI_VERSION;
		delete process.env.PI_OFFLINE;
		delete process.env.CLAUDE_CODE_ENTRYPOINT;
		delete process.env.ANTHROPIC_USER_AGENT;
		globalThis.fetch = originalFetch;
	});

	it("uses a valid ANTHROPIC_CLI_VERSION override with status 'env'", async () => {
		process.env.ANTHROPIC_CLI_VERSION = "1.2.3";
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("1.2.3");
		expect(res.status).toBe("env");
	});

	it("ignores an invalid ANTHROPIC_CLI_VERSION (falls through to npm)", async () => {
		process.env.ANTHROPIC_CLI_VERSION = "not-a-version";
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ version: "9.9.9" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("9.9.9");
		expect(res.status).toBe("npm");
	});

	it("returns 'npm' when the registry responds", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ version: "8.8.8" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("8.8.8");
		expect(res.status).toBe("npm");
	});

	it("returns the cache immediately with status 'cache' without fetching", async () => {
		withCache(dir, "7.7.7");
		let fetched = false;
		globalThis.fetch = (async () => {
			fetched = true;
			return new Response("nope", { status: 500 });
		}) as typeof fetch;
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("7.7.7");
		expect(res.status).toBe("cache");
		expect(res.cachedAt).toBeDefined();
		expect(fetched).toBe(false);
	});

	it("revalidateClaudeCodeVersion refreshes the discovered version and cache", async () => {
		withCache(dir, "7.7.7");
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ version: "9.9.9" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("7.7.7");
		await revalidateClaudeCodeVersion();
		expect(getCliVersion()).toBe("9.9.9");
		const rerun = await initializeClaudeCodeVersion();
		expect(rerun.version).toBe("9.9.9");
	});

	it("returns 'fallback-after-fetch-failed' when fetch fails and there is no cache", async () => {
		globalThis.fetch = (async () => {
			throw new Error("network down");
		}) as typeof fetch;
		const res = await initializeClaudeCodeVersion();
		expect(res.status).toBe("fallback-after-fetch-failed");
	});

	it("returns 'cache-offline' under PI_OFFLINE=1 when a cache exists", async () => {
		process.env.PI_OFFLINE = "1";
		withCache(dir, "6.6.6");
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("6.6.6");
		expect(res.status).toBe("cache-offline");
	});

	// Requirement: the cache lives in pi-claude-auth.json as claudeCode.{version, source, updatedAt}.
	it("writes the resolved version to pi-claude-auth.json under claudeCode", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ version: "8.8.8" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;
		await initializeClaudeCodeVersion();
		const state = readState(dir) as {
			claudeCode: { version: string; source: string; updatedAt: string };
		};
		expect(state.claudeCode.version).toBe("8.8.8");
		expect(state.claudeCode.source).toBe("npm");
		expect(Number.isNaN(Date.parse(state.claudeCode.updatedAt))).toBe(false);
		expect(existsSync(join(dir, LEGACY_CACHE_FILE))).toBe(false);
	});

	// Requirement: a leftover claude-code-version.json is deleted and replaced by the new file.
	it("moves a legacy claude-code-version.json into the new file and deletes it", async () => {
		const fetchedAt = Date.parse("2026-12-01T10:00:00.000Z");
		withLegacyCache(
			dir,
			JSON.stringify({ version: "5.5.5", fetchedAt, source: "npm" }),
		);
		const fetched = failOnFetch();
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("5.5.5");
		expect(res.status).toBe("cache");
		expect(res.cachedAt).toBe(fetchedAt);
		expect(fetched()).toBe(false);
		expect(existsSync(join(dir, LEGACY_CACHE_FILE))).toBe(false);
		expect(readState(dir)).toEqual({
			claudeCode: {
				version: "5.5.5",
				source: "npm",
				updatedAt: "2026-12-01T10:00:00.000Z",
			},
		});
	});

	// Requirement: every combination of legacy file, new file and resolution mode ends with the
	// legacy file gone, the version picked by precedence (env, new file, legacy seed, then npm or
	// the built-in fallback), and the new file holding that version whenever one was resolved.
	// The state space is finite, so it is enumerated instead of sampled.
	const LEGACY_STATES = ["absent", "valid", "invalid"] as const;
	const NEW_STATES = ["absent", "valid", "invalid"] as const;
	const MODES = ["env", "offline", "online"] as const;
	for (const legacyState of LEGACY_STATES) {
		for (const newState of NEW_STATES)
			for (const mode of MODES)
				it(`migration: legacy ${legacyState}, new file ${newState}, ${mode}`, async () => {
					if (legacyState === "valid")
						withLegacyCache(
							dir,
							JSON.stringify({
								version: "5.5.5",
								fetchedAt: Date.now(),
								source: "npm",
							}),
						);
					if (legacyState === "invalid") withLegacyCache(dir, "{not json");
					if (newState === "valid") withCache(dir, "7.7.7");
					if (newState === "invalid")
						writeFileSync(join(dir, STATE_FILE), '{"claudeCode":{}}');
					if (mode === "env") process.env.ANTHROPIC_CLI_VERSION = "3.3.3";
					if (mode === "offline") process.env.PI_OFFLINE = "1";
					globalThis.fetch = (async () =>
						new Response(JSON.stringify({ version: "9.9.9" }), {
							status: 200,
							headers: { "content-type": "application/json" },
						})) as typeof fetch;

					const cached =
						newState === "valid"
							? "7.7.7"
							: legacyState === "valid" && newState === "absent"
								? "5.5.5"
								: null;
					const expected =
						mode === "env"
							? "3.3.3"
							: (cached ??
								(mode === "offline" ? FALLBACK_CC_VERSION : "9.9.9"));
					const expectedStored = mode === "offline" ? cached : expected;

					const res = await initializeClaudeCodeVersion();
					expect(res.version).toBe(expected);
					expect(existsSync(join(dir, LEGACY_CACHE_FILE))).toBe(false);
					expect(storedVersion(dir)).toBe(expectedStored);
				});
	}

	// Regression: a legacy cache whose migration cannot write the new file still serves the version.
	it.skipIf(process.getuid?.() === 0)(
		"keeps using a legacy cache when the new file cannot be written",
		async () => {
			process.env.PI_OFFLINE = "1";
			withLegacyCache(
				dir,
				JSON.stringify({
					version: "5.5.5",
					fetchedAt: Date.now(),
					source: "npm",
				}),
			);
			chmodSync(dir, 0o555);
			try {
				const res = await initializeClaudeCodeVersion();
				expect(res.version).toBe("5.5.5");
				expect(res.status).toBe("cache-offline");
				expect(existsSync(join(dir, LEGACY_CACHE_FILE))).toBe(true);
			} finally {
				chmodSync(dir, 0o755);
			}
		},
	);

	it("returns 'fallback-offline' under PI_OFFLINE=1 with no cache", async () => {
		process.env.PI_OFFLINE = "1";
		const res = await initializeClaudeCodeVersion();
		expect(res.status).toBe("fallback-offline");
	});
});

describe("signing overrides", () => {
	afterEach(() => {
		delete process.env.ANTHROPIC_CLI_VERSION;
		delete process.env.CLAUDE_CODE_ENTRYPOINT;
		delete process.env.ANTHROPIC_USER_AGENT;
		setDiscoveredCliVersion("2.1.198");
	});

	it("getCliVersion honors a valid env override and ignores an invalid one", () => {
		setDiscoveredCliVersion("2.1.198");
		process.env.ANTHROPIC_CLI_VERSION = "3.4.5";
		expect(getCliVersion()).toBe("3.4.5");
		process.env.ANTHROPIC_CLI_VERSION = "garbage";
		expect(getCliVersion()).toBe("2.1.198");
	});

	it("getEntrypoint honors CLAUDE_CODE_ENTRYPOINT", () => {
		process.env.CLAUDE_CODE_ENTRYPOINT = "vscode";
		expect(getEntrypoint()).toBe("vscode");
	});

	it("buildUserAgent uses the full claude-cli form by default and ANTHROPIC_USER_AGENT when set", () => {
		setDiscoveredCliVersion("1.0.0");
		delete process.env.ANTHROPIC_CLI_VERSION;
		delete process.env.ANTHROPIC_USER_AGENT;
		expect(buildUserAgent()).toBe("claude-cli/1.0.0 (external, sdk-cli)");
		process.env.ANTHROPIC_USER_AGENT = "custom-agent/1";
		expect(buildUserAgent()).toBe("custom-agent/1");
	});
});
