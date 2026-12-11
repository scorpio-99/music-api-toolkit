import { keepNamed, stampList } from './entries';
import type { AppleMusicSearchOptions, AppleMusicSearchType, AppleMusicSuggestionsOptions } from './options';
import type { Transport } from './transport';
import type {
	AppleMusicAlbumResource,
	AppleMusicArtistResource,
	AppleMusicCatalogResource,
	AppleMusicMusicVideoResource,
	AppleMusicPage,
	AppleMusicPlaylistResource,
	AppleMusicSearchResults,
	AppleMusicSearchSuggestion,
	AppleMusicSongResource,
} from './types';
import { assertCount } from './validate';

const ALL_TYPES: readonly AppleMusicSearchType[] = [
	'artists',
	'albums',
	'songs',
	'playlists',
	'music-videos',
];
const ALL_KINDS = ['terms', 'topResults'] as const;
/** Above it `/search/suggestions` answers 400 with code 40005. */
const MAX_SUGGESTIONS = 10;

/** The search reads of `AppleMusicClient`. */
export interface AppleMusicSearchMethods {
	/**
	 * `/search`. Matches WHOLE tokens and carries no prominence signal: a prefix ranks literal
	 * namesakes above the prominent artist, and a partial word finds no title — that is what
	 * `searchSuggestions` is for. Album hits match album TITLES only and mix in singles.
	 * An empty term answers the empty shape without a request.
	 */
	search(term: string, options?: AppleMusicSearchOptions): Promise<AppleMusicSearchResults>;
	/**
	 * `/search/suggestions`: the ranking a type-ahead wants, partial words included. A
	 * `topResults` entry carries the full catalog resource (without `relationships`), told
	 * apart by its `type`. An empty term answers `[]` without a request.
	 */
	searchSuggestions(
		term: string,
		options?: AppleMusicSuggestionsOptions,
	): Promise<readonly AppleMusicSearchSuggestion[]>;
}

function pageOf<T extends { readonly type: string }>(
	results: Record<string, unknown> | undefined,
	type: T['type'],
	transport: Transport,
): AppleMusicPage<T> {
	const bucket = results?.[type] as { data?: unknown; next?: unknown } | undefined;
	const data = stampList<T>(bucket?.data, type, transport.logger);
	return typeof bucket?.next === 'string' ? { data, next: bucket.next } : { data };
}

function emptyResults(): AppleMusicSearchResults {
	return {
		artists: { data: [] },
		albums: { data: [] },
		songs: { data: [] },
		playlists: { data: [] },
		musicVideos: { data: [] },
	};
}

function typesOf(types: readonly AppleMusicSearchType[] | undefined): readonly AppleMusicSearchType[] {
	return types === undefined || types.length === 0 ? ALL_TYPES : types;
}

export function createSearchMethods(transport: Transport): AppleMusicSearchMethods {
	async function search(term: string, options?: AppleMusicSearchOptions): Promise<AppleMusicSearchResults> {
		assertCount('limit', options?.limit, 1);
		assertCount('offset', options?.offset, 0);
		const trimmed = typeof term === 'string' ? term.trim() : '';
		if (trimmed === '') return emptyResults();
		const envelope = await transport.get({
			kind: 'search',
			path: '/search',
			query: {
				term: trimmed,
				types: typesOf(options?.types),
				limit: options?.limit,
				offset: options?.offset,
			},
			options,
			ttlMs: transport.ttl.searchMs,
			persist: false,
			expect: 'results',
		});
		const results = (envelope as { results?: Record<string, unknown> } | null)?.results;
		return {
			artists: pageOf<AppleMusicArtistResource>(results, 'artists', transport),
			albums: pageOf<AppleMusicAlbumResource>(results, 'albums', transport),
			songs: pageOf<AppleMusicSongResource>(results, 'songs', transport),
			playlists: pageOf<AppleMusicPlaylistResource>(results, 'playlists', transport),
			musicVideos: pageOf<AppleMusicMusicVideoResource>(results, 'music-videos', transport),
		};
	}

	async function searchSuggestions(
		term: string,
		options?: AppleMusicSuggestionsOptions,
	): Promise<readonly AppleMusicSearchSuggestion[]> {
		const limit = options?.limit;
		if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_SUGGESTIONS)) {
			throw new RangeError(
				`apple-music: \`limit\` for suggestions must be an integer from 1 to ${MAX_SUGGESTIONS}, got ${String(limit)}.`,
			);
		}
		const trimmed = typeof term === 'string' ? term.trim() : '';
		if (trimmed === '') return [];
		const kinds = options?.kinds === undefined || options.kinds.length === 0 ? ALL_KINDS : options.kinds;
		const envelope = await transport.get({
			kind: 'search',
			path: '/search/suggestions',
			query: {
				term: trimmed,
				kinds,
				// Only `topResults` has resource types to choose.
				types: kinds.includes('topResults') ? typesOf(options?.types) : undefined,
				limit,
			},
			options,
			ttlMs: transport.ttl.searchMs,
			persist: false,
			expect: 'results',
		});
		const entries = (envelope as { results?: { suggestions?: unknown } } | null)?.results?.suggestions;
		if (!Array.isArray(entries)) return [];

		const suggestions: AppleMusicSearchSuggestion[] = [];
		for (const entry of entries as {
			kind?: unknown;
			searchTerm?: unknown;
			displayTerm?: unknown;
			content?: unknown;
		}[]) {
			if (entry?.kind === 'terms') {
				if (typeof entry.searchTerm !== 'string') continue;
				suggestions.push({
					kind: 'terms',
					searchTerm: entry.searchTerm,
					displayTerm: typeof entry.displayTerm === 'string' ? entry.displayTerm : entry.searchTerm,
				});
			} else if (entry?.kind === 'topResults') {
				// The wire `type` is the discriminator here; an entry without one cannot be used.
				const [content] = keepNamed<AppleMusicCatalogResource>([entry.content], transport.logger);
				if (content === undefined || !ALL_TYPES.includes(content.type)) continue;
				suggestions.push({ kind: 'topResults', content });
			}
		}
		return suggestions;
	}

	return { search, searchSuggestions };
}
