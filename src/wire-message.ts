/**
 * Plain member reads on untyped Anthropic wire messages and content blocks.
 *
 * The payload transform runs on whatever pi (and earlier `onPayload` hooks)
 * built, so elements stay `unknown` and each field is read the way the plain
 * `m.role` member read did: an object or function is read with one `get`
 * (Proxy traps included, no `has` probe), any other primitive reads as
 * undefined, and null or undefined throws Node's TypeError for that read.
 */

/**
 * The element as an object to read `key` from, or undefined for a primitive
 * (whose fields all read as undefined). Throws on null or undefined with the
 * text Node gives a plain member read; pi runs under Node.
 */
export function wireObject(value: unknown, key: string): object | undefined {
	if (value === null || value === undefined) {
		throw new TypeError(
			`Cannot read properties of ${String(value)} (reading '${key}')`,
		);
	}
	if (typeof value === "object" || typeof value === "function") {
		return value;
	}
	return undefined;
}

/** `message.role === role`, with one read of `role`. */
export function roleIs(message: unknown, role: string): boolean {
	const fields: { readonly role?: unknown } | undefined = wireObject(
		message,
		"role",
	);
	return fields?.role === role;
}

/** `block.type === type`, with one read of `type`. */
export function blockTypeIs(block: unknown, type: string): boolean {
	const fields: { readonly type?: unknown } | undefined = wireObject(
		block,
		"type",
	);
	return fields?.type === type;
}

/**
 * Message content the transform acts on: a string or an array of blocks.
 * Any other value is left alone and reads as undefined.
 */
type WireContent = string | Array<unknown> | undefined;

/** `message.content`, read once; see {@link WireContent}. */
export function contentOf(message: unknown): WireContent {
	const fields: { readonly content?: unknown } | undefined = wireObject(
		message,
		"content",
	);
	const content = fields?.content;
	if (typeof content === "string") {
		return content;
	}
	return Array.isArray(content) ? content : undefined;
}
