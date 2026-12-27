// Experimental chart and audio-source adapters for Blink discovery.
// This module is intentionally isolated from the live worker until provider
// responses have been verified against production fixtures.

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
  pageUrl: string;
  audioUrl: string | null;
  title: string;
  artists: string[];
  durationSeconds: number | null;
  coverUrl: string | null;
  score: number;
};

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function stripHtml(value: string): string {
  return decodeHtml(value.replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).trim();
}

function safeUrl(value: string, allowedHosts: string[]): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (!allowedHosts.some((allowed) => host === allowed || host.endsWith("." + allowed))) return null;
    return url.toString();
  } catch {
    return null;
  }
}

async function fetchText(url: string, allowedHosts: string[]): Promise<string> {
  const safe = safeUrl(url, allowedHosts);
  if (!safe) throw new Error("Provider URL is outside the allow-list.");
  const response = await fetch(safe, {
    headers: { Accept: "text/html,application/json", "User-Agent": "BlinkDiscovery/1.0" },
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location");
    const redirected = location ? safeUrl(new URL(location, safe).toString(), allowedHosts) : null;
    if (!redirected) throw new Error("Provider redirected outside the allow-list.");
    return await fetchText(redirected, allowedHosts);
  }
  if (!response.ok) throw new Error("Provider returned HTTP " + response.status);
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > MAX_HTML_BYTES) throw new Error("Provider response is too large.");
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > MAX_HTML_BYTES) throw new Error("Provider response is too large.");
  return text;
}

function durationFrom(text: string): number | null {
  const match = text.match(/\b(\d{1,2}):(\d{2})\b/);
  if (!match) return null;
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  return seconds < 60 ? minutes * 60 + seconds : null;
}

