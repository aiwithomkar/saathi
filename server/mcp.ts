import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { VoiceSnapshot } from './voice-snapshot.js';

export interface WorkerScope { callId: string; workerId: string; jobId: string; snapshot?: VoiceSnapshot }

const screen = z.enum(['job', 'arrival', 'cleaning', 'payment', 'calls', 'earnings']);
const step = z.enum(['before', 'sweeping', 'mopping']);
const highlight = z.enum(['directions', 'reached', 'take_before_photo', 'take_sweeping_photo', 'take_mopping_photo', 'service_code', 'request_payment_help', 'finish_job']);
const definitions = {
  get_job_context: { description: 'The single live-state check for this call: current rendered screen/panel, saved arrival/photo/code/payment, recent button observations and the exact next step with Hindi facts. Call at the start and before every answer about the screen, taps, progress or what to do next. This checks only; it does not navigate. Use arrivalSaved and doNotRepeat to avoid asking for completed work again.', schema: z.strictObject({}) },
  get_worker_screen: { description: 'Read which screen the worker actually has open, visibility and its freshness. A hidden or stale screen is not displayed confirmation.', schema: z.strictObject({}) },
  get_worker_activity: { description: 'Read recent worker taps and action results with device/server evidence sources, saved checkpoints and screen freshness. Use when asked whether a button was tapped or a step happened. A device request is not saved success; missing events mean unconfirmed. External Maps/camera screens cannot be observed.', schema: z.strictObject({}) },
  show_worker_screen: { description: 'Request an allowed screen inside the worker app and optionally highlight a control. This cannot open Safari, Maps, camera or permission prompts. The result may be requested rather than displayed; verify the command before saying the screen is open.', schema: z.strictObject({ screen, highlight: highlight.nullable().optional() }) },
  get_screen_command_status: { description: 'Check whether the worker device acknowledged rendering a requested screen. This is never evidence of a user tap; use get_job_context for taps. Say it is currently open only if displayed is true; status alone is a past acknowledgment. Otherwise ask the worker to return to Safari.', schema: z.strictObject({ commandId: z.string().min(1).max(100) }) },
  verify_service_code: { description: 'Check the code the worker obtained from the customer. Never reveal, infer or ask the backend for the correct code. A wrong code does not permit work to start.', schema: z.strictObject({ code: z.string().regex(/^\d{4,8}$/) }) },
  review_step_evidence: { description: 'Read whether a photo is actually saved for a work checkpoint. Submitted evidence is not proof of hygiene. Tell the worker about missing evidence or a needed retake.', schema: z.strictObject({ step }) },
  get_service_guidance: { description: 'Retrieve approved business instructions for a cleaning or app-help topic. Use this before explaining work methods or policy. Prices and current state still come from get_job_context.', schema: z.strictObject({ topic: z.enum(['scope', 'arrival', 'sweeping', 'mopping', 'photos', 'payment', 'help']) }) },
  report_issue: { description: 'Record a genuine worker problem without erasing completed steps. It does not invent a dispatcher response, resolve an issue, or authorize unsafe work.', schema: z.strictObject({ type: z.enum(['customer_unavailable', 'missing_equipment', 'unsafe', 'technical', 'other']), description: z.string().min(1).max(500) }) },
  prepare_payment: { description: 'Prepare the fixed demo bill only after required work checkpoints are saved. The QR is simulated and no real payment should be made.', schema: z.strictObject({}) },
  get_payment_status: { description: 'Read authoritative simulated customer-payment and earnings status. The worker saying paid is not payment confirmation. Only a protected presenter can confirm demo payment.', schema: z.strictObject({}) },
  complete_job: { description: 'Check completion or finalize only after the backend has the worker authenticated Finish job action and all prerequisites. You cannot finish the job from payment status alone. If worker confirmation is missing, ask the worker to tap Finish job.', schema: z.strictObject({}) },
} as const;

export type WorkerToolName = keyof typeof definitions;
export const workerToolNames = Object.keys(definitions) as WorkerToolName[];
export const workerToolDefinitions = workerToolNames.map((name) => ({
  name,
  description: definitions[name].description,
  inputSchema: z.toJSONSchema(definitions[name].schema) as { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean },
}));

// Keep legacy routes callable for compatibility, but present one state reader
// to the caller so checking the screen never requires a chain of model turns.
export const workerVoiceToolDefinitions = workerToolDefinitions.filter(tool => !['get_worker_screen', 'get_worker_activity', 'review_step_evidence'].includes(tool.name));

export function isWorkerToolName(name: string): name is WorkerToolName {
  return Object.prototype.hasOwnProperty.call(definitions, name);
}

export interface WorkerMcpHandlers {
  invoke(name: WorkerToolName, args: Record<string, unknown>, scope: WorkerScope): Promise<unknown>;
}

/** Each request gets a real MCP session with immutable server-side scope.
 * The voice model never supplies scope inside tools/call arguments. Isolated
 * sessions also prevent concurrent calls from sharing mutable authorization.
 */
export function createWorkerMcp(handlers: WorkerMcpHandlers) {
  return {
    transport: 'mcp-in-memory' as const,
    async invoke(name: string, args: Record<string, unknown>, scope: WorkerScope): Promise<unknown> {
      if (!isWorkerToolName(name)) throw new Error('Unknown worker tool');
      if (!scope.callId || !scope.workerId || !scope.jobId) throw new Error('Missing authorized call scope');
      const authorizedScope = Object.freeze({ ...scope });
      const server = new Server({ name: 'saathi-worker-mcp', version: '0.1.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: workerToolDefinitions }));
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        if (!isWorkerToolName(request.params.name)) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'unknown_tool' }) }], isError: true };
        const parsed = definitions[request.params.name].schema.safeParse(request.params.arguments ?? {});
        if (!parsed.success) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'invalid_tool_arguments' }) }], isError: true };
        try {
          const args = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== null));
          const value = await handlers.invoke(request.params.name, args, authorizedScope);
          return { content: [{ type: 'text', text: JSON.stringify(value ?? { ok: true }) }] };
        } catch (error) {
          const safe = error as { statusCode?: number; status?: number; code?: string; message?: string };
          const status = safe.statusCode ?? safe.status ?? 500;
          const message = status >= 400 && status < 500 ? safe.message : 'The action could not be completed. Please retry or ask for help.';
          return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: status < 500 ? safe.code ?? 'action_not_allowed' : 'tool_failed', message } }) }], isError: true };
        }
      });
      const client = new Client({ name: 'saathi-bolna-bridge', version: '0.1.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const result = await client.callTool({ name, arguments: args });
        const content = result.content as Array<{ type: string; text?: string }>;
        const payload = content.find((item) => item.type === 'text')?.text;
        if (!payload) throw new Error('MCP returned no tool result');
        return JSON.parse(payload);
      } finally {
        await Promise.allSettled([client.close(), server.close()]);
      }
    },
    async close() { /* Request-scoped sessions are closed in finally. */ },
  };
}
