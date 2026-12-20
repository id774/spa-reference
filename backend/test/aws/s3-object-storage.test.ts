// backend/test/aws/s3-object-storage.test.ts: tests of the Amazon S3 object storage adapter
//
// Description:
// Exercises S3ObjectStorage with the real AWS SDK client against a local HTTP
// server. Connects to neither AWS nor any real credentials.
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
//         npm run test -w @spa-ref/backend -- test/aws/s3-object-storage.test.ts
//
// Test Cases:
//     - Upload stream content with its declared length
//     - Reject with the source error when the stream fails after a chunk
//     - Reject with the source error when the file cannot be opened
//     - Translation of provider errors and of a missing object
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - See backend/package.json for workspace dependencies
// - @aws-sdk/client-s3
//
// Version History:
// v1.0 2026-12-20
//      Initial release.

import { S3Client } from '@aws-sdk/client-s3';
import { createReadStream } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InfrastructureError } from '../../src/common/errors.js';
import { S3ObjectStorage } from '../../src/infrastructure/aws/s3/s3-object-storage.js';

interface RecordedRequest {
  method: string | undefined;
  path: string | undefined;
  body: string;
}

describe('S3ObjectStorage', () => {
  let server: Server;
  let client: S3Client;
  let storage: S3ObjectStorage;
  let requests: RecordedRequest[];
  let response: { status: number; body: string };

  beforeEach(async () => {
    response = { status: 200, body: '' };
    requests = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('error', () => {
        // Ignore aborted client streams.
      });
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push({
          method: req.method,
          path: new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.statusCode = response.status;
        if (response.body !== '') res.setHeader('Content-Type', 'application/xml');
        res.end(response.body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    client = new S3Client({
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 1,
    });
    storage = new S3ObjectStorage(client, 'bucket');
  });

  afterEach(async () => {
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('uploads the content of a stream with its length', async () => {
    await storage.put('attachments/a/b', Readable.from([Buffer.from('hello')]), 5, 'text/plain');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('PUT');
    expect(requests[0]?.path).toBe('/bucket/attachments/a/b');
    expect(requests[0]?.body).toContain('hello');
  });

  it('rejects with the source error when the stream fails after a chunk', async () => {
    let pushed = false;
    const stream = new Readable({
      read() {
        if (pushed) return;
        pushed = true;
        this.push(Buffer.alloc(16, 0x61));
        setTimeout(() => {
          this.destroy(new Error('read failed'));
        }, 50);
      },
    });
    await expect(
      storage.put('attachments/a/b', stream, 1000, 'application/octet-stream'),
    ).rejects.toThrow('read failed');
  });

  it('rejects with the source error when the file cannot be opened', async () => {
    const missing = join(tmpdir(), `spa-ref-missing-${Date.now()}-${Math.random()}`);
    await expect(
      storage.put('attachments/a/b', createReadStream(missing), 1000, 'application/octet-stream'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('translates a provider error without its message', async () => {
    response = {
      status: 403,
      body: '<Error><Code>AccessDenied</Code><Message>provider detail</Message></Error>',
    };
    const failures: Array<[() => Promise<unknown>, string]> = [
      [
        () =>
          storage.put('attachments/a/b', Readable.from([Buffer.from('hello')]), 5, 'text/plain'),
        'S3 PutObject failed: AccessDenied',
      ],
      [() => storage.get('attachments/a/b'), 'S3 GetObject failed: AccessDenied'],
      [() => storage.delete('attachments/a/b'), 'S3 DeleteObject failed: AccessDenied'],
    ];
    for (const [call, message] of failures) {
      const error = await call().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error, message).toBeInstanceOf(InfrastructureError);
      expect((error as Error).message).toBe(message);
      expect((error as Error).cause).toMatchObject({ name: 'AccessDenied' });
    }
  });

  it('reports a missing object as an internal application error', async () => {
    response = {
      status: 404,
      body: '<Error><Code>NoSuchKey</Code><Message>gone</Message></Error>',
    };
    await expect(storage.get('attachments/a/b')).rejects.toMatchObject({
      name: 'AppError',
      code: 'INTERNAL_ERROR',
    });
  });
});
