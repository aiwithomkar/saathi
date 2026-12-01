import 'dotenv/config';
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { resolve } from 'node:path';

export interface Config {
  port: number;
  host: string;
  publicUrl: string;
  insforgeUrl: string;
  insforgeApiKey: string;
  photoBucket: string;
  serviceCode: string;
  sessionSecret: string;
  workerAccessToken?: string;
  bolnaApiKey: string;
  bolnaAgentId: string;
  testPhoneNumber: string;
  fromPhoneNumber?: string;
  bolnaToolSecret: string;
  nodeEnv: string;
  demoControls?: boolean;
}

export function loadConfig(): Config {
  let project: Record<string, string> = {};
  const projectPath = resolve('.insforge/project.json');
  if (existsSync(projectPath)) {
    try { project = JSON.parse(readFileSync(projectPath, 'utf8')); } catch { /* A malformed link is reported as not configured. */ }
  }
  let serviceCode = process.env.SAATHI_SERVICE_CODE;
  if (!serviceCode) {
    serviceCode = String(randomInt(1000, 10000));
    appendFileSync(resolve('.env'), `\nSAATHI_SERVICE_CODE=${serviceCode}\n`, { mode: 0o600 });
    process.env.SAATHI_SERVICE_CODE = serviceCode;
  }
  return {
    port: Number(process.env.PORT || 3100), host: process.env.HOST || '127.0.0.1',
    publicUrl: (process.env.PUBLIC_APP_URL || process.env.PUBLIC_URL || '').replace(/\/$/, ''),
    insforgeUrl: process.env.INSFORGE_URL || project.oss_host || '',
    insforgeApiKey: process.env.INSFORGE_API_KEY || project.api_key || '',
    photoBucket: 'saathi-evidence', serviceCode,
    sessionSecret: process.env.SESSION_SECRET || '',
    workerAccessToken: process.env.SAATHI_WORKER_ACCESS_TOKEN || undefined,
    bolnaApiKey: process.env.BOLNA_API_KEY || '',
    bolnaAgentId: process.env.BOLNA_AGENT_ID || '',
    testPhoneNumber: process.env.BOLNA_TEST_PHONE_NUMBER || '',
    fromPhoneNumber: process.env.BOLNA_FROM_PHONE_NUMBER || undefined,
    bolnaToolSecret: process.env.BOLNA_TOOL_SECRET || '',
    nodeEnv: process.env.NODE_ENV || 'development',
    demoControls: process.env.SAATHI_DEMO_CONTROLS === 'true',
  };
}
