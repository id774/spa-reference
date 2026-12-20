// backend/test/http/attachments.test.ts: tests of the attachment HTTP behavior
//
// Description:
// Pins the attachment endpoints over HTTP: upload, listing, and download with
// safe headers, invalid upload statuses, multipart requirements, role,
// ownership, and state rules, storage failure mapping, and download
// visibility.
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
//         npm run test -w @spa-ref/backend -- test/http/attachments.test.ts
//
// Test Cases:
//     - Upload, list, and download with safe headers
//     - Invalid uploads and documented statuses
//     - Multipart requirements
//     - Role, ownership, and state enforcement
//     - Storage failures mapped to 503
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
//      Cover multipart validation, cursor precedence, upload cleanup, client
//      disconnects, and safe download behavior.
// v1.0 2026-10-03
//      Initial release.

import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SERVICES, type AppServices } from '../../src/bff/app-services.js';
import { AttachmentsController } from '../../src/bff/controllers/attachments.controller.js';
import { createTestApp, type TestHarness } from '../support/app.js';
import { expectContract } from '../support/contract.js';

const PDF = Buffer.from('%PDF-1.4 hello');
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('x'),
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg')]);
const UTF8_TEXT = Buffer.from('hello utf-8 こんにちは', 'utf8');

function rawMultipart(
  boundary: string,
  parts: Array<{ headers: string[]; body: Buffer | string }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'utf8'));
    for (const header of part.headers) {
      chunks.push(Buffer.from(`${header}\r\n`, 'utf8'));
    }
    chunks.push(Buffer.from('\r\n', 'utf8'));
    chunks.push(typeof part.body === 'string' ? Buffer.from(part.body, 'utf8') : part.body);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat(chunks);
}

