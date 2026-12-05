import { HttpClient, HttpContext, HttpContextToken } from "@angular/common/http";
import { Injectable, computed, signal } from "@angular/core";
import { Subscription, catchError, finalize, of, timeout } from "rxjs";
import { environment } from "../../environments/environment";

export type BackendState =
  | "unknown"
  | "ready"
  | "warming"
  | "unreachable"
  | "offline";

/** Prevents the global interceptor from adding a second retry layer to a request. */
export const SKIP_BACKEND_RETRY = new HttpContextToken<boolean>(() => false);

const POLL_INTERVAL_MS = 10000;
const COLD_START_WINDOW_MS = 180000;
const PENDING_NOTICE_DELAY_MS = 1000;

@Injectable({ providedIn: "root" })
export class BackendStatusService {
  private readonly state = signal<BackendState>("unknown");
  private readonly startedAt = signal<number | null>(null);
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private pollSub: Subscription | null = null;
  private polling = false;
  private pollInFlight = false;

  readonly status = this.state.asReadonly();
  readonly showNotice = computed(() => {
    const current = this.state();
    return current === "warming" || current === "unreachable" || current === "offline";
  });

  constructor(private readonly http: HttpClient) {
    if (typeof window !== "undefined") {
      window.addEventListener("online", () => this.retryNow());
      window.addEventListener("offline", () => {
        this.state.set("offline");
        this.stopPolling();
      });
      if (!navigator.onLine) this.state.set("offline");
    }
  }

  markSuccess(): void {
    if (this.pendingTimer !== null) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.state.set("ready");
    this.startedAt.set(null);
    this.stopPolling();
  }

  /** Show the non-blocking notice if a request is still pending after the fast path. */
  beginWaiting(): void {
    if (this.state() !== "unknown" || this.pendingTimer !== null) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      if (this.state() === "unknown") {
        this.startedAt.set(Date.now());
        this.state.set("warming");
        this.startPolling();
      }
    }, PENDING_NOTICE_DELAY_MS);
  }

  markUnavailable(): void {
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      this.state.set("offline");
      this.stopPolling();
      return;
    }

    if (this.startedAt() === null) this.startedAt.set(Date.now());
    this.state.set(
      Date.now() - (this.startedAt() ?? Date.now()) >= COLD_START_WINDOW_MS
        ? "unreachable"
        : "warming",
    );
    this.startPolling();
  }

  retryNow(): void {
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      this.state.set("offline");
      return;
    }
    this.startedAt.set(Date.now());
    this.state.set("warming");
    this.stopPolling();
    this.polling = true;
    this.pollHealth();
  }

  private startPolling(): void {
    if (this.polling) return;
    this.polling = true;
    this.schedulePoll(0);
  }

  private schedulePoll(delay: number): void {
    this.pollTimer = setTimeout(() => this.pollHealth(), delay);
  }

  private pollHealth(): void {
    if (!this.polling || this.pollInFlight || (typeof navigator !== "undefined" && !navigator.onLine)) return;
    this.pollInFlight = true;

    this.pollSub = this.http
      .get(`${environment.apiBase}/health`, {
        context: new HttpContext().set(SKIP_BACKEND_RETRY, true),
      })
      .pipe(
        timeout(45000),
        catchError(() => of(null)),
        finalize(() => {
          this.pollInFlight = false;
          this.pollSub = null;
          if (!this.polling) return;
          if (this.state() === "warming" && Date.now() - (this.startedAt() ?? Date.now()) >= COLD_START_WINDOW_MS) {
            this.state.set("unreachable");
          }
          this.schedulePoll(POLL_INTERVAL_MS);
        }),
      )
      .subscribe((response) => {
        if (response !== null) this.markSuccess();
      });
  }

  private stopPolling(): void {
    this.polling = false;
    if (this.pollSub !== null) {
      this.pollSub.unsubscribe();
      this.pollSub = null;
    }
    this.pollInFlight = false;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }
}