import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as appleMusicModule from '../src/apple-music/index';
import { createAppleMusicClient } from '../src/apple-music/index';
import * as coreModule from '../src/core/index';
import { ConfigError, createMemoryCache } from '../src/core/index';
import * as identityModule from '../src/identity/index';
import { createIdentityBridge } from '../src/identity/index';
import * as root from '../src/index';
import * as musicBrainzModule from '../src/musicbrainz/index';
import { createMusicBrainzClient } from '../src/musicbrainz/index';
import * as ticketmasterModule from '../src/ticketmaster/index';
import { createTicketmasterClient } from '../src/ticketmaster/index';
import * as wikidataModule from '../src/wikidata/index';
import { createWikidataClient } from '../src/wikidata/index';
import * as wikimediaModule from '../src/wikimedia/index';
import { createWikimediaClient } from '../src/wikimedia/index';
import * as wikipediaModule from '../src/wikipedia/index';
import { createWikipediaClient } from '../src/wikipedia/index';

// Rules that hold across modules: one test per rule, so a module that drifts fails here.

const USER_AGENT = 'example-app/1.0 (https://example.org/contact)';
const fetch = async (): Promise<never> => {
	throw new Error('no request is expected');
};

function messageOf(create: () => unknown): string {
	try {
		create();
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		return (error as Error).message;
	}
	throw new Error('expected a ConfigError');
}

describe('every factory refuses an option it does not read', () => {
	const wikimedia = createWikimediaClient({ userAgent: USER_AGENT, fetch });
	const wikidata = createWikidataClient({ wikimedia });

	/** Each factory with a valid configuration plus `extra`. */
	const factories: Record<string, (extra: Record<string, unknown>) => unknown> = {
		'apple-music': (extra) => createAppleMusicClient({ token: 'synthetic-token', fetch, ...extra }),
		wikimedia: (extra) => createWikimediaClient({ userAgent: USER_AGENT, fetch, ...extra }),
		wikidata: (extra) => createWikidataClient({ wikimedia, ...extra }),
		wikipedia: (extra) => createWikipediaClient({ wikimedia, ...extra }),
		musicbrainz: (extra) => createMusicBrainzClient({ userAgent: USER_AGENT, fetch, ...extra }),
		identity: (extra) => createIdentityBridge({ wikidata, ...extra }),
		ticketmaster: (extra) => createTicketmasterClient({ apiKey: 'synthetic-key', fetch, ...extra }),
	};

	it.each(Object.keys(factories))('%s: at the top level, with ConfigError naming the option', (name) => {
		const create = factories[name] as (extra: Record<string, unknown>) => unknown;
		expect(() => create({})).not.toThrow();
		const message = messageOf(() => create({ cacheTtl: 5 }));
		expect(message).toMatch(new RegExp(`^${name}: unknown option \`cacheTtl\`; the options are `));
	});

	it.each([
		['apple-music', 'ttl', { albumsMs: 1 }],
		['apple-music', 'retry', { maxAttempts: 2 }],
		['wikimedia', 'limits', { requestPerSecond: 1 }],
		['wikimedia', 'throttle', { baseMs: 1 }],
		['wikimedia', 'slowRequest', { threshold: 1 }],
		['musicbrainz', 'throttle', { maxCooldownWaitMs: 1 }],
		['wikidata', 'ttl', { readMs: 1 }],
		['wikipedia', 'ttl', { biographyTtlMs: 1 }],
		['wikipedia', 'biography', { maxLength: 1 }],
		['wikipedia', 'pageviews', { lagDays: 1 }],
		['identity', 'ttl', { linkMs: 1 }],
		['ticketmaster', 'ttl', { venueMs: 1 }],
		['ticketmaster', 'retry', { maxAttempts: 2 }],
		['ticketmaster', 'rateLimit', { perSecond: 2 }],
		['ticketmaster', 'genreRules', { markers: [] }],
		['ticketmaster', 'collapseUpsells', { pattern: /x/ }],
	] as const)('%s: inside `%s`', (name, group, value) => {
		const create = factories[name] as (extra: Record<string, unknown>) => unknown;
		const field = Object.keys(value)[0] as string;
		expect(messageOf(() => create({ [group]: value }))).toMatch(
			new RegExp(`^${name}: unknown option \`${group}\\.${field}\`; the options are `),
		);
	});

	it.each([
		['apple-music', 'ttl'],
		['apple-music', 'retry'],
		['wikimedia', 'limits'],
		['wikimedia', 'throttle'],
		['musicbrainz', 'throttle'],
		['wikidata', 'ttl'],
		['wikipedia', 'ttl'],
		['wikipedia', 'biography'],
		['wikipedia', 'pageviews'],
		['identity', 'ttl'],
		['ticketmaster', 'ttl'],
		['ticketmaster', 'retry'],
		['ticketmaster', 'rateLimit'],
	] as const)('%s: `%s` that is no object', (name, group) => {
		const create = factories[name] as (extra: Record<string, unknown>) => unknown;
		for (const value of [5, 'x', null, []]) {
			expect(messageOf(() => create({ [group]: value }))).toMatch(new RegExp(`^${name}: `));
		}
	});

	it('core: createMemoryCache', () => {
		expect(() => createMemoryCache()).not.toThrow();
		expect(() => createMemoryCache({ maxEntries: 1, maxStaleMs: 1 })).not.toThrow();
		expect(messageOf(() => createMemoryCache({ maxEntrys: 1 } as never))).toBe(
			'unknown option `maxEntrys`; the options are maxEntries, maxBytes, maxStaleMs.',
		);
		for (const options of [5, 'x', null, []]) {
			expect(messageOf(() => createMemoryCache(options as never))).toBe(
				'the memory cache options must be an object.',
			);
		}
	});
});

