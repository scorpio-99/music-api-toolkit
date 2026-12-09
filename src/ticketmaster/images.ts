import type { TicketmasterImage, TicketmasterPickImageOptions } from './model';

function widthOf(image: TicketmasterImage): number {
	return typeof image.width === 'number' && image.width > 0 ? image.width : 0;
}

/**
 * One image for a slot of a known width, in one linear pass.
 *
 * Among the images whose width lies in `[minWidth, maxWidth]`, a preferred ratio outranks any
 * other (in the order given), then the width decides by `prefer`. With nothing in the band
 * (`outOfBand: 'nearest'`, the default): the smallest known width above it, because a larger
 * image scales down without loss; else the widest known width below it, the least upscaling
 * there is; else the first image, when none states a usable width. Ratio and `prefer` play no
 * part outside the band. `outOfBand: 'none'` returns `undefined` instead.
 *
 * Never pick by array position (the first image is routinely a 2048 px asset) and never by
 * an image's name (it does not encode the real pixel size).
 */
export function pickTicketmasterImage(
	images: readonly TicketmasterImage[],
	options?: TicketmasterPickImageOptions,
): TicketmasterImage | undefined {
	const minWidth = options?.minWidth ?? 0;
	const maxWidth = options?.maxWidth ?? Number.POSITIVE_INFINITY;
	const outOfBand = options?.outOfBand ?? 'nearest';
	if (outOfBand !== 'nearest' && outOfBand !== 'none') {
		throw new TypeError(
			`ticketmaster: \`outOfBand\` must be 'nearest' or 'none', got ${JSON.stringify(outOfBand)}.`,
		);
	}
	const smallestFirst = options?.prefer === 'smallest';
	const ratios =
		options?.ratio === undefined
			? []
			: typeof options.ratio === 'string'
				? [options.ratio]
				: options.ratio;

	let first: TicketmasterImage | undefined;
	let best: TicketmasterImage | undefined;
	let bestRank = Number.POSITIVE_INFINITY;
	let bestWidth = 0;
	let smallestAdequate: TicketmasterImage | undefined;
	let widest: TicketmasterImage | undefined;

	for (const image of images) {
		if (options?.excludeFallback === true && image.fallback === true) continue;
		first ??= image;
		const width = widthOf(image);
		if (width === 0) continue;
		if (widest === undefined || width > widthOf(widest)) widest = image;
		if (width < minWidth) continue;
		if (smallestAdequate === undefined || width < widthOf(smallestAdequate)) smallestAdequate = image;
		if (width > maxWidth) continue;

		const index = image.ratio === undefined ? -1 : ratios.indexOf(image.ratio);
		const rank = index === -1 ? ratios.length : index;
		const better =
			rank < bestRank || (rank === bestRank && (smallestFirst ? width < bestWidth : width > bestWidth));
		if (best === undefined || better) {
			best = image;
			bestRank = rank;
			bestWidth = width;
		}
	}
	if (best !== undefined || outOfBand === 'none') return best;
	return smallestAdequate ?? widest ?? first;
}
