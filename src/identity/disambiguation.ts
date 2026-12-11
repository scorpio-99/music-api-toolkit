import { assertKnownFields, mapWithConcurrency, shownValue } from '../core/internal';
import type { WikidataExternalIdMatch } from '../wikidata/index';
import type { IdentitySameNameCandidate, IdentitySameNameOptions } from './types';

/** Lookups running at once inside one group: the request gate bounds the sockets anyway, this
 *  keeps a ten-way collision from queueing ahead of everything else. */
const LOOKUP_CONCURRENCY = 3;

interface Looked {
	index: number;
	match: WikidataExternalIdMatch | null;
}

const SAME_NAME_FIELDS: readonly string[] = ['dropUnresolved'];

/** The fields the bridge's `disambiguateSameName` reads: the clean-up's own and the read
 *  options of its searches. */
export const BRIDGE_SAME_NAME_FIELDS: readonly string[] = [
	...SAME_NAME_FIELDS,
	'priority',
	'refresh',
	'ticket',
	'maxQueueMs',
];

function invalidOption(message: string): never {
	throw new TypeError(`identity: ${message}`);
}

/** The caller's verdict on an unidentified entry. A callback that throws keeps the entry: a
 *  caller's bug must neither fail the cleanup nor hide an artist. */
function mayDrop<T>(dropUnresolved: ((item: T) => boolean) | undefined, artist: T): boolean {
	try {
		return dropUnresolved?.(artist) === true;
	} catch {
		return false;
	}
}

/**
 * Same-name cleanup for a list of artist search results, over an injected lookup.
 *
 * A streaming catalogue returns several entries per name — namesakes, distributor artefacts,
 * fragments of one artist's own catalogue — and nothing on its side tells them apart.
 * External identity does: the Wikidata item that carries an entry's Apple id, whose sitelink
 * count also ranks the namesakes. For each group of two or more entries with the same name
 * (NFC, trimmed, lower-cased; an entry whose `name` is no string is in no group):
 *   - entries that resolve to the SAME item are fragments of one artist: the first survives;
 *   - survivors reorder: identified ones by sitelink count descending (ties keep the input
 *     order), unidentified ones after them in input order;
 *   - an unidentified entry is removed only if `dropUnresolved` says so AND a sibling was
 *     identified, so an outage (nothing resolves) can never hide an artist;
 *   - the group keeps its positions in the list.
 * A lookup that rejects or throws counts as unidentified, and a `dropUnresolved` that throws
 * drops nothing. A list without a repeated name is returned as a copy, without a single
 * lookup. Throws `TypeError` for options that are no object or carry a field other than
 * `dropUnresolved`.
 */
export async function disambiguateIdentitySameNameWith<T extends IdentitySameNameCandidate>(
	artists: readonly T[],
	lookup: (appleArtistId: string) => Promise<WikidataExternalIdMatch | null>,
	options?: IdentitySameNameOptions<T>,
): Promise<readonly T[]> {
	assertSameNameOptions(options, SAME_NAME_FIELDS);
	return disambiguateWith(artists, lookup, options?.dropUnresolved);
}

/** `TypeError` for options that are no object or carry a field outside `fields`. */
export function assertSameNameOptions(options: unknown, fields: readonly string[]): void {
	if (options === undefined) return;
	if (typeof options !== 'object' || options === null || Array.isArray(options)) {
		invalidOption(
			`\`options\` must be an object, got ${Array.isArray(options) ? 'an array' : shownValue(options)}.`,
		);
	}
	assertKnownFields(invalidOption, '', options, fields);
}

/** The clean-up itself, for options already read (the bridge's method takes its read options
 *  in the same object). */
export async function disambiguateWith<T extends IdentitySameNameCandidate>(
	artists: readonly T[],
	lookup: (appleArtistId: string) => Promise<WikidataExternalIdMatch | null>,
	dropUnresolved: ((item: T) => boolean) | undefined,
): Promise<readonly T[]> {
	const groups = new Map<string, number[]>();
	artists.forEach((artist, index) => {
		const name: unknown = artist?.name;
		if (typeof name !== 'string') return;
		const key = name.normalize('NFC').trim().toLowerCase();
		const group = groups.get(key);
		if (group === undefined) groups.set(key, [index]);
		else group.push(index);
	});
	const colliding = [...groups.values()].filter((group) => group.length >= 2);
	// A copy: the caller's array is typed read-only and stays theirs.
	if (colliding.length === 0) return [...artists];

	// Every colliding entry in ONE pass, a few at a time: group by group, ten two-entry groups
	// would be ten rounds of two.
	const lookups = await mapWithConcurrency(
		colliding.flat(),
		LOOKUP_CONCURRENCY,
		async (index): Promise<Looked> => {
			const id = (artists[index] as T).appleArtistId;
			if (id === undefined || id === null || id === '') return { index, match: null };
			try {
				return { index, match: await lookup(String(id)) };
			} catch {
				return { index, match: null };
			}
		},
	);
	const matchOf = new Map<number, WikidataExternalIdMatch | null>();
	for (const entry of lookups) matchOf.set(entry.index, entry.match);

	const result = [...artists];
	const dropped = new Set<number>();
	for (const group of colliding) {
		const looked = group.map((index): Looked => ({ index, match: matchOf.get(index) ?? null }));
		const anyIdentified = looked.some((entry) => entry.match !== null);
		const seenItems = new Set<string>();
		const identified: Looked[] = [];
		const unidentified: Looked[] = [];
		for (const entry of looked) {
			if (entry.match !== null) {
				if (seenItems.has(entry.match.qid)) {
					dropped.add(entry.index);
					continue;
				}
				seenItems.add(entry.match.qid);
				identified.push(entry);
			} else if (anyIdentified && mayDrop(dropUnresolved, artists[entry.index] as T)) {
				dropped.add(entry.index);
			} else {
				unidentified.push(entry);
			}
		}
		// `sort` is stable: equal counts keep the input order.
		identified.sort((a, b) => (b.match?.sitelinkCount ?? 0) - (a.match?.sitelinkCount ?? 0));
		const ordered = [...identified, ...unidentified].map((entry) => artists[entry.index] as T);
		// Written back into the group's surviving slots, so the group as a whole keeps its
		// place among the other entries.
		const slots = group.filter((index) => !dropped.has(index));
		slots.forEach((slot, position) => {
			result[slot] = ordered[position] as T;
		});
	}
	return result.filter((_, index) => !dropped.has(index));
}
