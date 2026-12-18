import { afterEach, describe, expect, it, vi } from 'vitest';
import { RateLimitError } from '../../src/core/index';
import { tick } from '../core/helpers';
import {
	APPLE_ID,
	DAY_MS,
	DB_ERROR,
	MBID_A,
	Q1,
	SEARCH,
	SITELINKS_RETRY_PAUSE_MS,
	agedWorld,
	claimValues,
	createWorld,
	driven,
	errorBody,
	missingEntity,
	musicBrainzDown,
	searchHit,
	searchNone,
	sitelinks,
	throttled,
	wikidataRelation,
} from './fixtures';

const SITELINKS = `sitelinks:${Q1}`;

afterEach(() => {
	vi.useRealTimers();
});

describe('the sitelinks read is essential', () => {
	it.each([
		['an error body', errorBody(DB_ERROR)],
		['an answer without the item', { body: { entities: {}, success: 1 } }],
	])(
		'asks twice for %s, answers "failed" and stores neither the sitelinks nor the links',
		async (_what, body) => {
			const world = createWorld({ [SITELINKS]: body });
			const result = await driven(() => world.bridge.resolveEntityLinks(Q1));
			expect(result).toMatchObject({
				status: 'failed',
				partial: false,
				links: { qid: null, titles: {} },
			});
			expect(result.error).toBeInstanceOf(Error);
			expect(world.count('sitelinks:')).toBe(2);
			// The claims are read only once the sitelinks answered: a failed essential read sends
			// no optional one.
			expect(world.count('claims:')).toBe(0);
			expect(world.cache.written).toEqual([]);
		},
	);

	it('reads a deleted item as a real, cached answer', async () => {
		const world = createWorld({ [SEARCH]: searchHit(Q1, 2), [SITELINKS]: missingEntity(Q1) });
		await expect(world.bridge.resolveEntityLinks(Q1)).resolves.toMatchObject({
			status: 'none',
			partial: false,
			links: { qid: null },
		});
		expect(world.writtenKeys('wikidata:sitelinks:')).toHaveLength(1);
		expect(world.writtenKeys('identity:links-qid:')).toHaveLength(1);

		// The search still names the deleted item: no item, cached, asked once.
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'none' });
		expect(world.writtenKeys('identity:links:')).toHaveLength(1);
		await world.bridge.resolveArtistLinks(APPLE_ID);
		await world.bridge.resolveEntityLinks(Q1);
		expect(world.count('sitelinks:')).toBe(1);
		expect(world.count('search:')).toBe(1);
	});

	it('retries a failed sitelinks read once; the resolve is complete and cached', async () => {
		const world = createWorld({
			[SITELINKS]: [errorBody(DB_ERROR), sitelinks(Q1, { en: 'Example Artist' })],
		});
		await expect(driven(() => world.bridge.resolveEntityLinks(Q1))).resolves.toMatchObject({
			status: 'found',
			partial: false,
			links: { qid: Q1, titles: { en: 'Example Artist' } },
		});
		expect(world.count('sitelinks:')).toBe(2);
		expect(world.writtenKeys('identity:links-qid:')).toHaveLength(1);
	});

	it('waits 400 ms before the retry', async () => {
		vi.useFakeTimers();
		const world = createWorld({
			[SITELINKS]: [errorBody(DB_ERROR), sitelinks(Q1, { en: 'Example Artist' })],
		});
		const pending = world.bridge.resolveEntityLinks(Q1);
		await tick(SITELINKS_RETRY_PAUSE_MS - 1);
		expect(world.count('sitelinks:')).toBe(1);
		await tick(50);
		expect(world.count('sitelinks:')).toBe(2);
		await tick(50);
		await expect(pending).resolves.toMatchObject({ status: 'found' });
		// On a driven clock the answer is read in the instant it is sent: the gap is the pause.
		const [first = 0, second = 0] = world.sentAt;
		expect(second - first).toBe(SITELINKS_RETRY_PAUSE_MS);
	});

	it('does not repeat a throttled sitelinks read: the request gate decides when to ask again', async () => {
		const world = createWorld({ [SITELINKS]: [throttled(), sitelinks(Q1, { en: 'Example Artist' })] });
		const result = await world.bridge.resolveEntityLinks(Q1);
		expect(result).toMatchObject({ status: 'failed', partial: false });
		expect(result.error).toBeInstanceOf(RateLimitError);
		expect(world.count('sitelinks:')).toBe(1);
		expect(world.writtenKeys('identity:')).toEqual([]);
	});
});

