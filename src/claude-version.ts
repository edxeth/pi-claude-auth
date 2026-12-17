import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { log } from "./logger.ts";
import { getPiAgentDir } from "./paths.ts";
import { FALLBACK_CC_VERSION, setDiscoveredCliVersion } from "./signing.ts";

const REGISTRY_LATEST_URL =
	"https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest";
/** The extension's state file in pi's agent dir. */
const STATE_FILE = "pi-claude-auth.json";
/** The old cache file name, replaced by STATE_FILE on the first run that finds it. */
const LEGACY_CACHE_FILE = "claude-code-version.json";
const FETCH_TIMEOUT_MS = 2500;

export type ClaudeCodeVersionStatus =
	| "env"
	| "npm"
	| "cache"
	| "fallback-after-fetch-failed"
	| "cache-offline"
	| "fallback-offline";

export interface ClaudeCodeVersionResolution {
	version: string;
	status: ClaudeCodeVersionStatus;
	cachedAt?: number;
}

type CachedVersionSource = "npm" | "env";

interface CachedClaudeCodeVersion {
	version: string;
	/** Epoch ms of the last write. */
	updatedAt: number;
	source: CachedVersionSource;
}

/**
 * On-disk shape of STATE_FILE, e.g.
 * `{ "claudeCode": { "version": "2.1.351", "source": "npm", "updatedAt": "2026-12-17T09:00:00.000Z" } }`.
 */
interface StateFile {
	claudeCode: {
		version: string;
		source: CachedVersionSource;
		/** ISO 8601 timestamp of the last write. */
		updatedAt: string;
	};
}

function isValidSemver(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value)
	);
}

function getStatePath(): string {
	return join(getPiAgentDir(), STATE_FILE);
}

function isCachedVersionSource(value: unknown): value is CachedVersionSource {
	return value === "npm" || value === "env";
}

function isObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

/** Whether a filesystem error reports that the target already exists. */
function isAlreadyExistsError(error: unknown): boolean {
	return isObject(error) && "code" in error && error.code === "EEXIST";
}

/** Parse the `claudeCode` entry of STATE_FILE; null when unusable. */
function parseStateEntry(parsed: unknown): CachedClaudeCodeVersion | null {
	const entry =
		isObject(parsed) && "claudeCode" in parsed ? parsed.claudeCode : undefined;
	if (!isObject(entry) || !("version" in entry) || !("source" in entry)) {
		return null;
	}
	if (!isValidSemver(entry.version) || !isCachedVersionSource(entry.source)) {
		return null;
	}
	const updatedAt = parseUpdatedAt(entry);
	if (Number.isNaN(updatedAt)) {
		return null;
	}
	return { version: entry.version, updatedAt, source: entry.source };
}

/** Epoch ms of the entry's ISO `updatedAt`; NaN when missing or invalid. */
function parseUpdatedAt(entry: object): number {
	return "updatedAt" in entry && typeof entry.updatedAt === "string"
		? Date.parse(entry.updatedAt)
		: Number.NaN;
}

/** Parse the legacy `{ version, fetchedAt, source }` file; null when unusable. */
function parseLegacyCache(parsed: unknown): CachedClaudeCodeVersion | null {
	if (!isObject(parsed) || !("version" in parsed) || !("fetchedAt" in parsed)) {
		return null;
	}
	if (!isValidSemver(parsed.version) || typeof parsed.fetchedAt !== "number") {
		return null;
	}
	const source = "source" in parsed ? parsed.source : undefined;
	return {
		version: parsed.version,
		updatedAt: parsed.fetchedAt,
		source: isCachedVersionSource(source) ? source : "npm",
	};
}

/**
 * The cached version: STATE_FILE, else a legacy file that is still there
 * because its migration could not write STATE_FILE (e.g. a read-only dir).
 */
async function readCachedVersion(): Promise<CachedClaudeCodeVersion | null> {
	return (
		(await readStateFile()) ??
		(await readLegacyCache(join(getPiAgentDir(), LEGACY_CACHE_FILE)))
	);
}

async function readStateFile(): Promise<CachedClaudeCodeVersion | null> {
	try {
		const raw = await readFile(getStatePath(), "utf8");
		return parseStateEntry(JSON.parse(raw));
	} catch {
		return null;
	}
}

function serializeState(entry: CachedClaudeCodeVersion): string {
	const body: StateFile = {
		claudeCode: {
			version: entry.version,
			source: entry.source,
			updatedAt: new Date(entry.updatedAt).toISOString(),
		},
	};
	return JSON.stringify(body, null, 2);
}

/** Create the agent dir if needed and return STATE_FILE's path. */
function prepareStatePath(): string {
	const path = getStatePath();
	const dir = dirname(path);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	return path;
}

async function writeCachedVersion(
	version: string,
	source: CachedVersionSource,
) {
	const path = prepareStatePath();
	const tmp = join(
		dirname(path),
		`.${STATE_FILE}.tmp-${process.pid}-${Date.now()}`,
	);
	await writeFile(
		tmp,
		serializeState({ version, source, updatedAt: Date.now() }),
		{
			encoding: "utf8",
			mode: 0o600,
		},
	);
	if (process.platform !== "win32") {
		chmodSync(tmp, 0o600);
	}
	await rename(tmp, path);
}

