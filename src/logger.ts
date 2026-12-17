import {
	closeSync,
	constants,
	mkdirSync,
	openSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { getPiAgentDir } from "./paths.ts";

/** A diagnostic field value; undefined fields are left out of the line. */
type LogValue = string | number | boolean | undefined;

/** Structured fields of one diagnostic event. */
type LogFields = Readonly<Record<string, LogValue>>;

type Sink =
	| { kind: "disabled" }
	| { kind: "file"; fd: number; path: string }
	| { kind: "stream"; stream: Writable };

/** Releases one owner's hold on the logger; later calls do nothing. */
type ReleaseLogger = () => void;

// One sink per process: pi's cached extension loader can run several
// sessions of this extension at once, and they share it. `owners` counts the
// unreleased holds; `generation` changes on every reset, so a hold taken
// before a reset can no longer release the sink opened after it.
let sink: Sink = { kind: "disabled" };
let owners = 0;
let generation = 0;

const EVENT_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * The only fields a line may carry, each with the value shape it accepts. The
 * log is meant to be attached to bug reports, so free-form strings (paths,
 * error messages, tokens) never pass; a field outside this list, or with a
 * value of another shape, is dropped and only counted.
 */
const ALLOWED_FIELDS: Readonly<Record<string, (value: LogValue) => boolean>> = {
	version: (v) =>
		typeof v === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(v),
	source: (v) =>
		typeof v === "string" &&
		[
			"env",
			"cache",
			"cache_offline",
			"fallback_offline",
			"npm",
			"npm_background",
			"fallback_after_fetch_failed",
		].includes(v),
	provider: (v) => v === "anthropic",
	cch: (v) => typeof v === "string" && /^[0-9a-f]{5}$/.test(v),
	found: (v) => typeof v === "boolean",
};

function getDefaultLogPath(): string {
	return join(getPiAgentDir(), "pi-claude-auth-debug.log");
}

/**
 * Take a hold on the diagnostic logger and return its release.
 *
 * Logging is opt-in via PI_CLAUDE_AUTH_DEBUG: set to `1` for the default log
 * path, or to a custom file path. Lines carry only allowlisted fields of a
 * known safe shape, meant to keep tokens, paths and error text out of a log
 * attached to a bug report; timestamps and the event sequence still show
 * when and how the extension ran, so review the file before sharing it.
 *
 * Holds are shared and counted. The first hold opens (and truncates) the
 * file; a hold taken while the same path is already open reuses it without
 * truncating, so overlapping sessions in one process keep each other's
 * lines. The file stays open until every hold is released, in any order; a
 * release runs at most once, however often it is called. When the variable
 * names a different path than the open one, the new file is opened
 * (truncated) and replaces the old one for every holder. With the variable
 * unset, the logger is left as it is and the release does nothing.
 *
 * Each line is written synchronously without buffering in this process.
 * Lines are not fsynced, so a system crash or power loss can still lose them.
 *
 * `options.stream` is a test seam: it resets the logger (see
 * {@link closeLogger}) and sends lines to the stream under one new hold.
 */
export function initLogger(options?: { stream?: Writable }): ReleaseLogger {
	if (options?.stream) {
		closeLogger();
		sink = { kind: "stream", stream: options.stream };
		return hold();
	}

	const envVal = process.env.PI_CLAUDE_AUTH_DEBUG;
	if (!envVal) {
		return () => {};
	}

	const logFilePath = envVal === "1" ? getDefaultLogPath() : envVal;
	if (sink.kind === "file" && sink.path === logFilePath) {
		return hold();
	}
	mkdirSync(dirname(logFilePath), { recursive: true });
	// Truncate once, then append at the end even if another process writes.
	const fd = openSync(
		logFilePath,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_TRUNC |
			constants.O_APPEND,
		0o666,
	);
	if (sink.kind === "file") {
		// Another path while holders remain: they move to the new file.
		closeSync(sink.fd);
	} else if (sink.kind === "stream") {
		// A test stream is not shared with file holders.
		closeLogger();
	}
	sink = { kind: "file", fd, path: logFilePath };
	return hold();
}

function hold(): ReleaseLogger {
	owners++;
	const heldGeneration = generation;
	let released = false;
	return () => {
		if (released) {
			return;
		}
		released = true;
		if (heldGeneration !== generation) {
			return;
		}
		owners--;
		if (owners === 0) {
			closeLogger();
		}
	};
}

export function log(event: string, data?: LogFields): void {
	if (sink.kind === "disabled") {
		return;
	}

	const entry = {
		ts: new Date().toISOString(),
		event: EVENT_NAME.test(event) ? event : "invalid_event",
		...safeFields(data ?? {}),
	};
	const line = `${JSON.stringify(entry)}\n`;

	if (sink.kind === "file") {
		// Finish short writes or throw, without reopening the file.
		writeFileSync(sink.fd, line);
	} else {
		sink.stream.write(line);
	}
}

/**
 * Reset the logger: stop logging, close the log file if one is open, and
 * drop every outstanding hold (their releases then do nothing). The last
 * release calls this; tests call it directly for isolation. Opens no file,
 * so it never truncates the file PI_CLAUDE_AUTH_DEBUG names. Safe to call
 * any number of times; logging stays off until the next {@link initLogger}.
 */
export function closeLogger(): void {
	const previous = sink;
	sink = { kind: "disabled" };
	owners = 0;
	generation++;
	if (previous.kind === "file") {
		closeSync(previous.fd);
	}
}

/**
 * Keep allowlisted fields with safe values. An `error` is never written as
 * text: the line records that one occurred and how long its message was.
 */
function safeFields(
	data: LogFields,
): Record<string, string | number | boolean> {
	const result: Record<string, string | number | boolean> = {};
	let dropped = 0;
	for (const [key, value] of Object.entries(data)) {
		if (value === undefined) {
			continue;
		}
		if (key === "error") {
			result.error = "redacted";
			result.errorLength = String(value).length;
		} else if (
			Object.hasOwn(ALLOWED_FIELDS, key) &&
			ALLOWED_FIELDS[key](value)
		) {
			result[key] = value;
		} else {
			dropped++;
		}
	}
	if (dropped > 0) {
		result.droppedFields = dropped;
	}
	return result;
}
