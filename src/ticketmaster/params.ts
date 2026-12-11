import { redactUrl } from '../core/internal';
import { roundCoordinate } from './geo';
import type {
	TicketmasterCollapseUpsellOptions,
	TicketmasterEventQuery,
	TicketmasterGeoCircle,
	TicketmasterImageSelection,
} from './model';
import { clampPageSize } from './paging';

/** Query parameters in sending order. The API key is NOT among them: the transport adds it
 *  to the URL only, so nothing built from this record (cache keys, log lines) can carry it. */
export type TicketmasterParams = Record<string, string>;

/** What every key of this module starts with. */
export const TICKETMASTER_KEY_PREFIX = 'ticketmaster:';
/** Version of the stored shapes; part of every key, behind the scope. */
const KEY_VERSION = 'v1';

/** `YYYY-MM-DDTHH:mm:ssZ`: the API rejects fractional seconds. */
export function formatTicketmasterDateTime(value: Date | number): string {
	return `${new Date(value).toISOString().slice(0, 19)}Z`;
}

/** A date option of a call as the API takes it; `RangeError` naming the option for anything
 *  that is not a valid `Date` or epoch-ms number. */
function dateTimeParam(name: string, value: Date | number): string {
	const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Number.NaN;
	if (!Number.isFinite(ms) || !Number.isFinite(new Date(ms).getTime())) {
		throw new RangeError(`ticketmaster: \`${name}\` must be a valid Date or epoch milliseconds.`);
	}
	return formatTicketmasterDateTime(ms);
}

/** The id of a single-resource read, trimmed. `TypeError` for an empty or blank one or a
 *  non-string: it would be sent as `/events/.json`, cost a counted call, and come back as a
 *  "gone" that is then stored. */
export function resourceId(id: string): string {
	const trimmed = typeof id === 'string' ? id.trim() : '';
	if (trimmed === '') throw new TypeError('ticketmaster: an id must be a non-empty string.');
	return trimmed;
}

/** A `countryCode` option: trimmed and upper-cased, so `de` and `DE` are one request and one
 *  key; `undefined` for a missing or blank one. */
export function countryCodeOf(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'string') throw new TypeError('ticketmaster: `countryCode` must be a string.');
	const code = value.trim().toUpperCase();
	return code === '' ? undefined : code;
}

/** Refuses a geo circle the API cannot answer (a call argument, so `RangeError`; a wrong type
 *  is a `TypeError`): a latitude outside -90..90, a longitude outside -180..180, a radius
 *  that is not a positive number, a unit other than 'km' and 'miles'. */
export function assertGeoCircle(circle: TicketmasterGeoCircle): void {
	if (typeof circle !== 'object' || circle === null) {
		throw new TypeError('ticketmaster: a geo circle must be an object.');
	}
	const { latitude, longitude, radius, unit } = circle;
	if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !Number.isFinite(radius)) {
		throw new RangeError('ticketmaster: a geo circle needs a finite latitude, longitude and radius.');
	}
	if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
		throw new RangeError(
			`ticketmaster: a geo circle needs a latitude in -90..90 and a longitude in -180..180, got ${String(latitude)}, ${String(longitude)}.`,
		);
	}
	if (radius <= 0) {
		throw new RangeError(`ticketmaster: a geo circle needs a radius above 0, got ${String(radius)}.`);
	}
	if (unit !== undefined && unit !== 'km' && unit !== 'miles') {
		throw new TypeError(`ticketmaster: a geo circle's \`unit\` is 'km' or 'miles', got ${String(unit)}.`);
	}
}

/** Trimmed, de-duplicated, SORTED and comma-joined: the same set of ids must give the same
 *  request and the same cache key whatever order the caller holds them in. */
function idList(name: string, ids: string | readonly string[]): string {
	const list = uniqueSorted(typeof ids === 'string' ? [ids] : ids, name);
	// An empty filter is no filter: the API would answer with every event.
	if (list.length === 0) throw new TypeError(`ticketmaster: \`${name}\` names no id.`);
	return list.join(',');
}

/** The ids trimmed, without blanks and repeats, sorted. `TypeError` for a list that is not an
 *  array of strings. */
export function uniqueSorted(ids: readonly string[], name = 'ids'): string[] {
	const list: unknown = ids;
	if (!Array.isArray(list) || list.some((id) => typeof id !== 'string')) {
		throw new TypeError(`ticketmaster: \`${name}\` must be a string or an array of strings.`);
	}
	return [...new Set(ids.map((id) => id.trim()).filter(Boolean))].sort();
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
	const chunks: T[][] = [];
	for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
	return chunks;
}

