-- Bolna supplies its execution ID at dispatch, outside model-generated args.
-- Resolve the immutable saved execution binding, then reuse the existing
-- single-statement authorized snapshot and folded audit unchanged.
CREATE FUNCTION public.saathi_read_voice_snapshot_by_execution(p_execution_id uuid,p_tool text)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT public.saathi_read_voice_snapshot((SELECT context_hash FROM public.saathi_calls WHERE execution_id=p_execution_id::text),p_tool);
$$;
REVOKE ALL ON FUNCTION public.saathi_read_voice_snapshot_by_execution(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_read_voice_snapshot_by_execution(uuid,text) TO project_admin;
