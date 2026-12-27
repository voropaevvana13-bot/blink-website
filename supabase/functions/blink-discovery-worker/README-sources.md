# Blink discovery: chart-driven sources

## Implemented in this branch

- **HitMoz parser API**: reads the daily chart and searches tracks by artist/title. Responses include track IDs, artists, durations, cover URLs, page links, and direct MP3 URLs when the provider exposes them.
- **Yandex Music Russia chart**: used as a popularity signal. Audio is searched separately through HitMoz; Blink does not try to download from Yandex streams.
- **Artist watchlist**: searches MACAN, 4К, Баста, Гуф, and Kizaru through the same audio search adapter.
- **Matching**: normalized title/artist similarity and duration comparison; suspicious version labels reduce the score.
- **Audio-first pass**: scheduled multi-source runs now scan Audius latest/trending feeds first, download publicly downloadable audio into B2 quarantine, and only then create a moderation record. If the audio download fails, the candidate is skipped instead of creating an empty track row. Chart-derived candidates remain a secondary fallback.
- **Automatic audio recognition**: after downloading audio, the worker decodes it with `@audio/decode`, creates an AcoustID-compatible Chromaprint fingerprint with `rusty-chromaprint-wasm`, and queries AcoustID using the configured Supabase secrets. Strong title/artist matches are used to correct the discovered metadata. MusicBrainz release-group data is then used to enrich album, release year, primary release type, and genre tags when available. Files above the worker fingerprint memory limit are retained in quarantine but marked unrecognized.
- **Recognition limits**: AcoustID is crowdsourced and may not know new or obscure tracks. A match confirms recording metadata similarity, not that the file is the original studio master. `original_version_verified` therefore remains false and auto-publication remains blocked until a separate original-version check exists.
- **Safety**: the scheduled worker performs recognition itself; no admin browser session or B2 preview CORS is required for the automatic check. Recognition does not set `original_version_verified`, so automatic publication remains blocked.
HitMoz parser API endpoints currently documented by its public project:
- `GET https://bakha.me/hitmoz/top?limit=100`
- `GET https://bakha.me/hitmoz/search?q=<query>&limit=48`

The API is a third-party parser, not an official Hitmos/Hitmo API. Its output and mirror domains can change; the adapter validates HTTPS hosts, redirect destinations, MIME types, and file size. The implementation is isolated behind the selected source setting.

## Not connected yet

- **LightAudio.ru**: the public site is identifiable, but a stable search response and direct audio URL pattern have not yet been verified. No speculative downloader is enabled.
- **Hitmo.net**: needs a separately verified adapter; do not assume it is the same backend as HitMoz.
- **VK Music**: no stable public chart endpoint has been verified. Add it when a supported feed or export is available.
- **Apple Music / Spotify**: chart metadata can be added later; audio must still be found through a separate provider.

## Activation

The existing scheduled worker uses the legacy Audius path when only `audius` is configured. Selecting `hitmoz` or `yandex_music` routes scheduled runs through the new pipeline. The branch does not deploy or alter the live Edge Function automatically.

## Important deployment notes

- The worker entrypoint imports `./sources.ts`; deploy both files together.
- The storage Edge Function change accepts only `audius`, `hitmoz`, and `yandex_music` source identifiers.
- No database migration is required; the current discovery and moderation tables are reused.
- No cron schedule, production setting, existing track, or moderation row is changed by this branch.
- Vercel Preview checks cover the website build only; they do not compile or execute Supabase Edge Functions. Validate both Edge Functions in a staging project before deployment.
- Test with `trigger: "multi-source-dry-run"` first. It collects and returns candidates without uploading files or inserting discovered tracks.


## Free fingerprint lookup

- Set Supabase Edge Function secret `ACOUSTID_CLIENT_KEY` to the AcoustID application key.
- From 1 January 2027, AcoustID lookups also require the administrator's personal user key. Store it as `ACOUSTID_USER_KEY` in Supabase Secrets; never put it in website JavaScript or Git.
- The admin queue button uses browser audio decoding and Chromaprint WASM, then sends only the compressed fingerprint and duration to `blink-storage`.
- AcoustID results are stored in `blink_moderation_queue.checks`. A strong title/artist match is marked as a metadata match only; it does not verify the original studio version and cannot unlock auto-publication.
- This is a manual moderation action, not part of the scheduled discovery worker. Unsupported browser codecs or B2 CORS restrictions will cause a visible failure rather than a false pass.
