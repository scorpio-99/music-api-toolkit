import {
	ConfigError,
	DAY_MS,
	assertKnownFields,
	configFailure,
	errorMessage,
	loggerOption,
	nonNegativeNumber,
	optionalObject,
	orDefault,
	positiveInteger,
	resolveCache,
	resolveStaleOnError,
	safeLogger,
	type Fail,
} from '../core/internal';
import { editionOf } from './article';
import { getBiography } from './biography';
import { RULE_FIELDS } from './cleanup-presets';
import { WIKIPEDIA_PROVIDER, type WikipediaContext } from './context';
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
import type {
	WikipediaBiographyCleanupRules,
	WikipediaClient,
	WikipediaClientConfig,
	WikipediaPageviewWindow,
} from './types';

const DEFAULT_LANGUAGES: readonly string[] = ['en'];
/** The largest `exchars` the extract API takes, per MediaWiki documentation. */
const DEFAULT_MAX_CHARS = 1200;
const DEFAULT_BIOGRAPHY_TTL_MS = 7 * DAY_MS;
const DEFAULT_PAGEVIEWS_MONTHLY_TTL_MS = 7 * DAY_MS;
const DEFAULT_PAGEVIEWS_DAILY_TTL_MS = DAY_MS;
const DEFAULT_MAX_STALE_MS = 30 * DAY_MS;

const fail: Fail = configFailure(WIKIPEDIA_PROVIDER);

