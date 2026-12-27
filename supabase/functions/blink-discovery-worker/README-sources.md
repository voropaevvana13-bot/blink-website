# Blink discovery: chart-driven sources

## Implemented in this branch

- **HitMoz parser API**: reads the daily chart and searches tracks by artist/title. Responses include track IDs, artists, durations, cover URLs, page links, and direct MP3 URLs when the provider exposes them.
- **Yandex Music Russia chart**: used as a popularity signal. Audio is searched separately through HitMoz; Blink does not try to download from Yandex streams.
- **Artist watchlist**: searches MACAN, 4К, Баста, Гуф, and Kizaru through the same audio search adapter.
- **Matching**: normalized title/artist similarity and duration comparison; suspicious version labels reduce the score.
- **Audio recognition**: ACRCloud Identification API is called on the downloaded audio using signed multipart requests. The result is compared against chart title and artists; missing credentials, oversized samples, API errors, no-match results, or alternate-version markers all fail closed.
- **Storage**: matched audio and cover files are placed in B2 quarantine, then a discovered-track row and pending moderation item are created. If DB insertion fails, uploaded B2 objects are rolled back.
- **Auto-publication pipeline**: an admin setting can permit automatic publication. The worker re-checks metadata, match confidence, duration, suspected alternate versions, exact SHA-256 duplicates, and original-version verification before copying files from quarantine to public B2 paths and creating catalogue rows. Publication is fail-closed; a failed check leaves the item pending in moderation.
- **Admin settings**: select HitMoz and/or Yandex Music; existing markets and run limits remain.
- **Safety**: auto-publication remains blocked unless ACRCloud identifies the downloaded audio and the returned title/artists match the chart without alternate-version markers. This is a strong catalog match, not a mathematical guarantee that a recording is the original studio master; use manual review for uncertain cases.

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


## ACRCloud configuration

Configure these secrets on the Supabase Edge Function `blink-discovery-worker` before expecting fingerprint checks to pass:

- `ACRCLOUD_HOST` — project host, e.g. `identify-eu-west-1.acrcloud.com` (use the host shown in the ACRCloud console).
- `ACRCLOUD_ACCESS_KEY`
- `ACRCLOUD_ACCESS_SECRET`

The function sends an HMAC-SHA1 signed `POST /v1/identify` multipart request with the downloaded audio. The API accepts samples below 5 MB; oversized samples fail closed. ACRCloud account/project and its music-recognition database are external prerequisites and may be paid after any trial. No credentials are committed to Git. Do not put these secrets in the admin webpage or source control.

Even with ACRCloud configured, auto-publication is only eligible when all other checks pass: complete metadata, high source match score, duration within tolerance, cover and audio uploaded, no exact SHA-256 duplicate, and no alternate-version markers. The ACRCloud match does not prove legal ownership or guarantee that a recording is the original studio master.


## Free fingerprint lookup

- Set Supabase Edge Function secret `ACOUSTID_CLIENT_KEY` to the AcoustID application key.
- From 1 January 2027, AcoustID lookups also require the administrator's personal user key. Store it as `ACOUSTID_USER_KEY` in Supabase Secrets; never put it in website JavaScript or Git.
- The admin queue button uses browser audio decoding and Chromaprint WASM, then sends only the compressed fingerprint and duration to `blink-storage`.
- AcoustID results are stored in `blink_moderation_queue.checks`. A strong title/artist match is marked as a metadata match only; it does not verify the original studio version and cannot unlock auto-publication.
- This is a manual moderation action, not part of the scheduled discovery worker. Unsupported browser codecs or B2 CORS restrictions will cause a visible failure rather than a false pass.
