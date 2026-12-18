import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
	NetworkError,
	ParseError,
	redactText,
	requestJson,
	type FetchLike,
	type FetchResponseLike,
} from '../../src/core/index';
import { fakeResponse, fastestRunMs } from './helpers';

// A secret that travels in a HEADER is in no URL, so the URL cannot tell the summariser what
// to look for: the caller names it. These tests read an error the way a crash reporter does.

// An invented token of the JWT shape (header `{"alg":"ES256","kid":"ABC123"}`, payload
// `{"iss":"TEAM123"}`, the signature the bytes of the word "signature"): no key signs it.
const TOKEN = 'eyJhbGciOiJFUzI1NiIsImtpZCI6IkFCQzEyMyJ9.eyJpc3MiOiJURUFNMTIzIn0.c2lnbmF0dXJl-_x';
const KEY = 'k3y/with+odd chars&more=1';
const URL = 'https://api.example.org/v1/catalog/us/albums/1';

/** Everything a logger, `JSON.stringify` or a debugger's inspector shows of `error`, causes
 *  and stacks included. */
function everythingOf(error: unknown): string {
	const parts: string[] = [inspect(error, { depth: Infinity, showHidden: true, getters: true })];
	const seen = new Set<unknown>();
	for (let link: unknown = error; link !== undefined && link !== null && !seen.has(link);) {
		seen.add(link);
		if (typeof link === 'string') {
			parts.push(link);
			break;
		}
		if (typeof link !== 'object') break;
		const record = link as Record<string, unknown>;
		parts.push(String(record.message), String(record.name), String(record.stack), String(record.code));
		parts.push(JSON.stringify(link, Object.getOwnPropertyNames(link)) ?? '');
		link = record.cause;
	}
	return parts.join('\n');
}

/** The spellings an HTTP stack may repeat a header value in. */
function spellings(secret: string): string[] {
	const base64 = Buffer.from(secret, 'utf8').toString('base64');
	return [
		secret,
		encodeURIComponent(secret),
		encodeURIComponent(secret).replace(/%20/g, '+'),
		base64,
		base64.replace(/=+$/, ''),
		Buffer.from(secret, 'utf8').toString('base64url'),
	];
}

function expectClean(error: unknown, secrets: readonly string[]): void {
	const text = everythingOf(error);
	for (const secret of secrets) {
		for (const spelling of spellings(secret)) expect(text).not.toContain(spelling);
	}
}

/** A fetch error as an HTTP library that attaches the request writes it: the headers quoted in
 *  the message, in two nested causes, and carried as fields. */
function leakyError(secret: string): Error {
	const root = Object.assign(
		new Error(`connect ECONNRESET, headers: {"Authorization":"Bearer ${secret}"}`),
		{
			code: `E_${secret}`,
			config: { headers: { Authorization: `Bearer ${secret}` } },
		},
	);
	const middle = new Error(`request with Authorization: Bearer ${secret} failed`, { cause: root });
	middle.name = `FetchError(${secret})`;
	const top = new TypeError(`fetch failed (sent ${secret})`, { cause: middle });
	Object.assign(top, { request: { headers: { authorization: `Bearer ${secret}` } }, input: secret });
	return top;
}

