import { describe, expect, it } from 'vitest';
import { createIdentityBridge } from '../../src/identity/index';
import {
	createWikidataClient,
	type WikidataClient,
	type WikidataReadOptions,
} from '../../src/wikidata/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse } from '../core/helpers';
import {
	APPLE_ID,
	MBID_A,
	NAME,
	Q1,
	Q2,
	TEST_USER_AGENT,
	claimValues,
	fakeMusicBrainz,
	searchHit,
	sitelinks,
} from './fixtures';

describe('the request priority', () => {
	/** A Wikidata client that answers a bridged artist and notes the options of every read. */
	function recordingWikidata() {
		const seen: { read: string; options: WikidataReadOptions | undefined }[] = [];
		function note(read: string, options: WikidataReadOptions | undefined): void {
			seen.push({ read, options });
		}
		const wikidata: WikidataClient = {
			findEntityByExternalId: async (property, _value, options) => {
				note(`search:${property}`, options);
				return property === 'P2850' ? null : { qid: Q1, sitelinkCount: 3 };
			},
			getSitelinks: async (qids, options) => {
				note('sitelinks', options);
				return Object.fromEntries(qids.map((qid) => [qid, { qid, titles: { en: NAME, ja: 'J' } }]));
			},
			getLabels: async (qids, options) => {
				note('labels', options);
				return Object.fromEntries(qids.map((qid) => [qid, 'Label']));
			},
			getClaims: async (_qid, property, options) => {
				note(`claims:${property}`, options);
				if (property === 'P495') return [{ rank: 'normal', value: { id: 'Q17' } }];
				if (property === 'P434') return [{ rank: 'normal', value: MBID_A }];
				return [];
			},
			getGenres: async () => [],
			searchEntities: async (_text, options) => {
				note('names', options);
				return [{ qid: Q1, label: NAME, aliases: [], matchedText: NAME }];
			},
		};
		return { wikidata, seen };
	}

	it.each(['high', 'low'] as const)(
		'reaches every Wikidata read of a resolve, the name match and the list path (%s)',
		async (priority) => {
			const { wikidata, seen } = recordingWikidata();
			const musicbrainz = fakeMusicBrainz();
			musicbrainz.onLookup = () => [MBID_A];
			const bridge = createIdentityBridge({ wikidata, musicBrainz: musicbrainz, cache: false });

			await bridge.resolveArtistLinks(APPLE_ID, { musicBrainzMode: 'when-unbridged', priority });
			await bridge.resolveArtistLinks(APPLE_ID, { allowNameMatch: true, artistName: NAME, priority });
			await bridge.resolveEntityLinks(Q1, { priority });
			await bridge.getArticleTitles(APPLE_ID, { knownQid: Q1, priority });
			await bridge.findEntityByAppleId(APPLE_ID, { priority });

			const reads = new Set(seen.map((entry) => entry.read));
			for (const read of [
				'search:P2850',
				'search:P434',
				'sitelinks',
				'labels',
				'names',
				'claims:P434',
				'claims:P2850',
				'claims:P571',
				'claims:P2031',
				'claims:P495',
			]) {
				expect(reads).toContain(read);
			}
			for (const entry of seen) expect(entry.options?.priority, entry.read).toBe(priority);
		},
	);

	it('lets a high resolve overtake queued normal ones on the shared gate', async () => {
		const sent: string[] = [];
		const wikimedia = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			limits: { minIntervalMs: 0, requestsPerSecond: 1_000 },
			slowRequest: false,
			// Answered a moment later, as a network does: what the answer sets off is queued
			// before the request after it finishes.
			fetch: async (url) => {
				const query = new URL(url).searchParams;
				const qid = query.get('ids') ?? query.get('entity') ?? '';
				const search = (query.get('gsrsearch') ?? '').replace(
					'haswbstatement:P2850=100000000',
					'Q900000',
				);
				sent.push(
					query.get('action') === 'query'
						? `search:${search}`
						: query.get('action') === 'wbgetentities'
							? `sitelinks:${qid}`
							: `claims:${qid}`,
				);
				await new Promise((resolve) => setTimeout(resolve, 2));
				if (query.get('action') === 'query') return fakeResponse(searchHit(search, 3));
				if (query.get('action') === 'wbgetentities') return fakeResponse(sitelinks(qid, { en: qid }));
				return fakeResponse(claimValues(query.get('property') ?? ''));
			},
		});
		const bridge = createIdentityBridge({ wikidata: createWikidataClient({ wikimedia }) });

		// All three are queued in the same turn: the gate's serial Action lane orders them.
		const results = await Promise.all([
			bridge.resolveArtistLinks(APPLE_ID),
			bridge.resolveArtistLinks('1000000002'),
			bridge.resolveArtistLinks('1000000003', { priority: 'high' }),
		]);
		expect(results.map((result) => result.links.qid)).toEqual([Q1, Q2, 'Q9000003']);

		const high = (kind: string) => kind.endsWith('Q9000003');
		const at = (kind: string) => sent.indexOf(kind);
		// The first search was on its way when the others queued; the high one overtakes the
		// normal one that was queued before it, and keeps the lane for its own next request.
		expect(sent.slice(0, 3)).toEqual([`search:${Q1}`, 'search:Q9000003', 'sitelinks:Q9000003']);
		// The sitelinks read carries the priority: queued after the first artist's, sent before.
		expect(at('sitelinks:Q9000003')).toBeLessThan(at(`sitelinks:${Q1}`));
		// And so does every claims read: all five of the high resolve go before any other.
		const claimReads = sent.filter((kind) => kind.startsWith('claims:'));
		expect(claimReads).toHaveLength(15);
		expect(claimReads.slice(0, 5).every(high)).toBe(true);
		// Search, sitelinks and five claims: the high resolve's seven requests in a row.
		expect(sent.slice(1, 8).every(high)).toBe(true);
	});
});
