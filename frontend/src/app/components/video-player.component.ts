import {
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import Hls, { ErrorData, Events, Level } from 'hls.js';
import { createMediaLoader } from '../services/sealed-key-loader';
import { PlaybackProgressService } from '../services/playback-progress.service';
import { PlayerPreferencesService } from '../services/player-preferences.service';
import { PlayerHostService } from '../services/player-host.service';
import { FeatureService } from '../services/feature.service';
import {
  SegmentLocation,
  TranscriptCue,
  VideoCard,
  VideoService,
  humanBytes,
  timecode,
} from '../services/video.service';

/** One entry in the quality menu. `levelIndex` is -1 for Auto. */
interface QualityOption {
  levelIndex: number;
  label: string;
  detail: string;
  hd: boolean;
}

type SettingsView = 'main' | 'speed' | 'quality';

type BezelIcon =
  | 'play'
  | 'pause'
  | 'replay'
  | 'vol-high'
  | 'vol-low'
  | 'vol-mute'
  | 'speed'
  | 'cc'
  | 'loop'
  | 'frame-back'
  | 'frame-fwd';

interface CenterBezel {
  kind: BezelIcon;
  label?: string;
}

/**
 * The video player: adaptive HLS playback with YouTube-style UI, deferred scrubbing,
 * double-tap seek ripples, hold-to-2× speed, segmented chapters, and full keyboard shortcuts.
 *
 * <h2>Why hls.js and not just `<video src="…m3u8">`</h2>
 * Only Safari plays HLS natively. Everywhere else hls.js does the work in JavaScript: it reads the
 * master playlist, picks a rung from the measured bandwidth, fetches segments through
 * `fetch`/XHR, and feeds them to the browser through Media Source Extensions.
 *
 * <h2>Deferred scrubbing (why dragging never floods the network)</h2>
 * Dragging the progress bar updates `scrubTime` visually at 60 fps and only assigns
 * `element.currentTime` once on `pointerup`, so scrubbing across an hour-long recording fetches
 * only the final target segment instead of aborting/restarting segments on every pixel.
 *
 * <h2>Zoneless change detection</h2>
 * Every piece of UI state is a signal written from media/pointer listeners so Angular updates the
 * DOM without zone.js.
 */
@Component({
  selector: 'app-video-player',
  standalone: true,
  template: `
    <div
      class="player"
      #shell
      [class.controls-hidden]="!controlsVisible()"
      [class.fullscreen]="isFullscreen()"
      [class.theater]="theater()"
      [class.scrubbing]="isScrubbing()"
      tabindex="0"
      (keydown)="onKeydown($event)"
      (mousemove)="wakeControls()"
      (mouseleave)="onMouseLeave()"
      (touchstart)="wakeControls()"
      (contextmenu)="onContextMenu($event)"
      (click)="closeContextMenu()"
    >
      <video
        #media
        [poster]="card().posterUrl ?? ''"
        [style.transform]="videoTransform()"
        playsinline
        preload="metadata"
        (pointerdown)="onVideoPointerDown($event)"
        (pointerup)="onVideoPointerUp($event)"
        (pointercancel)="cancelHoldSpeed()"
        (pointerleave)="cancelHoldSpeed()"
      ></video>

      <!-- Double-tap / J-L / Arrow seek ripple overlays (left & right) with animated SVG chevrons. -->
      @if (seekFeedback(); as fb) {
        <div
          class="seek-ripple"
          [class.left]="fb.side === 'left'"
          [class.right]="fb.side === 'right'"
          aria-hidden="true"
        >
          <div class="seek-chevrons" [class.reverse]="fb.side === 'left'">
            @if (fb.side === 'left') {
              <svg class="chev c3" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M15.5 5 8.5 12l7 7V5z" />
              </svg>
              <svg class="chev c2" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M15.5 5 8.5 12l7 7V5z" />
              </svg>
              <svg class="chev c1" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M15.5 5 8.5 12l7 7V5z" />
              </svg>
            } @else {
              <svg class="chev c1" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M8.5 5v14l7-7-7-7z" />
              </svg>
              <svg class="chev c2" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M8.5 5v14l7-7-7-7z" />
              </svg>
              <svg class="chev c3" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M8.5 5v14l7-7-7-7z" />
              </svg>
            }
          </div>
          <span class="seek-label">{{ fb.seconds }} seconds</span>
        </div>
      }

      <!-- Top-center hold-to-2x / fine-scrubbing / keyboard feedback pill. -->
      @if (holdSpeedActive()) {
        <div class="top-pill" aria-live="polite">
          <span>2× speed</span>
          <span class="pill-arrows">››</span>
        </div>
      } @else if (isScrubbing()) {
        <div class="top-pill" aria-live="polite">
          @if (fineScrubbing()) {
            <span>Fine scrubbing · 0.25×</span>
          } @else {
            <span>Pull up for fine scrubbing</span>
          }
        </div>
      } @else if (bezelToast(); as toast) {
        <div class="top-pill" aria-live="polite">{{ toast }}</div>
      }

      <!-- Top floating HUD: video title + floating quick-action icons (share, lock, shortcuts). -->
      @if (!fatalError() && !screenLocked()) {
        <div class="top-chrome" (click)="$event.stopPropagation()">
          <div class="yt-top-title" [title]="card().video.title">{{ card().video.title }}</div>
          <div class="top-actions">
            <button
              class="icon top-fab"
              type="button"
              (click)="copyShareUrl(true)"
              aria-label="Copy link at current time"
              data-tip="Share link at current time"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92-1.31-2.92-2.92-2.92z" />
              </svg>
            </button>
            <button
              class="icon top-fab"
              type="button"
              (click)="toggleScreenLock()"
              aria-label="Lock screen"
              data-tip="Lock screen"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M12 17a2 2 0 0 0 2-2c0-1.1-.9-2-2-2s-2 .9-2 2 .9 2 2 2zm6-9h-1V6a5 5 0 0 0-10 0v2H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2zM9 6a3 3 0 0 1 6 0v2H9V6zm9 14H6V10h12v10z" />
              </svg>
            </button>
            <button
              class="icon top-fab tip-right"
              type="button"
              (click)="toggleShortcuts()"
              aria-label="Keyboard shortcuts (?)"
              data-tip="Keyboard shortcuts (?)"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M11 18h2v-2h-2v2zm1-16C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8zm0-14a4 4 0 0 0-4 4h2a2 2 0 1 1 2 2c-1.1 0-2 .9-2 2v1h2v-1a4 4 0 0 0 0-8z" />
              </svg>
            </button>
          </div>
        </div>
      }

      @if (screenLocked()) {
        <button
          class="lock-pill"
          type="button"
          (click)="toggleScreenLock(); $event.stopPropagation()"
          aria-label="Unlock player controls"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
            <path d="M18 8h-1V6a5 5 0 0 0-9.9-1h2.05A3 3 0 0 1 15 6v2H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2zm0 12H6V10h12v10z" />
          </svg>
          <span>Screen locked · Tap to unlock</span>
        </button>
      }

      <!-- Center animated YouTube bezel flash (play, pause, replay, mute, volume, speed, cc, loop, frame). -->
      @if (centerFlash(); as flash) {
        <div class="center-flash" [class.with-label]="!!flash.label" aria-hidden="true">
          @switch (flash.kind) {
            @case ('play') {
              <svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor">
                <path d="M8 5v14l11-7z" />
              </svg>
            }
            @case ('pause') {
              <svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor">
                <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
              </svg>
            }
            @case ('replay') {
              <svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor">
                <path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z" />
              </svg>
            }
            @case ('vol-mute') {
              <svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor">
                <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z" />
              </svg>
            }
            @case ('vol-low') {
              <svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor">
                <path d="M18.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z" />
              </svg>
            }
            @case ('vol-high') {
              <svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor">
                <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
              </svg>
            }
            @case ('speed') {
              <svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor">
                <path d="m4 18 8.5-6L4 6v12zm9-12v12l8.5-6L13 6z" />
              </svg>
            }
            @case ('cc') {
              <svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor">
                <path d="M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1c0 .55-.45 1-1 1H7c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1c0 .55-.45 1-1 1h-3c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1z" />
              </svg>
            }
            @case ('loop') {
              <svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor">
                <path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z" />
              </svg>
            }
            @case ('frame-back') {
              <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor">
                <path d="M6 6h2v12H6zm3.5 6 8.5 6V6z" />
              </svg>
            }
            @case ('frame-fwd') {
              <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor">
                <path d="m6 18 8.5-6L6 6v12zM16 6v12h2V6h-2z" />
              </svg>
            }
          }
          @if (flash.label) {
            <span class="center-flash-label">{{ flash.label }}</span>
          }
        </div>
      }

      <!-- Floating center transport icons (skip -10s, play/pause/replay, skip +10s). -->
      @if (!fatalError() && !isScrubbing() && !screenLocked() && (!playing() || hasEnded())) {
        <div class="center-transport" (click)="$event.stopPropagation()">
          <button
            class="float-skip"
            type="button"
            (click)="skip(-10, true)"
            aria-label="Rewind 10 seconds"
            title="Rewind 10 seconds (j)"
          >
            <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor">
              <path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z" />
            </svg>
            <span>10</span>
          </button>

          @if (hasEnded()) {
            <button class="yt-big-replay" type="button" (click)="replay()" aria-label="Replay">
              <svg viewBox="0 0 24 24" width="34" height="34" fill="currentColor" aria-hidden="true">
                <path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z" />
              </svg>
            </button>
          } @else {
            <button class="yt-big-play" type="button" (click)="togglePlay()" aria-label="Play">
              <svg viewBox="0 0 68 48" width="68" height="48" aria-hidden="true">
                <path
                  class="yt-big-play-bg"
                  d="M66.52 7.74c-.78-2.93-2.49-5.41-5.42-6.19C55.79.13 34 0 34 0S12.21.13 6.9 1.55c-2.93.78-4.63 3.26-5.42 6.19C.06 13.05 0 24 0 24s.06 10.95 1.48 16.26c.78 2.93 2.49 5.41 5.42 6.19C12.21 47.87 34 48 34 48s21.79-.13 27.1-1.55c2.93-.78 4.64-3.26 5.42-6.19C67.94 34.95 68 24 68 24s-.06-10.95-1.48-16.26z"
                />
                <path d="M45 24L27 14v20" fill="#fff" />
              </svg>
            </button>
          }

          <button
            class="float-skip"
            type="button"
            (click)="skip(10, true)"
            aria-label="Forward 10 seconds"
            title="Forward 10 seconds (l)"
          >
            <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor">
              <path d="m12 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z" />
            </svg>
            <span>10</span>
          </button>
        </div>
      }
      @if (buffering() && playing()) {
        <div class="spinner" aria-label="Buffering"></div>
      }

      @if (fatalError()) {
        <div class="fatal">
          <div class="fatal-title">Playback failed</div>
          <p>{{ fatalError() }}</p>
          <button type="button" (click)="retry()">Retry</button>
        </div>
      }

      <!-- Resume notice -->
      @if (resumedFrom() !== null) {
        <div class="resume-note">
          <span class="resume-main">Resumed from {{ timecode(resumedFrom()!) }}</span>
          @if (resumeLocation(); as at) {
            <span class="resume-detail">
              segment {{ at.segment.seq }} of {{ at.segmentCount }} ·
              {{ at.rendition }} · {{ bytes(at.byteOffset) }} into
              {{ bytes(at.renditionBytes) }}
            </span>
          }
          <button class="resume-action" type="button" (click)="startOver()">Start over</button>
          <button class="icon" type="button" (click)="dismissResumeNotice()" aria-label="Dismiss">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
              <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
            </svg>
          </button>
        </div>
      }

      <!-- Captions -->
      @if (captionsOn() && activeCue(); as cue) {
        <div class="caption"><span>{{ cue.text }}</span></div>
      }

      <!-- Chapter drawer -->
      @if (chaptersOpen() && chapterSpans().length) {
        <div class="chapters" (click)="$event.stopPropagation()">
          <div class="chapters-head">
            <strong>Chapters</strong>
            <button
              class="icon"
              type="button"
              (click)="chaptersOpen.set(false)"
              aria-label="Close chapters"
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
              </svg>
            </button>
          </div>
          <ol>
            @for (chapter of chapterSpans(); track chapter.id) {
              <li>
                <button
                  type="button"
                  class="chapter-row"
                  [class.current]="activeChapter()?.id === chapter.id"
                  (click)="jumpToChapter(chapter.startSeconds)"
                  [attr.aria-current]="activeChapter()?.id === chapter.id ? 'true' : null"
                >
                  <span class="chapter-time">{{ timecode(chapter.startSeconds) }}</span>
                  <span class="chapter-title">{{ chapter.title }}</span>
                </button>
              </li>
            }
          </ol>
        </div>
      }

      <!-- Stats for nerds -->
      @if (statsOpen()) {
        <div class="stats" (click)="$event.stopPropagation()">
          <div class="stats-head">
            <strong>Stats for nerds</strong>
            <button class="icon" type="button" (click)="statsOpen.set(false)" aria-label="Close stats">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
              </svg>
            </button>
          </div>
          <dl>
            <dt>Delivery</dt>
            <dd>{{ card().adaptive ? 'HLS · adaptive' : 'progressive · HTTP Range' }}</dd>
            <dt>Playing</dt>
            <dd>{{ activeLevelLabel() }}</dd>
            <dt>Requested</dt>
            <dd>{{ selectedQualityLabel() }}</dd>
            <dt>Bandwidth</dt>
            <dd>{{ bandwidthLabel() }}</dd>
            <dt>Buffer ahead</dt>
            <dd>{{ bufferAhead().toFixed(1) }} s</dd>
            @if (card().adaptive) {
              <dt>Segment</dt>
              <dd>
                #{{ currentSegment() ?? '—' }}
                @if (card().video.totalSegments) {
                  <span class="muted-inline">of {{ segmentsPerRendition() }}</span>
                }
              </dd>
              <dt>Loaded</dt>
              <dd>{{ segmentsLoaded() }} segment(s)</dd>
            }
            <dt>Dropped</dt>
            <dd>{{ droppedFrames() }} frames</dd>
          </dl>
        </div>
      }

      <!-- Right-click YouTube context menu -->
      @if (contextMenu(); as menu) {
        <div
          class="ctx-menu"
          [style.left.px]="menu.x"
          [style.top.px]="menu.y"
          (click)="$event.stopPropagation()"
          role="menu"
        >
          <button type="button" role="menuitem" (click)="toggleLoop(); closeContextMenu()">
            <span>Loop</span>
            <span>{{ loopEnabled() ? '✓' : '' }}</span>
          </button>
          <button type="button" role="menuitem" (click)="copyShareUrl(false)">
            <span>Copy video URL</span>
          </button>
          <button type="button" role="menuitem" (click)="copyShareUrl(true)">
            <span>Copy video URL at current time</span>
          </button>
          @if (pipSupported) {
            <button type="button" role="menuitem" (click)="togglePip(); closeContextMenu()">
              <span>Picture-in-Picture</span>
            </button>
          }
          <button type="button" role="menuitem" (click)="shortcutsOpen.set(true); closeContextMenu()">
            <span>Keyboard shortcuts</span>
            <span>?</span>
          </button>
          <button type="button" role="menuitem" (click)="statsOpen.set(!statsOpen()); closeContextMenu()">
            <span>Stats for nerds</span>
            <span>{{ statsOpen() ? '✓' : '' }}</span>
          </button>
        </div>
      }

      <!-- Keyboard shortcuts overlay (YouTube ? modal) -->
      @if (shortcutsOpen()) {
        <div class="kb-modal" (click)="$event.stopPropagation()" role="dialog" aria-label="Keyboard shortcuts">
          <div class="kb-head">
            <strong>Keyboard shortcuts</strong>
            <button class="icon" type="button" (click)="shortcutsOpen.set(false)" aria-label="Close shortcuts">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
              </svg>
            </button>
          </div>
          <div class="kb-grid">
            <div><kbd>Space</kbd> / <kbd>K</kbd><span>Play / Pause</span></div>
            <div><kbd>J</kbd> / <kbd>L</kbd><span>Seek ±10s</span></div>
            <div><kbd>←</kbd> / <kbd>→</kbd><span>Seek ±5s</span></div>
            <div><kbd>Ctrl</kbd> + <kbd>←</kbd>/<kbd>→</kbd><span>Prev / Next chapter</span></div>
            <div><kbd>0</kbd>–<kbd>9</kbd><span>Jump to 0%–90%</span></div>
            <div><kbd>Home</kbd> / <kbd>End</kbd><span>Start / End</span></div>
            <div><kbd>,</kbd> / <kbd>.</kbd><span>Frame step ±1</span></div>
            <div><kbd>&lt;</kbd> / <kbd>&gt;</kbd><span>Speed − / +</span></div>
            <div><kbd>↑</kbd> / <kbd>↓</kbd><span>Volume ±5%</span></div>
            <div><kbd>M</kbd><span>Mute / Unmute</span></div>
            <div><kbd>C</kbd><span>Captions</span></div>
            <div><kbd>F</kbd> / <kbd>T</kbd> / <kbd>I</kbd><span>Fullscreen / Theater / PiP</span></div>
          </div>
        </div>
      }

      <!-- YouTube Control Bar -->
      @if (!screenLocked()) {
        <div class="controls" (click)="$event.stopPropagation()">
          <!-- Scrubber: chapter segments, hover ghost, buffered track, YouTube red played track, clamped filmstrip preview -->
          <div
            class="scrub"
            #scrub
            tabindex="0"
            role="slider"
            aria-label="Seek"
            [attr.aria-valuemin]="0"
            [attr.aria-valuemax]="duration()"
            [attr.aria-valuenow]="displayTime()"
            [attr.aria-valuetext]="timecode(displayTime()) + ' of ' + timecode(duration())"
            (pointerdown)="startScrub($event)"
            (pointermove)="onScrubHover($event)"
            (pointerleave)="onScrubLeave()"
          >
          <div class="track" [class.has-chapters]="chapterSpans().length > 0">
            @for (range of bufferedRanges(); track range.start) {
              <div
                class="buffered"
                [style.left.%]="range.start"
                [style.width.%]="range.width"
              ></div>
            }
            @if (hoverTime() !== null && hoverPercent() > playedPercent()) {
              <div
                class="hover-ghost"
                [style.left.%]="playedPercent()"
                [style.width.%]="hoverPercent() - playedPercent()"
              ></div>
            }
            <div class="played" [style.width.%]="playedPercent()"></div>

            @for (chapter of chapterSpans(); track chapter.id) {
              @if (chapter.leftPercent > 0) {
                <div class="chapter-divider" [style.left.%]="chapter.leftPercent"></div>
              }
              @if (hoveredChapter()?.id === chapter.id && chapter.widthPercent > 0) {
                <div
                  class="chapter-hover-band"
                  [style.left.%]="chapter.leftPercent"
                  [style.width.%]="chapter.widthPercent"
                ></div>
              }
            }
            <div class="knob" [style.left.%]="playedPercent()"></div>
          </div>

          @if (hoverTime() !== null) {
            <div class="preview" [style.left.%]="previewLeftPercent()">
              @if (spriteStyle(); as sprite) {
                <div
                  class="preview-thumb"
                  [style.background-image]="sprite.image"
                  [style.background-position]="sprite.position"
                  [style.width.px]="sprite.width"
                  [style.height.px]="sprite.height"
                ></div>
              }
              @if (hoveredChapter(); as chapter) {
                <span class="preview-chapter">{{ chapter.title }}</span>
              }
              <span class="preview-time">{{ timecode(hoverTime()!) }}</span>
            </div>
          }
        </div>

          <div class="buttons">
            <!-- Play / Pause / Replay -->
            <button
              class="icon tip-left"
              type="button"
              (click)="hasEnded() ? replay() : togglePlay()"
              [attr.aria-label]="hasEnded() ? 'Replay (k)' : playing() ? 'Pause (k)' : 'Play (k)'"
              [attr.data-tip]="hasEnded() ? 'Replay (k)' : playing() ? 'Pause (k)' : 'Play (k)'"
            >
              @if (hasEnded()) {
                <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
                  <path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z" />
                </svg>
              } @else if (playing()) {
                <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
                  <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
                </svg>
              } @else {
                <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
                  <path d="M8 5v14l11-7z" />
                </svg>
              }
            </button>

            <!-- Next recording (YouTube-style Shift+N when queue has another item) -->
            @if (host.upNext(); as next) {
              <button
                class="icon"
                type="button"
                (click)="playNextRecording()"
                aria-label="Next recording (Shift+N)"
                [attr.data-tip]="'Next: ' + next.video.title + ' (Shift+N)'"
              >
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                  <path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" />
                </svg>
              </button>
            }

            <!-- Volume (hover/focus expands slider just like YouTube) -->
            <div class="volume" [class.open]="volumeActive()">
              <button
                class="icon"
                type="button"
                (click)="toggleMute()"
                [attr.aria-label]="muted() ? 'Unmute (m)' : 'Mute (m)'"
                [attr.data-tip]="muted() ? 'Unmute (m)' : 'Mute (m)'"
              >
              @if (muted() || volume() === 0) {
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                  <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z" />
                </svg>
              } @else if (volume() < 0.5) {
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                  <path d="M18.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z" />
                </svg>
              } @else {
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                  <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
                </svg>
              }
            </button>
            <input
              class="slider"
              type="range"
              min="0"
              max="1"
              step="0.01"
              [value]="muted() ? 0 : volume()"
              (input)="setVolume($event)"
              (pointerdown)="volumeActive.set(true)"
              (pointerup)="volumeActive.set(false)"
              (blur)="volumeActive.set(false)"
              aria-label="Volume"
            />
          </div>

          <span class="time">{{ timecode(displayTime()) }} / {{ timecode(duration()) }}</span>

          <!-- Active chapter chip -->
          @if (activeChapter(); as chapter) {
            <button
              type="button"
              class="now-chapter"
              (click)="chaptersOpen.set(!chaptersOpen())"
              [title]="chapter.title + ' — click to view chapters'"
            >
              <span class="chapter-sep" aria-hidden="true">•</span>
              <span class="chapter-name">{{ chapter.title }}</span>
              <span class="chapter-chev" aria-hidden="true">›</span>
            </button>
          }

          <span class="spacer"></span>

            <!-- Autoplay switch (when a queue exists) -->
            @if (host.upNext()) {
              <button
                class="autoplay-toggle"
                type="button"
                [class.on]="host.autoplayNext()"
                (click)="host.autoplayNext.set(!host.autoplayNext())"
                [attr.aria-pressed]="host.autoplayNext()"
                [attr.data-tip]="host.autoplayNext() ? 'Autoplay is on' : 'Autoplay is off'"
                aria-label="Toggle autoplay"
              >
                <span class="autoplay-track"><span class="autoplay-thumb"></span></span>
              </button>
            }

            <!-- Subtitles / CC (YouTube red underline when active) -->
            @if (cues().length) {
              <button
                class="icon cc-btn"
                type="button"
                [class.cc-on]="captionsOn()"
                (click)="toggleCaptions()"
                [attr.aria-label]="captionsOn() ? 'Hide captions (c)' : 'Show captions (c)'"
                [attr.aria-pressed]="captionsOn()"
                data-tip="Subtitles/closed captions (c)"
              >
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                  <path d="M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1c0 .55-.45 1-1 1H7c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1c0 .55-.45 1-1 1h-3c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1z" />
                </svg>
              </button>
            }

            <!-- Chapters list toggle -->
            @if (chapterSpans().length) {
              <button
                class="icon"
                type="button"
                [class.on]="chaptersOpen()"
                (click)="chaptersOpen.set(!chaptersOpen())"
                [attr.aria-label]="chaptersOpen() ? 'Hide chapters' : 'Show chapters'"
                [attr.aria-pressed]="chaptersOpen()"
                data-tip="Chapters"
              >
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                  <path d="M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z" />
                </svg>
              </button>
            }

            <!-- YouTube Settings Gear Menu (Speed, Quality, Loop, Rotate, Shortcuts, Stats) -->
            <div class="menu-wrap">
              <button
                class="icon gear-btn"
                type="button"
                [class.open]="settingsOpen()"
                (click)="toggleSettings()"
                aria-label="Settings"
                [attr.aria-expanded]="settingsOpen()"
                [attr.data-tip]="settingsOpen() ? '' : 'Settings'"
              >
              <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                <path d="M19.14 12.94c.04-.31.06-.63.06-.94 0-.31-.02-.63-.06-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.31-.07.63-.07.94s.02.63.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z" />
              </svg>
              @if (isActiveHd()) {
                <span class="hd-pip">HD</span>
              }
            </button>

            @if (settingsOpen()) {
              <div class="yt-settings" role="menu">
                @if (settingsView() === 'main') {
                  <button type="button" class="yt-row" (click)="toggleLoop()">
                    <span class="yt-row-label">Loop</span>
                    <span class="yt-row-val">{{ loopEnabled() ? 'On' : 'Off' }}</span>
                  </button>
                  <button type="button" class="yt-row" (click)="settingsView.set('speed')">
                    <span class="yt-row-label">Playback speed</span>
                    <span class="yt-row-val">{{ speed() === 1 ? 'Normal' : speed() + '×' }} ›</span>
                  </button>
                  @if (qualityOptions().length > 1) {
                    <button type="button" class="yt-row" (click)="settingsView.set('quality')">
                      <span class="yt-row-label">Quality</span>
                      <span class="yt-row-val">{{ selectedQualityLabel() }} ›</span>
                    </button>
                  }
                  <button type="button" class="yt-row" (click)="rotate()">
                    <span class="yt-row-label">Rotate video</span>
                    <span class="yt-row-val">{{ rotation() }}°</span>
                  </button>
                  <button type="button" class="yt-row" (click)="shortcutsOpen.set(true); settingsOpen.set(false)">
                    <span class="yt-row-label">Keyboard shortcuts</span>
                    <span class="yt-row-val">?</span>
                  </button>
                  <button type="button" class="yt-row" (click)="statsOpen.set(!statsOpen()); settingsOpen.set(false)">
                    <span class="yt-row-label">Stats for nerds</span>
                    <span class="yt-row-val">{{ statsOpen() ? 'On' : 'Off' }}</span>
                  </button>
                } @else if (settingsView() === 'speed') {
                  <button type="button" class="yt-subhead" (click)="settingsView.set('main')">
                    ‹ Playback speed
                  </button>
                  <div class="yt-custom-speed">
                    <div class="yt-custom-head">
                      <span>Custom</span>
                      <span>{{ speed() }}×</span>
                    </div>
                    <input
                      type="range"
                      min="0.25"
                      max="2"
                      step="0.05"
                      [value]="speed()"
                      (input)="setCustomSpeed($event)"
                      aria-label="Custom playback speed"
                    />
                  </div>
                  @for (option of SPEEDS; track option) {
                    <button
                      type="button"
                      class="yt-opt"
                      [class.on]="speed() === option"
                      (click)="setSpeed(option)"
                    >
                      <span class="yt-check">{{ speed() === option ? '✓' : '' }}</span>
                      <span>{{ option === 1 ? 'Normal' : option + '×' }}</span>
                    </button>
                  }
                } @else if (settingsView() === 'quality') {
                  <button type="button" class="yt-subhead" (click)="settingsView.set('main')">
                    ‹ Quality
                  </button>
                  @for (option of qualityOptions(); track option.levelIndex) {
                    <button
                      type="button"
                      class="yt-opt"
                      [class.on]="selectedLevel() === option.levelIndex"
                      (click)="setLevel(option.levelIndex)"
                    >
                      <span class="yt-check">{{ selectedLevel() === option.levelIndex ? '✓' : '' }}</span>
                      <span>{{ option.label }}</span>
                      @if (option.hd) {
                        <span class="hd-badge">HD</span>
                      }
                      <span class="muted-inline yt-detail">{{ option.detail }}</span>
                    </button>
                  }
                }
              </div>
            }
          </div>

          <!-- Picture-in-Picture / Miniplayer -->
          @if (pipSupported) {
            <button
              class="icon"
              type="button"
              (click)="togglePip()"
              aria-label="Picture in picture (p / i)"
              data-tip="Miniplayer (i)"
            >
              <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                <path d="M19 11h-8v6h8v-6zm4 8V4.98C23 3.88 22.1 3 21 3H3c-1.1 0-2 .88-2 1.98V19c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2zm-2 .02H3V4.97h18v14.05z" />
              </svg>
            </button>
          }

          <!-- Theater mode -->
          @if (!isFullscreen()) {
            <button
              class="icon"
              type="button"
              [class.on]="theater()"
              (click)="toggleTheater()"
              [attr.aria-label]="theater() ? 'Default view (t)' : 'Theater mode (t)'"
              [attr.aria-pressed]="theater()"
              [attr.data-tip]="theater() ? 'Default view (t)' : 'Theater mode (t)'"
            >
              <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                @if (theater()) {
                  <path d="M19 7H5v10h14V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z" />
                } @else {
                  <path d="M19 6H5c-1.1 0-2 .9-2 2v8c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 10H5V8h14v8z" />
                }
              </svg>
            </button>
          }

          <!-- Fullscreen -->
          <button
            class="icon tip-right"
            type="button"
            (click)="toggleFullscreen()"
            [attr.aria-label]="isFullscreen() ? 'Exit fullscreen (f)' : 'Fullscreen (f)'"
            [attr.data-tip]="isFullscreen() ? 'Exit fullscreen (f)' : 'Fullscreen (f)'"
          >
            @if (isFullscreen()) {
              <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                <path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z" />
              </svg>
            } @else {
              <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                <path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" />
              </svg>
            }
          </button>
        </div>
        </div>
      }
    </div>

    <p class="shortcuts muted">
      <strong>Keys:</strong> Space / K play/pause · ←/→ 5s · J/L 10s · Ctrl+←/→ chapter · ↑/↓ volume · M mute
      · C captions · &lt;/&gt; speed · F fullscreen · T theater · P/I PiP · Shift+N next · 0–9 jump to % · ,/. frame · hold 2× · ? help
    </p>
  `,
  styles: [
    `
      .player {
        position: relative;
        background: #000;
        border-radius: 12px;
        overflow: hidden;
        outline: none;
        aspect-ratio: 16 / 9;
        width: 100%;
        user-select: none;
      }
      .player:focus-visible {
        box-shadow: 0 0 0 2px var(--accent);
      }
      .player.fullscreen,
      .player.theater {
        border-radius: 0;
        aspect-ratio: auto;
        height: 100%;
      }
      video {
        width: 100%;
        height: 100%;
        display: block;
        background: #000;
        object-fit: contain;
      }

      /* ---- YouTube top floating HUD & quick-action icons ---- */
      .top-chrome {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 10px 12px 26px;
        background: linear-gradient(rgba(0, 0, 0, 0.72), transparent);
        transition: opacity 0.2s ease;
        z-index: 4;
        pointer-events: none;
      }
      .top-chrome > * {
        pointer-events: auto;
      }
      .controls-hidden .top-chrome {
        opacity: 0;
        pointer-events: none;
      }
      .controls-hidden .top-chrome > * {
        pointer-events: none;
      }
      .yt-top-title {
        color: #f1f1f1;
        font-size: 14px;
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        text-shadow: 0 1px 4px rgba(0, 0, 0, 0.85);
      }
      .top-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .top-fab {
        width: 34px;
        height: 34px;
        border-radius: 50%;
        background: rgba(15, 15, 15, 0.45);
        backdrop-filter: blur(4px);
      }
      .top-fab:hover {
        background: rgba(255, 255, 255, 0.2);
      }
      .lock-pill {
        position: absolute;
        bottom: 18px;
        left: 50%;
        transform: translateX(-50%);
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 7px 14px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.25);
        background: rgba(15, 15, 15, 0.82);
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        z-index: 9;
      }
      .lock-pill:hover {
        background: rgba(255, 255, 255, 0.2);
      }

      /* ---- YouTube big red play / replay + center floating skip transport ---- */
      .center-transport {
        position: absolute;
        inset: 0;
        margin: auto;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 28px;
        pointer-events: none;
        z-index: 3;
      }
      .center-transport > button {
        pointer-events: auto;
      }
      .float-skip {
        position: relative;
        width: 44px;
        height: 44px;
        border-radius: 50%;
        border: none;
        background: rgba(15, 15, 15, 0.56);
        color: #fff;
        display: grid;
        place-items: center;
        cursor: pointer;
        opacity: 0.85;
        transition: transform 0.14s ease, opacity 0.14s ease, background 0.14s ease;
      }
      .float-skip span {
        position: absolute;
        font-size: 9px;
        font-weight: 800;
        margin-top: 2px;
      }
      .float-skip:hover {
        opacity: 1;
        background: rgba(15, 15, 15, 0.82);
        transform: scale(1.08);
      }
      .yt-big-replay {
        width: 64px;
        height: 64px;
        border-radius: 50%;
        border: none;
        background: rgba(15, 15, 15, 0.78);
        color: #fff;
        display: grid;
        place-items: center;
        cursor: pointer;
        transition: transform 0.12s ease, background 0.12s ease;
      }
      .yt-big-replay:hover {
        background: #ff0033;
        transform: scale(1.06);
      }
      .yt-big-play {
        width: 68px;
        height: 48px;
        border: none;
        background: none;
        padding: 0;
        cursor: pointer;
        opacity: 0.92;
        transition: transform 0.12s ease, opacity 0.12s ease;
      }
      .yt-big-play:hover {
        opacity: 1;
        transform: scale(1.06);
      }
      .yt-big-play-bg {
        fill: #212121cc;
        transition: fill 0.12s ease;
      }
      .yt-big-play:hover .yt-big-play-bg {
        fill: #ff0033;
      }

      .center-flash {
        position: absolute;
        inset: 0;
        margin: auto;
        width: 60px;
        height: 60px;
        border-radius: 50%;
        background: rgba(0, 0, 0, 0.62);
        color: #fff;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 2px;
        pointer-events: none;
        z-index: 6;
        animation: yt-bezel 0.52s ease-out forwards;
      }
      .center-flash.with-label {
        width: 72px;
        height: 72px;
      }
      .center-flash-label {
        font-size: 11px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
      }
      @keyframes yt-bezel {
        0% {
          opacity: 0.96;
          transform: scale(0.84);
        }
        100% {
          opacity: 0;
          transform: scale(1.32);
        }
      }

      .seek-ripple {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 38%;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 6px;
        background: radial-gradient(circle, rgba(255, 255, 255, 0.24) 0%, rgba(255, 255, 255, 0.08) 65%, transparent 72%);
        color: #fff;
        pointer-events: none;
        z-index: 3;
      }
      .seek-ripple.left {
        left: 0;
        border-top-right-radius: 50% 100%;
        border-bottom-right-radius: 50% 100%;
      }
      .seek-ripple.right {
        right: 0;
        border-top-left-radius: 50% 100%;
        border-bottom-left-radius: 50% 100%;
      }
      .seek-chevrons {
        display: inline-flex;
        align-items: center;
        gap: 2px;
      }
      .seek-chevrons .chev {
        opacity: 0.28;
        animation: yt-chevron 0.6s ease-in-out infinite;
      }
      .seek-chevrons .c2 {
        animation-delay: 0.12s;
      }
      .seek-chevrons .c3 {
        animation-delay: 0.24s;
      }
      @keyframes yt-chevron {
        0%,
        100% {
          opacity: 0.28;
          transform: scale(0.92);
        }
        45% {
          opacity: 1;
          transform: scale(1.08);
        }
      }
      .seek-label {
        font-size: 12px;
        font-weight: 700;
        text-shadow: 0 1px 3px rgba(0, 0, 0, 0.7);
      }

      .top-pill {
        position: absolute;
        top: 14px;
        left: 50%;
        transform: translateX(-50%);
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 6px 14px;
        border-radius: 999px;
        background: rgba(0, 0, 0, 0.72);
        color: #fff;
        font-size: 13px;
        font-weight: 600;
        pointer-events: none;
        z-index: 4;
      }
      .pill-arrows {
        letter-spacing: 1px;
        color: #ff4e45;
      }

      .spinner {
        position: absolute;
        inset: 0;
        margin: auto;
        width: 48px;
        height: 48px;
        border: 3px solid #ffffff33;
        border-top-color: #fff;
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
        pointer-events: none;
      }
      @keyframes spin {
        to {
          transform: rotate(360deg);
        }
      }
      .fatal {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 8px;
        background: #0f172aee;
        text-align: center;
        padding: 20px;
      }
      .fatal-title {
        font-weight: 700;
        color: #fca5a5;
      }
      .fatal p {
        margin: 0;
        font-size: 13px;
        color: var(--muted);
        max-width: 420px;
      }

      /* ---- captions ---- */
      .caption {
        position: absolute;
        bottom: 68px;
        left: 50%;
        transform: translateX(-50%);
        max-width: 84%;
        text-align: center;
        pointer-events: none;
        z-index: 2;
      }
      .caption span {
        display: inline-block;
        padding: 4px 10px;
        border-radius: 4px;
        background: rgba(8, 8, 8, 0.75);
        color: #fff;
        font-size: 17px;
        line-height: 1.35;
      }
      .controls-hidden .caption {
        bottom: 24px;
      }

      /* ---- resume notice ---- */
      .resume-note {
        position: absolute;
        top: 48px;
        left: 10px;
        right: 10px;
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 4px 10px;
        padding: 8px 10px;
        border-radius: 8px;
        background: rgba(15, 15, 15, 0.9);
        border: 1px solid #334155;
        font-size: 13px;
        z-index: 4;
      }
      .resume-main {
        font-weight: 600;
      }
      .resume-detail {
        color: var(--muted);
        font-size: 12px;
        font-variant-numeric: tabular-nums;
      }
      .resume-action {
        margin-left: auto;
        background: none;
        border: none;
        color: #93c5fd;
        cursor: pointer;
        font: inherit;
        padding: 0;
        text-decoration: underline;
      }

      /* ---- chapters + stats ---- */
      .chapters {
        position: absolute;
        top: 10px;
        left: 10px;
        background: rgba(20, 20, 20, 0.94);
        border: 1px solid #ffffff22;
        border-radius: 10px;
        padding: 10px 12px;
        font-size: 12px;
        min-width: 220px;
        max-width: min(360px, calc(100% - 20px));
        max-height: calc(100% - 80px);
        overflow-y: auto;
        z-index: 5;
      }
      .chapters-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 6px;
      }
      .chapters ol {
        list-style: none;
        margin: 0;
        padding: 0;
      }
      .chapter-row {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 10px;
        width: 100%;
        text-align: left;
        background: none;
        border: 0;
        color: inherit;
        font: inherit;
        padding: 6px 8px;
        border-radius: 6px;
        cursor: pointer;
      }
      .chapter-row:hover,
      .chapter-row:focus-visible {
        background: #ffffff1a;
      }
      .chapter-row.current {
        background: #ffffff1f;
        box-shadow: inset 3px 0 0 #ff0033;
      }
      .chapter-time {
        color: #3ea6ff;
        font-variant-numeric: tabular-nums;
      }
      .chapter-row.current .chapter-title {
        font-weight: 600;
      }

      .stats {
        position: absolute;
        top: 12px;
        right: 12px;
        background: rgba(18, 18, 18, 0.9);
        border: 1px solid #ffffff22;
        border-radius: 8px;
        padding: 10px 12px;
        font-size: 12px;
        min-width: 224px;
        max-width: calc(100% - 24px);
        z-index: 5;
      }
      .stats-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 6px;
      }
      .stats dl {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 3px 10px;
        margin: 0;
      }
      .stats dt {
        color: #aaa;
      }
      .stats dd {
        margin: 0;
        text-align: right;
        font-variant-numeric: tabular-nums;
      }

      /* ---- right-click context menu ---- */
      .ctx-menu {
        position: absolute;
        min-width: 215px;
        background: rgba(24, 24, 24, 0.95);
        border: 1px solid #ffffff1f;
        border-radius: 8px;
        padding: 6px 0;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
        z-index: 12;
      }
      .ctx-menu button {
        display: flex;
        justify-content: space-between;
        align-items: center;
        width: 100%;
        padding: 8px 14px;
        border: none;
        background: none;
        color: #f1f1f1;
        font-size: 13px;
        text-align: left;
        cursor: pointer;
      }
      .ctx-menu button:hover {
        background: #ffffff1a;
      }

      /* ---- YouTube control bar & red scrubber ---- */
      .controls {
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        padding: 28px 12px 6px;
        background: linear-gradient(transparent, rgba(0, 0, 0, 0.84));
        transition: opacity 0.2s;
        z-index: 4;
      }
      .controls-hidden .controls {
        opacity: 0;
        pointer-events: none;
      }
      .controls-hidden video {
        cursor: none;
      }

      .scrub {
        padding: 9px 0 6px;
        cursor: pointer;
        position: relative;
        touch-action: none;
      }
      .track {
        position: relative;
        height: 3px;
        background: rgba(255, 255, 255, 0.24);
        transition: height 0.1s ease;
      }
      .scrub:hover .track,
      .player.scrubbing .track {
        height: 5px;
      }
      .buffered,
      .hover-ghost,
      .played {
        position: absolute;
        top: 0;
        bottom: 0;
      }
      .buffered {
        background: rgba(255, 255, 255, 0.42);
      }
      .hover-ghost {
        background: rgba(255, 255, 255, 0.5);
        pointer-events: none;
      }
      .played {
        background: linear-gradient(90deg, #ff0033 0%, #ff0033 calc(100% - 28px), #ff2791 100%);
        left: 0;
      }
      .chapter-divider {
        position: absolute;
        top: -1px;
        bottom: -1px;
        width: 2px;
        margin-left: -1px;
        background: #000;
        pointer-events: none;
        z-index: 2;
      }
      .chapter-hover-band {
        position: absolute;
        top: -2px;
        bottom: -2px;
        background: rgba(255, 255, 255, 0.28);
        pointer-events: none;
      }
      .knob {
        position: absolute;
        top: 50%;
        width: 13px;
        height: 13px;
        margin-left: -6.5px;
        border-radius: 50%;
        background: #ff0033;
        transform: translateY(-50%) scale(0);
        transition: transform 0.1s ease;
        z-index: 3;
      }
      .scrub:hover .knob,
      .player.scrubbing .knob {
        transform: translateY(-50%) scale(1);
      }

      .preview {
        position: absolute;
        bottom: 24px;
        transform: translateX(-50%);
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 4px;
        pointer-events: none;
        z-index: 6;
      }
      .preview-thumb {
        background-repeat: no-repeat;
        border: 2px solid #fff;
        border-radius: 6px;
        max-width: 176px;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.6);
      }
      .preview-chapter {
        max-width: 190px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        text-align: center;
        font-size: 12px;
        font-weight: 600;
        color: #fff;
        text-shadow: 0 1px 4px #000;
      }
      .preview-time {
        background: rgba(15, 15, 15, 0.88);
        color: #fff;
        border-radius: 4px;
        padding: 2px 6px;
        font-size: 12px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
      }

      .buttons {
        display: flex;
        align-items: center;
        gap: 2px;
      }
      .spacer {
        flex: 1;
      }
      .icon {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: none;
        border: none;
        color: #fff;
        cursor: pointer;
        padding: 6px;
        border-radius: 6px;
        width: auto;
        opacity: 0.92;
      }
      .icon:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.14);
      }
      /* YouTube floating hover tooltip pills above bottom-bar & top-bar icons */
      [data-tip]:not([data-tip='']):hover::before,
      [data-tip]:not([data-tip='']):focus-visible::before {
        content: attr(data-tip);
        position: absolute;
        bottom: calc(100% + 10px);
        left: 50%;
        transform: translateX(-50%);
        padding: 4px 8px;
        border-radius: 4px;
        background: rgba(20, 20, 20, 0.92);
        color: #fff;
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
        pointer-events: none;
        z-index: 15;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
      }
      .top-fab[data-tip]:not([data-tip='']):hover::before,
      .top-fab[data-tip]:not([data-tip='']):focus-visible::before {
        bottom: auto;
        top: calc(100% + 8px);
      }
      .tip-left[data-tip]:not([data-tip='']):hover::before,
      .tip-left[data-tip]:not([data-tip='']):focus-visible::before {
        left: 0;
        transform: none;
      }
      .tip-right[data-tip]:not([data-tip='']):hover::before,
      .tip-right[data-tip]:not([data-tip='']):focus-visible::before {
        left: auto;
        right: 0;
        transform: none;
      }
      .icon.on {
        color: #3ea6ff;
      }
      .cc-btn.cc-on::after {
        content: '';
        position: absolute;
        left: 7px;
        right: 7px;
        bottom: 3px;
        height: 2.5px;
        border-radius: 2px;
        background: #ff0033;
      }

      /* Volume slider expands smoothly like YouTube */
      .volume {
        display: flex;
        align-items: center;
      }
      .slider {
        width: 0;
        opacity: 0;
        margin: 0;
        padding: 0;
        border: none;
        background: none;
        accent-color: #fff;
        cursor: pointer;
        transition: width 0.16s ease, opacity 0.16s ease, margin 0.16s ease;
      }
      .volume:hover .slider,
      .volume:focus-within .slider,
      .volume.open .slider {
        width: 58px;
        opacity: 1;
        margin: 0 4px 0 2px;
      }

      .time {
        font-size: 12px;
        font-variant-numeric: tabular-nums;
        color: #eee;
        margin-left: 6px;
        white-space: nowrap;
      }

      .now-chapter {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        background: none;
        border: 0;
        color: #ddd;
        font: inherit;
        font-size: 12px;
        cursor: pointer;
        padding: 4px 6px;
        border-radius: 4px;
        max-width: 24ch;
      }
      .now-chapter:hover {
        color: #fff;
        background: rgba(255, 255, 255, 0.12);
      }
      .chapter-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      /* Autoplay pill switch */
      .autoplay-toggle {
        background: none;
        border: none;
        padding: 6px 8px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
      }
      .autoplay-track {
        position: relative;
        width: 28px;
        height: 12px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.35);
        transition: background 0.15s ease;
      }
      .autoplay-toggle.on .autoplay-track {
        background: rgba(255, 255, 255, 0.6);
      }
      .autoplay-thumb {
        position: absolute;
        top: -2px;
        left: 0;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        background: #9e9e9e;
        transition: transform 0.15s ease, background 0.15s ease;
      }
      .autoplay-toggle.on .autoplay-thumb {
        transform: translateX(12px);
        background: #fff;
      }

      /* Settings gear + HD pip + YouTube popover */
      .menu-wrap {
        position: relative;
      }
      .gear-btn svg {
        transition: transform 0.18s ease;
      }
      .gear-btn.open svg {
        transform: rotate(30deg);
      }
      .hd-pip {
        position: absolute;
        top: 2px;
        right: 1px;
        padding: 0 2px;
        border-radius: 2px;
        background: #ff0033;
        color: #fff;
        font-size: 8px;
        font-weight: 800;
        line-height: 1.2;
      }
      .yt-settings {
        position: absolute;
        bottom: 42px;
        right: 0;
        width: 240px;
        background: rgba(24, 24, 24, 0.95);
        border: 1px solid #ffffff1a;
        border-radius: 10px;
        padding: 6px 0;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.6);
        z-index: 8;
        max-height: 280px;
        overflow-y: auto;
      }
      .yt-row,
      .yt-opt,
      .yt-subhead {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        background: none;
        border: none;
        color: #f1f1f1;
        padding: 8px 14px;
        font-size: 13px;
        text-align: left;
        cursor: pointer;
      }
      .yt-row:hover,
      .yt-opt:hover,
      .yt-subhead:hover {
        background: rgba(255, 255, 255, 0.12);
      }
      .yt-row {
        justify-content: space-between;
      }
      .yt-row-val {
        color: #aaa;
        font-size: 12px;
      }
      .yt-subhead {
        font-weight: 700;
        border-bottom: 1px solid #ffffff1a;
        margin-bottom: 4px;
        padding-bottom: 10px;
      }
      .yt-check {
        width: 16px;
        font-weight: 700;
      }
      .yt-opt.on {
        font-weight: 700;
      }
      .hd-badge {
        font-size: 9px;
        font-weight: 800;
        color: #ff4e45;
      }
      .yt-detail {
        margin-left: auto;
      }
      .muted-inline {
        color: #aaa;
        font-size: 11px;
        font-weight: 400;
      }
      .yt-custom-speed {
        padding: 6px 14px 10px;
        border-bottom: 1px solid #ffffff1a;
        margin-bottom: 4px;
      }
      .yt-custom-head {
        display: flex;
        justify-content: space-between;
        font-size: 12px;
        color: #ddd;
        margin-bottom: 4px;
      }
      .yt-custom-speed input[type='range'] {
        width: 100%;
        accent-color: #ff0033;
        cursor: pointer;
      }

      /* Keyboard shortcuts modal */
      .kb-modal {
        position: absolute;
        inset: 0;
        margin: auto;
        width: min(460px, calc(100% - 24px));
        height: fit-content;
        max-height: calc(100% - 32px);
        overflow-y: auto;
        background: rgba(18, 18, 18, 0.95);
        border: 1px solid #ffffff22;
        border-radius: 10px;
        padding: 12px 14px;
        color: #f1f1f1;
        font-size: 12px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.72);
        z-index: 14;
      }
      .kb-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 10px;
      }
      .kb-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 8px 14px;
      }
      .kb-grid > div {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .kb-grid span {
        color: #bbb;
      }
      .kb-grid kbd {
        background: rgba(255, 255, 255, 0.14);
        border: 1px solid rgba(255, 255, 255, 0.22);
        border-radius: 4px;
        padding: 1px 5px;
        font-family: inherit;
        font-size: 11px;
        font-weight: 600;
        color: #fff;
      }

      .shortcuts {
        margin: 8px 0 0;
      }

      @media (max-width: 640px) {
        .time {
          font-size: 11px;
        }
        .icon {
          padding: 5px 4px;
        }
        .shortcuts {
          display: none;
        }
      }

      @media (max-width: 480px) {
        .volume:hover .slider,
        .volume:focus-within .slider {
          width: 42px;
        }
        .now-chapter {
          max-width: 12ch;
          font-size: 11px;
        }
        .buttons {
          gap: 1px;
          overflow-x: auto;
          scrollbar-width: none;
        }
        .buttons::-webkit-scrollbar {
          display: none;
        }
        .chapters,
        .stats {
          width: calc(100% - 16px);
          max-width: calc(100% - 16px);
          left: 8px;
          right: 8px;
        }
      }

      @media (pointer: coarse) {
        .controls-hidden video {
          cursor: auto;
        }
        .buttons {
          overflow-x: auto;
          scrollbar-width: thin;
        }
        [data-tip]:hover::before {
          display: none;
        }
      }
    `,
  ],
})
export class VideoPlayerComponent implements OnDestroy {
  readonly card = input.required<VideoCard>();
  readonly autoplay = input(false);
  readonly finished = output<void>();
  readonly loopEnabled = signal(false);

  get theater() {
    return this.host.theater;
  }

  toggleTheater(): void {
    this.host.theater.set(!this.host.theater());
  }

  readonly startAt = input<number | null>(null);

  readonly SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  readonly timecode = timecode;
  readonly bytes = humanBytes;
  readonly pipSupported = typeof document !== 'undefined' && 'pictureInPictureEnabled' in document;

  private readonly mediaRef = viewChild.required<ElementRef<HTMLVideoElement>>('media');
  private readonly shellRef = viewChild.required<ElementRef<HTMLElement>>('shell');
  private readonly scrubRef = viewChild.required<ElementRef<HTMLElement>>('scrub');

  // ---- playback state ----
  readonly playing = signal(false);
  readonly buffering = signal(false);
  readonly currentTime = signal(0);
  readonly duration = signal(0);

  private readonly prefs = inject(PlayerPreferencesService);
  private readonly storedPrefs = this.prefs.load();

  readonly volume = signal(this.storedPrefs.volume);
  readonly muted = signal(this.storedPrefs.muted);
  readonly speed = signal(this.storedPrefs.speed);
  readonly isFullscreen = signal(false);
  readonly controlsVisible = signal(true);
  readonly statsOpen = signal(false);
  readonly settingsOpen = signal(false);
  readonly settingsView = signal<SettingsView>('main');
  readonly volumeActive = signal(false);
  readonly fatalError = signal<string | null>(null);
  readonly hoverTime = signal<number | null>(null);
  readonly scrubTime = signal<number | null>(null);
  readonly isScrubbing = signal(false);
  readonly bufferedRanges = signal<{ start: number; width: number }[]>([]);

  // ---- YouTube feedback overlays (ripples, center flash, hold-to-2x, lock, shortcuts) ----
  readonly seekFeedback = signal<{ side: 'left' | 'right'; seconds: number } | null>(null);
  readonly centerFlash = signal<CenterBezel | null>(null);
  readonly holdSpeedActive = signal(false);
  readonly bezelToast = signal<string | null>(null);
  readonly contextMenu = signal<{ x: number; y: number } | null>(null);
  readonly hasEnded = signal(false);
  readonly fineScrubbing = signal(false);
  readonly shortcutsOpen = signal(false);
  readonly screenLocked = signal(false);

  /** Visual playhead time: tracks scrubTime smoothly during drag, otherwise element currentTime. */
  readonly displayTime = computed(() => this.scrubTime() ?? this.currentTime());

  // ---- adaptive-stream state ----
  readonly levels = signal<Level[]>([]);
  readonly selectedLevel = signal(-1);
  readonly activeLevel = signal(-1);
  readonly bandwidth = signal(0);
  readonly bufferAhead = signal(0);
  readonly currentSegment = signal<number | null>(null);
  readonly segmentsLoaded = signal(0);
  readonly droppedFrames = signal(0);

  readonly playedPercent = computed(() => {
    const total = this.duration();
    return total > 0 ? Math.min(100, (this.displayTime() / total) * 100) : 0;
  });

  readonly hoverPercent = computed(() => {
    const total = this.duration();
    const at = this.hoverTime();
    return total > 0 && at !== null ? Math.min(100, Math.max(0, (at / total) * 100)) : 0;
  });

  /** Clamped hover thumbnail center so preview never overflows off the left/right edges. */
  readonly previewLeftPercent = computed(() => {
    const hp = this.hoverPercent();
    let trackWidth = 0;
    try {
      trackWidth = this.scrubRef().nativeElement.clientWidth || 0;
    } catch {
      trackWidth = 0;
    }
    const padPct = trackWidth > 0 ? Math.min(44, (92 / trackWidth) * 100) : 12;
    return Math.min(100 - padPct, Math.max(padPct, hp));
  });

  readonly qualityOptions = computed<QualityOption[]>(() => {
    const levels = this.levels();
    if (!levels.length) return [];
    const options: QualityOption[] = [{ levelIndex: -1, label: 'Auto', detail: 'adapts to network', hd: false }];
    levels
      .map((level, index) => ({ level, index }))
      .sort((a, b) => b.level.height - a.level.height)
      .forEach(({ level, index }) => {
        options.push({
          levelIndex: index,
          label: `${level.height}p`,
          detail: `${Math.round((level.bitrate ?? 0) / 1000)} kbps`,
          hd: level.height >= 720,
        });
      });
    return options;
  });

  readonly selectedQualityLabel = computed(() => {
    const selected = this.selectedLevel();
    if (selected < 0) {
      const active = this.activeLevel();
      const level = this.levels()[active];
      return level ? `Auto (${level.height}p)` : 'Auto';
    }
    const level = this.levels()[selected];
    return level ? `${level.height}p` : 'Auto';
  });

  readonly isActiveHd = computed(() => {
    const active = this.activeLevel();
    if (active < 0) return false;
    const level = this.levels()[active];
    return level ? level.height >= 720 : false;
  });

  readonly activeLevelLabel = computed(() => {
    const level = this.levels()[this.activeLevel()];
    if (level) return `${level.width}×${level.height} · ${Math.round(level.bitrate / 1000)} kbps`;
    const video = this.card().video;
    return video.width ? `${video.width}×${video.height}` : '—';
  });

  readonly bandwidthLabel = computed(() => {
    const bits = this.bandwidth();
    if (!bits) return '—';
    return bits >= 1_000_000
      ? `${(bits / 1_000_000).toFixed(1)} Mbps`
      : `${Math.round(bits / 1000)} kbps`;
  });

  readonly segmentsPerRendition = computed(() => {
    const video = this.card().video;
    return video.renditions.length ? video.renditions[0].segmentCount : video.totalSegments;
  });

  readonly spriteStyle = computed(() => {
    const card = this.card();
    const sprite = card.video.sprite;
    const url = card.spriteUrl;
    const at = this.hoverTime();
    if (!sprite || !url || at === null || !sprite.tileWidth || !sprite.intervalSeconds) return null;

    const index = Math.floor(at / sprite.intervalSeconds);
    const columns = Math.max(1, sprite.columns);
    const column = index % columns;
    const row = Math.floor(index / columns);
    return {
      image: `url("${url}")`,
      position: `-${column * sprite.tileWidth}px -${row * sprite.tileHeight}px`,
      width: sprite.tileWidth,
      height: sprite.tileHeight,
    };
  });

  private readonly progress = inject(PlaybackProgressService);
  private readonly videos = inject(VideoService);
  readonly host = inject(PlayerHostService);
  private readonly features = inject(FeatureService);

  readonly resumedFrom = signal<number | null>(null);
  readonly resumeLocation = signal<SegmentLocation | null>(null);

  // ---- rotation ----
  readonly rotation = signal(0);

  readonly videoTransform = computed(() => {
    const degrees = this.rotation();
    if (degrees === 0) return 'none';
    if (degrees === 180) return 'rotate(180deg)';
    return `rotate(${degrees}deg) scale(${this.quarterTurnScale()})`;
  });

  private readonly quarterTurnScale = signal(1);

  private measureRotationFit(): void {
    const shell = this.shellRef().nativeElement;
    const width = shell.clientWidth;
    const height = shell.clientHeight;
    if (!width || !height) return;
    this.quarterTurnScale.set(Math.min(width / height, height / width));
  }

  rotate(): void {
    this.rotation.update((degrees) => (degrees + 90) % 360);
    this.measureRotationFit();
  }

  // ---- captions ----
  readonly cues = signal<TranscriptCue[]>([]);
  readonly captionsOn = signal(this.storedPrefs.captions);

  readonly activeCue = computed(() => {
    const at = this.currentTime();
    return this.cues().find((c) => at >= c.startSeconds && at < c.endSeconds) ?? null;
  });

  // ---- chapters ----
  readonly chapterSpans = computed(() => {
    const chapters = this.card()?.chapters ?? [];
    const total = this.duration();
    return chapters.map((chapter, index) => {
      const next = chapters[index + 1];
      const end = next ? next.startSeconds : Math.max(total, chapter.startSeconds);
      return {
        ...chapter,
        endSeconds: end,
        widthPercent: total > 0 ? ((end - chapter.startSeconds) / total) * 100 : 0,
        leftPercent: total > 0 ? (chapter.startSeconds / total) * 100 : 0,
      };
    });
  });

  readonly chaptersOpen = signal(false);

  readonly activeChapter = computed(() => {
    const at = this.displayTime();
    const spans = this.chapterSpans();
    for (let i = spans.length - 1; i >= 0; i--) {
      if (at >= spans[i].startSeconds) return spans[i];
    }
    return null;
  });

  readonly hoveredChapter = computed(() => {
    const at = this.hoverTime();
    if (at === null) return null;
    const spans = this.chapterSpans();
    for (let i = spans.length - 1; i >= 0; i--) {
      if (at >= spans[i].startSeconds) return spans[i];
    }
    return null;
  });

  toggleCaptions(): void {
    const next = !this.captionsOn();
    this.captionsOn.set(next);
    this.prefs.save({ captions: next });
    this.triggerCenterFlash('cc', next ? 'CC On' : 'CC Off');
  }

  toggleLoop(): void {
    const next = !this.loopEnabled();
    this.loopEnabled.set(next);
    this.triggerCenterFlash('loop', next ? 'Loop On' : 'Loop Off');
  }

  toggleScreenLock(): void {
    const next = !this.screenLocked();
    this.screenLocked.set(next);
    if (next) {
      this.settingsOpen.set(false);
      this.chaptersOpen.set(false);
      this.shortcutsOpen.set(false);
      this.closeContextMenu();
    } else {
      this.wakeControls();
    }
  }

  toggleShortcuts(): void {
    const next = !this.shortcutsOpen();
    this.shortcutsOpen.set(next);
    if (next) {
      this.settingsOpen.set(false);
      this.chaptersOpen.set(false);
      this.closeContextMenu();
    }
  }

  jumpToChapter(startSeconds: number): void {
    this.seekTo(startSeconds);
    this.chaptersOpen.set(false);
    const element = this.mediaRef().nativeElement;
    if (element.paused) void element.play().catch(() => undefined);
  }

  private sinceLastSave = 0;
  private activeVideoId: string | null = null;
  private hls: Hls | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private seekTimer: ReturnType<typeof setTimeout> | null = null;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;
  private bezelTimer: ReturnType<typeof setTimeout> | null = null;
  private clickTimer: ReturnType<typeof setTimeout> | null = null;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private holdDidActivate = false;
  private dismissedPopover = false;
  private lastTapTime = 0;
  private lastTapSide: 'left' | 'center' | 'right' = 'center';
  private rafHandle = 0;
  private scrubbing = false;
  private wasPlayingBeforeScrub = false;

  private readonly onFullscreenChange = () => {
    this.isFullscreen.set(document.fullscreenElement === this.shellRef().nativeElement);
    this.measureRotationFit();
  };

  private readonly onWindowResize = () => {
    if (this.rotation() !== 0) this.measureRotationFit();
  };

  private eventsBound = false;

  private readonly loadKey = computed(() => {
    const card = this.card();
    return `${card.video.id}|${card.streamUrl ?? ''}`;
  });

  constructor() {
    effect((onCleanup) => {
      this.loadKey();
      untracked(() => {
        const card = this.card();
        const element = this.mediaRef().nativeElement;
        if (!this.eventsBound) {
          this.bindMediaEvents(element);
          this.eventsBound = true;
        }
        this.resetForNewVideo(card);
        this.loadStream(element);
        this.startClock();
      });
      onCleanup(() => this.teardown());
    });
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    window.addEventListener('resize', this.onWindowResize);
  }

  private resetForNewVideo(card: VideoCard): void {
    this.playing.set(false);
    this.buffering.set(false);
    this.currentTime.set(0);
    this.duration.set(card.video.durationSeconds ?? 0);
    this.fatalError.set(null);
    this.hoverTime.set(null);
    this.scrubTime.set(null);
    this.isScrubbing.set(false);
    this.bufferedRanges.set([]);
    this.levels.set([]);
    this.selectedLevel.set(-1);
    this.activeLevel.set(-1);
    this.currentSegment.set(null);
    this.segmentsLoaded.set(0);
    this.bufferAhead.set(0);
    this.settingsOpen.set(false);
    this.settingsView.set('main');
    this.contextMenu.set(null);
    this.controlsVisible.set(true);
    this.hasEnded.set(false);
    this.fineScrubbing.set(false);
    this.shortcutsOpen.set(false);
    this.screenLocked.set(false);
    this.resumedFrom.set(null);
    this.resumeLocation.set(null);
    this.sinceLastSave = 0;
    this.activeVideoId = card.video.id;
    this.cues.set([]);
    this.rotation.set(0);
    this.loadCaptions(card);
  }

  private loadCaptions(card: VideoCard): void {
    const url = card.transcriptUrl;
    if (!url) return;
    this.videos.transcript(url).subscribe({
      next: (cues) => this.cues.set(cues),
      error: () => this.cues.set([]),
    });
  }

  ngOnDestroy(): void {
    this.teardown();
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    window.removeEventListener('resize', this.onWindowResize);
    if (this.hideTimer) clearTimeout(this.hideTimer);
    if (this.seekTimer) clearTimeout(this.seekTimer);
    if (this.flashTimer) clearTimeout(this.flashTimer);
    if (this.bezelTimer) clearTimeout(this.bezelTimer);
    if (this.clickTimer) clearTimeout(this.clickTimer);
    if (this.holdTimer) clearTimeout(this.holdTimer);
  }

  // ---- setup ----

  private loadStream(element: HTMLVideoElement): void {
    const card = this.card();
    const source = card.streamUrl;
    if (!source) {
      this.fatalError.set('This video has no playable stream yet.');
      return;
    }
    element.volume = this.volume();
    element.muted = this.muted();
    element.playbackRate = this.speed();

    const requested = this.startAt();
    const resumeAt = requested !== null && requested > 0
      ? requested
      : this.progress.resumeAt(card.video.id, card.video.durationSeconds);
    if (resumeAt !== null) {
      this.currentTime.set(resumeAt);
      if (requested === null) this.resumedFrom.set(resumeAt);
      this.locateResumePoint(card, resumeAt);
    }

    if (card.adaptive && Hls.isSupported()) {
      this.startHls(element, source, resumeAt);
    } else {
      element.src = source;
      if (resumeAt !== null) {
        element.addEventListener(
          'loadedmetadata',
          () => { element.currentTime = resumeAt; },
          { once: true },
        );
      }
      if (this.autoplay()) void element.play().catch(() => undefined);
    }
  }

  private locateResumePoint(card: VideoCard, seconds: number): void {
    if (!card.adaptive) return;
    this.videos.segmentAt(card.video.id, seconds).subscribe({
      next: (location) => this.resumeLocation.set(location),
      error: () => this.resumeLocation.set(null),
    });
  }

  private startHls(element: HTMLVideoElement, source: string, resumeAt: number | null): void {
    const hls = new Hls({
      loader: createMediaLoader(),
      autoStartLoad: false,
      maxBufferLength: 18,
      maxMaxBufferLength: 36,
      backBufferLength: 60,
      maxBufferSize: 60 * 1000 * 1000,
      // Disable testBandwidth so hls.js does not fetch the initial/resumed segment twice.
      startLevel: -1,
      testBandwidth: false,
      capLevelToPlayerSize: false,
      fragLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 10_000,
          maxLoadTimeMs: 120_000,
          timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
          errorRetry: { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
        },
      },
    });
    this.hls = hls;

    hls.on(Events.MANIFEST_PARSED, (_event, data) => {
      this.levels.set([...data.levels]);
      this.fatalError.set(null);
      hls.startLoad(resumeAt ?? -1);
      if (this.autoplay()) void element.play().catch(() => undefined);
    });

    hls.on(Events.LEVEL_SWITCHED, (_event, data) => this.activeLevel.set(data.level));
    hls.on(Events.FRAG_CHANGED, (_event, data) => this.currentSegment.set(data.frag.sn as number));
    hls.on(Events.FRAG_BUFFERED, () => this.segmentsLoaded.update((n) => n + 1));
    hls.on(Events.ERROR, (_event, data) => this.onHlsError(data));

    hls.loadSource(source);
    hls.attachMedia(element);
  }

  private onHlsError(data: ErrorData): void {
    if (!data.fatal) return;
    const hls = this.hls;
    if (!hls) return;

    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      if (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR
          || data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR) {
        this.fatalError.set(
          'Could not load the stream manifest. The playback link may have expired — reload the page.',
        );
        return;
      }
      hls.startLoad();
      return;
    }
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      hls.recoverMediaError();
      return;
    }
    this.fatalError.set(data.details ?? 'The stream could not be played.');
    hls.destroy();
    this.hls = null;
  }

  private bindMediaEvents(element: HTMLVideoElement): void {
    element.addEventListener('play', () => {
      this.hasEnded.set(false);
      this.playing.set(true);
      this.scheduleHide();
    });
    element.addEventListener('pause', () => {
      this.playing.set(false);
      this.wakeControls();
      this.rememberPosition(true);
    });
    element.addEventListener('ended', () => {
      this.playing.set(false);
      this.hasEnded.set(true);
      this.controlsVisible.set(true);
      this.clearResumePoint();
      this.resumedFrom.set(null);
      this.resumeLocation.set(null);

      if (this.activeVideoId && this.features.enabled('VIDEO_WATCH_TRACKING')) {
        const total = element.duration;
        this.videos
            .reportProgress(this.activeVideoId, Number.isFinite(total) ? total : element.currentTime,
                            Number.isFinite(total) ? total : null)
            .subscribe({ error: () => undefined });
      }

      if (this.loopEnabled()) {
        this.hasEnded.set(false);
        this.seekTo(0);
        void element.play().catch(() => undefined);
        return;
      }
      this.finished.emit();
    });
    element.addEventListener('waiting', () => this.buffering.set(true));
    element.addEventListener('playing', () => this.buffering.set(false));
    element.addEventListener('canplay', () => this.buffering.set(false));
    element.addEventListener('loadedmetadata', () => this.duration.set(element.duration || 0));
    element.addEventListener('durationchange', () => this.duration.set(element.duration || 0));
    element.addEventListener('volumechange', () => {
      this.volume.set(element.volume);
      this.muted.set(element.muted);
    });
    element.addEventListener('ratechange', () => {
      if (!this.holdSpeedActive()) this.speed.set(element.playbackRate);
    });
    element.addEventListener('progress', () => this.refreshBuffered(element));
    element.addEventListener('error', () => {
      if (!this.hls) this.fatalError.set(this.decodeFailureReason());
    });
  }

  private decodeFailureReason(): string {
    const error = this.mediaRef().nativeElement.error;
    const progressive = !this.card().adaptive;

    switch (error?.code) {
      case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
        return progressive
          ? 'This browser has no decoder for this file, and the server is serving it exactly as '
            + 'uploaded because FFmpeg is not installed. Install FFmpeg and re-process the video, '
            + 'or re-upload it as MP4 (H.264) or WebM.'
          : 'This browser cannot play the stream format.';
      case MediaError.MEDIA_ERR_DECODE:
        return 'The file is readable but its contents could not be decoded — it may be corrupt or '
             + 'have been truncated during upload.';
      case MediaError.MEDIA_ERR_NETWORK:
        return 'The stream stopped mid-download. The playback link may have expired — reload the '
             + 'page to get a fresh one.';
      case MediaError.MEDIA_ERR_ABORTED:
        return 'Playback was cancelled before it could start.';
      default:
        return 'This video could not be played.';
    }
  }

  private startClock(): void {
    const tick = () => {
      if (!this.scrubbing) this.currentTime.set(this.mediaRef().nativeElement.currentTime);
      this.rafHandle = requestAnimationFrame(tick);
    };
    this.rafHandle = requestAnimationFrame(tick);

    this.statsTimer = setInterval(() => {
      const element = this.mediaRef().nativeElement;
      this.refreshBuffered(element);
      this.bufferAhead.set(this.bufferedAheadOf(element));
      if (this.hls) this.bandwidth.set(this.hls.bandwidthEstimate ?? 0);
      const quality = element.getVideoPlaybackQuality?.();
      if (quality) this.droppedFrames.set(quality.droppedVideoFrames);
      this.rememberPosition(false);
    }, 500);
  }

  private rememberPosition(force: boolean): void {
    if (!force && ++this.sinceLastSave < 10) return;
    this.sinceLastSave = 0;

    const element = this.mediaRef().nativeElement;
    const seconds = element.currentTime;
    const total = element.duration;
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    if (element.ended) return;
    if (!this.activeVideoId) return;
    this.progress.save(this.activeVideoId, seconds, Number.isFinite(total) ? total : 0);
    this.reportProgressToServer(this.activeVideoId, seconds, total);
  }

  private serverReportsSkipped = 0;
  private reportProgressToServer(videoId: string, seconds: number, total: number): void {
    if (!this.features.enabled('VIDEO_WATCH_TRACKING')) return;
    if (++this.serverReportsSkipped < 6) return;
    this.serverReportsSkipped = 0;
    this.videos
        .reportProgress(videoId, seconds, Number.isFinite(total) ? total : null)
        .subscribe({ error: () => undefined });
  }

  startOver(): void {
    this.clearResumePoint();
    this.resumedFrom.set(null);
    this.resumeLocation.set(null);
    this.seekTo(0);
  }

  private clearResumePoint(): void {
    if (this.activeVideoId) this.progress.clear(this.activeVideoId);
  }

  dismissResumeNotice(): void {
    this.resumedFrom.set(null);
    this.resumeLocation.set(null);
  }

  private bufferedAheadOf(element: HTMLVideoElement): number {
    const buffered = element.buffered;
    for (let i = 0; i < buffered.length; i++) {
      if (element.currentTime >= buffered.start(i) && element.currentTime <= buffered.end(i)) {
        return buffered.end(i) - element.currentTime;
      }
    }
    return 0;
  }

  private refreshBuffered(element: HTMLVideoElement): void {
    const total = element.duration;
    if (!total || !Number.isFinite(total)) return;
    const ranges: { start: number; width: number }[] = [];
    for (let i = 0; i < element.buffered.length; i++) {
      const start = (element.buffered.start(i) / total) * 100;
      const end = (element.buffered.end(i) / total) * 100;
      ranges.push({ start, width: Math.max(0, end - start) });
    }
    this.bufferedRanges.set(ranges);
  }

  private teardown(): void {
    try {
      this.rememberPosition(true);
    } catch {
      // No element yet, or storage refused.
    }
    if (this.rafHandle) cancelAnimationFrame(this.rafHandle);
    this.rafHandle = 0;
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = null;
    this.cancelHoldSpeed();
    this.hls?.destroy();
    this.hls = null;
  }

  // ---- controls & YouTube gestures ----

  togglePlay(withFlash = true): void {
    const element = this.mediaRef().nativeElement;
    if (this.hasEnded()) {
      this.replay();
      return;
    }
    if (element.paused) {
      void element.play().catch(() => undefined);
      if (withFlash) this.triggerCenterFlash('play');
    } else {
      element.pause();
      if (withFlash) this.triggerCenterFlash('pause');
    }
  }

  replay(): void {
    this.hasEnded.set(false);
    this.seekTo(0);
    void this.mediaRef().nativeElement.play().catch(() => undefined);
    this.triggerCenterFlash('replay');
  }

  skip(seconds: number, showRipple = false): void {
    this.seekTo(this.mediaRef().nativeElement.currentTime + seconds);
    if (showRipple && seconds !== 0) {
      const side = seconds < 0 ? 'left' : 'right';
      const step = Math.abs(Math.round(seconds));
      const existing = this.seekFeedback();
      const accumulated = existing && existing.side === side ? existing.seconds + step : step;
      this.seekFeedback.set({ side, seconds: accumulated });
      if (this.seekTimer) clearTimeout(this.seekTimer);
      this.seekTimer = setTimeout(() => this.seekFeedback.set(null), 650);
    }
  }

  /** Seeking is the point of segmentation: only the target segment is fetched. */
  seekTo(seconds: number): void {
    const element = this.mediaRef().nativeElement;
    const total = element.duration || this.duration();
    const target = Math.min(Math.max(0, seconds), total || 0);
    if (total > 0 && target < total) this.hasEnded.set(false);
    element.currentTime = target;
    this.currentTime.set(target);
  }

  /** Jump to previous or next chapter (`Ctrl+ArrowLeft` / `Ctrl+ArrowRight`), matching YouTube. */
  stepChapter(direction: -1 | 1): boolean {
    const spans = this.chapterSpans();
    if (!spans.length) return false;
    const at = this.displayTime();
    let idx = 0;
    for (let i = spans.length - 1; i >= 0; i--) {
      if (at >= spans[i].startSeconds) {
        idx = i;
        break;
      }
    }
    if (direction === 1) {
      const next = spans[Math.min(spans.length - 1, idx + 1)];
      this.seekTo(next.startSeconds);
      this.flashBezel(next.title);
      return true;
    }
    const current = spans[idx];
    const target = at - current.startSeconds > 3 || idx === 0 ? current : spans[idx - 1];
    this.seekTo(target.startSeconds);
    this.flashBezel(target.title);
    return true;
  }

  setVolume(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    const element = this.mediaRef().nativeElement;
    element.volume = value;
    element.muted = value === 0;
    this.prefs.save({ volume: value, muted: element.muted });
  }

  toggleMute(): void {
    const element = this.mediaRef().nativeElement;
    element.muted = !element.muted;
    this.prefs.save({ muted: element.muted });
    const icon: BezelIcon = element.muted || element.volume === 0
      ? 'vol-mute'
      : element.volume < 0.5
        ? 'vol-low'
        : 'vol-high';
    this.triggerCenterFlash(icon, element.muted ? 'Muted' : `${Math.round(element.volume * 100)}%`);
  }

  setSpeed(rate: number): void {
    this.mediaRef().nativeElement.playbackRate = rate;
    this.speed.set(rate);
    this.prefs.save({ speed: rate });
    this.settingsOpen.set(false);
    this.settingsView.set('main');
  }

  setCustomSpeed(event: Event): void {
    const rate = Number((event.target as HTMLInputElement).value);
    this.mediaRef().nativeElement.playbackRate = rate;
    this.speed.set(rate);
    this.prefs.save({ speed: rate });
  }

  private stepSpeed(delta: number): void {
    const idx = this.SPEEDS.indexOf(this.speed());
    const current = idx >= 0 ? idx : this.SPEEDS.indexOf(1);
    const nextIdx = Math.min(this.SPEEDS.length - 1, Math.max(0, current + delta));
    const nextRate = this.SPEEDS[nextIdx];
    this.setSpeed(nextRate);
    this.triggerCenterFlash('speed', nextRate === 1 ? 'Normal' : `${nextRate}×`);
  }

  setLevel(levelIndex: number): void {
    this.selectedLevel.set(levelIndex);
    if (this.hls) this.hls.currentLevel = levelIndex;
    this.settingsOpen.set(false);
    this.settingsView.set('main');
  }

  toggleSettings(): void {
    const next = !this.settingsOpen();
    this.settingsOpen.set(next);
    if (next) this.settingsView.set('main');
    this.wakeControls();
  }

  playNextRecording(): void {
    this.host.playNext();
  }

  async toggleFullscreen(): Promise<void> {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await this.shellRef().nativeElement.requestFullscreen();
    } catch {
      /* The browser can refuse without a user gesture. */
    }
  }

  async togglePip(): Promise<void> {
    const element = this.mediaRef().nativeElement;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await element.requestPictureInPicture();
    } catch {
      /* Unsupported or blocked. */
    }
  }

  retry(): void {
    this.fatalError.set(null);
    this.segmentsLoaded.set(0);
    this.hls?.destroy();
    this.hls = null;
    this.loadStream(this.mediaRef().nativeElement);
  }

  // ---- video surface pointer gestures (click play/pause, double-tap seek, hold 2x) ----

  onVideoPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    this.closeContextMenu();
    this.dismissedPopover = false;
    if (this.settingsOpen() || this.chaptersOpen() || this.shortcutsOpen()) {
      this.settingsOpen.set(false);
      this.chaptersOpen.set(false);
      this.shortcutsOpen.set(false);
      this.dismissedPopover = true;
      return;
    }
    if (this.screenLocked()) return;

    this.holdDidActivate = false;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    if (this.playing()) {
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        this.holdDidActivate = true;
        this.holdSpeedActive.set(true);
        this.mediaRef().nativeElement.playbackRate = 2;
      }, 400);
    }
  }

  onVideoPointerUp(event: PointerEvent): void {
    if (event.button !== 0) return;
    if (this.dismissedPopover) {
      this.dismissedPopover = false;
      return;
    }
    if (this.screenLocked()) {
      this.wakeControls();
      return;
    }
    const wasHolding = this.holdDidActivate;
    this.cancelHoldSpeed();
    if (wasHolding) return;

    const now = Date.now();
    const rect = this.shellRef().nativeElement.getBoundingClientRect();
    const ratio = rect.width ? (event.clientX - rect.left) / rect.width : 0.5;
    const side: 'left' | 'center' | 'right' =
      ratio < 0.35 ? 'left' : ratio > 0.65 ? 'right' : 'center';

    // Continue accumulating +10s/-10s on rapid 3rd, 4th... taps while the ripple is active.
    if (side !== 'center' && this.seekFeedback()?.side === side) {
      if (this.clickTimer) {
        clearTimeout(this.clickTimer);
        this.clickTimer = null;
      }
      this.lastTapTime = now;
      this.skip(side === 'left' ? -10 : 10, true);
      return;
    }

    if (now - this.lastTapTime < 260 && this.lastTapSide === side) {
      if (this.clickTimer) {
        clearTimeout(this.clickTimer);
        this.clickTimer = null;
      }
      if (side === 'left') {
        this.lastTapTime = now;
        this.skip(-10, true);
      } else if (side === 'right') {
        this.lastTapTime = now;
        this.skip(10, true);
      } else {
        this.lastTapTime = 0;
        void this.toggleFullscreen();
      }
      return;
    }

    this.lastTapTime = now;
    this.lastTapSide = side;
    if (this.clickTimer) clearTimeout(this.clickTimer);
    this.clickTimer = setTimeout(() => {
      this.clickTimer = null;
      this.togglePlay();
    }, 230);
  }

  cancelHoldSpeed(): void {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    if (this.holdSpeedActive()) {
      this.holdSpeedActive.set(false);
      this.mediaRef().nativeElement.playbackRate = this.speed();
    }
    this.holdDidActivate = false;
  }

  onContextMenu(event: MouseEvent): void {
    event.preventDefault();
    const rect = this.shellRef().nativeElement.getBoundingClientRect();
    const x = Math.min(Math.max(8, event.clientX - rect.left), Math.max(8, rect.width - 225));
    const y = Math.min(Math.max(8, event.clientY - rect.top), Math.max(8, rect.height - 210));
    this.contextMenu.set({ x, y });
  }

  closeContextMenu(): void {
    if (this.contextMenu()) this.contextMenu.set(null);
  }

  copyShareUrl(atCurrentTime: boolean): void {
    this.closeContextMenu();
    const id = this.card().video.id;
    const origin = typeof location !== 'undefined' ? location.origin : '';
    const t = atCurrentTime ? Math.floor(this.currentTime()) : 0;
    const url = t > 0 ? `${origin}/recordings?v=${id}&t=${t}` : `${origin}/recordings?v=${id}`;
    void navigator.clipboard?.writeText(url).catch(() => undefined);
    this.flashBezel(atCurrentTime ? `Copied link at ${timecode(t)}` : 'Copied video link');
  }

  private triggerCenterFlash(kind: BezelIcon, label?: string): void {
    this.centerFlash.set(null);
    queueMicrotask(() => this.centerFlash.set({ kind, label }));
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => this.centerFlash.set(null), 500);
  }

  private flashBezel(text: string): void {
    this.bezelToast.set(text);
    if (this.bezelTimer) clearTimeout(this.bezelTimer);
    this.bezelTimer = setTimeout(() => this.bezelToast.set(null), 900);
  }

  // ---- deferred scrubbing (no segment requests on pointermove!) ----

  startScrub(event: PointerEvent): void {
    if (this.screenLocked()) return;
    const track = this.scrubRef().nativeElement;
    track.setPointerCapture?.(event.pointerId);
    this.scrubbing = true;
    this.isScrubbing.set(true);
    this.fineScrubbing.set(false);
    this.wasPlayingBeforeScrub = this.playing();
    if (this.wasPlayingBeforeScrub) this.mediaRef().nativeElement.pause();

    const originY = event.clientY ?? 0;
    let anchorX = event.clientX ?? 0;
    let anchorTime = this.timeAt(event);
    let currentPreview = anchorTime;
    let wasFine = false;

    this.hoverTime.set(anchorTime);
    this.scrubTime.set(anchorTime);

    const computeAt = (e: PointerEvent): number => {
      const y = e.clientY ?? originY;
      const fine = originY - y > 36;
      if (fine !== wasFine) {
        wasFine = fine;
        this.fineScrubbing.set(fine);
        anchorX = e.clientX ?? anchorX;
        anchorTime = currentPreview;
      }
      if (!fine) {
        currentPreview = this.timeAt(e);
        return currentPreview;
      }
      const rect = track.getBoundingClientRect();
      const total = this.duration() || 0;
      const x = e.clientX ?? anchorX;
      const deltaRatio = rect.width ? (x - anchorX) / rect.width : 0;
      currentPreview = Math.min(total, Math.max(0, anchorTime + deltaRatio * total * 0.25));
      return currentPreview;
    };

    const move = (e: PointerEvent) => {
      const at = computeAt(e);
      this.hoverTime.set(at);
      this.scrubTime.set(at);
    };
    const cleanup = (e: PointerEvent, commit: boolean) => {
      const finalAt = computeAt(e);
      this.scrubbing = false;
      this.isScrubbing.set(false);
      this.fineScrubbing.set(false);
      this.scrubTime.set(null);
      if (commit) {
        this.seekTo(finalAt);
      }
      track.releasePointerCapture?.(e.pointerId);
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      if (this.wasPlayingBeforeScrub) void this.mediaRef().nativeElement.play().catch(() => undefined);
    };
    const onUp = (e: PointerEvent) => cleanup(e, true);
    const onCancel = (e: PointerEvent) => cleanup(e, false);

    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
  }

  onScrubHover(event: PointerEvent): void {
    this.hoverTime.set(this.timeAt(event));
  }

  onScrubLeave(): void {
    if (!this.scrubbing) this.hoverTime.set(null);
  }

  private timeAt(event: PointerEvent): number {
    const rect = this.scrubRef().nativeElement.getBoundingClientRect();
    const ratio = rect.width ? (event.clientX - rect.left) / rect.width : 0;
    return Math.min(1, Math.max(0, ratio)) * (this.duration() || 0);
  }

  // ---- auto-hide + YouTube keyboard shortcuts ----

  wakeControls(): void {
    this.controlsVisible.set(true);
    this.scheduleHide();
  }

  onMouseLeave(): void {
    if (!this.scrubbing) this.hoverTime.set(null);
    if (this.playing() && !this.settingsOpen()) this.controlsVisible.set(false);
  }

  private scheduleHide(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (this.playing() && !this.settingsOpen() && !this.scrubbing) {
        this.controlsVisible.set(false);
      }
    }, 2600);
  }

  onKeydown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

    if (this.screenLocked() && event.key !== 'Escape') return;

    const element = this.mediaRef().nativeElement;
    let handled = true;

    switch (event.key) {
      case ' ':
      case 'k':
      case 'K':
        this.togglePlay();
        break;
      case 'ArrowRight':
        if (event.ctrlKey || event.metaKey) {
          handled = this.stepChapter(1);
        } else {
          this.skip(5, true);
        }
        break;
      case 'ArrowLeft':
        if (event.ctrlKey || event.metaKey) {
          handled = this.stepChapter(-1);
        } else {
          this.skip(-5, true);
        }
        break;
      case 'l':
      case 'L':
        this.skip(10, true);
        break;
      case 'j':
      case 'J':
        this.skip(-10, true);
        break;
      case 'ArrowUp': {
        const nextVol = Math.min(1, +(element.volume + 0.05).toFixed(2));
        element.volume = nextVol;
        element.muted = false;
        this.prefs.save({ volume: nextVol, muted: false });
        this.triggerCenterFlash(nextVol < 0.5 ? 'vol-low' : 'vol-high', `${Math.round(nextVol * 100)}%`);
        break;
      }
      case 'ArrowDown': {
        const nextVol = Math.max(0, +(element.volume - 0.05).toFixed(2));
        element.volume = nextVol;
        element.muted = nextVol === 0;
        this.prefs.save({ volume: nextVol, muted: element.muted });
        this.triggerCenterFlash(
          element.muted ? 'vol-mute' : nextVol < 0.5 ? 'vol-low' : 'vol-high',
          element.muted ? 'Muted' : `${Math.round(nextVol * 100)}%`,
        );
        break;
      }
      case 'm':
      case 'M':
        this.toggleMute();
        break;
      case 'c':
      case 'C':
        if (this.cues().length) this.toggleCaptions();
        else handled = false;
        break;
      case 'f':
      case 'F':
        void this.toggleFullscreen();
        break;
      case 't':
      case 'T':
        this.toggleTheater();
        break;
      case 'r':
      case 'R':
        this.rotate();
        break;
      case 'p':
      case 'P':
      case 'i':
      case 'I':
        void this.togglePip();
        break;
      case 'N':
        if (event.shiftKey && this.host.upNext()) this.playNextRecording();
        else handled = false;
        break;
      case '>':
        this.stepSpeed(1);
        break;
      case '<':
        this.stepSpeed(-1);
        break;
      case ',':
        if (!element.paused) element.pause();
        this.skip(-1 / (this.card().video.frameRate || 25));
        this.triggerCenterFlash('frame-back', '-1 frame');
        break;
      case '.':
        if (!element.paused) element.pause();
        this.skip(1 / (this.card().video.frameRate || 25));
        this.triggerCenterFlash('frame-fwd', '+1 frame');
        break;
      case '?':
        this.toggleShortcuts();
        break;
      case 'Home':
        this.seekTo(0);
        break;
      case 'End':
        this.seekTo(this.duration() || 0);
        break;
      case 'Escape':
        if (this.screenLocked()) this.screenLocked.set(false);
        this.settingsOpen.set(false);
        this.closeContextMenu();
        this.chaptersOpen.set(false);
        this.shortcutsOpen.set(false);
        handled = false;
        break;
      default:
        if (/^[0-9]$/.test(event.key)) {
          const pct = Number(event.key) * 10;
          this.seekTo(((this.duration() || 0) * pct) / 100);
          this.flashBezel(`${pct}%`);
        } else {
          handled = false;
        }
    }

    if (handled) {
      event.preventDefault();
      this.wakeControls();
    }
  }
}
