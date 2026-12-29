import fs from 'node:fs/promises';
import path from 'node:path';

const C411_API_KEY = process.env.C411_API_KEY?.trim();
const TMDB_API_KEY = process.env.TMDB_API_KEY?.trim();
if (!C411_API_KEY || !TMDB_API_KEY) {
  throw new Error('Secrets manquants : configurez C411_API_KEY et TMDB_API_KEY dans GitHub Actions.');
}

const ROOT = process.cwd();
const OUT = path.join(ROOT, 'catalog');
const C411_API_BASE = 'https://c411.org/api/';
const TMDB_ENDPOINT = 'https://api.themoviedb.org/3';
const PAGE_SIZE = 100;
const C411_MIN_INTERVAL_MS = 4_300;
const C411_YEAR_FROM = 1899;
const C411_YEAR_TO = new Date().getFullYear() + 1;
const MAX_TMDB_LOOKUPS = Number(process.env.TMDB_INDEX_LIMIT || 0); // 0 = tous les titres uniques.
let lastC411Request = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const norm = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function parseRelease(title, kind, language = '') {
  const raw = String(title || '');
  const text = raw.replace(/[._()[\]-]+/g, ' ');
  const normalizedText = norm(text + ' ' + String(language || ''));
  const yearMatch = [...text.matchAll(/\b(?:18|19|20)\d{2}\b/g)].filter(match => match.index > 0).pop();
  const year = Number(yearMatch?.[0] || 0);
  let prefix = yearMatch ? text.slice(0, yearMatch.index) : text;
  prefix = prefix.split(/\s(?:S\d{1,2}(?:E\d+)?|\d{1,2}x\d{1,2}|saison|season|integrale|complete|multi|vff|vfq|vfi|vf2?|truefrench|french|vostfr|2160p|1080p|720p|480p|web(?:rip|-dl)?|bluray|hdtv|bdrip|x26[45]|h26[45])\b/i)[0];
  const name = prefix.trim();
  const multi = /\bmulti\b/.test(normalizedText);
  const french = /\b(vf|vff|vfq|vfi|vf2|french|francais|truefrench|vostfr|quebecois)\b/.test(normalizedText) || multi;
  const english = /\b(eng|english|anglais)\b/.test(normalizedText) || multi;
  const other = /\b(german|allemand|italian|italien|spanish|espagnol|castellano|hindi|russian|russe|korean|coreen|japanese|japonais)\b/.test(normalizedText);
  const isSeasonPack = kind === 'shows' && /\b(saison|season|integrale|complete|complet|s\d{1,2})\b/i.test(normalizedText);
  return { name, normalized: norm(name), year, french, english, multi, other, isSeasonPack };
}

async function fetchC411Page(kind, page, year = null, attempt = 0) {
  const wait = C411_MIN_INTERVAL_MS - (Date.now() - lastC411Request);
  if (wait > 0) await sleep(wait);

  const url = new URL('torrents', C411_API_BASE);
  const params = {
    page,
    perPage: PAGE_SIZE,
    viewMode: 'flat',
    category: 1,
    subcat: kind === 'movies' ? 6 : 7,
    sortBy: 'createdAt',
    sortOrder: 'asc',
  };
  if (year !== null) params.year = year;
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));

  lastC411Request = Date.now();
  const response = await fetch(url, {
    headers: { Accept: 'application/json', Authorization: 'Bearer ' + C411_API_KEY },
    signal: AbortSignal.timeout(35_000),
  });

  if (response.status === 429 && attempt < 4) {
    const retryAfter = Number(response.headers.get('retry-after') || 0) * 1000;
    await sleep(Math.max(C411_MIN_INTERVAL_MS, retryAfter));
    return fetchC411Page(kind, page, year, attempt + 1);
  }
  if (response.status === 401 || response.status === 403) throw new Error('C411 refuse la clé API (401/403). Vérifiez C411_API_KEY et son autorisation de lecture.');
  if (response.status === 429) throw new Error('C411 limite les requêtes (429) après plusieurs tentatives.');
  if (!response.ok) throw new Error('C411 HTTP ' + response.status + ' pour ' + kind + ', page ' + page + ', année ' + (year ?? 'toutes') + '.');

  let payload;
  try { payload = await response.json(); }
  catch { throw new Error('Réponse C411 non JSON pour ' + kind + ', page ' + page + ', année ' + (year ?? 'toutes') + '.'); }

  if (!payload || !Array.isArray(payload.data) || !payload.meta) {
    throw new Error('Structure JSON C411 inattendue pour ' + kind + ', page ' + page + ', année ' + (year ?? 'toutes') + '.');
  }

  const meta = payload.meta;
  const total = Number(meta.total ?? meta.totalTorrents);
  const totalPages = Number(meta.totalPages);
  const perPage = Number(meta.perPage);
  const currentPage = Number(meta.page);
  if (!Number.isInteger(total) || total < 0 || !Number.isInteger(totalPages) || totalPages < 0 || perPage !== PAGE_SIZE || currentPage !== page) {
    throw new Error('Métadonnées de pagination C411 incohérentes pour ' + kind + ', page ' + page + ', année ' + (year ?? 'toutes') + '.');
  }

  const expectedRows = Math.max(0, Math.min(PAGE_SIZE, total - ((page - 1) * PAGE_SIZE)));
  if (payload.data.length !== expectedRows) {
    throw new Error('Page C411 incomplète pour ' + kind + ', page ' + page + ', année ' + (year ?? 'toutes') + ' : ' + payload.data.length + '/' + expectedRows + ' lignes.');
  }
  if (year !== null && totalPages !== Math.ceil(total / PAGE_SIZE)) {
    throw new Error('Pagination annuelle C411 tronquée ou incohérente pour ' + kind + ', année ' + year + ' : ' + totalPages + ' pages pour ' + total + ' entrées.');
  }

  return { rows: payload.data, meta: { total, totalPages, perPage, page: currentPage } };
}