/**
 * Replace the legacy `claude-code-version.json` with STATE_FILE. A valid
 * legacy version seeds STATE_FILE only when that does not exist yet, so the
 * first run after the upgrade neither waits on npm nor loses an offline
 * cache. The seed uses an exclusive create, so a STATE_FILE that another pi
 * process wrote meanwhile is never overwritten. The legacy file is deleted
 * once STATE_FILE exists or the legacy file holds nothing usable; when the
 * seed write fails, it stays and readCachedVersion keeps reading it.
 */
async function migrateLegacyCache(): Promise<void> {
	const legacyPath = join(getPiAgentDir(), LEGACY_CACHE_FILE);
	if (!existsSync(legacyPath)) {
		return;
	}
	const legacy = await readLegacyCache(legacyPath);
	if (legacy) {
		const path = prepareStatePath();
		try {
			await writeFile(path, serializeState(legacy), {
				encoding: "utf8",
				mode: 0o600,
				flag: "wx",
			});
			if (process.platform !== "win32") {
				chmodSync(path, 0o600);
			}
		} catch (error) {
			if (!isAlreadyExistsError(error)) {
				throw error;
			}
		}
	}
	await rm(legacyPath, { force: true });
	log("legacy_cache_removed", { path: legacyPath });
}

/** Read the legacy cache file; null when missing or unusable. */
async function readLegacyCache(
	path: string,
): Promise<CachedClaudeCodeVersion | null> {
	try {
		return parseLegacyCache(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return null;
	}
}

async function fetchLatestVersion(): Promise<string | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	try {
		const response = await fetch(REGISTRY_LATEST_URL, {
			headers: { accept: "application/json" },
			signal: controller.signal,
		});
		if (!response.ok) {
			return null;
		}
		const json: unknown = await response.json();
		return isObject(json) && "version" in json && isValidSemver(json.version)
			? json.version
			: null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Refresh the discovered version and cache from the registry. Failures are
 * silent: the run already holds a working cached version, and the next
 * successful refresh self-heals the cache.
 *
 * Callers decide when this runs. Fire it without awaiting from long-lived
 * (TUI) sessions only: in print mode a pending fetch holds the process open
 * at exit, which taxes every headless subagent child.
 */
export async function revalidateClaudeCodeVersion(): Promise<void> {
	const latest = await fetchLatestVersion();
	if (!latest) {
		return;
	}
	setDiscoveredCliVersion(latest);
	await writeCachedVersion(latest, "npm").catch(() => {});
	log("claude_code_version", { version: latest, source: "npm_background" });
}

/**
 * Resolve the Claude Code semver used by the user-agent and billing header.
 *
 * The cc_version suffix is computed per request in signing.ts; this resolver
 * only discovers the semver prefix. There is no fixed current "build hash" to
 * fetch for the suffix.
 *
 * Resolution is cache-first: a cached version is used immediately, so
 * extension load never blocks on the network once a cache exists. Only the
 * first-ever run (no cache) awaits the registry fetch. TUI sessions refresh
 * the cache in the background via revalidateClaudeCodeVersion.
 *
 * Returns a status so callers can decide whether to surface a degraded/fallback
 * warning to the user. Offline resolutions (PI_OFFLINE=1) are treated as
 * intentional and not flagged; only live fetch failures are surfaced.
 */
export async function initializeClaudeCodeVersion(): Promise<ClaudeCodeVersionResolution> {
	// The cache is optional: a failed migration only costs a fresh npm lookup.
	await migrateLegacyCache().catch((error: unknown) => {
		log("legacy_cache_migration_error", {
			error: error instanceof Error ? error.message : String(error),
		});
	});

	const envVersion = process.env.ANTHROPIC_CLI_VERSION;
	if (isValidSemver(envVersion)) {
		setDiscoveredCliVersion(envVersion);
		await writeCachedVersion(envVersion, "env").catch(() => {});
		log("claude_code_version", { version: envVersion, source: "env" });
		return { version: envVersion, status: "env" };
	}

	if (process.env.PI_OFFLINE === "1") {
		const cached = await readCachedVersion();
		if (cached) {
			setDiscoveredCliVersion(cached.version);
			log("claude_code_version", {
				version: cached.version,
				source: "cache_offline",
			});
			return {
				version: cached.version,
				status: "cache-offline",
				cachedAt: cached.updatedAt,
			};
		}
		setDiscoveredCliVersion(FALLBACK_CC_VERSION);
		log("claude_code_version", {
			version: FALLBACK_CC_VERSION,
			source: "fallback_offline",
		});
		return { version: FALLBACK_CC_VERSION, status: "fallback-offline" };
	}

	const cached = await readCachedVersion();
	if (cached) {
		setDiscoveredCliVersion(cached.version);
		log("claude_code_version", {
			version: cached.version,
			source: "cache",
		});
		return {
			version: cached.version,
			status: "cache",
			cachedAt: cached.updatedAt,
		};
	}

	const latest = await fetchLatestVersion();
	if (latest) {
		setDiscoveredCliVersion(latest);
		await writeCachedVersion(latest, "npm").catch(() => {});
		log("claude_code_version", { version: latest, source: "npm" });
		return { version: latest, status: "npm" };
	}

	setDiscoveredCliVersion(FALLBACK_CC_VERSION);
	log("claude_code_version", {
		version: FALLBACK_CC_VERSION,
		source: "fallback_after_fetch_failed",
	});
	return {
		version: FALLBACK_CC_VERSION,
		status: "fallback-after-fetch-failed",
	};
}
