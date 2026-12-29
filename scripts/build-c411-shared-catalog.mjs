import fs from 'node:fs/promises';
import path from 'node:path';

const C411_API_KEY = process.env.C411_API_KEY?.trim();
const TMDB_API_KEY = process.env.TMDB_API_KEY?.trim();
if (!C411_API_KEY || !TMDB_API_KEY) {
  throw new Error('Secrets manquants : configurez C411_API_KEY et TMDB_API_KEY dans GitHub Actions.');
}

const ROOT = process.cwd();
const OUT = path.join(ROOT, 'catalog');
const C411_ENDPOINT = 'https://c411.org/api/torznab';
const TMDB_ENDPOINT = 'https://api.themoviedb.org/3';
const PAGE_SIZE = 100;
const envInt = (name, fallback, min = 0, max = 1_000_000) => {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
};

// C411 autorise environ 15 requêtes/minute ; 4,5 s entre appels reste sous cette limite.
// Jusqu’à 50 pages sont traitées par catégorie et par cycle ; le curseur reprend si nécessaire.
const PAGES_PER_KIND = envInt('C411_INDEX_PAGES', 50, 1, 50);
const C411_MIN_INTERVAL_MS = envInt('C411_MIN_INTERVAL_MS', 4_500, 4_100, 300_000);
const C411_MAX_429_RETRIES = envInt('C411_MAX_429_RETRIES', 2, 0, 4);
const C411_RETRY_BASE_MS = envInt('C411_RETRY_BASE_MS', 120_000, 10_000, 600_000);
const C411_MAX_RETRY_WAIT_MS = envInt('C411_MAX_RETRY_WAIT_MS', 300_000, 10_000, 900_000);
const MAX_TMDB_LOOKUPS = envInt('TMDB_INDEX_LIMIT', 2500, 1, 2500);
// L'ancien index a déjà traité la première page (offset 0) : démarrer à 100 évite de la relire.
const INITIAL_OFFSET = envInt('C411_INITIAL_OFFSET', PAGE_SIZE, 0, 1_000_000);
const MAX_CATALOG_ITEMS = 5_000;
const INDEXER_STATE_FILE = path.join(OUT, 'indexer-state.json');
let lastC411Request = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const decodeXml = value => String(value || '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
const norm = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

class C411RateLimitError extends Error {
  constructor(message, retryAfterMs) {
    super(message);
    this.name = 'C411RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMs(response, attempt) {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(1_000, seconds * 1_000);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(1_000, date - Date.now());
  }
  const reset = response.headers.get('x-ratelimit-reset') || response.headers.get('ratelimit-reset');
  if (reset) {
    const numeric = Number(reset);
    if (Number.isFinite(numeric)) {
      const resetAt = numeric > 10_000_000_000 ? numeric : numeric * 1_000;
      return Math.max(1_000, resetAt - Date.now());
    }
  }
  return C411_RETRY_BASE_MS * (2 ** attempt);
}

function attr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i');
  return decodeXml(tag.match(re)?.[2] || '');
}

