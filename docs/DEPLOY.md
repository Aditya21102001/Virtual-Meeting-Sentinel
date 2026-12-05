# Deploy VIRTUAL MEETING Sentinel for ₹0 (no credit card)

End-to-end guide. Total cost: **nothing**. No card needed on any service below.
Do it in this order — each step produces a URL/secret the next step needs.

---

## 0. One-time free accounts (email/GitHub only)

- **GitHub** (host the code) — push this repo.
- **Groq** → https://console.groq.com → API Keys → create key. _(free, no card)_
- **Neon** → https://neon.tech _(free Postgres, no card)_
- **Hugging Face** → https://huggingface.co _(free Docker Spaces, no card)_
- **Koyeb** → https://koyeb.com _(free web service, no card)_
- **Vercel** → https://vercel.com _(free static hosting, no card)_
- **UptimeRobot** → https://uptimerobot.com _(free keep-warm pings, no card)_

---

## 1. Database — Neon (Postgres + pgvector)

1. Create a project → a database is created for you.
2. Open the **SQL Editor**, paste the contents of [`ai-service/db/init.sql`](../ai-service/db/init.sql), run it.
3. Copy two connection strings from **Connection Details**:
   - **psql/URI** form for Python: `postgresql://user:pass@host/db?sslmode=require`
   - **JDBC** form for Spring: `jdbc:postgresql://host/db?sslmode=require` (+ user/pass separately)

---

## 2. AI service — Hugging Face Spaces

1. **New Space** → Owner = you, SDK = **Docker**, name = `agm-sentinel-ai`, visibility Public.
2. Push the `ai-service/` folder into the Space repo (it has the `Dockerfile`):
   ```bash
   git clone https://huggingface.co/spaces/<you>/agm-sentinel-ai
   cp -r ai-service/* agm-sentinel-ai/
   cd agm-sentinel-ai && git add . && git commit -m "AI service" && git push
   ```
3. Space **Settings → Variables and secrets**:
   - `LLM_PROVIDER` = `groq`
   - `GROQ_API_KEY` = _(secret)_ your Groq key
   - `PORT` = `7860`
   - _(optional)_ `DATABASE_URL` = your Neon URI, `VECTOR_STORE` = `pgvector`
4. Wait for the build. Note the URL: `https://<you>-agm-sentinel-ai.hf.space`.
5. Test: open `https://<you>-agm-sentinel-ai.hf.space/health` → `{"status":"ok"}`.
6. _(optional)_ Drop an annual-report PDF into `knowledge/` before pushing for real RAG answers.

---

## 3. Backend — Koyeb (Spring Boot)

1. Koyeb → **Create Web Service** → **GitHub** → select this repo.
2. **Work directory** = `/backend`, **Builder** = Dockerfile.
3. Environment variables:
   | Key | Value |
   |---|---|
   | `SPRING_DATASOURCE_URL` | your Neon **JDBC** URL |
   | `SPRING_DATASOURCE_USERNAME` | Neon user |
   | `SPRING_DATASOURCE_PASSWORD` | Neon password |
   | `AI_SERVICE_URL` | the AI service's own URL — **whatever host it actually runs on**. See the warning below. |
   | `JWT_SECRET` | a long random string |
   | `APP_FRONTEND_URL` | your Vercel URL, e.g. `https://<app>.vercel.app` (for the Google redirect back) |
   | `PORT` | `8080` |
4. Expose port `8080`, health check path `/actuator/health`. Deploy.
5. Note the URL: `https://<app>-<you>.koyeb.app`.

