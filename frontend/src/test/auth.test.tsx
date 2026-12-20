// frontend/src/test/auth.test.tsx: tests of sign-in, sign-out, and role-aware presentation
//
// Description:
// Pins the authentication behavior of the SPA against the fake backend:
// Authorization Code with PKCE, callback state validation, no token in browser
// storage, the open-redirect guard, sign-out and 401 handling, role-aware
// presentation without decoding tokens, and token refresh.
//
// Author: id774 (More info: https://id774.net)
// Source Code: https://github.com/id774/spa-reference
// License: The GPL version 3, or LGPL version 3 (Dual License).
// Contact: idnanashi@gmail.com
//
// Running the tests:
//     Run the whole frontend suite:
//         npm run test -w @spa-ref/frontend
//
//     Run this file:
//         npm run test -w @spa-ref/frontend -- src/test/auth.test.tsx
//
// Test Cases:
//     - PKCE sign-in and callback validation
//     - No tokens in browser storage and open-redirect guard
//     - Sign-out and 401 handling
//     - Roles from the session API only and presentation gates
//     - Request list description by role
//     - Token refresh, its failure, and a failed session reload
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - React 19
// - See frontend/package.json for workspace dependencies
//
// Version History:
// v1.1 2026-12-20
//      Cover role presentation, refresh and reload failure handling, and stale
//      authentication responses across session changes.
// v1.0 2026-10-03
//      Initial release.

import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthProvider, useAuth, type AuthContextValue } from '../shared/auth/AuthProvider.js';
import { FakeBackend } from './fake-backend.js';
import { config, createHarness, localConfig, renderApp, signIn, type Harness } from './render.js';

let backend: FakeBackend;
let harness: Harness;

