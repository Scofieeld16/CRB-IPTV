import fs from 'node:fs/promises';
import path from 'node:path';

const C411_API_KEY = process.env.C411_API_KEY?.trim();
const TMDB_API_KEY = process.env.TMDB_API_KEY?.trim();
if (!C411_API_KEY || !TMDB_API_KEY) {
  throw new Error('Secrets manquants : configurez C411_API_KEY et TMDB_API_KEY dans GitHub Actions.');
}

const ROOT = process.cwd();
const OUT = path.join(ROOT, 'catalog');
const C411_ENDPOINT = 'https://c411.org/api/torrents';
const TMDB_ENDPOINT = 'https://api.themoviedb.org/3';
// C411's native listing currently clamps perPage to 10; use the returned meta.totalPages.
const PAGE_SIZE = 10;
const envInt = (name, fallback, min = 0, max = 1_000_000) => {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
};

// C411's native listing API is paginated in pages of 10. Keep the same conservative
// request spacing as the Torznab integration and resume pages on later hourly runs.
const PAGES_PER_KIND = envInt('C411_PAGES_PER_KIND', 100, 1, 300);
const C411_MIN_INTERVAL_MS = envInt('C411_MIN_INTERVAL_MS', 4_500, 4_100, 300_000);
const C411_MAX_429_RETRIES = envInt('C411_MAX_429_RETRIES', 2, 0, 4);
const C411_RETRY_BASE_MS = envInt('C411_RETRY_BASE_MS', 120_000, 10_000, 600_000);
const C411_MAX_RETRY_WAIT_MS = envInt('C411_MAX_RETRY_WAIT_MS', 300_000, 10_000, 900_000);
const MAX_TMDB_LOOKUPS = envInt('TMDB_INDEX_LIMIT', 2500, 1, 2500);
const INITIAL_PAGE = envInt('C411_INITIAL_PAGE', 1, 1, 1000);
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

function parseNativeListing(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.data)) {
    throw new Error('Réponse C411 native inattendue : tableau data absent.');
  }
  const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
  const rows = payload.data.filter(row => row && typeof row === 'object' && String(row.name || '').trim());
  return {
    rows,
    total: Number(meta.total ?? meta.totalTorrents ?? 0) || 0,
    page: Number(meta.page ?? 0) || 0,
    perPage: Number(meta.perPage ?? PAGE_SIZE) || PAGE_SIZE,
    totalPages: Number(meta.totalPages ?? 0) || 0,
  };
}

function parseRelease(title, kind, sourceLanguages = '') {
  const text = String(title || '').replace(/[._()[\]-]+/g, ' ');
  const yearMatch = [...text.matchAll(/\b(?:19|20)\d{2}\b/g)].filter(m => m.index > 0).pop();
  const year = Number(yearMatch?.[0] || 0);
  let prefix = yearMatch ? text.slice(0, yearMatch.index) : text;
  prefix = prefix.split(/\s(?:S\d{1,2}(?:E\d+)?|\d{1,2}x\d{1,2}|saison|season|int[eé]grale|integrale|complete|multi|vff|vfq|vfi|vf2?|truefrench|french|vostfr|2160p|1080p|720p|480p|web(?:rip|-dl)?|bluray|hdtv|bdrip|x26[45]|h26[45])\b/i)[0];
  const name = prefix.trim();
  const lower = `${text} ${Array.isArray(sourceLanguages) ? sourceLanguages.join(' ') : sourceLanguages}`.toLowerCase();
  const french = /\b(vf|vff|vfq|vfi|vf2|french|truefrench|multi|vostfr|vostf|subfrench)\b/.test(lower);
  const english = /\b(eng|english)\b/.test(lower);
  const other = /\b(german|italian|spanish|castellano|hindi|russian|korean|japanese)\b/.test(lower);
  const isSeasonPack = kind === 'shows' && /\b(saison|season|integrale|intégrale|complete|complet|S\d{1,2})\b/i.test(text);
  return { name, normalized: norm(name), year, french, english, other, isSeasonPack };
}

