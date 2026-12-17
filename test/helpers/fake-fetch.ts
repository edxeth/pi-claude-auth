type FetchHandler = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

/**
 * A `typeof fetch` built from a request handler. Bun's fetch type also carries
 * `preconnect`; the fake opens no connections, so it does nothing.
 */
export function fakeFetch(handler: FetchHandler): typeof fetch {
	return Object.assign(handler, { preconnect() {} });
}
