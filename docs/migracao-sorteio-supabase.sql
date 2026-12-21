BEGIN;
LOCK TABLE public.alembic_version IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF current_user <> 'postgres' OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolbypassrls) THEN
    RAISE EXCEPTION 'Expected postgres with BYPASSRLS. Stop and investigate.';
  END IF;
  IF (SELECT count(*) FROM public.alembic_version) <> 1
     OR NOT EXISTS (SELECT 1 FROM public.alembic_version WHERE version_num = 'j0d1e2f3a4b5') THEN
    RAISE EXCEPTION 'Unexpected Alembic revision. Stop and investigate.';
  END IF;
END $$;

CREATE TABLE public.submission_lotteries (
  id SERIAL PRIMARY KEY,
  week_id INTEGER NOT NULL UNIQUE REFERENCES public.weeks(id) ON DELETE CASCADE,
  confirmed_by INTEGER NOT NULL REFERENCES public.users(id),
  confirmed_at INTEGER NOT NULL
);
CREATE TABLE public.submission_lottery_entries (
  id SERIAL PRIMARY KEY,
  lottery_id INTEGER NOT NULL REFERENCES public.submission_lotteries(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES public.users(id),
  username VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  missed_before INTEGER NOT NULL,
  streak_before INTEGER NOT NULL,
  missed_after INTEGER NOT NULL,
  streak_after INTEGER NOT NULL,
  CONSTRAINT uq_lottery_entry_user UNIQUE (lottery_id, user_id)
);
CREATE INDEX ix_submission_lottery_entries_lottery_id
  ON public.submission_lottery_entries (lottery_id);
CREATE TABLE public.submission_lottery_rotation (
  user_id INTEGER PRIMARY KEY REFERENCES public.users(id),
  missed INTEGER NOT NULL,
  streak INTEGER NOT NULL
);
CREATE TABLE public.submission_lottery_drafts (
  token VARCHAR PRIMARY KEY,
  week_id INTEGER NOT NULL REFERENCES public.weeks(id) ON DELETE CASCADE,
  admin_id INTEGER NOT NULL REFERENCES public.users(id),
  created_at INTEGER NOT NULL,
  snapshot JSON NOT NULL
);
CREATE INDEX ix_submission_lottery_drafts_week_id
  ON public.submission_lottery_drafts (week_id);

-- Additional Supabase protection: backend must use owner/BYPASSRLS role.
ALTER TABLE public.submission_lotteries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.submission_lottery_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.submission_lottery_rotation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.submission_lottery_drafts ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE
  public.submission_lotteries,
  public.submission_lottery_entries,
  public.submission_lottery_rotation,
  public.submission_lottery_drafts
  FROM PUBLIC;
REVOKE ALL PRIVILEGES ON SEQUENCE
  public.submission_lotteries_id_seq,
  public.submission_lottery_entries_id_seq
  FROM PUBLIC;

-- Revoke explicit grants when the Supabase API roles exist.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL PRIVILEGES ON TABLE public.submission_lotteries,
      public.submission_lottery_entries, public.submission_lottery_rotation,
      public.submission_lottery_drafts FROM anon;
    REVOKE ALL PRIVILEGES ON SEQUENCE public.submission_lotteries_id_seq,
      public.submission_lottery_entries_id_seq FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL PRIVILEGES ON TABLE public.submission_lotteries,
      public.submission_lottery_entries, public.submission_lottery_rotation,
      public.submission_lottery_drafts FROM authenticated;
    REVOKE ALL PRIVILEGES ON SEQUENCE public.submission_lotteries_id_seq,
      public.submission_lottery_entries_id_seq FROM authenticated;
  END IF;
END $$;

-- Abort if either API role still inherits access through another role.
DO $$
DECLARE
  api_role TEXT;
  table_name TEXT;
  sequence_name TEXT;
  privilege_name TEXT;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    FOREACH table_name IN ARRAY ARRAY[
      'submission_lotteries', 'submission_lottery_entries',
      'submission_lottery_rotation', 'submission_lottery_drafts'
    ] LOOP
      FOREACH privilege_name IN ARRAY ARRAY[
        'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
      ] LOOP
        IF has_table_privilege(api_role, format('public.%I', table_name), privilege_name) THEN
          RAISE EXCEPTION 'Unexpected inherited table privilege for role %; stop.', api_role;
        END IF;
      END LOOP;
    END LOOP;
    FOREACH sequence_name IN ARRAY ARRAY[
      'submission_lotteries_id_seq', 'submission_lottery_entries_id_seq'
    ] LOOP
      FOREACH privilege_name IN ARRAY ARRAY['USAGE', 'SELECT', 'UPDATE'] LOOP
        IF has_sequence_privilege(api_role, format('public.%I', sequence_name), privilege_name) THEN
          RAISE EXCEPTION 'Unexpected inherited sequence privilege for role %; stop.', api_role;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;

UPDATE public.alembic_version
SET version_num = 'k1e2f3a4b5c6'
WHERE version_num = 'j0d1e2f3a4b5';
COMMIT;
