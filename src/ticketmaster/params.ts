import { redactUrl } from '../core/index';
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

/** Trimmed, de-duplicated, SORTED and comma-joined: the same set of ids must give the same
 *  request and the same cache key whatever order the caller holds them in. */
function idList(ids: string | readonly string[]): string {
	const list = typeof ids === 'string' ? [ids] : ids;
	return uniqueSorted(list).join(',');
}

export function uniqueSorted(ids: readonly string[]): string[] {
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
	const { latitude, longitude, radius } = circle;
	if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !Number.isFinite(radius)) {
		throw new RangeError('ticketmaster: a geo circle needs a finite latitude, longitude and radius.');
	}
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
	 *  flag instead of the instant (the instant would make every key unique). */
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

/** Throws `TypeError` for an `extra` that names a reserved parameter (in any casing) or holds
 *  a value that is not a string. */
function assertExtraParams(extra: Readonly<Record<string, string>>): void {
	for (const [name, value] of Object.entries(extra)) {
		if (RESERVED_PARAMS.has(name.trim().toLowerCase())) {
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
	if (query.attractionId !== undefined) params.attractionId = idList(query.attractionId);
	if (query.venueId !== undefined) params.venueId = idList(query.venueId);
	if (query.near !== undefined) Object.assign(params, geoParams(query.near, defaults.coordinateDecimals));
	if (query.countryCode !== undefined && query.countryCode !== '') params.countryCode = query.countryCode;
	if (query.endDateTime !== undefined) params.endDateTime = formatTicketmasterDateTime(query.endDateTime);
	if (query.sort !== undefined) params.sort = query.sort;
	params.size = String(size);

	const keyParams: TicketmasterParams = { ...params };
	if (query.startDateTime !== undefined) {
		params.startDateTime = formatTicketmasterDateTime(query.startDateTime);
		keyParams.startDateTime = params.startDateTime;
	} else if (query.upcomingOnly === true) {
		params.startDateTime = formatTicketmasterDateTime(defaults.now);
		keyParams.upcomingOnly = '1';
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
