import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DownloadItem, Session, WebContents } from 'electron';
import type { BrowserDownloadRecord, BrowserDownloadStatus } from './types.js';
import type { BrowserDownloadStore } from './store.js';

export interface ReservedDownload {
  savePath: string;
  release(): void;
}

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw || '').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_').trim();
  if (!base || base === '.' || base === '..') return 'download';
  return base.length > 200 ? base.slice(0, 200) : base;
}

/**
 * Atomically reserves a unique download file path without clobbering existing
 * files. If the download fails or is cancelled before any bytes are written,
 * `release()` removes the empty placeholder only if the inode still matches.
 */
export function reserveDownloadPath(directory: string, rawFilename: string): ReservedDownload {
  const filename = sanitizeFilename(rawFilename);
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length) || 'download';
  fs.mkdirSync(directory, { recursive: true });

  let destination = path.join(directory, filename);
  let fd: number;
  for (let index = 1; ; index += 1) {
    try {
      fd = fs.openSync(destination, 'wx', 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      destination = path.join(directory, `${stem} (${index})${ext}`);
    }
  }

  const reserved = fs.fstatSync(fd);
  fs.closeSync(fd);

  const release = () => {
    try {
      const current = fs.lstatSync(destination);
      if (current.ino === reserved.ino && current.dev === reserved.dev && current.size === 0) {
        fs.unlinkSync(destination);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        /* ignore cleanup race */
      }
    }
  };

  return { savePath: destination, release };
}

const PDF_MAGIC = Buffer.from('%PDF-');

/**
 * Resolves a tracked download path only if it is a real regular file (not a
 * symlink) located strictly inside the resolved downloads directory.
 */
export function resolveSafeDownloadPath(downloadsDir: string, savePath: string | null | undefined): string | null {
  if (typeof savePath !== 'string' || !path.isAbsolute(savePath)) return null;
  try {
    const root = fs.realpathSync(downloadsDir);
    const lstat = fs.lstatSync(savePath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return null;
    const real = fs.realpathSync(savePath);
    const rel = path.relative(root, real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Reads a completed downloaded PDF safely without symlink traversal or TOCTOU
 * size races, verifying the file resides in `downloadsDir` and begins with a
 * valid `%PDF-` header.
 */
export function readSafeDownloadPdf(
  downloadsDir: string,
  savePath: string | null | undefined,
  maxBytes: number,
): Uint8Array | null {
  const safePath = resolveSafeDownloadPath(downloadsDir, savePath);
  if (!safePath) return null;
  const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
  let fd: number | null = null;
  try {
    fd = fs.openSync(safePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset < PDF_MAGIC.length) return null;
    const slice = offset === stat.size ? buffer : buffer.subarray(0, offset);
    // Standard PDF files begin with `%PDF-` within the first 1024 bytes.
    const head = slice.subarray(0, Math.min(slice.length, 1024));
    if (head.indexOf(PDF_MAGIC) < 0) return null;
    return new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export interface DownloadHandlerOptions {
  downloadsDir: () => string;
  store: BrowserDownloadStore;
  attribute: (contents: WebContents | null | undefined) => { projectId: string | null; tabId: string | null };
  onUpdate?: (record: BrowserDownloadRecord) => void;
}

const installedSessions = new WeakSet<object>();

export function attachDownloadHandler(browserSession: Session, options: DownloadHandlerOptions): void {
  if (installedSessions.has(browserSession)) return;
  installedSessions.add(browserSession);

  browserSession.on('will-download', (_event, item: DownloadItem, contents: WebContents) => {
    const owner = options.attribute(contents);
    const id = `dl-${randomUUID()}`;
    let reserved: ReservedDownload | null = null;
    try {
      reserved = reserveDownloadPath(options.downloadsDir(), item.getFilename());
      item.setSavePath(reserved.savePath);
    } catch {
      reserved?.release();
      item.cancel();
      return;
    }

    const record: BrowserDownloadRecord = {
      id,
      projectId: owner.projectId,
      tabId: owner.tabId,
      url: item.getURL(),
      filename: path.basename(reserved.savePath),
      mimeType: item.getMimeType() || '',
      savePath: reserved.savePath,
      status: 'progressing',
      receivedBytes: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes(),
      startedAt: Date.now(),
    };

    const emit = () => {
      options.store.upsert(record);
      options.onUpdate?.({ ...record });
    };
    emit();

    item.on('updated', (_e, state) => {
      record.receivedBytes = item.getReceivedBytes();
      record.totalBytes = item.getTotalBytes();
      record.status = state === 'interrupted' ? 'interrupted' : 'progressing';
      emit();
    });

    item.once('done', (_e, state) => {
      record.receivedBytes = item.getReceivedBytes();
      record.totalBytes = item.getTotalBytes();
      record.finishedAt = Date.now();
      const finalStatus: BrowserDownloadStatus = state === 'completed'
        ? 'completed'
        : state === 'cancelled'
          ? 'cancelled'
          : 'interrupted';
      record.status = finalStatus;
      if (finalStatus !== 'completed') {
        reserved?.release();
        record.savePath = null;
      } else {
        const finalPath = item.getSavePath();
        if (finalPath) {
          record.savePath = finalPath;
          record.filename = path.basename(finalPath);
        }
      }
      emit();
    });
  });
}
