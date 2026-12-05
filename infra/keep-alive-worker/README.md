# Virtual Meeting Sentinel — Keep-Alive Cloudflare Worker

Zero-throttling external cron that pings both the Spring Boot backend and the AI service every **8 minutes** (`*/8 * * * *`) so neither free-tier container ever hits a 15-minute idle sleep timeout.

## Why this exists alongside `KeepAliveScheduler` and GitHub Actions

1. **`KeepAliveScheduler` (in the backend)** keeps both Render (`RENDER_EXTERNAL_URL/health`) and the AI service warm **while the backend is running**.
2. **GitHub Actions (`.github/workflows/keep-warm.yml`)** provides a zero-setup ping from GitHub, **but** GitHub throttles `schedule` workflows on public repositories (often running only once every few hours or once a day during busy periods).
3. **This Cloudflare Worker** runs on Cloudflare's free tier (**100,000 requests/day**, no credit card required) with exact cron scheduling (`*/8 * * * *`), immediately waking the services after any Render restart or deployment even when nobody is visiting.

---

## Deploy in 2 Commands

From this directory (`infra/keep-alive-worker`):

```bash
npx wrangler login
npx wrangler deploy
```

### Verify it works

1. Open the `*.workers.dev` URL printed by `wrangler deploy` in your browser (or `curl` it) — it runs an immediate keep-alive check and returns JSON with HTTP status and latency for both services.
2. Watch live cron invocations:

   ```bash
   npx wrangler tail
   ```

---

## Configuration (`wrangler.toml`)

Update `[vars]` in `wrangler.toml` if your service URLs differ:

| Variable | Default | Purpose |
| --- | --- | --- |
| `BACKEND_HEALTH_URL` | `https://virtual-meeting-sentinel.onrender.com/health` | Wakes and keeps the Spring Boot backend warm |
| `BACKEND_AI_HEALTH_URL` | `https://virtual-meeting-sentinel.onrender.com/health/ai` | Fallback AI wake probe via backend |
| `AI_HEALTH_URL` | `""` *(empty)* | Optional direct AI service `/health` URL (e.g. Hugging Face Space or Render AI service). When set, used instead of `BACKEND_AI_HEALTH_URL` |
