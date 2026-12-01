-- Serialize screen heartbeat writes with reset so old tabs cannot revive a
-- visible screen for a new assignment after reset cleared its screen state.
CREATE FUNCTION public.saathi_report_screen_for_assignment(p_job_id text,p_worker_id text,p_assigned_at text,p_name text,p_visible boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE current_job public.saathi_jobs%ROWTYPE;
BEGIN
 SELECT * INTO current_job FROM public.saathi_jobs WHERE id=p_job_id FOR UPDATE;
 IF NOT FOUND OR current_job.worker_id<>p_worker_id THEN RAISE EXCEPTION 'JOB_NOT_FOUND'; END IF;
 IF current_job.state->>'assignedAt' IS DISTINCT FROM p_assigned_at THEN RAISE EXCEPTION 'ASSIGNMENT_CHANGED'; END IF;
 INSERT INTO public.saathi_screen_state(worker_id,name,visible,seen_at)
 VALUES(p_worker_id,p_name,p_visible,clock_timestamp())
 ON CONFLICT(worker_id) DO UPDATE SET name=EXCLUDED.name,visible=EXCLUDED.visible,seen_at=EXCLUDED.seen_at;
END $$;
REVOKE ALL ON FUNCTION public.saathi_report_screen_for_assignment(text,text,text,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_report_screen_for_assignment(text,text,text,text,boolean) TO project_admin;
