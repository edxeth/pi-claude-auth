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
import { Type } from "typebox";
import type { Static, TSchema } from "typebox";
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
import { fakeFetch } from "./helpers/fake-fetch.ts";
import { parseJson } from "./helpers/shape.ts";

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

/** Any state file: every field may be missing, as in a hand-edited file. */
const AnyState = Type.Object({
	claudeCode: Type.Optional(
		Type.Object({ version: Type.Optional(Type.String()) }),
	),
});

/** The state file as the resolver writes it. */
const WrittenState = Type.Object({
	claudeCode: Type.Object({
		version: Type.String(),
		source: Type.String(),
		updatedAt: Type.String(),
	}),
});

function readState<const T extends TSchema>(dir: string, schema: T): Static<T> {
	return parseJson(schema, readFileSync(join(dir, STATE_FILE), "utf8"));
}

/** claudeCode.version in the new file, or null when the file is missing or has none. */
function storedVersion(dir: string): string | null {
	if (!existsSync(join(dir, STATE_FILE))) {
		return null;
	}
	return readState(dir, AnyState).claudeCode?.version ?? null;
}

function failOnFetch(): () => boolean {
	let fetched = false;
	globalThis.fetch = fakeFetch(async () => {
		fetched = true;
		return new Response("nope", { status: 500 });
	});
	return () => fetched;
}

/** A registry whose latest-version endpoint answers with `version`. */
function npmReturns(version: string): typeof fetch {
	return fakeFetch(
		async () =>
			new Response(JSON.stringify({ version }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
	);
}

// The migration matrix below enumerates these states for both files and every
// resolution mode.
const FILE_STATES = ["absent", "valid", "invalid"] as const;
const MODES = ["env", "offline", "online"] as const;
type FileState = (typeof FILE_STATES)[number];
type Mode = (typeof MODES)[number];

function arrangeLegacyFile(dir: string, state: FileState): void {
	if (state === "valid") {
		withLegacyCache(
			dir,
			JSON.stringify({
				version: "5.5.5",
				fetchedAt: Date.now(),
				source: "npm",
			}),
		);
	} else if (state === "invalid") {
		withLegacyCache(dir, "{not json");
	}
}

function arrangeStateFile(dir: string, state: FileState): void {
	if (state === "valid") {
		withCache(dir, "7.7.7");
	} else if (state === "invalid") {
		writeFileSync(join(dir, STATE_FILE), '{"claudeCode":{}}');
	}
}

function arrangeMode(mode: Mode): void {
	if (mode === "env") {
		process.env.ANTHROPIC_CLI_VERSION = "3.3.3";
	} else if (mode === "offline") {
		process.env.PI_OFFLINE = "1";
	}
}

/** The cached version that wins: the new file, else a legacy seed when the new file is absent. */
function cachedVersion(legacy: FileState, state: FileState): string | null {
	if (state === "valid") {
		return "7.7.7";
	}
	return legacy === "valid" && state === "absent" ? "5.5.5" : null;
}

/**
 * Version precedence: env, cache, then npm online or the built-in fallback
 * offline. Offline resolution stores nothing new, so only a cached version
 * remains in the new file.
 */
function expectedMigration(
	legacy: FileState,
	state: FileState,
	mode: Mode,
): { version: string; stored: string | null } {
	const cached = cachedVersion(legacy, state);
	if (mode === "env") {
		return { version: "3.3.3", stored: "3.3.3" };
	}
	if (mode === "offline") {
		return { version: cached ?? FALLBACK_CC_VERSION, stored: cached };
	}
	return { version: cached ?? "9.9.9", stored: cached ?? "9.9.9" };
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
		globalThis.fetch = npmReturns("9.9.9");
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("9.9.9");
		expect(res.status).toBe("npm");
	});

	it("returns 'npm' when the registry responds", async () => {
		globalThis.fetch = npmReturns("8.8.8");
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("8.8.8");
		expect(res.status).toBe("npm");
	});

	it("returns the cache immediately with status 'cache' without fetching", async () => {
		withCache(dir, "7.7.7");
		const fetched = failOnFetch();
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("7.7.7");
		expect(res.status).toBe("cache");
		expect(res.cachedAt).toBeDefined();
		expect(fetched()).toBe(false);
	});

	it("revalidateClaudeCodeVersion refreshes the discovered version and cache", async () => {
		withCache(dir, "7.7.7");
		globalThis.fetch = npmReturns("9.9.9");
		const res = await initializeClaudeCodeVersion();
		expect(res.version).toBe("7.7.7");
		await revalidateClaudeCodeVersion();
		expect(getCliVersion()).toBe("9.9.9");
		const rerun = await initializeClaudeCodeVersion();
		expect(rerun.version).toBe("9.9.9");
	});

	it("returns 'fallback-after-fetch-failed' when fetch fails and there is no cache", async () => {
		globalThis.fetch = fakeFetch(async () => {
			throw new Error("network down");
		});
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
		globalThis.fetch = npmReturns("8.8.8");
		await initializeClaudeCodeVersion();
		const state = readState(dir, WrittenState);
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
		expect(readState(dir, WrittenState)).toEqual({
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
	for (const legacyState of FILE_STATES) {
		for (const newState of FILE_STATES) {
			for (const mode of MODES) {
				it(`migration: legacy ${legacyState}, new file ${newState}, ${mode}`, async () => {
					arrangeLegacyFile(dir, legacyState);
					arrangeStateFile(dir, newState);
					arrangeMode(mode);
					globalThis.fetch = npmReturns("9.9.9");
					const expected = expectedMigration(legacyState, newState, mode);

					const res = await initializeClaudeCodeVersion();
					expect(res.version).toBe(expected.version);
					expect(existsSync(join(dir, LEGACY_CACHE_FILE))).toBe(false);
					expect(storedVersion(dir)).toBe(expected.stored);
				});
			}
		}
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
