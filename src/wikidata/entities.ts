import { deepFreeze, type StaleAnswerEvent } from '../core/index';
import { WIKIDATA_HOST, cachedRead, reportStale, requestOptions, type WikidataContext } from './context';
import { WikidataResponseError } from './errors';
import { editionOfSiteId, siteIdOfEdition } from './editions';
import { assertLanguage, assertQid, isWikidataQid } from './ids';
import { labelKey, sitelinksKey } from './keys';
import type { WikidataEntitySitelinks, WikidataReadOptions } from './types';

/** The most ids `wbgetentities` takes from an anonymous client in one call. */
const ENTITY_BATCH_SIZE = 50;
/** The multilingual label: per-language labels identical to it are being removed from
 *  Wikidata, so without it well-known items lose their label. */
const MULTILINGUAL = 'mul';

interface EntityRecord {
	id?: unknown;
	missing?: unknown;
	redirects?: { from?: unknown } | null;
	sitelinks?: Record<string, { title?: unknown } | null> | null;
	labels?: Record<string, { value?: unknown } | null> | null;
}

function uniqueQids(qids: readonly string[]): string[] {
	if (!Array.isArray(qids)) throw new TypeError('wikidata: expected an array of Wikidata item ids.');
	const unique = new Set<string>();
	for (const qid of qids as readonly unknown[]) {
		assertQid(qid);
		unique.add(qid);
	}
	return [...unique];
}

function chunksOf(ids: readonly string[], size: number): string[][] {
	const chunks: string[][] = [];
	for (let start = 0; start < ids.length; start += size) chunks.push(ids.slice(start, start + size));
	return chunks;
}

/**
 * The entities of one `wbgetentities` answer by the id they were ASKED under. Per Wikibase
 * documentation a redirected (merged) item is answered under its target's id and names the
 * asked id in `redirects.from`; it is filed under both.
 */
function entitiesByAskedId(data: unknown): Map<string, EntityRecord> {
	const entities = (data as { entities?: unknown } | null)?.entities;
	if (typeof entities !== 'object' || entities === null) {
		throw new WikidataResponseError('wikidata: the entity read answered without entities');
	}
	const byId = new Map<string, EntityRecord>();
	for (const [key, entity] of Object.entries(entities as Record<string, EntityRecord | null>)) {
		if (typeof entity !== 'object' || entity === null) continue;
		byId.set(key, entity);
		const from = entity.redirects?.from;
		if (typeof from === 'string') byId.set(from, entity);
	}
	return byId;
}

/**
 * Per-item cached reads behind batched requests: only the ids without a fresh entry are
 * asked for (all of them on a refresh), in chunks of 50, and every answered id is stored
 * under its own key. `readChunk` returns a value for EVERY id of its chunk or throws; a throw
 * stores nothing and rejects the call, also for the ids a stored copy past its lifetime exists
 * for. A fresh entry is read through the cache as well (not taken from the `peek` that found
 * it): `peek` is not a use, and an entry read only through batches would otherwise leave the
 * cache first, in the order it was stored.
 *
 * The stale answers of the single ids are reported once the WHOLE call resolves: a call that
 * rejects reports none, because its caller never received those answers.
 */
async function readPerItem<V>(
	context: WikidataContext,
	ids: readonly string[],
	keyOf: (id: string) => string,
	options: WikidataReadOptions | undefined,
	readChunk: (chunk: readonly string[]) => Promise<Map<string, V>>,
): Promise<Record<string, V>> {
	const result: Record<string, V> = {};
	const reported: StaleAnswerEvent[] = [];
	const batch: WikidataContext =
		context.onStale === undefined
			? context
			: {
					...context,
					onStale: (event) => {
						reported.push(event);
					},
				};
	const lacking: string[] = [];
	const fresh: string[] = [];
	if (options?.refresh === true) {
		lacking.push(...ids);
	} else {
		// One pass in the caller's order: the requests keep it.
		const stored = await Promise.all(ids.map((id) => context.cache.peek<V>(keyOf(id))));
		ids.forEach((id, index) => {
			const copy = stored[index];
			if (copy !== null && copy !== undefined && copy.ageMs < context.ttlMs) fresh.push(id);
			else lacking.push(id);
		});
	}

	const reads: Promise<void>[] = [];
	for (const id of fresh) {
		// Answered from the cache; an entry that expired since the peek is asked for alone.
		reads.push(
			cachedRead<V>(batch, keyOf(id), async () => (await readChunk([id])).get(id) as V, options).then(
				(value) => {
					result[id] = value;
				},
			),
		);
	}
	for (const chunk of chunksOf(lacking, ENTITY_BATCH_SIZE)) {
		// Sent by the first id whose entry really has to be fetched: when every id of the
		// chunk joins a read another caller already has in flight, no request goes out.
		let answer: Promise<Map<string, V>> | undefined;
		function load(): Promise<Map<string, V>> {
			answer ??= readChunk(chunk);
			return answer;
		}
		for (const id of chunk) {
			reads.push(
				cachedRead<V>(batch, keyOf(id), async () => (await load()).get(id) as V, options).then(
					(value) => {
						result[id] = value;
					},
				),
			);
		}
	}
	await Promise.all(reads);
	for (const event of reported) reportStale(context, event);
	return deepFreeze(result);
}

