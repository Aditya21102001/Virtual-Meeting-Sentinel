const DEFAULT_BACKEND_HEALTH_URL = "https://virtual-meeting-sentinel.onrender.com/health";
const DEFAULT_BACKEND_AI_HEALTH_URL = "https://virtual-meeting-sentinel.onrender.com/health/ai";
const PROBE_TIMEOUT_MS = 90_000;

async function pingTarget(name, url) {
  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": "virtual-meeting-sentinel-keep-alive/1.0",
        "Cache-Control": "no-cache",
      },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });

    const elapsedMs = Date.now() - startedAt;
    const result = {
      name,
      url,
      status: response.status,
      ok: response.ok,
      elapsedMs,
    };
    console.log(`[keep-alive] ${name} -> HTTP ${response.status} (${elapsedMs}ms)`);
    return result;
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[keep-alive] ${name} failed after ${elapsedMs}ms: ${message}`);
    return {
      name,
      url,
      status: 0,
      ok: false,
      elapsedMs,
      error: message,
    };
  }
}

async function runKeepAlive(env) {
  const backendUrl = (env.BACKEND_HEALTH_URL || DEFAULT_BACKEND_HEALTH_URL).trim();
  const directAiUrl = (env.AI_HEALTH_URL || "").trim();
  const backendAiUrl = (env.BACKEND_AI_HEALTH_URL || DEFAULT_BACKEND_AI_HEALTH_URL).trim();

  const results = [];
  // Ping backend first so if we fall back to BACKEND_AI_HEALTH_URL the backend is already awake.
  results.push(await pingTarget("backend", backendUrl));

  const aiTarget = directAiUrl || backendAiUrl;
  if (aiTarget) {
    results.push(await pingTarget("ai-service", aiTarget));
  }

  return results;
}

export default {
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runKeepAlive(env));
  },

  async fetch(request, env) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const results = await runKeepAlive(env);
    const allOk = results.every((r) => r.ok);

    return new Response(
      JSON.stringify(
        {
          ok: allOk,
          timestamp: new Date().toISOString(),
          results,
        },
        null,
        2,
      ),
      {
        status: allOk ? 200 : 502,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      },
    );
  },
};
