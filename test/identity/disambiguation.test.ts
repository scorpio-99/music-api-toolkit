import { describe, expect, it, vi } from 'vitest';
import { createIdentityBridge, disambiguateIdentitySameNameWith } from '../../src/identity/index';
import type { WikidataClient, WikidataExternalIdMatch } from '../../src/wikidata/index';
import { createWorld, errorBody, searchHit, searchNone } from './fixtures';

interface Entry {
	name: string;
	appleArtistId?: string;
	artworkUrl?: string;
}

function lookupOf(matches: Record<string, WikidataExternalIdMatch | null | Error>) {
	return vi.fn(async (appleArtistId: string) => {
		const match = matches[appleArtistId] ?? null;
		if (match instanceof Error) throw match;
		return match;
	});
}

function entry(appleArtistId: string, name = 'Nova', artworkUrl?: string): Entry {
	return { name, appleArtistId, artworkUrl };
}

describe('disambiguateIdentitySameNameWith', () => {
	it('returns a copy of the list for unique names, without a lookup', async () => {
		const lookup = lookupOf({});
		const artists = [entry('1', 'Nova'), entry('2', 'Vega'), entry('3', 'Lyra')];
		const result = await disambiguateIdentitySameNameWith(artists, lookup);
		expect(result).toEqual(artists);
		// The input is typed read-only: handing it back as a mutable array would let a caller
		// change a list it does not own.
		expect(result).not.toBe(artists);
		expect(lookup).not.toHaveBeenCalled();
	});

	it('puts the better-linked namesake first, unidentified ones after in input order, the group in its slots', async () => {
		const lookup = lookupOf({
			'2': { qid: 'Q9000002', sitelinkCount: 4 },
			'4': { qid: 'Q9000004', sitelinkCount: 60 },
			'5': { qid: 'Q9000005', sitelinkCount: 4 },
		});
		const artists = [
			entry('1', ' nova '),
			entry('9', 'Vega'),
			entry('2', 'Nova'),
			entry('3', 'NOVA'),
			entry('8', 'Lyra'),
			entry('4', 'Nova'),
			entry('5', 'Nova'),
		];
		const result = await disambiguateIdentitySameNameWith(artists, lookup);
		// Ties (2 and 5) keep the input order; the other names stay where they were.
		expect(result.map((artist) => artist.appleArtistId)).toEqual(['4', '9', '2', '5', '8', '1', '3']);
		expect(artists.map((artist) => artist.appleArtistId)).toEqual(['1', '9', '2', '3', '8', '4', '5']);
	});

	it('keeps only the first of two entries that bridge to the same item', async () => {
		const lookup = lookupOf({
			'1': { qid: 'Q9000001', sitelinkCount: 10 },
			'2': { qid: 'Q9000001', sitelinkCount: 10 },
			'3': { qid: 'Q9000003', sitelinkCount: 2 },
		});
		const result = await disambiguateIdentitySameNameWith([entry('1'), entry('2'), entry('3')], lookup);
		expect(result.map((artist) => artist.appleArtistId)).toEqual(['1', '3']);
	});

	it('drops an unidentified entry only by the predicate and only when a sibling was identified', async () => {
		const artists = [
			entry('1', 'Nova', 'https://example.org/a.jpg'),
			entry('2'),
			entry('3', 'Nova', 'https://example.org/c.jpg'),
		];
		function withoutArtwork(item: Entry): boolean {
			return item.artworkUrl === undefined;
		}

		const identified = lookupOf({ '3': { qid: 'Q9000003', sitelinkCount: 9 } });
		const dropped = await disambiguateIdentitySameNameWith(artists, identified, {
			dropUnresolved: withoutArtwork,
		});
		expect(dropped.map((artist) => artist.appleArtistId)).toEqual(['3', '1']);

		// Nothing identified (an outage looks the same): nobody is hidden.
		const none = await disambiguateIdentitySameNameWith(artists, lookupOf({}), {
			dropUnresolved: withoutArtwork,
		});
		expect(none.map((artist) => artist.appleArtistId)).toEqual(['1', '2', '3']);

		// Without the option nothing is ever dropped for being unidentified.
		const kept = await disambiguateIdentitySameNameWith(artists, identified);
		expect(kept.map((artist) => artist.appleArtistId)).toEqual(['3', '1', '2']);
	});

	it('counts a lookup that throws as unidentified and hides nobody', async () => {
		const lookup = lookupOf({ '1': new Error('throttled'), '2': new Error('throttled') });
		const artists = [entry('1'), entry('2')];
		const result = await disambiguateIdentitySameNameWith(artists, lookup, {
			dropUnresolved: () => true,
		});
		expect(result.map((artist) => artist.appleArtistId)).toEqual(['1', '2']);
	});

	it('never looks up an entry without an Apple id', async () => {
		const lookup = lookupOf({ '2': { qid: 'Q9000002', sitelinkCount: 1 } });
		const artists: Entry[] = [{ name: 'Nova' }, entry('2'), { name: 'Nova', appleArtistId: '' }];
		const result = await disambiguateIdentitySameNameWith(artists, lookup);
		expect(lookup.mock.calls).toEqual([['2']]);
		expect(result).toEqual([artists[1], artists[0], artists[2]]);
	});

	it('runs at most three lookups of a group at once', async () => {
		let running = 0;
		let peak = 0;
		async function lookup(): Promise<null> {
			running++;
			peak = Math.max(peak, running);
			await new Promise((resolve) => setTimeout(resolve, 1));
			running--;
			return null;
		}
		await disambiguateIdentitySameNameWith(
			Array.from({ length: 8 }, (_, index) => entry(String(index + 1))),
			lookup,
		);
		expect(peak).toBe(3);
	});

	it('looks up every colliding group in one pass, three at a time, not group after group', async () => {
		let running = 0;
		let peak = 0;
		const order: string[] = [];
		async function lookup(appleArtistId: string): Promise<WikidataExternalIdMatch | null> {
			order.push(appleArtistId);
			running++;
			peak = Math.max(peak, running);
			await new Promise((resolve) => setTimeout(resolve, 1));
			running--;
			// The second entry of each group is the better linked one.
			return { qid: `Q${appleArtistId}`, sitelinkCount: Number(appleArtistId) % 2 === 0 ? 9 : 1 };
		}
		// Ten names, two entries each: group by group that is ten rounds of two lookups.
		const artists = Array.from({ length: 20 }, (_, index) =>
			entry(String(index + 1), `Name ${Math.floor(index / 2)}`),
		);
		const result = await disambiguateIdentitySameNameWith(artists, lookup);
		expect(peak).toBe(3);
		expect(order).toEqual(artists.map((artist) => artist.appleArtistId));
		// Every group still reorders within its own slots.
		const swapped = artists.flatMap((_, index) =>
			index % 2 === 0 ? [artists[index + 1], artists[index]] : [],
		);
		expect(result).toEqual(swapped);
	});
});

