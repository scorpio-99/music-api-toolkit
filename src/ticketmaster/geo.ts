const EARTH_RADIUS_KM = 6371;
export const KM_PER_MILE = 1.609344;

function toRadians(degrees: number): number {
	return degrees * (Math.PI / 180);
}

/** Great-circle (haversine) distance in kilometres. */
export function ticketmasterDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
	const dLat = toRadians(lat2 - lat1);
	const dLon = toRadians(lon2 - lon1);
	const a =
		Math.sin(dLat / 2) ** 2 +
		Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
	return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** `value` rounded to `decimals` places (2 is about 1.1 km of latitude). */
export function roundCoordinate(value: number, decimals: number): number {
	const factor = 10 ** decimals;
	// `+ 0` turns a rounded -0 into 0, which would otherwise print as "0" in the request but
	// compare unequal in a key built another way.
	return Math.round(value * factor) / factor + 0;
}
