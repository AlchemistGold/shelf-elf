'use strict';

const speakCache = new Map(); // repeated caretaker lines speak instantly
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { parseDewey, formatDewey, warmth, shelvingNote, parseScanText, CARETAKER_LINES } = require('./lib');
const { DEMO_SHELF, findInDemo } = require('./catalog');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.SHELF_ELF_DATA || path.join(__dirname, 'data');
const MEMORY_FILE = path.join(DATA_DIR, 'memory.json');

// Deepgram runs through the Sprites connector gateway: the key stays on
// Fly's side and never enters this Sprite. On Sprites 2 the gateway lives
// at sprite.internal; the server discovers the Deepgram connection's
// gateway_base_url from the gateway list at runtime, so no connection ID
// is hardcoded. DEEPGRAM_GATEWAY_URL overrides discovery (used in tests).
// Off-Sprite the list is unreachable and voice endpoints answer 501, so
// the client falls back to browser speech.
const GATEWAY_LIST_URL = process.env.SPRITES_GATEWAY_LIST_URL || 'http://sprite.internal/v1/gateway/list';
const DEEPGRAM_GATEWAY_OVERRIDE = process.env.DEEPGRAM_GATEWAY_URL || '';
const TTS_MODEL = process.env.SHELF_ELF_TTS_MODEL || 'aura-2-draco-en';
const STT_MODEL = process.env.SHELF_ELF_STT_MODEL || 'nova-3';
const gatewayCache = {};
async function connectorGateway(provider, override) {
  if (override) return override.replace(/\/$/, '');
  if (gatewayCache[provider]) return gatewayCache[provider];
  const response = await fetch(GATEWAY_LIST_URL);
  if (!response.ok) throw new Error(`gateway list answered ${response.status}`);
  const data = await response.json();
  const connections = Array.isArray(data.connections) ? data.connections : [];
  const conn = connections.find((c) => c.provider === provider && c.gateway_base_url);
  if (!conn) throw new Error(`no ${provider} connector is granted to this Sprite`);
  gatewayCache[provider] = String(conn.gateway_base_url).replace(/\/$/, '');
  return gatewayCache[provider];
}
const deepgramGateway = () => connectorGateway('deepgram', DEEPGRAM_GATEWAY_OVERRIDE);

// Pinecone is the elf's semantic memory, also through the connector
// gateway: hunted books are embedded with Pinecone's hosted model and
// stored in one index, so "something like that" recalls by meaning.
// PINECONE_GATEWAY_URL overrides discovery (used in tests).
const PINECONE_GATEWAY_OVERRIDE = process.env.PINECONE_GATEWAY_URL || '';
const PINECONE_INDEX = process.env.SHELF_ELF_PINECONE_INDEX || 'shelf-elf-hunts';
const EMBED_MODEL = 'multilingual-e5-large'; // 1024 dimensions
let pineconeReady = null;

