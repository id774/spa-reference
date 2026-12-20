// frontend/src/shared/auth/token-store.ts: in-memory token store
//
// Description:
// Holds the access and refresh tokens in browser memory only. They are never
// written to localStorage, sessionStorage, IndexedDB, or a cookie, so a page
// reload loses them by design.
//
// It also carries the single in-flight refresh so that concurrent requests
// share one token request.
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
//      Track authentication generations to reject stale asynchronous updates.
// v1.0 2026-10-03
//      Initial release.

export interface Tokens {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface RefreshEntry {
  generation: number;
  promise: Promise<number | null>;
}

/**
 * Tokens live in this object only, that is, in browser memory. They are never
 * written to localStorage, sessionStorage, IndexedDB, or a cookie, so a page
 * reload loses them by design.
 */
export class TokenStore {
  private tokens: Tokens | null = null;
  private generation = 0;
  /** The single in-flight refresh, so concurrent requests share one token request. */
  refreshing: RefreshEntry | null = null;

  currentGeneration(): number {
    return this.generation;
  }

  getRefreshing(): RefreshEntry | null {
    return this.refreshing;
  }

  setRefreshing(entry: RefreshEntry): void {
    this.refreshing = entry;
  }

  clearRefreshing(promise: Promise<number | null>): void {
    if (this.refreshing?.promise === promise) {
      this.refreshing = null;
    }
  }

  /** Starts a new authentication generation and detaches any prior refresh. */
  advance(): number {
    this.generation += 1;
    this.refreshing = null;
    return this.generation;
  }

  get(): Tokens | null {
    return this.tokens;
  }

  snapshot(): { accessToken: string | null; generation: number } {
    return {
      accessToken: this.tokens?.accessToken ?? null,
      generation: this.generation,
    };
  }

  set(tokens: Tokens): number {
    this.generation += 1;
    this.tokens = tokens;
    return this.generation;
  }

  clear(): number {
    this.generation += 1;
    this.tokens = null;
    this.refreshing = null;
    return this.generation;
  }
}
