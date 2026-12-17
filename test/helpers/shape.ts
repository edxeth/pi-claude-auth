import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";

/**
 * Narrow an untyped value (parsed JSON, a transformed payload) to the shape a
 * test reads, or fail with the schema errors. Extra properties are kept, so
 * equality assertions still see the whole value.
 */
export function parseShape<const T extends TSchema>(
	schema: T,
	value: unknown,
): Static<T> {
	if (Value.Check(schema, value)) {
		return value;
	}
	throw new Error(
		`value does not have the expected shape: ${JSON.stringify(Value.Errors(schema, value))}`,
	);
}

/** Parse JSON text and narrow it with {@link parseShape}. */
export function parseJson<const T extends TSchema>(
	schema: T,
	text: string,
): Static<T> {
	return parseShape(schema, JSON.parse(text));
}
