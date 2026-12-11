import { describe, expect, it } from 'vitest';
import type {
	TicketmasterRawClassification,
	TicketmasterRawEvent,
	TicketmasterRawExternalLinks,
} from '../../src/ticketmaster/raw';
import {
	toTicketmasterAttraction,
	toTicketmasterEvent,
	toTicketmasterEvents,
	toTicketmasterVenue,
} from '../../src/ticketmaster/transform';
import { MBID, rawAttraction, rawEvent, rawVenue } from './fixtures';

/** The genre pair the transform reads out of classifications, as a lineup entry carries it. */
function classificationGenres(classifications: TicketmasterRawClassification[] | undefined): {
	genre?: string;
	subGenre?: string;
} {
	const entry = toTicketmasterEvent(rawEvent({ attractions: [rawAttraction({ classifications })] }))
		.attractions[0];
	const genres: { genre?: string; subGenre?: string } = {};
	if (entry?.genre !== undefined) genres.genre = entry.genre;
	if (entry?.subGenre !== undefined) genres.subGenre = entry.subGenre;
	return genres;
}

/** The name the transform recovers for a venue the API sent without one. */
function venueNameFromUrl(url: string | undefined): string | undefined {
	return toTicketmasterVenue(rawVenue({ name: undefined, url })).name;
}

function mbidsOf(externalLinks: TicketmasterRawExternalLinks | undefined): readonly string[] {
	return toTicketmasterAttraction(rawAttraction({ externalLinks })).mbids;
}

function withStatus(code: string) {
	return toTicketmasterEvent(rawEvent({ dates: { start: { localDate: '2027-03-05' }, status: { code } } }));
}

describe('status', () => {
	it('keeps the API spelling `canceled` and accepts `cancelled`', () => {
		expect(withStatus('canceled').status).toBe('canceled');
		expect(withStatus('cancelled').status).toBe('canceled');
		expect(withStatus('cancelled').statusRaw).toBeUndefined();
	});

	it('keeps the other four codes', () => {
		for (const code of ['onsale', 'offsale', 'postponed', 'rescheduled']) {
			expect(withStatus(code).status).toBe(code);
		}
	});

	it('leaves an unknown code undefined and preserves it raw', () => {
		const event = withStatus('pending');
		expect(event.status).toBeUndefined();
		expect(event.statusRaw).toBe('pending');
	});
});

describe('dates', () => {
	it('keeps the instant, the venue day and the venue wall time as three fields', () => {
		const event = toTicketmasterEvent(
			rawEvent({
				dates: {
					start: {
						dateTime: '2027-03-06T01:00:00Z',
						localDate: '2027-03-05',
						localTime: '20:00:00',
					},
				},
			}),
		);
		expect(event.start).toEqual({
			dateTime: '2027-03-06T01:00:00Z',
			localDate: '2027-03-05',
			localTime: '20:00:00',
			dateUndetermined: false,
			dateOnly: false,
			flags: { dateTBA: false, dateTBD: false, timeTBA: false, noSpecificTime: false },
		});
	});

	it('marks an event with a day but no time as date-only', () => {
		expect(
			toTicketmasterEvent(rawEvent({ dates: { start: { localDate: '2027-03-05' } } })).start,
		).toMatchObject({
			dateOnly: true,
			dateUndetermined: false,
		});
		expect(
			toTicketmasterEvent(
				rawEvent({
					dates: {
						start: { localDate: '2027-03-05', dateTime: '2027-03-05T00:00:00Z', timeTBA: true },
					},
				}),
			).start.dateOnly,
		).toBe(true);
		expect(
			toTicketmasterEvent(
				rawEvent({
					dates: {
						start: {
							localDate: '2027-03-05',
							dateTime: '2027-03-05T00:00:00Z',
							noSpecificTime: true,
						},
					},
				}),
			).start.dateOnly,
		).toBe(true);
	});

	it('marks TBA, TBD and date-less events as undetermined and fabricates no date', () => {
		const tba = toTicketmasterEvent(rawEvent({ dates: { start: { dateTBA: true } } })).start;
		expect(tba).toMatchObject({ dateUndetermined: true, dateOnly: false });
		expect(tba.dateTime).toBeUndefined();
		expect(tba.localDate).toBeUndefined();

		// The placeholder day stays visible, the flag decides.
		const tbd = toTicketmasterEvent(
			rawEvent({ dates: { start: { dateTBD: true, localDate: '2027-12-31' } } }),
		).start;
		expect(tbd).toMatchObject({
			dateUndetermined: true,
			localDate: '2027-12-31',
			flags: { dateTBD: true },
		});

		expect(toTicketmasterEvent(rawEvent({ dates: { start: {} } })).start.dateUndetermined).toBe(true);
	});

	it('does not throw on an event without dates, and a batch keeps the others', () => {
		const broken = { id: 'E2', name: 'Off contract' } as TicketmasterRawEvent;
		expect(toTicketmasterEvent(broken).start.dateUndetermined).toBe(true);
		const batch = toTicketmasterEvents([
			rawEvent({ id: 'E1' }),
			broken,
			null as unknown as TicketmasterRawEvent,
			rawEvent({ id: 'E3' }),
		]);
		expect(batch.map((event) => event.id)).toEqual(['E1', 'E2', 'E3']);
	});

	it('keeps undated events: the read options decide about them', () => {
		const raw = [rawEvent({ id: 'E1' }), rawEvent({ id: 'E2', dates: { start: { dateTBA: true } } })];
		expect(toTicketmasterEvents(raw).map((event) => event.id)).toEqual(['E1', 'E2']);
	});

	it('takes the event zone from the dates, else from the venue', () => {
		expect(toTicketmasterEvent(rawEvent()).timezone).toBe('Europe/Berlin');
		expect(
			toTicketmasterEvent(
				rawEvent({
					dates: { start: { localDate: '2027-03-05' } },
					venue: rawVenue({ timezone: 'Europe/Oslo' }),
				}),
			).timezone,
		).toBe('Europe/Oslo');
	});
});

