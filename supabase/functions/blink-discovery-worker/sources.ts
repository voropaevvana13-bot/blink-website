// Blink discovery provider adapters.
// HitMoz is a third-party parser API that exposes chart/search metadata and
// direct audio URLs. Yandex Music is used as a popularity signal only.
// Provider failures are isolated: one broken source must not stop other feeds.

export type ChartCandidate = {
  source: string;
  sourceTrackId: string;
  sourceUrl: string;
  title: string;
  artists: string[];
  durationSeconds: number | null;
  coverUrl: string | null;
  chartPosition: number | null;
  chartName: string;
  raw: Record<string, unknown>;
};

export type AudioCandidate = {
  provider: string;
  pageUrl: string | null;
  audioUrl: string;
  title: string;
  artists: string[];
  durationSeconds: number | null;
  coverUrl: string | null;
  score: number;
  raw: Record<string, unknown>;
};

const TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const HITMOZ_API = "https://bakha.me/hitmoz";
const AUDIO_HOSTS = ["eu.hitmoz.com", "ru.hitmox.com", "ru.hitmoz.com", "hitmoz.com", "hitmox.com", "ru.hitmox.org", "eu.hitmoz.org", "ru.hitmoz.org", "hitmoz.org", "hitmox.org"];
const COVER_HOSTS = ["statcore.hitmcdn.com", "eu.hitmoz.com", "ru.hitmox.com", "ru.hitmoz.com"];

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function allowedUrl(value: string, hosts: string[]): string | null {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || !hosts.some((item) => host === item || host.endsWith("." + item))) return null;
    return url.toString();
  } catch {
    return null;
  }
}

async function fetchJson(url: string, allowedHosts: string[]): Promise<any> {
  const safe = allowedUrl(url, allowedHosts);
  if (!safe) throw new Error("URL is not in provider allow-list.");
  const response = await fetch(safe, {
    headers: { Accept: "application/json", "User-Agent": "BlinkDiscovery/1.0" },
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location");
    const target = location ? allowedUrl(new URL(location, safe).toString(), allowedHosts) : null;
    if (!target) throw new Error("Provider redirected outside allow-list.");
    return await fetchJson(target, allowedHosts);
  }
  if (!response.ok) throw new Error("Provider returned HTTP " + response.status);
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_JSON_BYTES) throw new Error("Provider response is too large.");
  const body = await response.text();
  if (new TextEncoder().encode(body).byteLength > MAX_JSON_BYTES) throw new Error("Provider response is too large.");
  return JSON.parse(body);
}

function splitArtists(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(text).filter(Boolean).slice(0, 10);
  return text(value).split(/[,;]\s*/).map((part) => part.trim()).filter(Boolean).slice(0, 10);
}

