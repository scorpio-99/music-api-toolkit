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
// Some refusals are reached only from this file (the unknown-field and no-object refusals of
// several factories' option groups), so a run filtered to one module folder does not see them;
// the whole suite does.

const USER_AGENT = 'example-app/1.0 (https://example.org/contact)';
const fetch = async (): Promise<never> => {
	throw new Error('no request is expected');
};

const PROVIDER_MODULES = [
	wikimediaModule,
	wikidataModule,
	wikipediaModule,
	musicBrainzModule,
	identityModule,
	appleMusicModule,
	ticketmasterModule,
];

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

	/** Every option group: a misspelt field to put inside it. */
	const GROUPS = [
		['apple-music', 'ttl', { albumsMs: 1 }],
		['apple-music', 'retry', { maxAttempts: 2 }],
		['apple-music', 'stallBreaker', { stallMs: 1 }],
		['wikimedia', 'stallBreaker', { stallMs: 1 }],
		['wikimedia', 'limits', { requestPerSecond: 1 }],
		['wikimedia', 'throttle', { baseMs: 1 }],
		['wikimedia', 'slowRequest', { threshold: 1 }],
		['musicbrainz', 'throttle', { maxCooldownWaitMs: 1 }],
		['musicbrainz', 'stallBreaker', { stallMs: 1 }],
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
		['ticketmaster', 'stallBreaker', { stallMs: 1 }],
	] as const;

	it.each(GROUPS)('%s: inside `%s`', (name, group, value) => {
		const create = factories[name] as (extra: Record<string, unknown>) => unknown;
		const field = Object.keys(value)[0] as string;
		expect(messageOf(() => create({ [group]: value }))).toMatch(
			new RegExp(`^${name}: unknown option \`${group}\\.${field}\`; the options are `),
		);
	});

	it.each(GROUPS)('%s: `%s` that is no object', (name, group) => {
		const create = factories[name] as (extra: Record<string, unknown>) => unknown;
		for (const value of [5, 'x', null, []]) {
			expect(messageOf(() => create({ [group]: value }))).toMatch(new RegExp(`^${name}: `));
		}
	});

	// The tables above are hand-written; these two keep them complete. A factory a provider module
	// adds, or an option group a factory adds, fails here until it has its rows.
	it('the table holds every factory a provider module exports', () => {
		const exported = PROVIDER_MODULES.flatMap((module) =>
			Object.entries(module as Record<string, unknown>).flatMap(([key, value]) =>
				/^create[A-Z]/.test(key) && typeof value === 'function' ? [value] : [],
			),
		);
		expect(exported).toHaveLength(Object.keys(factories).length);
		for (const factory of [
			createAppleMusicClient,
			createWikimediaClient,
			createWikidataClient,
			createWikipediaClient,
			createMusicBrainzClient,
			createIdentityBridge,
			createTicketmasterClient,
		]) {
			expect(exported).toContain(factory);
		}
	});

	it.each(Object.keys(factories))(
		'%s: every option that takes an object of fields has its rows',
		(name) => {
			const create = factories[name] as (extra: Record<string, unknown>) => unknown;
			const listed = /the options are (.+)\.$/.exec(messageOf(() => create({ cacheTtl: 5 })))?.[1];
			expect(listed).toBeDefined();
			const groups = (listed as string).split(', ').filter((option) => {
				try {
					create({ [option]: { probeField: 1 } });
				} catch (error) {
					return error instanceof ConfigError && error.message.includes(`\`${option}.probeField\``);
				}
				return false;
			});
			expect(groups.length).toBeGreaterThan(0);
			expect(groups.sort()).toEqual(
				GROUPS.filter(([module]) => module === name)
					.map(([, group]) => group as string)
					.sort(),
			);
		},
	);

	/** Where `null` is a documented value of its own rather than "the default". */
	const NULL_IS_A_VALUE = new Set(['ticketmaster segmentId', 'ticketmaster tributePattern']);

	/** The fields a factory names in its unknown-option message, at the top or inside `group`. */
	function optionsOf(create: (extra: Record<string, unknown>) => unknown, group?: string): string[] {
		const extra = group === undefined ? { cacheTtl: 5 } : { [group]: { cacheTtl: 5 } };
		const listed = /the options are (.+)\.$/.exec(messageOf(() => create(extra)))?.[1];
		expect(listed).toBeDefined();
		return (listed as string).split(', ');
	}

	it.each(Object.keys(factories))(
		'%s: null is refused with ConfigError for every option and every field of a group',
		(name) => {
			const create = factories[name] as (extra: Record<string, unknown>) => unknown;
			const groups = GROUPS.filter(([module]) => module === name).map(([, group]) => group as string);
			const configs = [
				...optionsOf(create)
					.filter((option) => !NULL_IS_A_VALUE.has(`${name} ${option}`))
					.map((option) => [option, { [option]: null }] as const),
				...groups.flatMap((group) =>
					optionsOf(create, group).map(
						(field) => [`${group}.${field}`, { [group]: { [field]: null } }] as const,
					),
				),
			];
			expect(configs.length).toBeGreaterThan(groups.length);
			for (const [option, extra] of configs) {
				let message: string;
				try {
					message = messageOf(() => create(extra));
				} catch {
					throw new Error(`${name}: \`${option}: null\` was accepted`);
				}
				// The User-Agent refusal names the header, as it does for every other wrong value.
				expect(message, option).toContain(option === 'userAgent' ? 'User-Agent' : `\`${option}\``);
			}
		},
	);

	it.each(Object.keys(factories))('%s: a logger that is no object is refused', (name) => {
		const create = factories[name] as (extra: Record<string, unknown>) => unknown;
		for (const logger of [null, 'console', 5, true]) {
			expect(messageOf(() => create({ logger }))).toMatch(new RegExp(`^${name}: \`logger\` must `));
		}
		expect(() => create({ logger: { debug() {}, warn() {} } })).not.toThrow();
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
	it('the root carries every provider module whole and from core only the product surface', () => {
		const fromProviders = new Set(PROVIDER_MODULES.flatMap((module) => Object.keys(module)));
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
			if (!PROVIDER_MODULES.some((module) => name in module)) expect(names, name).toContain(name);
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
		for (const module of PROVIDER_MODULES) {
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
		'AppleMusicRetryPolicy',
		'AppleMusicRequestPriority',
		'APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS',
		'expiresInSeconds',
		'AlbumMethods',
		'ArtistMethods',
		'ChartsMethods',
		'GenreMethods',
		'MusicVideoMethods',
		'PlaylistMethods',
		'PreviewMethods',
		'SearchMethods',
		'SongMethods',
		'StorefrontMethods',
		'getVenuesNear',
		'TicketmasterStaleEvent',
		'TicketmasterStaleKind',
		'TicketmasterRequestPriority',
		'attractionCandidatesMs',
		'maxPerSecond',
		'minSpacingMs',
		'resetAt',
		'WikipediaResponseError',
		'IdentityResponseError',
		'IdentityResponseErrorOptions',
		'WikipediaRequestPriority',
		'wikipediaEnBiographyCleanup',
		'wikipediaDeBiographyCleanup',
		'DEFAULT_IDENTITY_APPLE_STOREFRONTS',
		'DEFAULT_IDENTITY_HOME_WIKI_BY_COUNTRY',
		'wikidataQid',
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

	it('no suite or case title in test/ names a replaced name', () => {
		const title = /\b(?:describe|it|test)(?:\.each\(.*?\))?\(\s*(['"`])((?:(?!\1).)*)\1/g;
		const hits = filesUnder('test')
			.filter((file) => file !== 'test/consistency.test.ts')
			.flatMap((file) =>
				[...readFileSync(join(ROOT, file), 'utf8').matchAll(title)].flatMap((match) =>
					stale.test(match[2] as string) ? [`${file}: ${match[2] as string}`] : [],
				),
			);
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
		/a preview needs/i,
		/bursting|to bursts/i,
	];

	it.each(OVERSTATED)('%s is not claimed in src/', (pattern) => {
		expect(linesMatching(filesUnder('src'), pattern)).toEqual([]);
	});
});

describe('package scripts and the release path', () => {
	const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
		scripts: Record<string, string>;
		engines: { node: string };
	};
	const workflows = readdirSync(join(ROOT, '.github', 'workflows'))
		.filter((name) => /\.ya?ml$/.test(name))
		.map((name) => [name, readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8')] as const);
	const workflow = (name: string): string => workflows.find(([file]) => file === name)?.[1] ?? '';

	it('no script depends on the shell expanding a glob', () => {
		for (const [name, command] of Object.entries(manifest.scripts)) {
			expect(command, name).not.toMatch(/[*?]/);
		}
	});

	it('every script that runs a Node file runs one that exists', () => {
		const scripts = Object.values(manifest.scripts).flatMap((command) =>
			[...command.matchAll(/\bnode (scripts\/\S+\.mjs)\b/g)].map((match) => match[1] as string),
		);
		expect(scripts.length).toBeGreaterThanOrEqual(3);
		for (const script of scripts) expect(existsSync(join(ROOT, script)), script).toBe(true);
	});

	it('check runs every gate, the package and docs checks after the build they read', () => {
		expect(manifest.scripts.check?.split(' && ')).toEqual([
			'npm run lint',
			'npm run format:check',
			'npm run typecheck',
			'npm run test',
			'npm run build',
			'npm run typecheck:dist',
			'npm run check:package',
			'npm run check:docs',
		]);
	});

	it('a publish from any machine runs the whole check first', () => {
		expect(manifest.scripts.prepublishOnly).toBe('npm run check');
	});

	it('CI runs the same check, on the engines floor among others, and the suite west of UTC', () => {
		const ci = workflow('ci.yml');
		expect(ci).toMatch(/^\s+- run: npm run check$/m);
		const versions = /node-version: \[([\d, ]+)\]/
			.exec(ci)?.[1]
			?.split(',')
			.map((version) => Number(version.trim()));
		expect(versions).toBeDefined();
		const floor = /^>=(\d+)$/.exec(manifest.engines.node)?.[1];
		expect(floor, 'engines.node is a plain major floor').toBeDefined();
		expect(Math.min(...(versions as number[]))).toBe(Number(floor));
		expect(ci).toMatch(/TZ: America\/Los_Angeles\n(?:.*\n)*?\s+- run: npm test$/m);
	});

	it('a version tag publishes only what the check passed, with provenance', () => {
		const release = workflow('release.yml');
		expect(release).toMatch(/tags: \['v\*'\]/);
		expect(release).toMatch(/id-token: write/);
		const check = release.indexOf('- run: npm run check');
		const publish = release.indexOf('- run: npm publish --provenance --access public');
		expect(check).toBeGreaterThan(0);
		expect(publish).toBeGreaterThan(check);
	});

	it.each(workflows.map(([name]) => name))(
		'%s: read-only token, actions pinned to a commit, no stored credentials',
		(name) => {
			const text = workflow(name);
			expect(text).toMatch(/^permissions:\n {2}contents: read$/m);
			const uses = [...text.matchAll(/uses: (\S+)(.*)$/gm)];
			expect(uses.length).toBeGreaterThan(0);
			for (const [, action, comment] of uses) {
				expect(action, action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
				expect(comment, action).toMatch(/^ # v\d+/);
			}
			const checkouts = text.split('uses: actions/checkout@').slice(1);
			for (const step of checkouts)
				expect(step).toMatch(/^\S+.*\n\s+with:\n\s+persist-credentials: false$/m);
		},
	);
});
