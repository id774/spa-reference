// backend/src/bff/controllers/attachments.controller.ts: attachment endpoint controller
//
// Description:
// Maps the attachment endpoints (list, upload, download) onto the attachments
// capability. It receives one multipart file into a temporary file within the
// configured size limit, in a directory of its own that only the backend's user
// can access, validates it with the domain upload rules, passes it to the
// capability as a stream, and removes the directory when the request ends.
// Downloads are streamed.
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
// - multer for multipart parsing
//
// Version History:
// v1.1 2026-12-20
//      Receive uploads into a private temporary directory, report a malformed
//      multipart body other than an oversized file as a validation error,
//      report a temporary storage failure as an internal error, and stop an
//      upload whose client disconnected before its body was parsed.
// v1.0 2026-10-03
//      Initial release.

import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller, Get, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import multer from 'multer';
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

function identityOf(req: Request) {
  if (req.identity === undefined) throw new AppError('AUTHENTICATION_REQUIRED');
  return req.identity;
}

/** Reads the received file once and builds the probe that the upload validation needs. */
async function inspectFile(path: string): Promise<ContentProbe> {
  const inspector = createContentInspector();
  for await (const chunk of createReadStream(path)) inspector.push(chunk as Buffer);
  return inspector.finish();
}

/** Whether an error is a Node.js system error, such as a failed file-system call. */
function isSystemError(error: unknown): boolean {
  return error instanceof Error && typeof (error as { syscall?: unknown }).syscall === 'string';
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
      const file = await this.receiveFile(req, res, dir);
      if (file === undefined) {
        throw new AppError('VALIDATION_ERROR', 'The "file" part is required.');
      }
      const checked = validateUpload({
        fileName: file.originalname,
        declaredMediaType: file.mimetype,
        content: await inspectFile(file.path),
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
      // The directory and the file never outlive the request, whatever the outcome.
      await rm(dir, { recursive: true, force: true });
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
    const { attachment, body } = await this.capabilities
      .resolve('attachments')
      .download(identityOf(req), rid, aid);
    res.status(200).set({
      'Content-Type': attachment.mediaType,
      'Content-Length': String(attachment.sizeBytes),
      'Content-Disposition': contentDisposition(attachment.fileName),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    (body as NodeJS.ReadableStream & { destroy?: (e?: Error) => void }).on('error', () =>
      res.destroy(),
    );
    body.pipe(res);
  }

  private receiveFile(
    req: Request,
    res: Response,
    destination: string,
  ): Promise<Express.Multer.File | undefined> {
    const parser = multer({
      // Disk storage in the request's own temporary directory, so that an upload
      // is never held in memory.
      storage: multer.diskStorage({ destination }),
      limits: { fileSize: this.services.attachmentMaxBytes, files: 1 },
      defParamCharset: 'utf8',
    }).single('file');
    return new Promise((resolve, reject) => {
      parser(req, res, (error?: unknown) => {
        if (!error) resolve(req.file);
        else if (error instanceof multer.MulterError) {
          reject(
            error.code === 'LIMIT_FILE_SIZE'
              ? new AppError('PAYLOAD_TOO_LARGE', 'The request is larger than the allowed size.')
              : new AppError('VALIDATION_ERROR', 'The request body could not be parsed.'),
          );
        } else if (isSystemError(error)) {
          // Writing the temporary file failed. This is a server failure, not a client error.
          reject(error);
        } else reject(new AppError('VALIDATION_ERROR', 'The multipart body could not be parsed.'));
      });
    });
  }
}
