import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import {
	ModelRegistry,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type {
	ExtensionContext,
	ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import loadExtension from "../src/index.ts";
import { fakeFetch } from "./helpers/fake-fetch.ts";
import { createFakePi, fakeContext, fakeUI } from "./helpers/fake-pi.ts";
import type { FakePi } from "./helpers/fake-pi.ts";

const originalFetch = globalThis.fetch;

interface RegisteredOverlay {
	id: string;
	config: ProviderConfig;
}

/** A fake pi that also records provider registrations. */
function makeSpyPi(): FakePi & {
	registeredOverlays: Array<RegisteredOverlay>;
} {
	const registeredOverlays: Array<RegisteredOverlay> = [];
	const pi = createFakePi({
		// The extension calls the two-arg `registerProvider(name, config)`
		// overload: a named stream overlay, not a replacement native provider.
		registerProvider(
			nameOrProvider: string | Provider,
			config?: ProviderConfig,
		) {
			if (typeof nameOrProvider !== "string" || config === undefined) {
				throw new Error("expected registerProvider(name, config)");
			}
			registeredOverlays.push({ id: nameOrProvider, config });
		},
	});
	return { ...pi, registeredOverlays };
}

/**
 * A real model registry that also exposes the legacy `authStorage` surface
 * and records every write through it, so a write attempt is seen even when
 * the caller swallows its outcome.
 */
class RecordingModelRegistry extends ModelRegistry {
	readonly authWrites: Array<Array<unknown>> = [];
	readonly authStorage = {
		set: (...args: Array<unknown>) => {
			this.authWrites.push(args);
		},
	};
}

async function startSession(spy: FakePi, ctx: ExtensionContext): Promise<void> {
	for (const handler of spy.handlers.session_start) {
		await handler({ type: "session_start", reason: "startup" }, ctx);
	}
}

describe("extension wiring (Pi owns the OAuth lifecycle)", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-claude-auth-"));
		process.env.PI_CODING_AGENT_DIR = dir;
		// Valid semver -> version resolver takes the "env" path (no network),
		// and produces no degraded-version alert, so session_start stays quiet.
		process.env.ANTHROPIC_CLI_VERSION = "1.2.3";
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.ANTHROPIC_CLI_VERSION;
		globalThis.fetch = originalFetch;
	});

	it("registers a named stream overlay (preserving catalog and OAuth lifecycle)", async () => {
		// No auth.json present: the user has not logged in yet. The extension
		// must still register the overlay so `/login anthropic` (pi's built-in
		// browser flow, kept by leaving the built-in provider as the base) is
		// available.
		const spy = makeSpyPi();
		await loadExtension(spy.api);

		expect(spy.registeredOverlays).toHaveLength(1);
		const overlay = spy.registeredOverlays[0];
		expect(overlay.id).toBe("anthropic");
		// The overlay only substitutes the stream handler for anthropic-messages
		// models. No models/baseUrl/oauth fields: the catalog-enabled built-in
		// provider stays the base, so the refreshed catalog and /login survive.
		expect(overlay.config.api).toBe("anthropic-messages");
		expect(typeof overlay.config.streamSimple).toBe("function");
		expect(overlay.config.models).toBeUndefined();
		expect(overlay.config.baseUrl).toBeUndefined();
		expect(overlay.config.oauth).toBeUndefined();
	});

	it("registers session_start hooks and no before_provider_request hook", async () => {
		// Billing injection now lives in the overlay's onPayload, so the
		// before_provider_request hook is intentionally gone.
		const spy = makeSpyPi();
		await loadExtension(spy.api);

		expect(spy.handlers.session_start.length).toBeGreaterThan(0);
		expect(spy.handlers.before_provider_request).toEqual([]);
		// pi >= 0.84.2: the internal rewind command powers automatic transcript
		// refresh after "Edit and retry".
		expect(spy.commands["claude-refusal-rewind"]).toMatchObject({
			description: expect.stringContaining("classifier refusal"),
		});
	});

	it("does not write to auth storage on session_start (Pi owns auth.json)", async () => {
		// The extension must not re-set or persist the OAuth credential. Pi
		// already loaded auth.json at startup and getApiKey already prefers the
		// OAuth token over ANTHROPIC_API_KEY, so any re-write is pointless and
		// risks clobbering a fresher token rotated by another pi process.
		const spy = makeSpyPi();
		await loadExtension(spy.api);

		const authPath = join(dir, "auth.json");
		const registry = new RecordingModelRegistry(
			await ModelRuntime.create({
				authPath,
				modelsPath: null,
				modelsStorePath: join(dir, "models-store.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			}),
		);
		// Recorded, not thrown: a handler that catches its own failure must
		// still leave a trace the assertions below see.
		let registryAccesses = 0;
		const ctx = fakeContext({
			mode: "tui",
			sessionManager: SessionManager.inMemory(),
			ui: fakeUI({}),
			get modelRegistry() {
				registryAccesses++;
				return registry;
			},
		});
		// The runtime creates auth.json; session_start must leave it as is.
		const authBefore = readFileSync(authPath, "utf8");
		await startSession(spy, ctx);

		expect(registryAccesses).toBe(0);
		expect(registry.authWrites).toEqual([]);
		expect(readFileSync(authPath, "utf8")).toBe(authBefore);
	});

	it("reports a version fetch failure without opening a blocking custom UI", async () => {
		delete process.env.ANTHROPIC_CLI_VERSION;
		globalThis.fetch = fakeFetch(async () => {
			throw new Error("network down");
		});

		const spy = makeSpyPi();
		await loadExtension(spy.api);

		const notifications: Array<{ message: string; kind: string }> = [];
		let customCalled = false;
		const ctx = fakeContext({
			mode: "tui",
			sessionManager: SessionManager.inMemory(),
			ui: fakeUI({
				notify(message, kind = "info") {
					notifications.push({ message, kind });
				},
				custom() {
					customCalled = true;
					return new Promise<never>(() => {});
				},
			}),
		});

		await startSession(spy, ctx);

		expect(customCalled).toBe(false);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]?.kind).toBe("error");
		expect(notifications[0]?.message).toContain("version fetch failed");
	});
});
