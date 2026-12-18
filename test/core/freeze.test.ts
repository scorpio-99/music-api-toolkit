import { describe, expect, it } from 'vitest';
import { deepFreeze } from '../../src/core/index';

describe('deepFreeze', () => {
	it('freezes plain objects and arrays all the way down and returns the value itself', () => {
		const value = { list: [{ id: 'a', tags: ['x'] }], nested: { deep: { n: 1 } }, empty: null };
		expect(deepFreeze(value)).toBe(value);
		for (const part of [
			value,
			value.list,
			value.list[0],
			value.list[0]?.tags,
			value.nested,
			value.nested.deep,
		]) {
			expect(Object.isFrozen(part)).toBe(true);
		}
		expect(() => {
			value.nested.deep.n = 2;
		}).toThrow(TypeError);
		expect(() => {
			value.list.push({ id: 'b', tags: [] });
		}).toThrow(TypeError);
	});

	it('passes primitives through', () => {
		for (const value of [null, undefined, 0, 'text', true, 10n]) expect(deepFreeze(value)).toBe(value);
	});

	it('freezes objects without a prototype', () => {
		const value = Object.assign(Object.create(null) as Record<string, unknown>, { inner: { n: 1 } });
		deepFreeze(value);
		expect(Object.isFrozen(value)).toBe(true);
		expect(Object.isFrozen(value.inner)).toBe(true);
	});

	it('leaves class instances, maps and dates, and what they hold, as they are', () => {
		const map = new Map([['k', { n: 1 }]]);
		const date = new Date(0);
		class Box {
			inner = { n: 1 };
		}
		const box = new Box();
		const value = deepFreeze({ map, date, box });
		expect(Object.isFrozen(value)).toBe(true);
		expect(Object.isFrozen(map)).toBe(false);
		expect(Object.isFrozen(date)).toBe(false);
		expect(Object.isFrozen(box)).toBe(false);
		expect(Object.isFrozen(box.inner)).toBe(false);
		map.set('other', { n: 2 });
		expect(map.size).toBe(2);
	});

	it('walks into an object another caller froze only shallowly', () => {
		const inner = { n: 1 };
		const shallow = Object.freeze({ inner });
		deepFreeze({ shallow });
		expect(Object.isFrozen(inner)).toBe(true);
	});

	it('takes a value that holds an already frozen root, and a shared child, without trouble', () => {
		const shared = deepFreeze({ id: 'Q1', titles: { en: 'A' } });
		const record = deepFreeze({ Q1: shared, again: shared });
		expect(record.Q1).toBe(shared);
		expect(Object.isFrozen(record)).toBe(true);
		// A second call on the same root is the same value, frozen.
		expect(deepFreeze(record)).toBe(record);
	});

	it('freezes a value nested 100,000 levels deep down to its innermost object', () => {
		const innermost: Record<string, unknown> = {};
		let value: Record<string, unknown> = innermost;
		for (let level = 0; level < 100_000; level++) value = { child: value };
		deepFreeze(value);
		expect(Object.isFrozen(value)).toBe(true);
		expect(Object.isFrozen(innermost)).toBe(true);
	});

	it('ends on a value that holds itself, frozen', () => {
		const inner: Record<string, unknown> = { n: 1 };
		const value = { inner, list: [inner] };
		inner.outer = value;
		expect(deepFreeze(value)).toBe(value);
		for (const part of [value, value.inner, value.list]) expect(Object.isFrozen(part)).toBe(true);
	});
});