/**
 * The geo filter. The point is ROUNDED before it leaves, and the same rounded value goes into
 * the cache key: a raw device fix would hand the provider an exact position, and an entry
 * keyed on a coarser point than the one requested would answer a neighbour with events
 * fetched for somewhere else.
 *
 * `geoPoint` carries "<latitude>,<longitude>". That is the form with production evidence;
 * the API reference describes the parameter as a geohash (see the module docs, "Unverified
 * against the live API"). `latlong` is deprecated and not used.
 */
export function geoParams(circle: TicketmasterGeoCircle, coordinateDecimals: number): TicketmasterParams {
	assertGeoCircle(circle);
	const { latitude, longitude, radius } = circle;
	return {
		geoPoint: `${String(roundCoordinate(latitude, coordinateDecimals))},${String(roundCoordinate(longitude, coordinateDecimals))}`,
		radius: String(Math.max(1, Math.round(radius))),
		unit: circle.unit ?? 'km',
	};
}

export interface EventParamDefaults {
	locale: string;
	segmentId: string | null;
	coordinateDecimals: number;
	now: number;
	/** Page size when the query names none. */
	size: number;
}

export interface EventParams {
	/** What is sent. */
	params: TicketmasterParams;
	/** What the cache key is built from: the same record, except that `upcomingOnly` is the
	 *  flag `~upcoming` instead of the instant (the instant would make every key unique). */
	keyParams: TicketmasterParams;
	size: number;
}

/** Parameter names the client writes itself, lower-case. `extra` may not name one: `size` and
 *  `page` there would pass the deep-paging check unseen (the API answers such a page with a
 *  counted 400), `apikey` would replace the key, and the rest would contradict the typed field
 *  the cache key and the transforms rely on. */
const RESERVED_PARAMS: ReadonlySet<string> = new Set([
	'apikey',
	'size',
	'page',
	'locale',
	'segmentid',
	'sort',
	'keyword',
	'attractionid',
	'venueid',
	'geopoint',
	'latlong',
	'radius',
	'unit',
	'countrycode',
	'startdatetime',
	'enddatetime',
]);

/** Throws `TypeError` for an `extra` that names a reserved parameter (in any casing), starts
 *  with `~` (the prefix of the key parts the client writes itself, so an `extra` entry can
 *  never pose as one of them) or holds a value that is not a string. */
function assertExtraParams(extra: Readonly<Record<string, string>>): void {
	if (typeof extra !== 'object' || extra === null || Array.isArray(extra)) {
		throw new TypeError('ticketmaster: `extra` must be an object of string values.');
	}
	for (const [name, value] of Object.entries(extra)) {
		if (RESERVED_PARAMS.has(name.trim().toLowerCase()) || name.trim().startsWith('~')) {
			throw new TypeError(
				`ticketmaster: \`extra.${name}\` is set by the client; use the typed option instead.`,
			);
		}
		if (name.trim() === '' || typeof value !== 'string') {
			throw new TypeError('ticketmaster: `extra` takes non-empty names and string values.');
		}
	}
}

/** The `/events` parameters of a query, without `page`. Throws `TypeError` for a reserved name
 *  in `query.extra`. */
export function eventParams(query: TicketmasterEventQuery, defaults: EventParamDefaults): EventParams {
	const size = clampPageSize(query.size, defaults.size);
	const params: TicketmasterParams = { locale: defaults.locale };
	const segmentId = query.segmentId === undefined ? defaults.segmentId : query.segmentId;
	if (segmentId !== null && segmentId !== '') params.segmentId = segmentId;
	const keyword = query.keyword?.trim();
	if (keyword !== undefined && keyword !== '') params.keyword = keyword;
	if (query.attractionId !== undefined) params.attractionId = idList('attractionId', query.attractionId);
	if (query.venueId !== undefined) params.venueId = idList('venueId', query.venueId);
	if (query.near !== undefined) Object.assign(params, geoParams(query.near, defaults.coordinateDecimals));
	const countryCode = countryCodeOf(query.countryCode);
	if (countryCode !== undefined) params.countryCode = countryCode;
	if (query.endDateTime !== undefined) params.endDateTime = dateTimeParam('endDateTime', query.endDateTime);
	if (query.sort !== undefined) params.sort = query.sort;
	params.size = String(size);

	const keyParams: TicketmasterParams = { ...params };
	if (query.startDateTime !== undefined) {
		params.startDateTime = dateTimeParam('startDateTime', query.startDateTime);
		keyParams.startDateTime = params.startDateTime;
	} else if (query.upcomingOnly === true) {
		params.startDateTime = formatTicketmasterDateTime(defaults.now);
		keyParams['~upcoming'] = '1';
	}
	if (query.extra !== undefined) {
		assertExtraParams(query.extra);
		Object.assign(params, query.extra);
		Object.assign(keyParams, query.extra);
	}
	return { params, keyParams, size };
}

