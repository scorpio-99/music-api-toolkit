import { ConfigError } from './errors';

/** The part of `Headers` the library reads. */
export interface ResponseHeadersLike {
	get(name: string): string | null;
}

/** The part of `Response` the library reads. The platform `Response` satisfies it. */
export interface FetchResponseLike {
	readonly ok: boolean;
	readonly status: number;
	readonly headers: ResponseHeadersLike;
	json(): Promise<unknown>;
	text(): Promise<string>;
}

/** The part of `RequestInit` the library sends. Every request is a GET. */
export interface FetchInitLike {
	headers?: Record<string, string>;
	signal?: AbortSignal;
}

/** Any fetch implementation: the platform `fetch`, a framework's replacement, a test fake.
 *  Declared structurally so the published types need neither the DOM lib nor Node's types. */
export type FetchLike = (url: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

/** The injected fetch, else the platform one, looked up when a FACTORY runs (never at module
 *  load). Throws `ConfigError` when neither exists. */
export function resolveFetch(fetch?: FetchLike): FetchLike {
	if (fetch !== undefined) {
		if (typeof fetch !== 'function') throw new ConfigError('`fetch` must be a function.');
		return fetch;
	}
	const platformFetch = (globalThis as { fetch?: unknown }).fetch;
	if (typeof platformFetch !== 'function') {
		throw new ConfigError('No global `fetch` in this runtime: pass one as `fetch` in the configuration.');
	}
	// Called through a wrapper: a browser's `fetch` throws "Illegal invocation" when it is
	// called as a method of another object, which is where a client keeps it.
	return (url, init) => (platformFetch as FetchLike)(url, init);
}
