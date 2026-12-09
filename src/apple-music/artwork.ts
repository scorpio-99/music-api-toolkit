import type { AppleMusicArtwork } from './types';

export interface AppleMusicArtworkSize {
	width: number;
	/** Default: `width`. */
	height?: number;
	/** Fills `{f}` where a template has it. Default `'jpg'`. */
	format?: 'jpg' | 'png' | 'webp';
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
 * Fills an Apple artwork template (`…/{w}x{h}bb.jpg`, some `…/{w}x{h}bb.{f}`). A number is a
 * square. Returns `undefined` for a missing template, so
 * `artworkUrl(resource.attributes.artwork, 300)` chains without a guard.
 *
 * Ask for the size of the slot in device pixels. Nothing is clamped to the artwork's native
 * `width`/`height`: pass those when the original is wanted. A template without placeholders is
 * returned unchanged.
 */
export function artworkUrl(
	artwork: AppleMusicArtwork | string | null | undefined,
	size: number | AppleMusicArtworkSize,
): string | undefined {
	const template = typeof artwork === 'string' ? artwork : artwork?.url;
	if (typeof template !== 'string' || template === '') return undefined;
	const options = typeof size === 'number' ? { width: size } : size;
	const width = pixels('width', options?.width);
	const height = pixels('height', options.height ?? options.width);
	const format = options.format ?? 'jpg';
	// Every occurrence: a template may name a placeholder more than once.
	return template.replace(/\{w\}/g, width).replace(/\{h\}/g, height).replace(/\{f\}/g, format);
}