function parseTorznab(xml) {
  const rows = [];
  for (const block of xml.match(/<item\b[\s\S]*?<\/item>/gi) || []) {
    const title = decodeXml(block.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i)?.[1]?.replace(/<!\[CDATA\[|\]\]>/g, '').trim());
    if (!title) continue;
    const attributes = {};
    for (const tag of block.match(/<(?:[\w.-]+:)?attr\b[^>]*>/gi) || []) {
      const name = attr(tag, 'name').toLowerCase();
      const value = attr(tag, 'value');
      if (name && value) attributes[name] = value;
    }
    rows.push({
      title,
      tmdbId: Number(attributes.tmdbid || attributes.tmdb_id || 0) || 0,
      seeders: Number(attributes.seeders || 0) || 0,
      peers: Number(attributes.peers || 0) || 0,
    });
  }
  // Torznab expose généralement le total sous <newznab:response total="..." />.
  // Certaines passerelles renvoient aussi OpenSearch totalResults. On accepte les deux.
  const responseTag = xml.match(/<(?:[\w.-]+:)?response\b[^>]*>/i)?.[0] || '';
  const responseTotal = Number(attr(responseTag, 'total'));
  const totalNode = Number(xml.match(/<(?:[\w.-]+:)?totalResults[^>]*>(\d+)<\//i)?.[1] || 0);
  const total = Number.isFinite(responseTotal) && responseTotal > 0 ? responseTotal : totalNode;
  return { rows, total: Number.isFinite(total) ? total : 0 };
}

function parseRelease(title, kind) {
  const text = title.replace(/[._()[\]-]+/g, ' ');
  const yearMatch = [...text.matchAll(/\b(?:19|20)\d{2}\b/g)].filter(m => m.index > 0).pop();
  const year = Number(yearMatch?.[0] || 0);
  let prefix = yearMatch ? text.slice(0, yearMatch.index) : text;
  prefix = prefix.split(/\s(?:S\d{1,2}(?:E\d+)?|\d{1,2}x\d{1,2}|saison|season|int[eé]grale|integrale|complete|multi|vff|vfq|vfi|vf2?|truefrench|french|vostfr|2160p|1080p|720p|480p|web(?:rip|-dl)?|bluray|hdtv|bdrip|x26[45]|h26[45])\b/i)[0];
  const name = prefix.trim();
  const lower = text.toLowerCase();
  const french = /\b(vf|vff|vfq|vfi|vf2|french|truefrench|multi|vostfr|vostf|subfrench)\b/.test(lower);
  const english = /\b(eng|english)\b/.test(lower);
  const other = /\b(german|italian|spanish|castellano|hindi|russian|korean|japanese)\b/.test(lower);
  const isSeasonPack = kind === 'shows' && /\b(saison|season|integrale|intégrale|complete|complet|S\d{1,2})\b/i.test(text);
  return { name, normalized: norm(name), year, french, english, other, isSeasonPack };
}

async function fetchC411(kind, offset) {
  for (let attempt = 0; ; attempt++) {
    const wait = C411_MIN_INTERVAL_MS - (Date.now() - lastC411Request);
    if (wait > 0) {
      console.log(`[C411] pause de ${Math.ceil(wait / 1_000)} s avant la requête suivante.`);
      await sleep(wait);
    }
    const url = new URL(C411_ENDPOINT);
    url.searchParams.set('apikey', C411_API_KEY);
    url.searchParams.set('t', kind === 'movies' ? 'movie' : 'tvsearch');
    url.searchParams.set('cat', kind === 'movies' ? '2000' : '5000');
    url.searchParams.set('limit', String(PAGE_SIZE));
    url.searchParams.set('offset', String(offset));
    lastC411Request = Date.now();
    const response = await fetch(url, {
      headers: { Accept: 'application/xml, text/xml;q=0.9' },
      signal: AbortSignal.timeout(35_000),
    });
    if (response.status === 401 || response.status === 403) throw new Error('C411 refuse la clé API (401/403).');
    if (response.status === 429) {
      const delay = retryAfterMs(response, attempt);
      const message = `C411 HTTP 429 (${kind}, offset ${offset}).`;
      if (attempt >= C411_MAX_429_RETRIES || delay > C411_MAX_RETRY_WAIT_MS) {
        throw new C411RateLimitError(`${message} Retry-After=${Math.ceil(delay / 1_000)} s ; ce cycle est mis en pause pour ne pas aggraver la limitation.`, delay);
      }
      console.warn(`[C411] ${message} nouvelle tentative dans ${Math.ceil(delay / 1_000)} s (${attempt + 1}/${C411_MAX_429_RETRIES}).`);
      await sleep(delay);
      continue;
    }
    if (!response.ok) throw new Error(`C411 HTTP ${response.status}.`);
    const xml = await response.text();
    if (!xml.trim().startsWith('<')) throw new Error('Réponse C411 non XML.');
    return parseTorznab(xml);
  }
}

async function tmdbRequest(pathname, params = {}, attempt = 0) {
  const url = new URL(`${TMDB_ENDPOINT}/${pathname}`);
  url.searchParams.set('api_key', TMDB_API_KEY);
  url.searchParams.set('language', 'fr-FR');
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  const response = await fetch(url, { signal: AbortSignal.timeout(25_000) });
  if (response.status === 429 && attempt < 5) {
    const delay = retryAfterMs(response, attempt);
    await sleep(Math.min(60_000, delay));
    return tmdbRequest(pathname, params, attempt + 1);
  }
  if (!response.ok) throw new Error(`TMDB HTTP ${response.status}.`);
  return response.json();
}

function chooseResult(results, parsed) {
  const wanted = parsed.normalized;
  if (!wanted) return null;
  const getTitle = item => norm(item.title || item.name || item.original_title || item.original_name);
  const exact = results.find(item => getTitle(item) === wanted);
  if (exact) return exact;
  const close = results.find(item => {
    const title = getTitle(item);
    return title && (title.includes(wanted) || wanted.includes(title));
  });
  if (close) return close;
  return results.length === 1 ? results[0] : null;
}

async function resolveTmdb(kind, release) {
  const parsed = parseRelease(release.title, kind);
  if (!parsed.normalized || parsed.normalized.length < 2) return null;
  const media = kind === 'movies' ? 'movie' : 'tv';
  let result;
  if (release.tmdbId) {
    try { result = await tmdbRequest(`${media}/${release.tmdbId}`); }
    catch { result = null; }
  }
  if (!result) {
    const query = { query: parsed.name };
    if (kind === 'movies' && parsed.year) query.year = parsed.year;
    const data = await tmdbRequest(`search/${media}`, query);
    result = chooseResult(data.results || [], parsed);
  }
  if (!result?.id) return null;
  const language = String(result.original_language || '').toLowerCase();
  const fr = parsed.french || (!parsed.english && !parsed.other && language === 'fr');
  const en = parsed.english || (!parsed.french && !parsed.other && language === 'en');
  // Conserver aussi les titres en VO/autres langues : l'index doit refléter les titres C411,
  // pas uniquement les releases marquées VF/ENG. La langue reste renseignée pour le filtrage UI.
  const other = parsed.other || (!fr && !en);
  return {
    id: Number(result.id),
    ...(kind === 'movies' ? {
      title: result.title || parsed.name,
      original_title: result.original_title || '',
      release_date: result.release_date || '',
    } : {
      name: result.name || parsed.name,
      original_name: result.original_name || '',
      first_air_date: result.first_air_date || '',
    }),
    original_language: language,
    genre_ids: Array.isArray(result.genre_ids) ? result.genre_ids : (result.genres || []).map(g => g.id),
    vote_average: Number(result.vote_average || 0),
    vote_count: Number(result.vote_count || 0),
    popularity: Number(result.popularity || 0),
    poster_path: result.poster_path || null,
    backdrop_path: result.backdrop_path || null,
    overview: String(result.overview || '').slice(0, 300),
    availability: { fr, en, other, originalLanguage: language, seeders: release.seeders, seasonPack: parsed.isSeasonPack },
    lastSeenAt: new Date().toISOString(),
  };
}

async function mapPool(items, limit, fn) {
  const output = [];
  let cursor = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try { output[index] = await fn(items[index]); }
      catch (error) { console.warn(`[catalog] TMDB mapping skipped: ${error?.message || 'error'}`); output[index] = null; }
      await sleep(250);
    }
  });
  await Promise.all(workers);
  return output;
}

