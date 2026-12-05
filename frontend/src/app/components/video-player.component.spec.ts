// @vitest-environment jsdom
import '@angular/compiler';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BrowserTestingModule, platformBrowserTesting } from '@angular/platform-browser/testing';
import { of } from 'rxjs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoPlayerComponent } from './video-player.component';
import { PlaybackProgressService } from '../services/playback-progress.service';
import { PlayerPreferencesService } from '../services/player-preferences.service';
import { PlayerHostService } from '../services/player-host.service';
import { FeatureService } from '../services/feature.service';
import { VideoCard, VideoService } from '../services/video.service';

const MOCK_CARD: VideoCard = {
  video: {
    id: 'vid-1',
    title: 'AGM Recording',
    description: 'Annual board meeting',
    originalFilename: 'agm.mp4',
    status: 'READY',
    deliveryMode: 'HLS',
    storageMode: 'FILESYSTEM',
    progressPercent: 100,
    errorMessage: null,
    durationSeconds: 1000,
    sizeBytes: 10_000_000,
    width: 1280,
    height: 720,
    frameRate: 25,
    segmentSeconds: 6,
    totalSegments: 167,
    hasAudio: true,
    hasPoster: false,
    hasTranscript: true,
    sprite: null,
    renditions: [
      {
        name: '720p',
        width: 1280,
        height: 720,
        videoBitrateKbps: 2500,
        audioBitrateKbps: 128,
        playlistPath: 'r/720p/index.m3u8',
        segmentCount: 167,
        totalBytes: 8_000_000,
      },
    ],
    uploadedBy: 'admin',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  },
  ticket: 'tok',
  ticketExpiresInSeconds: 3600,
  streamUrl: 'http://localhost:8080/api/videos/vid-1/master.m3u8?t=tok',
  posterUrl: null,
  spriteUrl: null,
  transcriptUrl: 'http://localhost:8080/api/videos/vid-1/transcript.vtt?t=tok',
  adaptive: true,
  engagement: null,
  chapters: [
    { id: 'c1', ordinal: 1, title: 'Opening Remarks', startSeconds: 0 },
    { id: 'c2', ordinal: 2, title: 'Dividend Vote', startSeconds: 500 },
  ],
};

