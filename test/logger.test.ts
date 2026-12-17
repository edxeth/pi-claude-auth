import { afterEach, describe, expect, it } from "bun:test";
import {
	closeSync,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { Type } from "typebox";
import type { Static } from "typebox";
import { closeLogger, initLogger, log } from "../src/logger.ts";
import { parseJson } from "./helpers/shape.ts";

/**
 * The debug log is meant to be attached to bug reports, so it carries only
 * allowlisted fields with values of a known safe shape: no raw error text,
 * paths, credentials or other free-form strings.
 */

/** Every field a line may carry; any other property fails the parse. */
const LogLine = Type.Object(
	{
		ts: Type.String(),
		event: Type.String(),
		version: Type.Optional(Type.String()),
		source: Type.Optional(Type.String()),
		provider: Type.Optional(Type.String()),
		cch: Type.Optional(Type.String()),
		found: Type.Optional(Type.Boolean()),
		error: Type.Optional(Type.String()),
		errorLength: Type.Optional(Type.Number()),
		droppedFields: Type.Optional(Type.Number()),
	},
	{ additionalProperties: false },
);
type LogLine = Static<typeof LogLine>;

function captureLines(): Array<LogLine> {
	const lines: Array<LogLine> = [];
	initLogger({
		stream: new Writable({
			write(chunk, _encoding, done) {
				lines.push(parseJson(LogLine, String(chunk)));
				done();
			},
		}),
	});
	return lines;
}

function readLines(path: string): Array<LogLine> {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => parseJson(LogLine, line));
}

/** Every entry minus its timestamp, which the clock decides. */
function withoutTs(lines: Array<LogLine>): Array<Omit<LogLine, "ts">> {
	return lines.map(({ ts: _ts, ...rest }) => rest);
}

const savedDebug = process.env.PI_CLAUDE_AUTH_DEBUG;
const dirs: Array<string> = [];

afterEach(() => {
	if (savedDebug === undefined) {
		delete process.env.PI_CLAUDE_AUTH_DEBUG;
	} else {
		process.env.PI_CLAUDE_AUTH_DEBUG = savedDebug;
	}
	// Close, never re-init: re-initializing would open and truncate whatever
	// file the caller's own PI_CLAUDE_AUTH_DEBUG names.
	closeLogger();
	for (const dir of dirs) {
		rmSync(dir, { recursive: true, force: true });
	}
	dirs.length = 0;
});

function tempLogPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-claude-auth-logger-"));
	dirs.push(dir);
	return join(dir, "nested", "debug.log");
}

describe("log field allowlist", () => {
	it("keeps the fields the extension logs when their values have a safe shape", () => {
		const lines = captureLines();
		log("claude_code_version", { version: "2.1.295", source: "npm" });
		log("device_identity", { found: false });
		log("provider_registered", { provider: "anthropic" });
		log("cch_patched", { cch: "0a1f9" });
		log("billing_header_injected", {});

		expect(withoutTs(lines)).toEqual([
			{ event: "claude_code_version", version: "2.1.295", source: "npm" },
			{ event: "device_identity", found: false },
			{ event: "provider_registered", provider: "anthropic" },
			{ event: "cch_patched", cch: "0a1f9" },
			{ event: "billing_header_injected" },
		]);
	});

	it("replaces raw error text with a redaction marker and the text's length", () => {
		const lines = captureLines();
		const message =
			"request failed for sk-ant-oat01-secret at /home/alice/.claude.json";
		log("billing_header_error", { error: message });

		expect(withoutTs(lines)).toEqual([
			{
				event: "billing_header_error",
				error: "redacted",
				errorLength: message.length,
			},
		]);
	});

	it("drops unlisted fields, paths, credentials and malformed values, counting them", () => {
		const lines = captureLines();
		const hostile = {
			path: "/home/alice/.pi/agent/claude-code-version.json",
			accessToken: "sk-ant-oat01-abcdefghijklmnop",
			refreshToken: "sk-ant-ort01-abcdefghijklmnop",
			"x-api-key": "sk-ant-api03-abcdefghijklmnop",
			note: "eyJhbGciOiJIUzI1NiJ9.payload.sig",
			version: "2.1.0-alice@example.com",
			source: "/home/alice",
			provider: "anthropic\nfake_event",
			cch: "zzzzz",
			found: "true",
		};
		log("legacy_cache_removed", hostile);

		expect(withoutTs(lines)).toEqual([
			{
				event: "legacy_cache_removed",
				droppedFields: Object.keys(hostile).length,
			},
		]);
		const text = JSON.stringify(lines);
		for (const value of Object.values(hostile)) {
			expect(text).not.toContain(value);
		}
	});

	it("replaces an event name that is not a plain identifier", () => {
		const lines = captureLines();
		log("bad event /home/alice", {});

		expect(withoutTs(lines)).toEqual([{ event: "invalid_event" }]);
	});
});