async function fetchC411(kind, page) {
  for (let attempt = 0; ; attempt++) {
    const wait = C411_MIN_INTERVAL_MS - (Date.now() - lastC411Request);
    if (wait > 0) {
      console.log(`[C411] pause de ${Math.ceil(wait / 1_000)} s avant la requête suivante.`);
      await sleep(wait);
    }
    const url = new URL(C411_ENDPOINT);
    url.searchParams.set('page', String(page));
    url.searchParams.set('perPage', String(PAGE_SIZE));
    url.searchParams.set('viewMode', 'flat');
    url.searchParams.set('category', '1');
    // Native C411 category 1 = Films & Vidéos; child 6 = Film, child 7 = Série TV.
    url.searchParams.set('subcat', kind === 'movies' ? '6' : '7');
    url.searchParams.set('sortBy', 'createdAt');
    url.searchParams.set('sortOrder', 'desc');
    lastC411Request = Date.now();
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${C411_API_KEY}`,
      },
      signal: AbortSignal.timeout(35_000),
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error('C411 refuse la clé API native (401/403). Vérifiez que C411_API_KEY autorise l’accès API Bearer.');
    }
    if (response.status === 429) {
      const delay = retryAfterMs(response, attempt);
      const message = `C411 HTTP 429 (${kind}, page ${page}).`;
      if (attempt >= C411_MAX_429_RETRIES || delay > C411_MAX_RETRY_WAIT_MS) {
        throw new C411RateLimitError(`${message} Retry-After=${Math.ceil(delay / 1_000)} s ; page conservée pour le prochain cycle.`, delay);
      }
      console.warn(`[C411] ${message} nouvelle tentative dans ${Math.ceil(delay / 1_000)} s (${attempt + 1}/${C411_MAX_429_RETRIES}).`);
      await sleep(delay);
      continue;
    }
    if (!response.ok) throw new Error(`C411 API native HTTP ${response.status}.`);
    let payload;
    try { payload = await response.json(); }
    catch { throw new Error('Réponse C411 native non JSON.'); }
    return parseNativeListing(payload);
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
  const parsed = parseRelease(release.title, kind, release.sourceLanguages || '');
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

async function buildKind(kind, startPage = 1) {
  const releases = [];
  const seen = new Set();
  let pagesRead = 0;
  let rateLimited = false;
  let nextPage = startPage;
  let lastPageRead = null;
  let sourceTotal = 0;
  let sourceTotalPages = 0;
  let page = startPage;

  for (let index = 0; index < PAGES_PER_KIND; index++) {
    let result;
    try {
      result = await fetchC411(kind, page);
      pagesRead++;
    } catch (error) {
      if (error instanceof C411RateLimitError) {
        rateLimited = true;
        nextPage = page; // retry the page that was not successfully fetched
        console.warn(`[catalog] ${error.message}`);
        break;
      }
      throw error;
    }

    const rows = result.rows;
    lastPageRead = page;
    sourceTotal = result.total || sourceTotal;
    sourceTotalPages = result.totalPages || sourceTotalPages;

    for (const row of rows) {
      const title = String(row.name || row.title || '').trim();
      if (!title) continue;
      const sourceLanguages = [
        ...(Array.isArray(row.tech?.languages) ? row.tech.languages : []),
        row.language || '',
      ].filter(Boolean).join(' ');
      const parsed = parseRelease(title, kind, sourceLanguages);
      if (!parsed.normalized) continue;
      const key = `${parsed.normalized}|${kind === 'movies' ? parsed.year : ''}`;
      const current = seen.has(key) ? releases.find(r => r.key === key) : null;
      const seeders = Number(row.seeders || 0) || 0;
      if (current) {
        current.seeders = Math.max(current.seeders, seeders);
        current.french ||= parsed.french;
        current.english ||= parsed.english;
        current.other ||= parsed.other;
        current.sourceLanguages = `${current.sourceLanguages || ''} ${sourceLanguages}`.trim();
      } else {
        seen.add(key);
        releases.push({
          title,
          tmdbId: Number(row.tmdbId || row.tmdb_id || row.externalIds?.tmdbId || 0) || 0,
          seeders,
          peers: Number(row.leechers || row.peers || 0) || 0,
          sourceLanguages,
          key,
          french: parsed.french,
          english: parsed.english,
          other: parsed.other,
        });
      }
    }

    const effectiveTotalPages = sourceTotalPages || 0;
    const hasMore = rows.length > 0 && (effectiveTotalPages > 0 ? page < effectiveTotalPages : rows.length >= PAGE_SIZE);
    nextPage = hasMore ? page + 1 : 1;
    console.log(`[C411] ${kind}: page ${page}${effectiveTotalPages ? `/${effectiveTotalPages}` : ''}, ${rows.length} torrents${sourceTotal ? ` / ${sourceTotal} au total` : ''}, ${releases.length} titres distincts.`);
    if (!hasMore) break;
    page = nextPage;
  }

  const candidates = releases.slice(0, MAX_TMDB_LOOKUPS);
  console.log(`[TMDB] ${kind}: résolution de ${candidates.length}/${releases.length} titres distincts.`);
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
  return { items, pagesRead, rateLimited, nextPage, lastPageRead, releasesRead: releases.length, sourceTotal, sourceTotalPages };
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
    const page = value => Number.isInteger(Number(value)) && Number(value) >= 1 ? Math.min(1000, Number(value)) : INITIAL_PAGE;
    return {
      schema: 2,
      source: 'c411-native-json',
      moviesNextPage: page(raw.moviesNextPage),
      showsNextPage: page(raw.showsNextPage),
      moviesTotal: Number(raw.moviesTotal || 0),
      showsTotal: Number(raw.showsTotal || 0),
      updatedAt: raw.updatedAt || null,
    };
  } catch {
    return { schema: 2, source: 'c411-native-json', moviesNextPage: INITIAL_PAGE, showsNextPage: INITIAL_PAGE, moviesTotal: 0, showsTotal: 0, updatedAt: null };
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
console.log(`Construction du catalogue C411 via API JSON native (films subcat=6, séries subcat=7 ; ${PAGES_PER_KIND} pages/catégorie/cycle, ${PAGE_SIZE} torrents/page, curseurs films=${indexerState.moviesNextPage}, séries=${indexerState.showsNextPage}, intervalle ${C411_MIN_INTERVAL_MS / 1_000} s)…`);

const movieResult = await buildKind('movies', indexerState.moviesNextPage);
if (movieResult.pagesRead > 0) {
  indexerState.moviesNextPage = movieResult.nextPage;
  indexerState.moviesTotal = movieResult.sourceTotal || indexerState.moviesTotal;
}

let showResult = { items: [], pagesRead: 0, rateLimited: false, nextPage: indexerState.showsNextPage, lastPageRead: null, releasesRead: 0, sourceTotal: indexerState.showsTotal, sourceTotalPages: 0 };
if (movieResult.rateLimited) {
  console.warn('[catalog] C411 a limité les films ; les séries sont reportées au prochain cycle.');
} else {
  showResult = await buildKind('shows', indexerState.showsNextPage);
  if (showResult.pagesRead > 0) {
    indexerState.showsNextPage = showResult.nextPage;
    indexerState.showsTotal = showResult.sourceTotal || indexerState.showsTotal;
  }
}

const movies = mergeById(previous.movies, movieResult.items);
const shows = mergeById(previous.shows, showResult.items);
const pagesRead = movieResult.pagesRead + showResult.pagesRead;
indexerState.updatedAt = new Date().toISOString();
indexerState.lastMoviePageRead = movieResult.pagesRead ? movieResult.lastPageRead : null;
indexerState.lastShowPageRead = showResult.pagesRead ? showResult.lastPageRead : null;
await fs.writeFile(INDEXER_STATE_FILE, `${JSON.stringify(indexerState, null, 2)}\n`, 'utf8');
console.log(`[catalog] Pages lues: ${pagesRead}; publications distinctes lues: films=${movieResult.releasesRead}, séries=${showResult.releasesRead}; totaux C411: films=${indexerState.moviesTotal}, séries=${indexerState.showsTotal}; pages suivantes: films=${indexerState.moviesNextPage}, séries=${indexerState.showsNextPage}.`);

if (pagesRead === 0) {
  console.log('::notice::Aucune page C411 récupérée ; le catalogue existant est conservé.');
} else {
  const nextContent = JSON.stringify({ schema: 1, movies, shows });
  const previousContent = JSON.stringify({ schema: 1, movies: previous.movies, shows: previous.shows });
  if (nextContent === previousContent) {
    console.log('Catalogue inchangé après fusion ; les curseurs ont été avancés.');
  } else {
    const generatedAt = new Date().toISOString();
    const version = `${Date.now()}`;
    const catalog = { schema: 1, generatedAt, movies, shows };
    const manifest = {
      schema: 1,
      version,
      generatedAt,
      catalog: 'availability.json',
      movieCount: movies.length,
      showCount: shows.length,
      indexing: {
        source: 'c411-native-json',
        pageSize: PAGE_SIZE,
        pagesPerKindPerCycle: PAGES_PER_KIND,
        moviesTotal: indexerState.moviesTotal,
        showsTotal: indexerState.showsTotal,
        moviesNextPage: indexerState.moviesNextPage,
        showsNextPage: indexerState.showsNextPage,
      },
    };
    await fs.writeFile(path.join(OUT, 'availability.json'), `${JSON.stringify(catalog)}\n`, 'utf8');
    await fs.writeFile(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`Catalogue mis à jour : ${movies.length} films, ${shows.length} séries (${version}).`);
  }
}
if (movieResult.rateLimited || showResult.rateLimited) {
  console.log('::warning::C411 a limité les requêtes. Les pages non récupérées seront reprises au prochain cycle.');
}
