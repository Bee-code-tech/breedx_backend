import { Storage } from '@google-cloud/storage';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import env from '../config/env';

// Uses the VM's service account in production, and your gcloud login locally.
// With LOCAL_STORAGE_DIR set (tests, offline dev) files live on disk instead.
const LOCAL_DIR = process.env.LOCAL_STORAGE_DIR || '';
const bucket = new Storage().bucket(env.GCS_BUCKET);

const localPath = (name: string) => {
  const full = path.resolve(LOCAL_DIR, name);
  if (!full.startsWith(path.resolve(LOCAL_DIR) + path.sep)) throw new Error('Bad storage path');
  return full;
};

/** Local mode only: upload tokens for the dev PUT route, standing in for Google's URLs. */
const localUploads = new Map<string, { name: string; contentType: string }>();
export const isLocalStorage = () => Boolean(LOCAL_DIR);
export const takeLocalUpload = (token: string) => localUploads.get(token) ?? null;
export const writeLocalObject = async (name: string, body: Readable, contentType: string) => {
  const full = localPath(name);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(full);
    body.pipe(out).on('finish', () => resolve()).on('error', reject);
    body.on('error', reject);
  });
  await fs.promises.writeFile(`${full}.type`, contentType);
};

/**
 * Starts a resumable upload and returns its URL. The browser sends the file
 * straight to Google Cloud with a PUT to this URL, so it never passes through
 * our server. The URL only works for this one file.
 */
export const createUploadUrl = async (path: string, contentType: string, origin?: string): Promise<string> => {
  if (LOCAL_DIR) {
    const token = crypto.randomBytes(18).toString('base64url');
    localUploads.set(token, { name: path, contentType });
    return `${env.API_URL}/api/v1/dev-upload/${token}`;
  }
  const [url] = await bucket.file(path).createResumableUpload({
    metadata: { contentType },
    ...(origin && { origin }),
  });
  return url;
};

export interface StoredObject {
  size: number;
  md5Hash: string;
  crc32c: string;
  contentType: string;
}

/** What Google Cloud recorded for an uploaded file, or null if nothing arrived. */
export const getObject = async (path: string): Promise<StoredObject | null> => {
  if (LOCAL_DIR) {
    try {
      const stat = await fs.promises.stat(localPath(path));
      const type = await fs.promises.readFile(`${localPath(path)}.type`, 'utf8').catch(() => 'application/octet-stream');
      return { size: stat.size, md5Hash: '', crc32c: '', contentType: type };
    } catch {
      return null;
    }
  }
  try {
    const [meta] = await bucket.file(path).getMetadata();
    return {
      size: Number(meta.size ?? 0),
      md5Hash: String(meta.md5Hash ?? ''),
      crc32c: String(meta.crc32c ?? ''),
      contentType: String(meta.contentType ?? 'application/octet-stream'),
    };
  } catch (error) {
    if ((error as { code?: number }).code === 404) return null;
    throw error;
  }
};

export const moveObject = async (from: string, to: string): Promise<void> => {
  await bucket.file(from).move(to);
};

export const deleteObject = async (path: string): Promise<void> => {
  if (LOCAL_DIR) {
    await fs.promises.rm(localPath(path), { force: true });
    return;
  }
  await bucket.file(path).delete({ ignoreNotFound: true });
};

/** The file, or the byte range start..end (inclusive) of it. */
export const readObject = (path: string, range?: { start: number; end: number }): Readable =>
  LOCAL_DIR
    ? fs.createReadStream(localPath(path), range)
    : bucket.file(path).createReadStream(range ? { start: range.start, end: range.end } : undefined);

/** Saves something the server made, e.g. a read-aloud clip. */
export const saveObject = async (name: string, contents: Buffer, contentType: string): Promise<void> => {
  if (LOCAL_DIR) {
    await fs.promises.mkdir(path.dirname(localPath(name)), { recursive: true });
    await fs.promises.writeFile(localPath(name), contents);
    await fs.promises.writeFile(`${localPath(name)}.type`, contentType);
    return;
  }
  await bucket.file(name).save(contents, { contentType, resumable: false });
};

/** The whole file in memory, for the AI to read. */
export const downloadObject = async (path: string): Promise<Buffer> => {
  const [contents] = await bucket.file(path).download();
  return contents;
};

/**
 * Signs in to storage when the server starts: the first request otherwise
 * waits for the sign-in (up to ~20 s with a local gcloud login). Costs nothing.
 */
export const warmUpStorage = () => {
  void getObject('speech/.warm-up').catch(() => undefined);
};
