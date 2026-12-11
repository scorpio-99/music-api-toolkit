import { describe, expect, it, vi } from 'vitest';
import { ConfigError } from '../../src/core/index';
import { createTicketmasterClient } from '../../src/ticketmaster/index';
import type { TicketmasterClientConfig } from '../../src/ticketmaster/index';
import { API_KEY, eventsBody, rawEvent, respond } from './fixtures';

function create(config: Partial<TicketmasterClientConfig>): void {
	createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), ...config });
}

describe('the factory refuses an option of the wrong type with ConfigError', () => {
	const cases: [string, Record<string, unknown>][] = [
		["images: 'small'", { images: 'small' }],
		['images: [5]', { images: [5] }],
		['an image pick with an unknown field', { images: [{ maxWidht: 300 }] }],
		["an image pick with outOfBand 'far'", { images: [{ outOfBand: 'far' }] }],
		["an image pick with prefer 'big'", { images: [{ prefer: 'big' }] }],
		['an image pick with a negative width', { images: [{ minWidth: -1 }] }],
		['an image pick with a numeric ratio', { images: [{ ratio: 16 }] }],
		["collapseUpsells: 'no'", { collapseUpsells: 'no' }],
		['collapseUpsells: 5', { collapseUpsells: 5 }],
		["collapseUpsells.upsellPattern: 'vip'", { collapseUpsells: { upsellPattern: 'vip' } }],
		["collapseUpsells.dropOrphanAddOns: 'yes'", { collapseUpsells: { dropOrphanAddOns: 'yes' } }],
		['locale: 5', { locale: 5 }],
		["locale: ''", { locale: '' }],
		['segmentId: 7', { segmentId: 7 }],
		["onQuota: 'x'", { onQuota: 'x' }],
		['onRateLimit: {}', { onRateLimit: {} }],
		['onStale: true', { onStale: true }],
		['getArtistGenres: []', { getArtistGenres: [] }],
		["fetch: 'fetch'", { fetch: 'fetch' }],
		["tributePattern: 'tribute'", { tributePattern: 'tribute' }],
		["allowLoopbackHttp: 'yes'", { allowLoopbackHttp: 'yes' }],
		['baseUrl: 5', { baseUrl: 5 }],
	];
	for (const [what, config] of cases) {
		it(what, () => {
			expect(() => {
				create(config);
			}).toThrow(ConfigError);
		});
	}

	it('and accepts the valid forms', () => {
		expect(() => {
			create({
				images: [
					{ minWidth: 100, maxWidth: Number.POSITIVE_INFINITY, ratio: ['16_9'], outOfBand: 'none' },
				],
				collapseUpsells: { upsellPattern: /vip/i, dropOrphanAddOns: false },
				locale: 'en-us',
				segmentId: null,
				tributePattern: null,
				onQuota: () => undefined,
			});
		}).not.toThrow();
	});
});

describe('null for an option', () => {
	// `null` is a value only where the option documents one: `segmentId` (no segment pin) and
	// `tributePattern` (no tribute act). Everywhere else it is a ConfigError, never the default.
	const NULL_MEANS_SOMETHING = new Set(['segmentId', 'tributePattern']);
	// Every option but the key: a field added to the config type and missing here fails tsc.
	const EVERY_OPTION = {
		fetch: true,
		cache: true,
		logger: true,
		now: true,
		baseUrl: true,
		allowLoopbackHttp: true,
		locale: true,
		segmentId: true,
		timeoutMs: true,
		maxQueueMs: true,
		stallBreaker: true,
		rateLimit: true,
		retry: true,
		ttl: true,
		coordinateDecimals: true,
		collapseUpsells: true,
		images: true,
		genreRules: true,
		tributePattern: true,
		getArtistGenres: true,
		onQuota: true,
		onRateLimit: true,
		onStale: true,
		staleOnError: true,
		keywordFallbackPageSize: true,
	} as const satisfies Record<Exclude<keyof TicketmasterClientConfig, 'apiKey'>, true>;
	const OPTIONS = Object.keys(EVERY_OPTION);

	it.each(OPTIONS.filter((option) => !NULL_MEANS_SOMETHING.has(option)))(
		'is refused for `%s`, naming the option',
		(option) => {
			let thrown: unknown;
			try {
				create({ [option]: null });
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(ConfigError);
			expect(String(thrown)).toContain(`\`${option}\``);
		},
	);

	it.each([...NULL_MEANS_SOMETHING])('is a documented value for `%s`', (option) => {
		expect(() => {
			create({ [option]: null });
		}).not.toThrow();
	});
});

describe('baseUrl', () => {
	const refused = [
		'http://app.ticketmaster.com/discovery/v2',
		'//evil.example/v2',
		'javascript:alert(1)',
		'ftp://proxy.example/v2',
		'   ',
		'https://proxy.example/?q=1',
		'https://proxy.example/v2#top',
		'https://user:secret@proxy.example/v2',
		'http://localhost:8080/v2',
		// Loopback, but without `allowLoopbackHttp`.
		'http://127.0.0.1:8080/v2',
		'http://[::1]:8080/v2',
		'https://proxy.example/v2?',
		'https://:secret@proxy.example/v2',
	];
	for (const baseUrl of refused) {
		it(`refuses ${JSON.stringify(baseUrl)}`, () => {
			expect(() => {
				create({ baseUrl });
			}).toThrow(ConfigError);
		});
	}

	it('sends the key to the configured root and to no other host, on every endpoint', async () => {
		const fetch = vi.fn(async (url: string) =>
			url.includes('/events/') || url.includes('/venues/') || url.includes('/attractions/')
				? respond(200, {})
				: respond(200, eventsBody([])),
		);
		const client = createTicketmasterClient({
			apiKey: API_KEY,
			fetch,
			baseUrl: 'https://proxy.example:8443/tm/',
			rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 },
		});
		const near = { latitude: 52.5, longitude: 13.4, radius: 10 };
		const reads = [
			client.searchEvents({ countryCode: 'DE' }),
			client.getEvent('E1'),
			client.getVenue('V1'),
			client.getAttraction('A1'),
			client.searchVenuesNear(near),
			client.getEventsForArtist({ name: 'Nova Lark' }),
		];
		await Promise.allSettled(reads);
		expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(6);
		for (const [url] of fetch.mock.calls) {
			expect(new URL(url).origin).toBe('https://proxy.example:8443');
			expect(url.startsWith('https://proxy.example:8443/tm/')).toBe(true);
		}
	});

	it('names the provider and never quotes a credential in the refusal', () => {
		const error = (() => {
			try {
				create({ baseUrl: 'https://user:secret@proxy.example/v2' });
			} catch (caught) {
				return caught as ConfigError;
			}
			return undefined;
		})();
		expect(error?.provider).toBe('ticketmaster');
		expect(error?.message).not.toContain('secret');
	});

	it('accepts plain http only for a loopback host and only when the client allows it', async () => {
		const fetch = vi.fn(async (_url: string) => respond(200, eventsBody([rawEvent()])));
		const client = createTicketmasterClient({
			apiKey: API_KEY,
			fetch,
			baseUrl: 'http://127.0.0.1:8080/tm/',
			allowLoopbackHttp: true,
			rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 },
		});
		await client.getEventsByVenue('V1');
		expect(String(fetch.mock.calls[0]?.[0])).toMatch(/^http:\/\/127\.0\.0\.1:8080\/tm\/events\.json\?/);
		expect(() => {
			create({ baseUrl: 'http://proxy.example/tm', allowLoopbackHttp: true });
		}).toThrow(ConfigError);
	});
});
