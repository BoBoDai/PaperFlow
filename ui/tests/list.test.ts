import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { reorderList } from '../src/lib/list.ts';

describe('reorderList', () => {
  it('moves an item forward and backward accurately', () => {
    assert.deepEqual(reorderList(['a', 'b', 'c', 'd'], 0, 3), [
      'b',
      'c',
      'a',
      'd',
    ]);
    assert.deepEqual(reorderList(['a', 'b', 'c', 'd'], 3, 1), [
      'a',
      'd',
      'b',
      'c',
    ]);
    assert.deepEqual(reorderList(['a', 'b', 'c'], 0, 3), ['b', 'c', 'a']);
  });

  it('treats same-slot drops and out-of-range indices as no-ops', () => {
    assert.deepEqual(reorderList(['a', 'b', 'c'], 1, 1), ['a', 'b', 'c']);
    assert.deepEqual(reorderList(['a', 'b', 'c'], 1, 2), ['a', 'b', 'c']);
    assert.deepEqual(reorderList(['a', 'b', 'c'], -1, 2), ['a', 'b', 'c']);
    assert.deepEqual(reorderList(['a', 'b', 'c'], 0, 99), ['a', 'b', 'c']);
  });
});
