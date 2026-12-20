// backend/src/capabilities/attachments/domain/attachment-rules.ts: attachment validation rules
//
// Description:
// Defines the accepted media types and the pure validation of an upload: file
// name normalization, the empty-file check, declared media type, and content
// signature checks. The content checks use a probe that is built chunk by
// chunk, so that the file content is never held in memory as a whole.
//
// It also builds a Content-Disposition value that is always an attachment. The
// file name is display metadata only and is never used as a storage path.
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
//
// Version History:
// v1.1 2026-12-20
//      Validate uploads from a content probe instead of the whole file in
//      memory, and count the file-name limit in characters.
// v1.0 2026-10-03
//      Initial release.

export const ACCEPTED_MEDIA_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'text/plain',
] as const;
export type AcceptedMediaType = (typeof ACCEPTED_MEDIA_TYPES)[number];

const EXTENSIONS: Record<AcceptedMediaType, readonly string[]> = {
  'application/pdf': ['.pdf'],
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'text/plain': ['.txt'],
};

/** Number of leading bytes that the content signature checks need. */
const SIGNATURE_BYTES = 8;

/** What the upload validation needs to know about the file content. */
export interface ContentProbe {
  sizeBytes: number;
  /** The first bytes of the content, at most eight. */
  head: Buffer;
  /** Whether the whole content is valid UTF-8 and contains no NUL byte. */
  utf8Text: boolean;
}

/**
 * Builds a ContentProbe from the content chunks pushed in order, so that the
 * content never has to be held in memory as a whole.
 */
export function createContentInspector(): {
  push(chunk: Buffer): void;
  finish(): ContentProbe;
} {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let sizeBytes = 0;
  let head = Buffer.alloc(0);
  let utf8Text = true;
  return {
    push(chunk) {
      sizeBytes += chunk.length;
      if (head.length < SIGNATURE_BYTES) {
        head = Buffer.concat([head, chunk.subarray(0, SIGNATURE_BYTES - head.length)]);
      }
      if (!utf8Text) return;
      if (chunk.includes(0)) {
        utf8Text = false;
        return;
      }
      try {
        decoder.decode(chunk, { stream: true });
      } catch {
        utf8Text = false;
      }
    },
    finish() {
      if (utf8Text) {
        try {
          decoder.decode();
        } catch {
          utf8Text = false;
        }
      }
      return { sizeBytes, head, utf8Text };
    },
  };
}

export interface UploadCandidate {
  fileName: string;
  declaredMediaType: string;
  content: ContentProbe;
}

export interface ValidUpload {
  fileName: string;
  mediaType: AcceptedMediaType;
  sizeBytes: number;
}

export type UploadValidation =
  | { ok: true; upload: ValidUpload }
  | { ok: false; code: 'VALIDATION_ERROR' | 'UNSUPPORTED_MEDIA_TYPE'; detail: string };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function startsWith(bytes: Buffer, prefix: Buffer): boolean {
  return bytes.length >= prefix.length && bytes.subarray(0, prefix.length).equals(prefix);
}

function contentMatches(mediaType: AcceptedMediaType, content: ContentProbe): boolean {
  switch (mediaType) {
    case 'application/pdf':
      return startsWith(content.head, Buffer.from('%PDF-', 'latin1'));
    case 'image/png':
      return startsWith(content.head, PNG_SIGNATURE);
    case 'image/jpeg':
      return startsWith(content.head, Buffer.from([0xff, 0xd8, 0xff]));
    case 'text/plain':
      return content.utf8Text;
  }
}

/** Returns the normalized media type, or null when it is not accepted. */
export function normalizeMediaType(declared: string): AcceptedMediaType | null {
  const [essence = '', ...parameters] = declared.split(';').map((part) => part.trim());
  const type = essence.toLowerCase();
  if (!(ACCEPTED_MEDIA_TYPES as readonly string[]).includes(type)) return null;
  const mediaType = type as AcceptedMediaType;
  if (mediaType === 'text/plain') {
    for (const parameter of parameters) {
      const [name = '', value = ''] = parameter.split('=').map((part) => part.trim());
      if (name.toLowerCase() === 'charset' && value.replace(/"/g, '').toLowerCase() !== 'utf-8') {
        return null;
      }
    }
  }
  return mediaType;
}

/** The multipart file name is display metadata only. It is never a storage path. */
export function validateFileName(raw: string): { ok: true; name: string } | { ok: false } {
  const name = raw.normalize('NFC');
  // The limit counts characters (code points), as OpenAPI maxLength and the
  // VarChar(255) column do, not UTF-16 code units.
  const length = Array.from(name).length;
  if (length === 0 || length > 255) return { ok: false };
  // eslint-disable-next-line no-control-regex
  if (/[/\\\u0000-\u001f\u007f]/.test(name)) return { ok: false };
  return { ok: true, name };
}

/**
 * Validates an upload: file name, declared media type, extension, and content
 * signature. The size limit is enforced while the body is received.
 */
export function validateUpload(candidate: UploadCandidate): UploadValidation {
  const name = validateFileName(candidate.fileName);
  if (!name.ok) {
    return { ok: false, code: 'VALIDATION_ERROR', detail: 'The file name is not acceptable.' };
  }
  if (candidate.content.sizeBytes === 0) {
    return { ok: false, code: 'VALIDATION_ERROR', detail: 'The file is empty.' };
  }
  const mediaType = normalizeMediaType(candidate.declaredMediaType);
  if (mediaType === null) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      detail: 'The media type of the file is not supported.',
    };
  }
  const lower = name.name.toLowerCase();
  if (!EXTENSIONS[mediaType].some((extension) => lower.endsWith(extension))) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      detail: 'The file name extension does not match the media type.',
    };
  }
  if (!contentMatches(mediaType, candidate.content)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      detail: 'The file content does not match the declared media type.',
    };
  }
  return {
    ok: true,
    upload: { fileName: name.name, mediaType, sizeBytes: candidate.content.sizeBytes },
  };
}

/** Builds a Content-Disposition value that is always `attachment`. */
export function contentDisposition(fileName: string): string {
  const fallback = fileName.replace(/[^A-Za-z0-9._-]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
