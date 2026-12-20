// frontend/src/shared/auth/AuthProvider.tsx: authentication state provider
//
// Description:
// Owns the authentication state of the SPA and exposes it through useAuth: the
// in-memory token store, the API client, and the UI roles.
//
// For Cognito it runs the Authorization Code flow with PKCE, validates the
// state of the callback, exchanges the code, refreshes tokens before expiry,
// and signs out. For the local demo it continues as one of the fixed demo
// identities. In both modes the roles come from GET /api/session, never from
// decoded token claims, and are discarded with the tokens on sign-out, refresh
// failure, or a 401.
//
// Author: id774 (More info: https://id774.net)
// Source Code: https://github.com/id774/spa-reference
// License: The GPL version 3, or LGPL version 3 (Dual License).
// Contact: idnanashi@gmail.com
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - React 19
// - See frontend/package.json for workspace dependencies
//
// Version History:
// v1.1 2026-12-20
//      Keep refreshed tokens and roles after non-401 session reload failures,
//      and reject stale asynchronous authentication results.
// v1.0 2026-10-03
//      Initial release.

import {
  createApiClient,
  type ApiClient,
  type AuthorizationSnapshot,
  type Session,
  type SessionRole,
} from '@spa-ref/api-client';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { CognitoRuntimeConfig, RuntimeConfig } from '../../app/config.js';
import {
  AuthError,
  authorizationUrl,
  exchangeCode,
  logoutUrl,
  refreshTokens,
  safeReturnPath,
  transaction,
  type TransactionStorage,
} from './oauth.js';
import { LOCAL_DEMO_TOKENS } from './local-demo.js';
import { codeChallenge, randomString } from './pkce.js';
import { TokenStore } from './token-store.js';

/** Everything the provider needs from the browser, injectable for tests. */
export interface BrowserPort {
  transactionStorage: TransactionStorage;
  redirect(url: string): void;
}

export const realBrowser: BrowserPort = {
  transactionStorage: window.sessionStorage,
  redirect: (url) => window.location.assign(url),
};

export type AuthStatus = 'signed-in' | 'signed-out';