/** `name=value&…`, percent-encoded. No `URLSearchParams`: it is not present on every runtime
 *  the library targets. */
export function queryString(params: TicketmasterParams): string {
	return Object.entries(params)
		.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
		.join('&');
}

/** A self-contained cache key, `ticketmaster:<scope>:v1:<parameters>`: every parameter the
 *  answer depends on, sorted by name. */
function cacheKey(scope: string, params: TicketmasterParams): string {
	const sorted = Object.keys(params)
		.sort()
		.map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(params[name] ?? '')}`);
	return `${TICKETMASTER_KEY_PREFIX}${scope}:${KEY_VERSION}:${sorted.join('&')}`;
}

/** The default API root; a client on it keeps the root out of its keys. */
export const DEFAULT_BASE_URL = 'https://app.ticketmaster.com/discovery/v2';

function pickSignature(pick: NonNullable<Exclude<TicketmasterImageSelection, string>>[number]): string {
	const ratios = pick.ratio === undefined ? [] : typeof pick.ratio === 'string' ? [pick.ratio] : pick.ratio;
	return [
		String(pick.minWidth ?? 0),
		String(pick.maxWidth ?? Number.POSITIVE_INFINITY),
		ratios.join('+'),
		pick.prefer === 'smallest' ? 'smallest' : 'largest',
		pick.excludeFallback === true ? 'nofallback' : 'any',
		pick.outOfBand === 'none' ? 'none' : 'nearest',
	].join(',');
}

/** The image selection as key text: two selections that keep the same images give the same
 *  text. */
function imagesSignature(images: TicketmasterImageSelection): string {
	return typeof images === 'string' ? images : `pick(${images.map(pickSignature).join(';')})`;
}

/** The collapse setting as key text. */
function collapseSignature(collapse: boolean | TicketmasterCollapseUpsellOptions): string {
	if (typeof collapse === 'boolean') return collapse ? 'on' : 'off';
	return [
		collapse.upsellPattern === undefined ? '' : String(collapse.upsellPattern),
		collapse.addOnPattern === undefined ? '' : String(collapse.addOnPattern),
		collapse.dropOrphanAddOns === false ? 'keep' : 'drop',
	].join(';');
}

export interface TicketmasterKeys {
	/** A key for a value that depends on the request alone. */
	key(scope: string, params: TicketmasterParams): string;
	/** A key for a value that went through the image selection. */
	imageKey(scope: string, params: TicketmasterParams): string;
	/** A key for a value computed with the client's upsell collapse. */
	collapseKey(scope: string, params: TicketmasterParams): string;
}

/**
 * The key builders of one client. A stored value is the answer of ONE configuration: of the
 * API root it was read from, of the image selection it was trimmed by, of the collapse it was
 * counted with. Each of those is part of the key, or a client configured differently on the
 * same cache would be answered with the other one's values. The settings sit behind a `~`
 * prefix no API parameter carries. A non-default root is written without userinfo, query and
 * fragment: a credential in it must not reach a key.
 */
export function createTicketmasterKeys(settings: {
	baseUrl: string;
	images: TicketmasterImageSelection;
	collapseUpsells: boolean | TicketmasterCollapseUpsellOptions;
}): TicketmasterKeys {
	const root: TicketmasterParams =
		settings.baseUrl === DEFAULT_BASE_URL ? {} : { '~base': redactUrl(settings.baseUrl) };
	const images = imagesSignature(settings.images);
	const collapse = collapseSignature(settings.collapseUpsells);
	return {
		key: (scope, params) => cacheKey(scope, { ...params, ...root }),
		imageKey: (scope, params) => cacheKey(scope, { ...params, ...root, '~images': images }),
		collapseKey: (scope, params) => cacheKey(scope, { ...params, ...root, '~collapse': collapse }),
	};
}
