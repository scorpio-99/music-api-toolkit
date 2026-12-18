import { describe, expect, it } from 'vitest';
import {
	collapseTicketmasterUpsells,
	isTicketmasterUpsellName,
	ticketmasterPackageLabel,
} from '../../src/ticketmaster/index';
import type { TicketmasterEvent } from '../../src/ticketmaster/index';
import { event, rawAttraction, rawVenue } from './fixtures';

interface Listing {
	day?: string;
	dateTime?: string;
	city?: string;
	venueId?: string;
	venueName?: string;
	acts?: string[];
	undated?: boolean;
}

/** One listing: by default Nova Lark at the Quillmere Arena in Harborview on 2027-03-05. */
function listing(id: string, name: string, options: Listing = {}): TicketmasterEvent {
	const day = options.day ?? '2027-03-05';
	return event({
		id,
		name,
		url: `https://tickets.example/event/${id}`,
		priceRanges: [{ currency: 'EUR', min: 50, max: 90 }],
		dates: {
			start:
				options.undated === true
					? // The API sends a placeholder day with an undated listing (unverified which one).
						{
							localDate: day,
							dateTBA: true,
							dateTBD: false,
							timeTBA: true,
							noSpecificTime: false,
						}
					: { localDate: day, dateTime: options.dateTime ?? `${day}T19:00:00Z` },
		},
		venue: rawVenue({
			id: options.venueId ?? 'V1',
			name: options.venueName ?? 'Quillmere Arena',
			city: { name: options.city ?? 'Harborview' },
		}),
		attractions: (options.acts ?? ['Nova Lark']).map((act, index) =>
			rawAttraction({ id: `A-${act}-${String(index)}`, name: act }),
		),
	});
}

const STANDARD = listing('E1', 'Nova Lark - Tidewater Tour');

