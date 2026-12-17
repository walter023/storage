import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';

import { authenticateBearer, hashToken } from '../src/auth.ts';
import { parseConfig } from '../src/config.ts';

const TOKEN_A1 = 'a'.repeat(64);
const TOKEN_A2 = 'b'.repeat(64);
const TOKEN_B1 = 'c'.repeat(64);

function sha256Hex(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

const config = parseConfig({
  publicBaseUrl: 'https://media.sinverguenza.tech',
  projects: {
    'project-a': {
      tokenSha256s: [sha256Hex(TOKEN_A1), sha256Hex(TOKEN_A2)],
      quotaBytes: 200_000,
      visibility: 'public',
    },
    'project-b': {
      tokenSha256s: [sha256Hex(TOKEN_B1)],
      quotaBytes: 200_000,
      visibility: 'private',
    },
  },
});

describe('authenticateBearer', () => {
  it('authenticates primary and rotated secondary tokens to the owning project', () => {
    const primary = authenticateBearer(`Bearer ${TOKEN_A1}`, config.projects);
    const secondary = authenticateBearer(`Bearer ${TOKEN_A2}`, config.projects);
    assert.equal(primary?.name, 'project-a');
    assert.equal(secondary?.name, 'project-a');
  });

  it('strictly isolates tokens across projects', () => {
    const projectB = authenticateBearer(`Bearer ${TOKEN_B1}`, config.projects);
    assert.equal(projectB?.name, 'project-b');
    assert.equal(projectB?.visibility, 'private');
  });

  it('rejects missing, malformed, short, oversized, or whitespace-padded headers', () => {
    const badHeaders: Array<string | string[] | undefined> = [
      undefined,
      '',
      'Basic dXNlcjpwYXNz',
      'Bearer ',
      `Bearer ${'a'.repeat(31)}`,
      `Bearer ${'a'.repeat(257)}`,
      `Bearer  ${TOKEN_A1}`,
      `Bearer ${TOKEN_A1} `,
      `Bearer ${TOKEN_A1}\n`,
      [`Bearer ${TOKEN_A1}`],
    ];
    for (const header of badHeaders) {
      assert.equal(authenticateBearer(header, config.projects), null);
    }
  });

  it('rejects single-character mutations of a valid token', () => {
    const mutated = `${TOKEN_A1.slice(0, -1)}d`;
    assert.equal(authenticateBearer(`Bearer ${mutated}`, config.projects), null);
  });

  it('produces deterministic 32-byte SHA-256 digests', () => {
    const digest = hashToken(TOKEN_A1);
    assert.equal(digest.length, 32);
    assert.equal(digest.toString('hex'), sha256Hex(TOKEN_A1));
  });
});
