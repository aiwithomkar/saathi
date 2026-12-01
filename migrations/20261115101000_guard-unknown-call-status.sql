-- Unknown provider states remain active until reconciled to a terminal state.

CREATE OR REPLACE FUNCTION public.saathi_commit_job(p_job_id text,p_expected_version integer,p_state jsonb,p_action text,p_photo jsonb DEFAULT NULL)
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
   IF EXISTS(SELECT 1 FROM public.saathi_calls WHERE job_id=p_job_id AND status NOT IN ('completed','no-answer','busy','failed','canceled','stopped','error','balance-low')) THEN RAISE EXCEPTION 'ACTIVE_CALL_PREVENTS_RESET'; END IF;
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

CREATE OR REPLACE FUNCTION public.saathi_reserve_call(p_id uuid,p_job_id text,p_worker_id text,p_purpose text,p_key text,p_context_hash text)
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
 WHERE job_id=p_job_id AND status NOT IN ('completed','no-answer','busy','failed','canceled','stopped','error','balance-low')
 ORDER BY created_at DESC LIMIT 1;
 IF FOUND THEN RETURN jsonb_build_object('created',false,'call',to_jsonb(existing)); END IF;
 INSERT INTO public.saathi_calls(id,job_id,worker_id,purpose,idempotency_key,context_hash)
 VALUES(p_id,p_job_id,p_worker_id,p_purpose,p_key,p_context_hash) RETURNING * INTO existing;
 RETURN jsonb_build_object('created',true,'call',to_jsonb(existing));
END $$;