describe('collapseTicketmasterUpsells', () => {
	it('folds a box-seat listing into the standard event as a package', () => {
		const collapsed = collapseTicketmasterUpsells([
			STANDARD,
			listing('E2', 'Nova Lark - Tidewater Tour | Box-Seat'),
		]);
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0]?.id).toBe('E1');
		expect(collapsed[0]?.packages).toEqual([
			{
				id: 'E2',
				label: 'Box-Seat',
				name: 'Nova Lark - Tidewater Tour | Box-Seat',
				url: 'https://tickets.example/event/E2',
				priceRanges: [{ currency: 'EUR', min: 50, max: 90 }],
			},
		]);
	});

	it('collects VIP, premium and package listings onto one standard event', () => {
		const collapsed = collapseTicketmasterUpsells([
			listing('E2', 'Nova Lark | VIP Packages'),
			STANDARD,
			listing('E3', 'Quillmere Premium - Nova Lark - Tidewater Tour'),
			listing('E4', 'Nova Lark - Tidewater Tour | Comfort Seat'),
		]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1']);
		expect(collapsed[0]?.packages?.map((entry) => entry.label)).toEqual([
			'VIP Packages',
			'Quillmere Premium',
			'Comfort Seat',
		]);
	});

	it('groups by city, so an add-on at a sibling venue is caught', () => {
		const addOn = listing('E2', 'Vinyl Room Access - Nova Lark (concert ticket not incl.)', {
			venueId: 'V2',
			venueName: 'Vinyl Room Harborview',
		});
		const collapsed = collapseTicketmasterUpsells([STANDARD, addOn]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1']);
		expect(collapsed[0]?.packages?.[0]?.id).toBe('E2');
	});

	it('keeps an upsell-named event when no standard sibling exists', () => {
		const collapsed = collapseTicketmasterUpsells([listing('E2', 'Nova Lark | Platinum')]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E2']);
	});

	it('does not group across days or artists', () => {
		const otherDay = listing('E2', 'Nova Lark | VIP Packages', { day: '2027-03-06' });
		const otherAct = listing('E3', 'The Harbor Lights | VIP Packages', { acts: ['The Harbor Lights'] });
		const otherCity = listing('E4', 'Nova Lark | VIP Packages', { city: 'Eastmoor' });
		const collapsed = collapseTicketmasterUpsells([STANDARD, otherDay, otherAct, otherCity]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1', 'E2', 'E3', 'E4']);
		expect(collapsed[0]?.packages).toBeUndefined();
	});

	it('groups a city whatever its casing', () => {
		const upsell = listing('E2', 'Nova Lark | VIP Packages', { city: 'HARBORVIEW' });
		const collapsed = collapseTicketmasterUpsells([STANDARD, upsell]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1']);
		expect(collapsed[0]?.packages?.[0]?.id).toBe('E2');
	});

	it('folds nothing onto a standard without a title or without a headliner name', () => {
		const untitled = listing('E1', '', { acts: [] });
		const upsell = listing('E2', 'VIP Packages', { acts: [] });
		expect(collapseTicketmasterUpsells([untitled, upsell]).map((entry) => entry.id)).toEqual([
			'E1',
			'E2',
		]);
		// A caller's own event whose first lineup entry has an empty name.
		const nameless: TicketmasterEvent = { ...STANDARD, attractions: [{ name: '' }] };
		const club = listing('E3', 'Harbor Club | VIP Packages', { acts: ['Harbor Club'] });
		const collapsed = collapseTicketmasterUpsells([nameless, club]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1', 'E3']);
		expect(collapsed[0]?.packages).toBeUndefined();
	});

	it('does not mutate the inputs', () => {
		const standard = listing('E1', 'Nova Lark - Tidewater Tour');
		const orphan = listing('E9', 'The Harbor Lights | Platinum', { acts: ['The Harbor Lights'] });
		const input = [standard, listing('E2', 'Nova Lark | Box Seat'), orphan];
		const snapshot = JSON.stringify(input);
		const collapsed = collapseTicketmasterUpsells(input);
		expect(JSON.stringify(input)).toBe(snapshot);
		expect(input).toHaveLength(3);
		expect(collapsed[0]).not.toBe(standard);
		expect(collapsed[1]).not.toBe(orphan);
	});

	it('leaves ordinary tour names alone', () => {
		const names = [
			'Nova Lark - Tidewater Tour',
			'The Harbor Lights: Boxed In',
			'Premiere Night with Nova Lark',
			'Sweet Suiters Live',
		];
		for (const name of names) expect(isTicketmasterUpsellName(name), name).toBe(false);
		const events = names.map((name, index) => listing(`E${String(index)}`, name));
		expect(collapseTicketmasterUpsells(events)).toEqual(events);
	});

	it('matches via a shared lineup attraction when the first attraction is the package', () => {
		const upsell = listing('E2', 'Quillmere Premium Experience', {
			acts: ['Quillmere Premium', 'Nova Lark'],
		});
		const collapsed = collapseTicketmasterUpsells([STANDARD, upsell]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1']);
		expect(collapsed[0]?.packages?.[0]?.id).toBe('E2');
	});

	it('matches via the headliner in the billed name when no attraction is shared', () => {
		const upsell = listing('E2', 'Vinyl Room Access - Nova Lark - Tidewater Tour', {
			acts: ['Vinyl Room Harborview'],
		});
		const collapsed = collapseTicketmasterUpsells([STANDARD, upsell]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1']);
		expect(collapsed[0]?.packages?.[0]?.label).toBe('Vinyl Room Access');
	});

	it('catches fast-track, shuttle and platinum listings', () => {
		const collapsed = collapseTicketmasterUpsells([
			STANDARD,
			listing('E2', 'Nova Lark | Fast Track'),
			listing('E3', 'Shuttlebus to Nova Lark'),
			listing('E4', 'Nova Lark - Platinum'),
			listing('E5', 'Nova Lark | Fast-Track Upgrade'),
		]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1']);
		expect(collapsed[0]?.packages?.map((entry) => entry.id)).toEqual(['E2', 'E3', 'E4', 'E5']);
	});

	it('drops orphan pure add-ons, which are never a standalone ticket', () => {
		const collapsed = collapseTicketmasterUpsells([
			listing('E2', 'Vinyl Room - Quillmere Arena', { acts: ['Vinyl Room Harborview'] }),
			listing('E3', 'Shuttlebus to the arena', { acts: [] }),
			listing('E4', 'Parking - Nova Lark'),
			listing('E5', 'Lounge Access', { venueName: 'Vinyl Room Harborview', acts: [] }),
		]);
		expect(collapsed).toEqual([]);
	});

	it('drops an orphan whose only marker is a spelled-out "ticket not included"', () => {
		expect(isTicketmasterUpsellName('Backstage Tour (Concert ticket not included)')).toBe(true);
		expect(
			collapseTicketmasterUpsells([listing('E2', 'Backstage Tour (Concert ticket not included)')]),
		).toEqual([]);
	});

	it('keeps orphan add-ons with dropOrphanAddOns: false', () => {
		const collapsed = collapseTicketmasterUpsells([listing('E4', 'Parking - Nova Lark')], {
			dropOrphanAddOns: false,
		});
		expect(collapsed.map((entry) => entry.id)).toEqual(['E4']);
		expect(collapsed[0]?.isPackageListing).toBe(true);
	});

	it('flags orphan ticket variants as package listings and never flags standards', () => {
		const collapsed = collapseTicketmasterUpsells([
			STANDARD,
			listing('E7', 'The Harbor Lights | Box Seat', { acts: ['The Harbor Lights'] }),
			listing('E8', 'Nova Lark | Platinum', { day: '2027-04-01' }),
		]);
		expect(collapsed.map((entry) => [entry.id, entry.isPackageListing])).toEqual([
			['E1', undefined],
			['E7', true],
			['E8', true],
		]);
	});

	it('still folds an add-on onto its standard sibling as a package', () => {
		const collapsed = collapseTicketmasterUpsells([STANDARD, listing('E4', 'Parking - Nova Lark')]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1']);
		expect(collapsed[0]?.packages?.[0]).toMatchObject({ id: 'E4', label: 'Parking' });
	});

	it('never folds an upsell onto a different artist in the same city that day', () => {
		const other = listing('E5', 'The Harbor Lights - Low Tide Tour', {
			acts: ['The Harbor Lights'],
			venueId: 'V3',
		});
		const upsell = listing('E6', 'The Harbor Lights | VIP Packages', {
			acts: ['The Harbor Lights'],
			venueId: 'V3',
		});
		const collapsed = collapseTicketmasterUpsells([STANDARD, other, upsell]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1', 'E5']);
		expect(collapsed[0]?.packages).toBeUndefined();
		expect(collapsed[1]?.packages?.[0]?.id).toBe('E6');
	});

	it('never folds an upsell whose lineup names its own act onto an act called by a word of its title', () => {
		const live = listing('E7', 'Live', { acts: ['Live'] });
		const upsell = listing('E8', 'Nova Lark Live | VIP Packages');
		const collapsed = collapseTicketmasterUpsells([live, upsell]);
		expect(collapsed[0]).toEqual(live);
		expect(collapsed[1]).toMatchObject({ id: 'E8', isPackageListing: true });

		// Its own standard takes it, also from a sibling venue.
		const sibling = listing('E9', 'Nova Lark Live | VIP Packages', { venueId: 'V9' });
		const own = collapseTicketmasterUpsells([live, STANDARD, sibling]);
		expect(own.map((entry) => entry.id)).toEqual(['E7', 'E1']);
		expect(own[0]?.packages).toBeUndefined();
		expect(own[1]?.packages?.[0]?.id).toBe('E9');
	});

	it.each([
		['the venue', 'Nova Lark - Tidewater Tour | VIP Packages', 'Quillmere Arena'],
		['a club at the venue', 'Nova Lark - Tidewater Tour | VIP Packages', 'Quillmere Arena Business Club'],
		['a package without a marker word', 'Nova Lark - Tidewater Tour | Premium', 'Skybox'],
		['the venue of a pure add-on', 'Parking - Nova Lark', 'Quillmere Arena'],
	])('folds an upsell whose lineup is %s, which its title does not name', (_case, name, entry) => {
		const collapsed = collapseTicketmasterUpsells([STANDARD, listing('E2', name, { acts: [entry] })]);
		expect(collapsed.map(({ id }) => id)).toEqual(['E1']);
		expect(collapsed[0]?.packages?.map(({ id }) => id)).toEqual(['E2']);
	});

	it('uses the venue day: a show and its add-on on two UTC days but one local date fold', () => {
		const show = listing('E1', 'Nova Lark - Tidewater Tour', {
			day: '2027-03-05',
			dateTime: '2027-03-05T23:30:00Z',
		});
		const addOn = listing('E2', 'Nova Lark | Lounge', {
			day: '2027-03-05',
			dateTime: '2027-03-06T00:30:00Z',
		});
		const collapsed = collapseTicketmasterUpsells([show, addOn]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1']);
		expect(collapsed[0]?.packages?.[0]?.id).toBe('E2');
	});

	it('passes undated events through untouched', () => {
		const undatedStandard = listing('E1', 'Nova Lark - Tidewater Tour', { undated: true });
		const undatedUpsell = listing('E2', 'Nova Lark | VIP Packages', { undated: true });
		const undatedAddOn = listing('E3', 'Parking - Nova Lark', { undated: true });
		const input = [undatedStandard, undatedUpsell, undatedAddOn];
		const collapsed = collapseTicketmasterUpsells(input);
		expect(collapsed).toEqual(input);
		expect(collapsed[1]).toBe(undatedUpsell);
	});

	it('keeps packages an event already carries and adds no duplicate', () => {
		const upsell = listing('E2', 'Nova Lark | Box Seat');
		const once = collapseTicketmasterUpsells([STANDARD, upsell]);
		const twice = collapseTicketmasterUpsells([...once, upsell, listing('E3', 'Nova Lark | VIP')]);
		expect(twice[0]?.packages?.map((entry) => entry.id)).toEqual(['E2', 'E3']);
	});

	it('replaces the default pattern with a custom one', () => {
		const golden = listing('E2', 'Nova Lark | Golden Circle');
		const vip = listing('E3', 'Nova Lark | VIP Packages');
		expect(collapseTicketmasterUpsells([STANDARD, golden]).map((entry) => entry.id)).toEqual([
			'E1',
			'E2',
		]);

		// A global flag on the caller's pattern must not make every second test miss.
		const collapsed = collapseTicketmasterUpsells(
			[STANDARD, golden, vip, listing('E4', 'Nova Lark | Golden Circle Early')],
			{
				upsellPattern: /golden circle/gi,
			},
		);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1', 'E3']);
		expect(collapsed[0]?.packages?.map((entry) => entry.label)).toEqual([
			'Golden Circle',
			'Golden Circle Early',
		]);
	});

	it('replaces the add-on pattern with a custom one', () => {
		const orphan = listing('E2', 'Nova Lark | Lounge');
		expect(collapseTicketmasterUpsells([orphan]).map((entry) => entry.id)).toEqual(['E2']);
		expect(collapseTicketmasterUpsells([orphan], { addOnPattern: /lounge/i })).toEqual([]);
	});
});

describe('ticketmasterPackageLabel', () => {
	it('takes the marked segment behind the pipe, the last one of several', () => {
		expect(ticketmasterPackageLabel('Nova Lark - Tidewater Tour | Box-Seat')).toBe('Box-Seat');
		expect(ticketmasterPackageLabel('Nova Lark | VIP Packages | Premium Lounge')).toBe('Premium Lounge');
		expect(ticketmasterPackageLabel('VIP | Nova Lark')).toBe('VIP');
	});

	it('takes the marked prefix before the dash', () => {
		expect(ticketmasterPackageLabel('Quillmere Premium - Nova Lark - Tidewater Tour')).toBe(
			'Quillmere Premium',
		);
	});

	it('falls back to the trimmed full name', () => {
		expect(ticketmasterPackageLabel('  Nova Lark - Tidewater Tour  ')).toBe('Nova Lark - Tidewater Tour');
		expect(ticketmasterPackageLabel('Nova Lark - Platinum')).toBe('Nova Lark - Platinum');
		expect(ticketmasterPackageLabel('Nova Lark | Tidewater Tour')).toBe('Nova Lark | Tidewater Tour');
	});

	it('uses a custom pattern', () => {
		expect(ticketmasterPackageLabel('Nova Lark | Golden Circle', /golden circle/i)).toBe('Golden Circle');
	});
});

describe('listings without a lineup', () => {
	it('fold when the upsell title contains the standard title', () => {
		const result = collapseTicketmasterUpsells([
			listing('U', 'Club Night | VIP', { acts: [] }),
			listing('S', 'Club Night', { acts: [] }),
		]);
		expect(result.map((entry) => entry.id)).toEqual(['S']);
		expect(result[0]?.packages).toEqual([expect.objectContaining({ id: 'U', label: 'VIP' })]);
	});

	it('do not fold onto another lineup-less event of the same city and day', () => {
		const result = collapseTicketmasterUpsells([
			listing('U', 'Club Night | VIP', { acts: [] }),
			listing('S', 'Harbor Jazz Brunch', { acts: [] }),
		]);
		expect(result.map((entry) => entry.id)).toEqual(['U', 'S']);
		expect(result[0]?.isPackageListing).toBe(true);
		expect(result[1]?.packages).toBeUndefined();
	});

	it('do not fold a lineup-less upsell onto an act by title containment alone', () => {
		const result = collapseTicketmasterUpsells([
			listing('U', 'Club Night | VIP', { acts: [] }),
			listing('S', 'Club', { acts: ['Other Act'] }),
		]);
		expect(result.map((entry) => entry.id)).toEqual(['U', 'S']);
	});
});

describe('an orphan add-on at a venue without a name', () => {
	function nameless(id: string, name: string, line1: string): TicketmasterEvent {
		return event({
			id,
			name,
			dates: { start: { localDate: '2027-03-05', dateTime: '2027-03-05T19:00:00Z' } },
			venue: { id: 'V9', city: { name: 'Harborview' }, address: { line1 } },
		});
	}

	it('is told by the address line and dropped', () => {
		expect(collapseTicketmasterUpsells([nameless('U', 'Nova Lark | Premium', 'Parking Road 1')])).toEqual(
			[],
		);
	});

	it('survives as a package listing at an ordinary address, or with dropOrphanAddOns: false', () => {
		const kept = collapseTicketmasterUpsells([nameless('U', 'Nova Lark | Premium', '1 Quay Street')]);
		expect(kept.map((entry) => entry.id)).toEqual(['U']);
		expect(kept[0]?.isPackageListing).toBe(true);
		expect(
			collapseTicketmasterUpsells([nameless('U', 'Nova Lark | Premium', 'Parking Road 1')], {
				dropOrphanAddOns: false,
			}),
		).toHaveLength(1);
	});
});

describe('what counts as an upsell listing', () => {
	it('keeps a concert whose title holds a marker word: two programmes of one orchestra on one day', () => {
		const acts = ['Harborview Symphony'];
		const symphony = listing('E1', 'Arvelin 5', { acts });
		const suites = listing('E2', 'Velmar: Orchestral Suites', { acts });
		const collapsed = collapseTicketmasterUpsells([symphony, suites]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1', 'E2']);
		expect(collapsed[0]?.packages).toBeUndefined();
		expect(collapsed[1]?.isPackageListing).toBeUndefined();
	});

	it('does not flag a lone concert whose title holds marker words', () => {
		expect(isTicketmasterUpsellName('Premium Sake Night with DJ Suite')).toBe(false);
		const lone = listing('E3', 'Premium Sake Night with DJ Suite', { acts: ['DJ Suite'] });
		expect(collapseTicketmasterUpsells([lone])).toEqual([lone]);
	});

	it('takes a marker billed in a segment of its own, in brackets, or as the whole name', () => {
		expect(isTicketmasterUpsellName('Nova Lark | VIP Packages')).toBe(true);
		expect(isTicketmasterUpsellName('Box Seats - Nova Lark')).toBe(true);
		expect(isTicketmasterUpsellName('Nova Lark (Platinum)')).toBe(true);
		expect(isTicketmasterUpsellName('Nova Lark [Upgrade]')).toBe(true);
		expect(isTicketmasterUpsellName('Nova Lark – Premium')).toBe(true);
		expect(isTicketmasterUpsellName('VIP Packages')).toBe(true);
		expect(isTicketmasterUpsellName('Nova Lark: Platinum')).toBe(false);
	});

	it('reads a caller pattern with the global flag the same on every call', () => {
		const pattern = /\bgold\b/gi;
		for (let call = 0; call < 3; call++) {
			expect(isTicketmasterUpsellName('Nova Lark | Gold', pattern)).toBe(true);
		}
	});

	it('never groups an undated listing, even one with a placeholder day', () => {
		const placeholder = event({
			id: 'E9',
			name: 'Nova Lark | VIP Packages',
			dates: { start: { dateTBD: true, localDate: '2027-03-05' } },
			venue: rawVenue({ id: 'V1', city: { name: 'Harborview' } }),
			attractions: [rawAttraction({ id: 'A-Nova Lark-0', name: 'Nova Lark' })],
		});
		const collapsed = collapseTicketmasterUpsells([STANDARD, placeholder]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['E1', 'E9']);
		expect(collapsed[0]?.packages).toBeUndefined();
	});
});

describe('which standard a package is folded onto', () => {
	function show(id: string, name: string, localTime: string, venueId = 'V1'): TicketmasterEvent {
		return event({
			id,
			name,
			dates: { start: { localDate: '2027-03-05', localTime, dateTime: '2027-03-05T18:00:00Z' } },
			venue: rawVenue({ id: venueId, city: { name: 'Harborview' } }),
			attractions: [rawAttraction({ id: 'A1', name: 'Nova Lark' })],
		});
	}

	it('takes the show at the same start time over an earlier one of the same act', () => {
		const early = show('EARLY', 'Nova Lark', '18:00:00');
		const late = show('LATE', 'Nova Lark (late)', '22:00:00');
		const vip = show('VIP', 'Nova Lark (late) | VIP Package', '22:00:00');
		const collapsed = collapseTicketmasterUpsells([early, late, vip]);
		expect(collapsed.find((entry) => entry.id === 'LATE')?.packages?.map((entry) => entry.id)).toEqual([
			'VIP',
		]);
		expect(collapsed.find((entry) => entry.id === 'EARLY')?.packages).toBeUndefined();
	});

	it('takes the show at the same venue first', () => {
		const elsewhere = show('OTHER', 'Nova Lark', '20:00:00', 'V2');
		const here = show('HERE', 'Nova Lark', '19:00:00', 'V1');
		const vip = show('VIP', 'Nova Lark | VIP Package', '20:00:00', 'V1');
		const collapsed = collapseTicketmasterUpsells([elsewhere, here, vip]);
		expect(collapsed.find((entry) => entry.id === 'HERE')?.packages?.[0]?.id).toBe('VIP');
	});

	it('takes the show whose title the package names, other things equal', () => {
		const matinee = show('MATINEE', 'Nova Lark Matinee', '20:00:00');
		const evening = show('EVENING', 'Nova Lark Evening Gala', '20:00:00');
		const vip = show('VIP', 'Nova Lark Evening Gala | VIP Package', '20:00:00');
		const collapsed = collapseTicketmasterUpsells([matinee, evening, vip]);
		expect(collapsed.find((entry) => entry.id === 'EVENING')?.packages?.[0]?.id).toBe('VIP');
	});
});

describe('the default patterns, alternate by alternate', () => {
	it.each([
		'VIP',
		'Box Seat',
		'Box Seats',
		'Boxseat',
		'Premium',
		'Platinum',
		'Package',
		'Packages',
		'Comfort Seat',
		'Comfort Seats',
		'Vinyl Room',
		'Lounge',
		'Suite',
		'Suites',
		'Upgrade',
		'Upgrades',
		'Hospitality',
		'Meet & Greet',
		'Meet&Greet',
		'Ticket not included',
		'not incl.',
		'Fast Track',
		'Fasttrack',
		'Shuttle',
		'Shuttlebus',
		'Parking',
	])('bills `%s` as an upsell, in any casing', (marker) => {
		expect(isTicketmasterUpsellName(`Nova Lark | ${marker}`)).toBe(true);
		expect(isTicketmasterUpsellName(`Nova Lark | ${marker.toUpperCase()}`)).toBe(true);
		expect(isTicketmasterUpsellName(`Nova Lark | ${marker.toLowerCase()}`)).toBe(true);
	});

	it.each(['Vinyl Room', 'Shuttle Bus', 'Parking', 'Ticket not included', 'not incl.'])(
		'drops an orphan `%s` listing as a pure add-on',
		(marker) => {
			expect(collapseTicketmasterUpsells([listing('E2', `Nova Lark | ${marker}`)])).toEqual([]);
		},
	);

	it.each(['VIP Packages', 'Premium', 'Suites', 'Hospitality', 'Meet & Greet', 'Upgrades'])(
		'keeps an orphan `%s` listing, flagged: it is a ticket of its own',
		(marker) => {
			const kept = collapseTicketmasterUpsells([listing('E2', `Nova Lark | ${marker}`)]);
			expect(kept.map((entry) => [entry.id, entry.isPackageListing])).toEqual([['E2', true]]);
		},
	);
});
