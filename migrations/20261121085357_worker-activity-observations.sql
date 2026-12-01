-- Device observations never establish successful work. Browser data access is denied.
CREATE TABLE public.saathi_worker_activity (
 id uuid PRIMARY KEY,
 job_id text NOT NULL REFERENCES public.saathi_jobs(id),
 worker_id text NOT NULL,
 assigned_at text NOT NULL,
 action text NOT NULL CHECK(action IN ('directions','location','arrival','photo_picker','photo_selection','photo_upload','code_verification','start_cleaning','payment_help','finish_job','issue_report','navigation','visibility','scenario_setup','simulated_journey','call_request','recording_playback')),
 outcome text NOT NULL CHECK(outcome IN ('requested','selected','cancelled','response_received','failed','visible','hidden','returned','started','paused','ended')),
 screen text CHECK(screen IN ('job','arrival','cleaning','payment','calls','earnings')),
 step text CHECK(step IN ('before','sweeping','mopping')),
 error_code text CHECK(error_code IN ('permission_denied','timeout','position_unavailable','upload_failed','request_failed','invalid_code','media_error','unknown')),
 occurred_at timestamptz NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX saathi_worker_activity_recent ON public.saathi_worker_activity(job_id,assigned_at,recorded_at DESC);
CREATE INDEX saathi_events_assignment_recent ON public.saathi_events(job_id,(details->>'assignment'),created_at DESC);
ALTER TABLE public.saathi_worker_activity ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.saathi_worker_activity FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.saathi_worker_activity TO project_admin;

CREATE FUNCTION public.saathi_record_worker_activity(p_job_id text,p_worker_id text,p_assigned_at text,p_event jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE current_job public.saathi_jobs%ROWTYPE; existing public.saathi_worker_activity%ROWTYPE; occurred timestamptz;
BEGIN
 SELECT * INTO current_job FROM public.saathi_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR current_job.worker_id<>p_worker_id THEN RAISE EXCEPTION 'JOB_NOT_FOUND'; END IF;
 IF current_job.state->>'assignedAt' IS DISTINCT FROM p_assigned_at THEN RAISE EXCEPTION 'ASSIGNMENT_CHANGED'; END IF;
 IF jsonb_typeof(p_event)<>'object' OR octet_length(p_event::text)>2048 OR EXISTS(SELECT 1 FROM jsonb_object_keys(p_event) AS key WHERE key NOT IN ('id','action','outcome','occurredAt','screen','step','errorCode')) THEN RAISE EXCEPTION 'INVALID_ACTIVITY'; END IF;
 occurred=(p_event->>'occurredAt')::timestamptz;
 IF occurred<clock_timestamp()-interval '5 minutes' OR occurred>clock_timestamp()+interval '15 seconds' THEN RAISE EXCEPTION 'ACTIVITY_STALE'; END IF;
 SELECT * INTO existing FROM public.saathi_worker_activity WHERE id=(p_event->>'id')::uuid;
 IF FOUND THEN
   IF existing.job_id<>p_job_id OR existing.worker_id<>p_worker_id OR existing.assigned_at<>p_assigned_at OR existing.action IS DISTINCT FROM p_event->>'action' OR existing.outcome IS DISTINCT FROM p_event->>'outcome' OR existing.screen IS DISTINCT FROM p_event->>'screen' OR existing.step IS DISTINCT FROM p_event->>'step' OR existing.error_code IS DISTINCT FROM p_event->>'errorCode' OR existing.occurred_at IS DISTINCT FROM occurred THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT'; END IF;
   RETURN;
 END IF;
 INSERT INTO public.saathi_worker_activity(id,job_id,worker_id,assigned_at,action,outcome,screen,step,error_code,occurred_at)
 VALUES((p_event->>'id')::uuid,p_job_id,p_worker_id,p_assigned_at,p_event->>'action',p_event->>'outcome',p_event->>'screen',p_event->>'step',p_event->>'errorCode',occurred);
END $$;
REVOKE ALL ON FUNCTION public.saathi_record_worker_activity(text,text,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_record_worker_activity(text,text,text,jsonb) TO project_admin;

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
   DELETE FROM public.saathi_screen_state WHERE worker_id=previous.worker_id;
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
 INSERT INTO public.saathi_events(job_id,type,details) VALUES(p_job_id,p_action,jsonb_strip_nulls(jsonb_build_object('assignment',result->>'assignedAt','step',CASE WHEN p_action='photo' THEN p_photo->>'step' ELSE NULL END)));
 RETURN result;
END $$;

