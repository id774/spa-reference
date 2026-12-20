// backend/src/bff/controllers/attachments.controller.ts: attachment endpoint controller
//
// Description:
// Maps the attachment endpoints (list, upload, download) onto the attachments
// capability. It receives one multipart file into a temporary file within the
// configured size limit, in a directory of its own that only the backend's user
// can access, validates it with the domain upload rules, passes it to the
// capability as a stream, and attempts to remove the directory when the request
// ends. Downloads are streamed and closed if the client disconnects.
//
// Downloads always carry Content-Disposition: attachment,
// X-Content-Type-Options: nosniff, and Cache-Control: private, no-store. The
// multipart file name is display metadata only and never a storage path.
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
// - busboy for multipart parsing
//
// Version History:
// v1.1 2026-12-20
//      Receive uploads into a private temporary directory, validate original
//      multipart metadata, map parsing and storage failures, preserve upload
//      results after cleanup failures, and close abandoned download streams.
// v1.0 2026-10-03
//      Initial release.

import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { Controller, Get, Inject, Param, Post, Req, Res } from '@nestjs/common';
import busboy from 'busboy';
import type { Request, Response } from 'express';
import { AppError } from '../../common/errors.js';
import {
  contentDisposition,
  createContentInspector,
  validateUpload,
  type ContentProbe,
} from '../../capabilities/attachments/domain/attachment-rules.js';
import { Roles } from '../auth/guards.js';
import { APP_SERVICES, type AppServices } from '../app-services.js';
import { listBody, toAttachmentDto } from '../http/dto.js';
import { parseListQuery, parseUuid } from '../http/validation.js';
import { DISPATCHER, type CapabilityDispatcher } from '../routing/capability-dispatcher.js';

const MAX_PART_HEADER_BYTES = 16 * 1024;
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MEDIA_TYPE_ESSENCE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+\/[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

interface RawPartHeaders {
  fileName: string | undefined;
  contentType: string | undefined;
}

interface ReceivedFile {
  path: string;
  fileName: string;
  declaredMediaType: string;
  content: ContentProbe;
}

function identityOf(req: Request) {
  if (req.identity === undefined) throw new AppError('AUTHENTICATION_REQUIRED');
  return req.identity;
}

function parseError(): AppError {
  return new AppError('VALIDATION_ERROR', 'The request body could not be parsed.');
}

function parseMultipartBoundary(contentType: string | undefined): string | null {
  if (contentType === undefined) return null;
  const parts = contentType.split(';');
  if ((parts[0] ?? '').trim().toLowerCase() !== 'multipart/form-data') return null;
  for (let i = 1; i < parts.length; i += 1) {
    const segment = parts[i]!.trim();
    const eq = segment.indexOf('=');
    if (eq === -1) continue;
    const name = segment.slice(0, eq).trim().toLowerCase();
    if (name !== 'boundary') continue;
    let value = segment.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    return value.length > 0 ? value : null;
  }
  return null;
}

function parseHeaderParameters(input: string): Map<string, string> {
  const params = new Map<string, string>();
  let index = 0;
  while (index < input.length) {
    while (index < input.length && (input[index] === ' ' || input[index] === '\t')) index += 1;
    if (index >= input.length) break;
    if (input[index] !== ';') throw parseError();
    index += 1;
    while (index < input.length && (input[index] === ' ' || input[index] === '\t')) index += 1;
    const eq = input.indexOf('=', index);
    if (eq === -1) throw parseError();
    const rawName = input.slice(index, eq).trim();
    if (!HTTP_TOKEN.test(rawName)) throw parseError();
    const key = rawName.toLowerCase();
    if (params.has(key)) throw parseError();
    index = eq + 1;
    while (index < input.length && (input[index] === ' ' || input[index] === '\t')) index += 1;
    if (index >= input.length) throw parseError();
    let value = '';
    if (input[index] === '"') {
      index += 1;
      let closed = false;
      while (index < input.length) {
        const ch = input[index]!;
        if (ch === '\\') {
          if (index + 1 >= input.length) throw parseError();
          const next = input[index + 1]!;
          // Preserve backslashes in file names while unescaping escaped quotes.
          if (next === '"') {
            value += '"';
          } else if (next === '\\') {
            value += '\\';
          } else {
            value += '\\' + next;
          }
          index += 2;
        } else if (ch === '"') {
          closed = true;
          index += 1;
          break;
        } else {
          value += ch;
          index += 1;
        }
      }
      if (!closed) throw parseError();
    } else {
      const semi = input.indexOf(';', index);
      const end = semi === -1 ? input.length : semi;
      value = input.slice(index, end).trim();
      if (!HTTP_TOKEN.test(value)) throw parseError();
      index = end;
    }
    params.set(key, value);
  }
  return params;
}

function decodeExtValue(value: string): string {
  const firstQuote = value.indexOf("'");
  if (firstQuote === -1) throw parseError();
  const secondQuote = value.indexOf("'", firstQuote + 1);
  if (secondQuote === -1) throw parseError();
  const charset = value.slice(0, firstQuote).trim().toLowerCase();
  if (charset !== 'utf-8' && charset !== 'utf8' && charset !== 'us-ascii') throw parseError();
  const encoded = value.slice(secondQuote + 1);
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw parseError();
  }
}

