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

/**
 * The part of an abort signal the library relies on, and the type a hand-written fetch can
 * expect when the project has no platform types at all.
 *
 * The global `AbortSignal` is never named in a public signature: `src/` is compiled with
 * neither the DOM lib nor Node's types, and the declarations that stand in for them
 * (`platform.d.ts`) are not published. A bare `AbortSignal` in the built `.d.ts` files is
 * therefore TS2304 for a consumer who has neither lib and does not set `skipLibCheck`.
 */
export interface AbortSignalLike {
	readonly aborted: boolean;
	addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
	removeEventListener(type: 'abort', listener: () => void): void;
}

/**
 * The abort signal a request carries: the platform's own `AbortSignal` type where the
 * consumer's project declares one (the DOM lib, `@types/node`, React Native's types), else
 * `AbortSignalLike`. Looked up through `typeof globalThis`, which resolves in every project,
 * so the global `fetch` stays assignable to `FetchLike` without a cast (its `init.signal`
 * wants the full platform type, which no small structural type satisfies) while the published
 * types still compile where no such global exists.
 */
export type PlatformAbortSignal = typeof globalThis extends { AbortSignal: { prototype: infer S } }
	? S
	: AbortSignalLike;

/** The part of `RequestInit` the library sends. Every request is a GET. */
export interface FetchInitLike {
	headers?: Record<string, string>;
	signal?: PlatformAbortSignal;
}

/** Any fetch implementation: the platform `fetch`, a framework's replacement, a test fake.
 *  Declared structurally so the published types need neither the DOM lib nor Node's types. */
export type FetchLike = (url: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

/** The injected fetch, else the platform one, looked up when a FACTORY runs (never at module
 *  load). Throws `ConfigError` when neither exists; `provider`, when given, is carried by it
 *  and prefixes its message. */
export function resolveFetch(fetch?: FetchLike, provider?: string): FetchLike {
	const prefix = provider === undefined ? '' : `${provider}: `;
	if (fetch !== undefined) {
		if (typeof fetch !== 'function') {
			throw new ConfigError(`${prefix}\`fetch\` must be a function.`, { provider });
		}
		return fetch;
	}
	const platformFetch = (globalThis as { fetch?: unknown }).fetch;
	if (typeof platformFetch !== 'function') {
		throw new ConfigError(
			`${prefix}No global \`fetch\` in this runtime: pass one as \`fetch\` in the configuration.`,
			{ provider },
		);
	}
	// Called through a wrapper: a browser's `fetch` throws "Illegal invocation" when it is
	// called as a method of another object, which is where a client keeps it.
	return (url, init) => (platformFetch as FetchLike)(url, init);
}