async function pinecone(pathname, options = {}) {
  const gateway = await connectorGateway('pinecone', PINECONE_GATEWAY_OVERRIDE);
  const response = await fetch(`${gateway}${pathname}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  return response;
}
async function embed(texts, inputType) {
  const response = await pinecone('/embed', {
    method: 'POST',
    body: JSON.stringify({
      model: EMBED_MODEL,
      inputs: texts.map((text) => ({ text })),
      parameters: { input_type: inputType, truncate: 'END' },
    }),
  });
  if (!response.ok) throw new Error(`Pinecone embed answered ${response.status}`);
  const data = await response.json();
  return data.data.map((d) => d.values);
}
async function ensurePineconeIndex() {
  if (!pineconeReady) {
    pineconeReady = (async () => {
      const existing = await pinecone(`/indexes/${PINECONE_INDEX}`);
      if (existing.status === 404) {
        const created = await pinecone('/indexes', {
          method: 'POST',
          body: JSON.stringify({
            name: PINECONE_INDEX, dimension: 1024, metric: 'cosine',
            spec: { serverless: { cloud: 'aws', region: 'us-east-1' } },
          }),
        });
        if (!created.ok && created.status !== 409) {
          throw new Error(`Pinecone index create answered ${created.status}`);
        }
      } else if (!existing.ok) {
        throw new Error(`Pinecone index check answered ${existing.status}`);
      }
      // Seed the demo shelf once so recall has something to remember.
      const memory = loadMemory();
      if (!memory.pineconeSeeded) {
        const texts = DEMO_SHELF.map((b) => `${b.title} by ${b.author}, Dewey ${b.dewey}`);
        const vectors = await embed(texts, 'passage');
        await pinecone(`/indexes/${PINECONE_INDEX}/vectors/upsert`, {
          method: 'POST',
          body: JSON.stringify({
            vectors: DEMO_SHELF.map((b, i) => ({
              id: `demo-${b.dewey}`, values: vectors[i],
              metadata: { title: b.title, author: b.author, dewey: b.dewey, source: 'demo shelf' },
            })),
          }),
        });
        memory.pineconeSeeded = true;
        saveMemory(memory);
      }
    })().catch((err) => { pineconeReady = null; throw err; });
  }
  return pineconeReady;
}
async function rememberHunt(hunt) {
  await ensurePineconeIndex();
  const text = `${hunt.title || 'unknown title'}${hunt.author ? ` by ${hunt.author}` : ''}, Dewey ${hunt.dewey}`;
  const [values] = await embed([text], 'passage');
  const response = await pinecone(`/indexes/${PINECONE_INDEX}/vectors/upsert`, {
    method: 'POST',
    body: JSON.stringify({
      vectors: [{
        id: `hunt-${Date.now()}`, values,
        metadata: { title: String(hunt.title || ''), dewey: Number(hunt.dewey) || 0, source: 'hunt' },
      }],
    }),
  });
  if (!response.ok) throw new Error(`Pinecone upsert answered ${response.status}`);
}
async function recallSimilar(text, topK = 3) {
  await ensurePineconeIndex();
  const [values] = await embed([text], 'query');
  const response = await pinecone(`/indexes/${PINECONE_INDEX}/query`, {
    method: 'POST',
    body: JSON.stringify({ vector: values, topK, includeMetadata: true }),
  });
  if (!response.ok) throw new Error(`Pinecone query answered ${response.status}`);
  const data = await response.json();
  return (data.matches || []).map((m) => ({
    title: m.metadata?.title || '', author: m.metadata?.author || '',
    dewey: m.metadata?.dewey ?? null, source: m.metadata?.source || '',
    score: Math.round((m.score || 0) * 100) / 100,
  }));
}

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

const coverCache = new Map();
function coverUrl(doc) {
  if (doc && doc.cover_i) return `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`;
  const isbn = doc && Array.isArray(doc.isbn) ? doc.isbn[0] : null;
  return isbn ? `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg` : null;
}
async function fetchCover(title) {
  if (coverCache.has(title)) return coverCache.get(title);
  let cover = null;
  try {
    const url = 'https://openlibrary.org/search.json?limit=3&fields=title,cover_i,isbn&title=' +
      encodeURIComponent(title);
    const response = await fetch(url, { headers: { 'user-agent': 'ShelfElf/0.1 (Hack-mas entry)' } });
    if (response.ok) {
      const data = await response.json();
      for (const doc of data.docs || []) { cover = coverUrl(doc); if (cover) break; }
    }
  } catch { /* the door stays wooden */ }
  coverCache.set(title, cover);
  return cover;
}
async function resolveTitle(title) {
  const demo = findInDemo(title);
  if (demo) {
    return { found: true, source: 'demo-shelf', ...demo, deweyLabel: formatDewey(demo.dewey), cover: await fetchCover(demo.title) };
  }
  const url =
    'https://openlibrary.org/search.json?limit=5&fields=title,author_name,ddc,first_publish_year,cover_i,isbn&title=' +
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
        cover: coverUrl(doc),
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
    if (req.method === 'POST' && url.pathname === '/api/scan') {
      const { text } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      return sendJson(res, 200, { candidates: parseScanText(text) });
    }
    if (req.method === 'POST' && url.pathname === '/api/memory/hunt') {
      const hunt = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const memory = loadMemory();
      memory.hunts.push({ ...hunt, at: new Date().toISOString() });
      saveMemory(memory);
      let remembered = false;
      try { await rememberHunt(hunt); remembered = true; } catch { /* local memory still holds it */ }
      return sendJson(res, 200, { ok: true, hunts: memory.hunts.length, remembered });
    }
    if (req.method === 'POST' && url.pathname === '/api/recall') {
      const { text } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!text || !String(text).trim()) return sendJson(res, 400, { error: 'text is required' });
      try {
        const matches = await recallSimilar(String(text).trim());
        const best = matches[0];
        const line = best
          ? `From memory, the closest thing to that is ${best.title}${best.author ? ` by ${best.author}` : ''}, shelved at ${best.dewey}. ${best.source === 'hunt' ? 'You hunted it yourself. I remember everything, unfortunately.' : 'It lives on my demo shelf.'}`
          : 'My memory is empty. Hunt something first, then ask.';
        return sendJson(res, 200, { matches, line });
      } catch (err) {
        return sendJson(res, 501, { error: `Pinecone memory unreachable: ${err.message}` });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/speak') {
      const { text } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!text || !String(text).trim()) return sendJson(res, 400, { error: 'text is required' });
      const line = String(text).slice(0, 1000);
      const cached = speakCache.get(line);
      if (cached) {
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': cached.length, 'x-shelf-elf-cache': 'hit' });
        return res.end(cached);
      }
      let gateway;
      try {
        gateway = await deepgramGateway();
      } catch {
        return sendJson(res, 501, { error: 'Deepgram connector unreachable; client falls back to browser speech.' });
      }
      const response = await fetch(`${gateway}/v1/speak?model=${encodeURIComponent(TTS_MODEL)}&encoding=mp3`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: line }),
      });
      if (!response.ok) return sendJson(res, 502, { error: `Deepgram speak answered ${response.status}` });
      const audio = Buffer.from(await response.arrayBuffer());
      if (speakCache.size >= 200) speakCache.delete(speakCache.keys().next().value);
      speakCache.set(line, audio);
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': audio.length });
      return res.end(audio);
    }
    if (req.method === 'POST' && url.pathname === '/api/listen') {
      const audio = await readBody(req);
      if (!audio.length) return sendJson(res, 400, { error: 'audio body is required' });
      let gateway;
      try {
        gateway = await deepgramGateway();
      } catch {
        return sendJson(res, 501, { error: 'Deepgram connector unreachable; client falls back to browser speech.' });
      }
      const response = await fetch(
        `${gateway}/v1/listen?model=${encodeURIComponent(STT_MODEL)}&smart_format=true&punctuate=true`,
        {
          method: 'POST',
          headers: { 'content-type': req.headers['content-type'] || 'audio/webm' },
          body: audio,
        }
      );
      if (!response.ok) return sendJson(res, 502, { error: `Deepgram listen answered ${response.status}` });
      const data = await response.json();
      const transcript =
        data?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
      return sendJson(res, 200, { transcript });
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