describe('classification', () => {
	it('drops the placeholder genre "Undefined"', () => {
		const event = toTicketmasterEvent(
			rawEvent({
				classifications: [
					{
						primary: true,
						segment: { name: 'Music' },
						genre: { name: 'Undefined' },
						subGenre: { name: 'Undefined' },
					},
				],
			}),
		);
		expect(event.classification).toEqual({ segment: 'Music' });
		expect(classificationGenres([{ genre: { name: 'Undefined' } }])).toEqual({});
		expect(classificationGenres(undefined)).toEqual({});
	});

	it('prefers the primary classification over the first', () => {
		const classifications = [
			{ genre: { name: 'Theatre' }, subGenre: { name: 'Miscellaneous' } },
			{ primary: true, genre: { name: 'Rock' }, subGenre: { name: 'Pop' } },
		];
		expect(classificationGenres(classifications)).toEqual({ genre: 'Rock', subGenre: 'Pop' });
		expect(classificationGenres([classifications[0]!])).toEqual({
			genre: 'Theatre',
			subGenre: 'Miscellaneous',
		});
	});
});

describe('lineup', () => {
	it('keeps id, name, genre and sub-genre in billing order and skips nameless attractions', () => {
		const event = toTicketmasterEvent(
			rawEvent({
				attractions: [
					rawAttraction({ id: 'A1', name: 'Nova Lark' }),
					rawAttraction({ id: 'A9', name: undefined }),
					rawAttraction({
						id: 'A2',
						name: 'The Harbor Lights',
						url: undefined,
						classifications: [
							{ primary: true, genre: { name: 'Rock' }, subGenre: { name: 'Undefined' } },
						],
					}),
				],
			}),
		);
		expect(event.attractions).toEqual([
			{
				id: 'A1',
				name: 'Nova Lark',
				genre: 'Pop',
				subGenre: 'Pop',
				url: 'https://tickets.example/artist/A1',
			},
			{ id: 'A2', name: 'The Harbor Lights', genre: 'Rock' },
		]);
	});

	it('is empty for an event without attractions', () => {
		expect(toTicketmasterEvent(rawEvent({ attractions: [] })).attractions).toEqual([]);
		expect(toTicketmasterEvent({ id: 'E1' }).attractions).toEqual([]);
	});
});

