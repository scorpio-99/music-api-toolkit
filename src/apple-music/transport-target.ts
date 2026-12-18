import { encodeText } from '../core/internal';
import { APPLE_MUSIC_PROVIDER } from './errors';
import type { AppleMusicReadOptions } from './options';
import type { Query, Target, TransportRequest } from './transport-types';
import { assertLanguage, assertStorefront } from './validate';

// Request building: the URL a request goes to and the cache key it is filed under.

/** The version segment of every key: bumped only when the library changes WHAT it stores. */
const KEY_VERSION = 'v1';

function encodeValue(value: string | number): string {
	// Spaces as `+`. A comma stays literal: it is the list separator of Apple's parameters
	// (`ids`, `types`, `include`), and a list that arrives as one string (a `next` href, a path
	// handed to `request`) must go out in the form a list is sent in.
	return encodeText(String(value)).replace(/%20/g, '+').replace(/%2C/gi, ',');
}

/** `name=value` pairs sorted by name; list values de-duplicated, sorted and comma-joined, so
 *  the order a caller lists `types` or `ids` in changes neither the URL nor the cache key. */
function canonicalQuery(query: Query | undefined): string {
	if (!query) return '';
	const pairs: string[] = [];
	for (const name of Object.keys(query).sort()) {
		const value = query[name];
		if (value === undefined || value === null) continue;
		if (typeof value === 'string' || typeof value === 'number') {
			if (value === '') continue;
			pairs.push(`${encodeValue(name)}=${encodeValue(value)}`);
			continue;
		}
		const list = [...new Set(value.map(String))].filter((entry) => entry !== '').sort();
		if (list.length === 0) continue;
		pairs.push(`${encodeValue(name)}=${list.map(encodeValue).join(',')}`);
	}
	return pairs.join('&');
}

/** What a client's requests default to. */
export interface TargetDefaults {
	baseUrl: string;
	storefront: string;
	language: string | undefined;
}

export interface TargetResolver {
	/** The storefront a call with these options goes to. Validates. */
	storefrontOf(options?: AppleMusicReadOptions): string;
	/** The URL and the cache key of `request`. Validates the storefront and the language. */
	resolve(request: TransportRequest): Target;
}

export function createTargetResolver(defaults: TargetDefaults): TargetResolver {
	function storefrontOf(options?: AppleMusicReadOptions): string {
		const storefront = options?.storefront ?? defaults.storefront;
		assertStorefront(storefront);
		return storefront;
	}

	function resolve(request: TransportRequest): Target {
		const { options } = request;
		const catalog = request.root !== 'global';
		const storefront = catalog ? storefrontOf(options) : '';

		const query: Query = { ...request.query };
		// A `next` href may carry the language it was produced with; an explicit choice wins.
		const carried = typeof query.l === 'string' && query.l !== '' ? query.l : undefined;
		delete query.l;
		let language = options?.language === null ? undefined : (options?.language ?? defaults.language);
		if (options?.language !== null) language ??= carried;
		if (language !== undefined) assertLanguage(language);

		const keyed = canonicalQuery(query);
		const sent = canonicalQuery(language === undefined ? query : { ...query, l: language });
		const { path } = request;
		const scope = request.raw === true ? 'raw' : 'catalog';
		return {
			url: `${defaults.baseUrl}/v1${catalog ? `/catalog/${storefront}` : ''}${path}${sent === '' ? '' : `?${sent}`}`,
			path,
			storefront,
			// Storefront and language are segments of their own: an answer for one country or
			// one language must never serve a request for another.
			key: `${APPLE_MUSIC_PROVIDER}:${scope}:${KEY_VERSION}:${catalog ? storefront : '-'}:${language ?? '-'}:${request.path}?${keyed}`,
		};
	}

	return { storefrontOf, resolve };
}
