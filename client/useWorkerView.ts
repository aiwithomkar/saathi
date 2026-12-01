import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { ScreenCommand, ScreenName } from './types';
import { VIEW_OVERLAYS, type WorkerViewReport, type ViewOverlay } from '../shared/view';

type Options = {
  enabled: boolean;
  assignment?: string;
  screen: ScreenName;
  urgent: boolean;
  isCurrentAssignment: (assignment: string) => boolean;
  onNavigate: (screen: ScreenName, assignment: string) => void;
  onHighlight: (highlight: string | null, assignment: string) => void;
  onAcknowledged: (assignment: string) => void;
};

/** One independent channel for actual rendered surfaces and targeted commands. */
export function useWorkerView(options: Options) {
  const viewId = useRef(crypto.randomUUID());
  const sequence = useRef(0);
  const latest = useRef(options); latest.current = options;
  const pollNow = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<'live' | 'syncing' | 'paused'>('live');

  useEffect(() => {
    const assignment = options.assignment;
    if (!options.enabled || !assignment) return;
    let stopped = false;
    let departed = false;
    let frame = 0;
    let nextFrame = 0;
    let sending: AbortController | null = null;
    let polling = false;
    let lastPoll = 0;
    let acknowledging = false;
    let command: ScreenCommand | null = null;
    let lastReport: WorkerViewReport | null = null;
    let delivered: WorkerViewReport | null = null;
    const seen = new Set<string>();
    // The parent ref changes before React commits/reset-effect cleanup runs.
    const current = () => !stopped && latest.current.isCurrentAssignment(assignment) && latest.current.assignment === assignment;
    const surface = () => {
      const page = document.querySelector<HTMLElement>('[data-saathi-screen]');
      if (!page || !page.getClientRects().length || page.dataset.saathiScreen !== latest.current.screen) return null;
      const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')).filter(node => node.getClientRects().length);
      const candidate = dialogs.at(-1)?.dataset.saathiOverlay;
      const overlay: ViewOverlay | null = dialogs.length ? VIEW_OVERLAYS.includes(candidate as ViewOverlay) ? candidate as ViewOverlay : 'other' : null;
      return { name: latest.current.screen, visible: document.visibilityState === 'visible' && !departed, overlay };
    };
    const same = (a: Pick<WorkerViewReport, 'name' | 'visible' | 'overlay'>, b: Pick<WorkerViewReport, 'name' | 'visible' | 'overlay'>) => a.name === b.name && a.visible === b.visible && a.overlay === b.overlay;
    const acknowledge = async (report: WorkerViewReport) => {
      const active = command;
      const rendered = surface();
      if (!current() || departed || acknowledging || !active || active.name !== report.name || report.overlay || !report.visible || !rendered || !same(rendered, report) || lastReport?.sequence !== report.sequence || Date.parse(active.expiresAt) <= Date.now()) return;
      acknowledging = true;
      try {
        await api(`/api/screen/commands/${encodeURIComponent(active.id)}/ack`, { method: 'POST', headers: { 'X-Saathi-Assignment': assignment }, body: JSON.stringify({ name: report.name, visible: true, viewId: report.viewId, sequence: report.sequence }) });
        if (!current() || departed) return;
        seen.add(active.id);
        if (command?.id === active.id) { command = null; latest.current.onAcknowledged(assignment); }
      } catch { /* A changed view or temporary failure is retried on the next poll. */ }
      finally { acknowledging = false; }
    };
    const report = async (force: boolean, departing = false) => {
      const actual = surface();
      const rendered = actual && departing ? { ...actual, visible: false } : actual;
      if (!current() || (departed && !departing) || !rendered) return;
      if (!force && lastReport && same(rendered, lastReport)) return;
      const meaningful = !lastReport || !same(rendered, lastReport);
      const body: WorkerViewReport = { ...rendered, viewId: viewId.current, sequence: ++sequence.current, renderedAt: new Date().toISOString() };
      lastReport = body; delivered = null;
      sending?.abort(); sending = departing ? null : new AbortController();
      const controller = sending;
      const timeout = controller ? window.setTimeout(() => controller.abort(), 5000) : undefined;
      if (meaningful && !departing) setStatus('syncing');
      try {
        if (departing) {
          // This small report survives pagehide/reload without a beacon's missing assignment header.
          const response = await fetch('/api/screen', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-Saathi-Assignment': assignment }, body: JSON.stringify(body) });
          if (!response.ok) throw new Error('View report was not accepted');
        } else await api('/api/screen', { method: 'POST', headers: { 'X-Saathi-Assignment': assignment }, body: JSON.stringify(body), signal: controller!.signal });
        if (current() && lastReport.sequence === body.sequence) { delivered = body; setStatus('live'); void acknowledge(body); }
      } catch { if (current() && lastReport.sequence === body.sequence) setStatus('paused'); }
      finally { if (timeout !== undefined) window.clearTimeout(timeout); }
    };
    const schedule = (force = false) => {
      if (!current() || departed) return;
      cancelAnimationFrame(frame); cancelAnimationFrame(nextFrame);
      frame = requestAnimationFrame(() => { nextFrame = requestAnimationFrame(() => { void report(force); }); });
    };
    const poll = async (force = false) => {
      if (!current() || departed || polling || document.visibilityState !== 'visible') return;
      if (!force && Date.now() - lastPoll < (latest.current.urgent ? 1000 : 15000)) return;
      lastPoll = Date.now();
      polling = true;
      try {
        const result = await api<{ commands: (ScreenCommand & { viewId?: string | null })[] }>(`/api/screen/commands?viewId=${encodeURIComponent(viewId.current)}`);
        if (!current() || departed || document.visibilityState !== 'visible') return;
        const incoming = result.commands.find(item => item.viewId === viewId.current && Date.parse(item.createdAt) >= Date.parse(assignment) && !seen.has(item.id) && item.status === 'requested' && Date.parse(item.expiresAt) > Date.now());
        if (incoming && incoming.id !== command?.id) { command = incoming; latest.current.onHighlight(incoming.highlight, assignment); latest.current.onNavigate(incoming.name, assignment); if (delivered) void acknowledge(delivered); }
        else if (delivered) void acknowledge(delivered);
      } catch { /* State/provider refresh failures cannot stop this channel. */ }
      finally { polling = false; }
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') { cancelAnimationFrame(frame); cancelAnimationFrame(nextFrame); void report(true, true); }
      else { schedule(true); void poll(true); }
    };
    const observer = new MutationObserver(() => schedule());
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-saathi-screen', 'data-saathi-overlay', 'aria-modal'] });
    document.addEventListener('visibilitychange', visibility);
    const pageshow = () => { departed = false; visibility(); };
    window.addEventListener('pageshow', pageshow);
    window.addEventListener('online', visibility);
    const pagehide = () => { departed = true; cancelAnimationFrame(frame); cancelAnimationFrame(nextFrame); void report(true, true); };
    window.addEventListener('pagehide', pagehide);
    const heartbeat = window.setInterval(() => { if (!departed && document.visibilityState === 'visible') schedule(true); }, 4000);
    const commandTimer = window.setInterval(() => void poll(), 1000);
    pollNow.current = () => void poll(true);
    schedule(true); void poll(true);
    return () => { stopped = true; pollNow.current = null; sending?.abort(); observer.disconnect(); cancelAnimationFrame(frame); cancelAnimationFrame(nextFrame); window.clearInterval(heartbeat); window.clearInterval(commandTimer); document.removeEventListener('visibilitychange', visibility); window.removeEventListener('pageshow', pageshow); window.removeEventListener('online', visibility); window.removeEventListener('pagehide', pagehide); };
  }, [options.enabled, options.assignment]);
  useEffect(() => { if (options.urgent) pollNow.current?.(); }, [options.urgent]);
  return status;
}
