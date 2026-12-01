CREATE TABLE public.saathi_jobs (
  id text PRIMARY KEY,
  worker_id text NOT NULL,
  state jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (state->>'id' = id),
  CHECK (state->>'workerId' = worker_id),
  CHECK (state->>'status' IN ('assigned','arrival_pending','in_progress','awaiting_payment','payment_confirmed','completed')),
  CHECK (pg_column_size(state) < 32768)
);

CREATE TABLE public.saathi_photos (
  id uuid PRIMARY KEY,
  job_id text NOT NULL REFERENCES public.saathi_jobs(id),
  step text NOT NULL CHECK (step IN ('before','sweeping','mopping')),
  object_key text NOT NULL UNIQUE,
  provider_url text NOT NULL,
  mime_type text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id,step)
);

CREATE TABLE public.saathi_calls (
  id uuid PRIMARY KEY,
  job_id text NOT NULL REFERENCES public.saathi_jobs(id),
  worker_id text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('assignment','arrival','help','payment')),
  idempotency_key text NOT NULL,
  context_hash text NOT NULL UNIQUE,
  execution_id text UNIQUE,
  status text NOT NULL DEFAULT 'submitting',
  duration_seconds numeric,
  recording_status text NOT NULL DEFAULT 'processing' CHECK (recording_status IN ('processing','available','unavailable')),
  transcript text,
  summary text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id,idempotency_key)
);
CREATE INDEX saathi_calls_job_created ON public.saathi_calls(job_id,created_at DESC);

CREATE TABLE public.saathi_earnings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id text NOT NULL UNIQUE REFERENCES public.saathi_jobs(id),
  worker_id text NOT NULL,
  amount numeric NOT NULL CHECK (amount >= 0),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  payout_status text NOT NULL DEFAULT 'pending' CHECK (payout_status='pending')
);

CREATE TABLE public.saathi_bootstrap_tokens (
  token_hash text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('worker','presenter')),
  worker_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE TABLE public.saathi_sessions (
  token_hash text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('worker','presenter')),
  worker_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.saathi_screen_state (
  worker_id text PRIMARY KEY,
  name text NOT NULL CHECK (name IN ('job','arrival','cleaning','payment','calls','earnings')),
  visible boolean NOT NULL DEFAULT false,
  seen_at timestamptz NOT NULL DEFAULT now(),
  command_id uuid,
  highlight text
);
CREATE TABLE public.saathi_screen_commands (
  id uuid PRIMARY KEY,
  worker_id text NOT NULL,
  job_id text NOT NULL REFERENCES public.saathi_jobs(id),
  call_id uuid REFERENCES public.saathi_calls(id),
  name text NOT NULL CHECK (name IN ('job','arrival','cleaning','payment','calls','earnings')),
  highlight text,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','displayed','expired','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  displayed_at timestamptz
);
CREATE INDEX saathi_screen_commands_worker ON public.saathi_screen_commands(worker_id,created_at DESC);

CREATE TABLE public.saathi_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id text NOT NULL REFERENCES public.saathi_jobs(id),
  type text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- No direct browser data API access. Only the trusted app backend uses its
-- server-only project-admin credential; its routes enforce worker/presenter scope.
ALTER TABLE public.saathi_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saathi_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saathi_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saathi_earnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saathi_bootstrap_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saathi_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saathi_screen_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saathi_screen_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saathi_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.saathi_jobs,public.saathi_photos,public.saathi_calls,
  public.saathi_earnings,public.saathi_bootstrap_tokens,public.saathi_sessions,
  public.saathi_screen_state,public.saathi_screen_commands,public.saathi_events
  FROM anon,authenticated;

