// frontend/src/shared/state/hooks.ts: data loading hooks
//
// Description:
// Small hooks for loading data: useResource for a value loaded on mount and
// when its key changes, and usePagedList for a cursor-paginated list loaded
// page by page on demand. Until a load finishes for the current key, the state
// is loading.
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
//      Keep next-page requests single-flight and discard stale page results.
// v1.0 2026-10-03
//      Initial release.

import { useCallback, useEffect, useRef, useState } from 'react';

export type Resource<T> =
  { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; data: T };

/** Keeps the latest callback available to effects without re-running them. */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

/**
 * Loads a value on mount and whenever `key` changes or `reload` is called.
 * Until the load for the current key finishes, the resource is `loading`.
 */
export function useResource<T>(load: () => Promise<T>, key: string) {
  const loadRef = useLatest(load);
  const [version, setVersion] = useState(0);
  const token = `${key}#${version}`;
  const [stored, setStored] = useState<{ token: string; value: Resource<T> } | null>(null);

  useEffect(() => {
    let active = true;
    loadRef
      .current()
      .then((data) => active && setStored({ token, value: { state: 'ready', data } }))
      .catch((error: unknown) => active && setStored({ token, value: { state: 'error', error } }));
    return () => {
      active = false;
    };
  }, [token, loadRef]);

  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const set = useCallback(
    (data: T) => setStored({ token, value: { state: 'ready', data } }),
    [token],
  );
  const resource: Resource<T> =
    stored !== null && stored.token === token ? stored.value : { state: 'loading' };
  return { resource, reload, set };
}

export interface PageSource<T> {
  items: T[];
  nextCursor?: string | undefined;
}

interface PagedState<T> {
  generation: number;
  items: T[];
  nextCursor: string | undefined;
  error: unknown;
  failed: boolean;
}

/** A cursor-paginated list: the first page on mount, further pages on demand. */
export function usePagedList<T>(
  loadPage: (cursor: string | undefined) => Promise<PageSource<T>>,
  key: string,
) {
  const loadRef = useLatest(loadPage);
  const [epoch, setEpoch] = useState(() => ({ key, generation: 1 }));
  let generation = epoch.generation;
  if (epoch.key !== key) {
    generation = epoch.generation + 1;
    setEpoch({ key, generation });
  }
  const [stored, setStored] = useState<PagedState<T> | null>(null);
  const [loadingMoreGeneration, setLoadingMoreGeneration] = useState<number | null>(null);
  const loadingMoreRef = useRef<number | null>(null);
  const activeGenerationRef = useRef(generation);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeGenerationRef.current = generation;
    let active = true;
    loadRef
      .current(undefined)
      .then((page) => {
        if (active && mountedRef.current && activeGenerationRef.current === generation) {
          setStored({
            generation,
            items: page.items,
            nextCursor: page.nextCursor,
            error: null,
            failed: false,
          });
        }
      })
      .catch((error: unknown) => {
        if (active && mountedRef.current && activeGenerationRef.current === generation) {
          setStored({ generation, items: [], nextCursor: undefined, error, failed: true });
        }
      });
    return () => {
      active = false;
    };
  }, [generation, loadRef]);

  const current = stored !== null && stored.generation === generation ? stored : null;
  const nextCursor = current?.nextCursor;
  const loadingMore = loadingMoreGeneration === generation;

  const loadMore = useCallback(async () => {
    if (nextCursor === undefined || loadingMoreRef.current === generation) return;
    loadingMoreRef.current = generation;
    setLoadingMoreGeneration(generation);
    try {
      const page = await loadRef.current(nextCursor);
      if (!mountedRef.current || activeGenerationRef.current !== generation) return;
      setStored((previous) =>
        previous === null || previous.generation !== generation
          ? previous
          : {
              ...previous,
              items: [...previous.items, ...page.items],
              nextCursor: page.nextCursor,
              error: null,
              failed: false,
            },
      );
    } catch (error) {
      if (!mountedRef.current || activeGenerationRef.current !== generation) return;
      setStored((previous) =>
        previous === null || previous.generation !== generation
          ? previous
          : { ...previous, error, failed: true },
      );
    } finally {
      if (loadingMoreRef.current === generation) {
        loadingMoreRef.current = null;
      }
      if (mountedRef.current) {
        setLoadingMoreGeneration((activeGeneration) =>
          activeGeneration === generation ? null : activeGeneration,
        );
      }
    }
  }, [generation, loadRef, nextCursor]);

  const reload = useCallback(
    () =>
      setEpoch((currentEpoch) => ({
        key: currentEpoch.key,
        generation: currentEpoch.generation + 1,
      })),
    [],
  );
  const state: 'loading' | 'ready' | 'error' =
    current === null ? 'loading' : current.failed ? 'error' : 'ready';
  return {
    items: current?.items ?? [],
    hasMore: nextCursor !== undefined,
    loadingMore,
    state,
    error: current?.error ?? null,
    loadMore,
    reload,
  };
}
