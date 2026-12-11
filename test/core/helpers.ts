import { expect, vi } from 'vitest';
import type { FetchInitLike, FetchLike, FetchResponseLike } from '../../src/core/index';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** The platform's timer functions, kept from before any test installs driven ones. */
const platformTimers = {
	setTimeout: globalThis.setTimeout,
	clearTimeout: globalThis.clearTimeout,
	setImmediate: globalThis.setImmediate,
};

export interface FakeResponseInit {
	status?: number;
	/** Sent as JSON unless `text` is given. */
	body?: unknown;
	/** The raw body, for answers that are not JSON. */
	text?: string;
	/** Header names are matched case-insensitively. */
	headers?: Record<string, string>;
}

/** A response as a fetch implementation would hand it over. */
export function fakeResponse(init: FakeResponseInit = {}): FetchResponseLike {
	const status = init.status ?? 200;
	const raw = init.text ?? JSON.stringify(init.body ?? null);
	const headers = new Map(
		Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
	);
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
		json: async () => JSON.parse(raw) as unknown,
		text: async () => raw,
	};
}

export interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

/** A promise settled from outside. */
export function deferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

export interface HeldCall {
	url: string;
	init: FetchInitLike | undefined;
	respond(response: FetchResponseLike): void;
	fail(error: unknown): void;
}

export interface HeldFetch {
	fetch: FetchLike;
	/** Every call so far, in order; each stays pending until it is answered. */
	calls: HeldCall[];
}

/** A fetch whose calls stay pending until the test answers them. */
export function heldFetch(): HeldFetch {
	const calls: HeldCall[] = [];
	const fetch: FetchLike = (url, init) => {
		const gate = deferred<FetchResponseLike>();
		calls.push({ url, init, respond: gate.resolve, fail: gate.reject });
		return gate.promise;
	};
	return { fetch, calls };
}

/** Lets every already-settled promise run its continuations. */
export async function flush(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

/** Advances the driven clock by `ms` and runs every timer and continuation due on the way. */
export async function tick(ms = 0): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Observes `promise` without leaving a rejection unhandled while timers are advanced. */
export function settle<T>(promise: Promise<T>): Promise<Outcome<T>> {
	return promise.then(
		(value) => ({ ok: true, value }) as const,
		(error: unknown) => ({ ok: false, error }) as const,
	);
}

/** How `promise` has settled once the driven clock has run what is due now; `undefined` while
 *  it is still pending. For "settles at once" checks that must fail fast, not by the test timeout. */
export async function outcomeNow<T>(promise: Promise<T>): Promise<Outcome<T> | undefined> {
	let outcome: Outcome<T> | undefined;
	void settle(promise).then((settled) => (outcome = settled));
	await tick(0);
	return outcome;
}

/** The error a promise rejected with; fails when it resolved. */
export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	const outcome = await settle(promise);
	if (outcome.ok) throw new Error('expected a rejection');
	return outcome.error;
}

/** Two turns of the platform's macrotask queue, whatever timers a test has installed. Node reports
 *  an unhandled rejection once the microtask queue has drained, i.e. before the first turn ends. */
export async function platformTurns(turns = 2): Promise<void> {
	for (let turn = 0; turn < turns; turn++)
		await new Promise<void>((resolve) => platformTimers.setImmediate(resolve));
}

/** Runs `work`, waits until Node would have reported a rejection it left unhandled, and answers
 *  every reason reported meanwhile. */
export async function unhandledRejectionsOf(work: () => unknown): Promise<unknown[]> {
	const unhandled: unknown[] = [];
	const listener = (reason: unknown): void => void unhandled.push(reason);
	process.on('unhandledRejection', listener);
	try {
		await work();
		await platformTurns();
		return unhandled;
	} finally {
		process.off('unhandledRejection', listener);
	}
}

/** Fails when `work` leaves a rejection nobody handled. */
export async function expectNoUnhandledRejection(work: () => unknown): Promise<void> {
	expect(await unhandledRejectionsOf(work)).toEqual([]);
}

/** Fails when a timer function on `globalThis` is not the platform's while no driven clock is
 *  installed: a spy taken under driven timers and restored after them puts the driven function
 *  back, and every later real wait in the worker then never fires. */
export function expectPlatformTimers(): void {
	expect(globalThis.setTimeout).toBe(platformTimers.setTimeout);
	expect(globalThis.clearTimeout).toBe(platformTimers.clearTimeout);
	expect(globalThis.setImmediate).toBe(platformTimers.setImmediate);
}

/** The shortest of up to `tries` real-time runs of `run`, in ms, stopping at the first one
 *  under `boundMs`. For a bound on real time: a slow pattern is slow on every run, a thread
 *  descheduled on a busy machine is slow on one. */
export async function fastestRunMs(run: () => unknown, boundMs: number, tries = 3): Promise<number> {
	let fastest = Infinity;
	for (let attempt = 0; attempt < tries && fastest >= boundMs; attempt++) {
		const started = performance.now();
		try {
			await run();
		} catch {
			// A refusal is a fine answer; only the time counts.
		}
		fastest = Math.min(fastest, performance.now() - started);
	}
	return fastest;
}
