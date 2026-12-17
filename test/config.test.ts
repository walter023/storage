import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadConfig, parseConfig } from '../src/config.ts';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

function makeValidRawConfig() {
  return {
    publicBaseUrl: 'https://media.sinverguenza.tech/',
    maxUploadBytes: 10 * 1024 * 1024,
    projects: {
      'return-earn': {
        tokenSha256s: [HASH_A],
        quotaBytes: 5 * 1024 * 1024 * 1024,
        visibility: 'public',
      },
    },
  };
}

describe('parseConfig', () => {
  it('parses a valid configuration and strips trailing slash from publicBaseUrl', () => {
    const cfg = parseConfig(makeValidRawConfig());
    assert.equal(cfg.publicBaseUrl, 'https://media.sinverguenza.tech');
    assert.equal(cfg.maxUploadBytes, 10 * 1024 * 1024);
    assert.equal(cfg.projects.length, 1);
    assert.equal(cfg.projects[0]?.name, 'return-earn');
    assert.equal(cfg.projects[0]?.visibility, 'public');
    assert.equal(cfg.projects[0]?.tokenHashes.length, 1);
    assert.equal(cfg.projects[0]?.tokenHashes[0]?.length, 32);
    assert.ok(Object.isFrozen(cfg));
  });

  it('supports two active token hashes for zero-downtime rotation and private visibility', () => {
    const raw = {
      publicBaseUrl: 'https://media.sinverguenza.tech',
      projects: {
        'project-a': {
          tokenSha256s: [HASH_A, HASH_B],
          quotaBytes: 102_400,
          visibility: 'private',
        },
      },
    };
    const cfg = parseConfig(raw);
    assert.equal(cfg.maxUploadBytes, 10 * 1024 * 1024);
    assert.equal(cfg.projects[0]?.tokenHashes.length, 2);
    assert.equal(cfg.projects[0]?.visibility, 'private');
  });

  it('rejects non-HTTPS publicBaseUrl and URLs with credentials or query strings', () => {
    assert.throws(
      () => parseConfig({ ...makeValidRawConfig(), publicBaseUrl: 'http://media.sinverguenza.tech' }),
      /https:\/\//,
    );
    assert.throws(
      () => parseConfig({ ...makeValidRawConfig(), publicBaseUrl: 'https://user:pass@media.sinverguenza.tech' }),
      /credentials/,
    );
    assert.throws(
      () => parseConfig({ ...makeValidRawConfig(), publicBaseUrl: 'https://media.sinverguenza.tech?foo=1' }),
      /query/,
    );
  });

  it('rejects invalid project names including path traversal attempts', () => {
    for (const badName of ['../escape', 'UpperCase', '-leading', 'has_underscore', '']) {
      assert.throws(
        () =>
          parseConfig({
            publicBaseUrl: 'https://media.sinverguenza.tech',
            projects: {
              [badName]: {
                tokenSha256s: [HASH_A],
                quotaBytes: 200_000,
                visibility: 'public',
              },
            },
          }),
        /Invalid project name/,
      );
    }
  });

  it('fails closed when visibility is missing or unrecognized', () => {
    assert.throws(
      () =>
        parseConfig({
          publicBaseUrl: 'https://media.sinverguenza.tech',
          projects: {
            'return-earn': {
              tokenSha256s: [HASH_A],
              quotaBytes: 200_000,
            },
          },
        }),
      /Invalid visibility/,
    );
  });

  it('rejects duplicate token hashes within a project or across projects', () => {
    assert.throws(
      () =>
        parseConfig({
          publicBaseUrl: 'https://media.sinverguenza.tech',
          projects: {
            'project-a': {
              tokenSha256s: [HASH_A, HASH_A.toUpperCase()],
              quotaBytes: 200_000,
              visibility: 'public',
            },
          },
        }),
      /Duplicate tokenSha256/,
    );

    assert.throws(
      () =>
        parseConfig({
          publicBaseUrl: 'https://media.sinverguenza.tech',
          projects: {
            'project-a': {
              tokenSha256s: [HASH_A],
              quotaBytes: 200_000,
              visibility: 'public',
            },
            'project-b': {
              tokenSha256s: [HASH_A],
              quotaBytes: 200_000,
              visibility: 'public',
            },
          },
        }),
      /Duplicate tokenSha256/,
    );
  });

  it('rejects more than 2 token hashes or invalid SHA-256 strings', () => {
    assert.throws(
      () =>
        parseConfig({
          publicBaseUrl: 'https://media.sinverguenza.tech',
          projects: {
            'return-earn': {
              tokenSha256s: [HASH_A, HASH_B, HASH_C],
              quotaBytes: 200_000,
              visibility: 'public',
            },
          },
        }),
      /more than 2/,
    );

    assert.throws(
      () =>
        parseConfig({
          publicBaseUrl: 'https://media.sinverguenza.tech',
          projects: {
            'return-earn': {
              tokenSha256s: ['not-a-sha256'],
              quotaBytes: 200_000,
              visibility: 'public',
            },
          },
        }),
      /Invalid tokenSha256/,
    );
  });

  it('rejects out-of-bounds maxUploadBytes and quotaBytes', () => {
    assert.throws(
      () => parseConfig({ ...makeValidRawConfig(), maxUploadBytes: 100 }),
      /maxUploadBytes/,
    );
    assert.throws(
      () => parseConfig({ ...makeValidRawConfig(), maxUploadBytes: 50 * 1024 * 1024 }),
      /maxUploadBytes/,
    );
    assert.throws(
      () =>
        parseConfig({
          publicBaseUrl: 'https://media.sinverguenza.tech',
          projects: {
            'return-earn': {
              tokenSha256s: [HASH_A],
              quotaBytes: 1024,
              visibility: 'public',
            },
          },
        }),
      /quotaBytes/,
    );
  });
});

describe('loadConfig', () => {
  it('loads config/projects.example.json cleanly', async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const examplePath = path.resolve(testDir, '../config/projects.example.json');
    const cfg = await loadConfig(examplePath);
    assert.equal(cfg.projects[0]?.name, 'return-earn');
  });
});
