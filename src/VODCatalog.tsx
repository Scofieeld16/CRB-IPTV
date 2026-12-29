import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ChevronLeft, Search, Play, Film, RefreshCw, X, Wifi, HardDrive } from 'lucide-react';
import { Elementum, NativePlayer, isNative, type C411SearchSource, type NativeEpisode } from './nativePlayer';
import { discover, getProviderOptions, type ProviderOption, PROVIDERS, tmdbKey } from './tmdb';
import { readVodCatalog, writeVodCatalog } from './vodCache';
import { libraryKey, LIBRARY_EVENT, type VodLibrary } from './vodSync';
import CachedPoster from './CachedPoster';
import { useAvailability } from './availability';
import { NEW_GENRE as TMDB_NEW, SORTS, released, useTmdbCatalog, type SortKey } from './tmdbCatalog';
import './vod.css';

type Kind = 'movies' | 'series';
type MediaType = 'movie' | 'show';
type Obj = Record<string, unknown>;
type Item = {
  id: string; name: string; type: MediaType; poster?: string; background?: string;
  description?: string; year?: string; rating?: string; genres: string[]; raw: Obj;
};
type Episode = { id: string; season: number; episode: number; title: string; overview?: string };
type Season = { season: number; name: string };
type StreamOption = {
  uri: string; name: string; provider?: string; seeds?: number;
  resolution?: string; size_bytes?: number; multi_provider?: boolean; info_hash?: string;
  codec?: string; audio?: string; language?: string; tmdb_id?: number;
};
type PlaybackFile = { index: number; name: string; size_bytes: number };
type PlaybackSession = {
  id: string; state: 'resolving' | 'buffering' | 'choosing_file' | 'ready' | 'error' | 'stopped' | string;
  stream_url?: string; files?: PlaybackFile[]; buffer_progress?: number; download_rate?: number;
  seeds?: number; error?: { code?: string; message?: string };
};
type PlaybackTarget = { item: Item; episode?: Episode; stream: StreamOption };
type StreamLanguageFilter = 'all' | 'fr' | 'en' | 'vo';
type DetectedStreamLanguage = 'fr' | 'en' | 'vo' | 'multi' | 'unknown';

