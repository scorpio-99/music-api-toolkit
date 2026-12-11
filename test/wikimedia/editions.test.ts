import { describe, expect, it } from 'vitest';
import { editionOfSiteId, isEditionCode, siteIdOfEdition } from '../../src/wikimedia/internal';
import { wikipediaEditionLanguage, wikipediaEditionSubdomain } from '../../src/wikimedia/index';

describe('the Wikipedia edition table', () => {
	it('lives in wikimedia, the lowest module its readers share', () => {
		expect(wikipediaEditionSubdomain('be-x-old')).toBe('be-tarask');
		expect(wikipediaEditionLanguage('zh-min-nan')).toBe('nan');
		expect(siteIdOfEdition('nb')).toBe('nowiki');
		expect(editionOfSiteId('be_x_oldwiki')).toBe('be-tarask');
	});

	it('isEditionCode is the one check of an edition code', () => {
		for (const code of ['en', 'zh-min-nan', 'be-x-old', 'a1']) expect(isEditionCode(code)).toBe(true);
		for (const code of ['', 'EN', 'en_', 'en--x', '1en', 'x'.repeat(21), 7, null]) {
			expect(isEditionCode(code)).toBe(false);
		}
	});
});
