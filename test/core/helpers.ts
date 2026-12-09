import type { FetchInitLike, FetchLike, FetchResponseLike } from '../../src/core/index';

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
