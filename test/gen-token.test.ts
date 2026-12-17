import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { authenticateBearer } from '../src/auth.ts';
import { generateTokenPair } from '../src/cli/gen-token.ts';
import { parseConfig } from '../src/config.ts';

describe('generateTokenPair', () => {
  it('generates unique 256-bit hex tokens whose SHA-256 hashes authenticate cleanly', () => {
    const first = generateTokenPair();
    const second = generateTokenPair();

    assert.match(first.token, /^[0-9a-f]{64}$/);
    assert.match(first.sha256, /^[0-9a-f]{64}$/);
    assert.notEqual(first.token, second.token);
    assert.notEqual(first.sha256, second.sha256);

    const cfg = parseConfig({
      publicBaseUrl: 'https://media.sinverguenza.tech',
      projects: {
        'return-earn': {
          tokenSha256s: [first.sha256],
          quotaBytes: 200_000,
          visibility: 'public',
        },
      },
    });

    assert.equal(authenticateBearer(`Bearer ${first.token}`, cfg.projects)?.name, 'return-earn');
    assert.equal(authenticateBearer(`Bearer ${second.token}`, cfg.projects), null);
  });
});
