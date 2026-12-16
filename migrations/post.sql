-- Repeatable step: runs after every migration run (see src/db/migrate.ts).
--
-- Workspace-level policies. The application connects as the database owner and, for every
-- workspace-scoped transaction, switches to the non-privileged role `studio_app` and sets
-- `app.workspace_id`. The policies below then confine that transaction to one workspace.
-- Cross-workspace lookups (sessions, public slugs, webhook intake, job claiming) run as the
-- owner in a separate "system" scope.
--
-- If the database does not allow creating or assuming the role, the app falls back to
-- application-level scoping only and records `rls_mode = off` in app_meta.

DO $studio$
DECLARE
  role_ok boolean := true;
  t record;
  has_ws boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'studio_app') THEN
    BEGIN
      CREATE ROLE studio_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    EXCEPTION
      WHEN duplicate_object THEN NULL;
      WHEN OTHERS THEN role_ok := false;
    END;
  END IF;

  IF role_ok THEN
    -- Let the connecting role assume studio_app (PostgreSQL 16+ needs the SET option).
    BEGIN
      EXECUTE format('GRANT studio_app TO %I WITH SET TRUE, INHERIT FALSE', current_user);
    EXCEPTION WHEN OTHERS THEN
      BEGIN
        EXECUTE format('GRANT studio_app TO %I', current_user);
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
    END;

    BEGIN
      SET LOCAL ROLE studio_app;
      RESET ROLE;
    EXCEPTION WHEN OTHERS THEN
      role_ok := false;
      BEGIN
        RESET ROLE;
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
    END;
  END IF;

  IF role_ok THEN
    GRANT USAGE ON SCHEMA public TO studio_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO studio_app;
    REVOKE ALL ON app_meta, app_migrations FROM studio_app;
  END IF;

  FOR t IN
    SELECT c.relname AS name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname NOT IN ('app_meta', 'app_migrations')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.name);
    EXECUTE format('DROP POLICY IF EXISTS ws_isolation ON public.%I', t.name);

    IF role_ok THEN
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = t.name AND column_name = 'workspace_id'
      ) INTO has_ws;

      IF has_ws THEN
        EXECUTE format(
          'CREATE POLICY ws_isolation ON public.%I FOR ALL TO studio_app '
          || 'USING (workspace_id = current_setting(''app.workspace_id'', true)) '
          || 'WITH CHECK (workspace_id = current_setting(''app.workspace_id'', true))',
          t.name
        );
      ELSIF t.name = 'workspaces' THEN
        EXECUTE 'CREATE POLICY ws_isolation ON public.workspaces FOR ALL TO studio_app '
          || 'USING (id = current_setting(''app.workspace_id'', true)) '
          || 'WITH CHECK (id = current_setting(''app.workspace_id'', true))';
      ELSIF t.name = 'users' THEN
        -- A workspace can read the identities of its own members, nothing else. Every account
        -- is a viewer of the sample workspaces, so there only the sample's own users are visible.
        EXECUTE 'CREATE POLICY ws_isolation ON public.users FOR SELECT TO studio_app '
          || 'USING (id IN (SELECT m.user_id FROM public.memberships m '
          || 'WHERE m.workspace_id = current_setting(''app.workspace_id'', true)) '
          || 'AND (users.is_demo OR NOT EXISTS (SELECT 1 FROM public.workspaces w '
          || 'WHERE w.id = current_setting(''app.workspace_id'', true) AND w.is_demo)))';
      END IF;
      -- Any other table without workspace_id (e.g. sessions) has no policy: studio_app is denied.
    END IF;
  END LOOP;

  INSERT INTO app_meta (key, value)
  VALUES ('rls_mode', CASE WHEN role_ok THEN 'role' ELSE 'off' END)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
END
$studio$;
