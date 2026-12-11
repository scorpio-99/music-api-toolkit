import { ConfigError, resolveCache, resolveStaleOnError, safeLogger } from '../core/internal';
import { editionOf } from './article';
import { getBiography } from './biography';
import type { WikipediaContext } from './context';
import { WIKIPEDIA_PROVIDER } from './errors';
import {
	DEFAULT_CLOSING_MARKS,
	DEFAULT_MIN_LENGTH_AFTER_SENTENCE_TRIM,
	DEFAULT_SENTENCE_TERMINATORS,
} from './extract-cleanup';
import {
	DEFAULT_DAY_PUBLISH_LAG_DAYS,
	DEFAULT_MONTH_PUBLISH_LAG_DAYS,
	resolveWikipediaPageviewWindow,
} from './pageview-window';
import {
	assertAccess,
	assertAgent,
	assertTotalStore,
	getPageviewSpike,
	getPageviewTotal,
	getPageviews,
} from './pageviews';
import type { WikipediaBiographyCleanupRules, WikipediaClient, WikipediaClientConfig } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LANGUAGES: readonly string[] = ['en'];
/** The largest `exchars` the extract API takes, per MediaWiki documentation. */
const DEFAULT_MAX_CHARS = 1200;

function fail(message: string): never {
	throw new ConfigError(`wikipedia: ${message}`, { provider: WIKIPEDIA_PROVIDER });
}

function positive(name: string, value: number): number {
	if (!Number.isFinite(value) || value <= 0) {
		fail(`\`${name}\` must be a positive number, got ${String(value)}.`);
	}
	return value;
}

function nonNegative(name: string, value: number): number {
	if (!Number.isFinite(value) || value < 0) {
		fail(`\`${name}\` must be a non-negative number, got ${String(value)}.`);
	}
	return value;
}

const CONFIG_FIELDS: readonly string[] = [
	'wikimedia',
	'cache',
	'logger',
	'languages',
	'biography',
	'pageviews',
	'ttl',
	'staleOnError',
	'onStale',
	'now',
];
const BIOGRAPHY_FIELDS: readonly string[] = [
	'maxChars',
	'introOnly',
	'minLength',
	'preferredLength',
	'minLengthAfterSentenceTrim',
	'sentenceTerminators',
	'closingMarks',
	'cleanup',
];
const PAGEVIEW_FIELDS: readonly string[] = [
	'window',
	'access',
	'agent',
	'monthPublishLagDays',
	'dayPublishLagDays',
	'totalStore',
];
const TTL_FIELDS: readonly string[] = [
	'biographyMs',
	'biographyMissMs',
	'pageviewsMonthlyMs',
	'pageviewsDailyMs',
	'maxStaleMs',
];

/** An option under a name the client does not read is a mistake the caller cannot see: the
 *  default would apply without a word. */
function assertKnownFields(where: string, value: object, known: readonly string[]): void {
	for (const field of Object.keys(value)) {
		if (!known.includes(field)) {
			fail(`unknown option \`${where}${field}\`; the options are ${known.join(', ')}.`);
		}
	}
}

/** `value` when it is an object, `undefined` when it is left out; anything else is refused. */
function optionalObject<T extends object>(
	name: string,
	value: T | undefined,
	known: readonly string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		fail(`\`${name}\` must be an object.`);
	}
	assertKnownFields(`${name}.`, value, known);
	return value;
}

/** Runs a check that throws `TypeError`/`RangeError` for call arguments and reports it as the
 *  configuration error it is at construction. */
function configured<T>(name: string, check: () => T): T {
	try {
		return check();
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new ConfigError(`wikipedia: \`${name}\`: ${reason.replace(/^wikipedia: /, '')}`, {
			provider: WIKIPEDIA_PROVIDER,
			cause: error,
		});
	}
}

const RULE_FIELDS: readonly string[] = [
	'pronunciationWords',
	'parentheticalWords',
	'parentheticalPrefixes',
	'transform',
];
const RULE_LISTS = ['pronunciationWords', 'parentheticalWords', 'parentheticalPrefixes'] as const;

