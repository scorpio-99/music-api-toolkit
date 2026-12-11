import { describe, expect, it } from 'vitest';
import { pickTicketmasterImage } from '../../src/ticketmaster/index';
import type { TicketmasterImage } from '../../src/ticketmaster/index';

function image(
	width: number | undefined,
	ratio?: string,
	extra: Partial<TicketmasterImage> = {},
): TicketmasterImage {
	return { url: `https://img.example/${String(width)}-${ratio ?? 'none'}.jpg`, width, ratio, ...extra };
}

const CARD = { minWidth: 200, maxWidth: 700, ratio: ['3_2', '16_9'] };

describe('pickTicketmasterImage', () => {
	it('picks the in-band preferred-ratio asset over wider ones', () => {
		const images = [
			image(2048, '16_9'),
			image(640, '16_9'),
			image(305, '3_2'),
			image(1024, '3_2'),
			image(100, '3_2'),
		];
		expect(pickTicketmasterImage(images, CARD)?.width).toBe(305);
	});

	it('falls back to the next ratio, then to any ratio, inside the band', () => {
		expect(
			pickTicketmasterImage([image(2048, '3_2'), image(640, '16_9'), image(500, '4_3')], CARD)?.width,
		).toBe(640);
		expect(
			pickTicketmasterImage([image(2048, '3_2'), image(500, '4_3'), image(300, '1_1')], CARD)?.width,
		).toBe(500);
	});

	it('counts both bounds of the band as inside it', () => {
		// Exactly maxWidth is in the band and outranks a wider image of a better ratio above it.
		expect(
			pickTicketmasterImage([image(1024, '3_2'), image(650, '1_1'), image(700, '1_1')], CARD)?.width,
		).toBe(700);
		// Exactly minWidth is in the band: it is taken before the nearest image outside the band.
		expect(
			pickTicketmasterImage([image(150, '3_2'), image(200, '1_1'), image(900, '3_2')], CARD)?.width,
		).toBe(200);
	});

	it('takes the largest of one ratio by default', () => {
		expect(
			pickTicketmasterImage([image(305, '3_2'), image(640, '3_2'), image(500, '3_2')], CARD)?.width,
		).toBe(640);
	});

	it('takes the smallest adequate asset when everything is over maxWidth', () => {
		expect(
			pickTicketmasterImage([image(2048, '16_9'), image(1024, '3_2'), image(1136, '16_9')], CARD)
				?.width,
		).toBe(1024);
	});

	it('ignores assets below minWidth unless nothing else exists', () => {
		expect(pickTicketmasterImage([image(100, '3_2'), image(640, '4_3')], CARD)?.width).toBe(640);
		expect(pickTicketmasterImage([image(100, '3_2'), image(150, '16_9')], CARD)?.width).toBe(150);
	});

	it('picks the narrowest wide 16:9, then another ratio, then the widest', () => {
		const hero = { minWidth: 1000, ratio: '16_9', prefer: 'smallest' as const };
		expect(
			pickTicketmasterImage(
				[image(2048, '16_9'), image(1136, '16_9'), image(1024, '3_2'), image(640, '16_9')],
				hero,
			)?.width,
		).toBe(1136);
		expect(
			pickTicketmasterImage([image(2048, '3_2'), image(1024, '4_3'), image(640, '16_9')], hero)?.width,
		).toBe(1024);
		expect(pickTicketmasterImage([image(305, '3_2'), image(640, '16_9')], hero)?.width).toBe(640);
	});

	it('never decides by array position', () => {
		const images = [image(2048, '16_9'), image(640, '16_9')];
		expect(pickTicketmasterImage(images, { maxWidth: 700 })?.width).toBe(640);
		expect(pickTicketmasterImage([...images].reverse(), { maxWidth: 700 })?.width).toBe(640);
	});

	it('survives width-less and empty arrays', () => {
		expect(pickTicketmasterImage([])).toBeUndefined();
		expect(pickTicketmasterImage([], CARD)).toBeUndefined();
		const blind = [image(undefined, '16_9'), image(undefined, '3_2')];
		expect(pickTicketmasterImage(blind, CARD)).toBe(blind[0]);
		expect(pickTicketmasterImage([image(undefined), image(400, '3_2')], CARD)?.width).toBe(400);
	});

	it('takes the widest without options', () => {
		expect(pickTicketmasterImage([image(305), image(2048), image(640)])?.width).toBe(2048);
	});

	it('skips placeholders with excludeFallback', () => {
		const images = [image(640, '3_2', { fallback: true }), image(305, '16_9')];
		expect(pickTicketmasterImage(images, CARD)?.width).toBe(640);
		expect(pickTicketmasterImage(images, { ...CARD, excludeFallback: true })?.width).toBe(305);
		expect(
			pickTicketmasterImage([image(640, '3_2', { fallback: true })], { excludeFallback: true }),
		).toBeUndefined();
	});
});
