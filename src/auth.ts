import crypto from 'node:crypto';

import type { ProjectConfig } from './config.ts';

const BEARER_PREFIX = 'Bearer ';
const MIN_TOKEN_LENGTH = 32;
const MAX_TOKEN_LENGTH = 256;

export function hashToken(token: string): Buffer {
  return crypto.createHash('sha256').update(token, 'utf8').digest();
}

export function authenticateBearer(
  authHeader: string | string[] | undefined,
  projects: readonly ProjectConfig[],
): ProjectConfig | null {
  if (typeof authHeader !== 'string' || !authHeader.startsWith(BEARER_PREFIX)) {
    return null;
  }

  const token = authHeader.slice(BEARER_PREFIX.length);
  if (
    token.length < MIN_TOKEN_LENGTH ||
    token.length > MAX_TOKEN_LENGTH ||
    /\s/.test(token)
  ) {
    return null;
  }

  const candidateHash = hashToken(token);
  let matchedProject: ProjectConfig | null = null;

  // Always compare against every configured hash without early return
  // to avoid leaking project ordering or count through response timing.
  for (const project of projects) {
    for (const storedHash of project.tokenHashes) {
      if (
        storedHash.length === candidateHash.length &&
        crypto.timingSafeEqual(candidateHash, storedHash)
      ) {
        matchedProject = project;
      }
    }
  }

  return matchedProject;
}