/** One entry of `biography.cleanup`, checked: a rule the clean-up cannot read would never
 *  apply, without a word. */
function checkedRules(key: string, rules: unknown): WikipediaBiographyCleanupRules {
	const name = `biography.cleanup.${key}`;
	const checked = optionalObject(name, rules as WikipediaBiographyCleanupRules | undefined, RULE_FIELDS);
	if (checked === undefined) fail(`\`${name}\` must be an object of rules.`);
	for (const field of RULE_LISTS) {
		const list: unknown = checked[field];
		if (list === undefined) continue;
		if (!Array.isArray(list) || list.some((word) => typeof word !== 'string')) {
			fail(`\`${name}.${field}\` must be an array of strings.`);
		}
	}
	if (checked.transform !== undefined && typeof checked.transform !== 'function') {
		fail(`\`${name}.transform\` must be a function.`);
	}
	return checked;
}

/** The clean-up rules keyed the way articles are: by edition subdomain, so rules written under
 *  `nb` or `be-x-old` apply to the edition those codes name. The subdomain's own entry wins.
 *  A key is `*` or an edition code (`ConfigError` otherwise: `EN` or `en_US` would never
 *  match an article). */
function cleanupByEdition(
	cleanup: Readonly<Record<string, WikipediaBiographyCleanupRules>> | undefined,
): Readonly<Record<string, WikipediaBiographyCleanupRules>> {
	const byEdition: Record<string, WikipediaBiographyCleanupRules> = {};
	if (cleanup === undefined) return byEdition;
	if (typeof cleanup !== 'object' || cleanup === null || Array.isArray(cleanup)) {
		fail('`biography.cleanup` must be an object of rules by edition code.');
	}
	const keys = Object.keys(cleanup);
	for (const key of keys) {
		const rules = checkedRules(key, cleanup[key]);
		const edition = key === '*' ? key : configured(`biography.cleanup.${key}`, () => editionOf(key));
		if (edition !== key && keys.includes(edition)) continue;
		byEdition[edition] = rules;
	}
	return byEdition;
}

/**
 * Biography extracts and pageviews over one shared Wikimedia client. The module never
 * searches by name: every call takes article titles the caller already holds, normally
 * Wikidata sitelinks. All state lives in the returned client.
 */
