// backend/src/infrastructure/aws/s3/s3-object-storage.ts: Amazon S3 object storage adapter
//
// Description:
// Implements the object-storage port with Amazon S3. SDK types stop here, and
// storage failures are translated into application errors without exposing
// provider messages.
//
// Author: id774 (More info: https://id774.net)
// Source Code: https://github.com/id774/spa-reference
// License: The GPL version 3, or LGPL version 3 (Dual License).
// Contact: idnanashi@gmail.com
//
// Requirements:
// - Node.js 24 or later
// - TypeScript 5.9.3
// - See backend/package.json for workspace dependencies
// - @aws-sdk/client-s3
// - An S3 bucket (aws mode only)
//
// Version History:
// v1.1 2026-12-20
//      Upload object content from a stream, and reject the upload instead of
//      stopping the process when the stream fails.
// v1.0 2026-10-03
//      Initial release.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { PassThrough, Readable } from 'node:stream';
import { AppError } from '../../../common/errors.js';
import type { ObjectStorage } from '../../../capabilities/shared/ports.js';

/** S3 adapter. SDK types stop here, and failures become application errors. */
export class S3ObjectStorage implements ObjectStorage {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async put(
    key: string,
    body: Readable,
    contentLength: number,
    contentType: string,
  ): Promise<void> {
    // The SDK does not turn an error of the content stream into a rejected
    // request, and an unhandled stream error would stop the process. The content
    // is therefore relayed through a stream of our own. A source error ends the
    // relay without an error and cancels the request, and put rejects with the
    // source error.
    const relay = new PassThrough();
    const transfer = new AbortController();
    let sourceError: unknown;
    body.on('error', (error) => {
      sourceError ??= error;
      transfer.abort();
      relay.destroy();
    });
    body.pipe(relay);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: relay,
          ContentType: contentType,
          ContentLength: contentLength,
          ServerSideEncryption: 'AES256',
        }),
        { abortSignal: AbortSignal.any([transfer.signal, AbortSignal.timeout(30_000)]) },
      );
    } catch (error) {
      throw sourceError ?? error;
    } finally {
      body.destroy();
      relay.destroy();
    }
  }

  async get(key: string) {
    try {
      const output = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        { abortSignal: AbortSignal.timeout(30_000) },
      );
      if (!(output.Body instanceof Readable)) throw new Error('unexpected S3 body type');
      return { body: output.Body as NodeJS.ReadableStream, contentLength: output.ContentLength };
    } catch (error) {
      // Metadata exists but the object does not: an inconsistency, not an outage.
      if (error instanceof NoSuchKey)
        throw new AppError('INTERNAL_ERROR', undefined, { cause: error });
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(15_000),
    });
  }
}
