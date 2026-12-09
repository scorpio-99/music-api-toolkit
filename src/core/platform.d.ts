// The platform surface library code may use, declared here because `src/` is type-checked
// with neither the DOM lib nor Node's types (`tsconfig.src.json`). Every runtime the library
// targets provides these. A module that needs one more global (WebCrypto, `TextEncoder`)
// declares it in a `platform.d.ts` of its own directory; this file is never emitted.

declare function setTimeout(callback: () => void, ms?: number): unknown;
declare function clearTimeout(handle: unknown): void;

// Read behind a `typeof` check only: the limiters fall back to the wall clock without it.
declare var performance: { now(): number } | undefined;

// Kept in step with `AbortSignalLike` (`fetch.ts`), the published stand-in for this global.
interface AbortSignal {
	readonly aborted: boolean;
	addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
	removeEventListener(type: 'abort', listener: () => void): void;
}

interface AbortController {
	readonly signal: AbortSignal;
	abort(reason?: unknown): void;
}

declare var AbortController: {
	prototype: AbortController;
	new (): AbortController;
};
