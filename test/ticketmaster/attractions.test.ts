import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	MBID,
	NOW,
	attractionsBody,
	rawAttraction,
	recordingCache,
	respond,
	settle,
	testClient,
} from './fixtures';

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('searchAttractions', () => {
	it('sends the keyword, the size and the segment pin and returns a page', async () => {
		const { client, calls } = testClient(() =>
			respond(200, {
				...(attractionsBody([
					rawAttraction({ externalLinks: { musicbrainz: [{ id: MBID }] } }),
					rawAttraction({ id: 'A2', name: 'Nova Larkspur' }),
				]) as object),
				page: { size: 20, totalElements: 2, totalPages: 1, number: 0 },
			}),
		);
		const page = await settle(client.searchAttractions(' Nova Lark '));
		expect(calls[0]?.path).toBe('/attractions.json');
		expect(calls[0]?.params.get('keyword')).toBe('Nova Lark');
		expect(calls[0]?.params.get('size')).toBe('20');
		expect(calls[0]?.params.has('segmentId')).toBe(true);
		expect(page.page).toEqual({ size: 20, totalElements: 2, totalPages: 1, number: 0 });
		expect(page.items.map((attraction) => [attraction.id, attraction.mbids])).toEqual([
			['A1', [MBID]],
			['A2', []],
		]);
	});

	it('answers a repeated search from instance memory, never through the injected cache', async () => {
		const recorded = recordingCache();
		const { client, calls } = testClient(() => respond(200, attractionsBody([rawAttraction()])), {
			cache: recorded.cache,
		});
		await settle(client.searchAttractions('Nova Lark'));
		await settle(client.searchAttractions('Nova Lark'));
		await settle(client.searchAttractions('Nova Lark', { size: 5, page: 1 }));
		expect(calls).toHaveLength(2);
		expect(calls[1]?.params.get('page')).toBe('1');
		expect(recorded.keys).toEqual([]);
	});

	it('drops a record without an id, and keeps the page the API reported', async () => {
		const { client } = testClient(() =>
			respond(
				200,
				attractionsBody(
					[
						rawAttraction({ id: undefined, name: 'Nova Lark Live' }),
						rawAttraction({ id: '', name: 'Nova Lark Duo' }),
						rawAttraction({ id: 'A2', name: 'Nova Larkspur' }),
					],
					{ totalElements: 3 },
				),
			),
		);
		const page = await settle(client.searchAttractions('Nova Lark'));
		expect(page.items.map((attraction) => attraction.id)).toEqual(['A2']);
		expect(page.page).toEqual({ size: 20, totalElements: 3, totalPages: 1, number: 0 });
	});

	it('returns an empty page for no result and throws on a failure', async () => {
		const empty = testClient(() => respond(200, {}));
		expect(await settle(empty.client.searchAttractions('Nobody'))).toEqual({
			items: [],
			page: { size: 20, number: 0, totalElements: 0, totalPages: 0 },
		});
		const failing = testClient(() => respond(500, {}), { retry: { attempts: 1 } });
		await expect(settle(failing.client.searchAttractions('Nova Lark'))).rejects.toMatchObject({
			status: 500,
		});
	});
});

describe('getAttraction', () => {
	it('fetches one attraction by id and caches it', async () => {
		const { client, calls } = testClient(() =>
			respond(200, rawAttraction({ id: 'K 1', upcomingEvents: { _total: 4 } })),
		);
		const attraction = await settle(client.getAttraction('K 1'));
		expect(attraction).toMatchObject({ id: 'K 1', name: 'Nova Lark', upcomingEventsTotal: 4 });
		expect(calls[0]?.path).toBe('/attractions/K%201.json');
		await settle(client.getAttraction('K 1'));
		expect(calls).toHaveLength(1);
	});

	it('is null on 404 and 410 and throws on everything else', async () => {
		for (const status of [404, 410]) {
			const { client } = testClient(() => respond(status, {}));
			expect(await settle(client.getAttraction('A1'))).toBeNull();
		}
		const failing = testClient(() => respond(401, {}));
		await expect(settle(failing.client.getAttraction('A1'))).rejects.toMatchObject({ status: 401 });
	});
});
