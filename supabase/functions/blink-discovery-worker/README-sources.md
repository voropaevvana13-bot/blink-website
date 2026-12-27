# Blink chart discovery adapters (experimental)

This branch adds an isolated adapter module at `supabase/functions/blink-discovery-worker/sources.ts`.

## Current state

- Yandex Music Russia chart adapter uses the documented-by-community `GET /landing3/chart/russia` route. This is an unofficial API and may change; a token can be supplied through the function argument if the endpoint requires authorization.
- Hitmos chart adapter reads the public `/top_charts` page and normalizes track links, titles, artists, durations, and cover URLs where present.
- Audio-site search adapters for Hitmos, LightAudio, and Hitmo are deliberately fail-closed. Search routes and direct media URL patterns are not yet verified end-to-end. They return only candidates that can be parsed and scored; no audio is downloaded by this module.
- VK Music has no supported public chart endpoint identified. Do not rely on its private app API; add an adapter only when a stable permitted feed or user-provided export is available.

## Integration safety

The production `blink-discovery-worker` is unchanged. This module is not imported by the live worker and has not been deployed to Supabase. It does not write to Supabase or B2. Existing Audius schedule, settings, database rows, RLS, and moderation queue remain untouched.

Before enabling a provider, add fixture-based tests for its current HTML/JSON response, validate redirect hosts and file MIME/size, verify metadata matching, and test the full B2 quarantine + moderation rollback path. Keep auto-publication disabled.