describe('a `dropUnresolved` that throws', () => {
	it('drops nothing and does not fail the cleanup', async () => {
		const lookup = lookupOf({ '1': { qid: 'Q9000001', sitelinkCount: 3 } });
		const artists = [entry('1'), entry('2'), entry('3')];
		const result = await disambiguateIdentitySameNameWith(artists, lookup, {
			dropUnresolved: (artist) => {
				if (artist.appleArtistId === '2') throw new Error('synthetic');
				return true;
			},
		});
		expect(result.map((artist) => artist.appleArtistId)).toEqual(['1', '2']);
	});
});

describe('disambiguateSameName on the bridge', () => {
	it("hands the call's priority and refresh to every Apple id search", async () => {
		const calls: unknown[][] = [];
		const wikidata = {
			findEntityByExternalId: async (...args: unknown[]) => {
				calls.push(args);
				return null;
			},
		} as unknown as WikidataClient;
		const bridge = createIdentityBridge({ wikidata });
		const artists = [entry('1000000001'), entry('1000000002')];
		await bridge.disambiguateSameName(artists, { priority: 'low', refresh: true });
		await bridge.disambiguateSameName(artists);
		const ticket = { kind: 'queue-ticket' };
		expect(calls).toEqual([
			['P2850', '1000000001', { priority: 'low', refresh: true, ticket }],
			['P2850', '1000000002', { priority: 'low', refresh: true, ticket }],
			['P2850', '1000000001', { priority: undefined, refresh: false, ticket }],
			['P2850', '1000000002', { priority: undefined, refresh: false, ticket }],
		]);
		// One ticket per call, shared by every search of that call.
		const tickets = calls.map((args) => (args[2] as { ticket: unknown }).ticket);
		expect(tickets[0]).toBe(tickets[1]);
		expect(tickets[2]).toBe(tickets[3]);
		expect(tickets[0]).not.toBe(tickets[2]);
	});

	it('asks the searches again with `refresh`', async () => {
		const world = createWorld({
			'search:P2850=1000000001': searchHit('Q9000001', 3),
			'search:P2850=1000000002': searchHit('Q9000002', 80),
		});
		const artists = [entry('1000000001'), entry('1000000002')];
		await world.bridge.disambiguateSameName(artists);
		await world.bridge.disambiguateSameName(artists);
		expect(world.sent).toHaveLength(2);
		await world.bridge.disambiguateSameName(artists, { refresh: true });
		expect(world.sent).toHaveLength(4);
	});

	it('ranks through the cached Apple id search, Wikidata only, and survives a failed lookup', async () => {
		const world = createWorld({
			'search:P2850=1000000001': searchHit('Q9000001', 3),
			'search:P2850=1000000002': searchHit('Q9000002', 80),
			'search:P2850=1000000003': errorBody('internal_api_error_DBQueryError'),
			'search:P2850=1000000004': searchNone(),
		});
		const artists = [
			entry('1000000001'),
			entry('1000000002'),
			entry('1000000003'),
			entry('1000000004'),
			entry('not-digits'),
		];
		const result = await world.bridge.disambiguateSameName(artists);
		expect(result.map((artist) => artist.appleArtistId)).toEqual([
			'1000000002',
			'1000000001',
			'1000000003',
			'1000000004',
			'not-digits',
		]);
		expect(world.sent).toHaveLength(4);
		expect(world.musicbrainz.lookups).toEqual([]);

		// Warm: the answered searches are cached, only the failed one is asked again.
		await world.bridge.disambiguateSameName(artists);
		expect(world.sent).toHaveLength(5);

		const unique = [entry('1000000001', 'Vega'), entry('1000000002', 'Lyra')];
		expect(await world.bridge.disambiguateSameName(unique)).toEqual(unique);
	});
});

