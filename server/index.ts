import express from 'express';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { loadConfig } from './config.js';
import { createApp } from './routes.js';
import { InsForgeStore } from './store.js';
import { createStorageCallJournal } from './storage-call-journal.js';
import { flushAiUsage } from './ai-usage.js';

const config = loadConfig();
if (config.sessionSecret.length < 32) throw new Error('SESSION_SECRET must be configured with at least 32 characters.');
const store = new InsForgeStore(config);
await store.initialize();
const workerToken = config.workerAccessToken || randomBytes(32).toString('base64url');
const presenterToken = randomBytes(32).toString('base64url');
if (!/^[A-Za-z0-9_-]{32,200}$/.test(workerToken)) throw new Error('SAATHI_WORKER_ACCESS_TOKEN must be a valid private worker credential.');
if (config.workerAccessToken) await store.ensureWorkerAccess(workerToken);
else await store.addBootstrap(workerToken, 'worker');
await store.addBootstrap(presenterToken, 'presenter');
const origin = config.publicUrl || `http://127.0.0.1:${config.port}`;
mkdirSync(resolve('artifacts/private'), { recursive: true, mode: 0o700 });
writeFileSync(resolve('artifacts/private/bootstrap.json'), JSON.stringify({
  createdAt: new Date().toISOString(), workerToken, presenterToken, reusableWorker: Boolean(config.workerAccessToken),
  workerUrl: `${origin}/api/auth/bootstrap?token=${workerToken}`,
  presenterUrl: `${origin}/api/auth/bootstrap?token=${presenterToken}`,
}, null, 2), { mode: 0o600 });

const app = createApp(store, config, process.env.SAATHI_DURABLE_JOURNAL === 'true' ? createStorageCallJournal(config) : undefined);
if (existsSync(resolve('dist/client/index.html'))) {
  app.use(express.static(resolve('dist/client'), { index: false }));
  app.get('/{*path}', (_req, res) => res.sendFile(resolve('dist/client/index.html')));
} else {
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'spa' });
  app.use(vite.middlewares);
}
const server = app.listen(config.port, config.host, () => console.log(`Saathi ready on port ${config.port}; InsForge connected. Personal sign-in links saved privately.`));
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  // Stop accepting requests, then drain usage recorded by the requests in flight.
  server.close(async error => {
    if (error) { console.error('Saathi HTTP shutdown did not complete cleanly.'); process.exitCode = 1; }
    try { await flushAiUsage(); }
    catch { console.error('Some AI usage remains pending durable sync after shutdown.'); process.exitCode = 1; }
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
