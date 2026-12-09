-- Restricted application role used when the connecting role is a superuser
-- (e.g. embedded PGlite). Superusers bypass RLS, so the app switches to this
-- role in every transaction. On managed PostgreSQL, connect as a non-superuser
-- owner instead; FORCE ROW LEVEL SECURITY then applies to it.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'pca_app') then
    create role pca_app nologin;
  end if;
end $$;

grant usage on schema core, identity, clinical to pca_app;
grant select, insert, update, delete on all tables in schema core, identity, clinical to pca_app;
revoke update, delete on core.audit_logs from pca_app;
grant delete on core.audit_logs to pca_app; -- guarded by trigger + system-only policy
grant execute on all functions in schema core to pca_app;
