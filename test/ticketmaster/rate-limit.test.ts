import { describe, expect, it } from 'vitest';
import { classifyThrottle, parseTicketmasterRateLimitHeaders } from '../../src/ticketmaster/rate-limit';
import { fakeResponse } from '../core/helpers';

function headers(values: Record<string, string>) {
	return fakeResponse({ headers: values }).headers;
}

describe('parseTicketmasterRateLimitHeaders', () => {
	it('reads the four headers into a snapshot', () => {
		const snapshot = parseTicketmasterRateLimitHeaders(
			headers({
				'Rate-Limit': '5000',
				'Rate-Limit-Available': '4321',
				'Rate-Limit-Over': '0',
				'Rate-Limit-Reset': '1800000000000',
			}),
			1234,
		);
		expect(snapshot).toEqual({
			limit: 5000,
			available: 4321,
			over: 0,
			resetAtMs: 1800000000000,
			observedAtMs: 1234,
		});
	});

	it('ignores a reading with a non-numeric or zero limit', () => {
		expect(
			parseTicketmasterRateLimitHeaders(
				headers({ 'Rate-Limit': 'many', 'Rate-Limit-Available': '3' }),
				0,
			),
		).toBeNull();
		expect(
			parseTicketmasterRateLimitHeaders(headers({ 'Rate-Limit': '0', 'Rate-Limit-Available': '0' }), 0),
		).toBeNull();
	});

	it('ignores a reading without the headers, instead of reading them as zero', () => {
		expect(parseTicketmasterRateLimitHeaders(headers({}), 0)).toBeNull();
		expect(parseTicketmasterRateLimitHeaders(headers({ 'Rate-Limit': '5000' }), 0)).toBeNull();
		// An empty or blank value is no reading either: `Number('')` would be 0, "nothing left".
		for (const value of ['', '  ']) {
			expect(
				parseTicketmasterRateLimitHeaders(
					headers({ 'Rate-Limit': '5000', 'Rate-Limit-Available': value }),
					0,
				),
			).toBeNull();
			expect(
				parseTicketmasterRateLimitHeaders(
					headers({ 'Rate-Limit': value, 'Rate-Limit-Available': '3' }),
					0,
				),
			).toBeNull();
		}
	});

	it('reports resetAtMs 0 when the reset header is absent', () => {
		const snapshot = parseTicketmasterRateLimitHeaders(
			headers({ 'Rate-Limit': '5000', 'Rate-Limit-Available': '10' }),
			7,
		);
		expect(snapshot).toEqual({ limit: 5000, available: 10, resetAtMs: 0, observedAtMs: 7 });
	});
});

describe('classifyThrottle', () => {
	function fault(errorcode: string) {
		return { fault: { faultstring: 'x', detail: { errorcode } } };
	}

	it('names the per-second budget', () => {
		expect(classifyThrottle(fault('policies.ratelimit.SpikeArrestViolation'))).toEqual({
			kind: 'spike',
			errorCode: 'policies.ratelimit.SpikeArrestViolation',
		});
	});

	it('names the day budget, whatever the prefix', () => {
		expect(classifyThrottle(fault('policies.ratelimit.QuotaViolation')).kind).toBe('quota');
		expect(classifyThrottle(fault('other.prefix.QuotaViolation')).kind).toBe('quota');
	});

	it('leaves another code unknown but reports it', () => {
		expect(classifyThrottle(fault('policies.other.Something'))).toEqual({
			kind: 'unknown',
			errorCode: 'policies.other.Something',
		});
	});

	it("classifies a code from the API's errors list as well", () => {
		expect(classifyThrottle({ errors: [{ code: 'policies.ratelimit.QuotaViolation' }] })).toEqual({
			kind: 'quota',
			errorCode: 'policies.ratelimit.QuotaViolation',
		});
		expect(classifyThrottle({ errors: [{ code: 'DIS1035' }] })).toEqual({
			kind: 'unknown',
			errorCode: 'DIS1035',
		});
	});

	it('leaves a body that is not the fault shape unknown', () => {
		expect(classifyThrottle(undefined)).toEqual({ kind: 'unknown', errorCode: null });
		expect(classifyThrottle('Too Many Requests')).toEqual({ kind: 'unknown', errorCode: null });
		expect(classifyThrottle({ fault: { detail: { errorcode: 42 } } })).toEqual({
			kind: 'unknown',
			errorCode: null,
		});
	});
});
