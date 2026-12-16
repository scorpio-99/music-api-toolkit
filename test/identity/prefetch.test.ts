import { describe, expect, it } from 'vitest';
import { HttpError, createQueueTicket } from '../../src/core/index';
import { createIdentityBridge } from '../../src/identity/index';
import type { WikidataClient } from '../../src/wikidata/index';
import {
	APPLE_ID,
	Q1,
	Q2,
	Q3,
	createWorld,
	missingEntity,
	rejectionOf,
	sitelinks,
	type Routes,
} from './fixtures';
import { entities, sitelinksOf } from '../wikidata/helpers';

/** `count` synthetic item ids from Q8000001 on. */
function itemIds(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `Q${String(8_000_001 + index)}`);
}

/** One entities answer with an English article for every id of `qids`. */
function batchAnswer(qids: readonly string[]): Routes[string] {
	return entities(Object.fromEntries(qids.map((qid) => [qid, sitelinksOf({ enwiki: `Title ${qid}` })])));
}

/** The request kind the world gives one sitelinks read of `qids`. */
function batchKind(qids: readonly string[]): string {
	return `sitelinks:${qids.join('|')}`;
}

describe('prefetchEntityArticleTitles', () => {
	it('reads many items in one request into the entries the title lookups read', async () => {
		const world = createWorld({
			[batchKind([Q1, Q2])]: entities({
				[Q1]: sitelinksOf({ enwiki: 'Example Artist' }),
				[Q2]: sitelinksOf({ enwiki: 'Other Artist', dewiki: 'Other Artist (Band)' }),
			}),
		});
		await expect(world.bridge.prefetchEntityArticleTitles([Q1, Q2, Q1])).resolves.toEqual({ failed: [] });
		expect(world.sent).toEqual([batchKind([Q1, Q2])]);

		await expect(world.bridge.getEntityArticleTitles(Q1)).resolves.toEqual({
			qid: Q1,
			titles: { en: 'Example Artist' },
			homeLanguage: null,
		});
		await expect(world.bridge.getArticleTitles(APPLE_ID, { knownQid: Q2 })).resolves.toMatchObject({
			qid: Q2,
			titles: { en: 'Other Artist' },
		});
		// No sitelinks read more; Q2's article outside `languages` still costs its origin claims.
		expect(world.count('sitelinks:')).toBe(1);
		expect(world.sent.slice(1)).toEqual([`claims:${Q2}:P495`, `claims:${Q2}:P27`]);
	});

	it('stores under the same key, with the same editions, as a single title lookup', async () => {
		const single = createWorld({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });
		await single.bridge.getEntityArticleTitles(Q1);
		const batched = createWorld({ [`sitelinks:${Q1}`]: sitelinks(Q1, { en: 'Example Artist' }) });
		await batched.bridge.prefetchEntityArticleTitles([Q1]);

		expect(batched.writtenKeys('wikidata:sitelinks:')).toEqual(single.writtenKeys('wikidata:sitelinks:'));
		expect(batched.params[0]?.get('sitefilter')).toBe(single.params[0]?.get('sitefilter'));
	});

	it('cuts the list into requests of 50 ids', async () => {
		const ids = itemIds(120);
		const chunks = [ids.slice(0, 50), ids.slice(50, 100), ids.slice(100)];
		const world = createWorld(
			Object.fromEntries(chunks.map((chunk) => [batchKind(chunk), batchAnswer(chunk)])),
		);

		await expect(world.bridge.prefetchEntityArticleTitles(ids)).resolves.toEqual({ failed: [] });
		expect(world.sent).toEqual(chunks.map(batchKind));
		expect(world.params.map((query) => query.get('ids')?.split('|').length)).toEqual([50, 50, 20]);
	});

	it('keeps a failed chunk from the others: they are stored, its ids are reported and asked alone later', async () => {
		const ids = itemIds(60);
		const [first, second] = [ids.slice(0, 50), ids.slice(50)];
		// The first chunk is unrouted: the world answers it with HTTP 500.
		const world = createWorld({ [batchKind(second)]: batchAnswer(second) });

		const result = await world.bridge.prefetchEntityArticleTitles(ids);
		expect([...result.failed].sort()).toEqual([...first].sort());
		expect(result.error).toBeInstanceOf(HttpError);
		expect(world.warnings).toHaveLength(1);

		await expect(world.bridge.getEntityArticleTitles(second[0] ?? '')).resolves.toMatchObject({
			titles: { en: `Title ${second[0] ?? ''}` },
		});
		expect(world.sent).toHaveLength(2);
		world.routes[`sitelinks:${first[0] ?? ''}`] = batchAnswer([first[0] ?? '']);
		await expect(world.bridge.getEntityArticleTitles(first[0] ?? '')).resolves.toMatchObject({
			titles: { en: `Title ${first[0] ?? ''}` },
		});
		expect(world.sent.at(-1)).toBe(`sitelinks:${first[0] ?? ''}`);
	});

	it('asks only for the ids without a fresh entry, and for every id with refresh', async () => {
		const world = createWorld({
			[batchKind([Q1])]: batchAnswer([Q1]),
			[batchKind([Q2])]: batchAnswer([Q2]),
			[batchKind([Q1, Q2])]: batchAnswer([Q1, Q2]),
		});
		await world.bridge.prefetchEntityArticleTitles([Q1]);
		await world.bridge.prefetchEntityArticleTitles([Q1, Q2]);
		expect(world.sent).toEqual([batchKind([Q1]), batchKind([Q2])]);

		await world.bridge.prefetchEntityArticleTitles([Q1, Q2], { refresh: true });
		expect(world.sent.at(-1)).toBe(batchKind([Q1, Q2]));
	});

	it('stores an item that does not exist as the answer "no such item"', async () => {
		const world = createWorld({ [batchKind([Q3])]: missingEntity(Q3) });
		await world.bridge.prefetchEntityArticleTitles([Q3]);
		await expect(world.bridge.getEntityArticleTitles(Q3)).resolves.toBeNull();
		expect(world.sent).toEqual([batchKind([Q3])]);
	});

	it('hands every chunk the call priority, queue bound and one ticket, reading without stale copies', async () => {
		const ids = itemIds(51);
		const world = createWorld({
			[batchKind(ids.slice(0, 50))]: batchAnswer(ids.slice(0, 50)),
			[batchKind(ids.slice(50))]: batchAnswer(ids.slice(50)),
		});
		const ticket = createQueueTicket();
		await world.bridge.prefetchEntityArticleTitles(ids, { priority: 'low', ticket, maxQueueMs: 5_000 });
		const reads = world.wikidataReads.filter((read) => read.method === 'getSitelinks');
		expect(reads).toHaveLength(2);
		for (const { options } of reads) {
			expect(options).toMatchObject({
				priority: 'low',
				ticket,
				maxQueueMs: 5_000,
				staleOnError: 'never',
			});
		}
	});

	it('answers a frozen result', async () => {
		const world = createWorld({ [batchKind([Q1])]: batchAnswer([Q1]) });
		const result = await world.bridge.prefetchEntityArticleTitles([Q1]);
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.failed)).toBe(true);
		await expect(world.bridge.prefetchEntityArticleTitles([])).resolves.toEqual({ failed: [] });
		expect(world.sent).toHaveLength(1);
	});

	it('rejects a wrong list or option before any request', async () => {
		const world = createWorld({});
		for (const qids of [null, Q1, [Q1, 'not-an-item'], [42]]) {
			expect(await rejectionOf(world.bridge.prefetchEntityArticleTitles(qids as never))).toBeInstanceOf(
				TypeError,
			);
		}
		expect(
			await rejectionOf(world.bridge.prefetchEntityArticleTitles([Q1], { ticket: {} as never })),
		).toBeInstanceOf(TypeError);
		expect(
			await rejectionOf(world.bridge.prefetchEntityArticleTitles([Q1], { maxQueueMs: -1 })),
		).toBeInstanceOf(RangeError);
		expect(world.sent).toEqual([]);
	});

	it('rejects when a read below it fails with a mistake in the code', async () => {
		const wikidata = {
			findEntityByExternalId: async () => null,
			getSitelinks: async () => {
				throw new TypeError('synthetic');
			},
		} as unknown as WikidataClient;
		const bridge = createIdentityBridge({ wikidata });
		expect(await rejectionOf(bridge.prefetchEntityArticleTitles([Q1]))).toBeInstanceOf(TypeError);
	});
});
