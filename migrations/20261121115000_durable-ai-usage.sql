-- Counts-only AI telemetry is shared by the hosted app and the local dashboard.
-- Event IDs are deterministic hashes, so a lost write response or replay of the
-- legacy local ledger cannot add the same observed request twice.
CREATE TABLE public.saathi_ai_usage (
  event_id text PRIMARY KEY CHECK (event_id ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('decision','chat_fallback')),
  occurred_at timestamptz NOT NULL,
  call_id uuid,
  request_id text CHECK (length(request_id) <= 150),
  model text NOT NULL CHECK (length(model) BETWEEN 1 AND 150),
  latency_ms integer NOT NULL CHECK (latency_ms >= 0),
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  ok boolean NOT NULL,
  error_code text CHECK (length(error_code) <= 100),
  input_tokens integer CHECK (input_tokens >= 0),
  output_tokens integer CHECK (output_tokens >= 0),
  cached_input_tokens integer CHECK (cached_input_tokens >= 0),
  cache_write_tokens integer CHECK (cache_write_tokens >= 0),
  estimated_usd numeric CHECK (estimated_usd >= 0),
  pricing_note text CHECK (length(pricing_note) <= 500),
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX saathi_ai_usage_time ON public.saathi_ai_usage(occurred_at DESC,event_id);
CREATE INDEX saathi_ai_usage_call ON public.saathi_ai_usage(call_id,occurred_at DESC);
ALTER TABLE public.saathi_ai_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.saathi_ai_usage FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT ON public.saathi_ai_usage TO project_admin;
