import Hls from 'hls.js';
import { environment } from '../../environments/environment';

/**
 * Routes every request hls.js makes through POST, and agrees the decryption key by ECDH.
 *
 * <h2>Why a custom loader can do this at all</h2>
 * The browser issues some media requests itself — {@code <video src>}, {@code <img>} posters,
 * Safari's native HLS — and those can only ever be GET. But playlists, segments and keys are
 * fetched by <b>hls.js</b>, through a loader that is pluggable. Those are ours, so their method is
 * ours to choose.
 *
 * <p>POST keeps the playback ticket and the requested path out of URLs entirely: out of browser
 * history, out of server access logs, out of {@code Referer} headers, out of any CDN cache key. The
 * GET routes remain for the paths the browser owns.
 *
 * <h2>How the key is agreed</h2>
 * Both sides publish a public key and neither transmits a secret:
 *
 * <pre>
 *   server: ECDH(server private, client public)  ─┬─►  the same 32 bytes
 *   client: ECDH(client private, server public)  ─┘
 * </pre>
 *
 * That derived value (hashed) decrypts the AES content key. Only two public keys cross the network,
 * in opposite directions, and an observer holding both cannot derive the secret.
 *
 * <p>The client keypair is generated with {@code extractable: false}, so the private half is held
 * by the browser and not by JavaScript. Script on the page — including anything injected by XSS —
 * can ask the browser to derive, but cannot read the key or exfiltrate it. Verified: with that flag
 * {@code exportKey('spki')} still works while {@code exportKey('pkcs8')} throws.
 *
 * <h2>What this cannot protect</h2>
 * hls.js needs the plaintext AES key to decrypt segments, so it exists in this tab's memory by
 * necessity and devtools can read it. That is the DRM problem; no key exchange solves it.
 *
 * <h2>Failure behaviour</h2>
 * Anything unexpected — no WebCrypto, an older server, a request shape not recognised — falls back
 * to the default loader and the existing GET routes. A misbehaving exchange degrades to the
 * previous behaviour rather than to a video that will not play.
 */
/** Logged once per session, not per segment — a failing transport must not flood the console. */
let warnedAboutFallback = false;

/**
 * Bounded in-memory LRU cache for POST media responses (segments, playlists, keys).
 *
 * <p>Unlike GET requests (which the browser caches via {@code Cache-Control: immutable}), HTTP POST
 * responses are never cached by the browser. Without this cache, seeking backward, clicking
 * "Start over", looping, or switching quality levels re-downloads the exact same ~700 kB segments
 * over the network every time.
 *
 * <p>Returns a fresh {@code ArrayBuffer.slice(0)} on cache hits because hls.js transfers buffers
 * to its transmuxer WebWorker, which detaches the original buffer.
 */
const MAX_MEDIA_CACHE_BYTES = 48 * 1024 * 1024;
const mediaCache = new Map<string, ArrayBuffer>();
let mediaCacheBytes = 0;

function mediaCacheKey(target: MediaTarget): string {
  return `${target.id}|${target.kind}|${target.rendition}|${target.filename}|${target.ticket}`;
}

function getCachedMedia(key: string): ArrayBuffer | null {
  const hit = mediaCache.get(key);
  if (!hit) return null;
  // Refresh LRU order
  mediaCache.delete(key);
  mediaCache.set(key, hit);
  return hit.slice(0);
}

function putCachedMedia(key: string, buffer: ArrayBuffer): void {
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_MEDIA_CACHE_BYTES) return;
  const existing = mediaCache.get(key);
  if (existing) {
    mediaCacheBytes -= existing.byteLength;
    mediaCache.delete(key);
  }
  while (mediaCacheBytes + buffer.byteLength > MAX_MEDIA_CACHE_BYTES && mediaCache.size > 0) {
    const oldestKey = mediaCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = mediaCache.get(oldestKey);
    if (oldest) mediaCacheBytes -= oldest.byteLength;
    mediaCache.delete(oldestKey);
  }
  mediaCache.set(key, buffer.slice(0));
  mediaCacheBytes += buffer.byteLength;
}

/** Visible for tests so cache state stays isolated between specs. */
export function clearMediaCache(): void {
  mediaCache.clear();
  mediaCacheBytes = 0;
}