describe("file logging", () => {
	it("writes each line to disk as it is logged and truncates when reopened after every owner released", () => {
		const path = tempLogPath();
		process.env.PI_CLAUDE_AUTH_DEBUG = path;
		const release = initLogger();
		log("device_identity", { found: true });
		// Readable before any close: each line reaches the file at once.
		expect(withoutTs(readLines(path))).toEqual([
			{ event: "device_identity", found: true },
		]);
		log("cch_patched", { cch: "abcde" });
		expect(readLines(path)).toHaveLength(2);
		release();

		initLogger();
		expect(readFileSync(path, "utf8")).toBe("");
		log("cch_patched", { cch: "abcde" });
		expect(withoutTs(readLines(path))).toEqual([
			{ event: "cch_patched", cch: "abcde" },
		]);
	});

	// Requirement: acquire/release cycles and a close release the log file's
	// descriptor.
	it("leaves no file handle open after repeated acquire/release and a close", () => {
		const path = tempLogPath();
		process.env.PI_CLAUDE_AUTH_DEBUG = path;
		// POSIX open() returns the lowest free descriptor (Linux and macOS), so
		// with no await in between, the logger's first file takes the number a
		// probe just freed. Only this one descriptor is checked, not the
		// process-wide count that other handles can change.
		const probe = openSync(tmpdir(), "r");
		closeSync(probe);
		let release = initLogger();
		const logIno = statSync(path).ino;
		expect(fstatSync(probe).ino).toBe(logIno);

		for (let i = 0; i < 20; i++) {
			log("cch_patched", { cch: "abcde" });
			release();
			release = initLogger();
		}
		log("cch_patched", { cch: "abcde" });
		// Each release closed the file before the next open, so the probe
		// number stayed the logger's own and was never left behind by a leak.
		expect(fstatSync(probe).ino).toBe(logIno);

		closeLogger();
		expect(() => fstatSync(probe)).toThrow(
			expect.objectContaining({ code: "EBADF" }),
		);
		// The last file session wrote one line.
		expect(withoutTs(readLines(path))).toEqual([
			{ event: "cch_patched", cch: "abcde" },
		]);
	});

	// Requirement (F1): overlapping owners of the same debug path share one
	// open file; a later owner does not truncate an earlier owner's lines, and
	// logging stays on in either release order until the last owner releases.
	it.each([
		["first owner releases first", [0, 1] as const],
		["second owner releases first", [1, 0] as const],
	])(
		"keeps shared logging until the last owner releases (%s)",
		(_label, order) => {
			const path = tempLogPath();
			process.env.PI_CLAUDE_AUTH_DEBUG = path;
			const releases = [initLogger()];
			log("cch_patched", { cch: "00001" });
			releases.push(initLogger());
			log("cch_patched", { cch: "00002" });

			releases[order[0]]();
			log("cch_patched", { cch: "00003" });
			// A duplicate release by the same owner must not release the other one.
			releases[order[0]]();
			log("cch_patched", { cch: "00004" });

			releases[order[1]]();
			log("cch_patched", { cch: "00005" });
			releases[order[1]]();

			expect(withoutTs(readLines(path))).toEqual([
				{ event: "cch_patched", cch: "00001" },
				{ event: "cch_patched", cch: "00002" },
				{ event: "cch_patched", cch: "00003" },
				{ event: "cch_patched", cch: "00004" },
			]);
		},
	);

	// Requirement: a hold on another path moves every holder to the new file,
	// which stays open until the last of them releases.
	it("moves all holders to a newly named path until the last release", () => {
		const first = tempLogPath();
		const second = tempLogPath();
		process.env.PI_CLAUDE_AUTH_DEBUG = first;
		const releaseFirst = initLogger();
		log("cch_patched", { cch: "00011" });
		process.env.PI_CLAUDE_AUTH_DEBUG = second;
		const releaseSecond = initLogger();
		// The first holder is still active after the newer one releases.
		releaseSecond();
		log("cch_patched", { cch: "00012" });
		releaseFirst();
		log("cch_patched", { cch: "00013" });

		expect(withoutTs(readLines(first))).toEqual([
			{ event: "cch_patched", cch: "00011" },
		]);
		expect(withoutTs(readLines(second))).toEqual([
			{ event: "cch_patched", cch: "00012" },
		]);
	});

	// Requirement: closeLogger is a full reset; a release left over from
	// before it must not end logging that a later owner started.
	it("ignores a stale release after closeLogger", () => {
		const path = tempLogPath();
		process.env.PI_CLAUDE_AUTH_DEBUG = path;
		const stale = initLogger();
		closeLogger();
		initLogger();
		stale();
		log("cch_patched", { cch: "00006" });

		expect(withoutTs(readLines(path))).toEqual([
			{ event: "cch_patched", cch: "00006" },
		]);
	});

	// Requirement: closeLogger ends file logging and may run more than once.
	it("closeLogger stops writes and is idempotent", () => {
		const path = tempLogPath();
		process.env.PI_CLAUDE_AUTH_DEBUG = path;
		initLogger();
		log("device_identity", { found: true });

		closeLogger();
		closeLogger();
		log("cch_patched", { cch: "fffff" });

		expect(withoutTs(readLines(path))).toEqual([
			{ event: "device_identity", found: true },
		]);
	});

	// Requirement: test cleanup must never open or truncate a debug file the
	// environment names, so closing touches no file.
	it("closeLogger leaves the file named by PI_CLAUDE_AUTH_DEBUG untouched", () => {
		const path = tempLogPath();
		const sentinel = "SENTINEL-outside-debug-log-7f3a\n";
		mkdirSync(dirname(path));
		writeFileSync(path, sentinel, { flag: "wx" });
		process.env.PI_CLAUDE_AUTH_DEBUG = path;

		closeLogger();

		expect(readFileSync(path, "utf8")).toBe(sentinel);
	});
});
