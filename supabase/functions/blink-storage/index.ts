
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  S3Client,
  PutObjectCommand,
  CopyObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  GetBucketCorsCommand,
  PutBucketCorsCommand,
} from "npm:@aws-sdk/client-s3";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;

const publishableKeys = JSON.parse(
  Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}",
);
const publishableKey = publishableKeys.default;

const secretKeys = JSON.parse(
  Deno.env.get("SUPABASE_SECRET_KEYS") || "{}",
);
const secretKey = secretKeys.default;

const adminUid = Deno.env.get("BLINK_ADMIN_UID")!;
const bucket = Deno.env.get("B2_BUCKET")!;

const supabaseAdmin = secretKey
  ? createClient(supabaseUrl, secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    })
  : null;

const s3 = new S3Client({
  region: Deno.env.get("B2_REGION")!,
  endpoint: Deno.env.get("B2_ENDPOINT")!,
  forcePathStyle: true,
  credentials: {
    accessKeyId: Deno.env.get("B2_KEY_ID")!,
    secretAccessKey: Deno.env.get("B2_APPLICATION_KEY")!,
  },
});

const allowedTypes: Record<string, string[]> = {
  tracks: ["audio/mpeg", "audio/mp4", "audio/aac", "audio/flac"],
  covers: ["image/jpeg", "image/png", "image/webp"],
  artists: ["image/jpeg", "image/png", "image/webp"],
  "quarantine-audio": ["audio/mpeg", "audio/mp4", "audio/aac", "audio/flac"],
  "quarantine-covers": ["image/jpeg", "image/png", "image/webp"],
};

const extensions: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

const maxSizes = {
  tracks: 100 * 1024 * 1024,
  covers: 15 * 1024 * 1024,
  artists: 15 * 1024 * 1024,
  "quarantine-audio": 100 * 1024 * 1024,
  "quarantine-covers": 15 * 1024 * 1024,
};

const allowedKeyPattern =
  /^(tracks|covers|artists|quarantine-audio|quarantine-covers)\/[a-zA-Z0-9-]+\.(mp3|m4a|aac|flac|jpg|png|webp)$/;

const audioKeyPattern =
  /^tracks\/[a-zA-Z0-9-]+\.(mp3|m4a|aac|flac)$/;

const coverKeyPattern =
  /^covers\/[a-zA-Z0-9-]+\.(jpg|png|webp)$/;

const quarantineAudioKeyPattern =
  /^quarantine-audio\/[a-zA-Z0-9-]+\.(mp3|m4a|aac|flac)$/;

const quarantineCoverKeyPattern =
  /^quarantine-covers\/[a-zA-Z0-9-]+\.(jpg|png|webp)$/;

function getText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

