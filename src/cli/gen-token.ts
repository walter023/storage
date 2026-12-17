import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { hashToken } from '../auth.ts';

export interface GeneratedTokenPair {
  readonly token: string;
  readonly sha256: string;
}

export function generateTokenPair(): GeneratedTokenPair {
  const token = crypto.randomBytes(32).toString('hex');
  const sha256 = hashToken(token).toString('hex');
  return Object.freeze({ token, sha256 });
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const pair = generateTokenPair();
  console.log('Store this Bearer token securely in your client/password manager (never commit it):');
  console.log(`TOKEN=${pair.token}\n`);
  console.log('Paste ONLY this SHA-256 hash into config/projects.json -> tokenSha256s:');
  console.log(`SHA256=${pair.sha256}`);
}