describe('optional reads', () => {
	it('keeps the titles when an optional claim fails, stores no partial result, and repeats only the failed reads', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[SITELINKS]: sitelinks(Q1, { en: 'Example Artist' }),
			[`claims:${Q1}:P434`]: [throttled(), claimValues('P434', MBID_A)],
			[`claims:${Q1}:P571`]: [
				errorBody(DB_ERROR),
				claimValues('P571', { time: '+1998-04-04T00:00:00Z' }),
			],
		});
		const first = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(first).toMatchObject({
			status: 'found',
			partial: true,
			links: { qid: Q1, titles: { en: 'Example Artist' }, mbid: null, activeSince: null },
		});
		expect(first.error).toBeInstanceOf(Error);
		expect(world.writtenKeys('identity:')).toEqual([]);
		expect(world.cache.written).toContain(`wikidata:ext:v1:P2850:${APPLE_ID}`);
		expect(world.writtenKeys('wikidata:sitelinks:')).toHaveLength(1);
		expect(world.cache.written).toContain(`wikidata:claims:v1:${Q1}:P495`);
		expect(world.cache.written).not.toContain(`wikidata:claims:v1:${Q1}:P434`);
		expect(world.cache.written).not.toContain(`wikidata:claims:v1:${Q1}:P571`);

		const before = world.sent.length;
		const second = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(second).toMatchObject({
			status: 'found',
			partial: false,
			links: { qid: Q1, mbid: MBID_A, activeSince: 1998 },
		});
		expect(second.error).toBeUndefined();
		expect(world.sent.slice(before).sort()).toEqual([`claims:${Q1}:P434`, `claims:${Q1}:P571`]);
		expect(world.writtenKeys('identity:links:')).toHaveLength(1);
	});

	it('keeps the origin item when only its label fails', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[SITELINKS]: sitelinks(Q1, { en: 'Example Artist', ja: 'Example Artist (JA)' }),
			[`claims:${Q1}:P495`]: claimValues('P495', { id: 'Q17' }),
			'labels:Q17': errorBody(DB_ERROR),
		});
		const result = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(result).toMatchObject({
			status: 'found',
			partial: true,
			links: { origin: { qid: 'Q17', label: null }, homeLanguage: 'ja' },
		});
		expect(world.writtenKeys('identity:')).toEqual([]);
	});

	it('keeps the titles when only the MusicBrainz MBID lookup fails, and stores nothing', async () => {
		const world = createWorld({
			[SEARCH]: searchHit(Q1, 3),
			[SITELINKS]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		world.musicbrainz.onLookup = () => {
			throw musicBrainzDown();
		};
		const result = await world.bridge.resolveArtistLinks(APPLE_ID, {
			musicBrainzMode: 'when-unbridged-or-no-mbid',
		});
		expect(result).toMatchObject({
			status: 'found',
			partial: true,
			links: { qid: Q1, titles: { en: 'Example Artist' }, mbid: null },
		});
		expect(world.writtenKeys('identity:')).toEqual([]);

		world.musicbrainz.onLookup = () => [MBID_A];
		await expect(
			world.bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged-or-no-mbid' }),
		).resolves.toMatchObject({ partial: false, links: { mbid: MBID_A } });
	});
});

describe('the MusicBrainz answers behind a failed resolve', () => {
	it('are stored: the next call asks neither the artist nor its relations again', async () => {
		const world = createWorld({
			[SEARCH]: searchNone(),
			[SITELINKS]: [throttled(), sitelinks(Q1, { en: 'Example Artist' })],
		});
		world.musicbrainz.onLookup = () => [MBID_A];
		world.musicbrainz.onRelations = () => [wikidataRelation(Q1)];
		const options = { musicBrainzMode: 'when-unbridged' } as const;
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
			status: 'failed',
		});
		await expect(world.bridge.resolveArtistLinks(APPLE_ID, options)).resolves.toMatchObject({
			status: 'found',
			links: { qid: Q1, matchedBy: 'musicbrainz' },
		});
		expect(world.musicbrainz.lookups).toHaveLength(1);
		expect(world.musicbrainz.relationReads).toHaveLength(1);
	});
});

describe('a stored complete copy past its lifetime', () => {
	it('fills the fields a partial result is missing, and keeps the titles just read', async () => {
		const world = agedWorld({
			[SEARCH]: searchHit(Q1, 3),
			[SITELINKS]: [
				sitelinks(Q1, { en: 'Example Artist' }),
				sitelinks(Q1, { en: 'Example Artist (band)' }),
			],
			[`claims:${Q1}:P434`]: [claimValues('P434', MBID_A), errorBody(DB_ERROR)],
			[`claims:${Q1}:P571`]: claimValues('P571', { time: '+1998-04-04T00:00:00Z' }),
		});
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({
			links: { mbid: MBID_A, activeSince: 1998 },
		});

		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		const later = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.count(`claims:${Q1}:P434`)).toBe(2);
		expect(later).toMatchObject({
			status: 'found',
			partial: true,
			stale: true,
			staleAgeMs: 8 * DAY_MS,
			// The article moved: the fresh title, never the stored one.
			links: {
				qid: Q1,
				mbid: MBID_A,
				activeSince: 1998,
				titles: { en: 'Example Artist (band)' },
			},
		});
		expect(later.error).toBeDefined();
	});

	it('answers instead of "failed"', async () => {
		const world = agedWorld({
			[SEARCH]: [searchHit(Q1, 3), errorBody(DB_ERROR)],
			[SITELINKS]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		await world.bridge.resolveArtistLinks(APPLE_ID);

		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		const later = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.count('search:')).toBe(2);
		expect(later).toMatchObject({
			status: 'found',
			partial: false,
			stale: true,
			links: { qid: Q1, titles: { en: 'Example Artist' } },
		});
		expect(later.error).toBeDefined();
	});

	it('never lets a stored "none" answer a failure', async () => {
		const world = agedWorld({ [SEARCH]: [searchNone(), errorBody(DB_ERROR)] });
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'none' });

		vi.setSystemTime(Date.now() + 8 * DAY_MS);
		await expect(world.bridge.resolveArtistLinks(APPLE_ID)).resolves.toMatchObject({ status: 'failed' });
	});

	it('is not used while it is fresh: no request at all', async () => {
		const world = agedWorld({
			[SEARCH]: searchHit(Q1, 3),
			[SITELINKS]: sitelinks(Q1, { en: 'Example Artist' }),
		});
		await world.bridge.resolveArtistLinks(APPLE_ID);
		const requests = world.sent.length;
		vi.setSystemTime(Date.now() + 6 * DAY_MS);
		const again = await world.bridge.resolveArtistLinks(APPLE_ID);
		expect(world.sent).toHaveLength(requests);
		expect(again.stale).toBeUndefined();
	});
});
