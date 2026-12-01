-- Bind reservations and screen requests to the current demo assignment atomically.
-- Legacy reservation RPC stays available during rolling server replacement; runtime uses the guarded RPC.

CREATE FUNCTION public.saathi_reserve_call_for_assignment(p_id uuid,p_job_id text,p_worker_id text,p_purpose text,p_key text,p_context_hash text,p_assigned_at text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE existing public.saathi_calls%ROWTYPE; current_job public.saathi_jobs%ROWTYPE;
BEGIN
 SELECT * INTO current_job FROM public.saathi_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR current_job.worker_id<>p_worker_id THEN RAISE EXCEPTION 'JOB_NOT_FOUND'; END IF;
 IF current_job.state->>'assignedAt' IS DISTINCT FROM p_assigned_at THEN RAISE EXCEPTION 'ASSIGNMENT_CHANGED'; END IF;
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

REVOKE ALL ON FUNCTION public.saathi_reserve_call_for_assignment(uuid,text,text,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_reserve_call_for_assignment(uuid,text,text,text,text,text,text) TO project_admin;

CREATE FUNCTION public.saathi_request_screen(p_id uuid,p_job_id text,p_worker_id text,p_call_id uuid,p_name text,p_highlight text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE current_job public.saathi_jobs%ROWTYPE; scoped_call public.saathi_calls%ROWTYPE; cmd public.saathi_screen_commands%ROWTYPE;
BEGIN
 SELECT * INTO current_job FROM public.saathi_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR current_job.worker_id<>p_worker_id THEN RAISE EXCEPTION 'JOB_NOT_FOUND'; END IF;
 SELECT * INTO scoped_call FROM public.saathi_calls WHERE id=p_call_id AND job_id=p_job_id AND worker_id=p_worker_id;
 IF NOT FOUND OR scoped_call.status IN ('completed','no-answer','busy','failed','canceled','stopped','error','balance-low')
   OR scoped_call.created_at < (current_job.state->>'assignedAt')::timestamptz THEN RAISE EXCEPTION 'CALL_SCOPE_EXPIRED'; END IF;
 UPDATE public.saathi_screen_commands SET status='expired' WHERE worker_id=p_worker_id AND status='requested';
 INSERT INTO public.saathi_screen_commands(id,worker_id,job_id,call_id,name,highlight,expires_at)
 VALUES(p_id,p_worker_id,p_job_id,p_call_id,p_name,p_highlight,now()+interval '45 seconds') RETURNING * INTO cmd;
 RETURN to_jsonb(cmd);
END $$;
REVOKE ALL ON FUNCTION public.saathi_request_screen(uuid,text,text,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_request_screen(uuid,text,text,uuid,text,text) TO project_admin;
