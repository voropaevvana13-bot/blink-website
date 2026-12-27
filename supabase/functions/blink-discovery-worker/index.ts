import { createClient } from "npm:@supabase/supabase-js@2";
import decodeAudio from "npm:@audio/decode@4.4.0";
import {
  collectHitmozTop, collectYandexRussiaChart, searchHitmoz, findHitmozAudio,
  downloadProviderFile, searchJamendoTracks, HITMOZ_AUDIO_HOSTS, HITMOZ_COVER_HOSTS,
  type ChartCandidate, type AudioCandidate,
} from "./sources.ts";
import {
  S3Client,
  PutObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  ListObjectVersionsCommand,
} from "npm:@aws-sdk/client-s3";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const secretMap = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
const SERVICE_KEY = secretMap.default;
const BUCKET = Deno.env.get("B2_BUCKET")!;

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

const s3 = new S3Client({
  region: Deno.env.get("B2_REGION")!,
  endpoint: Deno.env.get("B2_ENDPOINT")!,
  forcePathStyle: true,
  credentials: {
    accessKeyId: Deno.env.get("B2_KEY_ID")!,
    secretAccessKey: Deno.env.get("B2_APPLICATION_KEY")!,
  },
});

const AUDIUS = "https://api.audius.co/v1";
const AUDIO_MAX_BYTES = 100 * 1024 * 1024;
const COVER_MAX_BYTES = 15 * 1024 * 1024;
const MAX_DOWNLOADS_PER_RUN = 5;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function getTrackArtists(track: Record<string, any>): string[] {
  const values = Array.isArray(track.artists)
    ? track.artists.map((entry: any) => cleanText(entry?.name || entry?.artist_name))
    : [];
  if (!values.length && track.user?.name) values.push(cleanText(track.user.name));
  return [...new Set(values.filter(Boolean))].slice(0, 10);
}

function getArtworkUrl(track: Record<string, any>): string | null {
  const artwork = track.artwork;
  let value = "";
  if (typeof artwork === "string") value = artwork;
  else if (artwork && typeof artwork === "object") {
    value = cleanText(
      artwork._1000x1000 || artwork["1000x1000"] ||
      artwork._480x480 || artwork["480x480"] ||
      artwork._150x150 || artwork["150x150"],
    );
  }
  if (!value) value = cleanText(track.cover_art);
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !isAllowedAudiusContentHost(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function getMarket(title: string, artists: string[], tags: string[]): "ru" | "global" {
  return /[А-Яа-яЁё]/.test([title, ...artists, ...tags].join(" ")) ? "ru" : "global";
}

function hasParentReference(value: unknown): boolean {
  if (!value) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") {
    const tracks = (value as Record<string, unknown>).tracks;
    if (Array.isArray(tracks)) return tracks.length > 0;
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return Boolean(value);
}

function hasRemixParent(track: Record<string, any>): boolean {
  return hasParentReference(track.remix_of ?? track.remixOf);
}

function hasStemParent(track: Record<string, any>): boolean {
  return hasParentReference(track.stem_of ?? track.stemOf);
}

function getFlagReasons(track: Record<string, any>, title: string, tags: string[]): string[] {
  const reasons: string[] = [];
  if (hasRemixParent(track)) {
    reasons.push("Источник помечает композицию как ремикс.");
  }
  if (hasStemParent(track)) {
    reasons.push("Источник связывает композицию с отдельными дорожками/стемами.");
  }

  const originalFilename = cleanText(track.orig_filename || track.origFilename);
  const searchText = [title, originalFilename, ...tags].join(" ").toLowerCase();
  const markers = [
    "remix", "slowed", "sped up", "sped-up", "nightcore", "reverb",
    "mashup", "mash-up", "bootleg", "live", "instrumental", "karaoke",
    "cover", "radio edit", "radio-edit", "club mix", "club-mix",
    "extended mix", "extended-mix", "acapella", "a cappella", "demo",
    "_inst.", "-inst.", " inst.",
  ];
  for (const marker of markers) {
    if (searchText.includes(marker)) {
      reasons.push("В названии, имени файла или тегах обнаружена пометка: " + marker + ".");
    }
  }
  return [...new Set(reasons)];
}

function audioType(response: Response, track: Record<string, any>) {
  const header = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const filename = cleanText(track.orig_filename || track.origFilename);
  const filenameExt = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
  const types: Record<string, { ext: string; mime: string }> = {
    "audio/mpeg": { ext: "mp3", mime: "audio/mpeg" },
    "audio/mp3": { ext: "mp3", mime: "audio/mpeg" },
    "audio/mp4": { ext: "m4a", mime: "audio/mp4" },
    "audio/aac": { ext: "aac", mime: "audio/aac" },
    "audio/flac": { ext: "flac", mime: "audio/flac" },
    "audio/x-flac": { ext: "flac", mime: "audio/flac" },
  };
  if (types[header]) return types[header];
  const byExt: Record<string, { ext: string; mime: string }> = {
    mp3: { ext: "mp3", mime: "audio/mpeg" },
    m4a: { ext: "m4a", mime: "audio/mp4" },
    aac: { ext: "aac", mime: "audio/aac" },
    flac: { ext: "flac", mime: "audio/flac" },
  };
  return byExt[filenameExt] || null;
}

async function deleteAllVersions(key: string) {
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;
  let pages = 0;
  do {
    const page = await s3.send(new ListObjectVersionsCommand({
      Bucket: BUCKET, Prefix: key, KeyMarker: keyMarker,
      VersionIdMarker: versionMarker, MaxKeys: 1000,
    }));
    const versions = [...(page.Versions || []), ...(page.DeleteMarkers || [])]
      .filter((item) => item.Key === key && item.VersionId);
    for (const item of versions) {
      await s3.send(new DeleteObjectCommand({
        Bucket: BUCKET, Key: key, VersionId: item.VersionId,
      }));
    }
    if (!page.IsTruncated) break;
    keyMarker = page.NextKeyMarker;
    versionMarker = page.NextVersionIdMarker;
    pages++;
    if (pages > 100) throw new Error("Too many object versions to clean up");
  } while (true);
}

async function fetchAudiusTracks(path: string): Promise<Record<string, any>[]> {
  const response = await fetch(AUDIUS + path, {
    headers: { Accept: "application/json", "User-Agent": "BlinkDiscovery/1.0" },
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error("Audius API returned HTTP " + response.status);
  const payload = await response.json();
  if (payload?.success === false) throw new Error("Audius API reported an unsuccessful response");
  return Array.isArray(payload?.data) ? payload.data : [];
}

function isAllowedAudiusContentHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  const trustedSuffixes = [
    ".audius.co",
    ".figment.io",
    ".theblueprint.xyz",
    ".open-audio-validator.com",
    ".rickyrombo.com",
    ".soundmaxx.xyz",
    ".monophonic.digital",
    ".r2.cloudflarestorage.com",
  ];
  return host === "audius.co" || trustedSuffixes.some((suffix) => host.endsWith(suffix));
}

async function fetchAudiusFile(path: string): Promise<Response> {
  let currentUrl = new URL(AUDIUS + path);
  let response = await fetch(currentUrl, {
    headers: { Accept: "audio/*, application/octet-stream", "User-Agent": "BlinkDiscovery/1.0" },
    redirect: "manual",
    signal: AbortSignal.timeout(90000),
  });

  for (let redirects = 0; redirects < 5; redirects++) {
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    if (!location) throw new Error("Audius returned a redirect without a destination.");
    const target = new URL(location, currentUrl);
    if (target.protocol !== "https:" || !isAllowedAudiusContentHost(target.hostname)) {
      throw new Error("Audius download host is not allow-listed: " + target.hostname);
    }
    currentUrl = target;
    response = await fetch(currentUrl, {
      headers: { Accept: "audio/*, application/octet-stream", "User-Agent": "BlinkDiscovery/1.0" },
      redirect: "manual",
      signal: AbortSignal.timeout(90000),
    });
  }

  if ([301, 302, 303, 307, 308].includes(response.status)) {
    throw new Error("Audius returned too many redirects.");
  }
  if (!response.ok) throw new Error("Audius file request returned HTTP " + response.status);
  if (!isAllowedAudiusContentHost(currentUrl.hostname)) {
    throw new Error("Audius file response came from a non-allow-listed host.");
  }
  return response;
}

async function downloadAudio(track: Record<string, any>): Promise<{ key: string; sha256: string; mode: string; bytes: Uint8Array }> {
  const trackId = encodeURIComponent(String(track.id));
  let response = await fetchAudiusFile("/tracks/" + trackId + "/download");
  let type = audioType(response, track);
  let mode = "original";

  // Audius originals can be WAV/AIFF. Blink currently accepts MP3/M4A/AAC/FLAC,
  // so fall back to Audius' transcoded MP3 stream instead of storing an unsupported file.
  if (!type) {
    await response.body?.cancel().catch(() => {});
    response = await fetchAudiusFile("/tracks/" + trackId + "/stream");
    type = audioType(response, { ...track, orig_filename: "blink-stream.mp3" });
    mode = "stream_mp3";
  }
  if (!type) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Neither the original nor the MP3 stream has a supported audio format.");
  }

  const length = Number(response.headers.get("content-length") || 0);
  if (length > AUDIO_MAX_BYTES) throw new Error("Аудиофайл больше 100 МБ.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > AUDIO_MAX_BYTES) throw new Error("Пустой или слишком большой аудиофайл.");

  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = Array.from(new Uint8Array(hashBuffer)).map((n) => n.toString(16).padStart(2, "0")).join("");
  const key = "quarantine-audio/" + crypto.randomUUID() + "." + type.ext;
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET, Key: key, Body: bytes, ContentType: type.mime,
    ContentLength: bytes.byteLength,
  }));
  return { key, sha256, mode, bytes };
}
async function downloadCover(track: Record<string, any>): Promise<string | null> {
  const url = getArtworkUrl(track);
  if (!url) return null;
  const response = await fetch(url, {
    headers: { Accept: "image/jpeg,image/png,image/webp", "User-Agent": "BlinkDiscovery/1.0" },
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) return null;
  try {
    const finalUrl = new URL(response.url);
    if (finalUrl.protocol !== "https:" || !isAllowedAudiusContentHost(finalUrl.hostname)) return null;
  } catch { return null; }

  const length = Number(response.headers.get("content-length") || 0);
  if (length > COVER_MAX_BYTES) return null;
  const mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const extension = mime === "image/jpeg" ? "jpg" : mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : null;
  if (!extension) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > COVER_MAX_BYTES) return null;
  const key = "quarantine-covers/" + crypto.randomUUID() + "." + extension;
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET, Key: key, Body: bytes, ContentType: mime, ContentLength: bytes.byteLength,
  }));
  return key;
}

