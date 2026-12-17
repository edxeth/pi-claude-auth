/**
 * Untyped Anthropic wire messages and content blocks.
 *
 * The payload transform runs on whatever pi (and earlier `onPayload` hooks)
 * built. It reads messages and blocks with plain member reads (`m.role`), so
 * a key reads through the object's own `get` (Proxy traps included), a
 * primitive reads as undefined, and a null or undefined element throws the
 * runtime's own TypeError from that read.
 */

/** A wire message as the transform reads it: every field unchecked. */
export interface WireMessage {
	readonly role?: unknown;
	content?: unknown;
}

/** A content block as the transform reads it: every field unchecked. */
interface WireBlock {
	readonly type?: unknown;
	readonly text?: unknown;
}

/**
 * Whether `value` is an array of wire messages to read. Only the array is
 * checked: the element type names the plain member reads made on each
 * element, which throw natively on a null or undefined element.
 */
export function isMessageList(
	value: unknown,
): value is ReadonlyArray<WireMessage> {
	return Array.isArray(value);
}

/** Whether `value` is an array of content blocks to read; see {@link isMessageList}. */
export function isBlockList(value: unknown): value is ReadonlyArray<WireBlock> {
	return Array.isArray(value);
}