describe('same-name groups', () => {
	it('group names in NFC and leave entries without a name out', async () => {
		const lookup = lookupOf({
			'1': { qid: 'Q9000001', sitelinkCount: 3 },
			'2': { qid: 'Q9000001', sitelinkCount: 3 },
		});
		const artists = [entry('1', 'Beyonce\u0301'), entry('2', 'Beyonc\u00e9')];
		// The same artist under two encodings of one name: a fragment, dropped.
		expect(await disambiguateIdentitySameNameWith(artists, lookup)).toEqual([artists[0]]);

		const nameless = vi.fn(async () => null);
		const unnamed = [{ appleArtistId: '1' }, { appleArtistId: '2' }] as unknown as Entry[];
		expect(await disambiguateIdentitySameNameWith(unnamed, nameless)).toEqual(unnamed);
		expect(nameless).not.toHaveBeenCalled();
	});

	it('drop an unidentified entry only for a dropUnresolved that returns true', async () => {
		const lookup = lookupOf({ '1': { qid: 'Q9000001', sitelinkCount: 3 } });
		const artists = [entry('1'), entry('2')];
		const truthy = (() => 1) as unknown as (item: Entry) => boolean;
		expect(await disambiguateIdentitySameNameWith(artists, lookup, { dropUnresolved: truthy })).toEqual(
			artists,
		);
	});

	it('take dropUnresolved through the bridge', async () => {
		const world = createWorld({
			'search:P2850=1000000001': searchHit('Q9000001', 3),
			'search:P2850=1000000002': searchNone(),
		});
		const artists = [entry('1000000001'), entry('1000000002')];
		expect(await world.bridge.disambiguateSameName(artists, { dropUnresolved: () => true })).toEqual([
			artists[0],
		]);
	});
});