describe('venue', () => {
	it('carries id, parsed coordinates and the country code', () => {
		expect(toTicketmasterEvent(rawEvent()).venue).toEqual({
			id: 'V1',
			name: 'Quillmere Arena',
			city: 'Harborview',
			country: 'Germany',
			countryCode: 'DE',
			addressLine1: '1 Quay Street',
			postalCode: '10115',
			latitude: 52.5,
			longitude: 13.4,
			timezone: 'Europe/Berlin',
			url: 'https://tickets.example/venue/quillmere-arena-tickets/V1',
		});
	});

	it('gives a nameless venue the URL slug, marked as derived', () => {
		const venue = toTicketmasterEvent(rawEvent({ venue: rawVenue({ name: undefined }) })).venue;
		expect(venue).toMatchObject({ name: 'Quillmere Arena', nameDerivedFromUrl: true });
		expect(toTicketmasterEvent(rawEvent()).venue?.nameDerivedFromUrl).toBeUndefined();
	});

	it('never uses the address as a name and writes no placeholder', () => {
		const venue = toTicketmasterEvent(
			rawEvent({ venue: rawVenue({ name: undefined, url: undefined, city: undefined }) }),
		).venue;
		expect(venue?.name).toBeUndefined();
		expect(venue?.city).toBeUndefined();
		expect(venue?.addressLine1).toBe('1 Quay Street');
		expect(toTicketmasterEvent(rawEvent({ venue: null })).venue).toBeUndefined();
	});

	it('leaves unparsable coordinates out', () => {
		const venue = toTicketmasterVenue(rawVenue({ location: { latitude: 'north', longitude: '' } }));
		expect(venue.latitude).toBeUndefined();
		expect(venue.longitude).toBeUndefined();
	});

	it('exposes the upcoming total of a venue as a hint', () => {
		expect(
			toTicketmasterVenue(rawVenue({ upcomingEvents: { _total: 31, ticketmaster: 2 } })),
		).toMatchObject({
			id: 'V1',
			upcomingEventsTotal: 31,
			images: [],
		});
	});
});

describe('a venue without a name', () => {
	it('recovers a title-cased name from the slug', () => {
		expect(
			venueNameFromUrl('https://tickets.example/venue/quillmere-arena-harborview-tickets/abc/753'),
		).toBe('Quillmere Arena Harborview');
	});

	it('strips each localised sales word', () => {
		for (const word of [
			'tickets',
			'billetter',
			'billetten',
			'biljetter',
			'biglietti',
			'entradas',
			'billets',
			'liput',
			'bilety',
			'vstupenky',
			'jegyek',
		]) {
			expect(venueNameFromUrl(`https://tickets.example/venue/quay-hall-${word}/x1`)).toBe('Quay Hall');
		}
	});

	it('is undefined without a venue segment', () => {
		expect(venueNameFromUrl('https://tickets.example/event/E1')).toBeUndefined();
		expect(venueNameFromUrl(undefined)).toBeUndefined();
		expect(venueNameFromUrl('https://tickets.example/venue/-tickets/x')).toBeUndefined();
	});
});

