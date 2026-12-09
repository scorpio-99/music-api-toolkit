import { ConfigError } from '../core/index';
import { TICKETMASTER_PROVIDER } from './errors';
import { roundCoordinate } from './geo';
import type { TicketmasterEventQuery, TicketmasterGeoCircle } from './model';
import { clampPageSize } from './paging';

/** Query parameters in sending order. The API key is NOT among them: the transport adds it
 *  to the URL only, so nothing built from this record (cache keys, log lines) can carry it. */
export type TicketmasterParams = Record<string, string>;

/** Internal version of the stored shapes; part of every key. */
const KEY_PREFIX = 'ticketmaster:v1:';

/** `YYYY-MM-DDTHH:mm:ssZ`: the API rejects fractional seconds. */
export function formatDateTime(value: Date | number): string {
	return `${new Date(value).toISOString().slice(0, 19)}Z`;
}

/** Trimmed, de-duplicated, SORTED and comma-joined: the same set of ids must give the same
 *  request and the same cache key whatever order the caller holds them in. */
export function idList(ids: string | readonly string[]): string {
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
		throw new ConfigError('ticketmaster: a geo circle needs a finite latitude, longitude and radius.', {
			provider: TICKETMASTER_PROVIDER,
		});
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

/** The `/events` parameters of a query, without `page`. */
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
	if (query.endDateTime !== undefined) params.endDateTime = formatDateTime(query.endDateTime);
	if (query.sort !== undefined) params.sort = query.sort;
	params.size = String(size);

	const keyParams: TicketmasterParams = { ...params };
	if (query.startDateTime !== undefined) {
		params.startDateTime = formatDateTime(query.startDateTime);
		keyParams.startDateTime = params.startDateTime;
	} else if (query.upcomingOnly === true) {
		params.startDateTime = formatDateTime(defaults.now);
		keyParams.upcomingOnly = '1';
	}
	if (query.extra !== undefined) {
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

/** A self-contained cache key: module prefix, version, scope, and every parameter the answer
 *  depends on, sorted by name. */
export function cacheKey(scope: string, params: TicketmasterParams): string {
	const sorted = Object.keys(params)
		.sort()
		.map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(params[name] ?? '')}`);
	return `${KEY_PREFIX}${scope}:${sorted.join('&')}`;
}