function decodeFormDataFileName(value: string): string {
  // Reverse the WHATWG FormData filename escapes (%0A, %0D, %22) only,
  // matching Multer 2.4.0 without decoding arbitrary percent sequences.
  return value.replace(/%0A|%0D|%22/gi, (match) => {
    switch (match.toUpperCase()) {
      case '%0A':
        return '\n';
      case '%0D':
        return '\r';
      default:
        return '"';
    }
  });
}

function parseContentDisposition(value: string): { fileName: string | undefined } {
  const semi = value.indexOf(';');
  const disposition = (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase();
  if (disposition !== 'form-data') throw parseError();
  const params = semi === -1 ? new Map<string, string>() : parseHeaderParameters(value.slice(semi));
  if (!params.has('name')) throw parseError();
  const extFilename = params.get('filename*');
  if (extFilename !== undefined) {
    return { fileName: decodeExtValue(extFilename) };
  }
  const filename = params.get('filename');
  return { fileName: filename === undefined ? undefined : decodeFormDataFileName(filename) };
}

function validatePartContentType(value: string): string {
  const trimmed = value.trim();
  const semi = trimmed.indexOf(';');
  const essence = (semi === -1 ? trimmed : trimmed.slice(0, semi)).trim();
  if (!MEDIA_TYPE_ESSENCE.test(essence)) throw parseError();
  if (semi !== -1) {
    parseHeaderParameters(trimmed.slice(semi));
  }
  return trimmed;
}

function parseRawPartHeaders(headerBlock: string): RawPartHeaders {
  const headers = new Map<string, string>();
  const lines = headerBlock.split(/\r?\n/);
  for (const line of lines) {
    if (line.length === 0) continue;
    if (line[0] === ' ' || line[0] === '\t') throw parseError();
    const colon = line.indexOf(':');
    if (colon <= 0) throw parseError();
    const rawName = line.slice(0, colon);
    if (!HTTP_TOKEN.test(rawName)) throw parseError();
    const name = rawName.toLowerCase();
    if (headers.has(name)) throw parseError();
    headers.set(name, line.slice(colon + 1).trim());
  }
  const disposition = headers.get('content-disposition');
  if (disposition === undefined) throw parseError();
  const { fileName } = parseContentDisposition(disposition);
  const rawContentType = headers.get('content-type');
  const contentType =
    rawContentType === undefined ? undefined : validatePartContentType(rawContentType);
  return { fileName, contentType };
}

function findHeaderEnd(buf: Buffer, start: number): { end: number } | null {
  if (buf.subarray(start, start + 2).equals(Buffer.from('\r\n'))) return { end: start };
  if (buf[start] === 0x0a) return { end: start };
  const crlf = buf.indexOf(Buffer.from('\r\n\r\n'), start);
  const lf = buf.indexOf(Buffer.from('\n\n'), start);
  if (crlf === -1 && lf === -1) return null;
  if (crlf === -1) return { end: lf };
  if (lf === -1) return { end: crlf };
  return { end: Math.min(crlf, lf) };
}

/**
 * Inspects the first multipart part's raw header block within a 16 KiB bound
 * while forwarding every byte unchanged with standard stream backpressure.
 */
function createFirstPartHeaderInspector(boundary: string): {
  stream: Transform;
  getHeaders: () => RawPartHeaders | null;
} {
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  let buffer: Buffer = Buffer.alloc(0);
  let done = false;
  let parsed: RawPartHeaders | null = null;

  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (done) {
        callback(null, chunk);
        return;
      }
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      const idx = buffer.indexOf(delimiter);
      if (idx === -1) {
        if (buffer.length > MAX_PART_HEADER_BYTES) {
          callback(parseError());
          return;
        }
        callback(null, chunk);
        return;
      }
      const afterDelimiter = idx + delimiter.length;
      if (buffer.length < afterDelimiter + 2) {
        if (buffer.length > MAX_PART_HEADER_BYTES) {
          callback(parseError());
          return;
        }
        callback(null, chunk);
        return;
      }
      if (buffer[afterDelimiter] === 0x2d && buffer[afterDelimiter + 1] === 0x2d) {
        // Closing boundary with no parts.
        done = true;
        buffer = Buffer.alloc(0);
        callback(null, chunk);
        return;
      }
      let headerStart: number;
      if (buffer[afterDelimiter] === 0x0d && buffer[afterDelimiter + 1] === 0x0a) {
        headerStart = afterDelimiter + 2;
      } else if (buffer[afterDelimiter] === 0x0a) {
        headerStart = afterDelimiter + 1;
      } else {
        callback(parseError());
        return;
      }
      const end = findHeaderEnd(buffer, headerStart);
      if (end === null) {
        if (buffer.length - headerStart > MAX_PART_HEADER_BYTES) {
          callback(parseError());
          return;
        }
        callback(null, chunk);
        return;
      }
      if (end.end - headerStart > MAX_PART_HEADER_BYTES) {
        callback(parseError());
        return;
      }
      try {
        parsed = parseRawPartHeaders(buffer.subarray(headerStart, end.end).toString('utf8'));
      } catch (error) {
        callback(error instanceof Error ? error : parseError());
        return;
      }
      done = true;
      buffer = Buffer.alloc(0);
      callback(null, chunk);
    },
  });

  return { stream, getHeaders: () => parsed };
}