const ROOT = join(import.meta.dirname, '..');

function filesUnder(directory: string): string[] {
	return readdirSync(join(ROOT, directory)).flatMap((name) => {
		const path = `${directory}/${name}`;
		if (statSync(join(ROOT, path)).isDirectory()) return filesUnder(path);
		return path.endsWith('.ts') ? [path] : [];
	});
}

/** `file:line: text` for every line of `files` that `pattern` matches. */
function linesMatching(files: readonly string[], pattern: RegExp): string[] {
	return files.flatMap((file) =>
		readFileSync(join(ROOT, file), 'utf8')
			.split('\n')
			.flatMap((line, index) =>
				pattern.test(line) ? [`${file}:${String(index + 1)}: ${line.trim()}`] : [],
			),
	);
}

describe('the entry points', () => {
	const providerModules = [
		wikimediaModule,
		wikidataModule,
		wikipediaModule,
		musicBrainzModule,
		identityModule,
		appleMusicModule,
		ticketmasterModule,
	];

	it('the root carries every provider module whole and from core only the product surface', () => {
		const fromProviders = new Set(providerModules.flatMap((module) => Object.keys(module)));
		for (const name of fromProviders) expect(Object.keys(root), name).toContain(name);
		const fromCore = Object.keys(root)
			.filter((name) => !fromProviders.has(name))
			.sort();
		expect(fromCore).toEqual(
			[
				'ConfigError',
				'HttpError',
				'MusicApiError',
				'NetworkError',
				'ParseError',
				'RateLimitError',
				'StalledError',
				'TimeoutError',
				'createMemoryCache',
				'createQueueTicket',
				'createUserAgent',
				'isConfigError',
				'isHttpError',
				'isMusicApiError',
				'isNetworkError',
				'isParseError',
				'isRateLimitError',
				'isStalledError',
				'isTimeoutError',
			].sort(),
		);
	});

	it('core exports its building blocks and none of the internal helpers', () => {
		const names = Object.keys(coreModule);
		for (const name of Object.keys(root)) {
			if (!providerModules.some((module) => name in module)) expect(names, name).toContain(name);
		}
		for (const internal of [
			'resolveFetch',
			'resolveCache',
			'resolveStaleOnError',
			'staleOnErrorCovers',
			'safeLogger',
			'silentLogger',
			'isQueueTicket',
			'createClock',
			'elapsedMs',
			'remainingMs',
			'MAX_TIMER_MS',
			'isStallError',
			'foldName',
			'decodeHtmlEntities',
			'mapWithConcurrency',
			'retry',
			'httpRetryDelay',
			'brandError',
			'configFailure',
		]) {
			expect(names, internal).not.toContain(internal);
			expect(Object.keys(root), internal).not.toContain(internal);
		}
	});

	it('no name is exported by two provider modules (the root would drop it)', () => {
		const seen = new Map<string, number>();
		for (const module of providerModules) {
			for (const name of Object.keys(module)) seen.set(name, (seen.get(name) ?? 0) + 1);
		}
		expect([...seen].filter(([, count]) => count > 1)).toEqual([]);
	});
});

