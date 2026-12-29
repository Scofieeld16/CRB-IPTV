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
const MAX_PAGES_PER_KIND = Number(process.env.C411_MAX_PAGES || 0); // 0 = toutes les pages disponibles.
const C411_MIN_INTERVAL_MS = 4_300;
const MAX_TMDB_LOOKUPS = Number(process.env.TMDB_INDEX_LIMIT || 0); // 0 = toutes les publications uniques.
let lastC411Request = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const decodeXml = value => String(value || '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
const norm = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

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
    const readTag = name => {
      const tagPattern = new RegExp(`<(?:(?:[\\w.-]+):)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:(?:[\\w.-]+):)?${name}>`, "i");
      const match = block.match(tagPattern);
      return decodeXml((match?.[1] || "").replace(/<!\[CDATA\[|\]\]>/g, "").trim());
    };
    const guid = readTag("guid");
    const link = readTag("link");
    const itemId = readTag("id");
    const infohash = attributes.infohash || attributes.btih || attributes.info_hash || "";
    const tmdbId = Number(attributes.tmdbid || attributes.tmdb_id || 0) || 0;
    const strongId = String(infohash || guid || itemId || link).trim();
    rows.push({
      title,
      tmdbId,
      seeders: Number(attributes.seeders || 0) || 0,
      publicationId: strongId,
      publicationIdStrong: Boolean(strongId),
    });
  }
  return rows;
}

function parseRelease(title, kind) {
  const text = title.replace(/[._()[\]-]+/g, ' ');
  const yearMatch = [...text.matchAll(/\b(?:19|20)\d{2}\b/g)].filter(m => m.index > 0).pop();
  const year = Number(yearMatch?.[0] || 0);
  let prefix = yearMatch ? text.slice(0, yearMatch.index) : text;
  prefix = prefix.split(/\s(?:S\d{1,2}(?:E\d+)?|\d{1,2}x\d{1,2}|saison|season|int[eé]grale|integrale|complete|multi|vff|vfq|vfi|vf2?|truefrench|french|vostfr|2160p|1080p|720p|480p|web(?:rip|-dl)?|bluray|hdtv|bdrip|x26[45]|h26[45])\b/i)[0];
  const name = prefix.trim();
  const lower = text.toLowerCase();
  const multi = /\b(multi)\b/.test(lower);
  const french = /\b(vf|vff|vfq|vfi|vf2|french|truefrench)\b/.test(lower) || multi;
  const english = /\b(eng|english)\b/.test(lower) || multi;
  const other = /\b(german|italian|spanish|castellano|hindi|russian|korean|japanese)\b/.test(lower);
  const isSeasonPack = kind === 'shows' && /\b(saison|season|integrale|intégrale|complete|complet|S\d{1,2})\b/i.test(text);
  return { name, normalized: norm(name), year, french, english, multi, other, isSeasonPack };
}

async function fetchC411(kind, offset) {
  const wait = C411_MIN_INTERVAL_MS - (Date.now() - lastC411Request);
  if (wait > 0) await sleep(wait);
  const url = new URL(C411_ENDPOINT);
  url.searchParams.set('apikey', C411_API_KEY);
  url.searchParams.set('t', 'search');
  url.searchParams.set('cat', kind === 'movies' ? '2000' : '5000');
  url.searchParams.set('limit', String(PAGE_SIZE));
  url.searchParams.set('offset', String(offset));
  lastC411Request = Date.now();
  const response = await fetch(url, { headers: { Accept: 'application/xml, text/xml;q=0.9' }, signal: AbortSignal.timeout(35_000) });
  if (response.status === 401 || response.status === 403) throw new Error('C411 refuse la clé API (401/403).');
  if (response.status === 429) throw new Error('C411 limite les requêtes (429) : réessayez au prochain cycle.');
  if (!response.ok) throw new Error(`C411 HTTP ${response.status}.`);
  const xml = await response.text();
  if (!xml.trim().startsWith('<')) throw new Error('Réponse C411 non XML.');
  return parseTorznab(xml);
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
    result = chooseResult(data.results || [], parsed, kind);
  }
  if (!result?.id) return null;
  const language = String(result.original_language || '').toLowerCase();
  const multi = Boolean(release.multi || parsed.multi);
  const fr = Boolean(release.french || parsed.french || (!parsed.english && !parsed.other && language === 'fr'));
  const en = Boolean(release.english || parsed.english || (!parsed.french && !parsed.other && language === 'en'));
  // Ne publie que les titres ayant une piste française, anglaise ou multi/VO utile.
  if (!fr && !en) return null;
  const date = kind === 'movies' ? result.release_date : result.first_air_date;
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
  const seenPageSignatures = new Set();
  let consecutiveRepeatedPages = 0;

  for (let page = 0; MAX_PAGES_PER_KIND === 0 || page < MAX_PAGES_PER_KIND; page++) {
    const rows = await fetchC411(kind, page * PAGE_SIZE);
    const stableRows = rows.filter(row => row.publicationIdStrong && row.publicationId);
    let newPublications = 0;
    let duplicatePublications = 0;

    for (const row of stableRows) {
      if (seenPublicationIds.has(row.publicationId)) {
        duplicatePublications++;
      } else {
        seenPublicationIds.add(row.publicationId);
        newPublications++;
      }
    }

    const pageSignature = rows.map(row => row.publicationIdStrong && row.publicationId ? "id:" + row.publicationId : "fallback:" + norm(row.title) + "|" + row.tmdbId).sort().join("||");
    const repeatedPage = seenPageSignatures.has(pageSignature);
    seenPageSignatures.add(pageSignature);
    const unidentified = rows.length - stableRows.length;
    console.log(`[catalog] ${kind}: page ${page + 1}, offset ${page * PAGE_SIZE}, ${rows.length} publications, ${newPublications} nouvelles, ${duplicatePublications} doublons, ${unidentified} sans ID stable, ${seenPublicationIds.size} ID uniques.`);

    for (const row of rows) {
      const parsed = parseRelease(row.title, kind);
      if (!parsed.normalized) continue;
      const key = `${parsed.normalized}|${kind === 'movies' ? parsed.year : ''}`;
      const current = releasesByKey.get(key);
      if (current) {
        current.seeders = Math.max(Number(current.seeders || 0), Number(row.seeders || 0));
        current.french ||= parsed.french;
        current.english ||= parsed.english;
        current.multi ||= parsed.multi;
        current.isSeasonPack ||= parsed.isSeasonPack;
      } else {
        const releaseData = { ...row };
        delete releaseData.publicationId;
        delete releaseData.publicationIdStrong;
        releasesByKey.set(key, { ...releaseData, key, seeders: Number(row.seeders || 0), french: parsed.french, english: parsed.english, multi: parsed.multi, isSeasonPack: parsed.isSeasonPack });
      }
    }

    if (rows.length === PAGE_SIZE && repeatedPage) {
      consecutiveRepeatedPages++;
      console.warn(`[catalog] ATTENTION: page ${page + 1} page identique a une page precedente (${consecutiveRepeatedPages}/2).`);
    } else {
      consecutiveRepeatedPages = 0;
    }

    if (consecutiveRepeatedPages >= 2) {
      console.warn(`[catalog] ARRET DE SECURITE: C411 semble repeter les pages pour ${kind}.`);
      throw new Error("C411 pagination suspecte : deux pages consecutives identiques detectees pour " + kind + ". Catalogue non publie.");
    }

    if (rows.length < PAGE_SIZE) break;
  }

  const releases = [...releasesByKey.values()];
  console.log(`[catalog] ${kind}: ${releases.length} titres uniques collectés depuis C411.`);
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
