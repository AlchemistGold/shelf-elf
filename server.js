'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { parseDewey, formatDewey, warmth, shelvingNote, CARETAKER_LINES } = require('./lib');
const { DEMO_SHELF, findInDemo } = require('./catalog');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.SHELF_ELF_DATA || path.join(__dirname, 'data');
const MEMORY_FILE = path.join(DATA_DIR, 'memory.json');

// Deepgram runs through the Sprites connector gateway: the key stays on
// Fly's side and never enters this Sprite. The gateway base URL and grant
// are supplied by the connector setup at deploy time. Until they are set,
// voice endpoints answer 501 and the client falls back to browser speech.
const DEEPGRAM_GATEWAY = process.env.DEEPGRAM_GATEWAY_URL || '';

function loadMemory() {
  try {
    return JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  } catch {
    return { hunts: [], mode: 'annex', voice: true, tbr: [] };
  }
}

function saveMemory(memory) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(memory, null, 2));
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function resolveTitle(title) {
  const demo = findInDemo(title);
  if (demo) {
    return { found: true, source: 'demo-shelf', ...demo, deweyLabel: formatDewey(demo.dewey) };
  }
  const url =
    'https://openlibrary.org/search.json?limit=5&fields=title,author_name,ddc,first_publish_year&title=' +
    encodeURIComponent(title);
  const response = await fetch(url, { headers: { 'user-agent': 'ShelfElf/0.1 (Hack-mas entry)' } });
  if (!response.ok) throw new Error(`Open Library answered ${response.status}`);
  const data = await response.json();
  const docs = Array.isArray(data.docs) ? data.docs : [];
  for (const doc of docs) {
    const dewey = parseDewey(Array.isArray(doc.ddc) ? doc.ddc[0] : doc.ddc);
    if (dewey != null) {
      return {
        found: true,
        source: 'open-library',
        title: doc.title,
        author: Array.isArray(doc.author_name) ? doc.author_name[0] : null,
        dewey,
        deweyLabel: formatDewey(dewey),
      };
    }
  }
  return { found: false, source: 'open-library', title, candidates: docs.map((d) => d.title).slice(0, 3) };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (req.method === 'GET' && url.pathname === '/api/demo-shelf') {
      return sendJson(res, 200, { books: DEMO_SHELF });
    }
    if (req.method === 'GET' && url.pathname === '/api/memory') {
      return sendJson(res, 200, loadMemory());
    }
    if (req.method === 'POST' && url.pathname === '/api/resolve') {
      const { title } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!title || !String(title).trim()) return sendJson(res, 400, { error: 'title is required' });
      const result = await resolveTitle(String(title).trim());
      const line = result.found
        ? CARETAKER_LINES.resolved(result.title, result.deweyLabel)
        : CARETAKER_LINES.unresolved(result.title);
      return sendJson(res, 200, { ...result, note: result.found ? shelvingNote(result.dewey) : null, line });
    }
    if (req.method === 'POST' && url.pathname === '/api/hunt') {
      const { target, here } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const targetDewey = parseDewey(target);
      const hereDewey = parseDewey(here);
      if (targetDewey == null || hereDewey == null) {
        return sendJson(res, 400, { error: 'target and here must be Dewey numbers' });
      }
      const result = warmth(targetDewey, hereDewey);
      const line = `${CARETAKER_LINES.hunt[result.band]} ${CARETAKER_LINES.direction[result.direction]}`;
      return sendJson(res, 200, { ...result, line });
    }
    if (req.method === 'POST' && url.pathname === '/api/memory/hunt') {
      const hunt = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const memory = loadMemory();
      memory.hunts.push({ ...hunt, at: new Date().toISOString() });
      saveMemory(memory);
      return sendJson(res, 200, { ok: true, hunts: memory.hunts.length });
    }
    if (req.method === 'POST' && (url.pathname === '/api/speak' || url.pathname === '/api/listen')) {
      if (!DEEPGRAM_GATEWAY) {
        return sendJson(res, 501, {
          error: 'Deepgram connector not configured on this Sprite yet; client falls back to browser speech.',
        });
      }
      // Connector gateway wiring is completed at Sprite setup, when the
      // gateway address and grant exist. The key never enters this process.
      return sendJson(res, 501, { error: 'Deepgram gateway wiring pending connector setup.' });
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (error) {
    return sendJson(res, 500, { error: String(error && error.message ? error.message : error) });
  }
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Shelf Elf listening on ${PORT}`);
  });
}

module.exports = { server, resolveTitle };
