import type {
	ExtensionAPI,
	ExtensionContext,
	ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import {
	initializeClaudeCodeVersion,
	revalidateClaudeCodeVersion,
} from "./claude-version.ts";
import type {
	ClaudeCodeVersionResolution,
	ClaudeCodeVersionStatus,
} from "./claude-version.ts";
import { initLogger, log } from "./logger.ts";
import { registerRetryAfterRefusal } from "./retry-refusal.ts";
import { normalizeTransportError } from "./transport-errors.ts";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { createAnthropicStreamOverlay } from "./anthropic-provider.ts";
import { loadClaudeCodeIdentity } from "./device-id.ts";
import type { DeviceIdentity } from "./device-id.ts";
import { FALLBACK_CC_VERSION } from "./signing.ts";

const PROVIDER_ID = "anthropic";

function buildVersionAlert(
	status: ClaudeCodeVersionStatus,
): { kind: "error" | "warning"; title: string; message: string } | null {
	if (status === "fallback-after-fetch-failed") {
		return {
			kind: "error",
			title: "pi-claude-auth: version fetch failed",
			message: `No cached version — using fallback ${FALLBACK_CC_VERSION} which may be stale; requests may be rejected or billed as extra usage. Set ANTHROPIC_CLI_VERSION or restore network and restart pi.`,
		};
	}
	return null;
}

/**
 * Report a red/yellow version-discovery notification without taking input
 * focus. Only live fetch failures are surfaced; PI_OFFLINE resolutions are
 * intentional and stay silent.
 */
function showVersionAlert(
	ctx: ExtensionContext,
	res: ClaudeCodeVersionResolution,
): void {
	if (ctx.mode !== "tui") {
		return;
	}
	const alert = buildVersionAlert(res.status);
	if (!alert) {
		return;
	}
	ctx.ui.notify(`${alert.title}\n${alert.message}`, alert.kind);
}

/**
 * pi-claude-auth extension.
 *
 * Pi's built-in `anthropic` provider owns the full OAuth lifecycle (browser
 * login, token refresh, credential storage in `~/.pi/agent/auth.json`) and the
 * Claude Code identity prompt. This extension overlays that provider's
 * streaming so requests
 * bill against the Claude Pro/Max
 * subscription plan instead of pay-as-you-go API credits or "extra usage":
 *
 * - Sets the full Claude Code user-agent (`claude-cli/<version> (external, …)`)
 *   via the provider `headers`, and keeps the version synced to the latest
 *   `@anthropic-ai/claude-code` release.
 * - Injects the `x-anthropic-billing-header` system block on every request and
 *   relocates pi's own system prompt into the first user message (Anthropic
 *   rejects third-party system prompts alongside the Claude Code identity).
 * - Resolves the `cch` body checksum with a seeded XXH64 digest of the
 *   normalized, serialized request body (via a wrapped `fetch`), verified
 *   against real Claude Code 2.1.295 so requests stay valid even if Anthropic
 *   enforces cch. Stamps the billing block with real CC's prompt/turn fields
 *   (cc_prompt_id et al.), mirrors the prompt id into the
 *   x-claude-code-prompt-id transport header, and sends the machine's
 *   ~/.claude.json identity as metadata.user_id.
 * - Handles Anthropic Fable 5-family and Opus 5-family classifier refusals
 *   with an
 *   interactive branch-or-continue workflow.
 *
 * It deliberately does NOT register a custom `oauth` lifecycle: doing so would
 * overwrite pi's built-in `anthropic` OAuth provider and break `/login`. Run
 * `/login anthropic` the usual pi way; pi loads the resulting `auth.json` entry
 * at startup, and its `getApiKey` already prefers that OAuth token over any
 * `ANTHROPIC_API_KEY` env var, so no credential re-injection is needed.
 *
 * It also deliberately registers only a NAMED STREAM OVERLAY
 * (`pi.registerProvider("anthropic", { api, streamSimple })`), not a full
 * replacement provider: pi then keeps its catalog-enabled built-in Anthropic
 * provider as the base, so the refreshed pi.dev catalog (new models such as
 * `claude-sonnet-5-5`) and the OAuth lifecycle survive extension loading.
 *
 * The identity loader is a parameter so tests can pass a fixture: bun's
 * os.homedir() ignores a runtime-set HOME, so the real ~/.claude.json cannot
 * be redirected from a test.
 */
export function createClaudeAuthExtension(
	loadIdentity: () => Promise<DeviceIdentity | null> = loadClaudeCodeIdentity,
): (pi: ExtensionAPI) => Promise<void> {
	return async (pi) => {
		initLogger();
		const versionResolution = await initializeClaudeCodeVersion();
		// Startup-only reads: the newest Claude Code release and the machine's
		// ~/.claude.json identity. A missing identity file is normal (never ran real
		// Claude Code here) and only means metadata.user_id is omitted.
		const deviceIdentity = await loadIdentity();
		log("device_identity", { found: deviceIdentity !== null });

		// Register a named stream overlay on pi's built-in anthropic provider
		// (preserving its model catalog and OAuth lifecycle) so OAuth requests carry
		// the Claude Code billing header, identity headers, and a real cch body
		// checksum. No `models`, `baseUrl`, or `oauth` field is registered: the
		// built-in provider stays the base for model listing/refresh and `/login
		// anthropic` keeps doing the real browser flow and writing auth.json.
		const anthropic = builtinProviders().find(
			(provider) => provider.id === PROVIDER_ID,
		);
		if (!anthropic) {
			throw new Error(
				"pi-claude-auth could not load pi's built-in Anthropic provider",
			);
		}
		// The cast is a type-identity artifact, not a contract change: bun nests a
		// second pi-ai copy under pi-agent-core, so the two AssistantMessageEventStream
		// declarations never unify structurally. At runtime the overlay is plain data
		// (api string + function) and satisfies ProviderConfig.
		pi.registerProvider(
			PROVIDER_ID,
			createAnthropicStreamOverlay(
				anthropic,
				deviceIdentity,
			) as unknown as ProviderConfig,
		);

		pi.on("message_end", normalizeTransportError);
		registerRetryAfterRefusal(pi);

		// Surface a degraded-version alert on startup (offline resolutions stay
		// silent). No credential work here: pi already loaded auth.json and prefers
		// the OAuth token over ANTHROPIC_API_KEY.
		pi.on("session_start", (event, ctx) => {
			if (event.reason !== "startup") {
				return;
			}
			showVersionAlert(ctx, versionResolution);
			// Long-lived sessions refresh the cached version in the background.
			// Headless (print) runs serve the cache as-is: a pending fetch would
			// hold the process open at exit and tax every subagent child.
			if (ctx.mode === "tui" && versionResolution.status === "cache") {
				void revalidateClaudeCodeVersion();
			}
		});

		log("provider_registered", { provider: PROVIDER_ID });
	};
}

const extension = createClaudeAuthExtension();

export const ClaudeAuthExtension = extension;
export default extension;
