import { describe, expect, it } from 'vitest';
import { HttpError, RateLimitError, type JsonResponse } from '../../src/core/index';
import {
	classifyWikimediaResponse,
	parseWikimediaUrl,
	type WikimediaTarget,
} from '../../src/wikimedia/classify';
import { WikimediaApiError } from '../../src/wikimedia/index';

function response(status: number, data?: unknown, headers: Record<string, string> = {}): JsonResponse {
	return {
		ok: status >= 200 && status < 300,
		status,
		data,
		headers: { get: (name) => headers[name.toLowerCase()] ?? null },
	};
}

const ACTION: WikimediaTarget = {
	url: 'https://www.wikidata.org/w/api.php?action=query',
	host: 'www.wikidata.org',
	lane: 'action',
};
const REST: WikimediaTarget = {
	url: 'https://en.wikipedia.org/api/rest_v1/page/summary/Example',
	host: 'en.wikipedia.org',
	lane: 'rest',
};

describe('parseWikimediaUrl', () => {
	it('reads host and lane', () => {
		expect(parseWikimediaUrl('https://www.wikidata.org/w/api.php?action=query')).toMatchObject({
			host: 'www.wikidata.org',
			lane: 'action',
		});
		expect(parseWikimediaUrl('https://zh-min-nan.wikipedia.org/w/api.php')).toMatchObject({
			lane: 'action',
		});
		expect(parseWikimediaUrl('https://en.wikipedia.org/api/rest_v1/page/summary/X')).toMatchObject({
			host: 'en.wikipedia.org',
			lane: 'rest',
		});
		expect(
			parseWikimediaUrl(
				'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/x',
			),
		).toMatchObject({ host: 'wikimedia.org', lane: 'metrics' });
		expect(parseWikimediaUrl('https://wikidata.org')).toMatchObject({
			host: 'wikidata.org',
			lane: 'rest',
		});
	});

	it.each([
		'https://www.wikidata.org//w/api.php?action=query',
		'https://www.wikidata.org/w/api.php/?action=query',
		'https://www.wikidata.org/w/api.php/x?action=query',
		'https://www.wikidata.org///w/api.php',
	])('puts the path variant %s on the Action lane', (url) => {
		expect(parseWikimediaUrl(url)).toMatchObject({ host: 'www.wikidata.org', lane: 'action' });
	});

	it.each([
		'https://www.wikidata.org/w/api.phpx',
		'https://www.wikidata.org/x/w/api.php',
		'https://www.wikidata.org/w/index.php',
	])('leaves %s on the REST lane', (url) => {
		expect(parseWikimediaUrl(url)).toMatchObject({ lane: 'rest' });
	});

	it.each([
		'http://en.wikipedia.org/w/api.php',
		'https://example.org/w/api.php',
		'https://wikipedia.org.example.org/',
		'https://en.wikipedia.org@example.org/',
		'https://example.org/?https://en.wikipedia.org/',
		'https://notwikipedia.org/',
		'https://en.wikipedia.org:8443/',
		'https://en.wikipedia.org/a b',
		'//en.wikipedia.org/',
		'',
	])('refuses %j', (url) => {
		expect(parseWikimediaUrl(url)).toBeNull();
	});
});

describe('classifyWikimediaResponse', () => {
	it('reads an ok answer as its value and only a 404 as a miss', () => {
		expect(classifyWikimediaResponse(REST, response(200, { title: 'Example' }))).toEqual({
			kind: 'value',
			data: { title: 'Example' },
		});
		expect(classifyWikimediaResponse(REST, response(404)).kind).toBe('missing');
	});

	it.each([400, 403, 408, 410, 500, 502, 504])('reads %i as a failure naming the host', (status) => {
		const verdict = classifyWikimediaResponse(REST, response(status));
		expect(verdict.kind).toBe('failed');
		if (verdict.kind !== 'failed') return;
		expect(verdict.error).toBeInstanceOf(HttpError);
		expect((verdict.error as HttpError).status).toBe(status);
		expect(verdict.error.message).toContain('en.wikipedia.org');
	});

	it('hints at the User-Agent on a 403', () => {
		const verdict = classifyWikimediaResponse(REST, response(403));
		expect(verdict.kind === 'failed' && verdict.error.message).toContain('User-Agent');
		// The policy names a missing or generic User-Agent; any other cause is unverified.
		expect(verdict.kind === 'failed' && verdict.error.message).not.toMatch(/burst/i);
	});

	it('reads 429 and 503 as throttle answers with their Retry-After', () => {
		const limited = classifyWikimediaResponse(REST, response(429, undefined, { 'retry-after': '7' }));
		expect(limited).toMatchObject({ kind: 'throttled', retryAfterMs: 7_000 });
		expect(limited.kind === 'throttled' && limited.error).toBeInstanceOf(RateLimitError);

		const unavailable = classifyWikimediaResponse(REST, response(503));
		expect(unavailable).toMatchObject({ kind: 'throttled', retryAfterMs: undefined });
		expect(unavailable.kind === 'throttled' && unavailable.error.status).toBe(503);
	});

	it.each(['ratelimited', 'maxlag'])('reads the Action error body "%s" as a throttle answer', (code) => {
		const verdict = classifyWikimediaResponse(
			ACTION,
			response(200, { error: { code, info: 'slow down' } }, { 'retry-after': '5' }),
		);
		expect(verdict).toMatchObject({ kind: 'throttled', retryAfterMs: 5_000 });
		if (verdict.kind !== 'throttled') return;
		expect(verdict.error).toBeInstanceOf(RateLimitError);
		expect(verdict.error.code).toBe(code);
		expect(verdict.error.message).toContain('www.wikidata.org');
	});

	it('reads any other Action error body as a failure carrying the code', () => {
		const verdict = classifyWikimediaResponse(
			ACTION,
			response(200, { error: { code: 'no-such-entity' } }),
		);
		expect(verdict.kind).toBe('failed');
		if (verdict.kind !== 'failed') return;
		expect(verdict.error).toBeInstanceOf(WikimediaApiError);
		expect(verdict.error).toMatchObject({
			code: 'no-such-entity',
			host: 'www.wikidata.org',
			provider: 'wikimedia',
		});

		const nameless = classifyWikimediaResponse(ACTION, response(200, { error: {} }));
		expect(nameless.kind === 'failed' && nameless.error).toMatchObject({ code: 'unknown' });
	});

	it('cuts the code of an Action error body to 200 characters, in the field and the message', () => {
		const verdict = classifyWikimediaResponse(
			ACTION,
			response(200, { error: { code: 'x'.repeat(100_000) } }),
		);
		const error = verdict.kind === 'failed' ? verdict.error : undefined;
		expect(error).toMatchObject({ code: 'x'.repeat(200) });
		expect(error?.message).toBe(`wikimedia: www.wikidata.org answered the error "${'x'.repeat(200)}"`);
	});

	it('does not read an `error` member outside the Action API', () => {
		expect(classifyWikimediaResponse(REST, response(200, { error: { code: 'x' } })).kind).toBe('value');
	});
});