function c411PublicationId(row) {
  const hash = String(row?.infoHash || '').trim().toLowerCase();
  if (hash) return 'hash:' + hash;
  const id = String(row?.id ?? '').trim();
  return id ? 'c411:' + id : '';
}

function c411Year(value) {
  const year = Number(value);
  return Number.isInteger(year) && year >= C411_YEAR_FROM && year <= C411_YEAR_TO ? year : 0;
}

async function tmdbRequest(pathname, params = {}, attempt = 0) {
  const url = new URL(`${TMDB_ENDPOINT}/${pathname}`);
  url.searchParams.set('api_key', TMDB_API_KEY);
  url.searchParams.set('language', 'fr-FR');
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  const response = await fetch(url, { signal: AbortSignal.timeout(25_000) });
  if (response.status === 429 && attempt < 5) {
    await sleep(Math.min(15_000, 1_500 * (attempt + 1)));
    return tmdbRequest(pathname, params, attempt + 1);
  }
  if (!response.ok) throw new Error(`TMDB HTTP ${response.status}.`);
  return response.json();
}

function chooseResult(results, parsed, kind) {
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
  // Évite d'associer un titre voisin lorsque le résultat TMDB est ambigu.
  return results.length === 1 ? results[0] : null;
}

async function resolveTmdb(kind, release) {
  const parsed = parseRelease(release.title, kind, release.language);
  const mediaName = String(release.mediaTitle || release.mediaOriginalTitle || parsed.name || '').trim();
  const mediaYear = c411Year(release.mediaYear) || parsed.year;
  const lookupParsed = { ...parsed, name: mediaName || parsed.name, normalized: norm(mediaName || parsed.name), year: mediaYear };
  if (!lookupParsed.normalized || lookupParsed.normalized.length < 2) return null;

  const media = kind === 'movies' ? 'movie' : 'tv';
  let result;
  if (release.tmdbId) {
    try { result = await tmdbRequest(media + '/' + release.tmdbId); }
    catch { result = null; }
  }

  if (!result) {
    const searchNames = [...new Set([release.mediaTitle, release.mediaOriginalTitle, parsed.name].map(value => String(value || '').trim()).filter(Boolean))];
    for (const searchName of searchNames) {
      const query = { query: searchName };
      if (kind === 'movies' && mediaYear) query.year = mediaYear;
      if (kind === 'shows' && mediaYear) query.first_air_date_year = mediaYear;
      const data = await tmdbRequest('search/' + media, query);
      const searchParsed = { ...lookupParsed, name: searchName, normalized: norm(searchName) };
      result = chooseResult(data.results || [], searchParsed, kind);
      if (result) break;
    }
  }

  if (!result?.id) return null;
  const language = String(result.original_language || '').toLowerCase();
  const multi = Boolean(release.multi || parsed.multi);
  const fr = Boolean(release.french || parsed.french || (!parsed.english && !parsed.other && language === 'fr'));
  const en = Boolean(release.english || parsed.english || (!parsed.french && !parsed.other && language === 'en'));
  if (!fr && !en) return null;

  const date = kind === 'movies' ? result.release_date : result.first_air_date;
  return {
    id: Number(result.id),
    ...(kind === 'movies' ? {
      title: result.title || lookupParsed.name,
      original_title: result.original_title || '',
      release_date: result.release_date || '',
    } : {
      name: result.name || lookupParsed.name,
      original_name: result.original_name || '',
      first_air_date: result.first_air_date || '',
    }),
    original_language: language,
    genre_ids: Array.isArray(result.genre_ids) ? result.genre_ids : (result.genres || []).map(genre => genre.id),
    vote_average: Number(result.vote_average || 0),
    vote_count: Number(result.vote_count || 0),
    popularity: Number(result.popularity || 0),
    poster_path: result.poster_path || null,
    backdrop_path: result.backdrop_path || null,
    overview: String(result.overview || '').slice(0, 300),
    availability: { fr, en, multi, seeders: Number(release.seeders || 0), seasonPack: Boolean(release.isSeasonPack || parsed.isSeasonPack) },
    lastSeenAt: new Date().toISOString(),
    _sortDate: date || '',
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
      await sleep(180);
    }
  });
  await Promise.all(workers);
  return output;
}