> **`AI_SERVICE_URL` must point at the AI service you are really running.**
>
> This is worth its own warning because getting it wrong is almost undiagnosable from the symptoms.
> When it pointed at a Hugging Face Space that had been retired in favour of a Render deployment, the
> platform in front of the dead Space answered **HTTP 429** in ~70 ms. That surfaced as
> `{"ai":"DOWN","reason":"TooManyRequests"}` — which reads as a rate limit or a cold start, so the
> obvious responses are to wait, to retry, or to go looking at model quotas. None of them help, and
> the admin screen retried it thirteen times over five minutes on every page load.
>
> Meanwhile the real AI service was healthy the whole time. Four separate features appeared broken —
> chat, drafting, semantic search and automatic captions — from this one variable.
>
> **How to check in one request:** `curl <AI_SERVICE_URL>/health`. A healthy service answers
> `{"status":"ok"}`. Then compare it with `curl <BACKEND_URL>/health/ai`, which is the backend's own
> view of the same service. If the first is healthy and the second says `DOWN`, the URL is wrong —
> nothing else produces that combination.
>
> A response time far BELOW a normal round trip is the tell. A cold start takes tens of seconds; a
> genuine rate limit from your model provider still costs a real network hop. Tens of milliseconds
> means something refused at an edge before reaching your service at all.

### 3b. Video library — storage and FFmpeg

The video library needs two things a free PaaS container doesn't give you: **persistent storage** and
**FFmpeg**. Add these env vars:

| Key | Value |
|---|---|
| `VIDEO_STORAGE_MODE` | `filesystem` (needs a volume) or `database` (no volume needed) |
| `VIDEO_NAS_PATH` | mount path of the volume / NAS share, e.g. `/mnt/nas/videos`. In `database` mode this is only scratch space and may be ephemeral |
| `VIDEO_REQUIRE_NAS` | `true` with `filesystem` in production — fail loudly rather than writing to ephemeral disk |
| `FFMPEG_PATH` / `FFPROBE_PATH` | only if not on `PATH` in the image |
| `VIDEO_WORKERS` | `1` on a 1-vCPU instance |
| `VIDEO_MAX_UPLOAD_BYTES` | lower than 2 GiB if your host caps request size |

Two caveats specific to free tiers:

- **Container filesystems are ephemeral.** With no volume attached the backend falls back to
  `./var/videos` inside the container, and every recording disappears on redeploy.
  `VIDEO_REQUIRE_NAS=true` turns that silent data loss into a startup failure. You then have two
  ways out:
  1. attach a volume, or point `VIDEO_NAS_PATH` at a mounted NAS/SMB share; or
  2. set **`VIDEO_STORAGE_MODE=database`** — segments are stored in Postgres instead of on disk, so
     recordings survive a redeploy with no volume at all. Mind the size: a 40-minute recording at
     three rungs is roughly 1.5 GB, well over Neon's 0.5 GB free allowance, so this suits a small
     library or a Postgres you control. See
     [VIDEO_LIBRARY.md §4](VIDEO_LIBRARY.md#4-storage-modes).
- **Transcoding is CPU-bound** and will saturate a 1-vCPU free instance for the length of the job,
  which makes the rest of the API sluggish while it runs. It will not, however, run the instance out
  of memory or disk on a long recording: segments are moved into storage as FFmpeg produces them, so
  a three-hour upload costs the same resident memory as a three-minute one and simply takes longer
  ([VIDEO_LIBRARY.md §4a](VIDEO_LIBRARY.md#4a-why-the-drain-exists)). The realistic production shape
  is still a separate transcode worker, which is what `VideoProcessingWorker` and its dedicated pool
  are already factored for.

If FFmpeg isn't available in the image, uploads still play — progressively over HTTP Range instead of
as an adaptive ladder. See [VIDEO_LIBRARY.md §7](VIDEO_LIBRARY.md#7-the-progressive-fallback-no-ffmpeg).

### 3a. (Optional) Enable "Sign in with Google" + real Email/SMS OTP

**Google login** — create an OAuth client at https://console.cloud.google.com (free, no card):

- OAuth consent screen → _External_; Credentials → _OAuth client ID_ → _Web application_.
- Authorized redirect URI: `https://<app>-<you>.koyeb.app/login/oauth2/code/google`
- Add these backend env vars:

  | Key                                                               | Value                |
  | ----------------------------------------------------------------- | -------------------- |
  | `SPRING_SECURITY_OAUTH2_CLIENT_REGISTRATION_GOOGLE_CLIENT_ID`     | your OAuth client id |
  | `SPRING_SECURITY_OAUTH2_CLIENT_REGISTRATION_GOOGLE_CLIENT_SECRET` | your OAuth secret    |

  With these unset, Google login is simply hidden and the app runs normally.

**OTP delivery** — by default OTP runs in **demo mode** (code shown on screen; free, no
provider). To send **real mobile SMS**, set these backend env vars:

| Key                | Value                                                                  |
| ------------------ | ---------------------------------------------------------------------- |
| `OTP_DEMO_MODE`    | `false`                                                                |
| `OTP_SMS_PROVIDER` | `textbelt` (global, 1 free SMS/day) or `fast2sms` (India, free signup) |
| `OTP_SMS_API_KEY`  | `textbelt` for the free shared key, or your Fast2SMS API key           |

With these unset, mobile OTP falls back to demo (code shown). Email OTP has no wired provider,
so it always shows the code. No SMS gateway is unlimited-free without a card — TextBelt (1/day)
and Fast2SMS (India, UPI top-up) are the closest.

---

## 4. Frontend — Vercel (Angular)

1. Edit [`frontend/src/environments/environment.prod.ts`](../frontend/src/environments/environment.prod.ts):
   ```ts
   apiBase: 'https://<app>-<you>.koyeb.app',
   wsUrl:   'https://<app>-<you>.koyeb.app/ws',
   ```
   Commit + push.
2. Vercel → **Import Project** → this repo → **Root directory = `frontend`** → Deploy.
3. Live at `https://<project>.vercel.app`. Open `/ask` and `/board` in two tabs.

---

## 5. Keep-warm — 24x7 uptime (beat cold starts)

Free backends sleep after ~15 min idle. The application uses **four layers** of keep-alive and
cold-boot optimization so services stay warm around the clock and recover quickly after deploys:

```
Cloudflare Worker (every 8 min)     →  wakes Backend + AI service (no cron throttling)
GitHub Actions cron (every 5 min)   →  backup ping (--max-time 120 --retry 2)
Backend KeepAliveScheduler (8 min)  →  self-pings RENDER_EXTERNAL_URL + AI service while awake
Frontend WarmupService (on load)    →  single deduplicated /health wake probe
```

### Layer 1: Backend Self-Keep-Alive (`KeepAliveScheduler`)

While the Spring Boot backend is running, `KeepAliveScheduler` pings both:
- `${RENDER_EXTERNAL_URL}/health` (auto-injected by Render, blank locally and in tests) through
  Render's external edge every 8 minutes (`480000 ms`) to reset the 15-minute idle timer.
- `${AI_SERVICE_URL}/health` on the same interval so the AI service never sleeps between logins.

To disable (e.g. on always-on infra): set `KEEP_ALIVE_ENABLED=false`.

### Layer 2: Cloudflare Worker (`infra/keep-alive-worker`) — Zero-Throttling External Cron

GitHub Actions throttles `schedule` workflows on public repositories, so after a Render restart
or deploy during an idle window, an external trigger is needed. Deploy the ready-made worker in
[`infra/keep-alive-worker`](../infra/keep-alive-worker/README.md) on Cloudflare's free tier:

```bash
cd infra/keep-alive-worker
npx wrangler login
npx wrangler deploy
```

### Layer 3: GitHub Actions cron (`.github/workflows/keep-warm.yml`)

Runs out of the box against `https://virtual-meeting-sentinel.onrender.com/health` and `/health/ai`
(120s timeout + 2 retries). Optionally set repository variables `BACKEND_URL` and `AI_SERVICE_URL`
under **Settings → Secrets and variables → Actions → Variables** to override the defaults.

### Layer 4: UptimeRobot / cron-job.org (no-CLI alternative)

If you prefer a UI over Wrangler CLI, add a free `GET` monitor every **5–10 minutes** on
[cron-job.org](https://cron-job.org) or [UptimeRobot](https://uptimerobot.com) pointing at:

- `<BACKEND_URL>/health`
- `<AI_SERVICE_URL>/health` (or `<BACKEND_URL>/health/ai`)

**Two caveats on keep-warm pings.**

They wake a service that is *asleep*. They cannot start one that has been **paused** — free Hugging
Face Spaces pause after extended inactivity and need a manual restart or an authenticated API call, so
a monitor pinging a paused Space achieves nothing while reporting that it tried. Render wakes on
request, which is one reason to keep both services on the same platform.

The backend also pre-warms the AI service itself when somebody signs in — see `AiWarmupService`. That
covers the common case (a person arrives, the AI service is cold, they reach chat a minute later) but
it cannot help while the backend itself is asleep, which is exactly what the external monitor is for.
The two are complementary, not alternatives.

---

## Demo script (what to show a recruiter)

1. Open `/board` (moderator) on one screen.
2. On `/ask`, submit 4–5 phrasings of the _same_ question ("dividend date?", "when is the
   dividend paid?", "payout schedule for dividends?"). Watch them **collapse into one cluster**
   whose count climbs — live, over WebSocket.
3. Submit a genuinely different question → a **new topic** appears.
4. Hit **Draft answer** on the hot cluster → a grounded, cited answer from the annual report.
5. Talk through the architecture diagram in the root [README](../README.md): three languages,
   async decoupling, RAG, all on free infra.

---

## Troubleshooting — failures that look like something else

Every entry here cost real time because the symptom pointed away from the cause.

### "The AI service is asleep" but it never wakes

Covered in the `AI_SERVICE_URL` warning in §3. Short version: compare `<AI_SERVICE_URL>/health`
against `<BACKEND_URL>/health/ai`. Healthy first, `DOWN` second means the URL is wrong.

### Automatic captions do nothing, and look like a missing API key

`transcribe.py` once requested `response_format="vtt"` from Groq. That is **OpenAI's** Whisper
contract; Groq rejects it:

```
400 - `response_format` must be one of [json text verbose_json]
```

The request was refused before reaching a model, so captions could not work with **any** key — while
the failure was indistinguishable from having no key at all. It now asks for `verbose_json` and
assembles the WebVTT locally, which also removes the dependency on a provider-specific output format.

**How to test without uploading a video:**

```bash
curl -X POST <AI_SERVICE_URL>/transcribe -F "file=@some.mp3"
```

A complaint about `response_format` means the service is running old code. A complaint about the audio
file means the parameters are right.

### Chat and drafting return 500

Check the model name in `ai-service/app/config.py` (`groq_model`). Hosted providers retire model
identifiers, and a decommissioned name produces a 400 that surfaces as a 500 — the same misleading
shape as the caption bug above. Compare it against the provider's current list.

### Captions exist but there is no CC button

The button renders only when the recording has cues (`@if (cues().length)`). No transcript means no
button, by design — a toggle that controls nothing is worse than none. Check `hasTranscript` on the
card.

### Automatic captions are configured but a recording still has none

They run **after a transcode**, and only for a recording with no transcript. An existing recording
does not gain them retroactively — use **Re-process**.

---

## Free-tier limits (know them before the interview)

| Service   | Limit                      | Impact                                     |
| --------- | -------------------------- | ------------------------------------------ |
| Groq      | generous req/min free      | fine for demo; back off if rate-limited    |
| Neon      | 0.5 GB, autosuspend        | plenty; wakes on connect                   |
| HF Spaces | 2 vCPU/16GB, idle sleep **and eventual pause** | cold start ~20–40s; a *paused* Space cannot be woken by traffic at all |
| Koyeb     | 1 free service, idle sleep | cold start ~30s (mitigated by UptimeRobot) |
| Vercel    | 100 GB bandwidth/mo        | irrelevant for a portfolio                 |
| Video storage | no free persistent volume | needs a volume/NAS, **or** `VIDEO_STORAGE_MODE=database` — see §3b; without either, recordings are lost on redeploy |
| Video transcode | 1 vCPU                 | segmenting saturates the instance while it runs; use short clips for a demo |

Everything here is swappable to paid tiers (or Azure OpenAI) with config changes only —
which is itself a talking point: **the design didn't change, only the deployment target.**

---

## Controlling how much gets logged

Both services take a single environment variable that decides log volume. Nothing in the
code branches on it — every class logs unconditionally through its logging framework, and
the threshold decides what actually reaches the output. Turning logging down therefore costs
nothing at runtime, and turning it up to diagnose something needs no code change and no
rebuild, only a restart.

**Backend** (Spring Boot):

| Key             | Value                                                                    |
| --------------- | ------------------------------------------------------------------------ |
| `APP_LOG_LEVEL` | `DEBUG` \| `INFO` (default) \| `WARN` \| `OFF`                           |

Only the `com.agmsentinel` package is bound to it, so raising it to `DEBUG` shows this
application's own reasoning without burying it under Spring, Hibernate and Netty chatter.

**AI service** (FastAPI):

| Key            | Value                                                       |
| -------------- | ----------------------------------------------------------- |
| `AI_LOG_LEVEL` | `DEBUG` \| `INFO` (default) \| `WARNING` \| `ERROR`          |

### What you lose by turning it down

`WARN`/`WARNING` keeps problems and drops the **audit trail**, which is logged at `INFO`:
role and duty changes (who granted whom which authority, and what it replaced), password
changes, meeting activation, passkey registration, and feature-gate refusals. On a system
that holds a governance record, that trail is usually the thing you most want to still have
after something goes wrong — so prefer `INFO` in production and reach for `WARN` only if log
volume is genuinely costing you.

`DEBUG` adds expired-token and per-request detail. Useful while chasing a specific problem,
poor as a steady state: free-tier hosts charge for log volume, and the signal drowns.

---

## Frontend hosting: why a deploy used to break open tabs

> **`vercel.json` cannot carry comments.** It is validated against a strict schema that rejects any
> unknown key — including a `_comment` field, which is the usual trick for annotating JSON. Adding
> one fails the deploy outright with
> `headers[0] should NOT have additional property _comment`, and the build never runs. That is why
> the reasoning below lives here rather than beside the settings it explains.

Every page is loaded on demand and each build gives those files new hashed names. Three settings in
`frontend/vercel.json` and `frontend/angular.json` make that safe; getting any of them wrong
produces a menu that silently stops working after a deploy, with no error on screen.

**1. The SPA rewrite must not swallow asset requests.** It was `/(.*)`, which matched everything
including JavaScript. A rewrite applies only when no static file matches, so a browser asking for
the *previous* build's chunk got `index.html` back, 200 OK, as `text/html`. The browser refused it —
*"Expected a JavaScript-or-Wasm module script"* — Angular abandoned the navigation, and clicking
Voting or Recordings did nothing whatsoever. The pattern now excludes any path with a file
extension, so a missing chunk returns an honest 404.

**2. `index.html` must never be cached.** It is the file that names every other file. Cached, a
plain refresh reuses it, asks for the same missing chunks and fails identically — which is why only
`Ctrl+Shift+R` recovered it. It is now `max-age=0, must-revalidate` (still cheap: unchanged content
gets a 304), while hashed assets are `immutable` for a year, since a given filename's contents can
never change.

**3. The application recovers by itself anyway.** `AppComponent` watches for `NavigationError`,
recognises a stale-chunk failure, and reloads once — recorded in `sessionStorage` so a genuinely
broken deploy cannot cause an endless refresh loop.

### Source maps

Production builds emit source maps (`sourceMap` in `angular.json`), so a stack trace from a real
user names the file and line rather than `main-VZRWARQA.js:4`. The trade is that readable source is
published alongside the bundle. That is a deliberate choice for this application — there is no
secret in the frontend, and the secrets that matter live on the server — but it is a choice, and
worth revisiting for a codebase where it is not true. Set `"hidden": true` to keep the maps out of
the browser while still producing them for an error tracker.

---

## Encrypting recordings (optional)

Segments can be encrypted at rest with **AES-128**, with each recording's key wrapped using **RSA**.
Off unless configured, because recordings encoded before it was switched on have no key and must
keep playing.

### Why two algorithms

Neither can do the job alone:

- **The segments must be AES-128.** Not a preference — the HLS specification defines
  `METHOD=AES-128`, and that is what players implement. A segment encrypted any other way is a
  segment nothing can play.
- **RSA cannot encrypt bulk data.** A 2048-bit key handles ~190 bytes per operation under OAEP and
  is thousands of times slower than AES. Encrypting an hour of video with it is not slow, it is
  impossible.

So the video is encrypted with a random 16-byte AES key, and *that key* is encrypted with RSA. The
same construction TLS and PGP use, for the same reason.

### What asymmetry buys

The **public** key wraps a content key and is all the transcoder needs; the **private** key unwraps
it and is needed only when serving a key to a player. The public half can therefore be treated as
non-secret. In a single-service deployment both live in the same environment, so the separation is
latent — it becomes real when transcoding moves to its own worker.

### Setting it up

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out private.pem
openssl rsa -in private.pem -pubout -out public.pem
```

| Key | Value |
| --- | --- |
| `VIDEO_ENCRYPTION_PUBLIC_KEY` | contents of `public.pem` (PEM or bare base64 both work) |
| `VIDEO_ENCRYPTION_PRIVATE_KEY` | contents of `private.pem` |

Both are required. A public key alone would produce recordings whose keys can never be served, so
that combination **disables** encryption and logs an error rather than creating unplayable video.

> **The keypair cannot be rotated casually.** Every existing recording's content key is wrapped to
> its public half. Replacing the pair makes all of them unplayable; losing the private key does so
> permanently. Back it up somewhere other than the database.

### What this protects — and what it does not

**It protects the segments at rest.** In `database` storage mode every `.ts` segment is a row in
`video_assets`. Without encryption, a database dump, a backup, a read replica or a leaked connection
string hands somebody playable board recordings. With it, those rows are ciphertext and the private
key is not in the database.

**It is not DRM.** The content key is delivered to the browser in order to play the video, so anyone
entitled to watch a recording can extract its key and keep a copy — `ffmpeg` and `yt-dlp` do exactly
that, automatically. If the requirement is "authorised viewers must not be able to keep a copy",
this is the wrong mechanism; that needs Widevine or FairPlay.

**It covers segments only.** The original upload, the poster, the sprite and the transcript are
stored unencrypted alongside them. If the goal is that a stolen database yields nothing, encrypt at
the storage layer instead — that covers all of it, rather than a third.

### Rendition ladder

Recordings are encoded into `1080p / 720p / 480p / 360p`, **capped to the source height**. A 576p
master therefore produces only `480p` and `360p` — that is working as designed, not a fault.

Upscaling invents no detail: a 720p rung encoded from a 576p source is the 480p picture in a larger
file, costing a third encode plus storage and bandwidth for something nobody can distinguish. Hosted
encoders such as Mux and Cloudflare Stream cap for the same reason.

| Key | Default | Effect |
| --- | --- | --- |
| `VIDEO_HLS_LADDER` | `1080,720,480,360` | which heights to attempt |
| `VIDEO_HLS_UPSCALE` | `false` | `true` produces every rung regardless of source height |

Turn upscaling on if a fuller ladder matters more than the cost — some players switch more smoothly
with more steps between rungs, and matching another system's output is a fair reason on its own.

The transcode log names what was actually produced:

```
Transcoding <file> into 2 rendition(s): [480p, 360p]
```
