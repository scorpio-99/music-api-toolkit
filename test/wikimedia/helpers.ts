import type { FetchInitLike, FetchLike, FetchResponseLike } from '../../src/core/index';
import { fakeResponse, type FakeResponseInit } from '../core/helpers';

export const TEST_USER_AGENT = 'example-app/1.0 (https://example.org/contact)';

export const ACTION_URL = 'https://www.wikidata.org/w/api.php?action=query';
export const REST_URL = 'https://en.wikipedia.org/api/rest_v1/page/summary/Example';
export const METRICS_URL =
	'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/Example/monthly/2020010100/2020020100';

export interface RecordedCall {
	url: string;
	init: FetchInitLike | undefined;
	/** `Date.now()` when the request was sent. */
	at: number;
}

export interface RecordingFetch {
	fetch: FetchLike;
	calls: RecordedCall[];
}

/** A fetch that answers at once with whatever `answer` returns for the call. */
export function recordingFetch(
	answer: (
		url: string,
		index: number,
	) => FakeResponseInit | FetchResponseLike | Promise<FetchResponseLike> = () => ({
		body: {},
	}),
): RecordingFetch {
	const calls: RecordedCall[] = [];
	const fetch: FetchLike = async (url, init) => {
		const index = calls.length;
		calls.push({ url, init, at: Date.now() });
		const result = await answer(url, index);
		return 'text' in result && typeof result.text === 'function'
			? (result as FetchResponseLike)
			: fakeResponse(result as FakeResponseInit);
	};
	return { fetch, calls };
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Observes `promise` without leaving a rejection unhandled while timers are advanced. */
export function settle<T>(promise: Promise<T>): Promise<Outcome<T>> {
	return promise.then(
		(value) => ({ ok: true, value }) as const,
		(error: unknown) => ({ ok: false, error }) as const,
	);
}

/** The error a promise rejected with; fails when it resolved. */
export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	const outcome = await settle(promise);
	if (outcome.ok) throw new Error('expected a rejection');
	return outcome.error;
}
