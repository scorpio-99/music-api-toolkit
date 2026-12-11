const EARTH_RADIUS_KM = 6371;
export const KM_PER_MILE = 1.609344;

function toRadians(degrees: number): number {
	return degrees * (Math.PI / 180);
}

/** Great-circle (haversine) distance between two points, in kilometres: a venue
 *  (`TicketmasterEventVenue`) and a circle's centre (`TicketmasterGeoCircle`) are both
 *  points. */
export function ticketmasterDistanceKm(
	a: { readonly latitude: number; readonly longitude: number },
	b: { readonly latitude: number; readonly longitude: number },
): number {
	const dLat = toRadians(b.latitude - a.latitude);
	const dLon = toRadians(b.longitude - a.longitude);
	const h =
		Math.sin(dLat / 2) ** 2 +
		Math.cos(toRadians(a.latitude)) * Math.cos(toRadians(b.latitude)) * Math.sin(dLon / 2) ** 2;
	return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** `value` rounded to `decimals` places (2 is about 1.1 km of latitude). */
export function roundCoordinate(value: number, decimals: number): number {
	const factor = 10 ** decimals;
	// `+ 0` turns a rounded -0 into 0, which would otherwise print as "0" in the request but
	// compare unequal in a key built another way.
	return Math.round(value * factor) / factor + 0;
}
