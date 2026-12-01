export interface ReportedCost {
  amount: number | null; unit: string | null; currency: string | null; source: string; note: string; provisional?: boolean;
}
export interface LlmPurposeUsage {
  purpose: string; provider: string | null; model: string | null;
  inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null;
}
export interface DirectAiUsage {
  requests: number | null; cost: null; status: 'not_metered' | 'credential_expired' | 'observed'; note: string;
  inputTokens?: number | null; outputTokens?: number | null; estimatedUsd?: number | null; failures?: number; pricingNote?: string; models?: string[];
}
export interface DashboardCall {
  id: string; purpose: string; status: string; createdAt: string; durationSeconds: number | null; terminationReason: string | null;
  providerCost: ReportedCost; reportedTotalCost: ReportedCost;
  costBreakdown: Array<{ label: string; amount: number; unit: string; currency: string | null }>;
  llmUsage: { provider: string | null; model: string | null; inputTokens: number | null; outputTokens: number | null; totalTokens: number | null; cachedInputTokens: number | null; billing: 'bolna' | 'connected_provider' | 'mixed' | 'unknown'; source: string; note: string; breakdown: LlmPurposeUsage[] };
  apiUsage: { llmRequests: number | null; toolRequests: number | null; toolSuccesses: number | null; nativeToolRequests: number | null; knowledgeBaseRequests: number | null; source: string; note: string };
  latency: { firstReplyMs: number | null; medianReplyMs: number | null; replySamples: number; source: string; note: string };
  decisionsUsage: DirectAiUsage;
  chatFallbackUsage?: DirectAiUsage;
  detailAvailable: boolean;
}
export interface CallDashboardResponse {
  generatedAt: string; refreshedAt: string | null; refreshing: boolean; warnings: string[]; calls: DashboardCall[];
  unallocatedAiUsage?: { requests: number; failures: number; estimatedUsd: number | null; actualBill: null; pricingNote: string; note: string; decisions: DirectAiUsage; chatFallback: DirectAiUsage };
  totals: { reportedCostGroups: Array<{ unit: string; currency: string | null; amount: number; calls: number }>; calls: number; durationSeconds: number; unknownCostCalls: number; knownTokenCalls: number };
}
