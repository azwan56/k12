import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createDbClient } from './db/database.js';
import { ensureSchema } from './db/schema.js';
import { cleanupExpiredRecords } from './services/cleanupService.js';

const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

async function main() {
  const config = loadConfig();
  const db = createDbClient({
    databaseUrl: config.databaseUrl,
    sqlitePath: config.sqlitePath,
  });

  await ensureSchema(db);

  try {
    const cleaned = await cleanupExpiredRecords(db);
    if (cleaned.qrSessions || cleaned.guardianInvites || cleaned.resetCodes) {
      console.log(
        `[k12-cn-server] startup cleanup: qr=${cleaned.qrSessions}, invites=${cleaned.guardianInvites}, resetCodes=${cleaned.resetCodes}`
      );
    }
  } catch (err) {
    console.warn('[k12-cn-server] startup cleanup failed:', err);
  }

  const cleanupTimer = setInterval(() => {
    void cleanupExpiredRecords(db).catch((err) => {
      console.warn('[k12-cn-server] scheduled cleanup failed:', err);
    });
  }, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  const app = createApp({ db, config });
  const server = app.listen(config.port, () => {
    console.log(
      `[k12-cn-server] listening on port ${config.port} (dialect=${db.dialect}, devAuth=${config.enableDevAuth})`
    );
  });

  const shutdown = async () => {
    clearInterval(cleanupTimer);
    server.close();
    await db.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[k12-cn-server] fatal startup error:', err);
  process.exit(1);
});