/** The Wikipedia titles of one entity: language editions only, limited to `sites` if given. */
function parseSitelinks(
	entity: EntityRecord,
	askedQid: string,
	sites: ReadonlySet<string> | null,
): WikidataEntitySitelinks {
	const titles: Record<string, string> = {};
	for (const [site, link] of Object.entries(entity.sitelinks ?? {})) {
		if (sites !== null && !sites.has(site)) continue;
		const edition = editionOfSiteId(site);
		const title = link?.title;
		if (edition !== null && typeof title === 'string' && title !== '') titles[edition] = title;
	}
	return { qid: isWikidataQid(entity.id) ? entity.id : askedQid, titles };
}

export async function getSitelinks(
	context: WikidataContext,
	qids: readonly string[],
	options: WikidataReadOptions & { languages: readonly string[] | 'all' },
): Promise<Record<string, WikidataEntitySitelinks | null>> {
	const ids = uniqueQids(qids);
	const languages = options?.languages;
	let sites: string[] | null = null;
	if (languages !== 'all') {
		if (!Array.isArray(languages) || languages.length === 0) {
			throw new TypeError(
				'wikidata: `languages` must be a non-empty array of edition codes, or "all".',
			);
		}
		for (const language of languages) assertLanguage(language);
		sites = [...new Set((languages as readonly string[]).map(siteIdOfEdition))].sort();
	}
	const siteSet = sites === null ? null : new Set(sites);
	const editions = sites === null ? 'all' : sites.join(',');
	const request = requestOptions(options);

	return readPerItem(
		context,
		ids,
		(qid) => sitelinksKey(editions, qid),
		options,
		async (chunk) => {
			const params: Record<string, string> = {
				action: 'wbgetentities',
				ids: chunk.join('|'),
				props: 'sitelinks',
			};
			if (sites !== null) params.sitefilter = sites.join('|');
			const byId = entitiesByAskedId(
				await context.wikimedia.action<unknown>(WIKIDATA_HOST, params, request),
			);
			const answers = new Map<string, WikidataEntitySitelinks | null>();
			for (const qid of chunk) {
				const entity = byId.get(qid);
				// A real answer mentions every asked item, a deleted one as `missing`. Without
				// the item the body is no statement about its articles.
				if (entity === undefined) {
					throw new WikidataResponseError(`wikidata: the sitelinks answer does not mention ${qid}`);
				}
				answers.set(qid, 'missing' in entity ? null : parseSitelinks(entity, qid, siteSet));
			}
			return answers;
		},
	);
}

export async function getLabels(
	context: WikidataContext,
	qids: readonly string[],
	options: WikidataReadOptions & { languages: readonly string[] },
): Promise<Record<string, string | null>> {
	const ids = uniqueQids(qids);
	if (!Array.isArray(options?.languages) || options.languages.length === 0) {
		throw new TypeError('wikidata: `languages` must be a non-empty array of language codes.');
	}
	for (const language of options.languages) assertLanguage(language);
	const order = [...new Set<string>([...(options.languages as readonly string[]), MULTILINGUAL])];
	const request = requestOptions(options);

	return readPerItem(
		context,
		ids,
		(qid) => labelKey(order, qid),
		options,
		async (chunk) => {
			const byId = entitiesByAskedId(
				await context.wikimedia.action<unknown>(
					WIKIDATA_HOST,
					{
						action: 'wbgetentities',
						ids: chunk.join('|'),
						props: 'labels',
						languages: order.join('|'),
					},
					request,
				),
			);
			const answers = new Map<string, string | null>();
			for (const qid of chunk) {
				const entity = byId.get(qid);
				if (entity === undefined) {
					throw new WikidataResponseError(`wikidata: the labels answer does not mention ${qid}`);
				}
				let label: string | null = null;
				for (const language of order) {
					const value = entity.labels?.[language]?.value;
					if (typeof value === 'string' && value !== '') {
						label = value;
						break;
					}
				}
				answers.set(qid, label);
			}
			return answers;
		},
	);
}