describe('what must survive the transform', () => {
	it('keeps the event url, image attribution and the fallback flag', () => {
		const event = toTicketmasterEvent(
			rawEvent({
				images: [
					{
						url: 'https://img.example/a.jpg',
						width: 640,
						height: 360,
						ratio: '16_9',
						fallback: false,
						attribution: 'Photo: A. Example',
					},
					{
						url: 'https://img.example/b.jpg',
						width: 100,
						height: 56,
						ratio: '16_9',
						fallback: true,
					},
				],
			}),
		);
		expect(event.url).toBe('https://tickets.example/event/E1');
		expect(event.images).toEqual([
			{
				url: 'https://img.example/a.jpg',
				width: 640,
				height: 360,
				ratio: '16_9',
				fallback: false,
				attribution: 'Photo: A. Example',
			},
			{ url: 'https://img.example/b.jpg', width: 100, height: 56, ratio: '16_9', fallback: true },
		]);
	});

	it('keeps only the picked images, or none, when asked', () => {
		const images = [
			{ url: 'https://img.example/2048.jpg', width: 2048, ratio: '16_9' },
			{ url: 'https://img.example/640.jpg', width: 640, ratio: '3_2' },
			{ url: 'https://img.example/305.jpg', width: 305, ratio: '3_2' },
		];
		const picked = toTicketmasterEvent(rawEvent({ images }), {
			images: [{ minWidth: 200, maxWidth: 700 }, { maxWidth: 700 }, { minWidth: 1000 }],
		});
		expect(picked.images.map((image) => image.url)).toEqual([
			'https://img.example/640.jpg',
			'https://img.example/2048.jpg',
		]);
		expect(toTicketmasterEvent(rawEvent({ images }), { images: 'none' }).images).toEqual([]);
	});

	it('maps the detail fields', () => {
		const event = toTicketmasterEvent(
			rawEvent({
				info: 'Doors early',
				pleaseNote: 'No bags',
				description: 'An evening',
				priceRanges: [{ type: 'standard', currency: 'EUR', min: 40, max: 95.5 }, { currency: 'EUR' }],
				sales: {
					public: { startDateTime: '2026-11-01T09:00:00Z', endDateTime: '2027-03-05T19:00:00Z' },
					presales: [
						{ name: 'Fan presale', startDateTime: '2026-10-30T09:00:00Z' },
						{ name: 'Empty' },
					],
				},
				seatmap: { staticUrl: 'https://img.example/seatmap.png' },
				ticketLimit: { info: 'Limit of 6' },
				ageRestrictions: { legalAgeEnforced: true },
				doorsTimes: { localTime: '18:30:00', dateTime: '2027-03-05T17:30:00Z' },
				ticketing: { allInclusivePricing: { enabled: true } },
				promoter: { name: 'Quay Concerts' },
				dates: {
					start: { localDate: '2027-03-05' },
					end: { localDate: '2027-03-06' },
					spanMultipleDays: true,
				},
			}),
		);
		expect(event).toMatchObject({
			info: 'Doors early',
			pleaseNote: 'No bags',
			description: 'An evening',
			priceRanges: [{ type: 'standard', currency: 'EUR', min: 40, max: 95.5 }],
			sales: {
				publicStart: '2026-11-01T09:00:00Z',
				publicEnd: '2027-03-05T19:00:00Z',
				presales: [{ name: 'Fan presale', start: '2026-10-30T09:00:00Z' }],
			},
			seatmapUrl: 'https://img.example/seatmap.png',
			ticketLimit: 'Limit of 6',
			ageRestricted: true,
			doors: { localTime: '18:30:00', dateTime: '2027-03-05T17:30:00Z' },
			allInclusivePricing: true,
			promoter: 'Quay Concerts',
			end: { localDate: '2027-03-06' },
			spanMultipleDays: true,
		});
	});

	it('maps the whole end of a show and takes the first promoter when no single one is named', () => {
		const event = toTicketmasterEvent(
			rawEvent({
				promoters: [{ name: 'Harbor Live' }, { name: 'Quay Concerts' }],
				dates: {
					start: {
						localDate: '2027-03-05',
						localTime: '20:00:00',
						dateTime: '2027-03-05T19:00:00Z',
					},
					end: { localDate: '2027-03-05', localTime: '23:30:00', dateTime: '2027-03-05T22:30:00Z' },
				},
			}),
		);
		expect(event.promoter).toBe('Harbor Live');
		expect(event.end).toEqual({
			localDate: '2027-03-05',
			localTime: '23:30:00',
			dateTime: '2027-03-05T22:30:00Z',
		});
	});

	it('produces plain JSON', () => {
		const event = toTicketmasterEvent(rawEvent());
		expect(JSON.parse(JSON.stringify(event))).toEqual(event);
	});
});

describe('the MusicBrainz ids of an attraction', () => {
	it('reads the id of a MusicBrainz link', () => {
		expect(mbidsOf({ musicbrainz: [{ id: MBID }] })).toEqual([MBID]);
	});

	it('reads a UUID out of the url', () => {
		expect(mbidsOf({ musicbrainz: [{ url: `https://musicbrainz.org/artist/${MBID}` }] })).toEqual([MBID]);
	});

	it('lower-cases and de-duplicates', () => {
		expect(
			mbidsOf({
				musicbrainz: [{ id: MBID.toUpperCase(), url: `https://musicbrainz.org/artist/${MBID}` }],
			}),
		).toEqual([MBID]);
	});

	it('is empty without the link', () => {
		expect(mbidsOf(undefined)).toEqual([]);
		expect(mbidsOf({ homepage: [{ url: 'https://novalark.example' }] })).toEqual([]);
	});

	it('transforms an attraction with its ids, links and ranking hint', () => {
		const attraction = toTicketmasterAttraction(
			rawAttraction({
				externalLinks: {
					musicbrainz: [{ id: MBID }],
					homepage: [{ url: 'https://novalark.example' }, {}],
				},
				upcomingEvents: { _total: 12 },
				images: [{ url: 'https://img.example/a.jpg', width: 640 }],
			}),
		);
		expect(attraction).toEqual({
			id: 'A1',
			name: 'Nova Lark',
			url: 'https://tickets.example/artist/A1',
			classification: { segment: 'Music', genre: 'Pop', subGenre: 'Pop' },
			images: [{ url: 'https://img.example/a.jpg', width: 640 }],
			mbids: [MBID],
			externalLinks: { homepage: ['https://novalark.example'] },
			upcomingEventsTotal: 12,
		});
	});
});