function seconds(value: unknown, fallback?: unknown): number | null {
  const number = Number(value ?? fallback);
  if (Number.isFinite(number) && number > 0 && number <= 86400) return Math.round(number);
  const match = text(value).match(/^(\d{1,3}):(\d{2})$/);
  return match && Number(match[2]) < 60 ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function normalizeHitmozSong(song: Record<string, any>, position: number, chartName: string): ChartCandidate | null {
  const id = text(song.id);
  const title = text(song.title);
  const artists = splitArtists(song.artists || song.artist);
  const pageUrl = allowedUrl(text(song.link), ["eu.hitmoz.com", "ru.hitmox.com", "hitmoz.com", "hitmox.com", "ru.hitmox.org", "eu.hitmoz.org", "ru.hitmoz.org", "hitmoz.org", "hitmox.org"]);
  const coverUrl = allowedUrl(text(song.cover), COVER_HOSTS);
  if (!id || !title || !artists.length) return null;
  return {
    source: "hitmoz",
    sourceTrackId: id,
    sourceUrl: pageUrl || "",
    title,
    artists,
    durationSeconds: seconds(song.seconds, song.duration),
    coverUrl,
    chartPosition: Number(song.rank || position) || position,
    chartName,
    raw: {
      provider: "hitmoz",
      download: allowedUrl(text(song.download), AUDIO_HOSTS),
      stream: allowedUrl(text(song.stream), AUDIO_HOSTS),
      rank: song.rank ?? position,
    },
  };
}

export async function collectHitmozTop(limit = 100): Promise<ChartCandidate[]> {
  const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const payload = await fetchJson(HITMOZ_API + "/top?limit=" + boundedLimit, ["bakha.me"]);
  const songs = payload?.songs;
  if (payload?.success !== true || !Array.isArray(songs)) throw new Error("Unexpected HitMoz chart response.");
  return songs.map((song: Record<string, any>, index: number) =>
    normalizeHitmozSong(song, index + 1, "HitMoz daily chart"))
    .filter((song: ChartCandidate | null): song is ChartCandidate => Boolean(song));
}

export async function searchHitmoz(query: string, limit = 12): Promise<AudioCandidate[]> {
  const boundedLimit = Math.max(1, Math.min(48, Math.floor(limit)));
  const payload = await fetchJson(
    HITMOZ_API + "/search?q=" + encodeURIComponent(query) + "&limit=" + boundedLimit,
    ["bakha.me"],
  );
  const songs = payload?.songs;
  if (payload?.success !== true || !Array.isArray(songs)) throw new Error("Unexpected HitMoz search response.");
  return songs.map((song: Record<string, any>, index: number) => {
    const normalized = normalizeHitmozSong(song, index + 1, "HitMoz search");
    const raw = normalized?.raw || {};
    const audioUrl = allowedUrl(text(song.download) || text((raw as any).download), AUDIO_HOSTS);
    if (!normalized || !audioUrl) return null;
    return {
      provider: "hitmoz",
      pageUrl: normalized.sourceUrl || null,
      audioUrl,
      title: normalized.title,
      artists: normalized.artists,
      durationSeconds: normalized.durationSeconds,
      coverUrl: normalized.coverUrl,
      score: 100 - index,
      raw: { id: normalized.sourceTrackId, rank: song.rank ?? index + 1 },
    } satisfies AudioCandidate;
  }).filter((candidate: AudioCandidate | null): candidate is AudioCandidate => Boolean(candidate));
}

function normalizeYandex(entry: Record<string, any>, position: number): ChartCandidate | null {
  const track = entry.track || entry;
  const id = text(track.id);
  const title = text(track.title);
  const artists = Array.isArray(track.artists)
    ? track.artists.map((artist: Record<string, unknown>) => text(artist.name)).filter(Boolean)
    : [];
  if (!id || !title || !artists.length) return null;
  const coverUri = text(track.coverUri || track.ogImage);
  const coverUrl = coverUri
    ? allowedUrl("https://" + coverUri.replace(/^https?:\/\//, "").replace(/%%/g, "400x400"), ["avatars.yandex.net"])
    : null;
  return {
    source: "yandex_music",
    sourceTrackId: id,
    sourceUrl: "https://music.yandex.ru/track/" + encodeURIComponent(id),
    title,
    artists,
    durationSeconds: seconds(Number(track.durationMs || 0) / 1000),
    coverUrl,
    chartPosition: Number(entry.chart?.position || position),
    chartName: "Yandex Music Russia",
    raw: { album: Array.isArray(track.albums) ? track.albums[0] || null : null, genres: Array.isArray(track.genres) ? track.genres : [] },
  };
}

export async function collectYandexRussiaChart(token?: string): Promise<ChartCandidate[]> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "BlinkDiscovery/1.0" };
  if (token) headers.Authorization = "OAuth " + token;
  const response = await fetch("https://api.music.yandex.net/landing3/chart/russia", {
    headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) throw new Error("Yandex chart redirected.");
  if (!response.ok) throw new Error("Yandex chart returned HTTP " + response.status);
  const payload = await response.json();
  const entries = payload?.result?.chart?.tracks || payload?.result?.tracks || [];
  if (!Array.isArray(entries)) throw new Error("Unexpected Yandex chart response.");
  return entries.map((entry: Record<string, any>, index: number) => normalizeYandex(entry, index + 1))
    .filter((entry: ChartCandidate | null): entry is ChartCandidate => Boolean(entry));
}

function normalize(value: string): string {
  return value.toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

function similarity(left: string, right: string): number {
  const a = new Set(normalize(left).split(" ").filter(Boolean));
  const b = new Set(normalize(right).split(" ").filter(Boolean));
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const word of a) if (b.has(word)) common++;
  return 2 * common / (a.size + b.size);
}

export function scoreAudioMatch(expected: ChartCandidate, candidate: AudioCandidate): number {
  const titleScore = similarity(expected.title, candidate.title);
  const artistScore = Math.max(0, ...expected.artists.map((artist) =>
    Math.max(0, ...candidate.artists.map((item) => similarity(artist, item)))));
  let durationScore = 0.5;
  if (expected.durationSeconds && candidate.durationSeconds) {
    const delta = Math.abs(expected.durationSeconds - candidate.durationSeconds);
    durationScore = delta <= 3 ? 1 : delta <= 8 ? 0.75 : delta <= 20 ? 0.35 : 0;
  }
  const suspect = /remix|slowed|sped up|nightcore|reverb|live|karaoke|cover|instrumental/i.test(candidate.title);
  return Math.round((titleScore * 0.55 + artistScore * 0.35 + durationScore * 0.1) * 100) - (suspect ? 25 : 0);
}

export async function findHitmozAudio(expected: ChartCandidate): Promise<AudioCandidate[]> {
  const query = expected.artists.join(" ") + " " + expected.title;
  const results = await searchHitmoz(query, 12);
  return results.map((candidate) => ({ ...candidate, score: scoreAudioMatch(expected, candidate) }))
    .filter((candidate) => candidate.score >= 70)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

export async function downloadProviderFile(
  url: string,
  hosts: string[],
  maxBytes: number,
  expectedMime: "audio" | "image",
): Promise<{ bytes: Uint8Array; contentType: string; finalUrl: string }> {
  let current = allowedUrl(url, hosts);
  if (!current) throw new Error("Download URL is not in provider allow-list.");
  let response: Response | null = null;
  for (let redirects = 0; redirects <= 5; redirects++) {
    response = await fetch(current, {
      headers: { Accept: expectedMime === "audio" ? "audio/*,application/octet-stream" : "image/*", "User-Agent": "BlinkDiscovery/1.0" },
      redirect: "manual",
      signal: AbortSignal.timeout(90_000),
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    const next = location ? allowedUrl(new URL(location, current).toString(), hosts) : null;
    if (!next) throw new Error("Download redirected outside provider allow-list.");
    current = next;
  }
  if (!response || !response.ok) throw new Error("Provider download returned HTTP " + (response?.status || 0));
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new Error("Provider file exceeds size limit.");
  const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (expectedMime === "audio" && !contentType.startsWith("audio/") &&
      !/\.(mp3|m4a|aac|flac)(?:\?|$)/i.test(current)) throw new Error("Provider did not return an audio file.");
  if (expectedMime === "image" && !contentType.startsWith("image/")) throw new Error("Provider did not return an image.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.byteLength > maxBytes) throw new Error("Provider file is empty or too large.");
  return { bytes, contentType, finalUrl: current };
}


const JAMENDO_API = "https://api.jamendo.com/v3.0";

export async function searchJamendoTracks(query: string, clientId: string, limit = 8): Promise<AudioCandidate[]> {
  const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  if (!clientId.trim()) throw new Error("JAMENDO_CLIENT_ID is not configured.");
  const params = new URLSearchParams({ client_id: clientId.trim(), format: "json", limit: String(boundedLimit), search: query, audioformat: "mp32", audiodlformat: "mp32", include: "musicinfo", order: "relevance" });
  const response = await fetch(JAMENDO_API + "/tracks/?" + params.toString(), { headers: { Accept: "application/json", "User-Agent": "BlinkDiscovery/1.0" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error("Jamendo API returned HTTP " + response.status);
  const payload = await response.json();
  if (!Array.isArray(payload?.results)) throw new Error("Unexpected Jamendo response.");
  return payload.results.map((track: Record<string, any>, index: number) => {
    const id = text(track.id); const title = text(track.name); const artists = splitArtists(track.artist_name);
    const audioUrl = track.audiodownload_allowed === true ? allowedUrl(text(track.audiodownload), ["jamendo.com"]) : null;
    if (!id || !title || !artists.length || !audioUrl) return null;
    const coverUrl = allowedUrl(text(track.image || track.album_image), ["jamendo.com"]);
    return { provider: "jamendo", pageUrl: allowedUrl(text(track.shareurl), ["jamendo.com"]), audioUrl, title, artists, durationSeconds: seconds(track.duration), coverUrl, score: 100 - index, raw: { id, album: text(track.album_name) || null, releaseDate: text(track.releasedate) || null, licenseUrl: text(track.license_ccurl) || null, genres: Array.isArray(track.musicinfo?.tags?.genres) ? track.musicinfo.tags.genres : [], downloadAllowed: true } } satisfies AudioCandidate;
  }).filter((candidate: AudioCandidate | null): candidate is AudioCandidate => Boolean(candidate));
}
export const HITMOZ_AUDIO_HOSTS = AUDIO_HOSTS;
export const HITMOZ_COVER_HOSTS = COVER_HOSTS;
