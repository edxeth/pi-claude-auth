/**
 * Property reads on untyped Anthropic wire messages and content blocks.
 *
 * The payload transform runs on whatever pi (and earlier `onPayload` hooks)
 * built, so messages and blocks stay `unknown` and are read the way a plain
 * `value.key` access would: absent keys and primitives read as not matching,
 * and null or undefined throws a TypeError, as the member access did.
 */

/** Whether `value` can carry its own properties (an object or a function). */
export function hasProperties(value: unknown): value is object {
	return (
		(typeof value === "object" && value !== null) || typeof value === "function"
	);
}

function requireValue(value: unknown, key: string): void {
	if (value === null || value === undefined) {
		throw new TypeError(
			`Cannot read properties of ${String(value)} (reading '${key}')`,
		);
	}
}

/** `value.role === role`; throws on null or undefined. */
export function roleIs(value: unknown, role: string): boolean {
	requireValue(value, "role");
	return hasProperties(value) && "role" in value && value.role === role;
}

/** `value.type === type`; throws on null or undefined. */
export function typeIs(value: unknown, type: string): boolean {
	requireValue(value, "type");
	return hasProperties(value) && "type" in value && value.type === type;
}
