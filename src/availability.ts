/** Titres TMDB vérifiés sur C411 (nom anglais, français ou original) : seuls ceux-là sont affichés. */
import { useEffect, useMemo, useState } from 'react';
import { Elementum, isNative } from './nativePlayer';
import { readVodCatalog, writeVodCatalog } from './vodCache';
import { tmdbKey } from './tmdb';
import { versionChanged } from './appVersion';
import { released } from './tmdbCatalog';

export type Kind = 'movies' | 'shows';
type Raw = Record<string, unknown>;
type Store = { items: Record<string, Raw>; status: Record<string, boolean>; collected: boolean; step?: number };
type Source = { name: string; tmdb_id?: number };

const KINDS: Kind[] = ['movies', 'shows'];
const EVENT = 'crb-availability';
const fresh = (): Store => ({ items: {}, status: {}, collected: false });
const stores: Record<Kind, Store> = { movies: fresh(), shows: fresh() };
const enabled = () => isNative;
const SHARED_CATALOG_BASE = 'https://raw.githubusercontent.com/Scofieeld16/CRB-IPTV/main/catalog';
const SHARED_CATALOG_CACHE_KEY = 'c411-shared-catalog-v1';
const SHARED_MANIFEST_STORAGE_KEY = 'crb-c411-shared-manifest-v1';
const SHARED_REFRESH_INTERVAL_MS = 6 * 60 * 60_000;
const SHARED_CHECK_MIN_INTERVAL_MS = 5 * 60_000;
type SharedCatalog = { schema: number; generatedAt: string; movies: Raw[]; shows: Raw[] };
type SharedManifest = { schema: number; version: string; generatedAt: string; catalog: string; movieCount: number; showCount: number };
const notify = () => window.dispatchEvent(new Event(EVENT));
const pause = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));
const save = (kind: Kind) => writeVodCatalog(`avail1|${kind}`, stores[kind]);
let sharedLastCheckAt = 0;
let sharedRefreshInFlight: Promise<boolean> | null = null;
let sharedCatalogReady = false;

function validSharedCatalog(value: unknown): value is SharedCatalog {
  if (!value || typeof value !== 'object') return false;
  const catalog = value as Partial<SharedCatalog>;
  return catalog.schema === 1 && typeof catalog.generatedAt === 'string'
    && Array.isArray(catalog.movies) && Array.isArray(catalog.shows);
}

async function applySharedCatalog(catalog: SharedCatalog) {
  for (const kind of KINDS) {
    const entries = kind === 'movies' ? catalog.movies : catalog.shows;
    const nextItems: Record<string, Raw> = {};
    const nextStatus: Record<string, boolean> = {};
    for (const raw of entries) {
      const id = String(raw.id || raw.tmdb_id || '');
      if (!id || id === '0') continue;
      nextItems[id] = raw;
      nextStatus[id] = true;
    }
    // Le catalogue commun remplace l'ancien scan local massif : les sources réelles
    // restent recherchées directement chez C411 au moment de la lecture.
    stores[kind].items = nextItems;
    stores[kind].status = nextStatus;
    stores[kind].collected = true;
    stores[kind].step = 0;
    await save(kind);
  }
  await writeVodCatalog(SHARED_CATALOG_CACHE_KEY, catalog);
  sharedCatalogReady = Object.keys(stores.movies.items).length + Object.keys(stores.shows.items).length > 0;
  notify();
}

