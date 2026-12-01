-- A delayed nonterminal provider response cannot replace final call metadata,
-- even when it originated in another application instance.
CREATE OR REPLACE FUNCTION public.saathi_update_call(p_id uuid,p_update jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE c public.saathi_calls%ROWTYPE; new_status text; terminal boolean;
BEGIN
 SELECT * INTO c FROM public.saathi_calls WHERE id=p_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'CALL_NOT_FOUND'; END IF;
 IF c.execution_id IS NOT NULL AND p_update ? 'execution_id' AND c.execution_id IS DISTINCT FROM p_update->>'execution_id' THEN RAISE EXCEPTION 'EXECUTION_ALREADY_BOUND'; END IF;
 new_status=COALESCE(p_update->>'status',c.status);
 terminal=c.status IN ('completed','no-answer','busy','failed','canceled','stopped','error','balance-low');
 IF terminal AND new_status NOT IN ('completed','no-answer','busy','failed','canceled','stopped','error','balance-low') THEN RETURN to_jsonb(c); END IF;
 IF terminal THEN new_status=c.status; END IF;
 UPDATE public.saathi_calls SET
  status=new_status,
  execution_id=COALESCE(p_update->>'execution_id',execution_id),
  duration_seconds=CASE WHEN terminal THEN greatest(duration_seconds,(p_update->>'duration_seconds')::numeric) ELSE COALESCE((p_update->>'duration_seconds')::numeric,duration_seconds) END,
  recording_status=CASE WHEN recording_status='available' THEN recording_status ELSE COALESCE(p_update->>'recording_status',recording_status) END,
  transcript=COALESCE(CASE WHEN terminal THEN nullif(p_update->>'transcript','') ELSE p_update->>'transcript' END,transcript),
  summary=COALESCE(CASE WHEN terminal THEN nullif(p_update->>'summary','') ELSE p_update->>'summary' END,summary),
  error=CASE WHEN terminal THEN COALESCE(p_update->>'error',error) WHEN p_update ? 'error' THEN p_update->>'error' ELSE error END,
  updated_at=now()
 WHERE id=p_id RETURNING * INTO c;
 RETURN to_jsonb(c);
END $$;