function destroyStreamQuietly(
  stream:
    | {
        on?: (event: string, listener: () => void) => unknown;
        destroy?: () => unknown;
      }
    | undefined,
): void {
  if (stream === undefined) return;
  stream.on?.('error', () => undefined);
  stream.destroy?.();
}

@Controller('api/requests/:requestId/attachments')
export class AttachmentsController {
  constructor(
    @Inject(DISPATCHER) private readonly capabilities: CapabilityDispatcher,
    @Inject(APP_SERVICES) private readonly services: AppServices,
  ) {}

  @Get()
  @Roles('Requester', 'Approver', 'Administrator')
  async list(@Req() req: Request, @Param('requestId') requestId: string) {
    const input = parseListQuery(req.query);
    const id = parseUuid(requestId, 'requestId');
    const page = await this.capabilities.resolve('attachments').list(identityOf(req), id, input);
    return listBody(page, toAttachmentDto);
  }

  @Post()
  @Roles('Requester')
  async upload(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') requestId: string,
  ) {
    const id = parseUuid(requestId, 'requestId');
    if (req.is('multipart/form-data') === false) {
      throw new AppError('UNSUPPORTED_MEDIA_TYPE', 'The request body must be multipart/form-data.');
    }
    // A directory of its own for this request. mkdtemp creates it with mode
    // 0700, so that no other local user can read the uploaded content.
    const dir = await mkdtemp(join(tmpdir(), 'spa-ref-upload-'));
    try {
      // A client that disconnected while the directory was being created leaves
      // the multipart parser waiting forever, so the upload ends here and the
      // directory is removed below.
      if (req.destroyed) {
        throw new AppError(
          'VALIDATION_ERROR',
          'The request was closed before its body was received.',
        );
      }
      const file = await this.receiveFile(req, dir);
      if (file === undefined) {
        throw new AppError('VALIDATION_ERROR', 'The "file" part is required.');
      }
      const checked = validateUpload({
        fileName: file.fileName,
        declaredMediaType: file.declaredMediaType,
        content: file.content,
      });
      if (!checked.ok) throw new AppError(checked.code, checked.detail);

      res.status(201);
      return toAttachmentDto(
        await this.capabilities.resolve('attachments').upload(identityOf(req), id, {
          ...checked.upload,
          open: () => createReadStream(file.path),
        }),
      );
    } finally {
      try {
        await this.removeUploadDir(dir);
      } catch (cleanupError) {
        this.services.logger.error('Failed to remove attachment upload directory.', {
          requestId: id,
          errorCode:
            cleanupError instanceof Error && 'code' in cleanupError
              ? String((cleanupError as NodeJS.ErrnoException).code)
              : undefined,
        });
      }
    }
  }