async function buildKind(kind, startOffset = 0) {
  const releases = [];
  const seen = new Set();
  let pagesRead = 0;
  let rateLimited = false;
  let nextOffset = startOffset;
  let lastOffsetRead = null;
  let offset = startOffset;
  for (let page = 0; page < PAGES_PER_KIND; page++) {
    let result;
    try {
      result = await fetchC411(kind, offset);
      pagesRead++;
    } catch (error) {
      if (error instanceof C411RateLimitError) {
        rateLimited = true;
        console.warn(`[catalog] ${error.message}`);
        break;
      }
      throw error;
    }
    const rows = result.rows;
    lastOffsetRead = offset;
    // Avancer du nombre réellement reçu, pas de la taille demandée : certains indexeurs
    // plafonnent la réponse à 25/50 éléments même quand limit=100. Si le total est connu,
    // il détermine la fin ; sinon, une page vide termine le parcours proprement.
    const hasMore = rows.length > 0 && (result.total > 0 ? offset + rows.length < result.total : true);
    nextOffset = hasMore ? offset + rows.length : 0;
    for (const row of rows) {
      const parsed = parseRelease(row.title, kind);
      if (!parsed.normalized) continue;
      const key = `${parsed.normalized}|${kind === 'movies' ? parsed.year : ''}`;
      const current = seen.has(key) ? releases.find(r => r.key === key) : null;
      if (current) {
        current.seeders = Math.max(current.seeders, row.seeders);
        current.french ||= parsed.french;
        current.english ||= parsed.english;
      } else {
        seen.add(key);
        releases.push({ ...row, key, seeders: row.seeders, french: parsed.french, english: parsed.english });
      }
    }
    console.log(`[C411] ${kind}: offset ${offset}, page ${page + 1}/${PAGES_PER_KIND}, ${rows.length} publications${result.total ? ` / ${result.total} au total` : ''}, ${releases.length} titres distincts.`);
    if (!hasMore) break;
    offset = nextOffset;
  }
  // Une page de 100 résultats ne nécessite pas plus de 100 correspondances TMDB.
  const candidates = releases.slice(0, MAX_TMDB_LOOKUPS);
  const mapped = await mapPool(candidates, 3, release => resolveTmdb(kind, release));
  const byId = new Map();
  for (const item of mapped.filter(Boolean)) {
    const key = String(item.id);
    const previous = byId.get(key);
    if (!previous || Number(item.availability.seeders) > Number(previous.availability.seeders)) byId.set(key, item);
    else {
      previous.availability.fr ||= item.availability.fr;
      previous.availability.en ||= item.availability.en;
      previous.availability.other ||= item.availability.other;
      previous.availability.seeders = Math.max(previous.availability.seeders, item.availability.seeders);
      previous.availability.seasonPack ||= item.availability.seasonPack;
    }
  }
  const items = [...byId.values()].sort((a, b) => String(b.release_date || b.first_air_date || '').localeCompare(String(a.release_date || a.first_air_date || '')) || b.popularity - a.popularity);
  return { items, pagesRead, rateLimited, nextOffset, lastOffsetRead, releasesRead: releases.length };
}