export interface AuthContextValue {
  status: AuthStatus;
  session: Session | null;
  /**
   * UI role state from GET /api/session. It is for presentation only, and the
   * server authorizes.
   */
  roles: readonly SessionRole[];
  api: ApiClient;
  /**
   * `local` is the no-external-service demo, and `cognito` is the Amazon
   * Cognito flow.
   */
  authMode: RuntimeConfig['authMode'];
  /** Local demo only: continues as one of the fixed demo identities. */
  signInLocal(role: SessionRole): Promise<void>;
  signIn(returnPath?: string): Promise<void>;
  /** Completes the authorization code flow and returns the path to continue at. */
  completeSignIn(search: URLSearchParams): Promise<string>;
  signOut(): void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const REFRESH_MARGIN_MS = 60_000;

function requireCognito(config: RuntimeConfig): CognitoRuntimeConfig {
  if (config.authMode !== 'cognito') throw new AuthError('Cognito sign-in is not enabled.');
  return config;
}

export function AuthProvider({
  config,
  children,
  browser = realBrowser,
  fetchImpl,
  now = Date.now,
}: {
  config: RuntimeConfig;
  children: ReactNode;
  browser?: BrowserPort;
  fetchImpl?: typeof fetch;
  now?: () => number;
}) {
  const doFetch = useMemo<typeof fetch>(
    () => fetchImpl ?? ((input, init) => globalThis.fetch(input, init)),
    [fetchImpl],
  );
  const [tokens] = useState(() => new TokenStore());
  const [session, setSession] = useState<Session | null>(null);
  const [status, setStatus] = useState<AuthStatus>('signed-out');

  /** Discards tokens and all UI role state. */
  const clearSession = useCallback(() => {
    tokens.clear();
    setSession(null);
    setStatus('signed-out');
  }, [tokens]);

  const fetchSession = useCallback(
    async (accessToken: string): Promise<Session | null> => {
      const response = await doFetch('/api/session', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (response.status === 401) return null;
      if (!response.ok) throw new AuthError('The session could not be loaded.');
      return (await response.json()) as Session;
    },
    [doFetch],
  );

  /**
   * Refreshes the access token, then re-fetches the session so the roles stay
   * current. A failed token refresh or a 401 for the new token ends the session.
   * When the session cannot be loaded for another reason, the refreshed tokens
   * and the current roles are kept. Results from an earlier authentication
   * generation are ignored.
   */
  const refresh = useCallback(
    async (startGeneration: number): Promise<number | null> => {
      const current = tokens.get();
      if (current?.refreshToken == null || tokens.currentGeneration() !== startGeneration) {
        return null;
      }
      let next: Awaited<ReturnType<typeof refreshTokens>>;
      try {
        next = await refreshTokens(requireCognito(config), doFetch, current.refreshToken, now);
      } catch {
        if (tokens.currentGeneration() === startGeneration) clearSession();
        return null;
      }
      if (tokens.currentGeneration() !== startGeneration) return null;
      const refreshedGeneration = tokens.set(next);
      try {
        const fresh = await fetchSession(next.accessToken);
        if (tokens.currentGeneration() !== refreshedGeneration) return null;
        if (fresh === null) {
          clearSession();
          return null;
        }
        setSession(fresh);
      } catch {
        // The session could not be loaded: keep the refreshed tokens and the
        // current roles. A later 401 from the BFF still ends the session.
        if (tokens.currentGeneration() !== refreshedGeneration) return null;
      }
      return refreshedGeneration;
    },
    [clearSession, config, doFetch, fetchSession, now, tokens],
  );

  const getAuthorizationSnapshot = useCallback(async (): Promise<AuthorizationSnapshot> => {
    const current = tokens.get();
    if (current === null) return tokens.snapshot();
    if (current.expiresAt - now() <= REFRESH_MARGIN_MS && current.refreshToken !== null) {
      const startGeneration = tokens.currentGeneration();
      let entry = tokens.getRefreshing();
      if (entry === null || entry.generation !== startGeneration) {
        const promise = refresh(startGeneration).finally(() => {
          tokens.clearRefreshing(promise);
        });
        entry = { generation: startGeneration, promise };
        tokens.setRefreshing(entry);
      }
      const refreshedGeneration = await entry.promise;
      if (refreshedGeneration === null || tokens.currentGeneration() !== refreshedGeneration) {
        return { accessToken: null, generation: startGeneration };
      }
    }
    return tokens.snapshot();
  }, [now, refresh, tokens]);

  const getAccessToken = useCallback(
    async (): Promise<string | null> => (await getAuthorizationSnapshot()).accessToken,
    [getAuthorizationSnapshot],
  );

  const handleUnauthorized = useCallback(
    (snapshot?: AuthorizationSnapshot) => {
      if (snapshot !== undefined) {
        const current = tokens.snapshot();
        if (
          current.generation !== snapshot.generation ||
          current.accessToken !== snapshot.accessToken
        ) {
          return;
        }
      }
      clearSession();
    },
    [clearSession, tokens],
  );

  const api = useMemo(
    () =>
      createApiClient({
        getAccessToken,
        getAuthorizationSnapshot,
        onUnauthorized: handleUnauthorized,
        fetch: doFetch,
      }),
    [doFetch, getAccessToken, getAuthorizationSnapshot, handleUnauthorized],
  );

  const signIn = useCallback(
    async (returnPath = '/') => {
      const cognito = requireCognito(config);
      const verifier = randomString(48);
      const state = randomString(24);
      transaction.save(browser.transactionStorage, {
        verifier,
        state,
        returnPath: safeReturnPath(returnPath),
      });
      browser.redirect(
        authorizationUrl(cognito, { state, challenge: await codeChallenge(verifier) }),
      );
    },
    [browser, config],
  );

  const completeSignIn = useCallback(
    async (search: URLSearchParams): Promise<string> => {
      const cognito = requireCognito(config);
      const saved = transaction.load(browser.transactionStorage);
      // The transaction state is single use, whatever the outcome.
      transaction.clear(browser.transactionStorage);
      const code = search.get('code');
      if (search.get('error') !== null || code === null) {
        throw new AuthError('Sign-in was not completed.');
      }
      if (saved === null || search.get('state') !== saved.state) {
        throw new AuthError('The sign-in response did not match the request.');
      }
      const attempt = tokens.advance();
      const issued = await exchangeCode(cognito, doFetch, { code, verifier: saved.verifier }, now);
      if (tokens.currentGeneration() !== attempt) return safeReturnPath(saved.returnPath);
      const loaded = await fetchSession(issued.accessToken);
      if (tokens.currentGeneration() !== attempt) return safeReturnPath(saved.returnPath);
      if (loaded === null) throw new AuthError('The session could not be established.');
      tokens.set(issued);
      setSession(loaded);
      setStatus('signed-in');
      return safeReturnPath(saved.returnPath);
    },
    [browser, config, doFetch, fetchSession, now, tokens],
  );

  const signInLocal = useCallback(
    async (role: SessionRole) => {
      if (config.authMode !== 'local') throw new AuthError('Local sign-in is not enabled.');
      const attempt = tokens.advance();
      const accessToken = LOCAL_DEMO_TOKENS[role];
      const loaded = await fetchSession(accessToken);
      if (tokens.currentGeneration() !== attempt) return;
      if (loaded === null) throw new AuthError('The session could not be established.');
      // The roles come from GET /api/session, not from the selected button.
      tokens.set({ accessToken, refreshToken: null, expiresAt: Number.MAX_SAFE_INTEGER });
      setSession(loaded);
      setStatus('signed-in');
    },
    [config, fetchSession, tokens],
  );

  const signOut = useCallback(() => {
    // State is cleared before the browser leaves for the identity provider.
    clearSession();
    if (config.authMode === 'local') return;
    transaction.clear(browser.transactionStorage);
    browser.redirect(logoutUrl(config));
  }, [browser, clearSession, config]);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      session,
      roles: session?.roles ?? [],
      api,
      authMode: config.authMode,
      signInLocal,
      signIn,
      completeSignIn,
      signOut,
    }),
    [api, completeSignIn, config.authMode, session, signIn, signInLocal, signOut, status],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
