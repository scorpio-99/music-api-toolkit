import type { FetchInitLike, FetchLike } from '../../src/core/index';
import { fakeResponse, type FakeResponseInit } from '../core/helpers';

export const TEST_USER_AGENT = 'example-app/1.0 ( https://example.org/contact )';

export const MBID_A = '00000000-0000-4000-8000-00000000000a';
export const MBID_B = '00000000-0000-4000-8000-00000000000b';
export const MBID_C = '00000000-0000-4000-8000-00000000000c';

export interface SentRequest {
	url: string;
	init: FetchInitLike | undefined;
	at: number;
}

/** Every URL any test of the suite sent, for the suite-wide licence assertion. */
export const everyUrlSent: string[] = [];

export function recordingFetch(
	answer: (url: string, index: number) => FakeResponseInit = () => ({ body: {} }),
): {
	fetch: FetchLike;
	sent: SentRequest[];
} {
	const sent: SentRequest[] = [];
	const fetch: FetchLike = async (url, init) => {
		const index = sent.length;
		sent.push({ url, init, at: Date.now() });
		everyUrlSent.push(url);
		return fakeResponse(answer(url, index));
	};
	return { fetch, sent };
}

/** A URL-lookup answer: the bare entry for one URL, `{ urls: [...] }` for several. */
export function mbUrlLookup(...entries: { resource: string; artistIds: unknown[] }[]): FakeResponseInit {
	const urls = entries.map((entry) => ({
		id: '11111111-1111-4111-8111-111111111111',
		resource: entry.resource,
		relations: entry.artistIds.map((id) => ({
			type: 'streaming',
			'target-type': 'artist',
			artist: { id, name: 'Example Artist' },
		})),
	}));
	return { body: urls.length === 1 ? urls[0] : { 'url-count': urls.length, 'url-offset': 0, urls } };
}

export function mbArtist(...relations: { type: string; url: string; ended?: boolean }[]): FakeResponseInit {
	return {
		body: {
			id: MBID_A,
			name: 'Example Artist',
			relations: relations.map((relation) => ({
				type: relation.type,
				'target-type': 'url',
				ended: relation.ended ?? false,
				url: { id: '22222222-2222-4222-8222-222222222222', resource: relation.url },
			})),
		},
	};
}

export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('expected a rejection');
}