async function readPreviousCatalog() {
  try {
    const raw = await fs.readFile(path.join(OUT, 'availability.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      schema: Number(parsed.schema || 1),
      movies: Array.isArray(parsed.movies) ? parsed.movies : [],
      shows: Array.isArray(parsed.shows) ? parsed.shows : [],
    };
  } catch {
    return { schema: 1, movies: [], shows: [] };
  }
}

async function readIndexerState() {
  try {
    const raw = JSON.parse(await fs.readFile(INDEXER_STATE_FILE, 'utf8'));
    const offset = value => Number.isInteger(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
    return { schema: 1, moviesNextOffset: offset(raw.moviesNextOffset), showsNextOffset: offset(raw.showsNextOffset), updatedAt: raw.updatedAt || null };
  } catch {
    return { schema: 1, moviesNextOffset: INITIAL_OFFSET, showsNextOffset: INITIAL_OFFSET, updatedAt: null };
  }
}

function mergeById(previous, current) {
  const byId = new Map();
  for (const item of previous) if (item?.id) byId.set(String(item.id), item);
  for (const item of current) {
    if (!item?.id) continue;
    const key = String(item.id);
    const old = byId.get(key);
    byId.set(key, old ? {
      ...old,
      ...item,
      availability: { ...(old.availability || {}), ...(item.availability || {}) },
    } : item);
  }
  return [...byId.values()]
    .sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')) || Number(b.popularity || 0) - Number(a.popularity || 0))
    .slice(0, MAX_CATALOG_ITEMS);
}

await fs.mkdir(OUT, { recursive: true });
const previous = await readPreviousCatalog();
const indexerState = await readIndexerState();
console.log(`Construction du catalogue commun C411 (${PAGES_PER_KIND} page(s)/catégorie/cycle, plafond ${PAGES_PER_KIND * PAGE_SIZE} publications/catégorie, arrêt au total C411 ou page vide, curseurs films=${indexerState.moviesNextOffset}, séries=${indexerState.showsNextOffset}, intervalle ${C411_MIN_INTERVAL_MS / 1_000} s)…`);
const movieResult = await buildKind('movies', indexerState.moviesNextOffset);
if (movieResult.pagesRead > 0) indexerState.moviesNextOffset = movieResult.nextOffset;
let showResult = { items: [], pagesRead: 0, rateLimited: false, nextOffset: indexerState.showsNextOffset, releasesRead: 0 };
if (movieResult.rateLimited) {
  console.warn('[catalog] C411 a limité la catégorie films ; les séries sont reportées au prochain cycle.');
} else {
  showResult = await buildKind('shows', indexerState.showsNextOffset);
  if (showResult.pagesRead > 0) indexerState.showsNextOffset = showResult.nextOffset;
}

const movies = mergeById(previous.movies, movieResult.items);
const shows = mergeById(previous.shows, showResult.items);
const pagesRead = movieResult.pagesRead + showResult.pagesRead;
indexerState.updatedAt = new Date().toISOString();
indexerState.lastMovieOffsetRead = movieResult.pagesRead ? movieResult.lastOffsetRead : null;
indexerState.lastShowOffsetRead = showResult.pagesRead ? showResult.lastOffsetRead : null;
await fs.writeFile(INDEXER_STATE_FILE, `${JSON.stringify(indexerState, null, 2)}\n`, 'utf8');
console.log(`[catalog] Pages lues: ${pagesRead}; publications distinctes lues: films=${movieResult.releasesRead}, séries=${showResult.releasesRead}; curseurs suivants: films=${indexerState.moviesNextOffset}, séries=${indexerState.showsNextOffset}.`);
if (pagesRead === 0) {
  console.log('::notice::Aucune page C411 récupérée pendant ce cycle. Le catalogue existant est conservé sans modification.');
  console.log('Réessayez au prochain cycle planifié ; aucune donnée existante n’a été supprimée.');
} else {
  const nextContent = JSON.stringify({ schema: 1, movies, shows });
  const previousContent = JSON.stringify({ schema: 1, movies: previous.movies, shows: previous.shows });
  if (nextContent === previousContent) {
    console.log('Catalogue inchangé après fusion ; le curseur a été avancé, aucun téléchargement côté application ne sera déclenché.');
  } else {
    const generatedAt = new Date().toISOString();
    const version = `${Date.now()}`;
    const catalog = { schema: 1, generatedAt, movies, shows };
    const manifest = {
      schema: 1, version, generatedAt, catalog: 'availability.json',
      movieCount: movies.length, showCount: shows.length,
      indexing: { pagesPerKindPerCycle: PAGES_PER_KIND, pageSize: PAGE_SIZE, moviesNextOffset: indexerState.moviesNextOffset, showsNextOffset: indexerState.showsNextOffset },
    };
    await fs.writeFile(path.join(OUT, 'availability.json'), `${JSON.stringify(catalog)}\n`, 'utf8');
    await fs.writeFile(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`Catalogue mis à jour : ${movies.length} films, ${shows.length} séries (${version}).`);
  }
}
if (movieResult.rateLimited || showResult.rateLimited) {
  console.log('::warning::C411 a limité les requêtes. Les données récupérées sont conservées ; la suite sera traitée au prochain cycle.');
}
