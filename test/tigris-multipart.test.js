const test = require('node:test');
const assert = require('node:assert/strict');
const { validateListedParts } = require('../storage/tigris-multipart');

test('multipart completion requires contiguous parts with matching ETags and sizes', () => {
  const expected = [
    { PartNumber: 1, ETag: '"one"', Size: 8 * 1024 * 1024 },
    { PartNumber: 2, ETag: '"two"', Size: 17 }
  ];
  assert.equal(validateListedParts(expected, expected), true);
  assert.equal(validateListedParts([expected[1], expected[0]], expected), false);
  assert.equal(validateListedParts([{ ...expected[0], ETag: '"changed"' }, expected[1]], expected), false);
  assert.equal(validateListedParts([{ ...expected[0], Size: 9 }, expected[1]], expected), false);
  assert.equal(validateListedParts([expected[0]], expected), false);
  assert.equal(validateListedParts([], []), false);
});