describe('attachment HTTP behavior', () => {
  let h: TestHarness;
  let requestId: string;
  let uploadTmpDir: string;
  let previousTmpDir: string | undefined;
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const api = () => request(h.app.getHttpServer());

  beforeEach(async () => {
    previousTmpDir = process.env['TMPDIR'];
    uploadTmpDir = await mkdtemp(join(tmpdir(), 'spa-ref-upload-'));
    process.env['TMPDIR'] = uploadTmpDir;
    h = await createTestApp(undefined, { maxBytes: 64 });
    const created = await api()
      .post('/api/requests')
      .set(as('tok-requester'))
      .send({ title: 'T', description: '' });
    requestId = created.body.id as string;
  });
  afterEach(async () => {
    await h.app.close();
    if (previousTmpDir === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = previousTmpDir;
    await rm(uploadTmpDir, { recursive: true, force: true });
  });

  const upload = (
    token: string,
    file: Buffer,
    filename: string,
    contentType: string,
    id = requestId,
  ) =>
    api()
      .post(`/api/requests/${id}/attachments`)
      .set(as(token))
      .attach('file', file, { filename, contentType });

  it('uploads, lists, and downloads with safe headers (rediscovery without the upload response)', async () => {
    const res = await upload('tok-requester', PDF, 'doc.pdf', 'application/pdf');
    expect(res.status).toBe(201);
    expectContract('POST', '/api/requests/{requestId}/attachments', res);
    expect(res.body).toMatchObject({
      fileName: 'doc.pdf',
      mediaType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    expect(res.body).not.toHaveProperty('objectKey');

    // Rediscover from the list endpoint alone, as the SPA does after a reload.
    const list = await api().get(`/api/requests/${requestId}/attachments`).set(as('tok-requester'));
    expect(list.status).toBe(200);
    expectContract('GET', '/api/requests/{requestId}/attachments', list);
    const [attachment] = list.body.items as Array<{ id: string }>;
    expect(attachment?.id).toBe(res.body.id);

    const download = await api()
      .get(`/api/requests/${requestId}/attachments/${attachment?.id}`)
      .set(as('tok-requester'))
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(download.status).toBe(200);
    expect(Buffer.from(download.body as Buffer).equals(PDF)).toBe(true);
    expect(download.headers['content-type']).toContain('application/pdf');
    expect(download.headers['content-length']).toBe(String(PDF.length));
    expect(download.headers['content-disposition']).toMatch(
      /^attachment; filename="doc\.pdf"; filename\*=UTF-8''doc\.pdf$/,
    );
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(download.headers['cache-control']).toBe('private, no-store');
  });

  it('rejects invalid uploads with the documented statuses', async () => {
    const cases: Array<[string, Buffer, string, string, number, string]> = [
      ['unsupported type', PDF, 'a.zip', 'application/zip', 415, 'UNSUPPORTED_MEDIA_TYPE'],
      ['signature mismatch', PNG, 'a.pdf', 'application/pdf', 415, 'UNSUPPORTED_MEDIA_TYPE'],
      ['extension mismatch', PDF, 'a.png', 'application/pdf', 415, 'UNSUPPORTED_MEDIA_TYPE'],
      ['zero-byte', Buffer.alloc(0), 'a.pdf', 'application/pdf', 400, 'VALIDATION_ERROR'],
      ['control character in name', PDF, 'a\u0007.pdf', 'application/pdf', 400, 'VALIDATION_ERROR'],
      [
        'too large',
        Buffer.concat([PDF, Buffer.alloc(100)]),
        'a.pdf',
        'application/pdf',
        413,
        'PAYLOAD_TOO_LARGE',
      ],
    ];
    for (const [label, file, name, type, status, code] of cases) {
      const res = await upload('tok-requester', file, name, type);
      expect(res.status, label).toBe(status);
      expect(res.body.code, label).toBe(code);
      expectContract('POST', '/api/requests/{requestId}/attachments', res);
    }
    expect(h.storage.objects.size).toBe(0);
  });

  it('requires multipart/form-data and a file part', async () => {
    const json = await api()
      .post(`/api/requests/${requestId}/attachments`)
      .set(as('tok-requester'))
      .send({ a: 1 });
    expect(json.status).toBe(415);
    const noFile = await api()
      .post(`/api/requests/${requestId}/attachments`)
      .set(as('tok-requester'))
      .field('x', 'y');
    expect(noFile.status).toBe(400);
  });

  it('enforces role, ownership, and state, returning 401 first for unauthenticated callers', async () => {
    expect((await upload('tok-approver', PDF, 'a.pdf', 'application/pdf')).status).toBe(403);
    expect((await upload('tok-other', PDF, 'a.pdf', 'application/pdf')).status).toBe(403);
    const unauthenticated = await api()
      .post(`/api/requests/${requestId}/attachments`)
      .attach('file', PDF, { filename: 'a.pdf', contentType: 'application/pdf' });
    expect(unauthenticated.status).toBe(401);
    await api()
      .post(`/api/requests/${requestId}/submit`)
      .set(as('tok-requester'))
      .send({ version: 1 });
    const late = await upload('tok-requester', PDF, 'a.pdf', 'application/pdf');
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('REQUEST_INVALID_STATE');
    const missing = await upload(
      'tok-requester',
      PDF,
      'a.pdf',
      'application/pdf',
      '00000000-0000-4000-8000-0000000000ff',
    );
    expect(missing.status).toBe(404);
  });

  it('maps object storage failures to 503', async () => {
    h.storage.failPut = true;
    const res = await upload('tok-requester', PDF, 'a.pdf', 'application/pdf');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('OBJECT_STORAGE_UNAVAILABLE');
    expectContract('POST', '/api/requests/{requestId}/attachments', res);
  });

  it('applies download visibility and path consistency', async () => {
    const uploaded = await upload('tok-requester', PDF, 'a.pdf', 'application/pdf');
    const id = uploaded.body.id as string;
    const path = `/api/requests/${requestId}/attachments/${id}`;
    expect((await api().get(path).set(as('tok-approver'))).status).toBe(403);
    expect((await api().get(path).set(as('tok-other'))).status).toBe(403);
    expect((await api().get(path).set(as('tok-admin'))).status).toBe(200);
    await api()
      .post(`/api/requests/${requestId}/submit`)
      .set(as('tok-requester'))
      .send({ version: 1 });
    expect((await api().get(path).set(as('tok-approver'))).status).toBe(200);
    expect(
      (await api().get(`/api/requests/${requestId}/attachments`).set(as('tok-approver'))).status,
    ).toBe(200);

    const other = await api()
      .post('/api/requests')
      .set(as('tok-requester'))
      .send({ title: 'O', description: '' });
    const mismatch = await api()
      .get(`/api/requests/${other.body.id}/attachments/${id}`)
      .set(as('tok-requester'));
    expect(mismatch.status).toBe(404);
    expect(mismatch.body.code).toBe('ATTACHMENT_NOT_FOUND');
    expect(
      (
        await api()
          .get(`/api/requests/${requestId}/attachments/not-a-uuid`)
          .set(as('tok-requester'))
      ).status,
    ).toBe(400);
  });

  it('lists with pagination bound to the request', async () => {
    for (const name of ['a.pdf', 'b.pdf']) {
      h.clock.advance(1000);
      await upload('tok-requester', PDF, name, 'application/pdf');
    }
    const first = await api()
      .get(`/api/requests/${requestId}/attachments?limit=1`)
      .set(as('tok-requester'));
    expect(first.body.items.map((a: { fileName: string }) => a.fileName)).toEqual(['a.pdf']);
    const second = await api()
      .get(`/api/requests/${requestId}/attachments`)
      .query({ limit: 1, cursor: first.body.nextCursor })
      .set(as('tok-requester'));
    expect(second.body.items.map((a: { fileName: string }) => a.fileName)).toEqual(['b.pdf']);
    const other = await api()
      .post('/api/requests')
      .set(as('tok-requester'))
      .send({ title: 'O', description: '' });
    const wrong = await api()
      .get(`/api/requests/${other.body.id}/attachments`)
      .query({ cursor: first.body.nextCursor })
      .set(as('tok-requester'));
    expect(wrong.status).toBe(400);
  });

  it('rejects more than one file part as a validation error without storing anything', async () => {
    const res = await api()
      .post(`/api/requests/${requestId}/attachments`)
      .set(as('tok-requester'))
      .attach('file', PDF, { filename: 'a.pdf', contentType: 'application/pdf' })
      .attach('file', PDF, { filename: 'b.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      detail: 'The request body could not be parsed.',
    });
    expect(h.storage.objects.size).toBe(0);
    const list = await api().get(`/api/requests/${requestId}/attachments`).set(as('tok-requester'));
    expect(list.body.items).toEqual([]);
  });

  it('validates the list cursor before looking up the request', async () => {
    const missingId = '00000000-0000-4000-8000-999999999999';
    const missingWithBadCursor = await api()
      .get(`/api/requests/${missingId}/attachments`)
      .query({ cursor: 'not-a-cursor' })
      .set(as('tok-requester'));
    expect(missingWithBadCursor.status).toBe(400);
    expect(missingWithBadCursor.body.code).toBe('VALIDATION_ERROR');

    const forbiddenWithBadCursor = await api()
      .get(`/api/requests/${requestId}/attachments`)
      .query({ cursor: 'not-a-cursor' })
      .set(as('tok-other'));
    expect(forbiddenWithBadCursor.status).toBe(400);
    expect(forbiddenWithBadCursor.body.code).toBe('VALIDATION_ERROR');

    const missingWithoutCursor = await api()
      .get(`/api/requests/${missingId}/attachments`)
      .set(as('tok-requester'));
    expect(missingWithoutCursor.status).toBe(404);
    expect(missingWithoutCursor.body.code).toBe('REQUEST_NOT_FOUND');
  });

  it('removes the temporary upload file whether the upload succeeds or fails', async () => {
    expect((await upload('tok-requester', PDF, 'doc.pdf', 'application/pdf')).status).toBe(201);
    expect(await readdir(uploadTmpDir)).toEqual([]);

    expect((await upload('tok-requester', PDF, 'a.zip', 'application/zip')).status).toBe(415);
    expect(await readdir(uploadTmpDir)).toEqual([]);

    const oversized = Buffer.concat([PDF, Buffer.alloc(65 - PDF.length)]);
    expect((await upload('tok-requester', oversized, 'big.pdf', 'application/pdf')).status).toBe(
      413,
    );
    expect(await readdir(uploadTmpDir)).toEqual([]);

    const extra = await api()
      .post(`/api/requests/${requestId}/attachments`)
      .set(as('tok-requester'))
      .attach('file', PDF, { filename: 'a.pdf', contentType: 'application/pdf' })
      .attach('file', PDF, { filename: 'b.pdf', contentType: 'application/pdf' });
    expect(extra.status).toBe(400);
    expect(await readdir(uploadTmpDir)).toEqual([]);
  });

  it('stages the upload in a directory that only the backend user can access', async () => {
    let entriesDuringPut: string[] = [];
    let dirModeDuringPut: number | undefined;
    h.storage.beforePut = async () => {
      entriesDuringPut = await readdir(uploadTmpDir);
      if (entriesDuringPut.length === 1) {
        const info = await stat(join(uploadTmpDir, entriesDuringPut[0]!));
        dirModeDuringPut = info.mode & 0o777;
      }
    };
    const res = await upload('tok-requester', PDF, 'doc.pdf', 'application/pdf');
    expect(res.status).toBe(201);
    expect(entriesDuringPut).toHaveLength(1);
    expect(entriesDuringPut[0]).toMatch(/^spa-ref-upload-/);
    expect(dirModeDuringPut).toBe(0o700);
    expect(await readdir(uploadTmpDir)).toEqual([]);
  });

  it('reports an unusable temporary directory as an internal error', async () => {
    process.env['TMPDIR'] = join(uploadTmpDir, 'missing');
    const res = await upload('tok-requester', PDF, 'doc.pdf', 'application/pdf');
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('INTERNAL_ERROR');
    expect(h.storage.objects.size).toBe(0);
  });

  it('ends an upload whose client disconnected before parsing and removes its directory', async () => {
    const controller = h.app.get(AttachmentsController);
    const req = {
      destroyed: true,
      is: () => 'multipart/form-data',
    } as unknown as Request;
    const res = {} as unknown as Response;
    await expect(controller.upload(req, res, requestId)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      detail: 'The request was closed before its body was received.',
    });
    expect(await readdir(uploadTmpDir)).toEqual([]);
  });

  it('accepts raw multipart PDF, PNG, JPEG, and UTF-8 text uploads with or without utf-8 charset', async () => {
    const boundary = '----SpaRefBoundaryValid';
    const cases: Array<[string, string, string, Buffer, string]> = [
      ['doc.pdf', 'application/pdf', 'application/pdf', PDF, 'doc.pdf'],
      ['img.png', 'image/png', 'image/png', PNG, 'img.png'],
      ['photo.jpg', 'image/jpeg', 'image/jpeg', JPEG, 'photo.jpg'],
      ['plain.txt', 'text/plain', 'text/plain', UTF8_TEXT, 'plain.txt'],
      ['utf8.txt', 'text/plain; charset=utf-8', 'text/plain', UTF8_TEXT, 'utf8.txt'],
    ];
    for (const [filename, contentType, expectedMediaType, body, expectedName] of cases) {
      const payload = rawMultipart(boundary, [
        {
          headers: [
            `Content-Disposition: form-data; name="file"; filename="${filename}"`,
            `Content-Type: ${contentType}`,
          ],
          body,
        },
      ]);
      const res = await api()
        .post(`/api/requests/${requestId}/attachments`)
        .set(as('tok-requester'))
        .set('Content-Type', `multipart/form-data; boundary=${boundary}`)
        .send(payload);
      expect(res.status, filename).toBe(201);
      expect(res.body).toMatchObject({
        fileName: expectedName,
        mediaType: expectedMediaType,
        sizeBytes: body.length,
      });
      expectContract('POST', '/api/requests/{requestId}/attachments', res);
    }
  });

  it('rejects path-bearing file names, non-utf-8 text charsets, and extra fields without side effects', async () => {
    const boundary = '----SpaRefBoundaryReject';
    const rejectedCases: Array<[string, Buffer, number, string]> = [
      [
        'parent traversal name',
        rawMultipart(boundary, [
          {
            headers: [
              'Content-Disposition: form-data; name="file"; filename="../doc.pdf"',
              'Content-Type: application/pdf',
            ],
            body: PDF,
          },
        ]),
        400,
        'VALIDATION_ERROR',
      ],
      [
        'forward slash path name',
        rawMultipart(boundary, [
          {
            headers: [
              'Content-Disposition: form-data; name="file"; filename="folder/doc.pdf"',
              'Content-Type: application/pdf',
            ],
            body: PDF,
          },
        ]),
        400,
        'VALIDATION_ERROR',
      ],
      [
        'backslash path name',
        rawMultipart(boundary, [
          {
            headers: [
              'Content-Disposition: form-data; name="file"; filename="folder\\doc.pdf"',
              'Content-Type: application/pdf',
            ],
            body: PDF,
          },
        ]),
        400,
        'VALIDATION_ERROR',
      ],
      [
        'iso-8859-1 charset on text/plain',
        rawMultipart(boundary, [
          {
            headers: [
              'Content-Disposition: form-data; name="file"; filename="note.txt"',
              'Content-Type: text/plain; charset=iso-8859-1',
            ],
            body: UTF8_TEXT,
          },
        ]),
        415,
        'UNSUPPORTED_MEDIA_TYPE',
      ],
      [
        'extra text field alongside file',
        rawMultipart(boundary, [
          {
            headers: [
              'Content-Disposition: form-data; name="file"; filename="doc.pdf"',
              'Content-Type: application/pdf',
            ],
            body: PDF,
          },
          {
            headers: ['Content-Disposition: form-data; name="note"'],
            body: 'extra',
          },
        ]),
        400,
        'VALIDATION_ERROR',
      ],
    ];

    for (const [label, payload, status, code] of rejectedCases) {
      const res = await api()
        .post(`/api/requests/${requestId}/attachments`)
        .set(as('tok-requester'))
        .set('Content-Type', `multipart/form-data; boundary=${boundary}`)
        .send(payload);
      expect(res.status, label).toBe(status);
      expect(res.body.code, label).toBe(code);
      expectContract('POST', '/api/requests/{requestId}/attachments', res);
    }

    expect(h.storage.objects.size).toBe(0);
    const list = await api().get(`/api/requests/${requestId}/attachments`).set(as('tok-requester'));
    expect(list.body.items).toEqual([]);
    const audit = await api().get(`/api/admin/audit?requestId=${requestId}`).set(as('tok-admin'));
    const uploadedEvents = (audit.body.items as Array<{ eventType: string }>).filter(
      (e) => e.eventType === 'ATTACHMENT_ADDED',
    );
    expect(uploadedEvents).toEqual([]);
    expect(await readdir(uploadTmpDir)).toEqual([]);
  });

  it('preserves a 201 upload result and logs when temporary directory cleanup fails', async () => {
    const controller = h.app.get(AttachmentsController);
    const services = h.app.get<AppServices>(APP_SERVICES);
    const errorSpy = vi.spyOn(services.logger, 'error');
    const removeSpy = vi
      .spyOn(
        controller as unknown as { removeUploadDir: (dir: string) => Promise<void> },
        'removeUploadDir',
      )
      .mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));

    const res = await upload('tok-requester', PDF, 'kept.pdf', 'application/pdf');
    expect(res.status).toBe(201);
    expect(res.body.fileName).toBe('kept.pdf');
    expect(removeSpy).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to remove attachment upload directory.',
      expect.objectContaining({ requestId, errorCode: 'EACCES' }),
    );
    const list = await api().get(`/api/requests/${requestId}/attachments`).set(as('tok-requester'));
    expect(list.body.items).toHaveLength(1);
    const audit = await api().get(`/api/admin/audit?requestId=${requestId}`).set(as('tok-admin'));
    expect(
      (audit.body.items as Array<{ eventType: string }>).some(
        (e) => e.eventType === 'ATTACHMENT_ADDED',
      ),
    ).toBe(true);
    removeSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('preserves a prior upload failure when temporary directory cleanup also fails', async () => {
    const controller = h.app.get(AttachmentsController);
    const services = h.app.get<AppServices>(APP_SERVICES);
    const errorSpy = vi.spyOn(services.logger, 'error');
    const removeSpy = vi
      .spyOn(
        controller as unknown as { removeUploadDir: (dir: string) => Promise<void> },
        'removeUploadDir',
      )
      .mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));

    const res = await upload('tok-requester', PDF, 'bad.zip', 'application/zip');
    expect(res.status).toBe(415);
    expect(res.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to remove attachment upload directory.',
      expect.objectContaining({ requestId, errorCode: 'EACCES' }),
    );
    removeSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('destroys the object-storage stream when a download client disconnects', async () => {
    const uploaded = await upload('tok-requester', PDF, 'stream.pdf', 'application/pdf');
    const attachmentId = uploaded.body.id as string;
    const controller = h.app.get(AttachmentsController);

    // Case 1: disconnect after body stream is piped to the response.
    const activeStream = new Readable({
      read() {
        // Stay open until destroyed by client abort.
      },
    });
    const originalGet = h.storage.get.bind(h.storage);
    h.storage.get = async () => ({ body: activeStream, contentLength: PDF.length });

    const fakeReq = Object.assign(new EventEmitter(), {
      destroyed: false,
      identity: { subject: 'user-requester', roles: ['Requester'] },
    }) as unknown as Request;
    const fakeRes = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writableFinished: false,
      status: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      write: vi.fn(() => true),
      end: vi.fn(),
      destroy: vi.fn(),
    }) as unknown as Response;

    await controller.download(fakeReq, fakeRes, requestId, attachmentId);
    expect(activeStream.destroyed).toBe(false);
    (fakeRes as unknown as EventEmitter).emit('close');
    expect(activeStream.destroyed).toBe(true);

    // Case 2: disconnect while awaiting body acquisition from object storage.
    let resolveBody!: (result: { body: Readable; contentLength: number }) => void;
    h.storage.get = () =>
      new Promise<{ body: Readable; contentLength: number }>((resolve) => {
        resolveBody = resolve;
      });
    const delayedStream = new Readable({
      read() {
        // Stay open until discarded.
      },
    });
    const fakeReq2 = Object.assign(new EventEmitter(), {
      destroyed: false,
      identity: { subject: 'user-requester', roles: ['Requester'] },
    }) as unknown as Request;
    const fakeRes2 = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writableFinished: false,
      status: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      destroy: vi.fn(),
    }) as unknown as Response;

    const pendingDownload = controller.download(fakeReq2, fakeRes2, requestId, attachmentId);
    await vi.waitFor(() => expect(resolveBody).toBeDefined());
    (fakeRes2 as unknown as EventEmitter).emit('close');
    resolveBody({ body: delayedStream, contentLength: PDF.length });
    await pendingDownload;
    expect(delayedStream.destroyed).toBe(true);
    expect(
      (fakeRes2 as unknown as { status: ReturnType<typeof vi.fn> }).status,
    ).not.toHaveBeenCalled();

    h.storage.get = originalGet;
  });

  it('enforces exact file-size boundary at 63, 64, 65, and large byte counts across single and multiple chunks', async () => {
    const makePdf = (size: number) => {
      const prefix = Buffer.from('%PDF-1.4\n');
      return Buffer.concat([prefix, Buffer.alloc(size - prefix.length, 0x61)]);
    };

    // T01: 63 bytes (single chunk via HTTP) -> 201
    const pdf63 = makePdf(63);
    const res63 = await upload('tok-requester', pdf63, 'exact-63.pdf', 'application/pdf');
    expect(res63.status, 'T01 63 bytes').toBe(201);
    expect(res63.body.sizeBytes).toBe(63);
    const dl63 = await api()
      .get(`/api/requests/${requestId}/attachments/${res63.body.id as string}`)
      .set(as('tok-requester'))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dl63.status).toBe(200);
    expect(Buffer.compare(dl63.body as Buffer, pdf63)).toBe(0);
    expect(await readdir(uploadTmpDir)).toEqual([]);

    // T02: 64 bytes (exact configured limit, single chunk via HTTP) -> 201
    const pdf64 = makePdf(64);
    const res64 = await upload('tok-requester', pdf64, 'exact-64.pdf', 'application/pdf');
    expect(res64.status, 'T02 64 bytes').toBe(201);
    expect(res64.body.sizeBytes).toBe(64);
    const dl64 = await api()
      .get(`/api/requests/${requestId}/attachments/${res64.body.id as string}`)
      .set(as('tok-requester'))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dl64.status).toBe(200);
    expect(Buffer.compare(dl64.body as Buffer, pdf64)).toBe(0);
    expect(await readdir(uploadTmpDir)).toEqual([]);

    const objectsBeforeReject = h.storage.objects.size;
    const listBeforeReject = await api()
      .get(`/api/requests/${requestId}/attachments`)
      .set(as('tok-requester'));
    const countBeforeReject = (listBeforeReject.body.items as unknown[]).length;
    const auditBeforeReject = await api()
      .get(`/api/admin/audit?requestId=${requestId}`)
      .set(as('tok-admin'));
    const addedBeforeReject = (auditBeforeReject.body.items as Array<{ eventType: string }>).filter(
      (e) => e.eventType === 'ATTACHMENT_ADDED',
    ).length;

    // T03: 65 bytes (1 byte over limit) -> 413 PAYLOAD_TOO_LARGE, no side effects
    const pdf65 = makePdf(65);
    const res65 = await upload('tok-requester', pdf65, 'over-65.pdf', 'application/pdf');
    expect(res65.status, 'T03 65 bytes').toBe(413);
    expect(res65.body.code).toBe('PAYLOAD_TOO_LARGE');
    expectContract('POST', '/api/requests/{requestId}/attachments', res65);
    expect(await readdir(uploadTmpDir)).toEqual([]);

    // T04: 512 bytes (large over limit) -> 413 PAYLOAD_TOO_LARGE, no side effects
    const pdf512 = makePdf(512);
    const res512 = await upload('tok-requester', pdf512, 'over-512.pdf', 'application/pdf');
    expect(res512.status, 'T04 512 bytes').toBe(413);
    expect(res512.body.code).toBe('PAYLOAD_TOO_LARGE');
    expectContract('POST', '/api/requests/{requestId}/attachments', res512);
    expect(await readdir(uploadTmpDir)).toEqual([]);

    expect(h.storage.objects.size).toBe(objectsBeforeReject);
    const listAfterReject = await api()
      .get(`/api/requests/${requestId}/attachments`)
      .set(as('tok-requester'));
    expect((listAfterReject.body.items as unknown[]).length).toBe(countBeforeReject);
    const auditAfterReject = await api()
      .get(`/api/admin/audit?requestId=${requestId}`)
      .set(as('tok-admin'));
    const addedAfterReject = (auditAfterReject.body.items as Array<{ eventType: string }>).filter(
      (e) => e.eventType === 'ATTACHMENT_ADDED',
    ).length;
    expect(addedAfterReject).toBe(addedBeforeReject);

    // Multi-chunk boundary verification (13-byte chunks through AttachmentsController.upload)
    const controller = h.app.get(AttachmentsController);
    const uploadChunked = async (body: Buffer, filename: string) => {
      const boundary = '----SpaRefChunkBoundary';
      const raw = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
            'Content-Type: application/pdf\r\n\r\n',
        ),
        body,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const chunks: Buffer[] = [];
      for (let i = 0; i < raw.length; i += 13) {
        chunks.push(raw.subarray(i, i + 13));
      }
      const chunkedReq = Object.assign(Readable.from(chunks), {
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        complete: true,
        is: () => 'multipart/form-data',
        identity: { subject: 'user-requester', roles: ['Requester'] },
      }) as unknown as Request;
      const fakeRes = {
        status: vi.fn().mockReturnThis(),
      } as unknown as Response;
      return (await controller.upload(chunkedReq, fakeRes, requestId)) as { sizeBytes: number };
    };

    const chunk63 = await uploadChunked(pdf63, 'chunk-63.pdf');
    expect(chunk63.sizeBytes).toBe(63);
    expect(await readdir(uploadTmpDir)).toEqual([]);

    const chunk64 = await uploadChunked(pdf64, 'chunk-64.pdf');
    expect(chunk64.sizeBytes).toBe(64);
    expect(await readdir(uploadTmpDir)).toEqual([]);

    await expect(uploadChunked(pdf65, 'chunk-65.pdf')).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      status: 413,
    });
    expect(await readdir(uploadTmpDir)).toEqual([]);

    await expect(uploadChunked(pdf512, 'chunk-512.pdf')).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      status: 413,
    });
    expect(await readdir(uploadTmpDir)).toEqual([]);
  });

  async function withLiveServer<T>(run: (baseUrl: string) => Promise<T>): Promise<T> {
    const server = h.app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected an ephemeral TCP address');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      return await run(baseUrl);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err?: Error) => (err ? reject(err) : resolve())),
      );
    }
  }

  it('T05: restores FormData %22 escapes for quoted filenames across upload, list, and download', async () => {
    await withLiveServer(async (baseUrl) => {
      const form = new FormData();
      form.append('file', new File([PDF], 'Board "final".pdf', { type: 'application/pdf' }));
      const uploadRes = await fetch(`${baseUrl}/api/requests/${requestId}/attachments`, {
        method: 'POST',
        headers: as('tok-requester'),
        body: form,
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as {
        id: string;
        fileName: string;
        sizeBytes: number;
      };
      expect(uploaded.fileName).toBe('Board "final".pdf');
      expect(uploaded.sizeBytes).toBe(PDF.length);
      expect(await readdir(uploadTmpDir)).toEqual([]);

      const listRes = await fetch(`${baseUrl}/api/requests/${requestId}/attachments`, {
        headers: as('tok-requester'),
      });
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { items: Array<{ id: string; fileName: string }> };
      expect(listed.items.find((item) => item.id === uploaded.id)?.fileName).toBe(
        'Board "final".pdf',
      );

      const downloadRes = await fetch(
        `${baseUrl}/api/requests/${requestId}/attachments/${uploaded.id}`,
        { headers: as('tok-requester') },
      );
      expect(downloadRes.status).toBe(200);
      const disposition = downloadRes.headers.get('content-disposition') ?? '';
      expect(disposition).toBe(
        'attachment; filename="Board__final_.pdf"; filename*=UTF-8\'\'Board%20%22final%22.pdf',
      );
      const downloadedBytes = Buffer.from(await downloadRes.arrayBuffer());
      expect(downloadedBytes.equals(PDF)).toBe(true);
    });
  });

  it('T06: preserves ordinary, Japanese, and arbitrary percent-encoded filenames without extra decoding', async () => {
    await withLiveServer(async (baseUrl) => {
      const names = [
        'report.pdf',
        '報告書.pdf',
        'test%41.pdf',
        'sub%2Ffile.pdf',
        '50%25.pdf',
        '50%.pdf',
      ];
      for (const expectedName of names) {
        const form = new FormData();
        form.append('file', new File([PDF], expectedName, { type: 'application/pdf' }));
        const res = await fetch(`${baseUrl}/api/requests/${requestId}/attachments`, {
          method: 'POST',
          headers: as('tok-requester'),
          body: form,
        });
        expect(res.status, expectedName).toBe(201);
        const body = (await res.json()) as { fileName: string };
        expect(body.fileName, expectedName).toBe(expectedName);
        expect(await readdir(uploadTmpDir)).toEqual([]);
      }
    });
  });

  it('T07: keeps filename* precedence over filename and does not double-decode literal %22 in filename*', async () => {
    const boundary = '----SpaRefExtFilenamePrecedence';
    const raw = rawMultipart(boundary, [
      {
        headers: [
          'Content-Disposition: form-data; name="file"; filename="fallback%22.pdf"; filename*=UTF-8\'\'Board%20%2522final%2522.pdf',
          'Content-Type: application/pdf',
        ],
        body: PDF,
      },
    ]);
    const res = await api()
      .post(`/api/requests/${requestId}/attachments`)
      .set(as('tok-requester'))
      .set('Content-Type', `multipart/form-data; boundary=${boundary}`)
      .send(raw);
    expect(res.status).toBe(201);
    expect(res.body.fileName).toBe('Board %22final%22.pdf');
    expect(await readdir(uploadTmpDir)).toEqual([]);
  });

  it('T08: rejects decoded control-character escapes (%0A, %0D) and path separators with zero side effects', async () => {
    const objectsBefore = h.storage.objects.size;
    const listBefore = await api()
      .get(`/api/requests/${requestId}/attachments`)
      .set(as('tok-requester'));
    const countBefore = (listBefore.body.items as unknown[]).length;
    const auditBefore = await api()
      .get(`/api/admin/audit?requestId=${requestId}`)
      .set(as('tok-admin'));
    const addedBefore = (auditBefore.body.items as Array<{ eventType: string }>).filter(
      (e) => e.eventType === 'ATTACHMENT_ADDED',
    ).length;

    await withLiveServer(async (baseUrl) => {
      // Real FormData encodes LF as %0A and CR as %0D; raw percent escapes also decode to control chars.
      const invalidNames = [
        'line\nbreak.pdf',
        'line\rbreak.pdf',
        'lower%0a.pdf',
        'lower%0d.pdf',
        '../escape.pdf',
        'dir/sub.pdf',
        'dir\\sub.pdf',
      ];
      for (const badName of invalidNames) {
        const form = new FormData();
        form.append('file', new File([PDF], badName, { type: 'application/pdf' }));
        const res = await fetch(`${baseUrl}/api/requests/${requestId}/attachments`, {
          method: 'POST',
          headers: as('tok-requester'),
          body: form,
        });
        expect(res.status, JSON.stringify(badName)).toBe(400);
        const body = (await res.json()) as { code: string };
        expect(body.code, JSON.stringify(badName)).toBe('VALIDATION_ERROR');
        expect(await readdir(uploadTmpDir)).toEqual([]);
      }
    });

    expect(h.storage.objects.size).toBe(objectsBefore);
    const listAfter = await api()
      .get(`/api/requests/${requestId}/attachments`)
      .set(as('tok-requester'));
    expect((listAfter.body.items as unknown[]).length).toBe(countBefore);
    const auditAfter = await api()
      .get(`/api/admin/audit?requestId=${requestId}`)
      .set(as('tok-admin'));
    const addedAfter = (auditAfter.body.items as Array<{ eventType: string }>).filter(
      (e) => e.eventType === 'ATTACHMENT_ADDED',
    ).length;
    expect(addedAfter).toBe(addedBefore);
  });

  it('T09: handles exact limit, over-limit 413, and immediate subsequent HTTP requests on the same server', async () => {
    const makePdf = (size: number) => {
      const prefix = Buffer.from('%PDF-1.4\n');
      return Buffer.concat([prefix, Buffer.alloc(size - prefix.length, 0x61)]);
    };

    await withLiveServer(async (baseUrl) => {
      const form64 = new FormData();
      form64.append('file', new File([makePdf(64)], 'exact-64.pdf', { type: 'application/pdf' }));
      const res64 = await fetch(`${baseUrl}/api/requests/${requestId}/attachments`, {
        method: 'POST',
        headers: as('tok-requester'),
        body: form64,
      });
      expect(res64.status).toBe(201);
      const body64 = (await res64.json()) as { sizeBytes: number };
      expect(body64.sizeBytes).toBe(64);
      expect(await readdir(uploadTmpDir)).toEqual([]);

      const form65 = new FormData();
      form65.append('file', new File([makePdf(65)], 'over-65.pdf', { type: 'application/pdf' }));
      const res65 = await fetch(`${baseUrl}/api/requests/${requestId}/attachments`, {
        method: 'POST',
        headers: as('tok-requester'),
        body: form65,
      });
      expect(res65.status).toBe(413);
      const body65 = (await res65.json()) as { code: string };
      expect(body65.code).toBe('PAYLOAD_TOO_LARGE');
      expect(await readdir(uploadTmpDir)).toEqual([]);

      const listAfter = await fetch(`${baseUrl}/api/requests/${requestId}/attachments`, {
        headers: as('tok-requester'),
      });
      expect(listAfter.status).toBe(200);

      const formFollowup = new FormData();
      formFollowup.append('file', new File([PDF], 'after-413.pdf', { type: 'application/pdf' }));
      const resFollowup = await fetch(`${baseUrl}/api/requests/${requestId}/attachments`, {
        method: 'POST',
        headers: as('tok-requester'),
        body: formFollowup,
      });
      expect(resFollowup.status).toBe(201);
      const bodyFollowup = (await resFollowup.json()) as { fileName: string };
      expect(bodyFollowup.fileName).toBe('after-413.pdf');
      expect(await readdir(uploadTmpDir)).toEqual([]);
    });
  });
});