export function createWikipediaClient(config: WikipediaClientConfig): WikipediaClient {
	const wikimedia = config?.wikimedia;
	if (typeof wikimedia?.action !== 'function' || typeof wikimedia?.getJson !== 'function') {
		fail('`wikimedia` is required: pass the client from `createWikimediaClient`.');
	}
	assertKnownFields('', config, CONFIG_FIELDS);
	const ttl = optionalObject('ttl', config.ttl, TTL_FIELDS);

	const configuredLanguages = config.languages ?? DEFAULT_LANGUAGES;
	if (!Array.isArray(configuredLanguages) || configuredLanguages.length === 0) {
		fail('`languages` must be an array that names at least one language.');
	}
	// By subdomain, without repeats: `nb` and `no` are one edition, read once.
	const languages = [
		...new Set(
			(configuredLanguages as readonly string[]).map((lang) =>
				configured('languages', () => editionOf(lang)),
			),
		),
	];

	const biography = optionalObject('biography', config.biography, BIOGRAPHY_FIELDS) ?? {};
	const maxChars = biography.maxChars ?? DEFAULT_MAX_CHARS;
	if (!Number.isInteger(maxChars) || maxChars < 1) {
		fail(`\`biography.maxChars\` must be a whole number of at least 1, got ${String(maxChars)}.`);
	}
	const givenTerminators: unknown = biography.sentenceTerminators ?? DEFAULT_SENTENCE_TERMINATORS;
	if (
		!Array.isArray(givenTerminators) ||
		givenTerminators.some((terminator) => typeof terminator !== 'string' || terminator === '')
	) {
		fail('`biography.sentenceTerminators` must be an array of non-empty strings.');
	}
	const sentenceTerminators = [...(givenTerminators as readonly string[])];
	if (biography.introOnly !== undefined && typeof biography.introOnly !== 'boolean') {
		fail('`biography.introOnly` must be true or false.');
	}
	const givenMarks: unknown = biography.closingMarks ?? DEFAULT_CLOSING_MARKS;
	if (!Array.isArray(givenMarks) || givenMarks.some((mark) => typeof mark !== 'string' || mark === '')) {
		fail('`biography.closingMarks` must be an array of non-empty strings.');
	}
	const closingMarks = [...(givenMarks as readonly string[])];
	if (config.onStale !== undefined && typeof config.onStale !== 'function') {
		fail('`onStale` must be a function.');
	}

	const pageviews = optionalObject('pageviews', config.pageviews, PAGEVIEW_FIELDS) ?? {};
	const window = pageviews.window ?? { kind: 'all-time' };
	const monthPublishLagDays = nonNegative(
		'pageviews.monthPublishLagDays',
		pageviews.monthPublishLagDays ?? DEFAULT_MONTH_PUBLISH_LAG_DAYS,
	);
	const dayPublishLagDays = nonNegative(
		'pageviews.dayPublishLagDays',
		pageviews.dayPublishLagDays ?? DEFAULT_DAY_PUBLISH_LAG_DAYS,
	);
	const now = config.now ?? Date.now;
	if (typeof now !== 'function') fail('`now` must be a function returning epoch milliseconds.');
	// A malformed default window would otherwise fail on every later call.
	if (window.kind !== 'all-time') {
		configured('pageviews.window', () => resolveWikipediaPageviewWindow(window, Date.UTC(2020, 0, 15)));
	}

	const biographyTtlMs = positive('ttl.biographyMs', ttl?.biographyMs ?? 7 * DAY_MS);
	const maxStaleMs = nonNegative('ttl.maxStaleMs', ttl?.maxStaleMs ?? 30 * DAY_MS);
	const context: WikipediaContext = {
		wikimedia,
		// The default cache keeps a copy as long as a stale answer may use it, and no longer.
		cache: resolveCache(config.cache, WIKIPEDIA_PROVIDER, { maxStaleMs }),
		logger: safeLogger(config.logger),
		languages,
		biography: {
			maxChars,
			introOnly: biography.introOnly === true,
			minLength: nonNegative('biography.minLength', biography.minLength ?? 40),
			preferredLength: nonNegative('biography.preferredLength', biography.preferredLength ?? 120),
			minLengthAfterSentenceTrim: nonNegative(
				'biography.minLengthAfterSentenceTrim',
				biography.minLengthAfterSentenceTrim ?? DEFAULT_MIN_LENGTH_AFTER_SENTENCE_TRIM,
			),
			sentenceTerminators,
			closingMarks,
			cleanup: cleanupByEdition(biography.cleanup),
		},
		pageviews: {
			window,
			access: configured('pageviews.access', () => assertAccess(pageviews.access ?? 'all-access')),
			agent: configured('pageviews.agent', () => assertAgent(pageviews.agent ?? 'user')),
			monthPublishLagDays,
			dayPublishLagDays,
			totalStore: configured('pageviews.totalStore', () =>
				assertTotalStore(pageviews.totalStore ?? 'series'),
			),
		},
		ttl: {
			biographyMs: biographyTtlMs,
			biographyMissMs: positive('ttl.biographyMissMs', ttl?.biographyMissMs ?? biographyTtlMs),
			pageviewsMonthlyMs: positive('ttl.pageviewsMonthlyMs', ttl?.pageviewsMonthlyMs ?? 7 * DAY_MS),
			pageviewsDailyMs: positive('ttl.pageviewsDailyMs', ttl?.pageviewsDailyMs ?? DAY_MS),
			maxStaleMs,
		},
		staleOnError: resolveStaleOnError(config.staleOnError, 'never', WIKIPEDIA_PROVIDER),
		onStale: config.onStale,
		now,
	};

	return {
		getBiography: (request, options) => getBiography(context, request, options),
		getPageviews: (article, options) => getPageviews(context, article, options),
		getPageviewTotal: (articles, options) => getPageviewTotal(context, articles, options),
		getPageviewSpike: (articles, options) => getPageviewSpike(context, articles, options),
	};
}
