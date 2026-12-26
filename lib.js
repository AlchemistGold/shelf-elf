'use strict';

// Shelf-order logic for Shelf Elf. Pure functions, unit-tested.

// Open Library Dewey values arrive like "813/.4", "910.9163", "025.4/31".
// The slash marks an optional segmentation point; the shelf number is the
// digits with the slash removed.
function parseDewey(raw) {
  if (raw == null) return null;
  const cleaned = String(raw).trim().replace(/\//g, '');
  const match = cleaned.match(/^(\d{1,3}(?:\.\d+)?)/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function formatDewey(value) {
  if (value == null) return null;
  const trimmed = value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '.0');
  const [whole, fraction] = trimmed.split('.');
  return `${whole.padStart(3, '0')}.${fraction}`;
}

// Warmth from shelf-order distance. Dewey distance is not physical
// distance, so bands are logarithmic and the words stay honest: they say
// how close in shelf order, not how many steps.
function warmth(target, here) {
  if (target == null || here == null) return null;
  const distance = Math.abs(target - here);
  const direction = here < target ? 'forward' : here > target ? 'back' : 'here';
  let band;
  if (distance === 0) band = 'FOUND';
  else if (distance < 0.01) band = 'BLAZING';
  else if (distance < 1) band = 'TOASTY';
  else if (distance < 25) band = 'CHILLY';
  else band = 'FREEZING';
  return { band, direction, distance };
}

// Fiction in the 800s is shelved by author surname in most public
// libraries, not by Dewey number. The elf must say so rather than send
// someone hunting numbers that are not on the spine.
function shelvingNote(dewey) {
  if (dewey != null && dewey >= 800 && dewey < 900) {
    return 'Many libraries shelve fiction by author surname instead of number. If the spines near you show names, hunt by name; if they show numbers, hunt by number.';
  }
  return null;
}

const CARETAKER_LINES = {
  greeting: 'Shelf Elf. Grumpy Caretaker on duty. State the book, and do try not to touch the artifacts.',
  ask: 'What are we hunting? Speak the title or type it. Slowly. I am old, not deaf.',
  resolved: (title, dewey) =>
    `${title}. Dewey ${dewey}. The door is open; the number is lit. Now read me a spine label near you and we shall see how lost you are.`,
  unresolved: (title) =>
    `No call number on record for ${title}, and I do not invent numbers. Give me the call number from your library catalogue and I will still walk you to it.`,
  hunt: {
    FREEZING: 'Freezing. You are in entirely the wrong neighbourhood.',
    CHILLY: 'Chilly. The right district, the wrong street.',
    TOASTY: 'Toasty. Mind the flying books; they get excited.',
    BLAZING: 'Blazing. It is practically touching your hand. Do not knock anything over.',
    FOUND: 'Found. Excalibur rises, the bells ring, and I shall pretend I am not pleased.',
  },
  direction: {
    forward: 'Numbers climb ahead of you. Keep going.',
    back: 'You have overshot. Numbers fall behind you. Turn around.',
    here: 'That is the number. Look at the shelf, not at me.',
  },
};

module.exports = { parseDewey, formatDewey, warmth, shelvingNote, CARETAKER_LINES };