/** A non-negative number of `name`, its default when left out; `null` is refused. */
function nonNegativeOption(name: string, value: number | null | undefined, fallback: number): number {
	return nonNegativeNumber(fail, name, orDefault(fail, name, value, fallback));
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

/** Runs a check that throws `TypeError`/`RangeError` for call arguments and reports it as the
 *  configuration error it is at construction. */
function configured<T>(name: string, check: () => T): T {
	try {
		return check();
	} catch (error) {
		throw new ConfigError(`wikipedia: \`${name}\`: ${errorMessage(error).replace(/^wikipedia: /, '')}`, {
			provider: WIKIPEDIA_PROVIDER,
			cause: error,
		});
	}
}

const RULE_LISTS = ['pronunciationWords', 'parentheticalWords', 'parentheticalPrefixes'] as const;

/** One entry of `biography.cleanup`, checked: a rule the clean-up cannot read would never
 *  apply, without a word. */
function checkedRules(key: string, rules: unknown): WikipediaBiographyCleanupRules {
	const name = `biography.cleanup.${key}`;
	const checked = optionalObject(
		fail,
		name,
		rules as WikipediaBiographyCleanupRules | undefined,
		RULE_FIELDS,
	);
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
	const wikimedia = (config as Partial<WikipediaClientConfig> | null | undefined)?.wikimedia;
	if (typeof wikimedia?.action !== 'function' || typeof wikimedia?.getJson !== 'function') {
		fail('`wikimedia` is required: pass the client from `createWikimediaClient`.');
	}
	assertKnownFields(fail, '', config, CONFIG_FIELDS);
	const ttl = optionalObject(fail, 'ttl', config.ttl, TTL_FIELDS);

	const configuredLanguages = orDefault(fail, 'languages', config.languages, DEFAULT_LANGUAGES);
	if (!Array.isArray(configuredLanguages) || configuredLanguages.length === 0) {
		fail('`languages` must be an array that names at least one language.');
	}
	// By subdomain, without repeats: `nb` and `no` are one edition, read once.
	const languages = [
		...new Set(
			(configuredLanguages as readonly string[]).map((language) =>
				configured('languages', () => editionOf(language)),
			),
		),
	];

	const biography = optionalObject(fail, 'biography', config.biography, BIOGRAPHY_FIELDS) ?? {};
	const maxChars = positiveInteger(
		fail,
		'biography.maxChars',
		orDefault(fail, 'biography.maxChars', biography.maxChars, DEFAULT_MAX_CHARS),
	);
	const givenTerminators: unknown = orDefault(
		fail,
		'biography.sentenceTerminators',
		biography.sentenceTerminators,
		DEFAULT_SENTENCE_TERMINATORS,
	);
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
	const givenMarks: unknown = orDefault(
		fail,
		'biography.closingMarks',
		biography.closingMarks,
		DEFAULT_CLOSING_MARKS,
	);
	if (!Array.isArray(givenMarks) || givenMarks.some((mark) => typeof mark !== 'string' || mark === '')) {
		fail('`biography.closingMarks` must be an array of non-empty strings.');
	}
	const closingMarks = [...(givenMarks as readonly string[])];
	if (config.onStale !== undefined && typeof config.onStale !== 'function') {
		fail('`onStale` must be a function.');
	}

	const pageviews = optionalObject(fail, 'pageviews', config.pageviews, PAGEVIEW_FIELDS) ?? {};
	const window = orDefault<WikipediaPageviewWindow>(fail, 'pageviews.window', pageviews.window, {
		kind: 'all-time',
	});
	const monthPublishLagDays = nonNegativeOption(
		'pageviews.monthPublishLagDays',
		pageviews.monthPublishLagDays,
		DEFAULT_MONTH_PUBLISH_LAG_DAYS,
	);
	const dayPublishLagDays = nonNegativeOption(
		'pageviews.dayPublishLagDays',
		pageviews.dayPublishLagDays,
		DEFAULT_DAY_PUBLISH_LAG_DAYS,
	);
	const now = orDefault(fail, 'now', config.now, Date.now);
	if (typeof now !== 'function') fail('`now` must be a function returning epoch milliseconds.');
	// A malformed default window would otherwise fail on every later call.
	if (window.kind !== 'all-time') {
		configured('pageviews.window', () => resolveWikipediaPageviewWindow(window, Date.UTC(2020, 0, 15)));
	}

	const biographyTtlMs = nonNegativeOption('ttl.biographyMs', ttl?.biographyMs, DEFAULT_BIOGRAPHY_TTL_MS);
	const maxStaleMs = nonNegativeOption('ttl.maxStaleMs', ttl?.maxStaleMs, DEFAULT_MAX_STALE_MS);
	const context: WikipediaContext = {
		wikimedia,
		// The default cache keeps a copy as long as a stale answer may use it, and no longer.
		cache: resolveCache(config.cache, WIKIPEDIA_PROVIDER, { maxStaleMs }),
		logger: safeLogger(loggerOption(fail, config.logger)),
		languages,
		biography: {
			maxChars,
			introOnly: biography.introOnly === true,
			minLength: nonNegativeOption('biography.minLength', biography.minLength, 40),
			preferredLength: nonNegativeOption('biography.preferredLength', biography.preferredLength, 120),
			minLengthAfterSentenceTrim: nonNegativeOption(
				'biography.minLengthAfterSentenceTrim',
				biography.minLengthAfterSentenceTrim,
				DEFAULT_MIN_LENGTH_AFTER_SENTENCE_TRIM,
			),
			sentenceTerminators,
			closingMarks,
			cleanup: cleanupByEdition(biography.cleanup),
		},
		pageviews: {
			window,
			access: configured('pageviews.access', () =>
				assertAccess(orDefault(fail, 'pageviews.access', pageviews.access, 'all-access')),
			),
			agent: configured('pageviews.agent', () =>
				assertAgent(orDefault(fail, 'pageviews.agent', pageviews.agent, 'user')),
			),
			monthPublishLagDays,
			dayPublishLagDays,
			totalStore: configured('pageviews.totalStore', () =>
				assertTotalStore(orDefault(fail, 'pageviews.totalStore', pageviews.totalStore, 'series')),
			),
		},
		ttl: {
			biographyMs: biographyTtlMs,
			biographyMissMs: nonNegativeOption('ttl.biographyMissMs', ttl?.biographyMissMs, biographyTtlMs),
			pageviewsMonthlyMs: nonNegativeOption(
				'ttl.pageviewsMonthlyMs',
				ttl?.pageviewsMonthlyMs,
				DEFAULT_PAGEVIEWS_MONTHLY_TTL_MS,
			),
			pageviewsDailyMs: nonNegativeOption(
				'ttl.pageviewsDailyMs',
				ttl?.pageviewsDailyMs,
				DEFAULT_PAGEVIEWS_DAILY_TTL_MS,
			),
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
