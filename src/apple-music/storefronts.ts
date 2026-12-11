import type { AppleMusicReadOptions } from './options';
import { stampList } from './paging';
import { assertStorefront, type Transport } from './transport';
import type { AppleMusicStorefrontResource } from './types';

export interface StorefrontMethods {
	/** `/v1/storefronts/{id}`; `id` defaults to the client's storefront. `null` for a region
	 *  without an Apple Music catalog. Per Apple documentation. */
	getStorefront(
		id?: string,
		options?: Omit<AppleMusicReadOptions, 'storefront'>,
	): Promise<AppleMusicStorefrontResource | null>;
	/** `/v1/storefronts`: every storefront. Check a user's region against it before adopting
	 *  the region as a storefront — an unknown one answers 404 on everything. Per Apple
	 *  documentation. */
	listStorefronts(
		options?: Omit<AppleMusicReadOptions, 'storefront'>,
	): Promise<AppleMusicStorefrontResource[]>;
}

function withoutStorefront(options: AppleMusicReadOptions | undefined): AppleMusicReadOptions | undefined {
	if (options === undefined) return undefined;
	const rest = { ...options };
	delete rest.storefront;
	return rest;
}

// These two routes live under `/v1/storefronts`, not under `/v1/catalog/{storefront}`: their
// answers depend on the language but on no storefront.
export function createStorefrontMethods(transport: Transport): StorefrontMethods {
	async function getStorefront(
		id?: string,
		options?: Omit<AppleMusicReadOptions, 'storefront'>,
	): Promise<AppleMusicStorefrontResource | null> {
		const storefront = id ?? transport.storefrontOf();
		assertStorefront(storefront);
		const envelope = await transport.get({
			root: 'global',
			path: `/storefronts/${storefront}`,
			options: withoutStorefront(options),
			ttlMs: transport.ttl.storefrontsMs,
			expect: 'data',
			miss: 'resource',
		});
		const entries = stampList<AppleMusicStorefrontResource>(
			(envelope as { data?: unknown } | null)?.data,
			'storefronts',
			transport.logger,
		);
		return entries[0] ?? null;
	}

	async function listStorefronts(
		options?: Omit<AppleMusicReadOptions, 'storefront'>,
	): Promise<AppleMusicStorefrontResource[]> {
		const envelope = await transport.get({
			root: 'global',
			path: '/storefronts',
			options: withoutStorefront(options),
			ttlMs: transport.ttl.storefrontsMs,
			expect: 'data',
			shouldStore: (answer) => {
				const data = (answer as { data?: unknown } | null)?.data;
				return Array.isArray(data) && data.length > 0;
			},
		});
		return stampList<AppleMusicStorefrontResource>(
			(envelope as { data?: unknown } | null)?.data,
			'storefronts',
			transport.logger,
		);
	}

	return { getStorefront, listStorefronts };
}
