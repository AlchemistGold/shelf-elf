'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseDewey, formatDewey, warmth, shelvingNote, parseScanText } = require('../lib');
const { findInDemo } = require('../catalog');

test('parseDewey handles Open Library segmentation slashes', () => {
  assert.strictEqual(parseDewey('813/.4'), 813.4);
  assert.strictEqual(parseDewey('025.4/31'), 25.431);
  assert.strictEqual(parseDewey('910.9163'), 910.9163);
  assert.strictEqual(parseDewey('FIC'), null);
  assert.strictEqual(parseDewey(null), null);
});

test('formatDewey pads to shelf-label shape', () => {
  assert.strictEqual(formatDewey(909), '909.0');
  assert.strictEqual(formatDewey(25.431), '025.431');
});

test('warmth bands and direction', () => {
  assert.strictEqual(warmth(813.54, 813.54).band, 'FOUND');
  assert.strictEqual(warmth(813.54, 813.535).band, 'BLAZING');
  assert.strictEqual(warmth(813.54, 813.0).band, 'TOASTY');
  assert.strictEqual(warmth(813.54, 800).band, 'CHILLY');
  assert.strictEqual(warmth(813.54, 100).band, 'FREEZING');
  assert.strictEqual(warmth(813.54, 800).direction, 'forward');
  assert.strictEqual(warmth(813.54, 900).direction, 'back');
});

test('fiction shelving note only in the 800s', () => {
  assert.ok(shelvingNote(823.7));
  assert.strictEqual(shelvingNote(523.1), null);
});

test('demo shelf lookup', () => {
  assert.strictEqual(findInDemo('dune').dewey, 813.54);
  assert.strictEqual(findInDemo('A Christmas Carol').author, 'Charles Dickens');
  assert.strictEqual(findInDemo('no such book'), null);
});

test('parseScanText ranks OCR spine-label candidates', () => {
  assert.deepStrictEqual(parseScanText('355.02 SUN'), [355.02]);
  assert.deepStrictEqual(parseScanText('910.9163 2024'), [910.9163]);
  assert.deepStrictEqual(parseScanText('813,54'), [813.54]);
  assert.deepStrictEqual(parseScanText('523'), [523]);
  assert.deepStrictEqual(parseScanText('no numbers here'), []);
});