/** Télécharge le petit index public sans bloquer l'interface, puis le garde dans IndexedDB. */
async function refreshSharedCatalog(force = false): Promise<boolean> {
  if (sharedRefreshInFlight) return sharedRefreshInFlight;
  if (!force && Date.now() - sharedLastCheckAt < SHARED_CHECK_MIN_INTERVAL_MS) return sharedCatalogReady;
  sharedLastCheckAt = Date.now();
  sharedRefreshInFlight = (async () => {
    const local = await readVodCatalog(SHARED_CATALOG_CACHE_KEY);
    if (local?.data && validSharedCatalog(local.data)) {
      await applySharedCatalog(local.data);
    }
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 9_000);
    try {
      const manifestResponse = await fetch(`${SHARED_CATALOG_BASE}/manifest.json`, {
        cache: 'no-store', signal: controller.signal, headers: { Accept: 'application/json' },
      });
      if (!manifestResponse.ok) throw new Error(`Manifest catalogue HTTP ${manifestResponse.status}`);
      const manifest = await manifestResponse.json() as SharedManifest;
      if (manifest.schema !== 1 || !manifest.version || !manifest.catalog) throw new Error('Manifest catalogue invalide');
      let cachedVersion = '';
      try { cachedVersion = localStorage.getItem(SHARED_MANIFEST_STORAGE_KEY) || ''; } catch { /* stockage facultatif */ }
      if (cachedVersion === manifest.version && sharedCatalogReady) return true;
      const catalogUrl = new URL(manifest.catalog, `${SHARED_CATALOG_BASE}/`);
      catalogUrl.searchParams.set('v', manifest.version);
      const catalogResponse = await fetch(catalogUrl.toString(), {
        cache: 'no-store', signal: controller.signal, headers: { Accept: 'application/json' },
      });
      if (!catalogResponse.ok) throw new Error(`Catalogue partagé HTTP ${catalogResponse.status}`);
      const catalog = await catalogResponse.json() as unknown;
      if (!validSharedCatalog(catalog)) throw new Error('Catalogue partagé invalide');
      await applySharedCatalog(catalog);
      try { localStorage.setItem(SHARED_MANIFEST_STORAGE_KEY, manifest.version); } catch { /* stockage facultatif */ }
      console.info('[CRB-CATALOGUE] Index commun actualisé', manifest.movieCount, 'films,', manifest.showCount, 'séries');
      return sharedCatalogReady;
    } catch (error) {
      console.warn('[CRB-CATALOGUE] Téléchargement commun indisponible ; conservation du cache local.', error);
      return sharedCatalogReady;
    } finally {
      window.clearTimeout(timeout);
    }
  })();
  try { return await sharedRefreshInFlight; }
  finally { sharedRefreshInFlight = null; }
}
const fold = (t: unknown) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const names = (r: Raw) => [r.en_title, r.title, r.name, r.original_title, r.original_name].map(fold).filter(Boolean);
const yearOf = (r: Raw) => Number(String(r.release_date || r.first_air_date || '').slice(0, 4));
let failed = false;

function parse(source: Source) {
  const text = source.name.replace(/[._()[\]-]+/g, ' ');
  const year = [...text.matchAll(/\b(?:19|20)\d{2}\b/g)].filter(m => m.index > 0).pop();
  const name = fold((year ? text.slice(0, year.index) : text)
    .split(/\s(?:S\d{1,2}(?:E\d+)?|saison|season|int[eé]grale|complete|multi|vff|vfq|vf2?|truefrench|french|vostfr|2160p|1080p|720p|web(?:rip)?|bluray|hdtv|bdrip)\b/i)[0]);
  return {
    name, year: Number(year?.[0] || 0), tmdbId: Number(source.tmdb_id || 0),
    frOrEn: /\b(vf|vff|vfq|vfi|vf2|french|truefrench|multi|eng|english)\b/i.test(text),
    other: /\b(german|italian|spanish|castellano|hindi|russian|korean|japanese)\b/i.test(text),
  };
}

const lookups: Partial<Record<Kind, { size: number; map: Map<string, string[]> }>> = {};
function lookup(kind: Kind) {
  const entries = Object.entries(stores[kind].items);
  if (lookups[kind]?.size !== entries.length) {
    const map = new Map<string, string[]>();
    for (const [id, item] of entries) for (const name of new Set(names(item))) map.set(name, [...(map.get(name) || []), id]);
    lookups[kind] = { size: entries.length, map };
  }
  return lookups[kind]!.map;
}