describe('the sources name things by their present names', () => {
	// Names that were replaced by a provider-prefixed one. A bare mention in a comment sends a
	// reader to a symbol that does not exist.
	const REPLACED = [
		'articleUrl',
		'cleanBiographyExtract',
		'enBiographyCleanup',
		'deBiographyCleanup',
		'mergeCleanupRules',
		'PAGEVIEWS_FIRST_DAY',
		'resolvePageviewWindow',
		'measurePageviewSpike',
		'WikipediaRequestOptions',
		'WikimediaRequestOptions',
		'isMbid',
		'wikidataIdFromRelations',
		'bestClaim',
		'itemIdOf',
		'isQid',
		'ArtistLinks',
		'ArtistLinksResult',
		'ArtistArticleTitles',
		'SameNameCandidate',
		'SameNameOptions',
		'disambiguateSameNameWith',
		'DEFAULT_APPLE_STOREFRONTS',
		'DEFAULT_HOME_WIKI_BY_COUNTRY',
		'AppleMusicPriority',
		'AppleMusicRequestOptions',
		'previewOf',
		'flattenSong',
		'editorialText',
		'parseReleaseDate',
		'albumIdFromSongUrl',
		'isMusicVideoTrack',
		'isEmptyRelationship',
		'signDeveloperToken',
		'decodeDeveloperToken',
		'ROOT_MUSIC_GENRE_ID',
		'MAX_DEVELOPER_TOKEN_LIFETIME_SECONDS',
		'APPLE_MUSIC_TRACK_PAGE_CAP',
		'tokenRefreshMarginSeconds',
		'TicketmasterConfig',
		'TicketmasterCallOptions',
		'transientRetries',
		'maxThrottleRetries',
		'throttleRetryBaseMs',
		'staleIfErrorMs',
		'collapseUpsells\\(',
		'isUpsellName',
		'packageLabel',
		'genresConflict',
		'genresOverlap',
		'hasDiscriminativeGenre',
		'matchAttraction',
		'isNamesakeEvent',
		'isSameArtistName',
		'isTributeAct',
		'compareEventsByStart',
		'eventStartMs',
		'distanceKm',
		'dedupeVenues',
		'maxPagesFor',
		'WikidataResponseError',
		'WikimediaRetryConfig',
		'WikimediaLimits',
		'WikimediaRequestPriority',
		'MusicBrainzRequestPriority',
		'DEFAULT_BACKOFF_MAX_MS',
		'httpRetryDelay',
		'maxCooldownWaitMs',
		'maxCooldownMs',
	];
	// A word boundary on both sides, and not as a property (`attribution.articleUrl`, a result
	// field, keeps its name): the replaced names were free-standing identifiers.
	const stale = new RegExp(`(?<![.\\w])(?:${REPLACED.join('|')})(?![\\w])`);
	/** A comment line, or the comment at the end of a code line. */
	const comment = /^\s*(?:\/\*\*?|\*|\/\/)|\s\/\/\s/;

	it('no comment in src/ or test/ mentions a replaced name', () => {
		const hits = linesMatching(
			[...filesUnder('src'), ...filesUnder('test')].filter(
				(file) => file !== 'test/consistency.test.ts',
			),
			stale,
		).filter((hit) => comment.test(hit.slice(hit.indexOf(': ') + 2)));
		expect(hits).toEqual([]);
	});
});

describe('comments state what the verified provider terms say, or what this library does', () => {
	// Phrasings that claimed more than the terms on record, or drew a legal conclusion.
	const OVERSTATED = [
		/attribution duty/i,
		/Analytics API (?:asks|documentation a client)/,
		/without an\s+agreement|with an agreement/i,
		/throttles or blocks clients/,
		/not public-domain data/,
		/permitted rate/,
		/strictest rate class/,
		/Apple's terms (?:ask|want)/,
		/licence requires/i,
	];

	it.each(OVERSTATED)('%s is not claimed in src/', (pattern) => {
		expect(linesMatching(filesUnder('src'), pattern)).toEqual([]);
	});
});

describe('package scripts', () => {
	const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
		scripts: Record<string, string>;
	};

	it('no script depends on the shell expanding a glob', () => {
		for (const [name, command] of Object.entries(manifest.scripts)) {
			expect(command, name).not.toMatch(/[*?]/);
		}
	});

	it('typecheck:dist runs a Node script that exists', () => {
		const script = /^node (scripts\/\S+\.mjs)$/.exec(manifest.scripts['typecheck:dist'] ?? '')?.[1];
		expect(script).toBeDefined();
		expect(existsSync(join(ROOT, script as string))).toBe(true);
	});
});