export function createMediaLoader(): typeof Hls.DefaultConfig.loader {
  const DefaultLoader = Hls.DefaultConfig.loader;

  return class PostMediaLoader extends DefaultLoader {
    private controller: AbortController | null = null;
    private aborted = false;
    private usingPost = false;
    private activeContext: any = null;
    private activeCallbacks: any = null;
    private responseRef: Response | null = null;

    override load(context: any, config: any, callbacks: any): void {
      const parsed = parseMediaUrl(String(context?.url ?? ''));
      if (!parsed || typeof fetch !== 'function') {
        this.usingPost = false;
        super.load(context, config, callbacks);
        return;
      }

      this.aborted = false;
      this.usingPost = true;
      this.controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      this.context = context;
      this.activeContext = context;
      this.activeCallbacks = callbacks;
      this.responseRef = null;

      // hls.js reads frag.stats directly from context.stats / loader.stats. Ensure the full
      // progressive timing structure exists before async work begins.
      const stats = ensureStats(context.stats ?? this.stats);
      stats.aborted = false;
      stats.loaded = 0;
      stats.total = 0;
      stats.loading.start = performance.now();
      stats.loading.first = 0;
      stats.loading.end = 0;
      context.stats = stats;
      this.stats = stats;

      // Fast path: serve already-downloaded segments/playlists/keys from the in-memory LRU cache
      // so seeking back, restarting, or looping never triggers duplicate POST network requests.
      const cacheKey = mediaCacheKey(parsed);
      const cached = getCachedMedia(cacheKey);
      if (cached) {
        queueMicrotask(() => {
          if (this.aborted) return;
          const data = context.responseType === 'text'
            ? new TextDecoder().decode(cached)
            : cached;
          const now = performance.now();
          stats.loading.first = Math.max(now, stats.loading.start);
          stats.loading.end = stats.loading.first;
          stats.loaded = stats.total = cached.byteLength;
          const responseObj = { url: context.url, data, code: 200 };
          this.clearHandles();
          callbacks.onProgress?.(stats, context, data, null);
          callbacks.onSuccess(responseObj, stats, context, null);
        });
        return;
      }

      void this.postLoad(parsed, cacheKey, context, config, callbacks, stats, this.controller);
    }

    override abort(): void {
      if (!this.usingPost) {
        super.abort();
        return;
      }
      if (this.aborted) {
        return;
      }
      this.aborted = true;
      const stats = ensureStats(this.activeContext?.stats ?? this.stats);
      stats.aborted = true;
      this.controller?.abort();
      const callbacks = this.activeCallbacks;
      const context = this.activeContext;
      const response = this.responseRef;
      this.clearHandles();
      callbacks?.onAbort?.(stats, context, response);
    }

    override destroy(): void {
      if (!this.usingPost) {
        super.destroy();
        return;
      }
      this.aborted = true;
      if (this.stats) {
        this.stats.aborted = true;
      }
      this.controller?.abort();
      this.clearHandles();
      this.context = null;
      this.controller = null;
    }

    private clearHandles(): void {
      this.activeCallbacks = null;
      this.activeContext = null;
      this.responseRef = null;
    }

    private isCancelled(controller: AbortController | null): boolean {
      return this.aborted || Boolean(controller?.signal.aborted);
    }

    private async postLoad(
      parsed: MediaTarget,
      cacheKey: string,
      context: any,
      config: any,
      callbacks: any,
      stats: any,
      controller: AbortController | null,
    ): Promise<void> {
      const signal = controller?.signal;
      try {
        let body: ArrayBuffer;
        let statusCode = 200;

        if (parsed.kind === 'key') {
          body = await fetchContentKey(parsed, signal);
          if (this.isCancelled(controller)) return;
          stats.loading.first = Math.max(performance.now(), stats.loading.start);
        } else {
          const response = await postForResponse(
            `${environment.apiBase}/api/videos/media/${label(parsed)}`,
            {
              id: parsed.id,
              kind: parsed.kind,
              rendition: parsed.rendition,
              filename: parsed.filename,
              ticket: parsed.ticket,
            },
            signal,
          );
          if (this.isCancelled(controller)) return;

          this.responseRef = response;
          statusCode = response.status;
          // Record real TTFB as soon as response headers arrive so hls.js does not confuse a
          // large segment transfer time with connection latency or think zero bytes arrived.
          stats.loading.first = Math.max(performance.now(), stats.loading.start);
          const contentLength = Number(response.headers?.get?.('content-length'));
          if (Number.isFinite(contentLength) && contentLength > 0) {
            stats.total = contentLength;
          }

          body = await readBodyWithProgress(
            response,
            stats,
            () => this.isCancelled(controller),
          );
          if (this.isCancelled(controller)) return;
        }

        putCachedMedia(cacheKey, body);

        // hls.js asks for text for playlists and an ArrayBuffer for everything else. Honouring
        // responseType matters: handing a manifest back as bytes makes the parser fail with an
        // error that names neither this loader nor the request.
        const data = context.responseType === 'text'
          ? new TextDecoder().decode(body)
          : body;

        const end = Math.max(performance.now(), stats.loading.first);
        stats.loading.end = end;
        stats.loaded = stats.total = body.byteLength;
        const transferMs = end - stats.loading.first;
        if (transferMs > 0 && stats.total > 0) {
          stats.bwEstimate = (stats.total * 8000) / transferMs;
        }

        const responseObj = { url: context.url, data, code: statusCode };
        const networkDetails = this.responseRef;
        this.clearHandles();
        callbacks.onProgress?.(stats, context, data, networkDetails);
        callbacks.onSuccess(responseObj, stats, context, networkDetails);
      } catch (error) {
        // Never fall back to GET if hls.js aborted this request (ABR switch, seek, teardown).
        if (this.isCancelled(controller)) {
          return;
        }
        this.clearHandles();

        // FALL BACK TO THE GET ROUTES, and this is a deployment safety net rather than a nicety.
        //
        // The frontend and the backend deploy independently. Ship this loader before the server
        // that answers /media and every POST returns 404 — which, without this, would break video
        // playback everywhere until the backend caught up. Falling back to super.load() means the
        // worst case is "the POST path is not available yet", not "recordings do not play".
        //
        // It also covers a proxy that rejects POST for media, and any request shape the server
        // does not recognise. Logged once so the cause is visible rather than silent.
        if (!warnedAboutFallback) {
          warnedAboutFallback = true;
          console.info('[media] POST transport unavailable, using the GET routes:', String(error));
        }
        this.usingPost = false;
        super.load(context, config, callbacks);
      }
    }
  };
}

