import '@angular/compiler';
import { HttpClient } from '@angular/common/http';
import { Injector, runInInjectionContext } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginComponent } from '../pages/login.component';
import { ApiService } from './api.service';
import { AuthService } from './auth.service';
import { NavigationHistoryService } from './navigation-history.service';

const mockStartAuth = vi.fn();

vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: vi.fn(),
  startAuthentication: (...args: unknown[]) => mockStartAuth(...args),
}));

describe('Passwordless fingerprint / passkey login', () => {
  beforeEach(() => {
    localStorage.clear();
    mockStartAuth.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('AuthService.loginWithPasskey completes discoverable ceremony without a username', async () => {
    const http = {
      post: vi.fn().mockImplementation((url: string, body: unknown) => {
        if (url.endsWith('/api/auth/webauthn/login/start')) {
          expect(body).toEqual({});
          return of({
            challengeId: 'chg-1',
            options: { publicKey: { challenge: 'abc', rpId: 'localhost' } },
          });
        }
        if (url.endsWith('/api/auth/webauthn/login/finish')) {
          expect(body).toEqual({
            challengeId: 'chg-1',
            credential: { id: 'cred-1', type: 'public-key' },
          });
          return of({ token: 'jwt-passkey-token' });
        }
        return throwError(() => new Error(`Unexpected URL ${url}`));
      }),
    } as unknown as HttpClient;

    const api = { setToken: vi.fn() } as unknown as ApiService;
    const router = { navigateByUrl: vi.fn() } as unknown as Router;
    const injector = Injector.create({
      providers: [
        { provide: HttpClient, useValue: http },
        { provide: ApiService, useValue: api },
        { provide: Router, useValue: router },
      ],
    });

    const auth = runInInjectionContext(injector, () => new AuthService(http, api));
    mockStartAuth.mockResolvedValue({ id: 'cred-1', type: 'public-key' });

    const token = await auth.loginWithPasskey();

    expect(token).toBe('jwt-passkey-token');
    expect(mockStartAuth).toHaveBeenCalledWith({
      optionsJSON: { challenge: 'abc', rpId: 'localhost' },
    });
  });

  it('AuthService.loginWithPasskey forwards trimmed username when entered', async () => {
    const http = {
      post: vi.fn().mockImplementation((url: string, body: unknown) => {
        if (url.endsWith('/api/auth/webauthn/login/start')) {
          expect(body).toEqual({ username: 'alice' });
          return of({
            challengeId: 'chg-2',
            options: { publicKey: { challenge: 'xyz', rpId: 'localhost' } },
          });
        }
        return of({ token: 'jwt-user-token' });
      }),
    } as unknown as HttpClient;

    const api = { setToken: vi.fn() } as unknown as ApiService;
    const router = { navigateByUrl: vi.fn() } as unknown as Router;
    const injector = Injector.create({
      providers: [
        { provide: HttpClient, useValue: http },
        { provide: ApiService, useValue: api },
        { provide: Router, useValue: router },
      ],
    });

    const auth = runInInjectionContext(injector, () => new AuthService(http, api));
    mockStartAuth.mockResolvedValue({ id: 'cred-2' });

    const token = await auth.loginWithPasskey('  alice ');
    expect(token).toBe('jwt-user-token');
  });

  it('LoginComponent.useFingerprintLogin signs in and navigates on success', async () => {
    const auth = {
      isPasskeySupported: vi.fn().mockReturnValue(true),
      loginWithPasskey: vi.fn().mockResolvedValue('jwt-123'),
      completeLogin: vi.fn(),
      isModerator: vi.fn().mockReturnValue(true),
      isShareholder: vi.fn().mockReturnValue(false),
    } as unknown as AuthService;
    const router = { navigateByUrl: vi.fn() } as unknown as Router;
    const route = {
      snapshot: { queryParamMap: { get: () => null } },
    } as unknown as ActivatedRoute;
    const navHistory = {
      canGoBack: vi.fn().mockReturnValue(false),
      back: vi.fn(),
    } as unknown as NavigationHistoryService;

    const comp = new LoginComponent(auth, router, route, navHistory);
    comp.username.set('alice');

    await comp.useFingerprintLogin();

    expect(auth.loginWithPasskey).toHaveBeenCalledWith('alice');
    expect(auth.completeLogin).toHaveBeenCalledWith('jwt-123');
    expect(router.navigateByUrl).toHaveBeenCalledWith('/board');
    expect(comp.error()).toBe('');
    expect(comp.busy()).toBe(false);
  });

  it('LoginComponent.useFingerprintLogin reports clear error when browser lacks WebAuthn or user cancels', async () => {
    const auth = {
      isPasskeySupported: vi.fn().mockReturnValue(false),
      loginWithPasskey: vi.fn(),
      completeLogin: vi.fn(),
    } as unknown as AuthService;
    const router = { navigateByUrl: vi.fn() } as unknown as Router;
    const route = {
      snapshot: { queryParamMap: { get: () => null } },
    } as unknown as ActivatedRoute;
    const navHistory = {
      canGoBack: vi.fn().mockReturnValue(false),
      back: vi.fn(),
    } as unknown as NavigationHistoryService;

    const comp = new LoginComponent(auth, router, route, navHistory);

    await comp.useFingerprintLogin();
    expect(comp.error()).toContain('not supported');
    expect(auth.loginWithPasskey).not.toHaveBeenCalled();

    (auth.isPasskeySupported as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const notAllowed = new Error('User cancelled');
    notAllowed.name = 'NotAllowedError';
    (auth.loginWithPasskey as ReturnType<typeof vi.fn>).mockRejectedValue(notAllowed);

    await comp.useFingerprintLogin();
    expect(comp.error()).toContain('cancelled');
    expect(comp.busy()).toBe(false);
  });
});