describe('secrets in errors', () => {
	it('NetworkError takes a named secret out of the message and of every level of the cause', () => {
		for (const secret of [TOKEN, KEY]) {
			const error = new NetworkError(`apple-music: request failed (token ${secret})`, {
				provider: 'apple-music',
				url: URL,
				secrets: [secret],
				cause: leakyError(secret),
			});
			expectClean(error, [secret]);
			// What is left still says what failed.
			expect(error.message).toBe('apple-music: request failed (token [redacted])');
			const cause = error.cause as Error & { cause: Error & { cause: Error & { code: string } } };
			expect(cause.name).toBe('TypeError');
			expect(cause.message).toBe('fetch failed (sent [redacted])');
			expect(cause.cause.name).toBe('FetchError([redacted])');
			expect(cause.cause.cause.code).toBe('E_[redacted]');
			expect(cause.cause.cause.message).toContain('connect ECONNRESET');
		}
	});

	it('finds the secret percent-encoded and in base64, standard and URL-safe, padded or not', () => {
		for (const secret of [TOKEN, KEY, 'päss wörd ✓', 'ab?>', 'ab?>~', 'ab?>~~']) {
			for (const spelling of spellings(secret)) {
				const error = new NetworkError('failed', {
					secrets: [secret],
					cause: new Error(`sent <${spelling}> and again ${spelling}`),
				});
				expect((error.cause as Error).message, spelling).toBe(
					'sent <[redacted]> and again [redacted]',
				);
			}
		}
	});

	it('keeps a string rejection as a redacted string', () => {
		const error = new NetworkError('failed', {
			secrets: [TOKEN],
			cause: `socket closed, Bearer ${TOKEN}`,
		});
		expect(error.cause).toBe('socket closed, Bearer [redacted]');
		expectClean(error, [TOKEN]);
	});

	it('several secrets, one inside the other, an empty and a short one', () => {
		const error = new NetworkError('failed', {
			secrets: ['', 'abc', 'LONGSECRET', 'LONGSECRET-WITH-MORE', 7 as unknown as string],
			cause: new Error('LONGSECRET-WITH-MORE / LONGSECRET / abc'),
		});
		// A value under four characters is left alone: it would blank ordinary words.
		expect((error.cause as Error).message).toBe('[redacted] / [redacted] / abc');
	});

	it('stores no secret on the error itself', () => {
		const error = new NetworkError('failed', { url: `${URL}?apikey=${TOKEN}`, secrets: [KEY] });
		expect(Object.getOwnPropertyNames(error).sort()).toEqual(['message', 'name', 'provider', 'stack']);
		expectClean(error, [TOKEN, KEY]);
	});

	it('scrubs a credential by its position when nobody named the value', () => {
		const cases: [string, string][] = [
			[`Authorization: Bearer ${TOKEN}`, 'Authorization: [redacted]'],
			[
				`{"authorization":"Bearer ${TOKEN}","accept":"json"}`,
				'{"authorization":"[redacted]","accept":"json"}',
			],
			[
				`headers { Authorization: 'Basic dXNlcjpwYXNzd29yZA==' }`,
				"headers { Authorization: '[redacted]' }",
			],
			[`Proxy-Authorization=Digest abc123456789`, 'Proxy-Authorization=[redacted]'],
			[`rejected Bearer ${TOKEN} at gate`, 'rejected Bearer [redacted] at gate'],
			['sent Basic dXNlcjpwYXNzd29yZA== twice', 'sent Basic [redacted] twice'],
			['GET /x apikey=AbCdEf123456 refused', 'GET /x apikey=[redacted] refused'],
			['{"api_key":"AbCdEf123456","size":"20"}', '{"api_key":"[redacted]","size":"20"}'],
			['X-Api-Key: AbCdEf123456', 'X-Api-Key: [redacted]'],
			['Music-User-Token: AbCdEf123456', 'Music-User-Token: [redacted]'],
			['access_token=AbCdEf123456&x=1', 'access_token=[redacted]&x=1'],
			["client_secret: 'AbCdEf123456'", "client_secret: '[redacted]'"],
			['password=hunter2222', 'password=[redacted]'],
		];
		for (const [text, expected] of cases) expect(redactText(text), text).toBe(expected);
	});

	it('leaves ordinary messages readable', () => {
		for (const text of [
			'Network request failed',
			'connect ECONNREFUSED 127.0.0.1:443',
			'Basic rules apply',
			'Bearer of bad news',
			"Unexpected token '<' at position 0",
			'the key was not found',
			'getaddrinfo ENOTFOUND api.example.org',
		]) {
			expect(redactText(text), text).toBe(text);
		}
	});

	it('does not double-mark a value two rules both see', () => {
		expect(redactText(`Authorization: Bearer ${TOKEN}`, undefined, [TOKEN])).toBe(
			'Authorization: [redacted]',
		);
		expect(redactText(`apikey=${TOKEN}`, undefined, [TOKEN])).toBe('apikey=[redacted]');
		expect(redactText(`?apikey=${TOKEN} sent`, `https://h.example/x?apikey=${TOKEN}`)).not.toContain(
			TOKEN,
		);
	});

	it('states its limits: another letter case, a cut value and an unnamed bare value pass', () => {
		expect(redactText(`saw ${TOKEN.toUpperCase()}`, undefined, [TOKEN])).toContain(TOKEN.toUpperCase());
		expect(redactText(`saw ${TOKEN.slice(0, 12)}`, undefined, [TOKEN])).toContain(TOKEN.slice(0, 12));
		expect(redactText('saw AbCdEf123456 somewhere')).toBe('saw AbCdEf123456 somewhere');
	});

	it('stays linear on a long hostile message', async () => {
		const hostile = `${'_'.repeat(200_000)}token ${'authorization'.repeat(20_000)} ${'Bearer '.repeat(30_000)}`;
		expect(await fastestRunMs(() => redactText(hostile, URL, [TOKEN]), 1_000)).toBeLessThan(1_000);
	});

	it('takes the userinfo, the fragment and a form-encoded value of the request URL out of a foreign text', () => {
		const url = 'https://someuser:pa55word@api.example.org/v1/x?q=two+words&key=K3YVALUE#fragmentpart';
		expect(redactText('as someuser with pa55word', url)).toBe('as [redacted] with [redacted]');
		expect(redactText('anchor fragmentpart', url)).toBe('anchor [redacted]');
		expect(redactText('searched "two words" with K3YVALUE', url)).toBe(
			'searched "[redacted]" with [redacted]',
		);
	});

	it('finds a secret given with surrounding whitespace in its trimmed spelling', () => {
		expect(redactText('sent tok12345 and', undefined, ['  tok12345  '])).toBe('sent [redacted] and');
	});

	it('ParseError takes the query values of its url out of the cause message', () => {
		const error = new ParseError('demo: not JSON', {
			provider: 'demo',
			url: `${URL}?apikey=QUERYKEY99`,
			cause: new SyntaxError('Unexpected token near QUERYKEY99'),
		});
		expect((error.cause as Error).message).toBe('Unexpected token near [redacted]');
	});

	it('NetworkError keeps the host and path of its own message when a query value is one of their words', () => {
		const url =
			'https://www.wikidata.org/w/api.php?action=wbsearchentities&search=wikidata&apikey=SECRETKEY123';
		const error = new NetworkError('wikimedia: request to https://www.wikidata.org/w/api.php failed', {
			provider: 'wikimedia',
			url,
			cause: new Error(`fetch failed for ${url} (wikidata)`),
		});
		expect(error.message).toBe('wikimedia: request to https://www.wikidata.org/w/api.php failed');
		// The cause still loses every value of the URL wherever it stands, the word in the host
		// included: a foreign text is damaged rather than trusted.
		expect((error.cause as Error).message).toBe(
			'fetch failed for https://www.[redacted].org/w/api.php ([redacted])',
		);
		expectClean(error, ['SECRETKEY123']);
		// A URL written into the message whole is still cut down to origin and path.
		expect(new NetworkError(`demo: request to ${url} failed`, { url }).message).toBe(
			'demo: request to https://www.wikidata.org/w/api.php failed',
		);
	});

	it('ParseError summarises its cause and takes the secrets out of it', () => {
		const original = new SyntaxError(`Unexpected token in body mentioning ${TOKEN}`);
		const error = new ParseError('demo: not JSON', {
			provider: 'demo',
			url: `${URL}?apikey=QUERYKEY99`,
			secrets: [TOKEN],
			cause: Object.assign(original, { body: `raw ${TOKEN}`, hint: 'QUERYKEY99' }),
		});
		expect(error.cause).not.toBe(original);
		expect((error.cause as Error).name).toBe('SyntaxError');
		expect((error.cause as Error).message).toBe('Unexpected token in body mentioning [redacted]');
		expect(error.provider).toBe('demo');
		expectClean(error, [TOKEN, 'QUERYKEY99']);
		expect(new ParseError('m', { url: URL }).cause).toBeUndefined();
	});

	it('ParseError takes a named secret out of its message and keeps the rest of it', () => {
		const error = new ParseError(`demo: the answer to ${TOKEN} has no data`, {
			url: URL,
			secrets: [TOKEN],
		});
		expect(error.message).toBe('demo: the answer to [redacted] has no data');
		expectClean(error, [TOKEN]);
	});
});

