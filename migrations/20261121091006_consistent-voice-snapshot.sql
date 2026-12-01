CREATE TABLE public.saathi_view_state (
 worker_id text NOT NULL,
 job_id text NOT NULL REFERENCES public.saathi_jobs(id),
 assigned_at text NOT NULL,
 view_id uuid NOT NULL,
 sequence bigint NOT NULL CHECK(sequence>0),
 name text NOT NULL CHECK(name IN ('job','arrival','cleaning','payment','calls','earnings')),
 visible boolean NOT NULL,
 overlay text CHECK(overlay IN ('before_photo','sweeping_photo','mopping_photo','profile','guide','issue','demo','other')),
 rendered_at timestamptz NOT NULL,
 seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 command_id uuid,
 highlight text,
 PRIMARY KEY(job_id,assigned_at,view_id)
);
CREATE INDEX saathi_view_state_worker ON public.saathi_view_state(worker_id,job_id,assigned_at,seen_at DESC);
ALTER TABLE public.saathi_view_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.saathi_view_state FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.saathi_view_state TO project_admin;
ALTER TABLE public.saathi_screen_commands ADD COLUMN target_view_id uuid;

CREATE FUNCTION public.saathi_screen_snapshot(p_job_id text,p_worker_id text,p_assigned_at text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 WITH views AS MATERIALIZED (
   SELECT *,seen_at>statement_timestamp()-interval '20 seconds' AND rendered_at>statement_timestamp()-interval '20 seconds' AS fresh
   FROM public.saathi_view_state WHERE job_id=p_job_id AND worker_id=p_worker_id AND assigned_at=p_assigned_at
 ), counts AS (SELECT count(*) AS total,count(*) FILTER(WHERE visible AND fresh) AS current_count FROM views),
 chosen AS (SELECT * FROM views ORDER BY (visible AND fresh) DESC,seen_at DESC LIMIT 1)
 SELECT jsonb_build_object(
   'name',coalesce(v.name,'job'),'visible',coalesce(v.visible,false) AND c.current_count=1,
   'seenAt',v.seen_at,'commandId',v.command_id,'highlight',v.highlight,'viewId',CASE WHEN c.current_count>1 THEN NULL ELSE v.view_id END,
   'sequence',v.sequence,'renderedAt',v.rendered_at,'overlay',v.overlay,
   'confidence',CASE WHEN c.total=0 THEN 'unreported' WHEN c.current_count>1 THEN 'ambiguous' WHEN c.current_count=1 THEN 'current' WHEN v.fresh AND NOT v.visible THEN 'hidden' ELSE 'stale' END)
 FROM counts c LEFT JOIN chosen v ON true;
$$;
REVOKE ALL ON FUNCTION public.saathi_screen_snapshot(text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_screen_snapshot(text,text,text) TO project_admin;

CREATE FUNCTION public.saathi_read_screen(p_job_id text,p_worker_id text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT public.saathi_screen_snapshot(j.id,j.worker_id,j.state->>'assignedAt') FROM public.saathi_jobs j WHERE j.id=p_job_id AND j.worker_id=p_worker_id;
$$;
REVOKE ALL ON FUNCTION public.saathi_read_screen(text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_read_screen(text,text) TO project_admin;

CREATE FUNCTION public.saathi_report_view_for_assignment(p_job_id text,p_worker_id text,p_assigned_at text,p_view jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE current_job public.saathi_jobs%ROWTYPE; rendered timestamptz;
BEGIN
 SELECT * INTO current_job FROM public.saathi_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR current_job.worker_id<>p_worker_id THEN RAISE EXCEPTION 'JOB_NOT_FOUND'; END IF;
 IF current_job.state->>'assignedAt' IS DISTINCT FROM p_assigned_at THEN RAISE EXCEPTION 'ASSIGNMENT_CHANGED'; END IF;
 rendered=(p_view->>'renderedAt')::timestamptz;
 IF rendered<clock_timestamp()-interval '60 seconds' OR rendered>clock_timestamp()+interval '15 seconds' THEN RAISE EXCEPTION 'VIEW_REPORT_STALE'; END IF;
 DELETE FROM public.saathi_view_state WHERE job_id=p_job_id AND worker_id=p_worker_id AND assigned_at<>p_assigned_at;
 INSERT INTO public.saathi_view_state(job_id,worker_id,assigned_at,view_id,sequence,name,visible,overlay,rendered_at)
 VALUES(p_job_id,p_worker_id,p_assigned_at,(p_view->>'viewId')::uuid,(p_view->>'sequence')::bigint,p_view->>'name',(p_view->>'visible')::boolean,p_view->>'overlay',rendered)
 ON CONFLICT(job_id,assigned_at,view_id) DO UPDATE SET sequence=EXCLUDED.sequence,name=EXCLUDED.name,visible=EXCLUDED.visible,overlay=EXCLUDED.overlay,rendered_at=EXCLUDED.rendered_at,seen_at=clock_timestamp()
 WHERE EXCLUDED.sequence>saathi_view_state.sequence;
END $$;
REVOKE ALL ON FUNCTION public.saathi_report_view_for_assignment(text,text,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_report_view_for_assignment(text,text,text,jsonb) TO project_admin;

CREATE OR REPLACE FUNCTION public.saathi_request_screen(p_id uuid,p_job_id text,p_worker_id text,p_call_id uuid,p_name text,p_highlight text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE current_job public.saathi_jobs%ROWTYPE; scoped_call public.saathi_calls%ROWTYPE; cmd public.saathi_screen_commands%ROWTYPE; screen jsonb; target uuid; known_count bigint;
BEGIN
 SELECT * INTO current_job FROM public.saathi_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR current_job.worker_id<>p_worker_id THEN RAISE EXCEPTION 'JOB_NOT_FOUND'; END IF;
 SELECT * INTO scoped_call FROM public.saathi_calls WHERE id=p_call_id AND job_id=p_job_id AND worker_id=p_worker_id;
 IF NOT FOUND OR scoped_call.status IN ('completed','no-answer','busy','failed','canceled','stopped','error','balance-low') OR scoped_call.created_at<(current_job.state->>'assignedAt')::timestamptz THEN RAISE EXCEPTION 'CALL_SCOPE_EXPIRED'; END IF;
 screen=public.saathi_screen_snapshot(p_job_id,p_worker_id,current_job.state->>'assignedAt');
 IF screen->>'confidence'='ambiguous' THEN RAISE EXCEPTION 'VIEW_AMBIGUOUS'; END IF;
 IF screen->>'confidence'='current' THEN target=(screen->>'viewId')::uuid;
 ELSE
   SELECT count(*),min(view_id::text)::uuid INTO known_count,target FROM public.saathi_view_state WHERE job_id=p_job_id AND worker_id=p_worker_id AND assigned_at=current_job.state->>'assignedAt';
   IF known_count<>1 THEN RAISE EXCEPTION 'VIEW_UNAVAILABLE'; END IF;
 END IF;
 UPDATE public.saathi_screen_commands SET status='expired' WHERE worker_id=p_worker_id AND status='requested';
 INSERT INTO public.saathi_screen_commands(id,worker_id,job_id,call_id,name,highlight,expires_at,target_view_id)
 VALUES(p_id,p_worker_id,p_job_id,p_call_id,p_name,p_highlight,clock_timestamp()+interval '45 seconds',target) RETURNING * INTO cmd;
 RETURN to_jsonb(cmd);
END $$;

CREATE FUNCTION public.saathi_ack_view_screen(p_id uuid,p_job_id text,p_worker_id text,p_assigned_at text,p_view_id uuid,p_sequence bigint,p_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE current_job public.saathi_jobs%ROWTYPE; view public.saathi_view_state%ROWTYPE; cmd public.saathi_screen_commands%ROWTYPE; screen jsonb;
BEGIN
 SELECT * INTO current_job FROM public.saathi_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR current_job.worker_id<>p_worker_id THEN RAISE EXCEPTION 'JOB_NOT_FOUND'; END IF;
 IF current_job.state->>'assignedAt' IS DISTINCT FROM p_assigned_at THEN RAISE EXCEPTION 'ASSIGNMENT_CHANGED'; END IF;
 screen=public.saathi_screen_snapshot(p_job_id,p_worker_id,p_assigned_at);
 IF screen->>'confidence'<>'current' OR screen->>'viewId'<>p_view_id::text THEN RAISE EXCEPTION 'COMMAND_NOT_DISPLAYED'; END IF;
 SELECT * INTO view FROM public.saathi_view_state WHERE job_id=p_job_id AND assigned_at=p_assigned_at AND view_id=p_view_id AND worker_id=p_worker_id;
 IF NOT FOUND OR view.sequence<>p_sequence OR view.name<>p_name OR NOT view.visible OR view.overlay IS NOT NULL THEN RAISE EXCEPTION 'COMMAND_NOT_DISPLAYED'; END IF;
 UPDATE public.saathi_screen_commands SET status='displayed',displayed_at=clock_timestamp()
 WHERE id=p_id AND job_id=p_job_id AND worker_id=p_worker_id AND target_view_id=p_view_id AND name=p_name AND status IN ('requested','displayed') AND expires_at>clock_timestamp()
 RETURNING * INTO cmd;
 IF NOT FOUND THEN RAISE EXCEPTION 'COMMAND_EXPIRED_OR_INVALID'; END IF;
 UPDATE public.saathi_view_state SET command_id=p_id,highlight=cmd.highlight WHERE job_id=p_job_id AND assigned_at=p_assigned_at AND view_id=p_view_id;
 RETURN to_jsonb(cmd);
END $$;
REVOKE ALL ON FUNCTION public.saathi_ack_view_screen(uuid,text,text,text,uuid,bigint,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_ack_view_screen(uuid,text,text,text,uuid,bigint,text) TO project_admin;

CREATE FUNCTION public.saathi_read_voice_snapshot(p_context_hash text,p_tool text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE snapshot jsonb;
BEGIN
 IF p_tool NOT IN ('get_job_context','get_worker_screen','get_worker_activity') THEN RAISE EXCEPTION 'INVALID_TOOL'; END IF;
 WITH scope AS MATERIALIZED (
   SELECT c.id AS call_id,c.job_id,c.worker_id,c.created_at,c.status,c.purpose,j.state
   FROM public.saathi_calls c JOIN public.saathi_jobs j ON j.id=c.job_id AND j.worker_id=c.worker_id
   WHERE c.context_hash=p_context_hash AND c.status NOT IN ('completed','no-answer','busy','failed','canceled','stopped','error','balance-low')
   AND c.created_at>statement_timestamp()-interval '2 hours' AND c.created_at>=(j.state->>'assignedAt')::timestamptz
 ), device AS (
   SELECT a.recorded_at AS time,jsonb_strip_nulls(jsonb_build_object('id',a.id,'source','device','action',a.action,'outcome',a.outcome,'recordedAt',a.recorded_at,'occurredAt',a.occurred_at,'screen',a.screen,'step',a.step,'errorCode',a.error_code)) AS event
   FROM public.saathi_worker_activity a JOIN scope s ON a.job_id=s.job_id AND a.worker_id=s.worker_id AND a.assigned_at=s.state->>'assignedAt'
   ORDER BY a.recorded_at DESC LIMIT 30
 ), action_map(type,action,outcome) AS (VALUES ('reset','scenario_setup','reset'),('demo_position','simulated_journey','position_updated'),('reached','arrival','saved'),('verify_code','code_verification','verified'),('photo','photo_upload','saved'),('start','start_cleaning','started'),('prepare_payment','payment','prepared'),('confirm_payment','payment','confirmed'),('worker_finish','finish_job','completed'),('issue','issue_report','saved'),('clear_issue','issue_report','resolved')),
 canonical AS (
   SELECT e.created_at AS time,jsonb_strip_nulls(jsonb_build_object('id','server:'||e.id::text,'source','server','action',m.action,'outcome',m.outcome,'recordedAt',e.created_at,'step',CASE WHEN e.details->>'step' IN ('before','sweeping','mopping') THEN e.details->>'step' END)) AS event
   FROM public.saathi_events e JOIN scope s ON e.job_id=s.job_id AND e.details->>'assignment'=s.state->>'assignedAt' JOIN action_map m ON m.type=e.type
   ORDER BY e.created_at DESC LIMIT 30
 ), recent AS (SELECT * FROM (SELECT * FROM device UNION ALL SELECT * FROM canonical) all_events ORDER BY time DESC LIMIT 30),
 payload AS (
   SELECT jsonb_build_object('call',jsonb_build_object('id',s.call_id,'jobId',s.job_id,'workerId',s.worker_id,'createdAt',s.created_at,'status',s.status,'purpose',s.purpose),'job',s.state,'screen',public.saathi_screen_snapshot(s.job_id,s.worker_id,s.state->>'assignedAt'),'events',coalesce((SELECT jsonb_agg(event ORDER BY time DESC) FROM recent),'[]'::jsonb),'observedAt',statement_timestamp()) AS value FROM scope s
 ), audit AS (
   INSERT INTO public.saathi_events(job_id,type,details) SELECT job_id,'voice_tool',jsonb_build_object('callId',call_id,'tool',p_tool,'ok',true) FROM scope RETURNING id
 ) SELECT p.value INTO snapshot FROM payload p CROSS JOIN (SELECT count(*) FROM audit) a;
 IF snapshot IS NULL THEN RAISE EXCEPTION 'CALL_SCOPE_EXPIRED'; END IF;
 RETURN snapshot;
END $$;
REVOKE ALL ON FUNCTION public.saathi_read_voice_snapshot(text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_read_voice_snapshot(text,text) TO project_admin;
