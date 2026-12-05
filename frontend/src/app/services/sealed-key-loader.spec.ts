import '@angular/compiler';
import Hls from 'hls.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMediaCache, createMediaLoader, label, parseMediaUrl } from './sealed-key-loader';

describe('sealed-key-loader', () => {
  beforeEach(() => {
    clearMediaCache();
  });

  afterEach(() => {
    clearMediaCache();
    vi.restoreAllMocks();
  });

  it('includes the rendition in segment labels so ABR switches are distinct', () => {
    const parsed720 = parseMediaUrl('http://localhost:8080/api/videos/v1/r/720p/seg_00017.ts?t=abc');
    const parsed360 = parseMediaUrl('http://localhost:8080/api/videos/v1/r/360p/seg_00017.ts?t=abc');
    expect(parsed720).not.toBeNull();
    expect(parsed360).not.toBeNull();
    expect(label(parsed720!)).toBe('segment_720p_00017');
    expect(label(parsed360!)).toBe('segment_360p_00017');
  });

  it('cancels in-flight fetch on abort() without calling onSuccess or falling back to GET', async () => {
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Promise((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const LoaderClass = createMediaLoader();
    const loader = new LoaderClass(Hls.DefaultConfig);
    const superLoadSpy = vi.spyOn(Hls.DefaultConfig.loader.prototype, 'load').mockImplementation(() => undefined);

    const onSuccess = vi.fn();
    const onError = vi.fn();
    const onAbort = vi.fn();
    const onTimeout = vi.fn();

    loader.load(
      { url: 'http://localhost:8080/api/videos/v1/r/720p/seg_00017.ts?t=tok', responseType: 'arraybuffer' } as never,
      {} as never,
      { onSuccess, onError, onAbort, onTimeout },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('/api/videos/media/segment_720p_00017');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toEqual({ 'Content-Type': 'text/plain' });
    expect(capturedSignal?.aborted).toBe(false);

    loader.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(capturedSignal?.aborted).toBe(true);
    expect(loader.stats.aborted).toBe(true);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(superLoadSpy).not.toHaveBeenCalled();
  });

  it('streams chunks, records TTFB before end, and resolves with reassembled bytes', async () => {
    const chunk1 = new Uint8Array([1, 2, 3]);
    const chunk2 = new Uint8Array([4, 5, 6, 7]);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk1);
        controller.enqueue(chunk2);
        controller.close();
      },
    });

    const response = new Response(stream, {
      status: 200,
      headers: { 'Content-Length': '7' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const LoaderClass = createMediaLoader();
    const loader = new LoaderClass(Hls.DefaultConfig);

    const onSuccess = vi.fn();
    const onProgress = vi.fn();

    loader.load(
      { url: 'http://localhost:8080/api/videos/v1/r/480p/seg_00016.ts?t=tok', responseType: 'arraybuffer' } as never,
      {} as never,
      { onSuccess, onError: vi.fn(), onTimeout: vi.fn(), onProgress },
    );

    await vi.waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });

    const [res, stats] = onSuccess.mock.calls[0];
    expect(new Uint8Array(res.data as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
    expect(stats.loaded).toBe(7);
    expect(stats.total).toBe(7);
    expect(stats.loading.first).toBeGreaterThanOrEqual(stats.loading.start);
    expect(stats.loading.end).toBeGreaterThanOrEqual(stats.loading.first);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it('serves repeated segment requests from in-memory LRU cache without duplicate network calls', async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(new Uint8Array([10, 20, 30, 40]), { status: 200 })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const LoaderClass = createMediaLoader();
    const url = 'http://localhost:8080/api/videos/v1/r/360p/seg_00003.ts?t=tok';

    const firstDone = vi.fn();
    new LoaderClass(Hls.DefaultConfig).load(
      { url, responseType: 'arraybuffer' } as never,
      {} as never,
      { onSuccess: firstDone, onError: vi.fn(), onTimeout: vi.fn() },
    );
    await vi.waitFor(() => expect(firstDone).toHaveBeenCalledTimes(1));

    const secondDone = vi.fn();
    new LoaderClass(Hls.DefaultConfig).load(
      { url, responseType: 'arraybuffer' } as never,
      {} as never,
      { onSuccess: secondDone, onError: vi.fn(), onTimeout: vi.fn() },
    );
    await vi.waitFor(() => expect(secondDone).toHaveBeenCalledTimes(1));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstBuf = firstDone.mock.calls[0][0].data as ArrayBuffer;
    const secondBuf = secondDone.mock.calls[0][0].data as ArrayBuffer;
    expect(firstBuf).not.toBe(secondBuf); // isolated slice so WebWorker transfers cannot detach cache
    expect(new Uint8Array(secondBuf)).toEqual(new Uint8Array([10, 20, 30, 40]));
  });
});
