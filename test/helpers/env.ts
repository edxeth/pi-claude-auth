/**
 * Opt-in variables a developer shell or CI can export that change what
 * loading the extension writes or registers: PI_CLAUDE_AUTH_DEBUG redirects
 * diagnostic writes to any path, PI_CLAUDE_AUTH_TRANSPORT_ONLY swaps the full
 * wiring for the transport-only one. Fixtures clear them so they test the
 * default startup and write only inside their temp dirs.
 */
export const AMBIENT_EXTENSION_ENV = [
	"PI_CLAUDE_AUTH_DEBUG",
	"PI_CLAUDE_AUTH_TRANSPORT_ONLY",
] as const;

/**
 * Remove the named variables from process.env and return a function that
 * puts back the values they had before (unset stays unset). Call the
 * returned function in afterEach so later test files see the caller's
 * environment unchanged.
 */
export function scopeEnv(names: ReadonlyArray<string>): () => void {
	const saved = names.map((name) => [name, process.env[name]] as const);
	for (const name of names) {
		delete process.env[name];
	}
	return () => {
		for (const [name, value] of saved) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	};
}