  @Get(':attachmentId')
  @Roles('Requester', 'Approver', 'Administrator')
  async download(
    @Req() req: Request,
    @Res() res: Response,
    @Param('requestId') requestId: string,
    @Param('attachmentId') attachmentId: string,
  ): Promise<void> {
    const rid = parseUuid(requestId, 'requestId');
    const aid = parseUuid(attachmentId, 'attachmentId');
    let clientClosed = req.destroyed || res.destroyed;
    const onAbort = () => {
      clientClosed = true;
    };
    res.once('close', onAbort);
    req.once('aborted', onAbort);
    const attachments = this.capabilities.resolve('attachments');
    let result: Awaited<ReturnType<typeof attachments.download>>;
    try {
      result = await attachments.download(identityOf(req), rid, aid);
    } finally {
      res.off('close', onAbort);
      req.off('aborted', onAbort);
    }
    const { attachment, body } = result;
    const destroyBody = () => {
      const destroyable = body as NodeJS.ReadableStream & { destroy?: (error?: Error) => void };
      if (typeof destroyable.destroy === 'function') {
        destroyable.destroy();
      } else {
        body.resume();
      }
    };
    if (clientClosed || req.destroyed || res.destroyed || res.writableEnded) {
      destroyBody();
      return;
    }
    res.status(200).set({
      'Content-Type': attachment.mediaType,
      'Content-Length': String(attachment.sizeBytes),
      'Content-Disposition': contentDisposition(attachment.fileName),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    const onResponseClose = () => {
      if (!res.writableFinished) {
        destroyBody();
      }
    };
    const onBodyError = () => {
      res.off('close', onResponseClose);
      res.destroy();
    };
    const onResponseFinish = () => {
      res.off('close', onResponseClose);
      body.off('error', onBodyError);
    };
    res.once('close', onResponseClose);
    res.once('finish', onResponseFinish);
    body.once('error', onBodyError);
    body.pipe(res);
  }

  protected removeUploadDir(dir: string): Promise<void> {
    return rm(dir, { recursive: true, force: true });
  }

  private receiveFile(req: Request, destination: string): Promise<ReceivedFile | undefined> {
    const boundary = parseMultipartBoundary(req.headers['content-type']);
    if (boundary === null) {
      return Promise.reject(parseError());
    }
    const maxBytes = this.services.attachmentMaxBytes;
    let parser: ReturnType<typeof busboy>;
    try {
      parser = busboy({
        headers: req.headers,
        defParamCharset: 'utf8',
        limits: {
          // Busboy emits 'limit' when fileSize reaches fileSizeLimit, so allow
          // one extra byte for detection and enforce maxBytes before writing.
          fileSize: maxBytes + 1,
          files: 1,
          fields: 0,
          parts: 2,
        },
      });
    } catch {
      return Promise.reject(parseError());
    }
    const headerInspector = createFirstPartHeaderInspector(boundary);
    const contentInspector = createContentInspector();

    return new Promise<ReceivedFile | undefined>((resolve, reject) => {
      let settled = false;
      let fileReceived = false;
      let filePath: string | undefined;
      let fileWriteDone: Promise<void> | undefined;
      let activeFileStream: NodeJS.ReadableStream | undefined;
      let activeWriteStream: WriteStream | undefined;

      const onRequestAborted = () => {
        fail(
          new AppError('VALIDATION_ERROR', 'The request was closed before its body was received.'),
        );
      };
      const onRequestClose = () => {
        if (!settled && !req.complete) {
          onRequestAborted();
        }
      };

      const cleanupListeners = () => {
        req.off('aborted', onRequestAborted);
        req.off('error', onRequestAborted);
        req.off('close', onRequestClose);
      };

      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        req.unpipe(headerInspector.stream);
        headerInspector.stream.unpipe(parser);
        destroyStreamQuietly(headerInspector.stream);
        destroyStreamQuietly(parser);
        destroyStreamQuietly(
          activeFileStream as
            | { on?: (event: string, listener: () => void) => unknown; destroy?: () => unknown }
            | undefined,
        );
        destroyStreamQuietly(activeWriteStream);
        reject(error);
      };

      headerInspector.stream.on('error', (error) => fail(error));
      parser.on('field', () => fail(parseError()));
      parser.on('fieldsLimit', () => fail(parseError()));
      parser.on('filesLimit', () => fail(parseError()));
      parser.on('partsLimit', () => fail(parseError()));
      parser.on('error', () => fail(parseError()));

      parser.on('file', (fieldName, stream) => {
        if (settled || fileReceived || fieldName !== 'file') {
          stream.resume();
          fail(parseError());
          return;
        }
        fileReceived = true;
        activeFileStream = stream;
        filePath = join(destination, 'upload');
        const writeStream = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
        activeWriteStream = writeStream;
        let receivedBytes = 0;
        const probeStream = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            receivedBytes += chunk.length;
            if (receivedBytes > maxBytes) {
              callback(
                new AppError('PAYLOAD_TOO_LARGE', 'The request is larger than the allowed size.'),
              );
              return;
            }
            contentInspector.push(chunk);
            callback(null, chunk);
          },
        });
        probeStream.on('error', (error) => fail(error));
        stream.on('limit', () => {
          fail(new AppError('PAYLOAD_TOO_LARGE', 'The request is larger than the allowed size.'));
        });
        stream.on('error', () => fail(parseError()));
        writeStream.on('error', (error) => fail(error));
        fileWriteDone = new Promise<void>((resolveWrite) => {
          writeStream.once('close', () => resolveWrite());
        });
        stream.pipe(probeStream).pipe(writeStream);
      });

      parser.on('close', () => {
        if (settled) return;
        const pendingWrite = fileWriteDone ?? Promise.resolve();
        pendingWrite
          .then(() => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            if (!fileReceived || filePath === undefined) {
              resolve(undefined);
              return;
            }
            const raw = headerInspector.getHeaders();
            resolve({
              path: filePath,
              fileName: raw?.fileName ?? '',
              declaredMediaType: raw?.contentType ?? '',
              content: contentInspector.finish(),
            });
          })
          .catch((error) => fail(error));
      });

      req.once('aborted', onRequestAborted);
      req.once('error', onRequestAborted);
      req.once('close', onRequestClose);
      req.pipe(headerInspector.stream).pipe(parser);
    });
  }
}