beforeEach(() => {
  backend = new FakeBackend();
  harness = createHarness(backend);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('sign-in and sign-out', () => {
  it('starts Authorization Code with PKCE (S256, openid email) and keeps only the transaction in storage', async () => {
    renderApp(harness, '/requests');
    expect(await screen.findByRole('heading', { name: 'You are signed out' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(harness.browser.redirect).toHaveBeenCalledOnce());
    const url = new URL(harness.browser.redirect.mock.calls[0]?.[0] as string);
    expect(url.origin + url.pathname).toBe('https://auth.example.com/oauth2/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('openid email');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('client_id')).toBe('client-1');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.com/auth/callback');
    const saved = JSON.parse(
      harness.browser.transactionStorage.getItem('auth.transaction') ?? '{}',
    );
    expect(saved.state).toBe(url.searchParams.get('state'));
    expect(saved.returnPath).toBe('/requests');
    expect(saved.verifier).not.toBe(url.searchParams.get('code_challenge'));
  });

  it('completes the callback: validates state, exchanges the code with the verifier, loads the session, and returns to the requested path', async () => {
    backend.seedRequest({ title: 'Visible' });
    await signIn(harness, '/requests');
    expect(await screen.findByRole('heading', { name: 'My Requests' })).toBeInTheDocument();
    expect(screen.getByText('Visible')).toBeInTheDocument();
    const grant = backend.tokenGrants[0];
    expect(grant?.get('grant_type')).toBe('authorization_code');
    expect(grant?.get('code')).toBe('code-1');
    expect(grant?.get('code_verifier')).toBe('verifier-1');
    expect(grant?.get('redirect_uri')).toBe('https://app.example.com/auth/callback');
    // Transaction state is single use and no token is stored in any browser storage.
    expect(harness.browser.transactionStorage.size).toBe(0);
    for (const storage of [window.localStorage, window.sessionStorage]) {
      expect(JSON.stringify({ ...storage })).not.toContain('access-');
      expect(JSON.stringify({ ...storage })).not.toContain('refresh-');
    }
  });

  it('rejects a callback whose state does not match, without calling the token endpoint', async () => {
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'v', state: 'expected', returnPath: '/' }),
    );
    renderApp(harness, '/auth/callback?code=code-1&state=forged');
    expect(await screen.findByText('Sign-in failed')).toBeInTheDocument();
    expect(backend.tokenGrants).toHaveLength(0);
    expect(harness.browser.transactionStorage.size).toBe(0);
  });

  it('rejects a callback without a stored transaction and a failed token exchange', async () => {
    renderApp(harness, '/auth/callback?code=code-1&state=anything');
    expect(await screen.findByText('Sign-in failed')).toBeInTheDocument();
    expect(backend.tokenGrants).toHaveLength(0);
  });

  it('shows the failure when the token exchange is rejected', async () => {
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'v', state: 's', returnPath: '/' }),
    );
    renderApp(harness, '/auth/callback?code=bad&state=s');
    expect(await screen.findByText('Sign-in failed')).toBeInTheDocument();
    expect(backend.calls).not.toContain('GET /api/session');
  });

  it('does not follow an open-redirect return path', async () => {
    await signIn(harness, '//evil.example.com');
    expect(await screen.findByRole('heading', { name: 'My Requests' })).toBeInTheDocument();
  });

  it('sends a reload without tokens to the signed-out screen for every protected route', async () => {
    for (const path of ['/', '/requests', '/requests/new', '/approvals', '/admin/audit']) {
      const { unmount } = renderApp(harness, path);
      expect(
        await screen.findByRole('heading', { name: 'You are signed out' }),
      ).toBeInTheDocument();
      unmount();
    }
    expect(backend.calls).toHaveLength(0);
  });

  it('clears the session before leaving for the identity provider on sign-out', async () => {
    await signIn(harness);
    await screen.findByRole('heading', { name: 'My Requests' });
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(harness.browser.redirect).toHaveBeenCalledOnce();
    const url = new URL(harness.browser.redirect.mock.calls[0]?.[0] as string);
    expect(url.origin + url.pathname).toBe('https://auth.example.com/logout');
    expect(url.searchParams.get('client_id')).toBe('client-1');
    expect(url.searchParams.get('logout_uri')).toBe('https://app.example.com/signed-out');
    // The UI role state is gone: the signed-out screen is shown and stays signed out.
    expect(await screen.findByRole('heading', { name: 'You are signed out' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main' })).not.toBeInTheDocument();
  });

  it('clears the session after a 401 from the BFF and shows the signed-out screen', async () => {
    await signIn(harness, '/requests');
    await screen.findByRole('heading', { name: 'My Requests' });
    backend.invalidateAllTokens();
    await userEvent.click(screen.getByRole('link', { name: 'Create Request' }));
    await userEvent.type(await screen.findByLabelText('Title'), 'Anything');
    await userEvent.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(await screen.findByRole('heading', { name: 'You are signed out' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main' })).not.toBeInTheDocument();
  });
});

describe('role-aware presentation', () => {
  it.each([
    [['Requester'], ['My Requests'], ['Approval Queue', 'Audit', 'All Requests']],
    [['Approver'], ['Approval Queue'], ['My Requests', 'Audit', 'All Requests']],
    [['Administrator'], ['All Requests', 'Audit'], ['My Requests', 'Approval Queue']],
    [
      ['Requester', 'Approver', 'Administrator'],
      ['My Requests', 'Approval Queue', 'Audit'],
      ['All Requests'],
    ],
  ] as const)(
    'shows the navigation for %j from GET /api/session',
    async (roles, visible, hidden) => {
      backend.roles = [...roles];
      await signIn(harness);
      const nav = await screen.findByRole('navigation', { name: 'Main' });
      for (const label of visible) expect(nav).toHaveTextContent(label);
      for (const label of hidden) expect(nav).not.toHaveTextContent(label);
      expect(backend.calls).toContain('GET /api/session');
    },
  );

  it('presents a user without any role with an explanation and no navigation', async () => {
    backend.roles = [];
    await signIn(harness);
    expect(await screen.findByText(/no application role/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'My Requests' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Approval Queue' })).not.toBeInTheDocument();
  });

  it('gates routes by presentation only: a Requester cannot open the audit page', async () => {
    await signIn(harness, '/admin/audit');
    expect(await screen.findByText('You do not have access to this page.')).toBeInTheDocument();
    expect(backend.calls).not.toContain('GET /api/admin/audit');
  });

  it('does not decode the access token to decide roles', async () => {
    // The fake access token is not a JWT, so roles can only have come from the
    // session API.
    backend.roles = ['Approver'];
    await signIn(harness);
    expect(await screen.findByRole('link', { name: 'Approval Queue' })).toBeInTheDocument();
  });

  it.each([
    [['Requester'], 'Requests you have created.'],
    [['Administrator'], 'Every request in the system.'],
    [['Requester', 'Administrator'], 'Every request in the system.'],
  ] as const)('describes the request list for %j', async (roles, description) => {
    backend.roles = [...roles];
    await signIn(harness, '/requests');
    expect(await screen.findByText(description)).toBeInTheDocument();
  });
});

describe('token refresh', () => {
  it('refreshes before expiry and recomputes the roles from GET /api/session', async () => {
    backend.rolesAfterRefresh = ['Requester', 'Approver'];
    await signIn(harness, '/requests');
    await screen.findByRole('heading', { name: 'My Requests' });
    expect(screen.queryByRole('link', { name: 'Approval Queue' })).not.toBeInTheDocument();

    harness.clock.now += 3600 * 1000; // the access token is about to expire
    const sessionCalls = backend.calls.filter((c) => c === 'GET /api/session').length;
    await userEvent.click(screen.getByRole('link', { name: 'Create Request' }));
    await userEvent.type(await screen.findByLabelText('Title'), 'After refresh');
    await userEvent.click(screen.getByRole('button', { name: 'Create draft' }));

    expect(await screen.findByRole('link', { name: 'Approval Queue' })).toBeInTheDocument();
    expect(backend.tokenGrants.map((g) => g.get('grant_type'))).toEqual([
      'authorization_code',
      'refresh_token',
    ]);
    expect(backend.tokenGrants[1]?.get('refresh_token')).toBe('refresh-1');
    expect(backend.calls.filter((c) => c === 'GET /api/session').length).toBe(sessionCalls + 1);
  });

  it('discards the session and the roles when the refresh fails', async () => {
    backend.failRefresh = true;
    await signIn(harness, '/requests');
    await screen.findByRole('heading', { name: 'My Requests' });
    harness.clock.now += 3600 * 1000;
    await userEvent.click(screen.getByRole('link', { name: 'Create Request' }));
    await userEvent.type(await screen.findByLabelText('Title'), 'Doomed');
    await userEvent.click(screen.getByRole('button', { name: 'Create draft' }));
    expect(await screen.findByRole('heading', { name: 'You are signed out' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main' })).not.toBeInTheDocument();
    expect(backend.requests).toHaveLength(0);
  });

  it('keeps the session and the current roles when only the session reload fails', async () => {
    backend.failSessionAfterRefresh = true;
    backend.rolesAfterRefresh = ['Requester', 'Approver'];
    await signIn(harness, '/requests');
    await screen.findByRole('heading', { name: 'My Requests' });
    harness.clock.now += 3600 * 1000;
    await userEvent.click(screen.getByRole('link', { name: 'Create Request' }));
    await userEvent.type(await screen.findByLabelText('Title'), 'Kept');
    await userEvent.click(screen.getByRole('button', { name: 'Create draft' }));
    await waitFor(() => expect(backend.requests).toHaveLength(1));
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Approval Queue' })).not.toBeInTheDocument();
    expect(backend.tokenGrants.map((g) => g.get('grant_type'))).toEqual([
      'authorization_code',
      'refresh_token',
    ]);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderAuthProbe(
  harness: Harness,
  fetchImpl: typeof fetch,
  appConfig: typeof config | typeof localConfig = config,
) {
  let latest!: AuthContextValue;
  function Probe() {
    latest = useAuth();
    return (
      <div>
        <span data-testid="status">{latest.status}</span>
        <span data-testid="roles">{latest.roles.join(',')}</span>
      </div>
    );
  }
  render(
    <AuthProvider
      config={appConfig}
      browser={harness.browser}
      fetchImpl={fetchImpl}
      now={() => harness.clock.now}
    >
      <Probe />
    </AuthProvider>,
  );
  return { getAuth: () => latest };
}

describe('asynchronous authentication races', () => {
  it('ignores a token refresh that completes after sign-out', async () => {
    const refreshGate = deferred<Response>();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === config.cognito.tokenEndpoint && init?.body instanceof URLSearchParams) {
        if (init.body.get('grant_type') === 'refresh_token') {
          return refreshGate.promise;
        }
      }
      return backend.fetch(input, init);
    };
    const { getAuth } = renderAuthProbe(harness, fetchImpl);
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-1', state: 'state-1', returnPath: '/requests' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-1&state=state-1'));
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-in');

    harness.clock.now += 3600 * 1000;
    const pendingCall = getAuth()
      .api.listRequests()
      .catch(() => undefined);
    await waitFor(() =>
      expect(backend.calls.filter((c) => c === 'GET /api/session').length).toBe(1),
    );
    act(() => {
      getAuth().signOut();
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-out');

    refreshGate.resolve(
      new Response(
        JSON.stringify({
          access_token: 'access-late',
          refresh_token: 'refresh-late',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await act(async () => {
      await pendingCall;
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-out');
    expect(screen.getByTestId('roles')).toHaveTextContent('');
  });

  it('ignores a token refresh that completes after another 401 ended the session', async () => {
    const refreshGate = deferred<Response>();
    const request401Gate = deferred<Response>();
    let requestCount = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === config.cognito.tokenEndpoint && init?.body instanceof URLSearchParams) {
        if (init.body.get('grant_type') === 'refresh_token') {
          return refreshGate.promise;
        }
      }
      if (url === '/api/requests') {
        requestCount += 1;
        if (requestCount === 1) return request401Gate.promise;
      }
      return backend.fetch(input, init);
    };
    const { getAuth } = renderAuthProbe(harness, fetchImpl);
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-1', state: 'state-1', returnPath: '/requests' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-1&state=state-1'));
    });

    // Request 1 starts while the token is still fresh.
    const firstRequest = getAuth()
      .api.listRequests()
      .catch(() => undefined);
    await waitFor(() => expect(requestCount).toBe(1));

    // Clock advances so Request 2 starts a refresh.
    harness.clock.now += 3600 * 1000;
    const secondRequest = getAuth()
      .api.listRequests()
      .catch(() => undefined);

    // Request 1 comes back 401 before the refresh completes.
    request401Gate.resolve(
      new Response(
        JSON.stringify({
          title: 'Authentication required',
          status: 401,
          code: 'AUTHENTICATION_REQUIRED',
          traceId: 't-1',
        }),
        { status: 401, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    );
    await act(async () => {
      await firstRequest;
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-out');

    // Now the stale refresh resolves; it must not restore the session.
    refreshGate.resolve(
      new Response(
        JSON.stringify({
          access_token: 'access-late',
          refresh_token: 'refresh-late',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await act(async () => {
      await secondRequest;
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-out');
    expect(screen.getByTestId('roles')).toHaveTextContent('');
  });

  it('ignores a post-refresh session reload that completes after sign-out', async () => {
    const reloadGate = deferred<Response>();
    let sessionCalls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/session') {
        sessionCalls += 1;
        if (sessionCalls === 2) return reloadGate.promise;
      }
      return backend.fetch(input, init);
    };
    const { getAuth } = renderAuthProbe(harness, fetchImpl);
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-1', state: 'state-1', returnPath: '/requests' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-1&state=state-1'));
    });

    harness.clock.now += 3600 * 1000;
    const pendingCall = getAuth()
      .api.listRequests()
      .catch(() => undefined);
    await waitFor(() => expect(sessionCalls).toBe(2));

    act(() => {
      getAuth().signOut();
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-out');

    reloadGate.resolve(
      new Response(JSON.stringify({ subject: 'user-1', roles: ['Requester', 'Approver'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await act(async () => {
      await pendingCall;
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-out');
    expect(screen.getByTestId('roles')).toHaveTextContent('');
  });

  it('does not let a stale 401 from an earlier session clear a later sign-in', async () => {
    const stale401Gate = deferred<Response>();
    let requestCalls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/requests') {
        requestCalls += 1;
        if (requestCalls === 1) return stale401Gate.promise;
      }
      return backend.fetch(input, init);
    };
    const { getAuth } = renderAuthProbe(harness, fetchImpl);
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-1', state: 'state-1', returnPath: '/requests' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-1&state=state-1'));
    });

    const staleRequest = getAuth()
      .api.listRequests()
      .catch(() => undefined);
    await waitFor(() => expect(requestCalls).toBe(1));

    // Sign out and sign in as a new session before the old request responds 401.
    act(() => {
      getAuth().signOut();
    });
    backend.roles = ['Approver'];
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-2', state: 'state-2', returnPath: '/approvals' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-2&state=state-2'));
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-in');
    expect(screen.getByTestId('roles')).toHaveTextContent('Approver');

    stale401Gate.resolve(
      new Response(
        JSON.stringify({
          title: 'Authentication required',
          status: 401,
          code: 'AUTHENTICATION_REQUIRED',
          traceId: 't-stale',
        }),
        { status: 401, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    );
    await act(async () => {
      await staleRequest;
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-in');
    expect(screen.getByTestId('roles')).toHaveTextContent('Approver');
  });

  it('commits only the last-started local role selection regardless of response order', async () => {
    const firstRoleGate = deferred<Response>();
    const secondRoleGate = deferred<Response>();
    let sessionCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/session') {
        sessionCalls += 1;
        return sessionCalls === 1 ? firstRoleGate.promise : secondRoleGate.promise;
      }
      return new Response('{}', { status: 200 });
    };
    const { getAuth } = renderAuthProbe(harness, fetchImpl, localConfig);

    const selectRequester = getAuth().signInLocal('Requester');
    const selectAdmin = getAuth().signInLocal('Administrator');
    await waitFor(() => expect(sessionCalls).toBe(2));

    // Second selection resolves first.
    secondRoleGate.resolve(
      new Response(JSON.stringify({ subject: 'demo-admin', roles: ['Administrator'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await act(async () => {
      await selectAdmin;
    });
    expect(screen.getByTestId('roles')).toHaveTextContent('Administrator');

    // First selection resolves later and must be ignored.
    firstRoleGate.resolve(
      new Response(JSON.stringify({ subject: 'demo-requester', roles: ['Requester'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await act(async () => {
      await selectRequester;
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-in');
    expect(screen.getByTestId('roles')).toHaveTextContent('Administrator');
  });

  it('does not let a 401 from an invalidated refresh cancel an in-flight sign-in', async () => {
    const oldRefreshGate = deferred<Response>();
    const newSessionGate = deferred<Response>();
    let refreshCalls = 0;
    let sessionCalls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === config.cognito.tokenEndpoint && init?.body instanceof URLSearchParams) {
        if (init.body.get('grant_type') === 'refresh_token') {
          refreshCalls += 1;
          return oldRefreshGate.promise;
        }
      }
      if (url === '/api/session') {
        sessionCalls += 1;
        if (sessionCalls === 2) return newSessionGate.promise;
      }
      if (url === '/api/requests') {
        return new Response(
          JSON.stringify({
            title: 'Authentication required',
            status: 401,
            code: 'AUTHENTICATION_REQUIRED',
            traceId: 't-old-refresh-401',
          }),
          { status: 401, headers: { 'Content-Type': 'application/problem+json' } },
        );
      }
      return backend.fetch(input, init);
    };
    const { getAuth } = renderAuthProbe(harness, fetchImpl);
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-1', state: 'state-1', returnPath: '/requests' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-1&state=state-1'));
    });

    // Start an API call that triggers a token refresh in generation 1.
    harness.clock.now += 3600 * 1000;
    const oldApiCall = getAuth()
      .api.listRequests()
      .catch(() => undefined);
    await waitFor(() => expect(refreshCalls).toBe(1));

    // Sign out and begin a new sign-in whose tokens are not committed yet.
    act(() => {
      getAuth().signOut();
    });
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-2', state: 'state-2', returnPath: '/approvals' }),
    );
    const newSignIn = getAuth().completeSignIn(new URLSearchParams('code=code-2&state=state-2'));
    await waitFor(() => expect(sessionCalls).toBe(2));

    // Resolve the invalidated refresh before the new sign-in commits tokens; the old API receives 401.
    oldRefreshGate.resolve(
      new Response(
        JSON.stringify({
          access_token: 'access-stale',
          refresh_token: 'refresh-stale',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await act(async () => {
      await oldApiCall;
    });

    // Complete the new sign-in; it must not have been invalidated by the stale 401.
    newSessionGate.resolve(
      new Response(JSON.stringify({ subject: 'user-2', roles: ['Approver'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await act(async () => {
      await newSignIn;
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-in');
    expect(screen.getByTestId('roles')).toHaveTextContent('Approver');
  });

  it('keeps an established new session when a 401 arrives after a failed prior refresh', async () => {
    const oldRefreshGate = deferred<Response>();
    const oldApi401Gate = deferred<Response>();
    let refreshCalls = 0;
    let requestCalls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === config.cognito.tokenEndpoint && init?.body instanceof URLSearchParams) {
        if (init.body.get('grant_type') === 'refresh_token') {
          refreshCalls += 1;
          return oldRefreshGate.promise;
        }
      }
      if (url === '/api/requests') {
        requestCalls += 1;
        if (requestCalls === 1) return oldApi401Gate.promise;
      }
      return backend.fetch(input, init);
    };
    const { getAuth } = renderAuthProbe(harness, fetchImpl);
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-1', state: 'state-1', returnPath: '/requests' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-1&state=state-1'));
    });

    harness.clock.now += 3600 * 1000;
    const oldApiCall = getAuth()
      .api.listRequests()
      .catch(() => undefined);
    await waitFor(() => expect(refreshCalls).toBe(1));

    // Old refresh fails, clearing the old session; old API call proceeds unauthenticated and waits.
    oldRefreshGate.resolve(new Response('invalid_grant', { status: 400 }));
    await waitFor(() => expect(requestCalls).toBe(1));

    // User signs in with a new session before the old API 401 arrives.
    backend.roles = ['Administrator'];
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-2', state: 'state-2', returnPath: '/admin/audit' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-2&state=state-2'));
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-in');
    expect(screen.getByTestId('roles')).toHaveTextContent('Administrator');

    oldApi401Gate.resolve(
      new Response(
        JSON.stringify({
          title: 'Authentication required',
          status: 401,
          code: 'AUTHENTICATION_REQUIRED',
          traceId: 't-late-401',
        }),
        { status: 401, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    );
    await act(async () => {
      await oldApiCall;
    });
    expect(screen.getByTestId('status')).toHaveTextContent('signed-in');
    expect(screen.getByTestId('roles')).toHaveTextContent('Administrator');
  });

  it('shares one refresh across concurrent API calls in the same generation', async () => {
    const refreshGate = deferred<Response>();
    let refreshCalls = 0;
    const seenAuthHeaders: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === config.cognito.tokenEndpoint && init?.body instanceof URLSearchParams) {
        if (init.body.get('grant_type') === 'refresh_token') {
          refreshCalls += 1;
          return refreshGate.promise;
        }
      }
      if (url === '/api/session') {
        const headers = new Headers(init?.headers);
        if (headers.get('Authorization') === 'Bearer access-shared-2') {
          return new Response(JSON.stringify({ subject: 'user-1', roles: ['Requester'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      if (url === '/api/requests') {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get('Authorization') ?? '');
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return backend.fetch(input, init);
    };
    const { getAuth } = renderAuthProbe(harness, fetchImpl);
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-1', state: 'state-1', returnPath: '/requests' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-1&state=state-1'));
    });

    harness.clock.now += 3600 * 1000;
    const first = getAuth().api.listRequests();
    const second = getAuth().api.listRequests();
    await waitFor(() => expect(refreshCalls).toBe(1));

    refreshGate.resolve(
      new Response(
        JSON.stringify({
          access_token: 'access-shared-2',
          refresh_token: 'refresh-shared-2',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await act(async () => {
      await Promise.all([first, second]);
    });
    expect(refreshCalls).toBe(1);
    expect(seenAuthHeaders).toEqual(['Bearer access-shared-2', 'Bearer access-shared-2']);
  });

  it('reuses the refreshed token without re-refreshing when another API starts during session reload', async () => {
    const reloadGate = deferred<Response>();
    let refreshCalls = 0;
    let sessionCalls = 0;
    const seenAuthHeaders: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === config.cognito.tokenEndpoint && init?.body instanceof URLSearchParams) {
        if (init.body.get('grant_type') === 'refresh_token') {
          refreshCalls += 1;
          return new Response(
            JSON.stringify({
              access_token: 'access-reloaded-2',
              refresh_token: 'refresh-reloaded-2',
              expires_in: 3600,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }
      if (url === '/api/session') {
        sessionCalls += 1;
        if (sessionCalls === 2) return reloadGate.promise;
      }
      if (url === '/api/requests') {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get('Authorization') ?? '');
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return backend.fetch(input, init);
    };
    const { getAuth } = renderAuthProbe(harness, fetchImpl);
    harness.browser.transactionStorage.setItem(
      'auth.transaction',
      JSON.stringify({ verifier: 'verifier-1', state: 'state-1', returnPath: '/requests' }),
    );
    await act(async () => {
      await getAuth().completeSignIn(new URLSearchParams('code=code-1&state=state-1'));
    });

    harness.clock.now += 3600 * 1000;
    const first = getAuth().api.listRequests();
    await waitFor(() => expect(sessionCalls).toBe(2));

    // Another API request starts while the post-refresh session reload is still pending.
    const duringReload = getAuth().api.listRequests();
    await act(async () => {
      await duringReload;
    });
    expect(refreshCalls).toBe(1);
    expect(seenAuthHeaders).toEqual(['Bearer access-reloaded-2']);

    reloadGate.resolve(
      new Response(JSON.stringify({ subject: 'user-1', roles: ['Requester', 'Approver'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await act(async () => {
      await first;
    });
    expect(refreshCalls).toBe(1);
    expect(seenAuthHeaders).toEqual(['Bearer access-reloaded-2', 'Bearer access-reloaded-2']);
    expect(screen.getByTestId('roles')).toHaveTextContent('Requester,Approver');
  });
});