function ensureStats(raw: any): any {
  const stats = raw ?? {};
  stats.aborted = stats.aborted ?? false;
  stats.loaded = stats.loaded ?? 0;
  stats.retry = stats.retry ?? 0;
  stats.total = stats.total ?? 0;
  stats.chunkCount = stats.chunkCount ?? 0;
  stats.bwEstimate = stats.bwEstimate ?? 0;
  stats.loading = stats.loading ?? { start: 0, first: 0, end: 0 };
  stats.parsing = stats.parsing ?? { start: 0, end: 0 };
  stats.buffering = stats.buffering ?? { start: 0, first: 0, end: 0 };
  return stats;
}

async function readBodyWithProgress(
  response: Response,
  stats: any,
  isCancelled: () => boolean,
): Promise<ArrayBuffer> {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const buffer = await response.arrayBuffer();
    stats.loaded = buffer.byteLength;
    return buffer;
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      if (isCancelled()) {
        void reader.cancel().catch(() => undefined);
        return new ArrayBuffer(0);
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        chunks.push(value);
        totalBytes += value.byteLength;
        stats.loaded = totalBytes;
      }
    }
  } catch (err) {
    if (isCancelled()) {
      return new ArrayBuffer(0);
    }
    throw err;
  }

  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

// ---------------------------------------------------------------- the exchange ----

/** Cached per tab: one keypair and one agreed secret serve every key request in the session. */
let clientKeys: Promise<CryptoKeyPair> | null = null;
let serverPublicKey: Promise<CryptoKey> | null = null;

