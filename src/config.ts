import { readFile } from 'node:fs/promises';

export type ProjectVisibility = 'public' | 'private';

export interface ProjectConfig {
  readonly name: string;
  readonly tokenHashes: readonly Buffer[];
  readonly quotaBytes: number;
  readonly visibility: ProjectVisibility;
}

export interface AppConfig {
  readonly publicBaseUrl: string;
  readonly maxUploadBytes: number;
  readonly projects: readonly ProjectConfig[];
}

export const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MIN_UPLOAD_BYTES = 1024;
const MAX_UPLOAD_BYTES_CEILING = 25 * 1024 * 1024;
const MIN_QUOTA_BYTES = 102_400;
const MAX_TOKENS_PER_PROJECT = 2;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePublicBaseUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new Error('publicBaseUrl must be a non-empty HTTPS URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('publicBaseUrl must be a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('publicBaseUrl must use the https:// scheme');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('publicBaseUrl must not contain credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('publicBaseUrl must not contain query parameters or fragments');
  }
  const normalized = parsed.toString().replace(/\/+$/, '');
  return normalized;
}

function parseMaxUploadBytes(rawMax: unknown): number {
  const value = rawMax === undefined ? DEFAULT_MAX_UPLOAD_BYTES : rawMax;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_UPLOAD_BYTES ||
    value > MAX_UPLOAD_BYTES_CEILING
  ) {
    throw new Error(
      `maxUploadBytes must be an integer between ${MIN_UPLOAD_BYTES} and ${MAX_UPLOAD_BYTES_CEILING}`,
    );
  }
  return value;
}

function parseVisibility(projectName: string, rawVisibility: unknown): ProjectVisibility {
  if (rawVisibility === 'public' || rawVisibility === 'private') {
    return rawVisibility;
  }
  throw new Error(
    `Invalid visibility for project "${projectName}": must be explicitly "public" or "private"`,
  );
}

function parseTokenHashes(
  projectName: string,
  rawHashes: unknown,
  seenGlobalHashes: Set<string>,
): readonly Buffer[] {
  if (!Array.isArray(rawHashes) || rawHashes.length === 0) {
    throw new Error(`Project "${projectName}" must define at least one SHA-256 hash in tokenSha256s`);
  }
  if (rawHashes.length > MAX_TOKENS_PER_PROJECT) {
    throw new Error(
      `Project "${projectName}" cannot define more than ${MAX_TOKENS_PER_PROJECT} active tokens`,
    );
  }

  const buffers: Buffer[] = [];
  for (const entry of rawHashes) {
    if (typeof entry !== 'string' || !SHA256_HEX_RE.test(entry)) {
      throw new Error(`Invalid tokenSha256 entry for project "${projectName}"`);
    }
    const normalizedHex = entry.toLowerCase();
    if (seenGlobalHashes.has(normalizedHex)) {
      throw new Error(`Duplicate tokenSha256 detected in project "${projectName}"`);
    }
    seenGlobalHashes.add(normalizedHex);
    buffers.push(Buffer.from(normalizedHex, 'hex'));
  }

  return Object.freeze(buffers);
}

export function parseConfig(raw: unknown): AppConfig {
  if (!isPlainRecord(raw)) {
    throw new Error('Configuration root must be a JSON object');
  }

  const publicBaseUrl = parsePublicBaseUrl(raw['publicBaseUrl']);
  const maxUploadBytes = parseMaxUploadBytes(raw['maxUploadBytes']);

  const rawProjects = raw['projects'];
  if (!isPlainRecord(rawProjects)) {
    throw new Error('projects must be a non-empty object');
  }

  const entries = Object.entries(rawProjects);
  if (entries.length === 0) {
    throw new Error('At least one project must be configured');
  }

  const seenGlobalHashes = new Set<string>();
  const projects: ProjectConfig[] = [];

  for (const [name, value] of entries) {
    if (!PROJECT_NAME_RE.test(name)) {
      throw new Error(`Invalid project name: "${name}"`);
    }
    if (!isPlainRecord(value)) {
      throw new Error(`Project "${name}" configuration must be an object`);
    }

    const quotaBytes = value['quotaBytes'];
    if (
      typeof quotaBytes !== 'number' ||
      !Number.isSafeInteger(quotaBytes) ||
      quotaBytes < MIN_QUOTA_BYTES
    ) {
      throw new Error(
        `Project "${name}" quotaBytes must be an integer >= ${MIN_QUOTA_BYTES}`,
      );
    }

    const visibility = parseVisibility(name, value['visibility']);
    const tokenHashes = parseTokenHashes(name, value['tokenSha256s'], seenGlobalHashes);

    projects.push(
      Object.freeze({
        name,
        tokenHashes,
        quotaBytes,
        visibility,
      }),
    );
  }

  return Object.freeze({
    publicBaseUrl,
    maxUploadBytes,
    projects: Object.freeze(projects),
  });
}

export async function loadConfig(configPath: string): Promise<AppConfig> {
  const content = await readFile(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`Invalid JSON in configuration file: ${configPath}`);
  }
  return parseConfig(parsed);
}
