import { open, unlink } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error {
  readonly status: number;
  readonly extraHeaders: Readonly<Record<string, string>>;

  constructor(
    status: number,
    message: string,
    extraHeaders: Readonly<Record<string, string>> = {},
  ) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.extraHeaders = extraHeaders;
  }
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

export interface StreamedBodyResult {
  readonly totalBytes: number;
  readonly headerBuf: Buffer;
}

export async function streamRequestBodyToTempFile(
  req: IncomingMessage,
  destPath: string,
  maxBytes: number,
): Promise<StreamedBodyResult> {
  const rawLength = req.headers['content-length'];
  if (typeof rawLength === 'string') {
    const declaredLength = Number(rawLength);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new HttpError(413, 'Payload too large', { Connection: 'close' });
    }
  }

  const handle = await open(destPath, 'wx', 0o600);
  let totalBytes = 0;
  let headerBuf = Buffer.alloc(0);

  try {
    for await (const rawChunk of req) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        throw new HttpError(413, 'Payload too large', { Connection: 'close' });
      }
      if (headerBuf.length < 12) {
        headerBuf = Buffer.concat([headerBuf, chunk]).subarray(0, 12);
      }
      await handle.write(chunk);
    }
  } catch (err) {
    await handle.close().catch(() => {});
    await unlink(destPath).catch(() => {});
    throw err;
  }

  await handle.close();

  if (totalBytes === 0) {
    await unlink(destPath).catch(() => {});
    throw new HttpError(400, 'Empty request body');
  }

  return { totalBytes, headerBuf };
}
