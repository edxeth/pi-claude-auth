import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type {
	MessageEndEvent,
	MessageEndEventResult,
} from "@earendil-works/pi-coding-agent";

// Match complete transport diagnostics, not quoted phrases in validation/auth errors.
const TRANSIENT_TRANSPORT_FAILURE =
	/^(?:unexpected EOF|(?:read )?ECONNRESET|(?:read tcp \S+: read: )?connection reset by peer)$/i;

function isObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

/** The `error` object of an Anthropic `{"type":"error"}` envelope. */
function envelopeError(text: string): object | undefined {
	let envelope: unknown;
	try {
		envelope = JSON.parse(text);
	} catch (error) {
		if (error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
	if (!isObject(envelope) || !("type" in envelope) || !("error" in envelope)) {
		return undefined;
	}
	return envelope.type === "error" && isObject(envelope.error)
		? envelope.error
		: undefined;
}

/** The message of an `api_error`; undefined for any other error type. */
function apiErrorMessage(error: object): string | undefined {
	if (!("type" in error) || error.type !== "api_error") {
		return undefined;
	}
	return "message" in error && typeof error.message === "string"
		? error.message.trim()
		: undefined;
}

function transportMessage(errorMessage: string): string | undefined {
	const text = errorMessage.trim();
	if (!text.startsWith("{")) {
		return text;
	}
	const error = envelopeError(text);
	return error ? apiErrorMessage(error) : undefined;
}

/**
 * Classify known Anthropic transport failures for Pi's native retry policy.
 * Runs before Pi persists the response and decides whether to retry; it changes
 * neither stopReason nor content and never submits a continuation message.
 */
export function normalizeTransportError(
	event: MessageEndEvent,
): MessageEndEventResult | undefined {
	const message = event.message;
	if (
		message.role !== "assistant" ||
		message.provider !== "anthropic" ||
		message.api !== "anthropic-messages" ||
		message.stopReason !== "error" ||
		!message.errorMessage
	) {
		return undefined;
	}
	const text = transportMessage(message.errorMessage);
	if (!text || !TRANSIENT_TRANSPORT_FAILURE.test(text)) {
		return undefined;
	}
	// Opt-in transport-only mode defers to the running Pi's own classifier:
	// what Pi already retries stays byte-identical.
	if (
		process.env.PI_CLAUDE_AUTH_TRANSPORT_ONLY === "1" &&
		isRetryableAssistantError(message)
	) {
		return undefined;
	}
	// Preserve the original diagnostic; only add a phrase Pi's retry classifier
	// recognizes. A second pass cannot match this prefix, so the hook is idempotent.
	return {
		message: {
			...message,
			errorMessage: `connection error: ${message.errorMessage}`,
		},
	};
}
