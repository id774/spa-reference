// frontend/src/test/flows.test.tsx: tests of the role workflows
//
// Description:
// Pins the main user flows against the fake backend: the Requester flow from
// draft to submission, attachment metadata rediscovery after a reload, the
// Approver decision flow, and the Administrator lists and audit history.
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
//         npm run test -w @spa-ref/frontend -- src/test/flows.test.tsx
//
// Test Cases:
//     - Requester draft, edit, attach, and submit
//     - Attachment list rebuilt from the list endpoint
//     - Download URL kept until the download has started
//     - Approver approve and reject
//     - Administrator request list and audit filter
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - React 19
// - See frontend/package.json for workspace dependencies
//
// Version History:
// v1.1 2026-12-20
//      Cover download URL revocation timing and concurrent next-page loading.
// v1.0 2026-10-03
//      Initial release.

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePagedList, type PageSource } from '../shared/state/hooks.js';
import { FakeBackend } from './fake-backend.js';
import { createHarness, signIn, type Harness } from './render.js';

let backend: FakeBackend;
let harness: Harness;

beforeEach(() => {
  backend = new FakeBackend();
  harness = createHarness(backend);
  URL.createObjectURL = vi.fn(() => 'blob:test');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});

describe('Requester flow', () => {
  it('creates a draft, edits it, attaches a file, and submits it', async () => {
    await signIn(harness, '/requests');
    expect(await screen.findByText('There are no requests yet.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('link', { name: 'Create Request' }));
    await userEvent.type(await screen.findByLabelText('Title'), '  Laptop  ');
    await userEvent.type(screen.getByLabelText('Description'), 'Need one');
    await userEvent.click(screen.getByRole('button', { name: 'Create draft' }));

    expect(await screen.findByRole('heading', { name: 'Request Detail' })).toBeInTheDocument();
    expect(screen.getByText('DRAFT')).toBeInTheDocument();
    expect(backend.requests[0]?.title).toBe('Laptop'); // trimmed like the API does

    await userEvent.clear(screen.getByLabelText('Title'));
    await userEvent.type(screen.getByLabelText('Title'), 'Laptop Pro');
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText('Draft saved.')).toBeInTheDocument();
    expect(backend.requests[0]).toMatchObject({ title: 'Laptop Pro', version: 2 });

    const file = new File(['%PDF-1.4'], 'quote.pdf', { type: 'application/pdf' });
    await userEvent.upload(screen.getByLabelText('Attach a file'), file);
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect(await screen.findByText('Attachment uploaded.')).toBeInTheDocument();
    expect(await screen.findByText('quote.pdf')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Request submitted.')).toBeInTheDocument();
    expect(screen.getByText('SUBMITTED')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Attach a file')).not.toBeInTheDocument();
  });

  it('validates the form like the API before calling it', async () => {
    await signIn(harness, '/requests/new');
    await userEvent.click(await screen.findByRole('button', { name: 'Create draft' }));
    expect(await screen.findByText('Enter a title.')).toBeInTheDocument();
    expect(backend.calls).not.toContain('POST /api/requests');
  });

  it('shows the problem and its trace reference when an API call fails', async () => {
    await signIn(harness, '/requests/00000000-0000-4000-8000-0000000000ff');
    expect(await screen.findByText('Request not found')).toBeInTheDocument();
  });
});

describe('attachment metadata rediscovery', () => {
  it('rebuilds the attachment list from the list endpoint after a reload, without any upload response', async () => {
    const request = backend.seedRequest({ status: 'DRAFT' });
    backend.attachments.set(request.id, [
      {
        id: backend.nextId(),
        requestId: request.id,
        fileName: 'one.pdf',
        mediaType: 'application/pdf',
        sizeBytes: 10,
        uploadedBy: 'user-1',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: backend.nextId(),
        requestId: request.id,
        fileName: 'two.txt',
        mediaType: 'text/plain',
        sizeBytes: 2048,
        uploadedBy: 'user-1',
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    await signIn(harness, `/requests/${request.id}`);
    expect(await screen.findByText('one.pdf')).toBeInTheDocument();
    expect(screen.getByText('two.txt')).toBeInTheDocument();
    expect(backend.calls).toContain(`GET /api/requests/${request.id}/attachments`);
    expect(backend.calls.some((c) => c.startsWith('POST /api'))).toBe(false);

    // Download uses the identifier from the list metadata.
    await userEvent.click(screen.getByRole('button', { name: 'Download one.pdf' }));
    await waitFor(() =>
      expect(
        backend.calls.some((c) => /GET \/api\/requests\/[^/]+\/attachments\/[^/]+$/.test(c)),
      ).toBe(true),
    );
  });

  it('re-fetches the attachment list after an upload instead of trusting the upload response', async () => {
    const request = backend.seedRequest();
    await signIn(harness, `/requests/${request.id}`);
    await screen.findByText('No attachments');
    const listCallsBefore = backend.calls.filter(
      (c) => c.endsWith('/attachments') && c.startsWith('GET'),
    ).length;
    await userEvent.upload(
      screen.getByLabelText('Attach a file'),
      new File(['hi'], 'note.txt', { type: 'text/plain' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect(await screen.findByText('note.txt')).toBeInTheDocument();
    const listCallsAfter = backend.calls.filter(
      (c) => c.endsWith('/attachments') && c.startsWith('GET'),
    ).length;
    expect(listCallsAfter).toBe(listCallsBefore + 1);
  });

  it('shows the attachments on the review screen for an Approver', async () => {
    backend.roles = ['Approver'];
    const request = backend.seedRequest({ requesterId: 'someone-else', status: 'SUBMITTED' });
    backend.attachments.set(request.id, [
      {
        id: backend.nextId(),
        requestId: request.id,
        fileName: 'evidence.pdf',
        mediaType: 'application/pdf',
        sizeBytes: 5,
        uploadedBy: 'someone-else',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    await signIn(harness, `/requests/${request.id}`);
    expect(await screen.findByText('evidence.pdf')).toBeInTheDocument();
    expect(screen.queryByLabelText('Attach a file')).not.toBeInTheDocument();
  });

  it('keeps the download URL until the browser has started the download', async () => {
    const request = backend.seedRequest({ status: 'DRAFT' });
    backend.attachments.set(request.id, [
      {
        id: backend.nextId(),
        requestId: request.id,
        fileName: 'one.pdf',
        mediaType: 'application/pdf',
        sizeBytes: 10,
        uploadedBy: 'user-1',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    let revokedRightAfterClick: boolean | undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      queueMicrotask(() => {
        revokedRightAfterClick = vi.mocked(URL.revokeObjectURL).mock.calls.length > 0;
      });
    });
    await signIn(harness, `/requests/${request.id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Download one.pdf' }));
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test'));
    expect(revokedRightAfterClick).toBe(false);
  });
});

describe('Approver flow', () => {
  it('opens a submitted request from the queue and approves it with a comment', async () => {
    backend.roles = ['Approver'];
    const request = backend.seedRequest({
      requesterId: 'someone-else',
      status: 'SUBMITTED',
      title: 'Server rack',
    });
    await signIn(harness, '/approvals');
    expect(await screen.findByRole('heading', { name: 'Approval Queue' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('link', { name: 'Server rack' }));
    expect(await screen.findByRole('heading', { name: 'Request Review' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    const dialog = screen.getByRole('dialog', { name: 'Approve request' });
    await userEvent.type(within(dialog).getByLabelText('Comment (optional)'), 'Looks fine');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Request approved.')).toBeInTheDocument();
    expect(screen.getByText('APPROVED')).toBeInTheDocument();
    expect(backend.calls).toContain(`POST /api/requests/${request.id}/approve`);
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('rejects a request', async () => {
    backend.roles = ['Approver'];
    const request = backend.seedRequest({ requesterId: 'someone-else', status: 'SUBMITTED' });
    await signIn(harness, `/requests/${request.id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    await userEvent.click(
      within(screen.getByRole('dialog', { name: 'Reject request' })).getByRole('button', {
        name: 'Confirm',
      }),
    );
    expect(await screen.findByText('Request rejected.')).toBeInTheDocument();
  });

  it('shows an empty queue', async () => {
    backend.roles = ['Approver'];
    await signIn(harness, '/approvals');
    expect(await screen.findByText('No requests are waiting for a decision.')).toBeInTheDocument();
  });
});

describe('Administrator flow', () => {
  it('lists all requests and the audit history, and filters by request ID', async () => {
    backend.roles = ['Administrator'];
    const request = backend.seedRequest({ requesterId: 'someone-else' });
    backend.audit = [
      {
        id: backend.nextId(),
        requestId: request.id,
        eventType: 'REQUEST_CREATED',
        actorId: 'someone-else',
        fromState: null,
        toState: 'DRAFT',
        occurredAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    await signIn(harness, '/requests');
    expect(await screen.findByRole('heading', { name: 'All Requests' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Create Request' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Audit' }));
    expect(await screen.findByText('REQUEST_CREATED')).toBeInTheDocument();
    expect(screen.getByText('— → DRAFT')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Request ID'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Filter' }));
    expect(await screen.findByText('Enter a request ID in UUID format.')).toBeInTheDocument();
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('paged list single-flight loading', () => {
  it('sends one request for repeated Load more clicks, shows busy state, and appends rows once', async () => {
    const pageTwoGate = deferred<Response>();
    const pageTwoCalls: string[] = [];
    const baseFetch = backend.fetch.bind(backend);
    backend.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/requests') {
        return jsonResponse({
          items: [
            {
              id: '00000000-0000-4000-8000-000000000001',
              title: 'First request',
              description: '',
              status: 'DRAFT',
              requesterId: 'user-1',
              version: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextCursor: 'cursor-1',
        });
      }
      if (url === '/api/requests?cursor=cursor-1') {
        pageTwoCalls.push(url);
        return pageTwoGate.promise;
      }
      return baseFetch(input, init);
    };

    await signIn(harness, '/requests');
    expect(await screen.findByText('First request')).toBeInTheDocument();
    const loadMore = screen.getByRole('button', { name: 'Load more' });
    expect(loadMore).not.toBeDisabled();

    fireEvent.click(loadMore);
    fireEvent.click(loadMore);
    fireEvent.click(loadMore);

    await waitFor(() => expect(pageTwoCalls).toHaveLength(1));
    expect(loadMore).toBeDisabled();
    expect(loadMore).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      pageTwoGate.resolve(
        jsonResponse({
          items: [
            {
              id: '00000000-0000-4000-8000-000000000002',
              title: 'Second request',
              description: '',
              status: 'DRAFT',
              requesterId: 'user-1',
              version: 1,
              createdAt: '2026-01-02T00:00:00.000Z',
              updatedAt: '2026-01-02T00:00:00.000Z',
            },
          ],
          nextCursor: 'cursor-2',
        }),
      );
    });

    expect(await screen.findByText('Second request')).toBeInTheDocument();
    expect(screen.getAllByText('Second request')).toHaveLength(1);
    expect(pageTwoCalls).toHaveLength(1);
    expect(loadMore).not.toBeDisabled();
    expect(loadMore).not.toHaveAttribute('aria-busy', 'true');
  });

  it('discards a stale next-page response when the filter changes and supports retry after failure', async () => {
    backend.roles = ['Administrator'];
    const stalePageGate = deferred<Response>();
    const filterId = '00000000-0000-4000-8000-000000000099';
    let filteredSecondPageAttempts = 0;
    const baseFetch = backend.fetch.bind(backend);
    backend.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/admin/audit') {
        return jsonResponse({
          items: [
            {
              id: '00000000-0000-4000-8000-000000000010',
              requestId: '00000000-0000-4000-8000-000000000011',
              eventType: 'REQUEST_CREATED',
              actorId: 'u-1',
              fromState: null,
              toState: 'DRAFT',
              occurredAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextCursor: 'audit-cursor-1',
        });
      }
      if (url === '/api/admin/audit?cursor=audit-cursor-1') {
        return stalePageGate.promise;
      }
      if (url === `/api/admin/audit?requestId=${filterId}`) {
        return jsonResponse({
          items: [
            {
              id: '00000000-0000-4000-8000-000000000020',
              requestId: filterId,
              eventType: 'REQUEST_SUBMITTED',
              actorId: 'u-2',
              fromState: 'DRAFT',
              toState: 'SUBMITTED',
              occurredAt: '2026-01-02T00:00:00.000Z',
            },
          ],
          nextCursor: 'filtered-cursor-1',
        });
      }
      if (url === `/api/admin/audit?requestId=${filterId}&cursor=filtered-cursor-1`) {
        filteredSecondPageAttempts += 1;
        if (filteredSecondPageAttempts === 1) {
          return new Response(
            JSON.stringify({
              title: 'Internal error',
              status: 500,
              code: 'INTERNAL_ERROR',
              traceId: 't-fail',
            }),
            { status: 500, headers: { 'Content-Type': 'application/problem+json' } },
          );
        }
        return jsonResponse({
          items: [
            {
              id: '00000000-0000-4000-8000-000000000021',
              requestId: filterId,
              eventType: 'REQUEST_APPROVED',
              actorId: 'u-3',
              fromState: 'SUBMITTED',
              toState: 'APPROVED',
              occurredAt: '2026-01-03T00:00:00.000Z',
            },
          ],
        });
      }
      return baseFetch(input, init);
    };

    await signIn(harness, '/admin/audit');
    expect(await screen.findByText('REQUEST_CREATED')).toBeInTheDocument();
    const loadMore = screen.getByRole('button', { name: 'Load more' });
    fireEvent.click(loadMore);
    expect(loadMore).toBeDisabled();

    // Change filter while the unfiltered next-page request is still in flight.
    await userEvent.type(screen.getByLabelText('Request ID'), filterId);
    await userEvent.click(screen.getByRole('button', { name: 'Filter' }));
    expect(await screen.findByText('REQUEST_SUBMITTED')).toBeInTheDocument();

    // Stale unfiltered page arrives and must be discarded.
    await act(async () => {
      stalePageGate.resolve(
        jsonResponse({
          items: [
            {
              id: '00000000-0000-4000-8000-000000000099',
              requestId: '00000000-0000-4000-8000-000000000012',
              eventType: 'REQUEST_REJECTED',
              actorId: 'u-stale',
              fromState: 'SUBMITTED',
              toState: 'REJECTED',
              occurredAt: '2026-01-01T01:00:00.000Z',
            },
          ],
        }),
      );
    });
    expect(screen.queryByText('REQUEST_REJECTED')).not.toBeInTheDocument();

    // First retry of filtered next page fails, clears busy, and retains existing items.
    const filteredLoadMore = screen.getByRole('button', { name: 'Load more' });
    expect(filteredLoadMore).not.toBeDisabled();
    await userEvent.click(filteredLoadMore);
    expect(await screen.findByText('Internal error')).toBeInTheDocument();
    expect(screen.getByText('REQUEST_SUBMITTED')).toBeInTheDocument();
    expect(filteredLoadMore).not.toBeDisabled();

    // Second attempt succeeds and appends the row.
    await userEvent.click(filteredLoadMore);
    expect(await screen.findByText('REQUEST_APPROVED')).toBeInTheDocument();
    expect(filteredSecondPageAttempts).toBe(2);
  });

  it('disables Load more on the approval queue and attachments panel while loading', async () => {
    backend.roles = ['Approver'];
    const approvalGate = deferred<Response>();
    const attachmentGate = deferred<Response>();
    const req = backend.seedRequest({
      requesterId: 'someone-else',
      status: 'SUBMITTED',
      title: 'Queued item',
    });
    const baseFetch = backend.fetch.bind(backend);
    backend.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/approvals') {
        return jsonResponse({ items: [req], nextCursor: 'app-cursor-1' });
      }
      if (url === '/api/approvals?cursor=app-cursor-1') {
        return approvalGate.promise;
      }
      if (url === `/api/requests/${req.id}/attachments`) {
        return jsonResponse({
          items: [
            {
              id: '00000000-0000-4000-8000-000000000031',
              requestId: req.id,
              fileName: 'first.pdf',
              mediaType: 'application/pdf',
              sizeBytes: 10,
              uploadedBy: 'someone-else',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextCursor: 'att-cursor-1',
        });
      }
      if (url === `/api/requests/${req.id}/attachments?cursor=att-cursor-1`) {
        return attachmentGate.promise;
      }
      return baseFetch(input, init);
    };

    const { unmount } = await signIn(harness, '/approvals');
    expect(await screen.findByText('Queued item')).toBeInTheDocument();
    const approvalButton = screen.getByRole('button', { name: 'Load more' });
    fireEvent.click(approvalButton);
    expect(approvalButton).toBeDisabled();
    expect(approvalButton).toHaveAttribute('aria-busy', 'true');
    await act(async () => {
      approvalGate.resolve(jsonResponse({ items: [] }));
    });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument(),
    );
    unmount();

    await signIn(harness, `/requests/${req.id}`);
    expect(await screen.findByText('first.pdf')).toBeInTheDocument();
    const attachmentButton = screen.getByRole('button', { name: 'Load more attachments' });
    fireEvent.click(attachmentButton);
    expect(attachmentButton).toBeDisabled();
    expect(attachmentButton).toHaveAttribute('aria-busy', 'true');
    await act(async () => {
      attachmentGate.resolve(jsonResponse({ items: [] }));
    });
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Load more attachments' }),
      ).not.toBeInTheDocument(),
    );
  });

  it('assigns a new generation on A -> B -> A filter changes so stale success, failure, and finally do not corrupt the returned A list', async () => {
    function PagedProbe({
      filter,
      loadPage,
    }: {
      filter: string;
      loadPage: (cursor: string | undefined) => Promise<PageSource<string>>;
    }) {
      const list = usePagedList(loadPage, filter);
      return (
        <div>
          <span data-testid="state">{list.state}</span>
          <span data-testid="items">{list.items.join(',')}</span>
          <span data-testid="error">{list.error ? String(list.error) : ''}</span>
          <span data-testid="busy">{String(list.loadingMore)}</span>
          <button
            type="button"
            disabled={!list.hasMore || list.loadingMore}
            onClick={() => void list.loadMore()}
          >
            Load more
          </button>
          <button type="button" onClick={list.reload}>
            Reload
          </button>
        </div>
      );
    }

    // R02-T01: stale A loadMore resolves after A -> B -> A and must not contaminate returned A.
    const firstAMoreGate = deferred<PageSource<string>>();
    let aMoreCalls = 0;
    const loadPageT01 = vi.fn(async (cursor: string | undefined): Promise<PageSource<string>> => {
      if (cursor === undefined) {
        return { items: [`page1-${aMoreCalls}`], nextCursor: 'cursor-a' };
      }
      aMoreCalls += 1;
      if (aMoreCalls === 1) return firstAMoreGate.promise;
      return { items: ['fresh-a2'] };
    });

    const view1 = render(<PagedProbe filter="A" loadPage={loadPageT01} />);
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('page1-0'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(aMoreCalls).toBe(1));

    view1.rerender(<PagedProbe filter="B" loadPage={loadPageT01} />);
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('page1-1'));
    view1.rerender(<PagedProbe filter="A" loadPage={loadPageT01} />);
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('page1-1'));

    await act(async () => {
      firstAMoreGate.resolve({ items: ['stale-a2'] });
    });
    expect(screen.getByTestId('items')).toHaveTextContent('page1-1');
    expect(screen.getByTestId('items')).not.toHaveTextContent('stale-a2');
    view1.unmount();

    // R02-T02: stale A loadMore rejects after A -> B -> A and must not change items or error.
    const staleRejectGate = deferred<PageSource<string>>();
    let rejectMoreCalls = 0;
    const loadPageT02 = vi.fn(async (cursor: string | undefined): Promise<PageSource<string>> => {
      if (cursor === undefined) return { items: ['current-a1'], nextCursor: 'cursor-a' };
      rejectMoreCalls += 1;
      return staleRejectGate.promise;
    });

    const view2 = render(<PagedProbe filter="A" loadPage={loadPageT02} />);
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('current-a1'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(rejectMoreCalls).toBe(1));

    view2.rerender(<PagedProbe filter="B" loadPage={loadPageT02} />);
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'));
    view2.rerender(<PagedProbe filter="A" loadPage={loadPageT02} />);
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('current-a1'));

    await act(async () => {
      staleRejectGate.reject(new Error('stale failure'));
    });
    expect(screen.getByTestId('items')).toHaveTextContent('current-a1');
    expect(screen.getByTestId('error')).toHaveTextContent('');
    expect(screen.getByTestId('state')).toHaveTextContent('ready');
    view2.unmount();

    // R02-T03 & R02-T04: stale A loadMore finishing during returned A loadMore preserves busy & single-flight.
    const oldAMoreGate = deferred<PageSource<string>>();
    const newAMoreGate = deferred<PageSource<string>>();
    let moreAttempts = 0;
    const loadPageT03 = vi.fn(async (cursor: string | undefined): Promise<PageSource<string>> => {
      if (cursor === undefined) return { items: ['a1'], nextCursor: 'cursor-a' };
      moreAttempts += 1;
      return moreAttempts === 1 ? oldAMoreGate.promise : newAMoreGate.promise;
    });

    const view3 = render(<PagedProbe filter="A" loadPage={loadPageT03} />);
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('a1'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(moreAttempts).toBe(1));

    view3.rerender(<PagedProbe filter="B" loadPage={loadPageT03} />);
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'));
    view3.rerender(<PagedProbe filter="A" loadPage={loadPageT03} />);
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('a1'));

    // Start loadMore on the returned A generation.
    const loadMoreBtn = screen.getByRole('button', { name: 'Load more' });
    fireEvent.click(loadMoreBtn);
    await waitFor(() => expect(moreAttempts).toBe(2));
    expect(screen.getByTestId('busy')).toHaveTextContent('true');

    // Finish the stale A loadMore; busy and exclusion for the current A generation must stay active.
    await act(async () => {
      oldAMoreGate.resolve({ items: ['stale-a2'] });
    });
    expect(screen.getByTestId('busy')).toHaveTextContent('true');
    expect(loadMoreBtn).toBeDisabled();

    // R02-T04: Clicking Load more again while busy must not issue a duplicate request.
    fireEvent.click(loadMoreBtn);
    expect(moreAttempts).toBe(2);

    await act(async () => {
      newAMoreGate.resolve({ items: ['new-a2'] });
    });
    expect(await screen.findByText('a1,new-a2')).toBeInTheDocument();
    expect(screen.getByTestId('busy')).toHaveTextContent('false');
    view3.unmount();
  });

  it('discards stale loadMore after reload with the same filter and avoids state updates after unmount', async () => {
    function PagedProbe({
      filter,
      loadPage,
    }: {
      filter: string;
      loadPage: (cursor: string | undefined) => Promise<PageSource<string>>;
    }) {
      const list = usePagedList(loadPage, filter);
      return (
        <div>
          <span data-testid="items">{list.items.join(',')}</span>
          <button type="button" onClick={() => void list.loadMore()}>
            Load more
          </button>
          <button type="button" onClick={list.reload}>
            Reload
          </button>
        </div>
      );
    }

    // R02-T05: reload with same filter while loadMore is pending discards stale loadMore.
    const staleReloadGate = deferred<PageSource<string>>();
    let initialCalls = 0;
    const loadPageT05 = vi.fn(async (cursor: string | undefined): Promise<PageSource<string>> => {
      if (cursor === undefined) {
        initialCalls += 1;
        return { items: [`init-${initialCalls}`], nextCursor: 'cursor-1' };
      }
      return staleReloadGate.promise;
    });

    const view5 = render(<PagedProbe filter="same" loadPage={loadPageT05} />);
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('init-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('init-2'));

    await act(async () => {
      staleReloadGate.resolve({ items: ['stale-after-reload'] });
    });
    expect(screen.getByTestId('items')).toHaveTextContent('init-2');
    view5.unmount();

    // R02-T07: unmounting during initial fetch or loadMore causes no post-unmount state updates.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const initialGate = deferred<PageSource<string>>();
    const viewInit = render(
      <PagedProbe filter="unmount-init" loadPage={() => initialGate.promise} />,
    );
    viewInit.unmount();
    await act(async () => {
      initialGate.resolve({ items: ['late-init'] });
    });

    const moreGate = deferred<PageSource<string>>();
    const loadPageMore = vi.fn(async (cursor: string | undefined): Promise<PageSource<string>> => {
      if (cursor === undefined) return { items: ['first'], nextCursor: 'c1' };
      return moreGate.promise;
    });
    const viewMore = render(<PagedProbe filter="unmount-more" loadPage={loadPageMore} />);
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('first'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    viewMore.unmount();
    await act(async () => {
      moreGate.resolve({ items: ['late-more'] });
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