describe('requestJson and the secrets of a request', () => {
	const request = {
		provider: 'apple-music',
		url: URL,
		headers: { Authorization: `Bearer ${TOKEN}` },
		secrets: [TOKEN],
	};

	async function failure(fetch: FetchLike): Promise<unknown> {
		return requestJson(fetch, request).catch((error: unknown) => error);
	}

	it('a fetch that rejects, throws or loses the body with an error quoting the headers', async () => {
		const shapes: [string, FetchLike][] = [
			['rejects', async () => Promise.reject(leakyError(TOKEN))],
			[
				'throws synchronously',
				() => {
					throw leakyError(TOKEN);
				},
			],
			[
				'rejects with a string',
				// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the shape under test
				async () => Promise.reject(`boom Authorization: Bearer ${TOKEN}`),
			],
			[
				'body read rejects',
				async () => ({ ...fakeResponse(), text: async () => Promise.reject(leakyError(TOKEN)) }),
			],
		];
		for (const [name, fetch] of shapes) {
			const error = await failure(fetch);
			expect(error, name).toBeInstanceOf(NetworkError);
			expectClean(error, [TOKEN]);
		}
	});

	it('a body that is not JSON and repeats the token, short enough to be quoted whole or cut', async () => {
		for (const text of [
			TOKEN,
			`Invalid token ${TOKEN}`,
			`{"error":"bad "token" ${TOKEN}`,
			`<html>${TOKEN}</html>`,
		]) {
			const error = await failure(async () => fakeResponse({ text }));
			expect(error).toBeInstanceOf(ParseError);
			expectClean(error, [TOKEN]);
			const cause = (error as ParseError).cause as Error;
			expect(cause.name).toBe('SyntaxError');
			// The parser's quote of the body is gone, in part or whole.
			expect(cause.message).not.toContain(text.slice(0, 8));
		}
	});

	it('a body that repeats a key nobody named: the parser quote is removed all the same', async () => {
		const body = 'TMKEY-SECRET-abc123';
		const error = await requestJson(async () => fakeResponse({ text: body }), {
			provider: 'demo',
			url: 'https://api.example.org/x',
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ParseError);
		expect(everythingOf(error)).not.toContain('TMKEY');
	});

	it('a fetch that resolves with something that is no response is a NetworkError, not a TypeError', async () => {
		const answers: unknown[] = [
			null,
			undefined,
			{},
			'ok',
			{ ok: true, status: 200 },
			// Headers that work, so only the status type refuses it.
			{ status: '200', headers: { get: () => null } },
			{ status: 200, headers: {} },
		];
		for (const answer of answers) {
			const error = await failure(async () => answer as FetchResponseLike);
			expect(error).toBeInstanceOf(NetworkError);
			expect((error as NetworkError).provider).toBe('apple-music');
			expect((error as NetworkError).message).toBe(
				`apple-music: \`fetch\` answered ${URL} with no response`,
			);
		}
	});
});