async function processTrack(
  track: Record<string, any>,
  markets: string[],
): Promise<{ queued: boolean; downloaded: boolean; skipped?: string }> {
  const trackId = cleanText(track.id);
  if (!trackId) return { queued: false, downloaded: false, skipped: "missing_id" };

  const title = cleanText(track.title);
  const artists = getTrackArtists(track);
  if (!title || !artists.length) return { queued: false, downloaded: false, skipped: "missing_metadata" };

  const market = getMarket(title, artists, Array.isArray(track.tags) ? track.tags.map(cleanText) : cleanText(track.tags).split(",").map((v) => v.trim()));
  if (markets.length === 1 && !markets.includes(market)) return { queued: false, downloaded: false, skipped: "market_filter" };

  const downloadable = track.is_downloadable === true || track.downloadable === true || track.isDownloadable === true;
  const gated = track.is_stream_gated === true || track.is_download_gated === true ||
    track.isStreamGated === true || track.isDownloadGated === true;
  const unlisted = track.is_unlisted === true || track.isUnlisted === true;
  if (!downloadable || gated || unlisted) return { queued: false, downloaded: false, skipped: "not_publicly_downloadable" };

  const { data: existing, error: existingError } = await supabase
    .from("blink_discovered_tracks")
    .select("id")
    .eq("source", "audius")
    .eq("source_track_id", trackId)
    .maybeSingle();
  if (existingError) throw new Error("Не удалось проверить дубликат: " + existingError.message);
  if (existing) return { queued: false, downloaded: false, skipped: "duplicate" };

  const tags = Array.isArray(track.tags) ? track.tags.map(cleanText).filter(Boolean) : cleanText(track.tags).split(",").map((v) => v.trim()).filter(Boolean);
  const reasons = getFlagReasons(track, title, tags);
  let audioKey: string | null = null;
  let coverKey: string | null = null;
  let audioSha256: string | null = null;
  let audioDownloadMode: string | null = null;
  let downloadedAudioBytes: Uint8Array | null = null;
  const downloadErrors: string[] = [];

  try {
    const audio = await downloadAudio(track);
    audioKey = audio.key;
    audioSha256 = audio.sha256;
    audioDownloadMode = audio.mode;
    downloadedAudioBytes = audio.bytes;
  } catch (error) {
    downloadErrors.push(error instanceof Error ? error.message : "Ошибка загрузки аудио.");
    reasons.push("Аудиофайл не удалось поместить в карантин. Его можно загрузить вручную в редакторе.");
  }

  // Audio-first rule: never create a discovered-track row without a real audio file.
  if (!audioKey) return { queued: false, downloaded: false, skipped: "audio_download_failed" };

  let fingerprint: FingerprintResult = {
    configured: false, verified: false, originalVersionVerified: false,
    provider: "chromaprint+acoustid", reason: "not_run",
  };
  try {
    if (downloadedAudioBytes) {
      fingerprint = await getUnverifiedFingerprintState(downloadedAudioBytes, "", audioDownloadMode || "", title, artists);
    }
  } catch (error) {
    fingerprint = { configured: true, verified: false, originalVersionVerified: false,
      provider: "chromaprint+acoustid", reason: error instanceof Error ? "recognition_input_failed:" + error.message.slice(0, 160) : "recognition_input_failed" };
  }
  if (!fingerprint.verified) reasons.push("Автоматическое распознавание не подтвердило совпадение: " + fingerprint.reason + ".");
  else reasons.push("Chromaprint/AcoustID подтвердил совпадение названия и исполнителя; оригинальность мастер-записи этим не доказывается.");

  try {
    coverKey = await downloadCover(track);
  } catch (error) {
    downloadErrors.push(error instanceof Error ? error.message : "Ошибка загрузки обложки.");
    reasons.push("Не удалось автоматически сохранить обложку; её можно заменить вручную.");
  }

  const artworkUrl = getArtworkUrl(track);
  const identifiedTitle = fingerprint.verified && fingerprint.title ? fingerprint.title : title;
  const identifiedArtists = fingerprint.verified && fingerprint.artists?.length ? fingerprint.artists : artists;
  const identifiedAlbum = cleanText(track.album?.title || track.album_title) || (fingerprint.verified ? fingerprint.album || null : null);
  const releaseDate = cleanText(track.release_date || track.releaseDate || track.created_at || track.create_date);
  const year = releaseDate ? new Date(releaseDate).getUTCFullYear() : Number(fingerprint.releaseYear || 0);
  const releaseYear = year && year >= 1900 && year <= 2100 ? year : null;
  const identifiedGenre = cleanText(track.genre) || (fingerprint.verified ? fingerprint.genre || "" : "");
  const permalink = cleanText(track.permalink);
  const sourceUrl = permalink.startsWith("https://") ? permalink : null;
  const streamUrl = AUDIUS + "/tracks/" + encodeURIComponent(trackId) + "/stream";

  const sourceMetadata = {
    market,
    isrc: cleanText(track.isrc) || null,
    tags,
    downloadable,
    streamGated: gated,
    unlisted,
    remixOf: track.remix_of || track.remixOf || null,
    stemOf: track.stem_of || track.stemOf || null,
    originalFilename: cleanText(track.orig_filename || track.origFilename) || null,
    playCount: Number(track.play_count || track.playCount || 0),
    favoriteCount: Number(track.favorite_count || track.favoriteCount || 0),
    sourceReleaseDate: releaseDate || null,
    audioSha256,
    audioDownloadMode,
    fingerprintProvider: fingerprint.provider,
    fingerprintVerified: fingerprint.verified,
    fingerprintTitle: fingerprint.title || null,
    fingerprintArtists: fingerprint.artists || [],
    fingerprintAlbum: fingerprint.album || null,
    fingerprintAcrid: fingerprint.acrid || null,
    musicbrainzRecordingId: fingerprint.recordingId || null,
    musicbrainzReleaseGroupId: fingerprint.releaseGroupId || null,
    recognizedReleaseYear: fingerprint.releaseYear || null,
    recognizedGenre: fingerprint.genre || null,
    recognizedReleaseType: fingerprint.releaseType || null,
    fingerprintReason: fingerprint.reason,
    downloadErrors,
  };

  const { data: discovered, error: insertError } = await supabase
    .from("blink_discovered_tracks")
    .insert({
      source: "audius",
      source_track_id: trackId,
      source_url: sourceUrl,
      title: identifiedTitle,
      artists: identifiedArtists,
      album: identifiedAlbum,
      genre: identifiedGenre || null,
      release_year: releaseYear,
      duration_seconds: Number.isFinite(Number(track.duration)) ? Math.max(0, Math.round(Number(track.duration))) : null,
      cover_url: artworkUrl,
      source_metadata: sourceMetadata,
      source_audio_url: streamUrl,
      audio_key: audioKey,
      cover_key: coverKey,
      status: "queued",
      updated_at: new Date().toISOString(),
    })
    .select("id")
    .single();

  if (insertError || !discovered) {
    for (const key of [audioKey, coverKey].filter(Boolean) as string[]) {
      try { await deleteAllVersions(key); } catch (cleanupError) {
        console.error("B2 rollback failed:", key, cleanupError);
      }
    }
    if (insertError?.code === "23505") return { queued: false, downloaded: false, skipped: "duplicate_race" };
    throw new Error("Не удалось сохранить найденную композицию: " + (insertError?.message || "unknown error"));
  }

  const checks = {
    source_downloadable: true,
    source_stream_gated: false,
    source_unlisted: false,
    source_remix_flag: hasRemixParent(track),
    metadata_flags: reasons.filter((reason) => !reason.startsWith("Проверка аудио")),
    audio_downloaded: Boolean(audioKey),
    cover_downloaded: Boolean(coverKey),
    audio_sha256: audioSha256,
    audio_fingerprint: fingerprint.verified ? "matched" : "not_verified",
    fingerprint_provider: fingerprint.provider,
    fingerprint_title: fingerprint.title || null,
    fingerprint_artists: fingerprint.artists || [],
    fingerprint_album: fingerprint.album || null,
    fingerprint_acrid: fingerprint.acrid || null,
    musicbrainz_recording_id: fingerprint.recordingId || null,
    musicbrainz_release_group_id: fingerprint.releaseGroupId || null,
    recognized_release_year: fingerprint.releaseYear || null,
    recognized_genre: fingerprint.genre || null,
    recognized_release_type: fingerprint.releaseType || null,
    fingerprint_reason: fingerprint.reason,
    original_version_verified: false,
    version_recognition: fingerprint.verified ? "metadata_match_not_originality_proof" : fingerprint.reason,
    auto_publish_blocked: true,
  };

  const { error: queueError } = await supabase.from("blink_moderation_queue").insert({
    discovered_track_id: discovered.id,
    status: "pending",
    moderation_score: null,
    moderation_reasons: reasons,
    checks,
    detected_metadata: {
      title: fingerprint.verified && fingerprint.title ? fingerprint.title : title,
      artists: fingerprint.verified && fingerprint.artists?.length ? fingerprint.artists : artists,
      album: cleanText(track.album?.title || track.album_title) || fingerprint.album || null,
      genre: identifiedGenre, releaseYear, durationSeconds: Number(track.duration) || null,
    },
    audio_key: audioKey,
    cover_key: coverKey,
  });

  if (queueError) {
    await supabase.from("blink_discovered_tracks").delete().eq("id", discovered.id);
    for (const key of [audioKey, coverKey].filter(Boolean) as string[]) {
      try { await deleteAllVersions(key); } catch (cleanupError) {
        console.error("B2 rollback after queue insert failed:", key, cleanupError);
      }
    }
    throw new Error("Не удалось создать запись в очереди модерации: " + queueError.message);
  }

  return { queued: true, downloaded: Boolean(audioKey) };
}


