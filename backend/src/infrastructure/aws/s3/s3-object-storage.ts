// backend/src/infrastructure/aws/s3/s3-object-storage.ts: Amazon S3 object storage adapter
//
// Description:
// Implements the object-storage port with Amazon S3. SDK types stop here.
// Provider failures become infrastructure errors that do not carry provider
// messages, and a missing object is an application error.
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
//      stopping the process when the stream fails. Report provider failures as
//      infrastructure errors without the provider's message.
// v1.0 2026-10-03
//      Initial release.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  type GetObjectCommandOutput,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { PassThrough, Readable } from 'node:stream';
import { AppError, InfrastructureError, providerFailure } from '../../../common/errors.js';
import type { ObjectStorage } from '../../../capabilities/shared/ports.js';

/** S3 adapter. SDK types stop here, and provider failures become infrastructure errors. */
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
      if (sourceError !== undefined) throw sourceError;
      throw providerFailure('S3 PutObject', error);
    } finally {
      body.destroy();
      relay.destroy();
    }
  }

  async get(key: string) {
    let output: GetObjectCommandOutput;
    try {
      output = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      // Metadata exists but the object does not: an inconsistency, not an outage.
      if (error instanceof NoSuchKey)
        throw new AppError('INTERNAL_ERROR', undefined, { cause: error });
      throw providerFailure('S3 GetObject', error);
    }
    if (!(output.Body instanceof Readable)) {
      throw new InfrastructureError('S3 GetObject returned an unexpected body type');
    }
    return { body: output.Body as NodeJS.ReadableStream, contentLength: output.ContentLength };
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw providerFailure('S3 DeleteObject', error);
    }
  }
}
