'use strict';

// Demo shelf: real books, real Dewey classes, so the full hunt loop runs
// anywhere — judges are not standing in a library. Dewey values are the
// standard classes for these works; a given library's exact cutter number
// will differ, which the elf says out loud.
const DEMO_SHELF = [
  { title: 'A Brief History of Time', author: 'Stephen Hawking', dewey: 523.1 },
  { title: 'The Origin of Species', author: 'Charles Darwin', dewey: 576.8 },
  { title: 'Sapiens', author: 'Yuval Noah Harari', dewey: 909 },
  { title: 'The Diary of a Young Girl', author: 'Anne Frank', dewey: 940.5318 },
  { title: 'Meditations', author: 'Marcus Aurelius', dewey: 188 },
  { title: 'The Art of War', author: 'Sun Tzu', dewey: 355.02 },
  { title: 'Pride and Prejudice', author: 'Jane Austen', dewey: 823.7 },
  { title: 'Frankenstein', author: 'Mary Shelley', dewey: 823.7 },
  { title: 'A Christmas Carol', author: 'Charles Dickens', dewey: 823.8 },
  { title: 'The Hobbit', author: 'J. R. R. Tolkien', dewey: 823.912 },
  { title: 'Dune', author: 'Frank Herbert', dewey: 813.54 },
  { title: 'Babel', author: 'R. F. Kuang', dewey: 813.6 },
];

function findInDemo(title) {
  const needle = String(title || '').trim().toLowerCase();
  if (!needle) return null;
  return (
    DEMO_SHELF.find((b) => b.title.toLowerCase() === needle) ||
    DEMO_SHELF.find((b) => b.title.toLowerCase().includes(needle)) ||
    null
  );
}

module.exports = { DEMO_SHELF, findInDemo };