const PAGE_SIZE = 60;
const NEW_GENRE = 'Nouveautés';
const NEW_SINCE = `${new Date().getFullYear()}-01-01`;
const LANG = 'fr-FR';
const TMDB_GENRES: Record<number, string> = {
  28: 'Action', 12: 'Aventure', 16: 'Animation', 35: 'Comédie', 80: 'Policier',
  99: 'Documentaire', 18: 'Drame', 10751: 'Famille', 14: 'Fantastique',
  36: 'Histoire', 27: 'Horreur', 10402: 'Musique', 9648: 'Mystère',
  10749: 'Romance', 878: 'Science-fiction', 10770: 'Téléfilm', 53: 'Thriller',
  10752: 'Guerre', 37: 'Western', 10759: 'Action et aventure',
  10762: 'Enfants', 10763: 'Actualités', 10764: 'Téléréalité',
  10765: 'Science-fiction et fantastique', 10766: 'Feuilleton',
  10767: 'Talk-show', 10768: 'Guerre et politique',
};
const API_BASE = 'http://127.0.0.1:65220';
const value = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? String(v) : '';
function pick(o: Obj, keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
}
function image(v: unknown, size = 'w342'): string | undefined {
  const s = value(v).trim();
  if (!s) return undefined;
  if (/^https?:\/\//i.test(s)) return s.replace(/^http:\/\//i, 'https://');
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/')) return `https://image.tmdb.org/t/p/${size}${s}`;
  return undefined;
}
export function toItem(v: unknown, type: MediaType): Item | null {
  if (!v || typeof v !== 'object') return null;
  const raw = v as Obj;
  const id = value(pick(raw, ['tmdb_id', 'id', 'tmdbId', 'imdb_id', 'movie_id', 'show_id']));
  const name = value(pick(raw, ['title', 'name', 'original_title', 'original_name', 'label']));
  if (!id || !name) return null;
  const g = pick(raw, ['genres', 'genre_names', 'genre']);
  let genres = Array.isArray(g)
    ? g.map(x => {
      const rawGenre = x && typeof x === 'object' ? value((x as Obj).name) : value(x);
      return /^\d+$/.test(rawGenre) ? TMDB_GENRES[Number(rawGenre)] || '' : rawGenre;
    }).filter(Boolean)
    : typeof g === 'string' ? g.split(',').map(x => x.trim()).filter(Boolean) : [];
  // Les listes TMDB utilisent souvent genre_ids au lieu des noms de genres.
  if (!genres.length) {
    const ids = pick(raw, ['genre_ids', 'genreIds']);
    if (Array.isArray(ids)) genres = ids.map(id => TMDB_GENRES[Number(id)]).filter((name): name is string => !!name);
  }
  const date = value(pick(raw, ['release_date', 'first_air_date', 'year', 'releaseInfo']));
  const rating = pick(raw, ['rating', 'vote_average', 'imdbRating', 'score']);
  return {
    id, name, type, raw, genres,
    year: date.match(/\b(?:19|20)\d{2}\b/)?.[0],
    rating: rating === undefined ? '' : Number.isFinite(Number(rating)) ? Number(rating).toFixed(1) : value(rating),
    poster: image(pick(raw, ['poster', 'poster_path', 'posterPath', 'image', 'cover'])),
    background: image(pick(raw, ['backdrop', 'backdrop_path', 'backdropPath', 'background']), 'w1280'),
    description: value(pick(raw, ['overview', 'description', 'plot', 'summary'])),
  };
}
function arrayOf(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  const o = data as Obj;
  for (const k of ['items', 'results', 'movies', 'shows', 'streams', 'episodes', 'seasons', 'files', 'data', 'list', 'entries', 'metas']) {
    const v = o[k];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      const nested = arrayOf(v);
      if (nested.length) return nested;
    }
  }
  return [];
}
function dedupe(items: Item[]) {
  const seen = new Set<string>();
  return items.filter(x => {
    const k = `${x.type}:${x.id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
function pathWithQuery(path: string, params: Record<string, string | number | undefined>) {
  const q = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== '') q.set(k, String(v)); });
  const suffix = q.toString();
  return suffix ? `${path}?${suffix}` : path;
}
function apiError(data: unknown, fallback: string) {
  if (data && typeof data === 'object') {
    const outer = data as Obj;
    const inner = outer.error && typeof outer.error === 'object' ? outer.error as Obj : outer;
    const message = value(pick(inner, ['message', 'detail', 'description']));
    if (message) return message;
  }
  return fallback;
}
async function elementRequest<T>(
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const bodyText = body === undefined ? undefined : JSON.stringify(body);
  if (isNative) {
    const response = await Elementum.request({ path, method, ...(bodyText === undefined ? {} : { body: bodyText }) });
    let data: unknown = null;
    try { data = response.body ? JSON.parse(response.body) as unknown : null; } catch { data = response.body; }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(apiError(data, `Elementum HTTP ${response.status}`));
    }
    return data as T;
  }
  const response = await fetch(`${API_BASE}${path}`, {
    method, signal,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Elementum-UI-Client': 'crb-iptv' },
    ...(bodyText === undefined ? {} : { body: bodyText }),
  });
  const raw = await response.text();
  let data: unknown = null;
  try { data = raw ? JSON.parse(raw) as unknown : null; } catch { data = raw; }
  if (!response.ok) throw new Error(apiError(data, `Elementum HTTP ${response.status}`));
  return data as T;
}
function pages(data: unknown) {
  if (!data || typeof data !== 'object') return undefined;
  const n = Number(pick(data as Obj, ['total_pages', 'totalPages', 'pages']));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
function totalResults(data: unknown) {
  if (!data || typeof data !== 'object') return undefined;
  const n = Number(pick(data as Obj, ['total_results', 'totalResults', 'total']));
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}
function parseEpisodes(data: unknown, fallback: number): Episode[] {
  return arrayOf(data).flatMap((v, i) => {
    if (!v || typeof v !== 'object') return [];
    const o = v as Obj;
    const season = Number(pick(o, ['season_number', 'season']) ?? fallback);
    const episode = Number(pick(o, ['episode_number', 'episode', 'number']) ?? i + 1);
    return [{
      id: value(pick(o, ['id', 'tmdb_id'])) || `${season}-${episode}`,
      season, episode, title: value(pick(o, ['title', 'name'])) || `Épisode ${episode}`,
      overview: value(pick(o, ['overview', 'description'])),
    }];
  });
}
function parseStreams(data: unknown): StreamOption[] {
  const seen = new Set<string>();
  return arrayOf(data).flatMap(raw => {
    if (!raw || typeof raw !== 'object') return [];
    const o = raw as Obj;
    const uri = value(pick(o, ['uri', 'url']));
    if (!uri || seen.has(uri)) return [];
    seen.add(uri);
    return [{
      uri,
      name: value(pick(o, ['name', 'title', 'filename'])) || 'Source Elementum',
      provider: value(pick(o, ['provider', 'source', 'tracker'])) || 'Elementum',
      seeds: Number(pick(o, ['seeds', 'seeders']) ?? 0),
      resolution: value(pick(o, ['resolution', 'quality'])),
      size_bytes: Number(pick(o, ['size_bytes', 'sizeBytes', 'size']) ?? 0),
      multi_provider: Boolean(pick(o, ['multi_provider', 'multiProvider'])),
      info_hash: value(pick(o, ['info_hash', 'infoHash'])),
      codec: value(pick(o, ['codec'])), audio: value(pick(o, ['audio'])),
      language: value(pick(o, ['language'])),
      ...(Number(pick(o, ['tmdb_id', 'tmdbId'])) > 0 ? { tmdb_id: Number(pick(o, ['tmdb_id', 'tmdbId'])) } : {}),
    }];
  });
}
/** Normalizes a release title without quality/audio/codec/release-group noise. */
function normalizedTitleTokens(input: string): string[] {
  const noise = /\b(?:2160p|1080p|1080i|720p|576p|480p|4k|8k|uhd|fhd|hd|web[- .]?dl|web[- .]?rip|webrip|bluray|blu[- .]?ray|brrip|bdrip|dvdrip|hdtv|hdr10\+?|dolby[ ._-]?vision|remux|proper|repack|extended|limited|multi|vff|vfq|vf2|vf|truefrench|vosteng|vostfr|vosten|vost|subbed|vo|eng|aac|ac3|eac3|ddp\d?(?:\.\d)?|dts(?:-hd)?|atmos|h\.?264|h\.?265|x26[45]|hevc|av1|10bit|8bit|5\.1|7\.1|2\.0|s\d{1,2}e\d{1,3}|\d{1,2}x\d{1,3})\b/gi;
  return input.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/\.(?=\w)/g, ' ').replace(/[’']/g, ' ').replace(/[^a-z0-9]+/g, ' ')
    .replace(noise, ' ').replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .split(/\s+/).filter(token => token.length > 1 && !['the','a','an','le','la','les','un','une','des','de','du','and','et','of','the'].includes(token));
}
type PackScope = { kind: 'season'; from: number; to: number } | { kind: 'series' };
function seasonPackScope(releaseName: string): PackScope | null {
  const name = releaseName || '';
  if (/\b(?:complete[ ._-]*(?:series|show)|complete[ ._-]*seasons|full[ ._-]*series|all[ ._-]*seasons?|integrale|int[eé]grale|integral|s[eé]rie[ ._-]*compl[eè]te|toutes[ ._-]*les[ ._-]*saisons)\b/i.test(name)) {
    return { kind: 'series' };
  }
  const range = name.match(/\bS0?(\d{1,2})[ ._-]*-[ ._-]*S?0?(\d{1,2})\b/i);
  if (range) return { kind: 'season', from: Number(range[1]), to: Number(range[2]) };
  const season = name.match(/\bS0?(\d{1,2})(?![ ._-]*E0?\d{1,3})\b/i)
    || name.match(/\b(?:season|saison)[ ._-]*0?(\d{1,2})(?![ ._-]*(?:episode|ep)[ ._-]*0?\d{1,3})\b/i);
  return season ? { kind: 'season', from: Number(season[1]), to: Number(season[1]) } : null;
}
function fileMatchesEpisode(fileName: string, episode: Episode): boolean {
  const name = fileName || '';
  const marker = name.match(/\bS0?(\d{1,2})[ ._-]*E0?(\d{1,3})\b/i)
    || name.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  if (marker) return Number(marker[1]) === episode.season && Number(marker[2]) === episode.episode;
  const seasonFolder = name.match(/(?:^|[\\/])(?:season|saison)[ ._-]*0?(\d{1,2})(?:[\\/]|$)/i);
  if (seasonFolder && Number(seasonFolder[1]) !== episode.season) return false;
  if (seasonFolder) {
    const leaf = name.split(/[\\/]/).pop() || name;
    const leadingNumber = leaf.match(/^(?:episode[ ._-]*)?0?(\d{1,3})(?:[ ._-]+|$)/i);
    if (leadingNumber && Number(leadingNumber[1]) === episode.episode) return true;
  }
  const episodeTokens = normalizedTitleTokens(episode.title);
  const fileTokens = new Set(normalizedTitleTokens(name));
  if (!episodeTokens.length) return false;
  const matches = episodeTokens.filter(token => fileTokens.has(token)).length;
  const coverage = matches / episodeTokens.length;
  return matches >= (episodeTokens.length === 1 ? 1 : 2) && coverage >= (episodeTokens.length <= 2 ? 0.75 : 0.5);
}

function sourceMatchesTarget(stream: StreamOption, item: Item, episode?: Episode): boolean {
  const rawAliases = [item.name, value(pick(item.raw, ['original_title','original_name','originalTitle','originalName','title_original']))]
    .map(v => v.trim()).filter(Boolean);
  const candidates = Array.from(new Set(rawAliases)).map(normalizedTitleTokens).filter(tokens => tokens.length > 0);
  if (!candidates.length) return false;
  const sourceName = stream.name || '';

  const sxe = sourceName.match(/\bS(\d{1,2})[ ._-]*E(\d{1,3})\b/i);
  const oneX = sourceName.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  const seasonWord = sourceName.match(/\bseason[ ._-]*(\d{1,2})[ ._-]*episode[ ._-]*(\d{1,3})\b/i);
  const episodeMarker = sxe ? [Number(sxe[1]),Number(sxe[2])] : oneX ? [Number(oneX[1]),Number(oneX[2])] : seasonWord ? [Number(seasonWord[1]),Number(seasonWord[2])] : null;

  // A matching TMDB id is the strongest identity signal. A mismatching id is treated
  // as a soft warning because tracker indexes sometimes attach stale/wrong metadata.
  const mismatchedTmdbId = Boolean(stream.tmdb_id && Number(stream.tmdb_id) !== Number(item.id));
  const packScope = seasonPackScope(sourceName);
  if (episode) {
    if (episodeMarker && (episodeMarker[0] !== episode.season || episodeMarker[1] !== episode.episode)) return false;
    // A S01 / Season 1 torrent is valid for every episode in that season. A complete
    // series pack is valid across seasons; playback will select the matching file.
    if (!episodeMarker && packScope?.kind === 'season' && (episode.season < packScope.from || episode.season > packScope.to)) return false;
    if (!episodeMarker && !packScope && /\bS\d{1,2}\b/i.test(sourceName)) return false;
  } else if (episodeMarker || packScope) return false;
  if (stream.tmdb_id && Number(stream.tmdb_id) === Number(item.id)) return true;

  const sourceTokens = new Set(normalizedTitleTokens(sourceName));
  if (episode && !episodeMarker) {
    const episodeTokens = normalizedTitleTokens(episode.title);
    const episodeMatches = episodeTokens.filter(token => sourceTokens.has(token)).length;
    const episodeCoverage = episodeTokens.length ? episodeMatches / episodeTokens.length : 0;
    const seriesCoverage = candidates.reduce((best, tokens) => Math.max(best, tokens.filter(token => sourceTokens.has(token)).length / tokens.length), 0);
    const episodeThreshold = episodeTokens.length <= 1 ? 1 : episodeTokens.length === 2 ? 0.5 : 0.4;
    if (!(episodeCoverage >= episodeThreshold && seriesCoverage >= 0.4) && seriesCoverage < 0.75) return false;
  }
  let bestCoverage = 0;
  let bestLength = 0;
  let bestMatches = 0;
  for (const tokens of candidates) {
    const matches = tokens.filter(token => sourceTokens.has(token)).length;
    const coverage = matches / tokens.length;
    if (coverage > bestCoverage) { bestCoverage = coverage; bestLength = tokens.length; bestMatches = matches; }
  }

  // C411 release titles can omit subtitles, translate part of a title or use a romanized
  // title. Keep one-word matches exact; use a little more tolerance on longer titles.
  const minimum = bestLength <= 1 ? 1 : bestLength === 2 ? 0.75 : bestLength >= 5 ? 0.50 : 0.60;
  if (bestCoverage < minimum || (bestLength >= 3 && bestMatches < 2)) return false;
  // If the tracker attached a stale TMDB id, retain only a near-exact title match.
  // Release year is deliberately not a hard filter: C411 editions often carry a
  // different year from the TMDB record.
  if (mismatchedTmdbId && bestCoverage < 0.95) return false;
  return true;
}

function formatBytes(bytes?: number) {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return 'Taille inconnue';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / (1024 ** i)).toFixed(i > 1 ? 1 : 0)} ${units[i]}`;
}
function quality(stream: StreamOption) {
  if (stream.resolution) return stream.resolution;
  return stream.name.match(/\b(2160p|1080p|720p|480p|4K|8K)\b/i)?.[0] || stream.codec || 'Qualité non précisée';
}

/**
 * Détection prudente des langues de release. VO/VOST est isolé de l'anglais :
 * une version originale ne signifie pas nécessairement que l'audio est anglais.
 */
function detectStreamLanguage(stream: StreamOption): DetectedStreamLanguage {
  const text = [stream.language, stream.audio, stream.name].filter(Boolean).join(' ')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  const french = /(?:^|[^A-Z0-9])(?:VF|VFF|VFQ|TRUE[ ._-]*FRENCH|FRENCH|FRANCAIS|FRA|FRE|FR)(?:$|[^A-Z0-9])/.test(text);
  const english = /(?:^|[^A-Z0-9])(?:ENGLISH|ENG|EN(?:[-_](?:US|UK|GB|AU|CA))?)(?:$|[^A-Z0-9])/.test(text);
  const original = /(?:^|[^A-Z0-9])(?:VO|VOST|VOSTFR|VOSTEN|VOSTENG|SUBBED)(?:$|[^A-Z0-9])/.test(text);
  if (french && english) return 'multi';
  if (original && !french && !english) return 'vo';
  if (french) return 'fr';
  if (english) return 'en';
  return 'unknown';
}

// Pour l'auto-play d'un épisode : priorité à une piste explicitement FR/MULTI,
// puis au nombre de seeds (la qualité sert uniquement de départage).
function chooseBestAutomaticEpisodeSource(sources: StreamOption[]): StreamOption | undefined {
  if (!sources.length) return undefined;
  const french = sources.filter(source => {
    const language = detectStreamLanguage(source);
    return language === 'fr' || language === 'multi';
  });
  const pool = french.length ? french : sources;
  const qualityScore = (source: StreamOption) => {
    const label = quality(source);
    return /2160p|4k/i.test(label) ? 3 : /1080p/i.test(label) ? 2 : /720p/i.test(label) ? 1 : 0;
  };
  return [...pool].sort((a, b) =>
    Number(b.seeds || 0) - Number(a.seeds || 0) ||
    qualityScore(b) - qualityScore(a)
  )[0];
}
const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

async function waitForElementumReady(timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await elementRequest('/api/system/info');
      return;
    } catch (error) {
      lastError = error;
      await sleep(500);
    }
  }
  throw new Error(`Le serveur API Elementum ne répond pas après ${Math.round(timeoutMs / 1000)} s${lastError instanceof Error ? ` : ${lastError.message}` : ''}`);
}

