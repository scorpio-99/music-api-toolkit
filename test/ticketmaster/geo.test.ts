import { describe, expect, it } from 'vitest';
import { ticketmasterDistanceKm } from '../../src/ticketmaster/index';

/** One degree of arc on the mean Earth radius of 6371 km: 6371 * PI / 180. */
const KM_PER_DEGREE = 111.19492664455873;

describe('ticketmasterDistanceKm', () => {
	it('is 0 between a point and itself', () => {
		expect(
			ticketmasterDistanceKm({ latitude: 52.5, longitude: 13.4 }, { latitude: 52.5, longitude: 13.4 }),
		).toBe(0);
	});

	it('measures one degree of latitude, or of longitude on the equator, as 111.19 km', () => {
		expect(
			ticketmasterDistanceKm({ latitude: 10, longitude: 20 }, { latitude: 11, longitude: 20 }),
		).toBeCloseTo(KM_PER_DEGREE, 9);
		expect(
			ticketmasterDistanceKm({ latitude: 0, longitude: 20 }, { latitude: 0, longitude: 21 }),
		).toBeCloseTo(KM_PER_DEGREE, 9);
	});

	it('shrinks a degree of longitude with the cosine of the latitude', () => {
		// At 60 degrees a degree of longitude is close to half the equatorial one.
		expect(
			ticketmasterDistanceKm({ latitude: 60, longitude: 0 }, { latitude: 60, longitude: 1 }),
		).toBeCloseTo(55.597, 2);
	});

	it('is symmetric and takes the short way across the date line', () => {
		const a = { latitude: -17.7, longitude: 179.5 };
		const b = { latitude: -17.7, longitude: -179.5 };
		expect(ticketmasterDistanceKm(a, b)).toBeCloseTo(ticketmasterDistanceKm(b, a), 9);
		expect(ticketmasterDistanceKm(a, b)).toBeCloseTo(105.931, 2);
	});

	it('measures half the circumference between antipodes', () => {
		expect(
			ticketmasterDistanceKm({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 180 }),
		).toBeCloseTo(180 * KM_PER_DEGREE, 6);
	});
});