/** Valide les candidats présents dans ces publications ; renvoie le nombre de nouveaux. */
function mark(kind: Kind, sources: Source[]) {
  const store = stores[kind];
  const map = lookup(kind);
  let gained = 0;
  for (const release of sources.map(parse)) {
    for (const id of [String(release.tmdbId), ...(map.get(release.name) || [])]) {
      const item = store.items[id];
      if (!item || store.status[id]) continue;
      // Sans mention de langue (ou VOSTFR), la piste est la version originale.
      if (!release.frOrEn && (release.other || !['en', 'fr'].includes(String(item.original_language)))) continue;
      const sameId = release.tmdbId === Number(id);
      if (!sameId && kind === 'movies' && release.year && yearOf(item) && Math.abs(release.year - yearOf(item)) > 1) continue;
      store.status[id] = true;
      gained++;
    }
  }
  return gained;
}

async function tmdb(path: string, params: Record<string, string>, language: string) {
  const q = new URLSearchParams({ api_key: tmdbKey(), language, ...params });
  const response = await fetch(`https://api.themoviedb.org/3/${path}?${q}`);
  if (!response.ok) throw new Error(`TMDB HTTP ${response.status}`);
  return ((await response.json()) as { results: Raw[] }).results;
}

/** Ajoute une page TMDB aux candidats, avec le titre anglais. */
async function addPage(kind: Kind, path: string, params: Record<string, string>) {
  const [fr, en] = await Promise.all([tmdb(path, params, 'fr-FR'), tmdb(path, params, 'en-US')]);
  const english = new Map(en.map(r => [r.id, r.title || r.name]));
  return fr.map(r => {
    const item = { ...r, en_title: english.get(r.id) };
    if (released({ raw: item })) stores[kind].items[String(r.id)] = item;
    return item as Raw;
  });
}

async function collect(kind: Kind) {
  const movie = kind === 'movies';
  const path = `discover/${movie ? 'movie' : 'tv'}`;
  const date = movie ? 'primary_release_date' : 'first_air_date';
  const lte = { [`${date}.lte`]: new Date().toISOString().slice(0, 10) };
  for (let first = 1; first <= 25; first += 5) {
    await Promise.all(Array.from({ length: 5 }, async (_, i) => {
      const page = first + i;
      const p = { page: String(page), ...lte };
      await Promise.all([
        addPage(kind, path, { ...p, sort_by: 'vote_average.desc', 'vote_count.gte': movie ? '300' : '150' }),
        addPage(kind, path, { ...p, sort_by: 'popularity.desc' }),
        ...(page <= 10 ? [addPage(kind, path, { ...p, sort_by: 'popularity.desc', [`${date}.gte`]: '2026-01-01' })] : []),
      ]);
    }));
  }
  stores[kind].collected = true;
}

/** Une recherche C411 valide au passage tous les candidats qu'elle contient. */
async function searchC411(kind: Kind, query: string, offset = 0) {
  for (let attempt = 1; ; attempt++) {
    try {
      const { sources = [] } = await Elementum.searchC411({ query, offset, category: kind === 'movies' ? 2000 : 5000, ...(kind === 'shows' ? { season: 0, episode: 0 } : {}) });
      return { count: sources.length, gained: mark(kind, sources) };
    } catch (error) {
      if (attempt >= 3 || /401|403|clé api/i.test(String(error))) throw error;
      await pause(60_000 * attempt);
    }
  }
}

async function verify(kind: Kind, item: Raw) {
  const id = String(item.id);
  const queries = [...new Set([item.en_title, item.title || item.name, item.original_title || item.original_name]
    .map(fold).filter(q => /[a-z]/.test(q)))].slice(0, 2);
  for (const query of queries) {
    await searchC411(kind, query);
    if (stores[kind].status[id]) return;
  }
  stores[kind].status[id] = false;
}

async function load() {
  const update = await versionChanged('crb-avail-version').catch(() => false);
  for (const kind of KINDS) {
    const saved = (await readVodCatalog(`avail1|${kind}`))?.data as Store | undefined;
    if (saved) Object.assign(stores[kind], saved);
    if (update) { // seuls les nouveaux titres sont à vérifier
      Object.assign(stores[kind], { collected: false, step: 0 });
    }
  }
  notify();
}

