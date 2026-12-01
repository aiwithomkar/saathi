-- Reusable worker demo access is separate from one-use presenter bootstraps.
-- Raw bearer credentials remain server-private; only SHA-256 hashes are stored.
CREATE TABLE public.saathi_worker_access_grants (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  worker_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
ALTER TABLE public.saathi_worker_access_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.saathi_worker_access_grants FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.saathi_worker_access_grants TO project_admin;

ALTER TABLE public.saathi_sessions ADD COLUMN worker_grant_hash text
  REFERENCES public.saathi_worker_access_grants(token_hash);
ALTER TABLE public.saathi_sessions ADD CONSTRAINT saathi_worker_grant_session_role
  CHECK (worker_grant_hash IS NULL OR role='worker');
CREATE INDEX saathi_sessions_worker_grant_idx ON public.saathi_sessions(worker_grant_hash)
  WHERE worker_grant_hash IS NOT NULL;

CREATE FUNCTION public.saathi_ensure_worker_access(p_token_hash text,p_worker_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE grant_row public.saathi_worker_access_grants%ROWTYPE;
BEGIN
  IF p_token_hash !~ '^[a-f0-9]{64}$' OR p_worker_id IS NULL OR length(p_worker_id)=0 THEN
    RAISE EXCEPTION 'INVALID_WORKER_ACCESS';
  END IF;
  INSERT INTO public.saathi_worker_access_grants(token_hash,worker_id)
  VALUES(p_token_hash,p_worker_id) ON CONFLICT(token_hash) DO NOTHING;
  SELECT * INTO grant_row FROM public.saathi_worker_access_grants WHERE token_hash=p_token_hash;
  IF grant_row.worker_id IS DISTINCT FROM p_worker_id OR grant_row.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_WORKER_ACCESS';
  END IF;
END $$;

CREATE FUNCTION public.saathi_read_signin_link(p_token_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE grant_row public.saathi_worker_access_grants%ROWTYPE; bootstrap public.saathi_bootstrap_tokens%ROWTYPE;
BEGIN
  SELECT * INTO grant_row FROM public.saathi_worker_access_grants WHERE token_hash=p_token_hash;
  IF FOUND THEN
    IF grant_row.revoked_at IS NOT NULL THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('role','worker','worker_id',grant_row.worker_id,'expires_at',NULL,'used_at',NULL,'reusable',true);
  END IF;
  SELECT * INTO bootstrap FROM public.saathi_bootstrap_tokens WHERE token_hash=p_token_hash;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('role',bootstrap.role,'worker_id',bootstrap.worker_id,'expires_at',bootstrap.expires_at,'used_at',bootstrap.used_at,'reusable',false);
END $$;

CREATE FUNCTION public.saathi_claim_access(p_token_hash text,p_session_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE grant_row public.saathi_worker_access_grants%ROWTYPE; session_expires timestamptz;
BEGIN
  IF p_session_hash !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'INVALID_WORKER_ACCESS'; END IF;
  SELECT * INTO grant_row FROM public.saathi_worker_access_grants WHERE token_hash=p_token_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN public.saathi_claim_bootstrap(p_token_hash,p_session_hash); END IF;
  IF grant_row.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'INVALID_WORKER_ACCESS'; END IF;
  session_expires := now()+interval '30 days';
  INSERT INTO public.saathi_sessions(token_hash,role,worker_id,expires_at,worker_grant_hash)
  VALUES(p_session_hash,'worker',grant_row.worker_id,session_expires,grant_row.token_hash);
  UPDATE public.saathi_worker_access_grants SET last_used_at=now() WHERE token_hash=p_token_hash;
  RETURN jsonb_build_object('role','worker','workerId',grant_row.worker_id,'persistentWorker',true,'expiresAt',session_expires);
END $$;

CREATE FUNCTION public.saathi_resolve_session(p_session_hash text,p_renew boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE s public.saathi_sessions%ROWTYPE; grant_row public.saathi_worker_access_grants%ROWTYPE; renewed boolean := false;
BEGIN
  SELECT * INTO s FROM public.saathi_sessions WHERE token_hash=p_session_hash AND expires_at>now();
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF s.worker_grant_hash IS NOT NULL THEN
    SELECT * INTO grant_row FROM public.saathi_worker_access_grants WHERE token_hash=s.worker_grant_hash;
    IF NOT FOUND OR grant_row.revoked_at IS NOT NULL OR s.role<>'worker' OR grant_row.worker_id IS DISTINCT FROM s.worker_id THEN RETURN NULL; END IF;
    -- A page-open session check can extend worker access at most once a day.
    -- Ordinary API authentication and presenter sessions never extend expiry.
    IF p_renew AND s.expires_at<=now()+interval '29 days' THEN
      UPDATE public.saathi_sessions SET expires_at=now()+interval '30 days'
      WHERE token_hash=p_session_hash AND expires_at>now() AND expires_at<=now()+interval '29 days'
      RETURNING * INTO s;
      IF NOT FOUND THEN
        SELECT * INTO s FROM public.saathi_sessions WHERE token_hash=p_session_hash AND expires_at>now();
        IF NOT FOUND THEN RETURN NULL; END IF;
      ELSE renewed := true;
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('role',s.role,'workerId',s.worker_id,'expiresAt',s.expires_at,'persistentWorker',s.worker_grant_hash IS NOT NULL,'renewed',renewed);
END $$;

REVOKE ALL ON FUNCTION public.saathi_ensure_worker_access(text,text),public.saathi_read_signin_link(text),public.saathi_claim_access(text,text),public.saathi_resolve_session(text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saathi_ensure_worker_access(text,text),public.saathi_read_signin_link(text),public.saathi_claim_access(text,text),public.saathi_resolve_session(text,boolean) TO project_admin;
