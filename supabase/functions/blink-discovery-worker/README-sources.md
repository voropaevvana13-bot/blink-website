# Blink discovery: chart-driven sources

## Implemented in this branch

- **HitMoz parser API**: reads the daily chart and searches tracks by artist/title. Responses include track IDs, artists, durations, cover URLs, page links, and direct MP3 URLs when the provider exposes them.
- **Yandex Music Russia chart**: used as a popularity signal. Audio is searched separately through HitMoz; Blink does not try to download from Yandex streams.
- **Artist watchlist**: searches MACAN, 4К, Баста, Гуф, and Kizaru through the same audio search adapter.
- **Matching**: normalized title/artist similarity and duration comparison; suspicious version labels reduce the score.
- **Storage**: matched audio and cover files are placed in B2 quarantine, then a discovered-track row and pending moderation item are created. If DB insertion fails, uploaded B2 objects are rolled back.
- **Admin settings**: select HitMoz and/or Yandex Music; existing markets and run limits remain.
- **Safety**: all new items go to manual moderation. Auto-publishing remains disabled.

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
- Test with `trigger: "multi-source-dry-run"` first. It collects and returns candidates without uploading files or inserting discovered tracks.