describe('VideoPlayerComponent (YouTube UI & Seeking)', () => {
  let fixture: ComponentFixture<VideoPlayerComponent>;
  let component: VideoPlayerComponent;
  let hostStub: {
    theater: ReturnType<typeof signal<boolean>>;
    autoplayNext: ReturnType<typeof signal<boolean>>;
    upNext: ReturnType<typeof signal<VideoCard | null>>;
    playNext: ReturnType<typeof vi.fn>;
  };

  beforeAll(() => {
    try {
      TestBed.initTestEnvironment(BrowserTestingModule, platformBrowserTesting());
    } catch {
      // Already initialized by another spec
    }
  });

  beforeEach(async () => {
    hostStub = {
      theater: signal(false),
      autoplayNext: signal(false),
      upNext: signal<VideoCard | null>({ ...MOCK_CARD, video: { ...MOCK_CARD.video, id: 'vid-2', title: 'Next Meeting' } }),
      playNext: vi.fn(),
    };

    await TestBed.configureTestingModule({
      imports: [VideoPlayerComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: PlaybackProgressService,
          useValue: { resumeAt: () => null, save: vi.fn(), clear: vi.fn() },
        },
        {
          provide: PlayerPreferencesService,
          useValue: { load: () => ({ volume: 0.8, muted: false, speed: 1, captions: false }), save: vi.fn() },
        },
        { provide: PlayerHostService, useValue: hostStub },
        { provide: FeatureService, useValue: { enabled: () => false } },
        {
          provide: VideoService,
          useValue: {
            transcript: () => of([{ startSeconds: 10, endSeconds: 20, text: 'Hello shareholders' }]),
            segmentAt: () => of(null),
            reportProgress: () => of({}),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(VideoPlayerComponent);
    fixture.componentRef.setInput('card', MOCK_CARD);
    fixture.detectChanges();
    component = fixture.componentInstance;
    component.duration.set(1000);
  });

  afterEach(() => {
    vi.useRealTimers();
    fixture?.destroy();
    TestBed.resetTestingModule();
  });

  it('defers video.currentTime mutation until pointerup when dragging the scrubber', () => {
    const scrubEl = fixture.nativeElement.querySelector('.scrub') as HTMLElement;
    const videoEl = fixture.nativeElement.querySelector('video') as HTMLVideoElement;
    vi.spyOn(scrubEl, 'getBoundingClientRect').mockReturnValue({
      left: 0, width: 1000, top: 0, right: 1000, bottom: 20, height: 20, x: 0, y: 0, toJSON: () => ({}),
    });
    videoEl.currentTime = 50;
    component.currentTime.set(50);

    const makePointer = (type: string, clientX: number) =>
      Object.assign(new Event(type, { bubbles: true }), { pointerId: 1, clientX, button: 0 }) as unknown as PointerEvent;

    component.startScrub(makePointer('pointerdown', 200));
    expect(component.scrubTime()).toBe(200);
    expect(component.displayTime()).toBe(200);
    expect(videoEl.currentTime).toBe(50);

    scrubEl.dispatchEvent(makePointer('pointermove', 600));
    expect(component.scrubTime()).toBe(600);
    expect(component.displayTime()).toBe(600);
    expect(videoEl.currentTime).toBe(50);

    scrubEl.dispatchEvent(makePointer('pointerup', 600));
    expect(component.scrubTime()).toBeNull();
    expect(videoEl.currentTime).toBe(600);
  });

  it('supports YouTube keyboard shortcuts (J/L, arrows, M, C, T, < / >, 0-9, Shift+N)', () => {
    const videoEl = fixture.nativeElement.querySelector('video') as HTMLVideoElement;
    videoEl.currentTime = 100;

    const sendKey = (key: string, shiftKey = false) =>
      component.onKeydown(new KeyboardEvent('keydown', { key, shiftKey }));

    sendKey('l');
    expect(videoEl.currentTime).toBe(110);
    expect(component.seekFeedback()).toEqual({ side: 'right', seconds: 10 });

    sendKey('l');
    expect(videoEl.currentTime).toBe(120);
    expect(component.seekFeedback()).toEqual({ side: 'right', seconds: 20 });

    sendKey('j');
    expect(videoEl.currentTime).toBe(110);
    expect(component.seekFeedback()).toEqual({ side: 'left', seconds: 10 });

    sendKey('5');
    expect(videoEl.currentTime).toBe(500);

    sendKey('Home');
    expect(videoEl.currentTime).toBe(0);

    sendKey('End');
    expect(videoEl.currentTime).toBe(1000);

    sendKey('m');
    expect(videoEl.muted).toBe(true);

    sendKey('c');
    expect(component.captionsOn()).toBe(true);

    sendKey('>');
    expect(component.speed()).toBe(1.25);

    sendKey('<');
    expect(component.speed()).toBe(1);

    sendKey('t');
    expect(hostStub.theater()).toBe(true);

    sendKey('N', true);
    expect(hostStub.playNext).toHaveBeenCalledTimes(1);
  });

  it('accumulates double-tap seek ripples and activates hold-to-2x speed', () => {
    vi.useFakeTimers();
    const shellEl = fixture.nativeElement.querySelector('.player') as HTMLElement;
    const videoEl = fixture.nativeElement.querySelector('video') as HTMLVideoElement;
    vi.spyOn(shellEl, 'getBoundingClientRect').mockReturnValue({
      left: 0, width: 1000, top: 0, right: 1000, bottom: 562, height: 562, x: 0, y: 0, toJSON: () => ({}),
    });

    videoEl.currentTime = 100;
    const rightTap = () =>
      Object.assign(new Event('pointerup'), { clientX: 850, button: 0 }) as unknown as PointerEvent;

    // Double-tap right side -> +10s
    component.onVideoPointerUp(rightTap());
    vi.advanceTimersByTime(100);
    component.onVideoPointerUp(rightTap());
    expect(videoEl.currentTime).toBe(110);
    expect(component.seekFeedback()).toEqual({ side: 'right', seconds: 10 });

    // Third rapid tap -> +20s total
    vi.advanceTimersByTime(120);
    component.onVideoPointerUp(rightTap());
    expect(videoEl.currentTime).toBe(120);
    expect(component.seekFeedback()).toEqual({ side: 'right', seconds: 20 });

    // Hold-to-2x speed while playing
    component.playing.set(true);
    component.onVideoPointerDown(
      Object.assign(new Event('pointerdown'), { clientX: 500, button: 0 }) as unknown as PointerEvent,
    );
    vi.advanceTimersByTime(420);
    expect(component.holdSpeedActive()).toBe(true);
    expect(videoEl.playbackRate).toBe(2);

    component.onVideoPointerUp(
      Object.assign(new Event('pointerup'), { clientX: 500, button: 0 }) as unknown as PointerEvent,
    );
    expect(component.holdSpeedActive()).toBe(false);
    expect(videoEl.playbackRate).toBe(1);
  });

  it('opens YouTube settings gear menu and switches between sub-views', () => {
    component.toggleSettings();
    expect(component.settingsOpen()).toBe(true);
    expect(component.settingsView()).toBe('main');

    component.settingsView.set('speed');
    component.setSpeed(1.5);
    expect(component.speed()).toBe(1.5);
    expect(component.settingsOpen()).toBe(false);
    expect(component.settingsView()).toBe('main');

    component.toggleLoop();
    expect(component.loopEnabled()).toBe(true);
  });

  it('supports YouTube fine scrubbing when dragging pointer upward without mutating currentTime early', () => {
    const scrubEl = fixture.nativeElement.querySelector('.scrub') as HTMLElement;
    const videoEl = fixture.nativeElement.querySelector('video') as HTMLVideoElement;
    vi.spyOn(scrubEl, 'getBoundingClientRect').mockReturnValue({
      left: 0, width: 1000, top: 200, right: 1000, bottom: 220, height: 20, x: 0, y: 200, toJSON: () => ({}),
    });
    videoEl.currentTime = 50;
    component.currentTime.set(50);

    const makePointer = (type: string, clientX: number, clientY: number) =>
      Object.assign(new Event(type, { bubbles: true }), {
        pointerId: 1, clientX, clientY, button: 0,
      }) as unknown as PointerEvent;

    component.startScrub(makePointer('pointerdown', 400, 210));
    expect(component.scrubTime()).toBe(400);
    expect(component.fineScrubbing()).toBe(false);

    // Pull pointer 60px upward -> enters fine-scrubbing (0.25x sensitivity from anchor)
    document.dispatchEvent(makePointer('pointermove', 400, 150));
    expect(component.fineScrubbing()).toBe(true);

    // Drag +200px horizontally while in fine mode -> +50s (200/1000 * 1000 * 0.25) instead of +200s
    document.dispatchEvent(makePointer('pointermove', 600, 150));
    expect(component.scrubTime()).toBe(450);
    expect(videoEl.currentTime).toBe(50);

    // Release commits the exact fine-scrubbed timestamp
    document.dispatchEvent(makePointer('pointerup', 600, 150));
    expect(component.scrubTime()).toBeNull();
    expect(component.fineScrubbing()).toBe(false);
    expect(videoEl.currentTime).toBe(450);
  });

  it('supports chapter jumping, screen lock, shortcuts modal, and floating replay state', () => {
    const videoEl = fixture.nativeElement.querySelector('video') as HTMLVideoElement;
    videoEl.currentTime = 10;
    component.currentTime.set(10);

    // Ctrl + ArrowRight jumps to next chapter (Dividend Vote at 500s)
    component.onKeydown(new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true }));
    expect(videoEl.currentTime).toBe(500);
    expect(component.bezelToast()).toBe('Dividend Vote');

    // Ctrl + ArrowLeft at 502s (<= 3s into chapter) goes back to Opening Remarks (0s)
    videoEl.currentTime = 502;
    component.currentTime.set(502);
    component.onKeydown(new KeyboardEvent('keydown', { key: 'ArrowLeft', ctrlKey: true }));
    expect(videoEl.currentTime).toBe(0);

    // '?' opens keyboard shortcuts modal; Escape closes it
    component.onKeydown(new KeyboardEvent('keydown', { key: '?' }));
    expect(component.shortcutsOpen()).toBe(true);
    component.onKeydown(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(component.shortcutsOpen()).toBe(false);

    // Screen lock suppresses seek shortcuts until unlocked
    component.toggleScreenLock();
    expect(component.screenLocked()).toBe(true);
    component.onKeydown(new KeyboardEvent('keydown', { key: 'l' }));
    expect(videoEl.currentTime).toBe(0);
    component.toggleScreenLock();
    expect(component.screenLocked()).toBe(false);
  });
});