function parseSongLinks(html: string, baseUrl: string, provider: string): ChartCandidate[] {
  const output: ChartCandidate[] = [];
  const anchor = /<a\b[^>]*href=["']([^"']*\/song\/([0-9]+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const seen = new Set<string>();
  for (const match of html.matchAll(anchor)) {
    const href = decodeHtml(match[1]);
    const id = match[2];
    if (seen.has(id)) continue;
    const title = stripHtml(match[3]);
    if (!title || title.length > 200) continue;
    const index = match.index || 0;
    const context = html.slice(Math.max(0, index - 500), Math.min(html.length, index + 900));
    const artistMatches = [...context.matchAll(/<a\b[^>]*href=["'][^"']*\/artist\/\d+[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)];
    const artists = [...new Set(artistMatches.map((item) => stripHtml(item[1])).filter(Boolean))].slice(0, 5);
    const coverMatch = context.match(/<img\b[^>]*src=["']([^"']+)["']/i);
    const coverUrl = coverMatch ? safeUrl(new URL(decodeHtml(coverMatch[1]), baseUrl).toString(), ["static.hitmos.fm", "hitmos.fm"]) : null;
    const songUrl = safeUrl(new URL(href, baseUrl).toString(), [new URL(baseUrl).hostname]);
    if (!songUrl) continue;
    const duration = durationFrom(stripHtml(context));
    seen.add(id);
    output.push({
      source: provider, sourceTrackId: id, sourceUrl: songUrl,
      title, artists, durationSeconds: duration, coverUrl,
      chartPosition: output.length + 1, chartName: "Popular tracks",
      raw: { provider, htmlContext: stripHtml(context).slice(0, 500) },
    });
  }
  return output;
}

export async function collectHitmosTop(): Promise<ChartCandidate[]> {
  const base = "https://rus.hitmos.fm/";
  const html = await fetchText(base, ["rus.hitmos.fm", "hitmos.fm"]);
  return parseSongLinks(html, base, "hitmos");
}

type YandexTrack = Record<string, any>;

function normalizeYandexTrack(entry: Record<string, any>, position: number): ChartCandidate | null {
  const track: YandexTrack = entry.track || entry;
  const id = clean(track.id);
  const title = clean(track.title);
  const artists = Array.isArray(track.artists)
    ? track.artists.map((artist: Record<string, unknown>) => clean(artist.name)).filter(Boolean)
    : [];
  if (!id || !title || !artists.length) return null;
  const coverTemplate = clean(track.coverUri || track.ogImage);
  const coverUrl = coverTemplate
    ? "https://" + coverTemplate.replace(/^https?:\/\//, "").replace(/%%/g, "400x400")
    : null;
  const album = Array.isArray(track.albums) ? track.albums[0] : null;
  const durationMs = Number(track.durationMs || album?.durationMs || 0);
  return {
    source: "yandex_music",
    sourceTrackId: id,
    sourceUrl: "https://music.yandex.ru/track/" + encodeURIComponent(id),
    title, artists,
    durationSeconds: durationMs > 0 ? Math.round(durationMs / 1000) : null,
    coverUrl,
    chartPosition: position,
    chartName: "Yandex Music Russia",
    raw: { track, chart: entry.chart || null },
  };
}

export async function collectYandexRussiaChart(token?: string): Promise<ChartCandidate[]> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "BlinkDiscovery/1.0" };
  if (token) headers.Authorization = "OAuth " + token;
  const response = await fetch("https://api.music.yandex.net/landing3/chart/russia", {
    headers, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    throw new Error("Yandex chart redirected; refusing an unverified redirect.");
  }
  if (!response.ok) throw new Error("Yandex Music chart returned HTTP " + response.status);
  const payload = await response.json();
  const entries = payload?.result?.chart?.tracks || payload?.result?.tracks || [];
  if (!Array.isArray(entries)) throw new Error("Unexpected Yandex chart response shape.");
  return entries.map((entry: Record<string, any>, index: number) => normalizeYandexTrack(entry, index + 1))
    .filter((entry: ChartCandidate | null): entry is ChartCandidate => Boolean(entry));
}

function normalizeText(value: string): string {
  return value.toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

function similarity(left: string, right: string): number {
  const a = new Set(normalizeText(left).split(" ").filter(Boolean));
  const b = new Set(normalizeText(right).split(" ").filter(Boolean));
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const word of a) if (b.has(word)) common++;
  return (2 * common) / (a.size + b.size);
}

function scoreAudioMatch(expected: ChartCandidate, title: string, artists: string[], duration: number | null): number {
  const titleScore = similarity(expected.title, title);
  const artistScore = Math.max(0, ...expected.artists.map((artist) =>
    Math.max(0, ...artists.map((candidate) => similarity(artist, candidate)))));
  let durationScore = 0.5;
  if (expected.durationSeconds && duration) {
    const delta = Math.abs(expected.durationSeconds - duration);
    durationScore = delta <= 3 ? 1 : delta <= 8 ? 0.75 : delta <= 20 ? 0.35 : 0;
  }
  const suspect = /remix|slowed|sped up|nightcore|reverb|live|karaoke|cover|instrumental/i.test(title);
  return Math.round((titleScore * 0.55 + artistScore * 0.35 + durationScore * 0.1) * 100) - (suspect ? 25 : 0);
}

const AUDIO_SITES = [
  { id: "hitmos", base: "https://rus.hitmos.fm", hosts: ["rus.hitmos.fm", "hitmos.fm", "static.hitmos.fm"] },
  { id: "lightaudio", base: "https://lightaudio.ru", hosts: ["lightaudio.ru"] },
  { id: "hitmo", base: "https://hitmo.net", hosts: ["hitmo.net"] },
] as const;

export async function searchAudioMatches(expected: ChartCandidate): Promise<AudioCandidate[]> {
  const query = encodeURIComponent(expected.artists[0] + " " + expected.title);
  const matches: AudioCandidate[] = [];
  for (const site of AUDIO_SITES) {
    // Search route variants are isolated per provider; unsupported routes fail closed.
    const paths = ["/search?query=" + query, "/search?q=" + query, "/?q=" + query];
    for (const path of paths) {
      try {
        const html = await fetchText(site.base + path, [...site.hosts]);
        const candidates = parseSongLinks(html, site.base, site.id);
        for (const candidate of candidates) {
          const score = scoreAudioMatch(expected, candidate.title, candidate.artists, candidate.durationSeconds);
          if (score >= 65) {
            matches.push({
              provider: site.id, pageUrl: candidate.sourceUrl, audioUrl: null,
              title: candidate.title, artists: candidate.artists,
              durationSeconds: candidate.durationSeconds, coverUrl: candidate.coverUrl, score,
            });
          }
        }
        if (candidates.length) break;
      } catch {
        // A provider can be unavailable or use a different route; continue with the next adapter.
      }
    }
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, 10);
}

export async function resolveAudioDownload(candidate: AudioCandidate): Promise<{ url: string; contentLength: number | null }> {
  const site = AUDIO_SITES.find((item) => item.id === candidate.provider);
  if (!site) throw new Error("Unknown audio provider.");
  const html = await fetchText(candidate.pageUrl, [...site.hosts]);
  const urls = new Set<string>();
  const patterns = [
    /<audio\b[^>]*\bsrc=["']([^"']+)["']/gi,
    /<source\b[^>]*\bsrc=["']([^"']+)["']/gi,
    /<a\b[^>]*href=["']([^"']+\.(?:mp3|m4a|aac|flac)(?:\?[^"']*)?)["']/gi,
    /["'](?:file|audio|src|url)["']\s*:\s*["']([^"']+\.(?:mp3|m4a|aac|flac)(?:\?[^"']*)?)["']/gi,
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const url = safeUrl(new URL(decodeHtml(match[1]), candidate.pageUrl).toString(), [...site.hosts]);
      if (url) urls.add(url);
    }
  }
  if (!urls.size) throw new Error("No direct audio file was exposed by the provider page.");
  for (const url of urls) {
    const head = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if ([301, 302, 303, 307, 308].includes(head.status)) continue;
    if (!head.ok) continue;
    const contentLength = Number(head.headers.get("content-length") || 0) || null;
    if (contentLength && contentLength > MAX_AUDIO_BYTES) continue;
    const mime = (head.headers.get("content-type") || "").toLowerCase();
    if (mime.startsWith("audio/") || /\.(mp3|m4a|aac|flac)(?:\?|$)/i.test(url)) return { url, contentLength };
  }
  throw new Error("No supported audio download URL passed validation.");
}