CREATE FUNCTION public.saathi_commit_job(p_job_id text,p_expected_version integer,p_state jsonb,p_action text,p_photo jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE previous public.saathi_jobs%ROWTYPE; result jsonb;
BEGIN
 SELECT * INTO previous FROM public.saathi_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'JOB_NOT_FOUND'; END IF;
 IF previous.version <> p_expected_version THEN RAISE EXCEPTION 'VERSION_CONFLICT'; END IF;
 IF p_state->>'id' <> previous.id OR p_state->>'workerId' <> previous.worker_id THEN RAISE EXCEPTION 'IMMUTABLE_IDENTITY'; END IF;
 IF p_state->>'bill' IS DISTINCT FROM previous.state->>'bill' OR p_state->>'earnings' IS DISTINCT FROM previous.state->>'earnings' THEN RAISE EXCEPTION 'IMMUTABLE_PRICE'; END IF;
 IF previous.state->>'status'='completed' AND p_action<>'reset' AND p_state->>'status'<>'completed' THEN RAISE EXCEPTION 'COMPLETED_JOB'; END IF;
 IF p_action='reset' THEN
   IF EXISTS(SELECT 1 FROM public.saathi_calls WHERE job_id=p_job_id AND status IN ('submitting','dispatch_unknown','queued','initiated','ringing','in-progress','in_progress','ongoing','call-disconnected')) THEN RAISE EXCEPTION 'ACTIVE_CALL_PREVENTS_RESET'; END IF;
   DELETE FROM public.saathi_earnings WHERE job_id=p_job_id;
   DELETE FROM public.saathi_photos WHERE job_id=p_job_id;
   UPDATE public.saathi_screen_commands SET status='expired' WHERE job_id=p_job_id AND status='requested';
 END IF;
 IF p_state->>'status'='completed' AND previous.state->>'status'<>'completed' THEN
   IF p_action<>'worker_finish' OR previous.state->>'status'<>'payment_confirmed' THEN RAISE EXCEPTION 'FINISH_REQUIRES_WORKER_AND_PAYMENT'; END IF;
   INSERT INTO public.saathi_earnings(job_id,worker_id,amount)
   VALUES(p_job_id,previous.worker_id,(previous.state->>'earnings')::numeric)
   ON CONFLICT(job_id) DO NOTHING;
 END IF;
 IF p_photo IS NOT NULL THEN
   INSERT INTO public.saathi_photos(id,job_id,step,object_key,provider_url,mime_type)
   VALUES((p_photo->>'id')::uuid,p_job_id,p_photo->>'step',p_photo->>'key',p_photo->>'url',p_photo->>'mimeType')
   ON CONFLICT(job_id,step) DO UPDATE SET id=EXCLUDED.id,object_key=EXCLUDED.object_key,provider_url=EXCLUDED.provider_url,mime_type=EXCLUDED.mime_type,created_at=now();
 END IF;
 result=jsonb_set(p_state,'{version}',to_jsonb(previous.version+1));
 UPDATE public.saathi_jobs SET state=result,version=previous.version+1,updated_at=now() WHERE id=p_job_id;
 INSERT INTO public.saathi_events(job_id,type) VALUES(p_job_id,p_action);
 RETURN result;
END $$;

CREATE FUNCTION public.saathi_reserve_call(p_id uuid,p_job_id text,p_worker_id text,p_purpose text,p_key text,p_context_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE existing public.saathi_calls%ROWTYPE; current_job public.saathi_jobs%ROWTYPE;
BEGIN
 SELECT * INTO current_job FROM public.saathi_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR current_job.worker_id<>p_worker_id THEN RAISE EXCEPTION 'JOB_NOT_FOUND'; END IF;
 SELECT * INTO existing FROM public.saathi_calls WHERE job_id=p_job_id AND idempotency_key=p_key;
 IF FOUND THEN
   IF existing.purpose<>p_purpose THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN jsonb_build_object('created',false,'call',to_jsonb(existing));
 END IF;
 SELECT * INTO existing FROM public.saathi_calls
 WHERE job_id=p_job_id AND status IN ('submitting','dispatch_unknown','queued','initiated','ringing','in-progress','in_progress','ongoing','call-disconnected')
 ORDER BY created_at DESC LIMIT 1;
 IF FOUND THEN RETURN jsonb_build_object('created',false,'call',to_jsonb(existing)); END IF;
 INSERT INTO public.saathi_calls(id,job_id,worker_id,purpose,idempotency_key,context_hash)
 VALUES(p_id,p_job_id,p_worker_id,p_purpose,p_key,p_context_hash) RETURNING * INTO existing;
 RETURN jsonb_build_object('created',true,'call',to_jsonb(existing));
END $$;

CREATE FUNCTION public.saathi_claim_bootstrap(p_token_hash text,p_session_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE bootstrap public.saathi_bootstrap_tokens%ROWTYPE;
BEGIN
 UPDATE public.saathi_bootstrap_tokens SET used_at=now()
 WHERE token_hash=p_token_hash AND used_at IS NULL AND expires_at>now() RETURNING * INTO bootstrap;
 IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_BOOTSTRAP'; END IF;
 INSERT INTO public.saathi_sessions(token_hash,role,worker_id,expires_at)
 VALUES(p_session_hash,bootstrap.role,bootstrap.worker_id,now()+interval '24 hours');
 RETURN jsonb_build_object('role',bootstrap.role,'workerId',bootstrap.worker_id);
END $$;

CREATE FUNCTION public.saathi_update_call(p_id uuid,p_update jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE c public.saathi_calls%ROWTYPE; new_status text;
BEGIN
 SELECT * INTO c FROM public.saathi_calls WHERE id=p_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'CALL_NOT_FOUND'; END IF;
 new_status=COALESCE(p_update->>'status',c.status);
 IF c.status IN ('completed','no-answer','busy','failed','canceled','stopped','error','balance-low') THEN new_status=c.status; END IF;
 IF c.execution_id IS NOT NULL AND p_update ? 'execution_id' AND c.execution_id IS DISTINCT FROM p_update->>'execution_id' THEN RAISE EXCEPTION 'EXECUTION_ALREADY_BOUND'; END IF;
 UPDATE public.saathi_calls SET
  status=new_status,
  execution_id=COALESCE(p_update->>'execution_id',execution_id),
  duration_seconds=COALESCE((p_update->>'duration_seconds')::numeric,duration_seconds),
  recording_status=CASE WHEN recording_status='available' THEN recording_status ELSE COALESCE(p_update->>'recording_status',recording_status) END,
  transcript=COALESCE(p_update->>'transcript',transcript),summary=COALESCE(p_update->>'summary',summary),
  error=CASE WHEN p_update ? 'error' THEN p_update->>'error' ELSE error END,updated_at=now()
 WHERE id=p_id RETURNING * INTO c;
 RETURN to_jsonb(c);
END $$;

CREATE FUNCTION public.saathi_ack_screen(p_id uuid,p_worker_id text,p_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE cmd public.saathi_screen_commands%ROWTYPE;
BEGIN
 UPDATE public.saathi_screen_commands SET status='displayed',displayed_at=now()
 WHERE id=p_id AND worker_id=p_worker_id AND name=p_name AND status='requested' AND expires_at>now()
 RETURNING * INTO cmd;
 IF NOT FOUND THEN RAISE EXCEPTION 'COMMAND_EXPIRED_OR_INVALID'; END IF;
 INSERT INTO public.saathi_screen_state(worker_id,name,visible,seen_at,command_id,highlight)
 VALUES(p_worker_id,p_name,true,now(),p_id,cmd.highlight)
 ON CONFLICT(worker_id) DO UPDATE SET name=EXCLUDED.name,visible=true,seen_at=now(),command_id=p_id,highlight=EXCLUDED.highlight;
 RETURN to_jsonb(cmd);
END $$;

REVOKE ALL ON FUNCTION public.saathi_commit_job(text,integer,jsonb,text,jsonb) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.saathi_reserve_call(uuid,text,text,text,text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.saathi_claim_bootstrap(text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.saathi_ack_screen(uuid,text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.saathi_update_call(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_commit_job(text,integer,jsonb,text,jsonb) TO project_admin;
GRANT EXECUTE ON FUNCTION public.saathi_reserve_call(uuid,text,text,text,text,text) TO project_admin;
GRANT EXECUTE ON FUNCTION public.saathi_claim_bootstrap(text,text) TO project_admin;
GRANT EXECUTE ON FUNCTION public.saathi_ack_screen(uuid,text,text) TO project_admin;
GRANT EXECUTE ON FUNCTION public.saathi_update_call(uuid,jsonb) TO project_admin;
GRANT ALL ON public.saathi_jobs,public.saathi_photos,public.saathi_calls,public.saathi_earnings,
 public.saathi_bootstrap_tokens,public.saathi_sessions,public.saathi_screen_state,public.saathi_screen_commands,public.saathi_events TO project_admin;
GRANT USAGE,SELECT ON SEQUENCE public.saathi_events_id_seq TO project_admin;
