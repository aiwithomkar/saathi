import express, { type ErrorRequestHandler } from 'express';
import { resolve } from 'node:path';
import type { CallDashboardResponse } from '../shared/call-dashboard.js';

export interface DashboardReader { get(refresh?: boolean): Promise<CallDashboardResponse> }

export function createCallDashboard(data: DashboardReader, port = 3002, html = resolve('dashboard/index.html')) {
  const app = express();
  app.disable('x-powered-by');
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  app.use((req, res, next) => {
    const host = req.get('host') || '', origin = req.get('origin');
    if (!hosts.has(host) || (origin && origin !== `http://${host}`) || req.get('sec-fetch-site') === 'cross-site') { res.status(403).json({ error: 'This dashboard is available only from its local browser address.' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (req.method !== 'GET') { res.status(405).json({ error: 'This dashboard is read-only.' }); return; }
    next();
  });
  let lastRefresh = 0;
  app.get('/api/calls', async (req, res) => {
    if (Object.keys(req.query).some(key => key !== 'refresh') || (req.query.refresh !== undefined && req.query.refresh !== '1')) { res.status(400).json({ error: 'Invalid dashboard query.' }); return; }
    const refresh = req.query.refresh === '1';
    if (refresh && Date.now() - lastRefresh < 5000) { res.status(429).json({ error: 'Wait a few seconds before refreshing provider records again.' }); return; }
    if (refresh) lastRefresh = Date.now();
    res.json(await data.get(refresh));
  });
  app.get('/', (_req, res) => res.sendFile(html));
  app.use((_req, res) => res.status(404).json({ error: 'Not found.' }));
  const errors: ErrorRequestHandler = (_error, _req, res, _next) => { res.status(503).json({ error: 'Call data is unavailable. No call was placed; try refreshing again.' }); };
  app.use(errors);
  return app;
}
