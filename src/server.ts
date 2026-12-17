import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { MediaDatabase } from './db.ts';
import { createVipsTranscoder } from './image.ts';
import { LocalStorageAdapter } from './storage.ts';

async function main(): Promise<void> {
  const configPath = process.env['CONFIG_PATH'] ?? '/app/config/projects.json';
  const mediaDir = process.env['MEDIA_DIR'] ?? '/srv/media';
  const dbPath = process.env['DB_PATH'] ?? '/app/data/media.db';
  const tmpDir = process.env['TMPDIR'] ?? '/tmp';
  const port = Number(process.env['PORT'] ?? '3000');

  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT value: ${String(process.env['PORT'])}`);
  }

  const config = await loadConfig(configPath);
  const storage = new LocalStorageAdapter(mediaDir);
  const db = new MediaDatabase(dbPath);
  const transcoder = createVipsTranscoder();

  for (const project of config.projects) {
    await storage.ensureProjectDirs(project.name);
  }

  const server = createApp({
    config,
    db,
    storage,
    transcoder,
    tmpDir,
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(
      JSON.stringify({
        event: 'server_started',
        port,
        projects: config.projects.map((p) => p.name),
      }),
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ event: 'server_stopping', signal }));
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(JSON.stringify({ event: 'startup_failed', message }));
  process.exit(1);
});
