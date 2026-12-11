import { stampedData } from './entries';
import type { AppleMusicReadOptions } from './options';
import type { Transport } from './transport';
import type { AppleMusicStorefrontResource } from './types';
import { assertStorefront } from './validate';

/** The storefront reads of `AppleMusicClient`. */
export interface AppleMusicStorefrontMethods {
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
	): Promise<readonly AppleMusicStorefrontResource[]>;
}

// These two routes live under `/v1/storefronts`, not under `/v1/catalog/{storefront}`: their
// answers depend on the language but on no storefront, and a `global` route reads none.
export function createStorefrontMethods(transport: Transport): AppleMusicStorefrontMethods {
	async function getStorefront(
		id?: string,
		options?: Omit<AppleMusicReadOptions, 'storefront'>,
	): Promise<AppleMusicStorefrontResource | null> {
		const storefront = id ?? transport.storefrontOf();
		assertStorefront(storefront);
		const envelope = await transport.get({
			kind: 'storefronts',
			root: 'global',
			path: `/storefronts/${storefront}`,
			options,
			ttlMs: transport.ttl.storefrontsMs,
			expect: 'data',
			miss: 'resource',
		});
		return (
			stampedData<AppleMusicStorefrontResource>(envelope, 'storefronts', transport.logger)[0] ?? null
		);
	}

	async function listStorefronts(
		options?: Omit<AppleMusicReadOptions, 'storefront'>,
	): Promise<readonly AppleMusicStorefrontResource[]> {
		const envelope = await transport.get({
			kind: 'storefronts',
			root: 'global',
			path: '/storefronts',
			options,
			ttlMs: transport.ttl.storefrontsMs,
			expect: 'data',
			shouldStore: (answer) => {
				const data = (answer as { data?: unknown } | null)?.data;
				return Array.isArray(data) && data.length > 0;
			},
		});
		return stampedData<AppleMusicStorefrontResource>(envelope, 'storefronts', transport.logger);
	}

	return { getStorefront, listStorefronts };
}