async function fetchContentKey(target: MediaTarget, signal?: AbortSignal): Promise<ArrayBuffer> {
  const pair = await ensureClientKeys();
  const theirs = await ensureServerKey();

  const publicKey = base64(await crypto.subtle.exportKey('spki', pair.publicKey));

  const sealed = await postFor(
    `${environment.apiBase}/api/videos/content-key`,
    {
      id: target.id,
      rendition: target.rendition,
      ticket: target.ticket,
      publicKey,
    },
    signal,
  );

  // Both sides reach the same 32 bytes without either transmitting them.
  const shared = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: theirs }, pair.privateKey, 256);

  // Must match the server byte for byte: SHA-256 over (shared || label).
  const labelBytes = new TextEncoder().encode('agm-video-content-key');
  const material = new Uint8Array(shared.byteLength + labelBytes.length);
  material.set(new Uint8Array(shared), 0);
  material.set(labelBytes, shared.byteLength);
  const aesKey = await crypto.subtle.importKey(
    'raw', await crypto.subtle.digest('SHA-256', material), 'AES-GCM', false, ['decrypt']);

  // nonce(12) || ciphertext || tag(16)
  const blob = new Uint8Array(sealed);
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: blob.slice(0, 12) }, aesKey, blob.slice(12));
}

function ensureClientKeys(): Promise<CryptoKeyPair> {
  if (!clientKeys) {
    clientKeys = crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      // Non-extractable: the private half is the browser's, not JavaScript's. The public half is
      // always exportable regardless, which is what lets us publish it.
      false,
      ['deriveBits'],
    ) as Promise<CryptoKeyPair>;
  }
  return clientKeys;
}

function ensureServerKey(): Promise<CryptoKey> {
  if (!serverPublicKey) {
    serverPublicKey = (async () => {
      const response = await fetch(`${environment.apiBase}/api/videos/key-exchange-parameters`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: '{}',
      });
      const { publicKey } = await response.json();
      return crypto.subtle.importKey(
        'spki', fromBase64(publicKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    })();
  }
  return serverPublicKey;
}

async function postForResponse(url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  // text/plain is CORS-safelisted, so cross-origin POST media/segment fetches run as a single
  // request with zero OPTIONS preflight round-trip per segment.
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response;
}

async function postFor(url: string, body: unknown, signal?: AbortSignal): Promise<ArrayBuffer> {
  const response = await postForResponse(url, body, signal);
  return response.arrayBuffer();
}

// ------------------------------------------------------------------ url parsing ----

export interface MediaTarget {
  kind: 'master' | 'playlist' | 'segment' | 'key';
  id: string;
  rendition: string;
  filename: string;
  ticket: string;
}

/**
 * Recognise the URLs hls.js was going to GET, so they can be sent as POST instead.
 *
 * <p>Returns null for anything unrecognised, which sends the request down the default path — the
 * loader is then exactly the stock one.
 */
export function parseMediaUrl(raw: string): MediaTarget | null {
  let url: URL;
  try {
    url = new URL(raw, typeof location !== 'undefined' ? location.origin : 'http://localhost');
  } catch {
    return null;
  }
  const ticket = url.searchParams.get('t') ?? '';
  const path = url.pathname;

  const key = /\/api\/videos\/([^/]+)\/r\/([^/]+)\/key$/.exec(path);
  if (key) return { kind: 'key', id: key[1], rendition: key[2], filename: '', ticket };

  const segment = /\/api\/videos\/([^/]+)\/r\/([^/]+)\/(seg_\d+\.ts)$/.exec(path);
  if (segment) {
    return { kind: 'segment', id: segment[1], rendition: segment[2], filename: segment[3], ticket };
  }

  const playlist = /\/api\/videos\/([^/]+)\/r\/([^/]+)\/index\.m3u8$/.exec(path);
  if (playlist) {
    return { kind: 'playlist', id: playlist[1], rendition: playlist[2], filename: '', ticket };
  }

  const master = /\/api\/videos\/([^/]+)\/master\.m3u8$/.exec(path);
  if (master) return { kind: 'master', id: master[1], rendition: '', filename: '', ticket };

  return null;
}

/**
 * A human-readable name for the network panel: segment_720p_00028, playlist_480p.
 * Including the rendition distinguishes ABR switches from duplicate fetches.
 */
export function label(target: MediaTarget): string {
  if (target.kind === 'segment') {
    const seq = target.filename.match(/seg_(\d+)/)?.[1] ?? '0';
    return target.rendition ? `segment_${target.rendition}_${seq}` : `segment_${seq}`;
  }
  if (target.kind === 'playlist') return 'playlist_' + target.rendition;
  return target.kind;
}

function base64(buffer: ArrayBuffer): string {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): ArrayBuffer {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out.buffer;
}