async function buildKind(kind) {
  const releasesByKey = new Map();
  const seenPublicationIds = new Set();
  const seenC411EntryIds = new Set();
  let duplicatePublications = 0;
  let rawRowsCollected = 0;
  let yearlyTotal = 0;
  let pagesCollected = 0;

  console.log('[catalog] ' + kind + ': vérification du total global C411…');
  const globalBefore = await fetchC411Page(kind, 1, null);
  const expectedGlobalTotal = globalBefore.meta.total;

  for (let year = C411_YEAR_FROM; year <= C411_YEAR_TO; year++) {
    const firstPage = await fetchC411Page(kind, 1, year);
    const yearTotal = firstPage.meta.total;
    const yearPages = firstPage.meta.totalPages;
    yearlyTotal += yearTotal;

    if (yearTotal > PAGE_SIZE * 100 || yearPages > 100) {
      throw new Error('C411 dépasse la limite de pagination accessible pour ' + kind + ', année ' + year + '. Indexation annulée.');
    }

    let yearRowsCollected = 0;
    const pageSignatures = new Set();

    for (let page = 1; page <= yearPages; page++) {
      const result = page === 1 ? firstPage : await fetchC411Page(kind, page, year);
      if (result.meta.total < yearTotal || result.meta.totalPages < yearPages || result.meta.perPage !== PAGE_SIZE) {
        throw new Error('Le total C411 a diminué ou la pagination est devenue incohérente pendant la collecte de ' + kind + ', année ' + year + '. Relancez l’indexation.');
      }

      const rows = result.rows.slice(0, Math.max(0, yearTotal - yearRowsCollected));
      const entryIds = rows.map(row => String(row?.id ?? '').trim());
      if (entryIds.some(id => !id)) {
        throw new Error('Entrée C411 sans ID de ligne stable dans ' + kind + ', année ' + year + ', page ' + page + '.');
      }
      if (new Set(entryIds).size !== entryIds.length) {
        throw new Error('La même entrée C411 apparaît plusieurs fois dans ' + kind + ', année ' + year + ', page ' + page + '.');
      }
      const signature = entryIds.slice().sort().join('||');
      if (signature && pageSignatures.has(signature)) {
        throw new Error('C411 répète une page complète dans ' + kind + ', année ' + year + ', page ' + page + '. Aucun catalogue ne sera publié.');
      }
      if (signature) pageSignatures.add(signature);

      yearRowsCollected += rows.length;
      rawRowsCollected += rows.length;
      pagesCollected++;

      for (const row of rows) {
        const entryId = String(row?.id ?? '').trim();
        if (!entryId) throw new Error('Entrée C411 sans ID stable dans ' + kind + ', année ' + year + '.');
        if (seenC411EntryIds.has(entryId)) {
          throw new Error('Entrée C411 déjà rencontrée dans une autre page/année : ' + entryId + '. Couverture non fiable, indexation annulée.');
        }
        seenC411EntryIds.add(entryId);

        const publicationId = c411PublicationId(row);
        if (seenPublicationIds.has(publicationId)) duplicatePublications++;
        else seenPublicationIds.add(publicationId);

        const parsed = parseRelease(row.name, kind, row.language);
        const mediaTitle = String(row.media?.title || '').trim();
        const mediaOriginalTitle = String(row.media?.originalTitle || '').trim();
        const mediaYear = c411Year(row.media?.year);
        const catalogTitle = mediaTitle || mediaOriginalTitle || parsed.name;
        const normalizedTitle = norm(catalogTitle);
        if (!normalizedTitle) continue;

        const yearKey = kind === 'movies' ? (mediaYear || parsed.year) : '';
        const key = normalizedTitle + '|' + yearKey;
        const seasonEpisode = String(row.seasonEpisode || '').trim();
        const seasonPackFromMetadata = kind === 'shows' && (/^S\d{1,2}$/i.test(seasonEpisode) || /^(integrale|complete|complet)$/i.test(norm(seasonEpisode)));
        const flags = {
          french: parsed.french,
          english: parsed.english,
          multi: parsed.multi,
          isSeasonPack: parsed.isSeasonPack || seasonPackFromMetadata,
        };
        const current = releasesByKey.get(key);
        if (current) {
          current.seeders = Math.max(Number(current.seeders || 0), Number(row.seeders || 0));
          current.french ||= flags.french;
          current.english ||= flags.english;
          current.multi ||= flags.multi;
          current.isSeasonPack ||= flags.isSeasonPack;
          current.mediaTitle ||= mediaTitle;
          current.mediaOriginalTitle ||= mediaOriginalTitle;
          current.mediaYear ||= mediaYear;
          current.language ||= String(row.language || '');
        } else {
          releasesByKey.set(key, {
            title: String(row.name || catalogTitle),
            mediaTitle,
            mediaOriginalTitle,
            mediaYear: mediaYear || yearKey || parsed.year,
            tmdbId: 0,
            seeders: Number(row.seeders || 0),
            french: flags.french,
            english: flags.english,
            multi: flags.multi,
            isSeasonPack: flags.isSeasonPack,
            language: String(row.language || ''),
          });
        }
      }
    }

    if (yearRowsCollected !== yearTotal) {
      throw new Error('Collecte annuelle incomplète pour ' + kind + ', année ' + year + ' : ' + yearRowsCollected + '/' + yearTotal + ' lignes.');
    }
    if (yearTotal > 0) console.log('[catalog] ' + kind + ': ' + year + ' = ' + yearRowsCollected + ' publications sur ' + yearPages + ' pages.');
  }

  const globalAfter = await fetchC411Page(kind, 1, null);
  if (seenC411EntryIds.size !== yearlyTotal) {
    throw new Error('Intégrité annuelle invalide pour ' + kind + ' : ' + seenC411EntryIds.size + ' IDs distincts pour ' + yearlyTotal + ' lignes collectées. Catalogue existant préservé.');
  }
  const globalGap = globalAfter.meta.total - yearlyTotal;
  console.log('[catalog] ' + kind + ': plage annuelle ' + C411_YEAR_FROM + '-' + C411_YEAR_TO + ' validée; total global initial=' + expectedGlobalTotal + ', total global final=' + globalAfter.meta.total + ', écart global/annuel=' + globalGap + ' (informatif, non bloquant).');

  console.log('[catalog] ' + kind + ': couverture vérifiée, ' + rawRowsCollected + ' lignes collectées, ' + seenPublicationIds.size + ' identifiants uniques, ' + duplicatePublications + ' doublons, ' + pagesCollected + ' pages, ' + releasesByKey.size + ' titres candidats TMDB.');
  const releases = [...releasesByKey.values()];
  const candidates = MAX_TMDB_LOOKUPS > 0 ? releases.slice(0, MAX_TMDB_LOOKUPS) : releases;
  const mapped = await mapPool(candidates, 5, release => resolveTmdb(kind, release));
  const byId = new Map();
  for (const item of mapped.filter(Boolean)) {
    const key = String(item.id);
    const previous = byId.get(key);
    if (!previous || Number(item.availability.seeders) > Number(previous.availability.seeders)) byId.set(key, item);
    else {
      previous.availability.fr ||= item.availability.fr;
      previous.availability.en ||= item.availability.en;
      previous.availability.multi ||= item.availability.multi;
      previous.availability.seeders = Math.max(previous.availability.seeders, item.availability.seeders);
      previous.availability.seasonPack ||= item.availability.seasonPack;
    }
  }
  return [...byId.values()].sort((a, b) => String(b._sortDate).localeCompare(String(a._sortDate)) || b.popularity - a.popularity)
    .map(({ _sortDate, ...item }) => item);
}


await fs.mkdir(OUT, { recursive: true });
console.log('Construction du catalogue commun C411…');
const movies = await buildKind('movies');
const shows = await buildKind('shows');
if (!movies.length && !shows.length) throw new Error('Aucun titre TMDB vérifiable : le catalogue existant est préservé.');
const generatedAt = new Date().toISOString();
const version = `${Date.now()}`;
const catalog = { schema: 1, generatedAt, movies, shows };
const manifest = { schema: 1, version, generatedAt, catalog: 'availability.json', movieCount: movies.length, showCount: shows.length };
await fs.writeFile(path.join(OUT, 'availability.json'), `${JSON.stringify(catalog)}\n`, 'utf8');
await fs.writeFile(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`Catalogue publié localement : ${movies.length} films, ${shows.length} séries (${version}).`);