function normalizeExternalKey(value: string): string {
  return value.toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

function audioExtension(contentType: string, url: string): { ext: string; mime: string } | null {
  const mime = contentType.split(";")[0].trim().toLowerCase();
  const byMime: Record<string, { ext: string; mime: string }> = {
    "audio/mpeg": { ext: "mp3", mime: "audio/mpeg" },
    "audio/mp3": { ext: "mp3", mime: "audio/mpeg" },
    "audio/mp4": { ext: "m4a", mime: "audio/mp4" },
    "audio/aac": { ext: "aac", mime: "audio/aac" },
    "audio/flac": { ext: "flac", mime: "audio/flac" },
    "audio/x-flac": { ext: "flac", mime: "audio/flac" },
  };
  if (byMime[mime]) return byMime[mime];
  const ext = url.match(/\.(mp3|m4a|aac|flac)(?:\?|$)/i)?.[1]?.toLowerCase();
  return ext ? ({
    mp3: { ext: "mp3", mime: "audio/mpeg" },
    m4a: { ext: "m4a", mime: "audio/mp4" },
    aac: { ext: "aac", mime: "audio/aac" },
    flac: { ext: "flac", mime: "audio/flac" },
  } as Record<string, { ext: string; mime: string }>)[ext] : null;
}

type FingerprintResult = {
  configured: boolean;
  verified: boolean;
  originalVersionVerified: boolean;
  provider: string;
  title?: string;
  artists?: string[];
  album?: string;
  acrid?: string;
  recordingId?: string;
  releaseGroupId?: string;
  releaseYear?: number;
  genre?: string;
  releaseType?: string;
  reason: string;
};

async function getUnverifiedFingerprintState(
  bytes: Uint8Array,
  _contentType: string,
  _extension: string,
  expectedTitle: string,
  expectedArtists: string[],
): Promise<FingerprintResult> {
  const clientKey = Deno.env.get("ACOUSTID_CLIENT_KEY") || "";
  const userKey = Deno.env.get("ACOUSTID_USER_KEY") || "";
  if (bytes.byteLength > 40 * 1024 * 1024) {
    return { configured: true, verified: false, originalVersionVerified: false,
      provider: "chromaprint+acoustid", reason: "audio_too_large_for_inline_fingerprint" };
  }
  if (!clientKey) {
    return { configured: false, verified: false, originalVersionVerified: false,
      provider: "chromaprint+acoustid", reason: "acoustid_client_key_missing" };
  }

  try {
    // Decode the downloaded audio on the worker, so recognition does not depend
    // on an admin opening the dashboard. Chromaprint's AcoustID-compatible test2 preset.
    const decoded = await decodeAudio(bytes);
    const channels = Array.isArray(decoded.channelData) ? decoded.channelData : [];
    const sampleRate = Number(decoded.sampleRate);
    const duration = channels[0]?.length && sampleRate ? channels[0].length / sampleRate : 0;
    if (!channels.length || !sampleRate || duration < 10) {
      return { configured: true, verified: false, originalVersionVerified: false,
        provider: "chromaprint+acoustid", reason: "decoded_audio_too_short_or_empty" };
    }

    const mono = channels.length === 1 ? channels[0] : (() => {
      const left = channels[0], right = channels[1];
      const out = new Float32Array(Math.min(left.length, right.length));
      for (let i = 0; i < out.length; i++) out[i] = (left[i] + right[i]) * 0.5;
      return out;
    })();
    const pcm = new Int16Array(mono.length);
    for (let i = 0; i < mono.length; i++) {
      const sample = Math.max(-1, Math.min(1, mono[i]));
      pcm[i] = Math.round(sample * (sample < 0 ? 32768 : 32767));
    }

    const chromaprint = await import("https://esm.sh/rusty-chromaprint-wasm@0.1.5?bundle");
    if (typeof chromaprint.default === "function") await chromaprint.default();
    const result = chromaprint.fingerprintFromSamples(sampleRate, 1, pcm);
    if (!result?.compressed) throw new Error("Chromaprint did not return a fingerprint.");

    const form = new URLSearchParams({
      format: "json",
      duration: String(Math.round(duration)),
      fingerprint: result.compressed,
      meta: "recordings+releasegroups+compress",
    });
    const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded" });
    headers.set("Acoustid-App-Key", clientKey);
    if (userKey) headers.set("Acoustid-User-Key", userKey);
    const response = await fetch("https://api.acoustid.org/v2/lookup", {
      method: "POST", headers, body: form, signal: AbortSignal.timeout(18000),
    });
    if (!response.ok) throw new Error("AcoustID returned HTTP " + response.status);
    const payload = await response.json();
    if (payload?.status !== "ok") {
      const code = payload?.error?.code || "unknown";
      return { configured: true, verified: false, originalVersionVerified: false,
        provider: "chromaprint+acoustid", reason: "acoustid_error_" + code };
    }

    const results = Array.isArray(payload.results) ? payload.results : [];
    const candidates = results.flatMap((entry: any) => (entry.recordings || []).map((recording: any) => ({
      score: Number(entry.score || 0),
      title: cleanText(recording.title),
      artists: Array.isArray(recording.artists) ? recording.artists.map((artist: any) => cleanText(artist.name)).filter(Boolean) : [],
      album: cleanText(recording.releasegroups?.[0]?.title) || undefined,
      releaseGroupId: cleanText(recording.releasegroups?.[0]?.id) || undefined,
      releaseType: cleanText(recording.releasegroups?.[0]?.type) || undefined,
      recordingId: cleanText(recording.id) || undefined,
      acrid: cleanText(entry.id) || undefined,
    })));
    candidates.sort((a: any, b: any) => b.score - a.score);
    const best = candidates[0];
    if (!best) {
      return { configured: true, verified: false, originalVersionVerified: false,
        provider: "chromaprint+acoustid", reason: "acoustid_no_catalog_match" };
    }

    const norm = (value: string) => normalizeExternalKey(value);
    const titleMatch = norm(best.title) === norm(expectedTitle);
    const artistMatch = expectedArtists.some((artist) => best.artists.some((candidate: string) => norm(candidate) === norm(artist)));
    const verified = best.score >= 0.8 && titleMatch && artistMatch;
    let releaseYear: number | undefined;
    let genre: string | undefined;
    let releaseType = best.releaseType;
    if (verified && best.releaseGroupId) {
      try {
        const mbResponse = await fetch(
          "https://musicbrainz.org/ws/2/release-group/" + encodeURIComponent(best.releaseGroupId) + "?inc=releases+tags&fmt=json",
          { headers: { Accept: "application/json", "User-Agent": "BlinkDiscovery/1.0" }, signal: AbortSignal.timeout(10000) },
        );
        if (mbResponse.ok) {
          const releaseGroup = await mbResponse.json();
          const dateText = cleanText(releaseGroup["first-release-date"]) ||
            cleanText((releaseGroup.releases || []).map((r: any) => cleanText(r.date)).filter(Boolean).sort()[0]);
          const parsedYear = Number(dateText.slice(0, 4));
          if (parsedYear >= 1900 && parsedYear <= 2100) releaseYear = parsedYear;
          const tags = Array.isArray(releaseGroup.tags) ? releaseGroup.tags : [];
          genre = tags.map((tag: any) => cleanText(tag.name)).filter(Boolean).slice(0, 5).join(", ") || undefined;
          releaseType = cleanText(releaseGroup["primary-type"]) || releaseType;
        }
      } catch (metadataError) {
        console.warn("MusicBrainz metadata enrichment failed:", metadataError);
      }
    }
    return {
      configured: true, verified, originalVersionVerified: false,
      provider: "chromaprint+acoustid",
      title: best.title, artists: best.artists, album: best.album, acrid: best.acrid,
      recordingId: best.recordingId, releaseGroupId: best.releaseGroupId,
      releaseYear, genre, releaseType,
      reason: verified ? "acoustid_recording_metadata_match_not_originality_proof"
        : !titleMatch ? "acoustid_title_mismatch"
        : !artistMatch ? "acoustid_artist_mismatch" : "acoustid_low_score",
    };
  } catch (error) {
    console.error("Automatic Chromaprint/AcoustID recognition failed:", error);
    return { configured: true, verified: false, originalVersionVerified: false,
      provider: "chromaprint+acoustid",
      reason: error instanceof Error ? "recognition_failed:" + error.message.slice(0, 180) : "recognition_failed" };
  }
}

async function autoPublishIfEligible(
  settings: Record<string, any>,
  discoveredId: string,
  queueId: string,
  candidate: {
    title: string; artists: string[]; album: string | null; genre: string | null;
    releaseYear: number | null; releaseType: string; durationSeconds: number | null;
    sourceTrackId: string; audioKey: string | null; coverKey: string | null;
    checks: Record<string, any>;
  },
): Promise<{ published: boolean; reason?: string; trackId?: number }> {
  if (settings.auto_publish !== true) return { published: false, reason: "auto_publish_disabled" };

  const c = candidate.checks;
  const blockers: string[] = [];
  if (!candidate.audioKey || !candidate.coverKey) blockers.push("audio_or_cover_missing");
  if (!candidate.title || !candidate.artists.length || !candidate.genre ||
      !candidate.releaseYear || !["album", "single"].includes(candidate.releaseType)) {
    blockers.push("metadata_incomplete");
  }
  if (c.audio_match_score < 95 || c.title_match !== true || c.artist_match !== true) blockers.push("match_not_strong_enough");
  if (c.suspicious_version_marker === true) blockers.push("suspected_alternative_version");
  if (c.duration_delta_seconds == null || c.duration_delta_seconds > 3) blockers.push("duration_not_verified");
  if (c.audio_fingerprint !== "verified" || c.original_version_verified !== true) blockers.push("originality_not_verified");
  if (c.exact_audio_duplicate_check !== "clear") blockers.push("duplicate_check_not_passed");
  if (blockers.length) return { published: false, reason: blockers.join(",") };

  const audioKey = candidate.audioKey!;
  const coverKey = candidate.coverKey!;
  if (!/^quarantine-audio\/[a-zA-Z0-9-]+\.(mp3|m4a|aac|flac)$/.test(audioKey) ||
      !/^quarantine-covers\/[a-zA-Z0-9-]+\.(jpg|png|webp)$/.test(coverKey)) {
    return { published: false, reason: "invalid_quarantine_keys" };
  }

  const audioExt = audioKey.split(".").pop()!;
  const coverExt = coverKey.split(".").pop()!;
  const publicAudioKey = "tracks/" + crypto.randomUUID() + "." + audioExt;
  const publicCoverKey = "covers/" + crypto.randomUUID() + "." + coverExt;
  const rollback = async () => {
    try { await deleteAllVersions(publicAudioKey); } catch (e) { console.error("Auto-publish audio rollback:", e); }
    try { await deleteAllVersions(publicCoverKey); } catch (e) { console.error("Auto-publish cover rollback:", e); }
  };

  let createdTrackId: number | null = null;
  try {
    // Re-check the catalog immediately before publishing to reduce duplicate races.
    const { data: artistMatches, error: artistLookupError } = await supabase
      .from("artists").select("id,name").in("name", candidate.artists);
    if (artistLookupError) throw artistLookupError;
    const existingArtistIds = (artistMatches || []).map((a: any) => a.id);
    if (existingArtistIds.length) {
      const { data: duplicates, error: duplicateError } = await supabase
        .from("tracks").select("id,title,artist_id")
        .eq("title", candidate.title).in("artist_id", existingArtistIds).limit(1);
      if (duplicateError) throw duplicateError;
      if (duplicates?.length) return { published: false, reason: "catalog_duplicate" };
    }

    await s3.send(new CopyObjectCommand({
      Bucket: BUCKET, Key: publicAudioKey, CopySource: BUCKET + "/" + audioKey,
    }));
    await s3.send(new CopyObjectCommand({
      Bucket: BUCKET, Key: publicCoverKey, CopySource: BUCKET + "/" + coverKey,
    }));

    const artistRecords: { id: number }[] = [];
    for (const artistName of candidate.artists) {
      let { data: artist, error } = await supabase.from("artists")
        .select("id").eq("name", artistName).maybeSingle();
      if (error) throw error;
      if (!artist) {
        const created = await supabase.from("artists").insert({ name: artistName })
          .select("id").single();
        if (created.error || !created.data) throw created.error || new Error("Artist insert failed");
        artist = created.data;
      }
      artistRecords.push(artist);
    }

    let albumId: number | null = null;
    if (candidate.releaseType === "album" && candidate.album) {
      const existing = await supabase.from("albums").select("id")
        .eq("title", candidate.album).eq("artist_id", artistRecords[0].id).maybeSingle();
      if (existing.error) throw existing.error;
      if (existing.data) albumId = existing.data.id;
      else {
        const created = await supabase.from("albums").insert({
          title: candidate.album, artist_id: artistRecords[0].id,
          cover_url: publicCoverKey, release_year: candidate.releaseYear,
        }).select("id").single();
        if (created.error || !created.data) throw created.error || new Error("Album insert failed");
        albumId = created.data.id;
      }
    }

    const track = await supabase.from("tracks").insert({
      title: candidate.title, artist_id: artistRecords[0].id, album_id: albumId,
      genre: candidate.genre, duration_seconds: candidate.durationSeconds,
      release_year: candidate.releaseYear, audio_path: publicAudioKey,
      cover_url: publicCoverKey, source_type: "other", source_ref: candidate.sourceTrackId,
    }).select("id").single();
    if (track.error || !track.data) throw track.error || new Error("Track insert failed");
    createdTrackId = track.data.id;

    const links = await supabase.from("track_artists").insert(
      artistRecords.map((artist) => ({ track_id: track.data.id, artist_id: artist.id })),
    );
    if (links.error) {
      await supabase.from("tracks").delete().eq("id", track.data.id);
      throw links.error;
    }

    const now = new Date().toISOString();
    const queueUpdate = await supabase.from("blink_moderation_queue").update({
      status: "published", reviewed_at: now, reviewed_by: null,
      published_track_id: track.data.id, updated_at: now,
    }).eq("id", queueId).eq("status", "pending").select("id").maybeSingle();
    if (queueUpdate.error || !queueUpdate.data) {
      await supabase.from("track_artists").delete().eq("track_id", track.data.id);
      await supabase.from("tracks").delete().eq("id", track.data.id);
      throw queueUpdate.error || new Error("Moderation item is no longer pending");
    }

    const discoveredUpdate = await supabase.from("blink_discovered_tracks").update({
      status: "published", linked_track_id: track.data.id,
      audio_key: publicAudioKey, cover_key: publicCoverKey, updated_at: now,
    }).eq("id", discoveredId);
    if (discoveredUpdate.error) throw discoveredUpdate.error;

    // Quarantine cleanup happens only after the public track and moderation state are committed.
    for (const key of [audioKey, coverKey]) {
      try { await deleteAllVersions(key); }
      catch (error) { console.error("Auto-publish quarantine cleanup warning:", key, error); }
    }
    return { published: true, trackId: track.data.id };
  } catch (error) {
    if (createdTrackId !== null) {
      await supabase.from("track_artists").delete().eq("track_id", createdTrackId);
      await supabase.from("tracks").delete().eq("id", createdTrackId);
    }
    await supabase.from("blink_moderation_queue").update({
      status: "pending", published_track_id: null, reviewed_at: null, reviewed_by: null,
    }).eq("id", queueId);
    await supabase.from("blink_discovered_tracks").update({
      status: "queued", linked_track_id: null, audio_key: audioKey, cover_key: coverKey,
    }).eq("id", discoveredId);
    await rollback();
    console.error("Auto-publish failed; item remains available for review:", error);
    return { published: false, reason: "publish_operation_failed" };
  }
}

async function saveExternalTrack(
  chart: ChartCandidate,
  audio: AudioCandidate,
  chartSources: string[],
  settings: Record<string, any>,
  providerConfig: { source: string; audioHosts: string[] } = { source: "hitmoz", audioHosts: [...HITMOZ_AUDIO_HOSTS] },
): Promise<{ queued: boolean; downloaded: boolean; skipped?: string; published?: boolean }> {
  const sourceTrackId = String((audio.raw as Record<string, unknown>).id || "");
  if (!sourceTrackId) return { queued: false, downloaded: false, skipped: "missing_source_id" };

  const title = cleanText(chart.title);
  const artists = chart.artists.filter(Boolean);
  if (!title || !artists.length) return { queued: false, downloaded: false, skipped: "missing_metadata" };

  const { data: existing, error: existingError } = await supabase
    .from("blink_discovered_tracks").select("id")
    .eq("source", providerConfig.source).eq("source_track_id", sourceTrackId).maybeSingle();
  if (existingError) throw new Error("Duplicate lookup failed: " + existingError.message);
  if (existing) return { queued: false, downloaded: false, skipped: "duplicate" };

  const titleMismatch = normalizeExternalKey(title) !== normalizeExternalKey(audio.title);
  const artistMatch = artists.some((artist) => audio.artists.some((candidate) =>
    normalizeExternalKey(candidate) === normalizeExternalKey(artist)));
  const durationDelta = chart.durationSeconds && audio.durationSeconds
    ? Math.abs(chart.durationSeconds - audio.durationSeconds) : null;
  const suspect = /remix|slowed|sped up|nightcore|reverb|live|karaoke|cover|instrumental/i.test(audio.title);
  const reasons = [
    "Найдено через чарт/поиск HitMoz; перед публикацией проверь совпадение версии.",
    "Результат проверки оригинальной версии фиксируется отдельно через ACRCloud; при отсутствии уверенного совпадения трек остаётся в модерации.",
  ];
  if (titleMismatch) reasons.push("Название найденного аудио отличается от названия в чарте.");
  if (!artistMatch) reasons.push("Исполнитель найденного аудио не совпал с исполнителем в чарте.");
  if (durationDelta !== null && durationDelta > 8) reasons.push("Длительность отличается более чем на 8 секунд.");
  if (suspect) reasons.push("В названии обнаружен признак ремикса/альтернативной версии.");

  let audioKey: string | null = null;
  let coverKey: string | null = null;
  let audioSha256: string | null = null;
  let fingerprint: FingerprintResult = { configured: false, verified: false, originalVersionVerified: false, provider: "acrcloud", reason: "not_run" };
  const downloadErrors: string[] = [];

  try {
    const file = await downloadProviderFile(audio.audioUrl, providerConfig.audioHosts, AUDIO_MAX_BYTES, "audio");
    const type = audioExtension(file.contentType, file.finalUrl);
    if (!type) throw new Error("Unsupported audio format.");
    const hashBuffer = await crypto.subtle.digest("SHA-256", file.bytes);
    try {
      fingerprint = await getUnverifiedFingerprintState(file.bytes, type.mime, type.ext, title, artists);
    } catch (fingerprintError) {
      fingerprint = { configured: true, verified: false, originalVersionVerified: false,
        provider: "acrcloud", reason: "acrcloud_request_failed" };
      console.error("ACRCloud recognition failed:", fingerprintError);
    }
    if (!fingerprint.verified) reasons.push("Проверка аудио ACRCloud не подтвердила совпадение: " + fingerprint.reason + ".");
    audioSha256 = Array.from(new Uint8Array(hashBuffer)).map((n) => n.toString(16).padStart(2, "0")).join("");
    audioKey = "quarantine-audio/" + crypto.randomUUID() + "." + type.ext;
    await s3.send(new PutObjectCommand({
      Bucket: BUCKET, Key: audioKey, Body: file.bytes,
      ContentType: type.mime, ContentLength: file.bytes.byteLength,
    }));
  } catch (error) {
    downloadErrors.push(error instanceof Error ? error.message : "Audio download failed.");
    reasons.push("Не удалось скачать аудио автоматически; можно загрузить файл вручную.");
  }

  const coverUrl = audio.coverUrl || chart.coverUrl;
  if (coverUrl) {
    try {
      const file = await downloadProviderFile(coverUrl,
        [...HITMOZ_COVER_HOSTS, "avatars.yandex.net", "jamendo.com"], COVER_MAX_BYTES, "image");
      const mime = file.contentType.split(";")[0].trim().toLowerCase();
      const ext = mime === "image/jpeg" ? "jpg" : mime === "image/png" ? "png" :
        mime === "image/webp" ? "webp" : null;
      if (ext) {
        coverKey = "quarantine-covers/" + crypto.randomUUID() + "." + ext;
        await s3.send(new PutObjectCommand({
          Bucket: BUCKET, Key: coverKey, Body: file.bytes,
          ContentType: mime, ContentLength: file.bytes.byteLength,
        }));
      }
    } catch (error) {
      downloadErrors.push(error instanceof Error ? error.message : "Cover download failed.");
      reasons.push("Не удалось автоматически сохранить обложку.");
    }
  }

  // Do not create moderation records that cannot be previewed or reviewed as audio.
  // A provider page URL is not a playable audio file and must never be used as an audio source.
  if (!audioKey) {
    if (coverKey) {
      try { await deleteAllVersions(coverKey); }
      catch (cleanupError) { console.error("Orphan cover cleanup failed:", coverKey, cleanupError); }
    }
    return { queued: false, downloaded: false, skipped: "audio_download_failed" };
  }

  let exactAudioDuplicateCheck: "clear" | "duplicate" | "check_failed" | "not_checked" = "not_checked";
  if (audioSha256) {
    const hashLookup = await supabase.from("blink_discovered_tracks")
      .select("id").contains("source_metadata", { audio_sha256: audioSha256 }).limit(1);
    if (hashLookup.error) {
      exactAudioDuplicateCheck = "check_failed";
      reasons.push("Не удалось проверить аудиофайл на точный SHA-256-дубль.");
    } else {
      exactAudioDuplicateCheck = hashLookup.data?.length ? "duplicate" : "clear";
      if (exactAudioDuplicateCheck === "duplicate") reasons.push("Обнаружен точный дубль аудиофайла по SHA-256.");
    }
  }

  const albumMeta = (chart.raw as any).album || null;
  const albumTitle = cleanText(albumMeta?.title || albumMeta?.name) || null;
  const rawGenres = (chart.raw as any).genres;
  const genreName = Array.isArray(rawGenres)
    ? rawGenres.map((value: unknown) => typeof value === "string" ? cleanText(value) : cleanText((value as any)?.name)).filter(Boolean).join(", ") || null
    : cleanText(rawGenres) || null;
  const yearValue = Number(albumMeta?.year || albumMeta?.releaseYear || albumMeta?.release_date?.slice?.(0, 4) || 0);
  const releaseYear = Number.isInteger(yearValue) && yearValue >= 1900 && yearValue <= 2100 ? yearValue : null;
  const releaseTypeRaw = cleanText(albumMeta?.type || (chart.raw as any).releaseType).toLowerCase();
  const isSingle = releaseTypeRaw === "single" || releaseTypeRaw === "сингл";

  const metadata = {
    chart_sources: chartSources,
    chart_name: chart.chartName,
    chart_position: chart.chartPosition,
    chart_source_track_id: chart.sourceTrackId,
    chart_source_url: chart.sourceUrl,
    audio_provider: audio.provider,
    source_provider: providerConfig.source,
    license_url: cleanText((chart.raw as any).licenseUrl) || null,
    provider_download_allowed: providerConfig.source === "jamendo" ? true : null,
    audio_source_url: audio.pageUrl,
    audio_match_score: audio.score,
    audio_sha256: audioSha256,
    title_match: !titleMismatch,
    artist_match: artistMatch,
    duration_delta_seconds: durationDelta,
    metadata_complete: Boolean(title && artists.length && genreName && releaseYear && (albumTitle || isSingle)),
    release_type: isSingle ? "single" : albumTitle ? "album" : "unknown",
    audio_sha256_duplicate_check: exactAudioDuplicateCheck,
    audio_fingerprint: fingerprint.verified ? "verified" : "not_verified",
    original_version_verified: fingerprint.originalVersionVerified,
    fingerprint_provider: fingerprint.provider,
    fingerprint_title: fingerprint.title || null,
    fingerprint_artists: fingerprint.artists || [],
    fingerprint_album: fingerprint.album || null,
    fingerprint_acrid: fingerprint.acrid || null,
    fingerprint_reason: fingerprint.reason,
    version_recognition: fingerprint.verified ? "metadata_match_no_alternate_markers" : fingerprint.reason,
    auto_publish_blockers: [
      ...(!audioKey ? ["audio_missing"] : []),
      ...(!coverKey ? ["cover_missing"] : []),
      ...(!genreName ? ["genre_missing"] : []),
      ...(!releaseYear ? ["release_year_missing"] : []),
      ...(!albumTitle && !isSingle ? ["album_or_single_unconfirmed"] : []),
      ...(titleMismatch ? ["title_mismatch"] : []),
      ...(!artistMatch ? ["artist_mismatch"] : []),
      ...(durationDelta !== null && durationDelta > 3 ? ["duration_mismatch"] : []),
      ...(suspect ? ["suspected_alternative_version"] : []),
      ...(exactAudioDuplicateCheck !== "clear" ? ["exact_audio_duplicate_check_" + exactAudioDuplicateCheck] : []),
      ...(fingerprint.verified ? [] : ["audio_fingerprint_unverified", "original_version_unverified"]),
    ],
    auto_publish_blocked: true,
    download_errors: downloadErrors,
  };

  const { data: discovered, error: insertError } = await supabase
    .from("blink_discovered_tracks")
    .insert({
      source: providerConfig.source,
      source_track_id: sourceTrackId,
      source_url: audio.pageUrl || chart.sourceUrl || null,
      title,
      artists,
      album: albumTitle,
      genre: genreName,
      release_year: releaseYear,
      duration_seconds: chart.durationSeconds || audio.durationSeconds,
      cover_url: coverUrl,
      source_metadata: metadata,
      source_audio_url: audio.pageUrl,
      audio_key: audioKey,
      cover_key: coverKey,
      status: "queued",
      updated_at: new Date().toISOString(),
    })
    .select("id").single();

  if (insertError || !discovered) {
    for (const key of [audioKey, coverKey].filter(Boolean) as string[]) {
      try { await deleteAllVersions(key); } catch (error) { console.error("External B2 rollback failed:", key, error); }
    }
    if (insertError?.code === "23505") return { queued: false, downloaded: false, skipped: "duplicate_race" };
    throw new Error("Could not save discovered track: " + (insertError?.message || "unknown"));
  }

  const checks = {
    source: providerConfig.source,
    chart_sources: chartSources,
    audio_match_score: audio.score,
    title_match: !titleMismatch,
    artist_match: artistMatch,
    duration_delta_seconds: durationDelta,
    suspicious_version_marker: suspect,
    audio_downloaded: Boolean(audioKey),
    cover_downloaded: Boolean(coverKey),
    metadata_complete: Boolean(title && artists.length && genreName && releaseYear && (albumTitle || isSingle)),
    release_type: isSingle ? "single" : albumTitle ? "album" : "unknown",
    audio_sha256: audioSha256,
    exact_audio_duplicate_check: exactAudioDuplicateCheck,
    audio_fingerprint: fingerprint.verified ? "verified" : "not_verified",
    original_version_verified: fingerprint.originalVersionVerified,
    fingerprint_provider: fingerprint.provider,
    fingerprint_title: fingerprint.title || null,
    fingerprint_artists: fingerprint.artists || [],
    fingerprint_album: fingerprint.album || null,
    fingerprint_acrid: fingerprint.acrid || null,
    fingerprint_reason: fingerprint.reason,
    version_recognition: fingerprint.verified ? "metadata_match_no_alternate_markers" : fingerprint.reason,
    auto_publish_blockers: [
      ...(!audioKey ? ["audio_missing"] : []),
      ...(!coverKey ? ["cover_missing"] : []),
      ...(!genreName ? ["genre_missing"] : []),
      ...(!releaseYear ? ["release_year_missing"] : []),
      ...(!albumTitle && !isSingle ? ["album_or_single_unconfirmed"] : []),
      ...(titleMismatch ? ["title_mismatch"] : []),
      ...(!artistMatch ? ["artist_mismatch"] : []),
      ...(durationDelta !== null && durationDelta > 3 ? ["duration_mismatch"] : []),
      ...(suspect ? ["suspected_alternative_version"] : []),
      ...(exactAudioDuplicateCheck !== "clear" ? ["exact_audio_duplicate_check_" + exactAudioDuplicateCheck] : []),
      ...(fingerprint.verified ? [] : ["audio_fingerprint_unverified", "original_version_unverified"]),
    ],
    auto_publish_blocked: true,
  };
  const { data: queueItem, error: queueError } = await supabase.from("blink_moderation_queue").insert({
    discovered_track_id: discovered.id,
    status: "pending",
    moderation_score: audio.score,
    moderation_reasons: reasons,
    checks,
    detected_metadata: {
      title, artists, album: albumTitle, genre: genreName, releaseYear,
      releaseType: isSingle ? "single" : albumTitle ? "album" : "unknown",
      durationSeconds: chart.durationSeconds || audio.durationSeconds,
    },
    audio_key: audioKey,
    cover_key: coverKey,
  }).select("id").single();
  if (queueError || !queueItem) {
    await supabase.from("blink_discovered_tracks").delete().eq("id", discovered.id);
    for (const key of [audioKey, coverKey].filter(Boolean) as string[]) {
      try { await deleteAllVersions(key); } catch (error) { console.error("External queue rollback failed:", key, error); }
    }
    throw new Error("Could not create moderation item: " + (queueError?.message || "unknown"));
  }

  const autoResult = await autoPublishIfEligible(settings, discovered.id, queueItem.id, {
    title, artists, album: albumTitle, genre: genreName, releaseYear,
    releaseType: isSingle ? "single" : albumTitle ? "album" : "unknown",
    durationSeconds: chart.durationSeconds || audio.durationSeconds,
    sourceTrackId, audioKey, coverKey, checks,
  });
  if (autoResult.published) return { queued: true, downloaded: true, published: true };
  if (autoResult.reason && settings.auto_publish === true) {
    await supabase.from("blink_moderation_queue").update({
      checks: { ...checks, auto_publish_blocked: true, auto_publish_blockers: [
        ...(checks.auto_publish_blockers || []), autoResult.reason,
      ] },
    }).eq("id", queueItem.id);
  }
  return { queued: true, downloaded: Boolean(audioKey) };
}

async function runMultiSourceDiscovery(settings: Record<string, any>, dryRun: boolean) {
  const sources = Array.isArray(settings.sources) ? settings.sources : ["hitmoz", "yandex_music"];
  const chartResults: ChartCandidate[][] = [];
  const sourceErrors: string[] = [];
  let audioFirstTracks: Record<string, any>[] = [];

  // Fetch actual audio candidates first. Charts remain optional metadata signals.
  const [latestResult, trendingResult] = await Promise.allSettled([
    fetchAudiusTracks("/tracks/latest?limit=100"),
    fetchAudiusTracks("/tracks/trending?limit=100&time=week"),
  ]);
  const audioPool: Record<string, any>[] = [];
  if (latestResult.status === "fulfilled") audioPool.push(...latestResult.value);
  else sourceErrors.push("audius_latest: " + String(latestResult.reason?.message || latestResult.reason));
  if (trendingResult.status === "fulfilled") audioPool.push(...trendingResult.value);
  else sourceErrors.push("audius_trending: " + String(trendingResult.reason?.message || trendingResult.reason));
  const audioUnique = new Map<string, Record<string, any>>();
  for (const track of audioPool) {
    const id = cleanText(track.id);
    if (id && !audioUnique.has(id)) audioUnique.set(id, track);
  }
  audioFirstTracks = [...audioUnique.values()];

  if (sources.includes("hitmoz")) {
    try { chartResults.push(await collectHitmozTop(100)); }
    catch (error) { sourceErrors.push("hitmoz_chart: " + String(error instanceof Error ? error.message : error)); }
  }
  if (sources.includes("yandex_music")) {
    try { chartResults.push(await collectYandexRussiaChart(Deno.env.get("YANDEX_MUSIC_TOKEN") || undefined)); }
    catch (error) { sourceErrors.push("yandex_chart: " + String(error instanceof Error ? error.message : error)); }
  }

  const seeds = ["MACAN", "4К", "Баста", "Гуф", "Kizaru"];
  const seedResults = await Promise.allSettled(seeds.map((artist) => searchHitmoz(artist, 8)));
  const seedCandidates: ChartCandidate[] = [];
  for (let i = 0; i < seedResults.length; i++) {
    const result = seedResults[i];
    if (result.status === "rejected") {
      sourceErrors.push("artist_search_" + seeds[i] + ": " + String(result.reason?.message || result.reason));
      continue;
    }
    for (const item of result.value) {
      seedCandidates.push({
        source: "artist_search",
        sourceTrackId: String((item.raw as Record<string, unknown>).id || item.audioUrl),
        sourceUrl: item.pageUrl || "",
        title: item.title,
        artists: item.artists,
        durationSeconds: item.durationSeconds,
        coverUrl: item.coverUrl,
        chartPosition: null,
        chartName: "Artist watchlist: " + seeds[i],
        raw: { audioUrl: item.audioUrl, score: item.score, id: (item.raw as Record<string, unknown>).id },
      });
    }
  }

  const jamendoCandidates: AudioCandidate[] = [];
  if (sources.includes("jamendo")) {
    const clientId = Deno.env.get("JAMENDO_CLIENT_ID") || "";
    if (!clientId) sourceErrors.push("jamendo: JAMENDO_CLIENT_ID secret is not configured");
    else {
      const jamendoResults = await Promise.allSettled(seeds.map((artist) => searchJamendoTracks(artist, clientId, 8)));
      for (let i = 0; i < jamendoResults.length; i++) {
        const result = jamendoResults[i];
        if (result.status === "fulfilled") jamendoCandidates.push(...result.value);
        else sourceErrors.push("jamendo_search_" + seeds[i] + ": " + String(result.reason?.message || result.reason));
      }
    }
  }

  const merged = new Map<string, { chart: ChartCandidate; sources: Set<string> }>();
  for (const candidate of [...chartResults.flat(), ...seedCandidates]) {
    const key = normalizeExternalKey(candidate.title + " " + candidate.artists.join(" "));
    if (!key) continue;
    const existing = merged.get(key);
    if (existing) {
      existing.sources.add(candidate.source + ":" + candidate.chartName);
      // Enrich sparse chart entries with metadata from another chart provider.
      const currentAlbum = (existing.chart.raw as Record<string, any>).album;
      const incomingAlbum = (candidate.raw as Record<string, any>).album;
      const currentGenres = (existing.chart.raw as Record<string, any>).genres;
      const incomingGenres = (candidate.raw as Record<string, any>).genres;
      existing.chart.raw = {
        ...(existing.chart.raw as Record<string, unknown>),
        ...(incomingAlbum && !currentAlbum ? { album: incomingAlbum } : {}),
        ...(Array.isArray(incomingGenres) && incomingGenres.length && (!Array.isArray(currentGenres) || !currentGenres.length)
          ? { genres: incomingGenres } : {}),
      };
      if (!existing.chart.coverUrl && candidate.coverUrl) existing.chart.coverUrl = candidate.coverUrl;
      if (!existing.chart.durationSeconds && candidate.durationSeconds) existing.chart.durationSeconds = candidate.durationSeconds;
    } else merged.set(key, { chart: candidate, sources: new Set([candidate.source + ":" + candidate.chartName]) });
  }

  const candidates = [...merged.values()].sort((a, b) =>
    b.sources.size - a.sources.size ||
    (a.chart.chartPosition || 9999) - (b.chart.chartPosition || 9999));
  if (dryRun) {
    return {
      dryRun: true,
      chartCounts: chartResults.map((items) => items.length),
      artistWatchlistCount: seedCandidates.length,
      uniqueCandidates: candidates.length,
      sourceErrors,
      sample: candidates.slice(0, 20).map((item) => ({
        title: item.chart.title, artists: item.chart.artists,
        chartSources: [...item.sources], chartPosition: item.chart.chartPosition,
        durationSeconds: item.chart.durationSeconds,
      })),
      audioFirstCandidates: audioFirstTracks.length,
      jamendoCandidates: jamendoCandidates.length,
      downloadsAttempted: 0,
      databaseWrites: 0,
    };
  }

  const limit = Math.min(MAX_DOWNLOADS_PER_RUN, Math.max(1, Number(settings.max_candidates_per_run) || 5));
  let queued = 0, downloaded = 0, skipped = 0;
  const skipReasons: Record<string, number> = {};
  let scanned = 0;

  // Audio-first pass: download public tracks before trying chart-derived URLs.
  for (const track of audioFirstTracks) {
    if (queued >= limit) break;
    scanned++;
    try {
      const result = await processTrack(track, Array.isArray(settings.markets) ? settings.markets : ["ru", "global"]);
      if (result.queued) {
        queued++;
        if (result.downloaded) downloaded++;
      } else {
        skipped++;
        const reason = result.skipped || "skipped";
        skipReasons[reason] = (skipReasons[reason] || 0) + 1;
      }
    } catch (error) {
      skipped++;
      skipReasons.audio_first_processing_error = (skipReasons.audio_first_processing_error || 0) + 1;
      console.error("Audio-first track processing failed:", track.id, error);
    }
  }

  for (const candidate of jamendoCandidates) {
    if (queued >= limit) break;
    scanned++;
    try {
      const raw = candidate.raw as Record<string, any>;
      const requestedArtist = seeds.find((seed) => candidate.artists.some((artist) => normalizeExternalKey(artist) === normalizeExternalKey(seed)));
      if (!requestedArtist) { skipped++; skipReasons.jamendo_artist_mismatch = (skipReasons.jamendo_artist_mismatch || 0) + 1; continue; }
      const releasedYear = Number(String(raw.releaseDate || "").slice(0, 4));
      const album = raw.album ? { title: raw.album, year: Number.isInteger(releasedYear) ? releasedYear : null } : null;
      const chart: ChartCandidate = { source: "jamendo", sourceTrackId: String(raw.id), sourceUrl: candidate.pageUrl || "", title: candidate.title, artists: candidate.artists, durationSeconds: candidate.durationSeconds, coverUrl: candidate.coverUrl, chartPosition: null, chartName: "Jamendo downloadable tracks", raw: { album, genres: raw.genres || [], releaseDate: raw.releaseDate, licenseUrl: raw.licenseUrl } };
      const result = await saveExternalTrack(chart, candidate, ["jamendo:artist_search"], settings, { source: "jamendo", audioHosts: ["jamendo.com"] });
      if (result.queued) { queued++; if (result.downloaded) downloaded++; }
      else { skipped++; const reason = result.skipped || "skipped"; skipReasons[reason] = (skipReasons[reason] || 0) + 1; }
    } catch (error) {
      skipped++; skipReasons.jamendo_processing_error = (skipReasons.jamendo_processing_error || 0) + 1;
      console.error("Jamendo candidate failed:", candidate.title, error);
    }
  }

  for (const item of candidates) {
    if (queued >= limit) break;
    scanned++;
    try {
      let audio: AudioCandidate | null = null;
      const directUrl = (item.chart.raw as Record<string, unknown>).download ||
        (item.chart.raw as Record<string, unknown>).audioUrl;
      if (typeof directUrl === "string" && directUrl.startsWith("https://")) {
        audio = {
          provider: "hitmoz",
          pageUrl: item.chart.sourceUrl || null,
          audioUrl: directUrl,
          title: item.chart.title,
          artists: item.chart.artists,
          durationSeconds: item.chart.durationSeconds,
          coverUrl: item.chart.coverUrl,
          score: 100,
          raw: { id: item.chart.sourceTrackId },
        };
      } else {
        const matches = await findHitmozAudio(item.chart);
        audio = matches[0] || null;
      }
      if (!audio || audio.score < 70) {
        skipped++;
        skipReasons.audio_not_found = (skipReasons.audio_not_found || 0) + 1;
        continue;
      }
      const result = await saveExternalTrack(item.chart, audio, [...item.sources], settings);
      if (result.queued) {
        queued++;
        if (result.downloaded) downloaded++;
      } else {
        skipped++;
        const reason = result.skipped || "skipped";
        skipReasons[reason] = (skipReasons[reason] || 0) + 1;
      }
    } catch (error) {
      skipped++;
      skipReasons.processing_error = (skipReasons.processing_error || 0) + 1;
      console.error("Multi-source candidate failed:", item.chart.title, error);
    }
  }

  return {
    dryRun: false,
    chartCounts: chartResults.map((items) => items.length),
    artistWatchlistCount: seedCandidates.length,
    audioFirstCandidates: audioFirstTracks.length,
    jamendoCandidates: jamendoCandidates.length,
    uniqueCandidates: candidates.length,
    candidateLimit: limit,
    candidatesScanned: scanned,
    queued, downloaded, skipped,
    skipReasons,
    sourceErrors,
    autoPublishBlocked: true,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    if (!SERVICE_KEY || !BUCKET || !Deno.env.get("B2_KEY_ID") ||
        !Deno.env.get("B2_APPLICATION_KEY") || !Deno.env.get("B2_ENDPOINT") ||
        !Deno.env.get("B2_REGION")) {
      return json({ error: "Server configuration is incomplete." }, 500);
    }

    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "Unauthorized" }, 401);
    const { data: valid, error: authError } = await supabase.rpc(
      "blink_validate_discovery_secret", { p_token: token },
    );
    if (authError || valid !== true) return json({ error: "Unauthorized" }, 401);
    const requestBody = await req.json().catch(() => ({}));
    const manualTest = ["manual-test", "multi-source-dry-run", "multi-source"].includes(requestBody?.trigger);

    const { data: settings, error: settingsError } = await supabase
      .from("blink_discovery_settings").select("*").eq("id", 1).single();
    if (settingsError || !settings) return json({ error: "Discovery settings are unavailable." }, 500);
    if (settings.enabled !== true && requestBody?.trigger !== "multi-source-dry-run") return json({ success: true, skipped: true, reason: "disabled" });

    const intervalMinutes = Math.max(15, Number(settings.interval_minutes) || 15);
    const { data: latestRun, error: latestError } = await supabase
      .from("blink_discovery_runs").select("started_at")
      .order("started_at", { ascending: false }).limit(1).maybeSingle();
    if (latestError) return json({ error: "Could not read previous discovery run." }, 500);
    if (!manualTest && latestRun?.started_at) {
      const elapsed = Date.now() - new Date(latestRun.started_at).getTime();
      if (elapsed < intervalMinutes * 60 * 1000 - 30000) {
        return json({ success: true, skipped: true, reason: "interval_not_elapsed" });
      }
    }

    const { data: run, error: runError } = await supabase
      .from("blink_discovery_runs")
      .insert({ status: "running", summary: { source: "audius", mode: "mix" } })
      .select("id").single();
    if (runError || !run) return json({ error: "Could not create discovery run." }, 500);

    const configuredSources = Array.isArray(settings.sources) ? settings.sources : [];
    if (requestBody?.trigger === "multi-source" || requestBody?.trigger === "multi-source-dry-run" || configuredSources.some((source: string) => ["hitmoz", "yandex_music", "jamendo"].includes(source))) {
      try {
        const result = await runMultiSourceDiscovery(settings, requestBody.trigger === "multi-source-dry-run");
        const summary = { source: "multi-source", ...result };
        const { error: completeError } = await supabase.from("blink_discovery_runs")
          .update({
            status: "completed",
            completed_at: new Date().toISOString(),
            discovered_count: Number((result as any).queued || 0),
            downloaded_count: Number((result as any).downloaded || 0),
            queued_count: Number((result as any).queued || 0),
            published_count: 0,
            summary,
            error_message: (result as any).sourceErrors?.length ? (result as any).sourceErrors.join(" | ") : null,
          }).eq("id", run.id);
        if (completeError) throw new Error("Could not finalize multi-source run: " + completeError.message);
        return json({ success: true, runId: run.id, ...result });
      } catch (error) {
        await supabase.from("blink_discovery_runs").update({
          status: "failed", completed_at: new Date().toISOString(),
          error_message: error instanceof Error ? error.message : "Multi-source discovery failed",
        }).eq("id", run.id);
        throw error;
      }
    }

    let latestTracks: Record<string, any>[] = [];
    let trendingTracks: Record<string, any>[] = [];
    const sourceErrors: string[] = [];
    const [latestResult, trendingResult] = await Promise.allSettled([
      fetchAudiusTracks("/tracks/latest?limit=100"),
      fetchAudiusTracks("/tracks/trending?limit=100&time=week"),
    ]);
    if (latestResult.status === "fulfilled") latestTracks = latestResult.value;
    else sourceErrors.push("latest: " + String(latestResult.reason?.message || latestResult.reason));
    if (trendingResult.status === "fulfilled") trendingTracks = trendingResult.value;
    else sourceErrors.push("trending: " + String(trendingResult.reason?.message || trendingResult.reason));

    try {
      if (!latestTracks.length && !trendingTracks.length) {
        throw new Error(sourceErrors.join("; ") || "Audius returned no tracks.");
      }
      // Interleave trending and latest tracks so the "mix" mode does not fill
      // the entire batch with only the first page of recent uploads.
      const merged = new Map<string, Record<string, any>>();
      const candidatePool: Record<string, any>[] = [];
      const maxPool = Math.max(latestTracks.length, trendingTracks.length);
      for (let index = 0; index < maxPool; index++) {
        const trending = trendingTracks[index];
        const latest = latestTracks[index];
        if (trending) candidatePool.push(trending);
        if (latest) candidatePool.push(latest);
      }
      for (const track of candidatePool) {
        const id = cleanText(track.id);
        if (id && !merged.has(id)) merged.set(id, track);
      }
      const markets = Array.isArray(settings.markets) ? settings.markets : ["ru", "global"];
      // Scan the full 200-item discovery batch, but cap the number of items
      // actually saved into moderation and downloaded to quarantine.
      const candidates = [...merged.values()];

      let queuedCount = 0;
      let downloadedCount = 0;
      let skippedCount = 0;
      let scannedCount = 0;
      const skipReasons: Record<string, number> = {};
      const candidateLimit = Math.min(MAX_DOWNLOADS_PER_RUN, Number(settings.max_candidates_per_run) || 20);

      for (const track of candidates) {
        if (queuedCount >= candidateLimit) break;
        scannedCount++;
        try {
          const result = await processTrack(track, markets);
          if (result.queued) {
            queuedCount++;
            if (result.downloaded) downloadedCount++;
          } else {
            skippedCount++;
            const reason = result.skipped || "skipped";
            skipReasons[reason] = (skipReasons[reason] || 0) + 1;
          }
        } catch (error) {
          skippedCount++;
          skipReasons.processing_error = (skipReasons.processing_error || 0) + 1;
          console.error("Track processing failed:", track.id, error);
        }
      }

      const summary = {
        source: "audius",
        mode: "mix",
        markets,
        latest_count: latestTracks.length,
        trending_count: trendingTracks.length,
        unique_candidates: merged.size,
        candidate_limit: candidateLimit,
        candidates_scanned: scannedCount,
        queued: queuedCount,
        downloaded: downloadedCount,
        skipped: skippedCount,
        skip_reasons: skipReasons,
        source_errors: sourceErrors,
        auto_publish_blocked: true,
        auto_publish_reason: "Audio fingerprinting and original-version recognition are not configured.",
      };

      const { error: completeError } = await supabase
        .from("blink_discovery_runs")
        .update({
          status: "completed",
          completed_at: new Date().toISOString(),
          discovered_count: queuedCount,
          downloaded_count: downloadedCount,
          queued_count: queuedCount,
          published_count: 0,
          summary,
          error_message: sourceErrors.length ? sourceErrors.join(" | ") : null,
        })
        .eq("id", run.id);
      if (completeError) throw new Error("Could not finalize run: " + completeError.message);

      return json({ success: true, runId: run.id, ...summary });
    } catch (error) {
      await supabase.from("blink_discovery_runs").update({
        status: "failed",
        completed_at: new Date().toISOString(),
        error_message: error instanceof Error ? error.message : "Discovery run failed",
      }).eq("id", run.id);
      throw error;
    }
  } catch (error) {
    console.error("Blink discovery worker failed:", error);
    return json({ error: error instanceof Error ? error.message : "Internal worker error" }, 500);
  }
});
