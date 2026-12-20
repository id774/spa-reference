// backend/test/application/pagination.test.ts: tests of keyset pagination
//
// Description:
// Pins the opaque cursor behavior of the list operations: ordering, cursor
// round trip, the last page, and rejection of a cursor used on another
// endpoint, request, or filter.
//
// Author: id774 (More info: https://id774.net)
// Source Code: https://github.com/id774/spa-reference
// License: The GPL version 3, or LGPL version 3 (Dual License).
// Contact: idnanashi@gmail.com
//
// Running the tests:
//     Run the whole backend suite:
//         npm run test -w @spa-ref/backend
//
//     Run this file:
//         npm run test -w @spa-ref/backend -- test/application/pagination.test.ts
//
// Test Cases:
//     - Ordering and cursor round trip
//     - No next cursor on the last page
//     - Cursor binding to endpoint, request, and filter
//     - Audit events listed newest first
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - See backend/package.json for workspace dependencies
// - A PostgreSQL-compatible test database (TEST_DATABASE_URL, default
//   postgresql://postgres:postgres@localhost:5432/spa_test)
//
// Version History:
// v1.1 2026-12-20
//      Cover invalid cursor JSON and retain valid cursor behavior.
// v1.0 2026-10-03
//      Initial release.

import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from '../../src/common/cursor.js';
import { createCore } from '../support/core.js';
import { administrator, requester } from '../support/fakes.js';

describe('cursor pagination', () => {
  it('orders by updatedAt desc then id asc and round-trips an opaque cursor', async () => {
    const core = createCore();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const created = await core.requests.create(
        requester,
        { title: `R${i}`, description: '' },
        'r@example.com',
      );
      ids.push(created.id);
      if (i < 3) core.clock.advance(1000); // the last three share one timestamp: tie-break by id
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await core.requests.list(requester, { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    // Newest timestamp first, with equal timestamps ordered by ascending id.
    expect(seen.slice(0, 2)).toEqual(ids.slice(3).sort().slice(0, 2));
  });

  it('omits nextCursor on the last page', async () => {
    const core = createCore();
    await core.requests.create(requester, { title: 'x', description: '' }, 'r@example.com');
    const page = await core.requests.list(requester, { limit: 5 });
    expect(page.nextCursor).toBeUndefined();
  });

  it('rejects a cursor from another endpoint, another request, or another filter', async () => {
    const core = createCore();
    const keyset = {
      at: new Date('2026-01-01T00:00:00Z'),
      id: '00000000-0000-4000-8000-000000000001',
    };
    const requestsCursor = encodeCursor('requests', '', keyset);
    await expect(
      core.audit.list(administrator, { limit: 5, cursor: requestsCursor }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    const attachmentCursor = encodeCursor('attachments', 'request-a', keyset);
    expect(() => decodeCursor(attachmentCursor, 'attachments', 'request-b')).toThrow();
    const auditCursor = encodeCursor('audit', 'req-1', keyset);
    await expect(
      core.audit.list(administrator, {
        limit: 5,
        cursor: auditCursor,
        requestId: '00000000-0000-4000-8000-000000000002',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      core.audit.list(administrator, { limit: 5, cursor: 'not-a-cursor' }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('rejects non-object decoded JSON cursor payloads as validation errors', () => {
    for (const cursor of [
      'bnVsbA', // null
      'W10', // []
      'MA', // 0
      Buffer.from('true', 'utf8').toString('base64url'),
      Buffer.from('"text"', 'utf8').toString('base64url'),
      Buffer.from('{"v":"1"}', 'utf8').toString('base64url'),
    ]) {
      expect(() => decodeCursor(cursor, 'requests', '')).toThrow(
        expect.objectContaining({ code: 'VALIDATION_ERROR' }),
      );
    }
  });

  it('audit lists newest events first', async () => {
    const core = createCore();
    const created = await core.requests.create(
      requester,
      { title: 'x', description: '' },
      'r@example.com',
    );
    core.clock.advance(1000);
    await core.requests.submit(requester, created.id, 1);
    const page = await core.audit.list(administrator, { limit: 10 });
    expect(page.items.map((e) => e.eventType)).toEqual(['REQUEST_SUBMITTED', 'REQUEST_CREATED']);
    const filtered = await core.audit.list(administrator, { limit: 10, requestId: created.id });
    expect(filtered.items).toHaveLength(2);
    await expect(core.audit.list(requester, { limit: 10 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});
