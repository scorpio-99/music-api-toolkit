import { describe, expect, it } from 'vitest';
import {
	collapseTicketmasterUpsells,
	compareTicketmasterEventsByStart,
	isSameTicketmasterArtistName,
	isTicketmasterNamesakeEvent,
	isTicketmasterTributeAct,
	isTicketmasterUpsellName,
	ticketmasterGenresConflict,
	ticketmasterPackageLabel,
} from '../../src/ticketmaster/index';
import { hasWordCharacter, wordIndexOf } from '../../src/core/internal';
import { matchTicketmasterAttraction } from '../../src/ticketmaster/artist-match';
import { classifyThrottle } from '../../src/ticketmaster/rate-limit';
import {
	toTicketmasterAttraction,
	toTicketmasterEvent,
	toTicketmasterVenue,
} from '../../src/ticketmaster/transform';
import { rawAttraction, rawEvent, rawVenue } from './fixtures';

/**
 * Every pattern and matcher of the module that reads provider or caller text, on 100 kB built to
 * make a backtracking pattern (or a re-search from every occurrence) retry each position. A
 * linear one takes a few milliseconds here; a quadratic one takes seconds (the billing split
 * took minutes on the run of spaces, the word matcher seconds on the run of one letter). The
 * bound is loose so a slow CI machine does not fail it.
 */
const N = 100_000;
const BOUND_MS = 1_000;

function timed(run: () => unknown): number {
	const started = performance.now();
	try {
		run();
	} catch {
		// A refusal is a fine answer; only the time counts.
	}
	return performance.now() - started;
}

const ADVERSARIAL: readonly string[] = [
	'a'.repeat(N),
	`${'a'.repeat(N)}!`,
	' '.repeat(N),
	`a${' '.repeat(N)}b`,
	`a${' '.repeat(N)}-`,
	' -'.repeat(N / 2),
	'- '.repeat(N / 2),
	'|'.repeat(N),
	'('.repeat(N),
	'a b '.repeat(N / 4),
	'tribut'.repeat(N / 6),
	`tribut${'e'.repeat(N)}`,
	`cover${' '.repeat(N)}x`,
	`meet${' '.repeat(N)}x`,
	`meet &${' '.repeat(N)}x`,
	`shuttle${'a'.repeat(N)}`,
	`ticket not includ${'e'.repeat(N)}!`,
	'vip '.repeat(N / 4),
	`/venue/${'a'.repeat(N)}`,
	'/venue/'.repeat(N / 7),
	`${'-tickets'.repeat(N / 8)}x`,
	'a-'.repeat(N / 2),
	'0'.repeat(N),
	'0-'.repeat(N / 2),
	'aaaaaaaa-'.repeat(N / 9),
	`https://${' '.repeat(N)}`,
	'星'.repeat(N),
	'&'.repeat(N),
	`${'QuotaViolatio'.repeat(N / 13)}x`,
	'2027-01-01'.repeat(N / 10),
];

/** A run of one letter and a needle of the same letter: an occurrence at every position, none
 *  with a word edge. */
const LETTER_RUN = 'a'.repeat(N);
const LETTER_NEEDLE = 'a'.repeat(N / 2);

describe('patterns and matchers on adversarial input', () => {
	it.each([
		['wordIndexOf', (text: string) => wordIndexOf(text, text.slice(0, text.length / 2))],
		['wordIndexOf with a short needle', (text: string) => wordIndexOf(text, 'a a')],
		['hasWordCharacter', (text: string) => hasWordCharacter(text)],
		['isSameTicketmasterArtistName', (text: string) => isSameTicketmasterArtistName(text, text)],
		['isTicketmasterTributeAct', (text: string) => isTicketmasterTributeAct(text, 'Nova Lark')],
		['isTicketmasterUpsellName', (text: string) => isTicketmasterUpsellName(text)],
		['ticketmasterPackageLabel', (text: string) => ticketmasterPackageLabel(text)],
		['ticketmasterGenresConflict', (text: string) => ticketmasterGenresConflict([text], [text, 'Rock'])],
		['classifyThrottle', (text: string) => classifyThrottle({ fault: { detail: { errorcode: text } } })],
		[
			'matchTicketmasterAttraction',
			(text: string) =>
				matchTicketmasterAttraction(
					[
						toTicketmasterAttraction(rawAttraction({ name: text })),
						toTicketmasterAttraction(rawAttraction({ id: 'A2', name: `${text} tribute` })),
					],
					{ name: text.slice(0, text.length / 2), genres: ['Rock'] },
				),
		],
		[
			'the transforms',
			(text: string) => {
				toTicketmasterVenue(rawVenue({ name: undefined, url: `https://tickets.example${text}` }));
				toTicketmasterAttraction(
					rawAttraction({
						url: text,
						externalLinks: {
							musicbrainz: [{ id: text, url: `https://musicbrainz.org/artist/${text}` }],
						},
					}),
				);
				toTicketmasterEvent(rawEvent({ name: text, url: text }));
			},
		],
		[
			'the upsell collapse and the namesake rule',
			(text: string) => {
				const events = [
					toTicketmasterEvent(rawEvent({ id: 'E1', name: text })),
					toTicketmasterEvent(
						rawEvent({
							id: 'E2',
							name: `${text} | VIP Packages`,
							attractions: [rawAttraction({ name: text })],
						}),
					),
				];
				collapseTicketmasterUpsells(events);
				isTicketmasterNamesakeEvent(events[1] as never, text, [text]);
			},
		],
		[
			'compareTicketmasterEventsByStart',
			(text: string) =>
				compareTicketmasterEventsByStart(
					toTicketmasterEvent(rawEvent({ dates: { start: { localDate: text, localTime: text } } })),
					toTicketmasterEvent(rawEvent()),
				),
		],
	] as const)('%s stays linear', (_name, run) => {
		let worst = 0;
		for (const input of ADVERSARIAL)
			worst = Math.max(
				worst,
				timed(() => run(input)),
			);
		expect(worst).toBeLessThan(BOUND_MS);
	});

	it('the word matcher finds no edge-less occurrence in a run of one letter, quickly', () => {
		let found = 0;
		expect(timed(() => (found = wordIndexOf(LETTER_RUN, LETTER_NEEDLE)))).toBeLessThan(BOUND_MS);
		expect(found).toBe(-1);
		expect(wordIndexOf(`${LETTER_RUN} ${LETTER_NEEDLE}`, LETTER_NEEDLE)).toBe(N + 1);
	});

	it('the billing split still splits at a dash between spaces, and only there', () => {
		expect(isTicketmasterUpsellName(`Nova Lark${' '.repeat(N)}-${' '.repeat(N)}VIP Packages`)).toBe(true);
		expect(isTicketmasterUpsellName('Nova Lark - VIP Packages')).toBe(true);
		expect(isTicketmasterUpsellName('Nova Lark-VIP Seats Tour')).toBe(false);
	});
});
