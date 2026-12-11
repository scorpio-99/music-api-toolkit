import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, TimeoutError } from '../../src/core/index';
import { createMusicBrainzClient } from '../../src/musicbrainz/index';
import { heldFetch, rejectionOf, settle } from '../core/helpers';
import { MBID_A, TEST_USER_AGENT, mbArtist, recordingFetch } from './helpers';

const START = Date.parse('2030-01-01T00:00:00Z');

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('configuration', () => {
	it('sends the User-Agent on every request', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		await client.getArtistUrlRelations(MBID_A);
		expect(sent[0]?.init?.headers).toEqual({ 'User-Agent': TEST_USER_AGENT, Accept: 'application/json' });

		const fromParts = recordingFetch(() => mbArtist());
		await createMusicBrainzClient({
			userAgent: { name: 'example-app', version: '1.0', contact: 'dev@example.org' },
			fetch: fromParts.fetch,
		}).getArtistUrlRelations(MBID_A);
		expect(fromParts.sent[0]?.init?.headers?.['User-Agent']).toBe('example-app/1.0 (dev@example.org)');
	});

	it('refuses to be built without a User-Agent or with a spacing under a second', () => {
		const { fetch } = recordingFetch();
		expect(() => createMusicBrainzClient({ fetch } as never)).toThrow(ConfigError);
		expect(() => createMusicBrainzClient({ userAgent: 'example-app', fetch })).toThrow(ConfigError);
		expect(() =>
			createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, minIntervalMs: 500 }),
		).toThrow(ConfigError);
		expect(() =>
			createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, minIntervalMs: 1_000 }),
		).not.toThrow();
		expect(() => createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, timeoutMs: 0 })).toThrow(
			ConfigError,
		);
	});

	it('times out after 6 000 ms by default, and after the configured time', async () => {
		const held = heldFetch();
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch: held.fetch });
		const outcome = settle(client.getArtistUrlRelations(MBID_A));
		await vi.advanceTimersByTimeAsync(5_999);
		expect(held.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		const result = await outcome;
		expect(!result.ok && result.error).toBeInstanceOf(TimeoutError);
		expect(!result.ok && result.error).toMatchObject({ timeoutMs: 6_000, provider: 'musicbrainz' });

		const tuned = createMusicBrainzClient({
			userAgent: TEST_USER_AGENT,
			fetch: heldFetch().fetch,
			timeoutMs: 500,
		});
		const quick = settle(tuned.getArtistUrlRelations(MBID_A));
		await vi.advanceTimersByTimeAsync(500);
		expect(await quick).toMatchObject({ ok: false, error: { timeoutMs: 500 } });
	});
});

describe('wording and refusals', () => {
	const fetch = recordingFetch().fetch;

	function configMessage(config: unknown): string {
		try {
			createMusicBrainzClient(config as never);
		} catch (error) {
			expect(error).toBeInstanceOf(ConfigError);
			expect(error).toMatchObject({ provider: 'musicbrainz' });
			return (error as Error).message;
		}
		throw new Error('expected a ConfigError');
	}

	it('prefixes every configuration error with the module', () => {
		const base = { userAgent: TEST_USER_AGENT, fetch };
		expect(configMessage(null)).toMatch(/^musicbrainz: /);
		expect(configMessage('x')).toMatch(/^musicbrainz: /);
		expect(configMessage({ ...base, minIntervalMs: 999 })).toBe(
			'musicbrainz: `minIntervalMs` must be at least 1000, got 999: MusicBrainz allows one request a second.',
		);
		expect(configMessage({ ...base, timeoutMs: 0 })).toBe(
			'musicbrainz: `timeoutMs` must be a positive number, got 0.',
		);
		expect(configMessage({ ...base, throttle: { maxWaitMs: -1 } })).toBe(
			'musicbrainz: `throttle.maxWaitMs` must be a non-negative number, got -1.',
		);
		expect(configMessage({ ...base, throttle: { maxPauseMs: 0 } })).toBe(
			'musicbrainz: `throttle.maxPauseMs` must be a positive number, got 0.',
		);
		// Without a `Retry-After` the next request waits for its spacing: there is no
		// doubling pause to configure.
		expect(configMessage({ ...base, throttle: { baseDelayMs: 1 } })).toContain(
			'unknown option `throttle.baseDelayMs`',
		);
	});

	it('refuses an option it does not read instead of ignoring it', () => {
		expect(configMessage({ userAgent: TEST_USER_AGENT, fetch, minInterval: 2_000 })).toBe(
			'musicbrainz: unknown option `minInterval`; the options are userAgent, fetch, logger, minIntervalMs, timeoutMs, throttle, maxQueueMs, stallBreaker.',
		);
		expect(configMessage({ userAgent: TEST_USER_AGENT, fetch, retry: { attempts: 2 } })).toContain(
			'unknown option `retry`',
		);
	});

	it('prefixes every argument error with the module', async () => {
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(((await rejectionOf(client.getArtistUrlRelations('nope'))) as Error).message).toBe(
			'musicbrainz: `mbid` must be a MusicBrainz id (a UUID).',
		);
		expect(((await rejectionOf(client.findArtistIdsByUrls(['']))) as Error).message).toBe(
			'musicbrainz: `urls` must be an array of non-empty strings.',
		);
		const tooMany = await rejectionOf(
			client.findArtistIdsByUrls(Array.from({ length: 101 }, (_, n) => `https://example.org/${n}`)),
		);
		expect(tooMany).toBeInstanceOf(RangeError);
		expect((tooMany as Error).message).toBe('musicbrainz: at most 100 URLs per lookup, got 101.');
	});
});

describe('configuration refusals that name the module', () => {
	it('names the module on a User-Agent or fetch refusal', () => {
		for (const config of [
			{ userAgent: 'curl/8.0' },
			{ userAgent: { name: 'x y', version: '1', contact: 'dev@example.org' } },
			{ userAgent: TEST_USER_AGENT, fetch: 5 },
		]) {
			let error: unknown;
			try {
				createMusicBrainzClient(config as never);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(ConfigError);
			expect(error).toMatchObject({ provider: 'musicbrainz' });
			expect((error as Error).message).toMatch(/^musicbrainz: /);
		}
	});

	it('refuses null for a configuration value instead of taking its default', () => {
		const { fetch } = recordingFetch(() => ({ body: {} }));
		for (const config of [
			{ minIntervalMs: null },
			{ timeoutMs: null },
			{ throttle: null },
			{ throttle: { maxWaitMs: null } },
		]) {
			expect(
				() => createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, ...(config as object) }),
				JSON.stringify(config),
			).toThrow(ConfigError);
		}
	});
});
