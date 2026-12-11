import type { AppleMusicArtwork } from './types';

export interface AppleMusicArtworkSize {
	/** In device pixels, a finite number >= 1 (rounded up). */
	width: number;
	/** In device pixels, a finite number >= 1 (rounded up). Default: `width`. */
	height?: number | undefined;
	/** Fills `{f}` where a template has it. Default `'jpg'`. */
	format?: 'jpg' | 'png' | 'webp' | undefined;
	/** Fills `{c}`, the crop code, where a template has it: letters and digits. Default
	 *  `'bb'`, the code Apple's own templates carry in that place (the image fitted into the
	 *  box, uncropped). Other codes are not documented by Apple. */
	crop?: string | undefined;
}

const FORMATS: readonly unknown[] = ['jpg', 'png', 'webp'];
const SIZE_FIELDS: readonly string[] = ['width', 'height', 'format', 'crop'];

/** `size` as options: a number is a square; an object must name only the size fields. */
function sizeOptions(size: number | AppleMusicArtworkSize): AppleMusicArtworkSize {
	if (typeof size === 'number') return { width: size };
	if (typeof size !== 'object' || size === null || Array.isArray(size)) {
		throw new TypeError('apple-music: an artwork size is a number or an object with `width`.');
	}
	for (const field of Object.keys(size)) {
		if (!SIZE_FIELDS.includes(field)) {
			throw new TypeError(
				`apple-music: unknown artwork size option \`${field}\`; the options are ${SIZE_FIELDS.join(', ')}.`,
			);
		}
	}
	return size;
}

function pixels(name: string, value: number): string {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
		throw new RangeError(
			`apple-music: artwork ${name} must be a finite number >= 1, got ${String(value)}.`,
		);
	}
	return String(Math.ceil(value));
}

/**
 * Fills an Apple artwork template (`…/{w}x{h}bb.jpg`, some `…/{w}x{h}{c}.{f}`): the
 * placeholders `{w}`, `{h}`, `{c}` and `{f}`. A number is a square. Returns `undefined` for a missing template, so
 * `appleMusicArtworkUrl(resource.attributes.artwork, 300)` chains without a guard.
 *
 * Ask for the size of the slot in device pixels. Nothing is clamped to the artwork's native
 * `width`/`height`: pass those when the original is wanted. A template without placeholders is
 * returned unchanged. A size below 1 or not finite is a `RangeError`; an unknown option, a
 * `format` other than the three and a `crop` that is not letters and digits a `TypeError`.
 */
export function appleMusicArtworkUrl(
	artwork: AppleMusicArtwork | string | null | undefined,
	size: number | AppleMusicArtworkSize,
): string | undefined {
	const template = typeof artwork === 'string' ? artwork : artwork?.url;
	if (typeof template !== 'string' || template === '') return undefined;
	const options = sizeOptions(size);
	const width = pixels('width', options.width);
	const height = pixels('height', options.height ?? options.width);
	const format = options.format ?? 'jpg';
	if (!FORMATS.includes(format)) {
		throw new TypeError(
			`apple-music: artwork format must be one of ${FORMATS.join(', ')}, got ${JSON.stringify(format)}.`,
		);
	}
	const crop = options.crop ?? 'bb';
	if (typeof crop !== 'string' || !/^[A-Za-z0-9]+$/.test(crop)) {
		throw new TypeError(
			`apple-music: artwork crop must be letters and digits, got ${JSON.stringify(crop)}.`,
		);
	}
	// Every occurrence: a template may name a placeholder more than once.
	return template
		.replace(/\{w\}/g, width)
		.replace(/\{h\}/g, height)
		.replace(/\{c\}/g, crop)
		.replace(/\{f\}/g, format);
}