async function run() {
  for (const kind of KINDS) {
    if (!stores[kind].collected) { await collect(kind); await save(kind); notify(); }
  }
  // Passe groupée (jusqu'à 100 publications par recherche), poursuivie tant qu'elle reste rentable.
  const year = new Date().getFullYear();
  const years = Array.from({ length: 27 }, (_, i) => String(year - i));
  const queries: Record<Kind, string[]> = { movies: ['', ...years], shows: ['', 'S01', 'integrale', 'saison', 'S02', 'S03', ...years.slice(0, 6)] };
  const steps = Math.max(queries.movies.length, queries.shows.length);
  for (let step = 0; step < steps; step++) {
    for (const kind of KINDS) {
      const query = queries[kind][step];
      if (query === undefined || step < (stores[kind].step || 0)) continue;
      for (let offset = 0, poor = 0, page = 0; page < 10 && poor < 2; page++) {
        const { count, gained } = (await searchC411(kind, query, offset))!;
        notify();
        if (!count) break;
        offset += count;
        poor = gained < 2 ? poor + 1 : 0;
      }
      stores[kind].step = step + 1;
      await save(kind);
    }
  }
  // Puis titre par titre, films et séries en alternance.
  for (let done = 0; ; done++) {
    const pending = KINDS.map(kind => ({ kind, item: Object.values(stores[kind].items).find(r => !(String(r.id) in stores[kind].status)) }))
      .filter(p => p.item);
    if (!pending.length) break;
    const next = pending[done % pending.length];
    await verify(next.kind, next.item!);
    await save(next.kind); notify();
  }
}

let loading: Promise<void> | null = null;
let running = false;
let startupComplete = false;
let retryAt = 0;
function start() {
  if (!enabled()) return;
  loading ||= load();
  if (running || startupComplete || Date.now() < retryAt) return;
  running = true;
  failed = false;
  void loading.then(async () => {
    // Priorité au catalogue commun téléchargé automatiquement : aucune recherche
    // exhaustive C411 n'est lancée sur chaque box si l'index partagé est disponible.
    const sharedReady = await refreshSharedCatalog(true);
    if (!sharedReady) {
      // Compatibilité / secours : ancien parcours local uniquement si aucun index partagé.
      await run();
    }
    startupComplete = true;
  }).catch(error => { console.warn('[CRB-DISPO]', error); failed = true; retryAt = Date.now() + 600_000; })
    .finally(() => { running = false; notify(); });
}

// Téléchargement silencieux dès le démarrage de l'application, sans ouverture de l'onglet VOD.
if (isNative && typeof window !== 'undefined') start();

/** Résultats d'une recherche TMDB : vérifiés en priorité. */
export async function verifySearch(kind: Kind, query: string) {
  if (!enabled() || !tmdbKey()) return;
  await loading;
  const found = await addPage(kind, `search/${kind === 'movies' ? 'movie' : 'tv'}`, { query });
  for (const item of found.slice(0, 8)) {
    if (stores[kind].status[String(item.id)] || !released({ raw: item })) continue;
    await verify(kind, item);
    await save(kind); notify();
  }
}

// Mise à jour silencieuse périodique et au retour au premier plan.
if (isNative && typeof window !== 'undefined') {
  window.setInterval(() => { void refreshSharedCatalog(true); }, SHARED_REFRESH_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshSharedCatalog();
  });
}

export function useAvailability(kind: Kind) {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const update = () => setVersion(v => v + 1);
    window.addEventListener(EVENT, update);
    start();
    return () => window.removeEventListener(EVENT, update);
  }, []);
  return useMemo(() => {
    const store = stores[kind];
    const all = KINDS.map(k => stores[k]);
    const total = all.reduce((n, s) => n + Object.keys(s.items).length, 0);
    const checked = all.reduce((n, s) => n + Object.keys(s.items).filter(id => id in s.status).length, 0);
    return {
      items: Object.entries(store.items).filter(([id]) => store.status[id]).map(([, item]) => item),
      has: (id: unknown) => !enabled() || !!store.status[String(id)],
      total, checked, failed, enabled: enabled(),
      percent: total && all.every(s => s.collected) ? Math.floor(checked / total * 100) : 0,
      found: all.reduce((n, s) => n + Object.values(s.status).filter(Boolean).length, 0),
    };
  }, [kind, version]);
}