const neutral = (text: string) => text.replace(/elementum|c411/gi, 'serveur');

export default function VODCatalog({ kind, onBack, engine, initial }: { initial?: Item; kind: Kind; onBack: () => void; engine: 'mpv' | 'exo' }) {
  const searchRun = useRef(0);
  const movie = kind === 'movies';
  const type: MediaType = movie ? 'movie' : 'show';
  const endpoint = movie ? 'movies' : 'shows';

  const [items, setItems] = useState<Item[]>([]);
  const itemsRef = useRef<Item[]>([]);
  const [shown, setShown] = useState(PAGE_SIZE); // nombre de cartes réellement affichées
  const generation = useRef(0); // ignore les réponses d'une recherche dépassée
  const [query, setQuery] = useState('');
  const [searchRevision, setSearchRevision] = useState(0);
  const [selectedGenre, setSelectedGenre] = useState('ALL');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [, setTotal] = useState<number | undefined>();
  const [ready, setReady] = useState(!isNative);
  const [cacheLoaded, setCacheLoaded] = useState(false);

  const [selected, setSelected] = useState<Item | null>(null);
  const [details, setDetails] = useState<Obj | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [seasons, setSeasons] = useState<Season[]>([]);
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const episodeCache = useRef<Map<string, Episode[]>>(new Map());
  const [selectedSeason, setSelectedSeason] = useState(1);
  const [seasonLoading, setSeasonLoading] = useState(false);

  const [streamTarget, setStreamTarget] = useState<{ label: string; episode?: Episode } | null>(null);
  const [streams, setStreams] = useState<StreamOption[]>([]);
  const [streamLanguage, setStreamLanguage] = useState<StreamLanguageFilter>('all');
  const [streamLoading, setStreamLoading] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [playback, setPlayback] = useState<PlaybackSession | null>(null);
  const [pendingPlayback, setPendingPlayback] = useState<PlaybackTarget | null>(null);
  const [playbackBusy, setPlaybackBusy] = useState(false);
  const [playbackMessage, setPlaybackMessage] = useState('');

  const sentinel = useRef<HTMLDivElement | null>(null);
  const [library, setLibrary] = useState<Item[]>([]); // catalogue complet local

  useEffect(() => {
    let active = true;
    const load = () => void readVodCatalog(libraryKey(endpoint)).then(entry => {
      const data = entry?.data as VodLibrary | undefined;
      if (!active || !data?.items.length) return;
      setLibrary(dedupe(data.items.map(v => toItem(v, type)).filter((v): v is Item => !!v)));
    });
    const onUpdate = (event: Event) => { if ((event as CustomEvent).detail === endpoint) load(); };
    load();
    window.addEventListener(LIBRARY_EVENT, onUpdate);
    return () => { active = false; window.removeEventListener(LIBRARY_EVENT, onUpdate); };
  }, [endpoint, type]);
  useEffect(() => { setShown(PAGE_SIZE); }, [query, selectedGenre]);
  const lock = useRef(false);
  const seenIds = useRef<Set<string>>(new Set());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { itemsRef.current = items; }, [items]);

  // Afficher immédiatement la dernière page connue depuis le stockage local de l'appareil.
  useEffect(() => {
    let active = true;
    setCacheLoaded(false);
    void readVodCatalog(`${endpoint}|1|${LANG}`).then(cached => {
      if (!active) return;
      if (cached?.data) {
        const parsed = dedupe(arrayOf(cached.data).map(v => toItem(v, type)).filter((v): v is Item => !!v));
        setItems(parsed);
        setPage(1);
        setTotal(totalResults(cached.data));
        const max = pages(cached.data);
        setHasMore(parsed.length > 0 && (max !== undefined ? max > 1 : parsed.length === PAGE_SIZE));
        seenIds.current = new Set(parsed.map(item => `${item.type}:${item.id}`));
        setLoading(false);
      }
      setCacheLoaded(true);
    }).catch(() => { if (active) setCacheLoaded(true); });
    return () => { active = false; };
  }, [endpoint, type]);

  useEffect(() => {
    if (!isNative) return;
    let active = true;
    void (async () => {
      try {
        const status = await Elementum.status();
        if (!status.running) await Elementum.start();
        // start() confirms process creation, not that the HTTP API is listening yet.
        await waitForElementumReady();
        try {
          const diagnostic = await Elementum.inspectLibtorrentConfig();
          console.info('[CRB-Elementum-DIAG]', diagnostic);
        } catch (diagnosticError) {
          console.warn('[CRB-Elementum-DIAG] Inspection impossible', diagnosticError);
        }
        if (active) setReady(true);
      } catch (e) {
        if (active) {
          setError(itemsRef.current.length ? 'Catalogue local disponible : le service est momentanément indisponible.' : `Chargement des films impossible : ${e instanceof Error ? e.message : value(e) || 'erreur inconnue'}`);
          setLoading(false);
        }
      }
    })();
    return () => { active = false; };
  }, []);

  const loadPage = useCallback(async (next: number, replace: boolean, search: string, signal?: AbortSignal) => {
    if (!replace && lock.current) return;
    lock.current = true;
    if (replace) { generation.current++; setShown(PAGE_SIZE); }
    const mine = generation.current;
    if (replace) seenIds.current.clear();
    if (replace) setLoading(true); else setLoadingMore(true);
    setError('');
    try {
      // Les pages déjà consultées sont relues depuis IndexedDB avant la validation réseau.
      if (!replace && !search.trim()) {
        const cachedPage = await readVodCatalog(`${endpoint}|${next}|${LANG}`);
        if (cachedPage?.data && mine === generation.current) {
          const cachedItems = dedupe(arrayOf(cachedPage.data).map(v => toItem(v, type)).filter((v): v is Item => !!v));
          const cachedBatch = cachedItems.filter(item => {
            const id = `${item.type}:${item.id}`;
            if (seenIds.current.has(id)) return false;
            seenIds.current.add(id);
            return true;
          });
          if (cachedBatch.length) setItems(old => dedupe([...old, ...cachedBatch]));
          setPage(next);
          const cachedMax = pages(cachedPage.data);
          setTotal(totalResults(cachedPage.data));
          setHasMore(cachedItems.length > 0 && (cachedMax !== undefined ? next < cachedMax : cachedItems.length === PAGE_SIZE));
        }
      }
      const url = search.trim()
        ? pathWithQuery('/api/search', { query: search.trim(), type, page: next, limit: PAGE_SIZE, lang: LANG })
        : pathWithQuery(`/api/${endpoint}/lists/trending`, { page: next, limit: PAGE_SIZE, lang: LANG });
      const payload = await elementRequest<unknown>(url, 'GET', undefined, signal);
      if (mine !== generation.current) return;
      if (!search.trim() && next <= 20) void writeVodCatalog(`${endpoint}|${next}|${LANG}`, payload);
      const parsed = dedupe(arrayOf(payload).map(v => toItem(v, type)).filter((v): v is Item => !!v));
      const batch = parsed.filter(item => {
        const id = `${item.type}:${item.id}`;
        if (seenIds.current.has(id)) return false;
        seenIds.current.add(id);
        return true;
      });
      setItems(old => replace ? batch : dedupe([...old, ...batch]));
      setPage(next);
      const max = pages(payload);
      const count = totalResults(payload);
      setTotal(count);
      // Elementum's Page contract can return fewer than `limit` entries after TMDB filtering.
      // Use total_pages as the pagination source instead of stopping at the first short page.
      setHasMore(parsed.length > 0 && (max !== undefined ? next < max : parsed.length === PAGE_SIZE));
      if (!batch.length && replace) setError(search.trim() ? 'Aucun résultat trouvé.' : 'Aucun titre disponible.');
    } catch (e) {
      if (mine !== generation.current) return;
      if (!(e instanceof DOMException && e.name === 'AbortError')) {
        setError(itemsRef.current.length ? 'Connexion au catalogue indisponible : affichage de la bibliothèque locale.' : `Catalogue : ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      if (mine === generation.current) {
        lock.current = false;
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [endpoint, type]);

  useEffect(() => {
    if (!ready || !cacheLoaded) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      lock.current = false;
      seenIds.current.clear();
      if (query.trim()) setItems([]);
      setPage(0); setTotal(undefined); setHasMore(true);
      void loadPage(1, true, query, controller.signal);
    }, query.trim() ? 400 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [ready, cacheLoaded, query, loadPage]);

  async function fetchSeasonEpisodes(id: string, season: number): Promise<Episode[]> {
    const cacheKey = `${id}:${season}`;
    const cached = episodeCache.current.get(cacheKey);
    if (cached) return cached;
    const data = await elementRequest<unknown>(`/api/shows/${encodeURIComponent(id)}/seasons/${season}?lang=${encodeURIComponent(LANG)}`);
    const parsed = parseEpisodes(data, season).sort((a, b) => a.episode - b.episode);
    episodeCache.current.set(cacheKey, parsed);
    return parsed;
  }

  async function loadSeason(id: string, season: number): Promise<Episode[]> {
    setSeasonLoading(true);
    try {
      const parsed = await fetchSeasonEpisodes(id, season);
      setEpisodes(parsed);
      return parsed;
    } catch (e) {
      setEpisodes([]);
      setError(`Saison ${season} : ${e instanceof Error ? e.message : String(e)}`);
      return [];
    } finally { setSeasonLoading(false); }
  }

  async function collectPlayerEpisodes(item: Item): Promise<NativeEpisode[]> {
    if (item.type !== 'show') return [];
    const seasonNumbers = Array.from(new Set(seasons.map(season => season.season).filter(season => season > 0))).sort((a, b) => a - b);
    const gathered: Episode[] = [];
    // Fetch season lists in small batches so Elementum remains responsive on TV boxes.
    for (let index = 0; index < seasonNumbers.length; index += 3) {
      const batch = await Promise.all(seasonNumbers.slice(index, index + 3).map(async season => {
        try { return await fetchSeasonEpisodes(item.id, season); } catch { return []; }
      }));
      gathered.push(...batch.flat());
    }
    // Keep the season currently visible as a fallback if an API request for another
    // season succeeded while the current season was temporarily unavailable.
    gathered.push(...episodes);
    const unique = new Map<string, Episode>();
    for (const ep of gathered) unique.set(`${ep.season}:${ep.episode}`, ep);
    return Array.from(unique.values()).sort((a, b) => a.season - b.season || a.episode - b.episode)
      .map(ep => ({ id: ep.id, season: ep.season, episode: ep.episode, title: ep.title }));
  }

  async function searchStreams(item: Item, episode?: Episode): Promise<StreamOption[]> {
    const run = ++searchRun.current;
    setStreamTarget({ label: episode ? `${item.name} · S${String(episode.season).padStart(2, '0')}E${String(episode.episode).padStart(2, '0')} · ${episode.title}` : item.name, episode });
    setStreams([]); setStreamLanguage('all'); setStreamError(''); setStreamLoading(true); setPlayback(null); setPendingPlayback(null); setPlaybackMessage('');
    const matchingItem: Item = details && selected?.id === item.id
      ? { ...item, raw: { ...item.raw, ...details } }
      : item;
    const path = episode
      ? `/api/shows/${encodeURIComponent(item.id)}/seasons/${episode.season}/episodes/${episode.episode}/streams`
      : `/api/movies/${encodeURIComponent(item.id)}/streams`;
    try {
      const year = item.year ? ` ${item.year}` : '';
      const alternateTitles = pick(matchingItem.raw, ['also_known_as', 'alternative_title', 'alternative_name']);
      const rawAliases = Array.from(new Set([
        item.name,
        value(pick(matchingItem.raw, ['original_title', 'original_name', 'originalTitle', 'originalName', 'title_original'])),
        ...(Array.isArray(alternateTitles) ? alternateTitles.map(value) : [value(alternateTitles)]),
      ].map(alias => String(alias || '').trim()).filter(Boolean)));
      const episodeQuery = episode ? ` S${String(episode.season).padStart(2, '0')}E${String(episode.episode).padStart(2, '0')}` : '';
      const cleanQuery = (alias: string) => alias.replace(/[’']/g, ' ').replace(/[:;,.!?()[\]{}]+/g, ' ').replace(/\s+/g, ' ').trim();
      // Search the localized title, the same title without year, then the original/alternate
      // title. The C411 website's fuzzy search often finds releases that an exact year query misses.
      // Keep the title variants sequential; one additional title-only query checks season/series packs.
      const firstAlias = rawAliases[0] || item.name;
      const otherAliases = rawAliases.slice(1);
      const c411Queries = Array.from(new Set([
        `${cleanQuery(firstAlias)}${year}${episodeQuery}`.trim(),
        `${cleanQuery(firstAlias)}${episodeQuery}`.trim(),
        ...otherAliases.map(alias => `${cleanQuery(alias)}${episodeQuery}`.trim()),
      ].filter(Boolean))).slice(0, 3);
      const c411SearchRequests = [
        ...c411Queries.map(query => ({ query, episodeSpecific: Boolean(episode) })),
        ...(episode && cleanQuery(firstAlias) && !c411Queries.includes(cleanQuery(firstAlias))
          ? [{ query: cleanQuery(firstAlias), episodeSpecific: false }] : []),
      ];
      const found: StreamOption[] = [];
      let failures = 0;
      const rank = (x: StreamOption) => (/2160p|4k/i.test(quality(x)) ? 3 : /1080p/i.test(quality(x)) ? 2 : /720p/i.test(quality(x)) ? 1 : 0) * 1e6
        + (Number(x.seeds) > 0 ? 5e6 : 0) + Number(x.seeds || 0);
      const matching = () => found.filter(stream => sourceMatchesTarget(stream, matchingItem, episode));
      const sortedMatches = () => Array.from(new Map(matching().map(stream => [stream.info_hash?.toLowerCase() || stream.uri, stream])).values()).sort((a, b) => rank(b) - rank(a));
      const publish = (more: StreamOption[]) => {
        if (run !== searchRun.current) return;
        found.push(...more);
        setStreams(sortedMatches());
      };
      const failed = (reason: unknown) => { failures++; console.warn('[CRB-SOURCES]', reason); };
      const searchC411 = async () => {
        if (!isNative) return;
        for (let queryIndex = 0; queryIndex < c411SearchRequests.length; queryIndex++) {
          const request = c411SearchRequests[queryIndex];
          const c411Query = request.query;
          if (run !== searchRun.current) return;
          try {
            const toOptions = (sources: C411SearchSource[]) => sources.map(source => ({
              uri: source.uri,
              name: source.name,
              provider: 'C411',
              seeds: Number(source.seeds || 0),
              size_bytes: Number(source.size_bytes || 0),
              info_hash: source.info_hash || '',
              ...(source.tmdb_id ? { tmdb_id: source.tmdb_id } : {}),
            }));
            const episodeArgs = episode ? (request.episodeSpecific
              ? { season: episode.season, episode: episode.episode }
              // C411's native TV search validates these fields, but the Torznab query itself
              // is generic. Episode 0 lets us retrieve S01/Season 1/complete-series packs.
              : { season: episode.season, episode: 0 }) : {};
            const result = await Elementum.searchC411({ query: c411Query, category: movie ? 2000 : 5000, tmdbId: Number(item.id), ...episodeArgs });
            publish(toOptions(result.sources || []));
            // Torznab may cap responses at 100 rows. Fetch another page when a query is full
            // and some results are still being filtered by local title matching.
            if ((result.sources || []).length >= 95 && matching().length < 3 && run === searchRun.current) {
              const next = await Elementum.searchC411({ query: c411Query, category: movie ? 2000 : 5000, tmdbId: Number(item.id), offset: 100, ...episodeArgs });
              publish(toOptions(next.sources || []));
            }
            if (run !== searchRun.current) break;
          } catch (error) {
            failed(error);
            const message = error instanceof Error ? error.message : String(error);
            if (/401|403|clé api/i.test(message)) break;
          }
        }
      };

      await Promise.all([
        elementRequest<unknown>(path).then(data => publish(parseStreams(data)), failed),
        searchC411(),
      ]);
      if (run !== searchRun.current) return [];
      const final = sortedMatches();
      if (!final.length) setStreamError(failures ? 'La recherche a échoué. Réessaie.' : 'Aucune source disponible.');
      return final;
    } catch (e) {
      setStreamError(`Recherche des sources impossible : ${e instanceof Error ? e.message : String(e)}`);
      return [];
    } finally { if (run === searchRun.current) setStreamLoading(false); }
  }

  useEffect(() => { if (initial) void openDetails(initial); }, []);
  // Fiche : on démarre en haut. Retour : le focus revient sur l'affiche ouverte.
  const lastOpened = useRef('');
  useEffect(() => {
    if (streamTarget?.episode) document.querySelector('.vod-streams')?.scrollIntoView({ block: 'nearest' });
  }, [streamTarget]);
  useEffect(() => {
    if (selected) {
      lastOpened.current = `Ouvrir ${selected.name}`;
      document.querySelector('.app-content')?.scrollTo(0, 0);
      document.querySelector<HTMLButtonElement>('.vod-back')?.focus();
    } else if (lastOpened.current) {
      const card = Array.from(document.querySelectorAll<HTMLButtonElement>('.vod-card-button'))
        .find(b => b.getAttribute('aria-label') === lastOpened.current);
      card?.focus();
      card?.scrollIntoView({ block: 'center' });
    }
  }, [selected]);
  function closeSources() {
    searchRun.current++;
    setStreamTarget(null); setStreams([]); setStreamError(''); setStreamLoading(false);
  }
  function goBack() {
    if (!selected) { onBack(); return; }
    if (streamTarget?.episode) {
      const current = document.querySelector<HTMLButtonElement>('.vod-episode-list button.active');
      // Depuis les sources : d'abord revenir à l'épisode.
      if (document.activeElement?.closest('.vod-split-sources') || !current?.offsetParent) {
        if (current?.offsetParent) current.focus();
        else { closeSources(); window.setTimeout(() => document.querySelector<HTMLButtonElement>('.vod-episode-list button')?.focus()); }
        return;
      }
    }
    void cancelPlayback(); closeSources();
    if (initial?.id === selected.id) { onBack(); return; } // ouvert depuis l'accueil
    setSelected(null); setDetails(null); setEpisodes([]); setSeasons([]);
  }
  useEffect(() => {
    const w = window as Window & { crbVodBack?: () => boolean };
    w.crbVodBack = () => { if (!selected) return false; goBack(); return true; };
    return () => { delete w.crbVodBack; };
  });
  const hasStreams = streams.length > 0;
  useEffect(() => {
    if (!hasStreams || document.documentElement.dataset.input !== 'keys') return;
    const active = document.activeElement;
    if (active === document.body || active?.matches('.vod-episode-list button.active'))
      document.querySelector<HTMLButtonElement>('.vod-stream-play')?.focus();
  }, [hasStreams]);
  const [provider, setProvider] = useState(0);
  const [providerItems, setProviderItems] = useState<Item[]>([]);
  const [providerNote, setProviderNote] = useState('');
  const [providerOptions, setProviderOptions] = useState<ProviderOption[]>(() =>
    PROVIDERS.map(([name, id, color, logo]) => ({ name, id, color, logo, fallbackLogo: logo }))
  );
  useEffect(() => {
    let active = true;
    void getProviderOptions('FR').then(options => { if (active && options.length) setProviderOptions(options); }).catch(() => {});
    return () => { active = false; };
  }, []);
  function pickProvider(id: number) {
    if (!tmdbKey()) { setProviderNote('Filtre par plateforme indisponible : clé TMDB absente de cette version.'); return; }
    const next = provider === id ? 0 : id;
    setProvider(next); setProviderItems([]); setProviderNote(next ? 'Chargement…' : '');
    if (next) void discover(kind === 'movies', next, 5)
      .then(list => { setProviderItems(list.map(v => toItem(v, kind === 'movies' ? 'movie' : 'show')).filter((i): i is Item => !!i)); setProviderNote(''); })
      .catch(e => setProviderNote(e.message));
  }

  async function openDetails(item: Item) {
    episodeCache.current.clear();
    setSelected(item); setDetails(null); setSeasons([]); setEpisodes([]); setDetailLoading(true); setError('');
    setStreamTarget(null); setStreams([]); setStreamError(''); setPlayback(null); setPendingPlayback(null);
    try {
      const data = await elementRequest<unknown>(`/api/${endpoint}/${encodeURIComponent(item.id)}?lang=${encodeURIComponent(LANG)}`);
      const outer = data && typeof data === 'object' ? data as Obj : {};
      const nested = pick(outer, [movie ? 'movie' : 'show', 'details', 'result', 'data']);
      const detail = nested && typeof nested === 'object' ? nested as Obj : outer;
      setDetails(detail);
      if (!movie) {
        const summary = pick(detail, ['seasons', 'season_list']);
        const parsed = Array.isArray(summary) ? summary.flatMap((s, i) => {
          if (!s || typeof s !== 'object') return [];
          const number = Number(pick(s as Obj, ['season_number', 'season', 'number']) ?? i);
          return Number.isFinite(number) && number >= 0
            ? [{ season: number, name: value(pick(s as Obj, ['name', 'title'])) || `Saison ${number}` }]
            : [];
        }) : [];
        setSeasons(parsed);
        const first = parsed.find(s => s.season > 0)?.season ?? 1;
        setSelectedSeason(first);
        if (parsed.length) await loadSeason(item.id, first);
      } else {
        // Merge detail metadata (including original title aliases) before source matching.
        const searchableItem: Item = { ...item, raw: { ...item.raw, ...detail } };
        void searchStreams(searchableItem);
      }
    } catch (e) {
      setError(`Détails indisponibles : ${e instanceof Error ? e.message : String(e)}`);
    } finally { setDetailLoading(false); }
  }

  async function stopSession(id: string) {
    try { await elementRequest(`/api/playback/${encodeURIComponent(id)}`, 'DELETE'); } catch { /* best-effort cleanup */ }
  }

  async function startPlayback(target: PlaybackTarget, fileIndex?: number) {
    if (!isNative) {
      setStreamError('La lecture native MPV / ExoPlayer est disponible dans l’application Android.');
      return;
    }
    setPlaybackBusy(true); setStreamError(''); setPlaybackMessage('Chargement…');
    let session: PlaybackSession | null = null;
    let followUpEpisode: Episode | undefined;
    try {
      const playerEpisodes = target.item.type === 'show' ? await collectPlayerEpisodes(target.item) : [];
      const requestBody: Obj = {
        type: target.episode ? 'episode' : 'movie',
        tmdb_id: Number(target.item.id),
        uri: target.stream.uri,
        ...(target.episode ? { season: target.episode.season, episode: target.episode.episode } : {}),
        ...(fileIndex === undefined ? {} : { file_index: fileIndex }),
      };
      session = await elementRequest<PlaybackSession>('/api/playback', 'POST', requestBody);
      if (!session?.id) throw new Error('Elementum n’a pas renvoyé d’identifiant de session.');
      if (session.state === 'choosing_file') {
        const matchingFile = target.episode && fileIndex === undefined
          ? (session.files || []).find(file => fileMatchesEpisode(file.name, target.episode!))
          : undefined;
        if (matchingFile) {
          await stopSession(session.id);
          setPlayback(null); setPendingPlayback(null);
          setPlaybackMessage(`Épisode S${String(target.episode!.season).padStart(2, '0')}E${String(target.episode!.episode).padStart(2, '0')} détecté dans le torrent…`);
          return await startPlayback(target, matchingFile.index);
        }
        setPlayback(session); setPendingPlayback(target); setPlaybackMessage('Choisis le fichier vidéo à lire.');
        return;
      }
      if (session.state === 'error') throw new Error(session.error?.message || 'Elementum a refusé cette source.');
      if (session.state === 'stopped') throw new Error('La session Elementum a été arrêtée.');

      setPlayback(session); setPendingPlayback(target);
      setPlaybackMessage('Ouverture du lecteur · préparation du flux…');
      let liveId = session.id;
      let switching = false;
      // Changement d'épisode demandé par le lecteur : il reste ouvert.
      const switchEpisode = async (season: number, number: number) => {
        if (switching) return;
        switching = true;
        let nextId = '';
        try {
          const found = playerEpisodes.find(ep => ep.season === season && ep.episode === number);
          if (!found) throw new Error('Épisode introuvable.');
          const stream = chooseBestAutomaticEpisodeSource(await searchStreams(target.item, found as Episode));
          if (!stream) throw new Error('Aucune source pour cet épisode.');
          const body: Obj = { type: 'episode', tmdb_id: Number(target.item.id), uri: stream.uri, season, episode: number };
          let next = await elementRequest<PlaybackSession>('/api/playback', 'POST', body);
          if (next.state === 'choosing_file') {
            const file = (next.files || []).find(f => fileMatchesEpisode(f.name, found as Episode));
            await stopSession(next.id);
            if (!file) throw new Error('Fichier de l’épisode introuvable dans la source.');
            next = await elementRequest<PlaybackSession>('/api/playback', 'POST', { ...body, file_index: file.index });
          }
          nextId = next.id;
          if (next.state === 'error' || next.state === 'stopped') throw new Error('Source refusée.');
          await NativePlayer.switchEpisode({ sessionId: nextId, title: `${target.item.name} - ${found.title}`,
            vodInfo: { kind: target.item.type, tmdbId: target.item.id, name: target.item.name, season, episode: number, episodes: playerEpisodes } });
          const previous = liveId;
          liveId = nextId;
          setSelectedSeason(season);
          setEpisodes(playerEpisodes.filter(ep => ep.season === season) as Episode[]);
          await stopSession(previous);
        } catch (e) {
          if (nextId && nextId !== liveId) await stopSession(nextId);
          await NativePlayer.switchEpisode({ error: e instanceof Error ? e.message : String(e) }).catch(() => {});
        } finally { switching = false; }
      };
      const episodeListener = await NativePlayer.addListener('episodeRequest', e => void switchEpisode(e.season, e.episode));
      const title = target.episode ? `${target.item.name} - ${target.episode.title}` : target.item.name;
      const result = await NativePlayer.playElementum({
        sessionId: session.id, title, engine,
        vodInfo: {
          kind: target.item.type,
          tmdbId: target.item.id,
          name: target.item.name,
          ...(target.episode ? { season: target.episode.season, episode: target.episode.episode } : {}),
          ...(playerEpisodes.length ? { episodes: playerEpisodes } : {}),
        },
      });
      await episodeListener.remove();
      await stopSession(liveId);
      setPlayback(null); setPendingPlayback(null); setPlaybackMessage('Lecture terminée.');
      if (target.item.type === 'show' && result?.action && result.season && result.episode) {
        const seasonList = playerEpisodes.filter(ep => ep.season === result.season);
        const chosen = seasonList.find(ep => ep.episode === result.episode);
        if (chosen) {
          followUpEpisode = { id: chosen.id, season: chosen.season, episode: chosen.episode, title: chosen.title };
          if (selectedSeason !== chosen.season) {
            setSelectedSeason(chosen.season);
            setEpisodes(playerEpisodes.filter(ep => ep.season === chosen.season).map(ep => ({ ...ep })));
          }
        } else {
          const loaded = await loadSeason(target.item.id, result.season);
          followUpEpisode = loaded.find(ep => ep.episode === result.episode);
          setSelectedSeason(result.season);
        }
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setStreamError(`Lecture impossible : ${message}`);
      setPlaybackMessage('');
      if (session?.id) await stopSession(session.id);
      setPlayback(null); setPendingPlayback(null);
    } finally { if (mounted.current) setPlaybackBusy(false); }

    if (followUpEpisode && mounted.current) {
      setPlaybackMessage(`Recherche des sources pour S${String(followUpEpisode.season).padStart(2, '0')}E${String(followUpEpisode.episode).padStart(2, '0')}…`);
      const nextSources = await searchStreams(target.item, followUpEpisode);
      const preferredSource = chooseBestAutomaticEpisodeSource(nextSources);
      if (preferredSource && mounted.current) {
        const hasFrench = ['fr', 'multi'].includes(detectStreamLanguage(preferredSource));
        setPlaybackMessage(hasFrench
          ? `Source française sélectionnée · ${preferredSource.seeds || 0} seeds…`
          : `Aucune source française identifiée · meilleure source disponible (${preferredSource.seeds || 0} seeds)…`);
        await startPlayback({ item: target.item, episode: followUpEpisode, stream: preferredSource });
      } else if (mounted.current) {
        setStreamError('Aucune source trouvée pour cet épisode. Choisis une autre source dans la liste.');
        setPlaybackMessage('');
      }
    }
  }

  async function chooseFile(file: PlaybackFile) {
    if (!pendingPlayback) return;
    const previousSessionId = playback?.id;
    setPlayback(null);
    if (previousSessionId) await stopSession(previousSessionId);
    // The cached C411 .torrent descriptor remains on-device for this second POST.
    await startPlayback(pendingPlayback, file.index);
  }

  async function cancelPlayback() {
    const id = playback?.id;
    setPlayback(null); setPendingPlayback(null); setPlaybackMessage('');
    if (id) await stopSession(id);
  }

  // Recherche instantanée sur tout le catalogue, complétée par les résultats du serveur.
  const catalog = useMemo(() => {
    const fold = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const q = fold(query.trim());
    if (!q) return (library.length ? library : items).filter(released);
    const local = library.filter(item => fold(`${item.name} ${value(item.raw.original_title)} ${value(item.raw.original_name)}`).includes(q));
    return dedupe([...local, ...items]).filter(released);
  }, [library, items, query]);
  const genreOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of catalog) for (const genre of item.genres) {
      const label = genre.trim();
      if (label) counts.set(label, (counts.get(label) || 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => a.label.localeCompare(b.label, 'fr'));
  }, [catalog]);
  const releaseDate = (item: Item) => value(pick(item.raw, ['release_date', 'first_air_date']));
  const newItems = useMemo(() => catalog.filter(item => releaseDate(item) >= NEW_SINCE)
    .sort((x, y) => releaseDate(y).localeCompare(releaseDate(x))), [catalog]);
  const filteredItems = useMemo(() => selectedGenre === NEW_GENRE ? newItems : selectedGenre === 'ALL'
    ? catalog
    : catalog.filter(item => item.genres.some(genre => genre.toLocaleLowerCase('fr') === selectedGenre.toLocaleLowerCase('fr'))),
  [catalog, selectedGenre, newItems]);
  const loadNext = useCallback(() => {
    if (selected) return;
    if (shown < filteredItems.length) { setShown(n => n + PAGE_SIZE); return; }
    if (library.length && !query.trim()) return; // tout est déjà sur l'appareil
    if (!ready || loading || loadingMore || lock.current || !hasMore || page === 0 || error) return;
    setShown(n => n + PAGE_SIZE);
    void loadPage(page + 1, false, query);
  }, [ready, loading, loadingMore, hasMore, selected, loadPage, page, query, shown, filteredItems.length, library.length, error]);

  useEffect(() => {
    const node = sentinel.current;
    if (!node || selected) return;
    const observer = new IntersectionObserver(entries => {
      if (entries[0]?.isIntersecting) loadNext();
    }, { rootMargin: '300px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [loadNext, filteredItems.length, selected]);

  const visibleStreams = useMemo(() => streams.filter(stream => {
    if (streamLanguage === 'all') return true;
    const detected = detectStreamLanguage(stream);
    return detected === streamLanguage || (detected === 'multi' && (streamLanguage === 'fr' || streamLanguage === 'en'));
  }), [streams, streamLanguage]);
  const streamLanguageCounts = useMemo(() => {
    let fr = 0; let en = 0; let vo = 0; let unknown = 0;
    for (const stream of streams) {
      const detected = detectStreamLanguage(stream);
      if (detected === 'fr' || detected === 'multi') fr++;
      if (detected === 'en' || detected === 'multi') en++;
      if (detected === 'vo') vo++;
      if (detected === 'unknown') unknown++;
    }
    return { fr, en, vo, unknown };
  }, [streams]);
  const sortedSeasons = useMemo(() => seasons.slice().sort((a, b) => a.season - b.season), [seasons]);
  const detailName = value(pick(details || {}, ['title', 'name'])) || selected?.name || '';
  const detailDescription = value(pick(details || {}, ['overview', 'description', 'plot'])) || selected?.description || '';
  const detailRatingValue = pick(details || {}, ['vote_average', 'rating', 'imdbRating', 'score']) ?? selected?.rating;
  const detailRating = detailRatingValue === undefined || detailRatingValue === '' ? '' : Number.isFinite(Number(detailRatingValue)) ? Number(detailRatingValue).toFixed(1) : value(detailRatingValue);
  const poster = image(pick(details || {}, ['poster', 'poster_path'])) || selected?.poster;
  const backdrop = image(pick(details || {}, ['backdrop', 'backdrop_path']), 'w1280') || selected?.background;

  const sourcesPanel = (
    <section className="vod-streams">
      <header className="vod-stream-heading"><div><h3>Sources disponibles</h3>{streamTarget && <p>{streamTarget.label}</p>}</div>
        {streamTarget && <button className="vod-refresh" title="Relancer la recherche" disabled={streamLoading || playbackBusy} onClick={() => selected && void searchStreams(selected, streamTarget.episode)}><RefreshCw size={16}/></button>}
      </header>
      {streamLoading && <p className="vod-loading"><RefreshCw className="vod-spin"/> Recherche des sources en cours…</p>}
      {streamError && <div className="vod-error">{neutral(streamError)}</div>}
      {streams.length > 0 && <>
        <nav className="vod-stream-language" aria-label="Filtrer les sources par langue">
        <button type="button" className={streamLanguage === 'all' ? 'active' : ''} onClick={() => setStreamLanguage('all')}>Toutes <small>{streams.length}</small></button>
        <button type="button" className={streamLanguage === 'fr' ? 'active' : ''} onClick={() => setStreamLanguage('fr')}>🇫🇷 Français <small>{streamLanguageCounts.fr}</small></button>
        <button type="button" className={streamLanguage === 'en' ? 'active' : ''} onClick={() => setStreamLanguage('en')}>🇬🇧 English <small>{streamLanguageCounts.en}</small></button>
        <button type="button" className={streamLanguage === 'vo' ? 'active' : ''} onClick={() => setStreamLanguage('vo')}>VO / VOST <small>{streamLanguageCounts.vo}</small></button>
        </nav>
        {visibleStreams.length > 0 ? <div className="vod-stream-list">{visibleStreams.map((stream, index) => <article className="vod-stream" key={`${stream.uri}:${index}`}>
        <div className="vod-stream-main"><strong title={stream.name}>{stream.name}</strong><small>{quality(stream)} · {formatBytes(stream.size_bytes)}</small>
        {streamTarget?.episode && (() => { const scope = seasonPackScope(stream.name); return scope && (scope.kind === 'series' || (streamTarget.episode!.season >= scope.from && streamTarget.episode!.season <= scope.to)) ? <small className="vod-stream-pack-label">{scope.kind === 'series' ? 'TORRENT SÉRIE COMPLÈTE' : `TORRENT SAISON ${String(scope.from).padStart(2, '0')}${scope.to !== scope.from ? `–${String(scope.to).padStart(2, '0')}` : ''}`} · épisode sélectionné automatiquement</small> : null; })()}
        <span className="vod-stream-stats"><span><Wifi size={13}/> {stream.seeds ?? 0} seeds</span>{stream.multi_provider && <span>Multi-provider</span>}</span>
        {(stream.codec || stream.audio || stream.language) && <small>{[stream.codec, stream.audio, stream.language].filter(Boolean).join(' · ')}</small>}
        <small className={`vod-stream-language-label lang-${detectStreamLanguage(stream)}`}>{({ fr: 'FRANÇAIS', en: 'ENGLISH', vo: 'VERSION ORIGINALE', multi: 'MULTI FR/EN', unknown: 'LANGUE NON IDENTIFIÉE' } as const)[detectStreamLanguage(stream)]}</small>
        </div>
        <button type="button" className="vod-stream-play" aria-label={`Lire ${stream.name}`} disabled={playbackBusy} onClick={() => selected && void startPlayback({ item: selected, episode: streamTarget?.episode, stream })}><Play size={15} fill="currentColor"/> Lire</button>
      </article>)}</div> : <p className="vod-empty">Aucune source identifiée comme {streamLanguage === 'fr' ? 'française' : streamLanguage === 'en' ? 'anglaise' : 'en version originale'}. Essaie « Toutes » pour voir les sources dont la langue n’est pas indiquée.</p>}
      </>}
      {playbackMessage && <div className="vod-playback-status"><RefreshCw size={15} className={playbackBusy ? 'vod-spin' : ''}/>{playbackMessage}
        {playback && playback.state === 'choosing_file' && <button type="button" onClick={() => void cancelPlayback()}><X size={14}/> Annuler</button>}
      </div>}
      {playback?.state === 'choosing_file' && <div className="vod-files"><h4>Choisir le fichier vidéo</h4>{(playback.files || []).map(file => <button type="button" key={file.index} disabled={playbackBusy} onClick={() => void chooseFile(file)}>
        <span><strong>{file.name}</strong><small><HardDrive size={12}/> {formatBytes(file.size_bytes)}</small></span><Play size={16} fill="currentColor"/>
      </button>)}</div>}
    </section>
  );

  const [sort, setSort] = useState<SortKey>('rating');
  const [genreId, setGenreId] = useState(0);
  const tmdb = useTmdbCatalog(movie, sort, genreId, provider, query, searchRevision);
  const avail = useAvailability(movie ? 'movies' : 'shows');
  const [limit, setLimit] = useState(PAGE_SIZE);
  useEffect(() => { setLimit(PAGE_SIZE); }, [sort, genreId]);
  const remote = !!query.trim() || provider > 0; // recherche ou plateforme : liste TMDB
  const isSearching = !!query.trim();
  // Le compteur par genre provient de l'index C411 partagé, pas seulement de la page TMDB visible.
  const genreCount = (id: number) => {
    if (id === 0) return avail.items.length;
    if (id === TMDB_NEW) return avail.items.filter(raw => value(pick(raw, ['release_date', 'first_air_date'])) >= NEW_SINCE).length;
    return avail.items.filter(raw => Array.isArray(raw.genre_ids) && (raw.genre_ids as unknown[]).some(value => Number(value) === id)).length;
  };
  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSelectedGenre('ALL');
    if (tmdbKey()) {
      setGenreId(0);
      setSearchRevision(value => value + 1);
      return;
    }
    // Mode Elementum sans clé TMDB : le bouton lance explicitement la recherche API.
    lock.current = false;
    generation.current++;
    seenIds.current.clear();
    setItems([]);
    setPage(0);
    setHasMore(true);
    void loadPage(1, true, query);
  };
  const ranked = useMemo(() => {
    const date = (r: Obj) => value(pick(r, ['release_date', 'first_air_date']));
    // Note pondérée : quelques votes ne suffisent pas pour passer en tête.
    const score = (r: Obj) => (Number(r.vote_average) * Number(r.vote_count) + 6.5 * 200) / (Number(r.vote_count) + 200);
    return avail.items
      .filter(r => genreId === TMDB_NEW ? date(r) >= '2026-01-01' : !genreId || (r.genre_ids as number[] | undefined)?.includes(genreId))
      .sort((a, b) => sort === 'date' ? date(b).localeCompare(date(a)) : sort === 'popularity' ? Number(b.popularity) - Number(a.popularity) : score(b) - score(a));
  }, [avail.items, sort, genreId]);
  const remoteCandidates = isSearching
    // Une recherche TMDB ne doit pas masquer les résultats absents du petit index partagé.
    // La disponibilité C411 sera vérifiée au clic, lors de la recherche des vraies sources.
    ? tmdb.list.filter(raw => {
        const date = value(pick(raw, ['release_date', 'first_air_date']));
        if (genreId === TMDB_NEW) return date >= '2026-01-01';
        if (genreId) return Array.isArray(raw.genre_ids) && (raw.genre_ids as unknown[]).some(id => Number(id) === genreId);
        return true;
      })
    : tmdb.list.filter(r => avail.has(r.id));
  const tmdbItems = (remote ? remoteCandidates : ranked.slice(0, limit))
    .map(v => toItem(v, type)).filter((v): v is Item => !!v).filter(released);
  const bottom = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!bottom.current || selected || tmdb.loading || tmdb.error) return;
    const observer = new IntersectionObserver(e => { if (!e[0]?.isIntersecting) return; if (remote) void tmdb.more(); else setLimit(n => n < ranked.length ? n + PAGE_SIZE : n); }, { rootMargin: '600px' });
    observer.observe(bottom.current);
    return () => observer.disconnect();
  }, [selected, tmdb.loading, tmdb.error, tmdb.more, remote, ranked.length, limit]);
  const genreIds = movie ? [28,12,16,35,80,99,18,10751,14,36,27,10402,9648,10749,878,53,10752,37] : [10759,16,35,80,99,18,10751,10762,9648,10764,10765,10768,37];
  const genreButton = (id: number, label: string) => <button type="button" key={id} className={genreId === id ? 'active' : ''} aria-pressed={genreId === id} onClick={() => { setGenreId(id); if (id === TMDB_NEW) setSort('date'); }}>{label}<small>{genreCount(id).toLocaleString('fr-FR')}</small></button>;

  return <section className="vod-page">
    <header className="vod-top">
      <button className="vod-back" onClick={goBack}><ChevronLeft size={20}/>{selected ? 'Catalogue' : 'Accueil'}</button>
      <div><span className="vod-kicker">CRB IPTV</span><h1>{movie ? 'FILMS' : 'SÉRIES'} <em>VOD</em></h1></div>
      {!selected && <button className="vod-refresh" title="Actualiser" onClick={() => {
        lock.current = false; seenIds.current.clear(); setPage(0); setTotal(undefined); setHasMore(true);
        void loadPage(1, true, query);
      }}><RefreshCw size={18}/></button>}
    </header>

    {!selected && tmdbKey() ? <>
      <form className="vod-search-form" role="search" onSubmit={submitSearch}>
        <label className="vod-search"><Search size={18}/><input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={movie ? 'Rechercher un film…' : 'Rechercher une série…'} aria-label={movie ? 'Rechercher un film' : 'Rechercher une série'}/></label>
        <button type="submit" className="vod-search-submit"><Search size={17}/> Rechercher</button>
      </form>
      <div className="kd-pills" aria-label="Filtrer par plateforme">
        <div className="kd-provider kd-provider-all">
          <button type="button" title="Tous CRB-IPTV" className={provider === 0 ? 'on' : ''} aria-label="Afficher tous les films et séries" aria-pressed={provider === 0} onClick={() => { setProvider(0); setProviderItems([]); setProviderNote(''); setShown(PAGE_SIZE); }}>
            <img src="/crb-logo.webp" alt="CRB IPTV" loading="eager"/>
          </button>
          <span className="kd-provider-label">Tous CRB-IPTV</span>
        </div>{providerOptions.map(({ name, id, logo, fallbackLogo }) => <div className="kd-provider" key={`${name}-${id}`}>
          <button type="button" title={name} className={provider === id ? 'on' : ''} aria-label={`Filtrer ${name}`} aria-pressed={provider === id} onClick={() => { setProvider(provider === id ? 0 : id); }}>
            {logo ? <img src={logo} alt={name} loading="lazy" data-fallback={fallbackLogo} onError={e => { const fallback = e.currentTarget.dataset.fallback; if (fallback && e.currentTarget.getAttribute('src') !== fallback) e.currentTarget.src = fallback; else e.currentTarget.style.visibility = 'hidden'; }} /> : <span className="kd-provider-fallback">{name}</span>}
          </button>
          <span className="kd-provider-label">{name === 'Prime' ? 'Amazon' : name}</span>
        </div>)}</div>
      <nav className="vod-language-tabs vod-sort" aria-label="Trier">{SORTS.map(([key, label]) => <button type="button" key={key} className={sort === key ? 'active' : ''} aria-pressed={sort === key} onClick={() => setSort(key)}>{label}</button>)}</nav>
      <div className="vod-summary">
        <span>{isSearching ? `${tmdb.total.toLocaleString('fr-FR')} résultats TMDB` : `${avail.items.length.toLocaleString('fr-FR')} titres indexés C411`}</span>
        <span>{remote ? `${tmdbItems.length.toLocaleString('fr-FR')} affichés${isSearching ? ` · ${avail.items.length.toLocaleString('fr-FR')} dans l’index C411` : ''}` : `${ranked.length.toLocaleString('fr-FR')} dans ce filtre${avail.percent < 100 ? ` · index ${avail.percent} %` : ''}`}</span>
      </div>
      <nav className="vod-genre-tabs" aria-label="Filtrer par genre">{genreButton(0, 'Tous les genres')}{genreButton(TMDB_NEW, 'Nouveautés')}{genreIds.map(id => genreButton(id, TMDB_GENRES[id]))}</nav>
      {tmdb.error && <div className="vod-error">{tmdb.error} <button type="button" onClick={() => void tmdb.more()}>Réessayer</button></div>}
      {remote && !tmdb.loading && tmdbItems.length === 0 && <div className="vod-empty">Aucun résultat pour cette recherche ou ce filtre.</div>}
      <div className="vod-grid">{tmdbItems.map(item => <button type="button" className="vod-card vod-card-button" key={item.id} onClick={() => void openDetails(item)} aria-label={`Ouvrir ${item.name}`}>
        <div className="vod-poster">{item.poster ? <CachedPoster url={item.poster} alt="" placeholder/> : <div className="vod-no-poster"><Film size={28}/><span>CRB IPTV</span></div>}{item.rating && <span className="vod-rating-badge">★ {item.rating}</span>}</div>
        <div className="vod-card-info"><strong title={item.name}>{item.name}</strong><span>{item.year}</span></div>
      </button>)}</div>
      <div ref={bottom} aria-hidden="true" style={{ height: 1 }}/>
      {tmdb.loading && <div className="vod-loading"><RefreshCw className="vod-spin"/> Chargement…</div>}
    </> : !selected ? <>
      <form className="vod-search-form" role="search" onSubmit={submitSearch}>
        <label className="vod-search"><Search size={18}/><input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={movie ? 'Rechercher un film…' : 'Rechercher une série…'} aria-label={movie ? 'Rechercher un film' : 'Rechercher une série'}/></label>
        <button type="submit" className="vod-search-submit"><Search size={17}/> Rechercher</button>
      </form>
      <div className="kd-pills" aria-label="Filtrer par plateforme">
        <div className="kd-provider kd-provider-all">
          <button type="button" title="Tous CRB-IPTV" className={provider === 0 ? 'on' : ''} aria-label="Afficher tous les films et séries" aria-pressed={provider === 0} onClick={() => { setProvider(0); setProviderItems([]); setProviderNote(''); setSelectedGenre('ALL'); setShown(PAGE_SIZE); }}>
            <img src="/crb-logo.webp" alt="CRB IPTV" loading="eager"/>
          </button>
          <span className="kd-provider-label">Tous CRB-IPTV</span>
        </div>{providerOptions.map(({ name, id, logo, fallbackLogo }) => <div className="kd-provider" key={`${name}-${id}`}>
          <button type="button" title={name} className={provider === id ? 'on' : ''} aria-label={`Filtrer ${name}`} aria-pressed={provider === id} onClick={() => pickProvider(id)}>
            {logo ? <img src={logo} alt={name} loading="lazy" data-fallback={fallbackLogo} onError={e => { const fallback = e.currentTarget.dataset.fallback; if (fallback && e.currentTarget.getAttribute('src') !== fallback) e.currentTarget.src = fallback; else e.currentTarget.style.visibility = 'hidden'; }} /> : <span className="kd-provider-fallback">{name}</span>}
          </button>
          <span className="kd-provider-label">{name === 'Prime' ? 'Amazon' : name}</span>
        </div>)}</div>
      {providerNote && <p>{providerNote}</p>}
      <div className="vod-summary">
        {loading && !catalog.length ? 'Chargement du catalogue…' : `${Math.min(shown, filteredItems.length).toLocaleString('fr-FR')} titres affichés sur ${filteredItems.length.toLocaleString('fr-FR')}`}
        
      </div>
      {genreOptions.length > 0 && <nav className="vod-genre-tabs" aria-label="Filtrer par genre">
        <button type="button" className={selectedGenre === 'ALL' ? 'active' : ''} onClick={() => setSelectedGenre('ALL')}>Tous les genres <small>{catalog.length}</small></button>
        <button type="button" className={selectedGenre === NEW_GENRE ? 'active' : ''} onClick={() => { setProvider(0); setProviderItems([]); setProviderNote(''); setSelectedGenre(NEW_GENRE); }}>{NEW_GENRE} <small>{newItems.length}</small></button>
        {genreOptions.map(genre => <button type="button" key={genre.label} className={selectedGenre === genre.label ? 'active' : ''} onClick={() => setSelectedGenre(genre.label)}>{genre.label} <small>{genre.count}</small></button>)}
      </nav>}
      {error && <div className="vod-error">{neutral(error)}</div>}
      {loading && !catalog.length ? <div className="vod-loading"><RefreshCw className="vod-spin"/> Chargement des {movie ? 'films' : 'séries'}…</div>
        : catalog.length ? filteredItems.length ? <div className="vod-grid">{(provider ? providerItems.filter(released) : filteredItems).slice(0, shown).map(item => <button type="button" className="vod-card vod-card-button" key={`${item.type}:${item.id}`} onClick={() => void openDetails(item)} aria-label={`Ouvrir ${item.name}`}>
          <div className="vod-poster">
            {item.poster ? <CachedPoster url={item.poster} alt="" placeholder/>
              : <div className="vod-no-poster"><Film size={28}/><span>CRB IPTV</span></div>}
            {item.rating && <span className="vod-rating-badge">★ {item.rating}</span>}
            <span className="vod-play"><Play fill="currentColor" size={22}/></span>
          </div>
          <div className="vod-card-info"><strong title={item.name}>{item.name}</strong><span>{[item.year, item.genres.slice(0, 2).join(' · ')].filter(Boolean).join(' · ') || ' '}</span></div>
        </button>)}</div> : !loading ? <div className="vod-empty">Aucun titre trouvé pour le genre « {selectedGenre} ».</div> : null : !loading ? <div className="vod-empty">Aucun titre à afficher.</div> : null}
      <div ref={sentinel} aria-hidden="true" style={{ height: 1 }}/>
      {loadingMore && <div className="vod-loading"><RefreshCw className="vod-spin"/> Chargement des {PAGE_SIZE} titres suivants…</div>}
    </> : <div className="vod-details">
      <div className="vod-detail-hero">
        {backdrop && <CachedPoster className="vod-detail-background" url={backdrop} alt=""/>}
        {poster && <CachedPoster className="vod-detail-poster" url={poster} alt="" eager/>}
        <div><span className="vod-kicker">{movie ? 'FILM' : 'SÉRIE'}</span><h2>{detailName}</h2>
          {detailRating && <p className="vod-detail-rating">★ {detailRating} / 10 · Note TMDB</p>}
          <p>{value(pick(details || {}, ['release_date', 'first_air_date', 'year']))}</p>
          {detailDescription && <p>{detailDescription}</p>}</div>
      </div>
      {detailLoading && <p className="vod-loading"><RefreshCw className="vod-spin"/> Chargement des détails…</p>}

      {!movie ? <div className="vod-series-layout">
        <nav className="vod-seasons" aria-label="Saisons">{sortedSeasons.map(season => <button type="button" key={season.season} className={selectedSeason === season.season ? 'active' : ''} onClick={() => {
          closeSources(); setSelectedSeason(season.season); if (selected) void loadSeason(selected.id, season.season);
        }}>{season.season ? `Saison ${season.season}` : 'Spéciaux'}</button>)}</nav>
        <div className="vod-split" data-view={streamTarget ? 'sources' : 'episodes'}>
          <div className="vod-episode-list">{seasonLoading ? <p className="vod-loading">Chargement des épisodes…</p>
            : episodes.length ? episodes.map(ep => <button type="button" className={streamTarget?.episode?.id === ep.id ? 'active' : ''} key={ep.id} onClick={() => selected && void searchStreams(selected, ep)}>
              <span>E{String(ep.episode).padStart(2, '0')}</span><strong>{ep.title}</strong>
            </button>) : <p>Aucun épisode disponible pour cette saison.</p>}</div>
          <div className="vod-split-sources">
            <button type="button" className="vod-split-back" onClick={closeSources}>‹ Épisodes</button>
            {streamTarget ? sourcesPanel : <p className="vod-empty">Choisis un épisode pour voir ses sources.</p>}
          </div>
        </div>
      </div> : sourcesPanel}
    </div>}
  </section>;
}