// Permanently remove every version and delete marker for a single owned B2 key.
async function deleteAllObjectVersions(key: string): Promise<number> {
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  let deleted = 0;
  let pages = 0;

  do {
    const page = await s3.send(new ListObjectVersionsCommand({
      Bucket: bucket,
      Prefix: key,
      KeyMarker: keyMarker,
      VersionIdMarker: versionIdMarker,
      MaxKeys: 1000,
    }));

    const versions = [
      ...(page.Versions || []),
      ...(page.DeleteMarkers || []),
    ].filter((item) => item.Key === key && item.VersionId);

    for (const item of versions) {
      await s3.send(new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
        VersionId: item.VersionId,
      }));
      deleted++;
    }

    if (!page.IsTruncated) break;
    keyMarker = page.NextKeyMarker;
    versionIdMarker = page.NextVersionIdMarker;
    pages++;
    if (pages > 1000) throw new Error("Too many B2 versions to delete safely");
    if (!keyMarker && !versionIdMarker) {
      throw new Error("B2 version listing returned no continuation marker");
    }
  } while (true);

  return deleted;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return response({ error: "Method not allowed" }, 405);
  }

  try {
    if (
      !supabaseUrl ||
      !publishableKey ||
      !adminUid ||
      !bucket ||
      !Deno.env.get("B2_KEY_ID") ||
      !Deno.env.get("B2_APPLICATION_KEY") ||
      !Deno.env.get("B2_ENDPOINT") ||
      !Deno.env.get("B2_REGION")
    ) {
      console.error("Required environment variable is missing");
      return response({ error: "Server configuration error" }, 500);
    }

    const body = await req.json();
    const action = body.action;

    // The music catalogue is public. Read-only B2 URL signing is public as well;
    // upload, delete and catalogue-write actions still require the admin session.
    let isAdmin = false;
    if (action !== "get-file" && action !== "get-files") {
      const authHeader = req.headers.get("Authorization");

      if (!authHeader?.startsWith("Bearer ")) {
        return response({ error: "Authentication required" }, 401);
      }

      const token = authHeader.slice(7);

      const supabase = createClient(supabaseUrl, publishableKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });

      const { data: userData, error: authError } =
        await supabase.auth.getUser(token);

      if (authError || !userData.user) {
        return response({ error: "Invalid session" }, 401);
      }

      isAdmin = userData.user.id === adminUid;
    }

    // Проверка администратора
    if (action === "is-admin") {
      return response({ success: true, isAdmin });
    }

    // Admin-only list for the website control center.
    if (action === "list-tracks") {
      if (!isAdmin) return response({ error: "Admin access required" }, 403);
      if (!supabaseAdmin) return response({ error: "Server secret key is not configured" }, 500);

      const limit = Math.min(100, Math.max(1, Number(body.limit) || 50));
      const { data: rows, error: tracksError } = await supabaseAdmin
        .from("tracks")
        .select("id,created_at,title,artist_id,album_id,genre,duration_seconds,audio_path,cover_url,release_year,source_type,source_ref")
        .order("created_at", { ascending: false })
        .limit(limit);

      if (tracksError) {
        console.error("Track list error:", tracksError);
        return response({ error: "Could not load catalogue" }, 500);
      }

      const trackIds = (rows || []).map((track) => track.id);
      const artistIds = [...new Set((rows || []).map((track) => track.artist_id).filter(Boolean))];
      const albumIds = [...new Set((rows || []).map((track) => track.album_id).filter(Boolean))];

      const [artistResult, albumResult, relationResult] = await Promise.all([
        artistIds.length
          ? supabaseAdmin.from("artists").select("id,name").in("id", artistIds)
          : Promise.resolve({ data: [], error: null }),
        albumIds.length
          ? supabaseAdmin.from("albums").select("id,title,release_year").in("id", albumIds)
          : Promise.resolve({ data: [], error: null }),
        trackIds.length
          ? supabaseAdmin.from("track_artists").select("track_id,artist_id").in("track_id", trackIds)
          : Promise.resolve({ data: [], error: null }),
      ]);

      if (artistResult.error || albumResult.error || relationResult.error) {
        console.error("Track relations error:", artistResult.error || albumResult.error || relationResult.error);
        return response({ error: "Could not load track metadata" }, 500);
      }

      const artistMap = new Map((artistResult.data || []).map((artist) => [artist.id, artist.name]));
      const albumMap = new Map((albumResult.data || []).map((album) => [album.id, album]));
      const relations = new Map<number, string[]>();

      for (const relation of relationResult.data || []) {
        const name = artistMap.get(relation.artist_id);
        if (!name) continue;
        const names = relations.get(relation.track_id) || [];
        if (!names.includes(name)) names.push(name);
        relations.set(relation.track_id, names);
      }

      const tracks = (rows || []).map((track) => ({
        ...track,
        artists: relations.get(track.id)?.length
          ? relations.get(track.id)
          : [artistMap.get(track.artist_id)].filter(Boolean),
        album: albumMap.get(track.album_id)?.title || "",
        albumReleaseYear: albumMap.get(track.album_id)?.release_year ?? null,
        source_type: track.source_type || "manual",
      }));

      return response({ success: true, tracks });
    }

    // Discovery settings remain disabled until a real worker and schedule are installed.
    if (action === "get-discovery-state") {
      if (!isAdmin) return response({ error: "Admin access required" }, 403);
      if (!supabaseAdmin) return response({ error: "Server secret key is not configured" }, 500);

      const [{ data: settings, error: settingsError }, { data: runs, error: runsError },
        { count: pendingCount, error: queueError }] = await Promise.all([
        supabaseAdmin.from("blink_discovery_settings").select("*").eq("id", 1).maybeSingle(),
        supabaseAdmin.from("blink_discovery_runs").select("*").order("started_at", { ascending: false }).limit(10),
        supabaseAdmin.from("blink_moderation_queue").select("id", { count: "exact", head: true }).eq("status", "pending"),
      ]);

      if (settingsError || runsError || queueError) {
        console.error("Discovery state error:", settingsError || runsError || queueError);
        return response({ error: "Could not load discovery settings" }, 500);
      }

      return response({
        success: true,
        settings,
        runs: runs || [],
        pendingCount: pendingCount || 0,
        workerConfigured: true,
        schedulerActive: settings?.enabled === true,
        autoPublishAvailable: true,
      });
    }

    if (action === "save-discovery-settings") {
      if (!isAdmin) return response({ error: "Admin access required" }, 403);
      if (!supabaseAdmin) return response({ error: "Server secret key is not configured" }, 500);

      const interval = Number(body.intervalMinutes ?? 60);
      const maxCandidates = Number(body.maxCandidatesPerRun ?? 20);
      const markets = Array.isArray(body.markets)
        ? body.markets.filter((value: unknown) => value === "ru" || value === "global")
        : ["ru"];
      const allowedSources = ["audius", "hitmoz", "yandex_music"];
      const sources = Array.isArray(body.sources)
        ? body.sources.filter((value: unknown) => typeof value === "string" && allowedSources.includes(value))
        : ["audius"];

      if (!Number.isInteger(interval) || interval < 15 || interval > 1440 ||
          !Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 5 ||
          markets.length === 0 || sources.length === 0) {
        return response({ error: "Invalid discovery settings" }, 400);
      }

      const { data, error } = await supabaseAdmin
        .from("blink_discovery_settings")
        .update({
          enabled: body.enabled === true,
          discovery_mode: "mix",
          sources: [...new Set(sources)],
          markets: [...new Set(markets)],
          interval_minutes: interval,
          max_candidates_per_run: maxCandidates,
          // The worker still applies a fail-closed eligibility gate; enabling this setting
          // never bypasses fingerprint/original-version checks.
          auto_publish: body.autoPublish === true,
          updated_at: new Date().toISOString(),
        })
        .eq("id", 1)
        .select("*")
        .single();

      if (error) {
        console.error("Save discovery settings error:", error);
        return response({ error: "Could not save discovery settings" }, 500);
      }

      return response({
        success: true,
        settings: data,
        workerConfigured: true,
        schedulerActive: data.enabled === true,
        autoPublishAvailable: true,
        message: data.enabled
          ? (data.auto_publish
            ? "Настройки сохранены. Автопубликация разрешена, но каждый трек проходит серверные проверки. Если проверка оригинальности или любое обязательное условие не пройдены, трек останется в модерации."
            : "Настройки сохранены. Найденные композиции отправляются в ручную модерацию.")
          : "Настройки сохранены. Автосборщик поставлен на паузу.",
      });
    }

    if (action === "lookup-acoustid-fingerprint") {
      if (!isAdmin) return response({ error: "Admin access required" }, 403);
      if (!supabaseAdmin) return response({ error: "Server secret key is not configured" }, 500);
      const id = getText(body.id);
      const fingerprint = getText(body.fingerprint);
      const durationSeconds = Number(body.durationSeconds);
      if (!id || !fingerprint || fingerprint.length > 200000 || !Number.isSafeInteger(durationSeconds) || durationSeconds < 10 || durationSeconds > 86400 || !/^[A-Za-z0-9+/_=-]+$/.test(fingerprint)) return response({ error: "Invalid fingerprint request" }, 400);
      const { data: item, error: itemError } = await supabaseAdmin.from("blink_moderation_queue").select("id,checks,discovered_track:blink_discovered_tracks(title,artists)").eq("id", id).eq("status", "pending").maybeSingle();
      if (itemError || !item || !item.discovered_track) return response({ error: "Moderation item not found" }, 404);
      const appKey = Deno.env.get("ACOUSTID_CLIENT_KEY") || "";
      const userKey = Deno.env.get("ACOUSTID_USER_KEY") || "";
      if (!appKey) return response({ error: "Не задан секрет ACOUSTID_CLIENT_KEY в Supabase." }, 503);
      const form = new FormData();
      form.set("duration", String(durationSeconds));
      form.set("fingerprint", fingerprint);
      form.set("meta", "recordings,recordingids,releases,releasegroups,tracks,compress");
      const headers = new Headers({ "Acoustid-App-Key": appKey });
      if (userKey) headers.set("Acoustid-User-Key", userKey);
      let payload: Record<string, any>;
      try {
        const r = await fetch("https://api.acoustid.org/v2/lookup", { method: "POST", headers, body: form, signal: AbortSignal.timeout(15000) });
        payload = await r.json().catch(() => ({}));
        if (!r.ok) return response({ error: "AcoustID HTTP " + r.status }, 502);
      } catch (error) {
        console.error("AcoustID lookup failed:", error);
        return response({ error: "Не удалось связаться с AcoustID." }, 502);
      }
      if (payload.status !== "ok") {
        const code = payload.error?.code;
        return response({ error: code === 21
          ? "С 1 января 2027 года AcoustID требует пользовательский ключ. Добавь ACOUSTID_USER_KEY в Secrets Supabase."
          : "AcoustID отклонил запрос: " + getText(payload.error?.message || payload.error?.description || "unknown error") }, 502);
      }
      const expected = item.discovered_track as Record<string, any>;
      const normalize = (v: unknown) => getText(v).toLocaleLowerCase("ru").replace(/[ё]/g, "е").replace(/[^\\p{L}\\p{N}]+/gu, " ").trim();
      const expectedTitle = normalize(expected.title);
      const expectedArtists = Array.isArray(expected.artists) ? expected.artists.map(normalize).filter(Boolean) : [];
      const results = Array.isArray(payload.results) ? payload.results : [];
      const matches = results.flatMap((r: Record<string, any>) => (Array.isArray(r.recordings) ? r.recordings : []).map((rec: Record<string, any>) => ({
        score: Number(r.score) || 0, recordingId: getText(rec.id), title: getText(rec.title),
        artists: Array.isArray(rec.artists) ? rec.artists.map((a: Record<string, any>) => getText(a.name)).filter(Boolean) : [],
        releases: Array.isArray(rec.releases) ? rec.releases.map((release: Record<string, any>) => getText(release.title)).filter(Boolean) : [],
      }))).sort((a: Record<string, any>, b: Record<string, any>) => b.score - a.score);
      const best = matches[0] || null;
      const titleMatch = Boolean(best && expectedTitle && normalize(best.title) === expectedTitle);
      const artistMatch = Boolean(best && expectedArtists.length && expectedArtists.some((artist: string) => best.artists.some((matched: string) => normalize(matched) === artist || normalize(matched).includes(artist) || artist.includes(normalize(matched)))));
      const metadataMatch = Boolean(best && best.score >= 0.8 && titleMatch && artistMatch);
      const checkedAt = new Date().toISOString();
      const oldChecks = item.checks && typeof item.checks === "object" ? item.checks : {};
      const checks = {
        ...oldChecks, acoustid_checked_at: checkedAt, acoustid_score: best?.score ?? null,
        acoustid_recording_id: best?.recordingId || null, acoustid_title: best?.title || null,
        acoustid_artists: best?.artists || [], acoustid_releases: best?.releases || [],
        acoustid_title_match: titleMatch, acoustid_artist_match: artistMatch,
        acoustid_metadata_match: metadataMatch,
        acoustid_reason: !best ? "no_catalog_match" : !titleMatch ? "recording_title_mismatch" : !artistMatch ? "recording_artist_mismatch" : best.score < 0.8 ? "low_acoustid_score" : "metadata_match_only",
        audio_fingerprint: metadataMatch ? "matched" : "not_verified",
        fingerprint_provider: "chromaprint+acoustid",
        fingerprint_reason: !best ? "acoustid_no_match" : !titleMatch ? "acoustid_title_mismatch" : !artistMatch ? "acoustid_artist_mismatch" : best.score < 0.8 ? "acoustid_low_score" : "acoustid_metadata_match_not_originality_proof",
        original_version_verified: false, auto_publish_blocked: true
      };
      const { error: saveError } = await supabaseAdmin.from("blink_moderation_queue").update({ checks, updated_at: checkedAt }).eq("id", id);
      if (saveError) {
        console.error("Could not save AcoustID result:", saveError);
        return response({ error: "Не удалось сохранить результат проверки." }, 500);
      }
      return response({ success: true, matched: metadataMatch, match: best, message: metadataMatch
        ? "Метаданные совпали. Это не доказывает оригинальность версии; автопубликация заблокирована."
        : "Совпадение не подтверждено: нужна ручная проверка." });
    }

    if (action === "list-moderation-queue") {
      if (!isAdmin) return response({ error: "Admin access required" }, 403);
      if (!supabaseAdmin) return response({ error: "Server secret key is not configured" }, 500);

      const { data, error } = await supabaseAdmin
        .from("blink_moderation_queue")
        .select("id,status,moderation_score,moderation_reasons,checks,detected_metadata,audio_key,cover_key,created_at,discovered_track:blink_discovered_tracks(id,source,source_track_id,source_url,title,artists,album,genre,release_year,duration_seconds,cover_url,source_audio_url,status)")
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(100);

      if (error) {
        console.error("Moderation queue error:", error);
        return response({ error: "Could not load moderation queue" }, 500);
      }
      const items = await Promise.all((data || []).map(async (item: Record<string, any>) => {
        let audioPreviewUrl: string | null = null;
        let coverPreviewUrl: string | null = null;

        const audioKey = typeof item.audio_key === "string" ? item.audio_key : null;
        const coverKey = typeof item.cover_key === "string" ? item.cover_key : null;

        if (audioKey && quarantineAudioKeyPattern.test(audioKey)) {
          try {
            audioPreviewUrl = await getSignedUrl(
              s3,
              new GetObjectCommand({ Bucket: bucket, Key: audioKey }),
              { expiresIn: 3600 },
            );
          } catch (signError) {
            console.error("Could not sign quarantine audio preview:", signError);
          }
        }

        if (coverKey && quarantineCoverKeyPattern.test(coverKey)) {
          try {
            coverPreviewUrl = await getSignedUrl(
              s3,
              new GetObjectCommand({ Bucket: bucket, Key: coverKey }),
              { expiresIn: 3600 },
            );
          } catch (signError) {
            console.error("Could not sign quarantine cover preview:", signError);
          }
        }

        return { ...item, audio_preview_url: audioPreviewUrl, cover_preview_url: coverPreviewUrl };
      }));

      return response({ success: true, items });
    }


    if (action === "update-moderation-item") {
      if (!isAdmin) return response({ error: "Admin access required" }, 403);
      if (!supabaseAdmin) return response({ error: "Server secret key is not configured" }, 500);

      const id = getText(body.id);
      if (!id) return response({ error: "Invalid moderation item" }, 400);

      const { data: item, error: itemError } = await supabaseAdmin
        .from("blink_moderation_queue")
        .select("id,discovered_track_id,audio_key,cover_key,status")
        .eq("id", id).eq("status", "pending").maybeSingle();
      if (itemError || !item) return response({ error: "Moderation item not found" }, 404);

      const title = getText(body.title);
      const artists = Array.isArray(body.artists)
        ? [...new Set(body.artists.map((v: unknown) => getText(v)).filter((v: string) => v.length > 0))]
        : [];
      const album = getText(body.album);
      const genre = getText(body.genre);
      const releaseYear = body.releaseYear == null || body.releaseYear === ""
        ? null : Number(body.releaseYear);
      const duration = body.durationSeconds == null || body.durationSeconds === ""
        ? null : Number(body.durationSeconds);
      const audioKey = body.audioKey === undefined ? item.audio_key : getText(body.audioKey);
      const coverKey = body.removeCover === true ? null :
        body.coverKey === undefined ? item.cover_key : getText(body.coverKey);

      if (!title || title.length > 200 || artists.length === 0 || artists.length > 10 ||
          artists.some((name: string) => name.length > 200) || album.length > 200 || genre.length > 100) {
        return response({ error: "Invalid track metadata" }, 400);
      }
      if (releaseYear !== null && (!Number.isSafeInteger(releaseYear) || releaseYear < 1900 || releaseYear > 2100)) {
        return response({ error: "Invalid release year" }, 400);
      }
      if (duration !== null && (!Number.isSafeInteger(duration) || duration < 0 || duration > 86400)) {
        return response({ error: "Invalid track duration" }, 400);
      }
      if (!audioKey || !quarantineAudioKeyPattern.test(audioKey)) {
        return response({ error: "Загрузи аудиофайл в карантин перед одобрением." }, 400);
      }
      if (coverKey && !quarantineCoverKeyPattern.test(coverKey)) {
        return response({ error: "Invalid quarantine cover key" }, 400);
      }

      const { error: updateTrackError } = await supabaseAdmin
        .from("blink_discovered_tracks")
        .update({
          title, artists, album: album || null, genre: genre || null,
          release_year: releaseYear, duration_seconds: duration,
          audio_key: audioKey, cover_key: coverKey,
          updated_at: new Date().toISOString(),
        })
        .eq("id", item.discovered_track_id);

      const { error: updateQueueError } = await supabaseAdmin
        .from("blink_moderation_queue")
        .update({
          audio_key: audioKey, cover_key: coverKey,
          detected_metadata: { title, artists, album, genre, releaseYear, durationSeconds: duration },
          updated_at: new Date().toISOString(),
        })
        .eq("id", id);

      if (updateTrackError || updateQueueError) {
        console.error("Moderation edit error:", updateTrackError || updateQueueError);
        return response({ error: "Could not save moderation changes" }, 500);
      }

      const oldKeys = [item.audio_key, item.cover_key].filter((key: unknown) =>
        typeof key === "string" && key &&
        key !== audioKey && key !== coverKey &&
        (quarantineAudioKeyPattern.test(key) || quarantineCoverKeyPattern.test(key))
      );
      const cleanupWarnings: string[] = [];
      for (const key of oldKeys) {
        try { await deleteAllObjectVersions(key); }
        catch (error) {
          console.error("Quarantine replacement cleanup error:", error);
          cleanupWarnings.push(key);
        }
      }

      return response({ success: true, cleanupWarnings });
    }

    if (action === "review-discovery-track") {
      if (!isAdmin) return response({ error: "Admin access required" }, 403);
      if (!supabaseAdmin) return response({ error: "Server secret key is not configured" }, 500);

      const id = getText(body.id);
      const status = body.status;
      if (!id || !["approved", "rejected"].includes(status)) {
        return response({ error: "Invalid moderation decision" }, 400);
      }

      const { data: item, error: loadError } = await supabaseAdmin
        .from("blink_moderation_queue")
        .select("id,discovered_track_id,audio_key,cover_key,discovered_track:blink_discovered_tracks(*)")
        .eq("id", id).eq("status", "pending").maybeSingle();

      if (loadError || !item || !item.discovered_track) {
        return response({ error: "Moderation item not found" }, 404);
      }

      const authToken = (req.headers.get("Authorization") || "").slice(7);
      const { data: authData } = await supabaseAdmin.auth.getUser(authToken);
      const reviewerId = authData.user?.id || null;
      const candidate = item.discovered_track as Record<string, any>;

      if (status === "rejected") {
        const { error: rejectError } = await supabaseAdmin
          .from("blink_moderation_queue")
          .update({
            status: "rejected", reviewed_at: new Date().toISOString(),
            reviewed_by: reviewerId, updated_at: new Date().toISOString(),
          }).eq("id", id);
        if (rejectError) return response({ error: "Could not reject track" }, 500);

        await supabaseAdmin.from("blink_discovered_tracks")
          .update({ status: "rejected", updated_at: new Date().toISOString() })
          .eq("id", item.discovered_track_id);

        const cleanupWarnings: string[] = [];
        for (const key of [item.audio_key, item.cover_key].filter(Boolean)) {
          if (!quarantineAudioKeyPattern.test(key) && !quarantineCoverKeyPattern.test(key)) continue;
          try { await deleteAllObjectVersions(key); }
          catch (cleanupError) {
            console.error("Rejected quarantine object cleanup error:", key, cleanupError);
            cleanupWarnings.push(key);
          }
        }
        if (cleanupWarnings.length === 0) {
          await supabaseAdmin.from("blink_moderation_queue")
            .update({ audio_key: null, cover_key: null }).eq("id", id);
          await supabaseAdmin.from("blink_discovered_tracks")
            .update({ audio_key: null, cover_key: null, updated_at: new Date().toISOString() })
            .eq("id", item.discovered_track_id);
        }
        return response({
          success: true,
          message: cleanupWarnings.length
            ? "Трек отклонён, но временные файлы не удалось полностью очистить."
            : "Трек отклонён, временные файлы удалены.",
          cleanupWarnings,
        });
      }

      const audioKey = getText(item.audio_key || candidate.audio_key);
      const coverKey = getText(item.cover_key || candidate.cover_key);
      if (!quarantineAudioKeyPattern.test(audioKey)) {
        return response({ error: "Сначала замени или загрузи аудиофайл в редакторе модерации." }, 409);
      }
      if (coverKey && !quarantineCoverKeyPattern.test(coverKey)) {
        return response({ error: "Файл обложки находится вне карантинного хранилища." }, 409);
      }

      const title = getText(candidate.title);
      const artistNames = Array.isArray(candidate.artists)
        ? [...new Set(candidate.artists.map((v: unknown) => getText(v)).filter((v: string) => v.length > 0))]
        : [];
      if (!title || artistNames.length === 0) {
        return response({ error: "Исправь название и исполнителя перед публикацией." }, 409);
      }

      const audioExtension = audioKey.split(".").pop() || "mp3";
      const publicAudioKey = "tracks/" + crypto.randomUUID() + "." + audioExtension;
      const publicCoverKey = coverKey
        ? "covers/" + crypto.randomUUID() + "." + (coverKey.split(".").pop() || "jpg")
        : null;
      const rollbackPublicFiles = async () => {
        try { await deleteAllObjectVersions(publicAudioKey); } catch (cleanupError) {
          console.error("Could not roll back staged audio object:", cleanupError);
        }
        if (publicCoverKey) {
          try { await deleteAllObjectVersions(publicCoverKey); } catch (cleanupError) {
            console.error("Could not roll back staged cover object:", cleanupError);
          }
        }
      };

      try {
        await s3.send(new CopyObjectCommand({
          Bucket: bucket,
          Key: publicAudioKey,
          CopySource: bucket + "/" + audioKey,
        }));
        if (coverKey && publicCoverKey) {
          await s3.send(new CopyObjectCommand({
            Bucket: bucket,
            Key: publicCoverKey,
            CopySource: bucket + "/" + coverKey,
          }));
        }
      } catch (error) {
        console.error("B2 quarantine publish copy error:", error);
        try { await deleteAllObjectVersions(publicAudioKey); } catch (_) {}
        if (publicCoverKey) try { await deleteAllObjectVersions(publicCoverKey); } catch (_) {}
        return response({ error: "Не удалось перенести проверенные файлы из карантина в каталог." }, 502);
      }

      const artistRecords: { id: number }[] = [];
      for (const artistName of artistNames) {
        let { data: artist, error: artistError } = await supabaseAdmin
          .from("artists").select("id").eq("name", artistName).maybeSingle();
        if (artistError) {
          await rollbackPublicFiles();
          return response({ error: "Could not resolve artist" }, 500);
        }
        if (!artist) {
          const created = await supabaseAdmin.from("artists")
            .insert({ name: artistName }).select("id").single();
          if (created.error || !created.data) {
            await rollbackPublicFiles();
            return response({ error: "Could not create artist" }, 500);
          }
          artist = created.data;
        }
        artistRecords.push(artist);
      }

      let albumId: number | null = null;
      const albumTitle = getText(candidate.album);
      if (albumTitle) {
        const existing = await supabaseAdmin.from("albums").select("id")
          .eq("title", albumTitle).eq("artist_id", artistRecords[0].id).maybeSingle();
        if (existing.error) {
          await rollbackPublicFiles();
          return response({ error: "Could not resolve album" }, 500);
        }
        if (existing.data) {
          albumId = existing.data.id;
        } else {
          const created = await supabaseAdmin.from("albums").insert({
            title: albumTitle, artist_id: artistRecords[0].id,
            cover_url: publicCoverKey, release_year: candidate.release_year || null,
          }).select("id").single();
          if (created.error || !created.data) {
            await rollbackPublicFiles();
            return response({ error: "Could not create album" }, 500);
          }
          albumId = created.data.id;
        }
      }

      const sourceType = candidate.source === "audius" ? "audius" : "other";
      const { data: newTrack, error: insertTrackError } = await supabaseAdmin
        .from("tracks").insert({
          title,
          artist_id: artistRecords[0].id,
          album_id: albumId,
          genre: getText(candidate.genre) || null,
          duration_seconds: candidate.duration_seconds || null,
          release_year: candidate.release_year || null,
          audio_path: publicAudioKey,
          cover_url: publicCoverKey,
          source_type: sourceType,
          source_ref: getText(candidate.source_track_id) || null,
        }).select("id").single();

      if (insertTrackError || !newTrack) {
        console.error("Moderated track publish insert error:", insertTrackError);
        await rollbackPublicFiles();
        return response({ error: "Не удалось создать запись композиции в каталоге." }, 500);
      }

      const { error: artistLinkError } = await supabaseAdmin.from("track_artists").insert(
        artistRecords.map((artist) => ({ track_id: newTrack.id, artist_id: artist.id })),
      );
      if (artistLinkError) {
        await supabaseAdmin.from("tracks").delete().eq("id", newTrack.id);
        await rollbackPublicFiles();
        return response({ error: "Не удалось связать исполнителей с композицией." }, 500);
      }

      const now = new Date().toISOString();
      const { error: queuePublishError } = await supabaseAdmin.from("blink_moderation_queue")
        .update({
          status: "published", reviewed_at: now, reviewed_by: reviewerId,
          published_track_id: newTrack.id, updated_at: now,
        }).eq("id", id);
      if (queuePublishError) {
        await supabaseAdmin.from("tracks").delete().eq("id", newTrack.id);
        await rollbackPublicFiles();
        return response({ error: "Не удалось завершить публикацию в очереди модерации." }, 500);
      }

      await supabaseAdmin.from("blink_discovered_tracks")
        .update({
          status: "published", linked_track_id: newTrack.id,
          audio_key: publicAudioKey, cover_key: publicCoverKey,
          updated_at: now,
        }).eq("id", item.discovered_track_id);

      const cleanupWarnings: string[] = [];
      for (const key of [audioKey, coverKey].filter(Boolean)) {
        try { await deleteAllObjectVersions(key); }
        catch (error) {
          console.error("Quarantine cleanup warning:", key, error);
          cleanupWarnings.push(key);
        }
      }

      return response({
        success: true,
        trackId: newTrack.id,
        message: "Композиция опубликована в каталоге Blink.",
        cleanupWarnings,
      });
    }

    // Add a narrowly-scoped browser upload CORS rule without deleting existing rules.
    if (action === "configure-upload-cors") {
      if (!isAdmin) {
        return response({ error: "Access denied" }, 403);
      }

      let existingRules: any[] = [];
      try {
        const currentCors = await s3.send(
          new GetBucketCorsCommand({ Bucket: bucket }),
        );
        existingRules = currentCors.CORSRules || [];
      } catch (error) {
        const corsError = error as {
          name?: string;
          Code?: string;
          code?: string;
          $metadata?: { httpStatusCode?: number };
        };
        // AWS SDK normalizes this B2 error as NoSuchCorsConfiguration
        // (lowercase "ors"), while older SDK versions may use another casing.
        const normalizedCorsError = [
          corsError.name || "",
          corsError.Code || "",
          corsError.code || "",
        ].join(" ").toLowerCase().replace(/[^a-z]/g, "");

        const isMissingCorsConfiguration =
          normalizedCorsError.includes("nosuchcorsconfiguration");

        if (!isMissingCorsConfiguration) {
          console.error("Could not read B2 CORS configuration:", error);
          return response({
            error: "Could not read B2 bucket CORS settings. Check the B2 application key permissions.",
          }, 502);
        }

        // No existing CORS configuration is normal on a newly prepared bucket.
        existingRules = [];
      }

      const uploadRule = {
        ID: "blink-web-upload",
        AllowedOrigins: ["https://blink.pntr.dev"],
        AllowedMethods: ["PUT"],
        AllowedHeaders: ["*"],
        MaxAgeSeconds: 3600,
      };

      const ruleIndex = existingRules.findIndex(
        (rule: { ID?: string }) => rule.ID === uploadRule.ID,
      );

      if (ruleIndex >= 0) {
        existingRules[ruleIndex] = uploadRule;
      } else {
        existingRules.push(uploadRule);
      }

      try {
        await s3.send(
          new PutBucketCorsCommand({
            Bucket: bucket,
            CORSConfiguration: { CORSRules: existingRules },
          }),
        );
      } catch (error) {
        console.error("Could not update B2 CORS configuration:", error);
        return response({
          error: "B2 did not allow changing bucket CORS settings. The B2 application key needs bucket-configuration permission.",
        }, 502);
      }

      return response({
        success: true,
        corsConfigured: true,
        allowedOrigin: "https://blink.pntr.dev",
        allowedMethod: "PUT",
      });
    }


    // Получение подписанной ссылки для загрузки в B2
    if (action === "create-upload") {
      if (!isAdmin) {
        return response({ error: "Admin access required" }, 403);
      }

      const folder = body.folder;
      const contentType = body.contentType;
      const fileSize = Number(body.fileSize);

      if (!Object.hasOwn(allowedTypes, folder)) {
        return response({ error: "Invalid folder" }, 400);
      }

      if (!allowedTypes[folder].includes(contentType)) {
        return response({ error: "Unsupported file type" }, 400);
      }

      if (
        !Number.isSafeInteger(fileSize) ||
        fileSize <= 0 ||
        fileSize > maxSizes[folder as keyof typeof maxSizes]
      ) {
        return response({
          error: "Invalid file size",
          maxSize: maxSizes[folder as keyof typeof maxSizes],
        }, 400);
      }

      const key =
        folder + "/" + crypto.randomUUID() + "." + extensions[contentType];

      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ContentType: contentType,
        ContentLength: fileSize,
      });

      const uploadUrl = await getSignedUrl(s3, command, {
        expiresIn: 300,
      });

      return response({
        success: true,
        uploadUrl,
        key,
        expiresIn: 300,
      });
    }

    // Public, read-only media delivery for the public Blink catalogue.
    // Object keys are random UUIDs and only tracks/covers can be signed here.
    const publicMediaKeyPattern =
      /^(tracks|covers)\/[a-zA-Z0-9-]+\.(mp3|m4a|aac|flac|jpg|png|webp)$/;

    if (action === "get-file") {
      const key = body.key;

      if (typeof key !== "string" || !publicMediaKeyPattern.test(key)) {
        return response({ error: "Invalid public media key" }, 400);
      }

      const command = new GetObjectCommand({ Bucket: bucket, Key: key });
      const downloadUrl = await getSignedUrl(s3, command, { expiresIn: 86400 });

      return response({ success: true, downloadUrl, expiresIn: 86400 });
    }

    // One request signs every audio/cover file in a catalogue refresh.
    if (action === "get-files") {
      const requestedKeys = body.keys;

      if (
        !Array.isArray(requestedKeys) ||
        requestedKeys.length === 0 ||
        requestedKeys.length > 200 ||
        requestedKeys.some((key: unknown) =>
          typeof key !== "string" || !publicMediaKeyPattern.test(key)
        )
      ) {
        return response({ error: "Invalid media keys" }, 400);
      }

      const keys = [...new Set(requestedKeys as string[])];
      const files = await Promise.all(keys.map(async (key) => {
        const command = new GetObjectCommand({ Bucket: bucket, Key: key });
        const downloadUrl = await getSignedUrl(s3, command, { expiresIn: 86400 });
        return { key, downloadUrl };
      }));

      return response({ success: true, files, expiresIn: 86400 });
    }

    // Удаление файла из B2
    if (action === "delete-file") {
      if (!isAdmin) {
        return response({ error: "Admin access required" }, 403);
      }

      const key = body.key;

      if (
        typeof key !== "string" ||
        !allowedKeyPattern.test(key)
      ) {
        return response({ error: "Invalid file key" }, 400);
      }

      const deletedVersions = await deleteAllObjectVersions(key);
      return response({ success: true, deletedVersions });
    }

    // Публикация трека в каталоге Blink
    if (action === "create-track") {
      if (!isAdmin) {
        return response({ error: "Admin access required" }, 403);
      }

      if (!supabaseAdmin) {
        console.error("Supabase secret key is missing");
        return response({
          error: "Server secret key is not configured",
        }, 500);
      }

      const title = getText(body.title);
      const genre = getText(body.genre);
      const albumTitle = getText(body.album);
      const audioPath = getText(body.audioPath);
      const coverPath = getText(body.coverPath);

      // Новый формат: artists: ["Artist 1", "Artist 2"]
      // Старый формат: artist: "Artist 1"
      const artistsInput = Array.isArray(body.artists)
        ? body.artists
        : [body.artist];

      const artistNames = artistsInput
        .map((name: unknown) => getText(name))
        .filter((name: string) => name.length > 0);

      // Убираем повторяющиеся имена
      const uniqueArtistNames = [
        ...new Map(
          artistNames.map((name: string) => [
            name.toLowerCase(),
            name,
          ]),
        ).values(),
      ];

      const durationSeconds =
        body.durationSeconds == null
          ? null
          : Number(body.durationSeconds);

      const releaseYear =
        body.releaseYear == null || body.releaseYear === ""
          ? null
          : Number(body.releaseYear);

      if (!title || title.length > 200) {
        return response({ error: "Invalid track title" }, 400);
      }

      if (
        uniqueArtistNames.length === 0 ||
        uniqueArtistNames.length > 10 ||
        uniqueArtistNames.some((name: string) => name.length > 200)
      ) {
        return response({ error: "Invalid artists" }, 400);
      }

      if (albumTitle.length > 200 || genre.length > 100) {
        return response({ error: "Invalid album or genre" }, 400);
      }

      if (
        releaseYear !== null &&
        (!Number.isSafeInteger(releaseYear) ||
          releaseYear < 1900 ||
          releaseYear > 2100)
      ) {
        return response({ error: "Invalid release year" }, 400);
      }

      if (!audioKeyPattern.test(audioPath)) {
        return response({ error: "Invalid audio path" }, 400);
      }

      if (coverPath && !coverKeyPattern.test(coverPath)) {
        return response({ error: "Invalid cover path" }, 400);
      }

      if (
        durationSeconds !== null &&
        (!Number.isSafeInteger(durationSeconds) ||
          durationSeconds < 0 ||
          durationSeconds > 86400)
      ) {
        return response({ error: "Invalid track duration" }, 400);
      }

      // Ищем или создаём всех исполнителей
      const artistRecords: { id: number }[] = [];

      for (const artistName of uniqueArtistNames) {
        let { data: artist, error: artistError } =
          await supabaseAdmin
            .from("artists")
            .select("id")
            .eq("name", artistName)
            .maybeSingle();

        if (artistError) {
          console.error("Artist lookup error:", artistError);
          return response({ error: "Could not find artist" }, 500);
        }

        if (!artist) {
          const { data: newArtist, error: createArtistError } =
            await supabaseAdmin
              .from("artists")
              .insert({ name: artistName })
              .select("id")
              .single();

          if (createArtistError || !newArtist) {
            console.error("Artist creation error:", createArtistError);
            return response({ error: "Could not create artist" }, 500);
          }

          artist = newArtist;
        }

        artistRecords.push(artist);
      }

      // Первый исполнитель — основной
      const mainArtist = artistRecords[0];

      // Ищем или создаём альбом.
      // Если альбом не указан — это сингл.
      let albumId: number | null = null;

      if (albumTitle) {
        const { data: existingAlbum, error: albumLookupError } =
          await supabaseAdmin
            .from("albums")
            .select("id, release_year")
            .eq("title", albumTitle)
            .eq("artist_id", mainArtist.id)
            .maybeSingle();

        if (albumLookupError) {
          console.error("Album lookup error:", albumLookupError);
          return response({ error: "Could not find album" }, 500);
        }

        if (existingAlbum) {
          albumId = existingAlbum.id;

          if (releaseYear !== null && existingAlbum.release_year == null) {
            const { error: albumYearError } = await supabaseAdmin
              .from("albums")
              .update({ release_year: releaseYear })
              .eq("id", albumId);

            if (albumYearError) {
              console.error("Album release year update error:", albumYearError);
              return response({ error: "Could not update album release year" }, 500);
            }
          }
        } else {
          const { data: newAlbum, error: createAlbumError } =
            await supabaseAdmin
              .from("albums")
              .insert({
                title: albumTitle,
                artist_id: mainArtist.id,
                cover_url: coverPath || null,
                release_year: releaseYear,
              })
              .select("id")
              .single();

          if (createAlbumError || !newAlbum) {
            console.error("Album creation error:", createAlbumError);
            return response({ error: "Could not create album" }, 500);
          }

          albumId = newAlbum.id;
        }
      }

      // Создаём запись трека
      const { data: newTrack, error: trackError } =
        await supabaseAdmin
          .from("tracks")
          .insert({
            title,
            artist_id: mainArtist.id,
            album_id: albumId,
            genre: genre || null,
            duration_seconds: durationSeconds,
            release_year: releaseYear,
            audio_path: audioPath,
            cover_url: coverPath || null,
            source_type: body.sourceType === "audius" ? "audius" : "manual",
            source_ref: body.sourceType === "audius" ? getText(body.sourceRef) || null : null,
          })
          .select("id")
          .single();

      if (trackError || !newTrack) {
        console.error("Track creation error:", trackError);
        return response({ error: "Could not create track" }, 500);
      }

      // Связываем трек со всеми исполнителями
      const relations = artistRecords.map((artist) => ({
        track_id: newTrack.id,
        artist_id: artist.id,
      }));

      const { error: relationError } =
        await supabaseAdmin
          .from("track_artists")
          .insert(relations);

      if (relationError) {
        console.error("Track artist relation error:", relationError);

        await supabaseAdmin
          .from("track_artists")
          .delete()
          .eq("track_id", newTrack.id);

        await supabaseAdmin
          .from("tracks")
          .delete()
          .eq("id", newTrack.id);

        return response({
          error: "Could not link track with artists",
        }, 500);
      }

      return response({
        success: true,
        trackId: newTrack.id,
        artistId: mainArtist.id,
        albumId,
      });
    }


    if (action === "update-track") {
      if (!isAdmin) return response({ error: "Admin access required" }, 403);
      if (!supabaseAdmin) return response({ error: "Server secret key is not configured" }, 500);

      const trackId = Number(body.id);
      if (!Number.isSafeInteger(trackId) || trackId <= 0) {
        return response({ error: "Invalid track ID" }, 400);
      }

      const { data: oldTrack, error: loadError } = await supabaseAdmin
        .from("tracks")
        .select("*")
        .eq("id", trackId)
        .maybeSingle();
      if (loadError || !oldTrack) return response({ error: "Track not found" }, 404);

      const title = getText(body.title);
      const artistsInput = Array.isArray(body.artists) ? body.artists : [];
      const artistNames = [...new Set(artistsInput.map((v: unknown) => getText(v))
        .filter((v: string) => v.length > 0).map((v: string) => v.slice(0, 200)))];
      const albumTitle = getText(body.album);
      const genre = getText(body.genre);
      const releaseYear = body.releaseYear == null || body.releaseYear === ""
        ? null : Number(body.releaseYear);
      const audioPath = body.audioPath === undefined ? oldTrack.audio_path : getText(body.audioPath);
      const coverPath = body.removeCover === true ? null :
        body.coverPath === undefined ? oldTrack.cover_url : getText(body.coverPath);

      if (!title || title.length > 200 || artistNames.length === 0 || artistNames.length > 10 ||
          albumTitle.length > 200 || genre.length > 100) {
        return response({ error: "Invalid track metadata" }, 400);
      }
      if (releaseYear !== null && (!Number.isSafeInteger(releaseYear) || releaseYear < 1900 || releaseYear > 2100)) {
        return response({ error: "Invalid release year" }, 400);
      }
      if (!audioKeyPattern.test(audioPath)) return response({ error: "Invalid audio path" }, 400);
      if (coverPath && !coverKeyPattern.test(coverPath)) return response({ error: "Invalid cover path" }, 400);

      const artistRecords: { id: number }[] = [];
      for (const artistName of artistNames) {
        let { data: artist, error: artistError } = await supabaseAdmin
          .from("artists").select("id").eq("name", artistName).maybeSingle();
        if (artistError) return response({ error: "Could not find artist" }, 500);
        if (!artist) {
          const created = await supabaseAdmin.from("artists")
            .insert({ name: artistName }).select("id").single();
          if (created.error || !created.data) return response({ error: "Could not create artist" }, 500);
          artist = created.data;
        }
        artistRecords.push(artist);
      }

      const mainArtist = artistRecords[0];
      let albumId: number | null = null;
      if (albumTitle) {
        const existing = await supabaseAdmin.from("albums")
          .select("id").eq("title", albumTitle).eq("artist_id", mainArtist.id).maybeSingle();
        if (existing.error) return response({ error: "Could not find album" }, 500);
        if (existing.data) {
          albumId = existing.data.id;
        } else {
          const created = await supabaseAdmin.from("albums").insert({
            title: albumTitle,
            artist_id: mainArtist.id,
            cover_url: coverPath,
            release_year: releaseYear,
          }).select("id").single();
          if (created.error || !created.data) return response({ error: "Could not create album" }, 500);
          albumId = created.data.id;
        }
      }

      const updateData: Record<string, unknown> = {
        title, artist_id: mainArtist.id, album_id: albumId,
        genre: genre || null, release_year: releaseYear,
        audio_path: audioPath, cover_url: coverPath,
      };
      if (body.durationSeconds !== undefined) {
        const duration = body.durationSeconds == null || body.durationSeconds === ""
          ? null : Number(body.durationSeconds);
        if (duration !== null && (!Number.isSafeInteger(duration) || duration < 0 || duration > 86400)) {
          return response({ error: "Invalid track duration" }, 400);
        }
        updateData.duration_seconds = duration;
      }

      const { error: updateError } = await supabaseAdmin.from("tracks")
        .update(updateData).eq("id", trackId);
      if (updateError) {
        console.error("Track update error:", updateError);
        return response({ error: "Could not update track metadata" }, 500);
      }

      const { error: clearLinksError } = await supabaseAdmin.from("track_artists")
        .delete().eq("track_id", trackId);
      if (clearLinksError) return response({ error: "Could not update artist links" }, 500);

      const { error: linksError } = await supabaseAdmin.from("track_artists").insert(
        artistRecords.map((artist) => ({ track_id: trackId, artist_id: artist.id })),
      );
      if (linksError) return response({ error: "Could not save artist links" }, 500);

      const oldKeys = [oldTrack.audio_path, oldTrack.cover_url]
        .filter((key: unknown) => typeof key === "string" && key &&
          key !== audioPath && key !== coverPath &&
          (audioKeyPattern.test(key) || coverKeyPattern.test(key)));

      const cleanupErrors: string[] = [];
      for (const key of oldKeys) {
        try { await deleteAllObjectVersions(key); }
        catch (error) {
          console.error("Old B2 object cleanup error:", key, error);
          cleanupErrors.push(key);
        }
      }

      if (oldTrack.album_id && oldTrack.album_id !== albumId) {
        const { count } = await supabaseAdmin.from("tracks")
          .select("id", { count: "exact", head: true }).eq("album_id", oldTrack.album_id);
        if ((count || 0) === 0) {
          await supabaseAdmin.from("albums").delete().eq("id", oldTrack.album_id);
        }
      }

      return response({
        success: true,
        trackId,
        cleanupWarnings: cleanupErrors.length ? cleanupErrors : [],
      });
    }

    if (action === "delete-track") {
      if (!isAdmin) return response({ error: "Admin access required" }, 403);
      if (!supabaseAdmin) return response({ error: "Server secret key is not configured" }, 500);

      const trackId = Number(body.id);
      if (!Number.isSafeInteger(trackId) || trackId <= 0) {
        return response({ error: "Invalid track ID" }, 400);
      }

      const { data: track, error: loadError } = await supabaseAdmin
        .from("tracks")
        .select("id,audio_path,cover_url,album_id")
        .eq("id", trackId)
        .maybeSingle();
      if (loadError || !track) return response({ error: "Track not found" }, 404);

      const keys = [...new Set([track.audio_path, track.cover_url]
        .filter((key: unknown) => typeof key === "string" && key &&
          (audioKeyPattern.test(key) || coverKeyPattern.test(key))))];

      try {
        for (const key of keys) await deleteAllObjectVersions(key);
      } catch (error) {
        console.error("B2 track deletion error:", error);
        return response({
          error: "Не удалось полностью удалить файлы из B2. Запись в каталоге не удалена. Проверь права B2 и повтори попытку.",
        }, 502);
      }

      const { error: deleteError } = await supabaseAdmin.from("tracks")
        .delete().eq("id", trackId);
      if (deleteError) {
        console.error("Track database deletion error:", deleteError);
        return response({ error: "Файлы удалены из B2, но запись Supabase не удалена. Повтори удаление." }, 500);
      }

      if (track.album_id) {
        const { count } = await supabaseAdmin.from("tracks")
          .select("id", { count: "exact", head: true }).eq("album_id", track.album_id);
        if ((count || 0) === 0) {
          await supabaseAdmin.from("albums").delete().eq("id", track.album_id);
        }
      }

      return response({
        success: true,
        deletedTrackId: trackId,
        deletedFiles: keys.length,
        dependentRows: "Supabase foreign keys delete playlist entries, listening history and artist relations automatically.",
      });
    }

    return response({ error: "Unknown action" }, 400);
  } catch (error) {
    console.error("blink-storage error:", error);
    return response({ error: "Internal server error" }, 500);
  }
});