describe('what the transform refuses to carry', () => {
	it('drops a MusicBrainz id that is no UUID, and finds none in a longer hex run', () => {
		expect(mbidsOf({ musicbrainz: [{ id: 'not-a-uuid' }] })).toEqual([]);
		expect(mbidsOf({ musicbrainz: [{ id: 42 } as never] })).toEqual([]);
		expect(
			mbidsOf({ musicbrainz: [{ url: `https://musicbrainz.org/artist/${'a'.repeat(40)}` }] }),
		).toEqual([]);
		expect(mbidsOf({ musicbrainz: [{ url: `https://musicbrainz.org/artist/0${MBID}` }] })).toEqual([]);
	});

	it('reads an id written in capitals as the same id', () => {
		expect(mbidsOf({ musicbrainz: [{ id: MBID.toUpperCase() }] })).toEqual([MBID]);
		expect(MBID).toMatch(/[a-f]/);
	});

	it('drops coordinates that are not a number in range', () => {
		const venue = (latitude: string, longitude: string) =>
			toTicketmasterVenue(rawVenue({ location: { latitude, longitude } }));
		expect(venue('999abc', '13.4').latitude).toBeUndefined();
		expect(venue('52.5abc', '13.4').latitude).toBeUndefined();
		expect(venue('95', '13.4').latitude).toBeUndefined();
		expect(venue('52.5', '-181').longitude).toBeUndefined();
		expect(venue(' 52.5 ', '13.4')).toMatchObject({ latitude: 52.5, longitude: 13.4 });
	});

	it('gives a venue or an attraction without a string id the empty id, never a number', () => {
		expect(toTicketmasterVenue({}).id).toBe('');
		expect(toTicketmasterAttraction(rawAttraction({ id: 7 as never })).id).toBe('');
	});

	it('keeps only http and https links', () => {
		const event = toTicketmasterEvent(
			rawEvent({
				url: 'javascript:alert(1)',
				images: [
					{ url: 'data:image/png;base64,AAAA', width: 640 },
					{ url: 'https://img.example/ok.jpg', width: 640 },
				],
				seatmap: { staticUrl: 'file:///etc/passwd' },
				attractions: [
					rawAttraction({
						url: 'javascript:void(0)',
						externalLinks: {
							homepage: [{ url: 'javascript:alert(1)' }, { url: 'http://novalark.example' }],
						},
					}),
				],
				venue: rawVenue({ url: 'vbscript:x' }),
			}),
		);
		expect(event.url).toBeUndefined();
		expect(event.images.map((image) => image.url)).toEqual(['https://img.example/ok.jpg']);
		expect(event.seatmapUrl).toBeUndefined();
		expect(event.attractions[0]?.url).toBeUndefined();
		expect(event.venue?.url).toBeUndefined();

		const attraction = toTicketmasterAttraction(
			rawAttraction({
				url: 'javascript:void(0)',
				externalLinks: {
					homepage: [{ url: 'javascript:alert(1)' }, { url: 'http://novalark.example' }],
				},
			}),
		);
		expect(attraction.url).toBeUndefined();
		expect(attraction.externalLinks).toEqual({ homepage: ['http://novalark.example'] });
	});

	it('keeps a link group named __proto__ as data, without touching the prototype', () => {
		const externalLinks = JSON.parse(
			'{"__proto__":[{"url":"https://a.example"}],"homepage":[{"url":"https://b.example"}]}',
		) as TicketmasterRawExternalLinks;
		const attraction = toTicketmasterAttraction(rawAttraction({ externalLinks }));
		expect(Object.getPrototypeOf(attraction.externalLinks)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(attraction.externalLinks, '__proto__')?.value).toEqual([
			'https://a.example',
		]);
		expect(attraction.externalLinks?.homepage).toEqual(['https://b.example']);
	});

	it('ignores a link group that is not a list', () => {
		const attraction = toTicketmasterAttraction(
			rawAttraction({ externalLinks: { homepage: 'https://a.example' } as never }),
		);
		expect(attraction.externalLinks).toBeUndefined();
	});
});
