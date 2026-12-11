-- Schema for the AI-assisted primary care intake application (SRS v2.1 §17).
-- Idempotent: safe to run on every start.
--
-- Schemas:
--   core     - tenants, staff, platform admins, notifications, audit, idempotency
--   identity - patient identity, the session<->patient bridge, consent records (§14.1)
--   clinical - pseudonymous intake sessions, questions, answers, summaries, alerts
-- There are no foreign keys across the identity and clinical schemas (§17.3).

-- gen_random_uuid() is built into PostgreSQL 13+.

create schema if not exists core;
create schema if not exists identity;
create schema if not exists clinical;

-- Tenant predicate used by every RLS policy.
create or replace function core.tenant_ok(p uuid) returns boolean
language sql stable as $$
  select current_setting('app.system', true) = 'on'
      or p = nullif(current_setting('app.practice_id', true), '')::uuid
$$;

-- ───────────────────────────── core ─────────────────────────────
create table if not exists core.practices (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 200),
  status text not null default 'active' check (status in ('active','suspended','deactivated')),
  timezone text not null default 'America/New_York',
  legal_hold boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists core.practice_settings (
  practice_id uuid primary key references core.practices(id) on delete cascade,
  link_expiry_minutes int not null default 60 check (link_expiry_minutes between 15 and 120),
  verification_mode text not null default 'last4' check (verification_mode in ('last4','last4_dob')),
  display_name text,
  logo_url text,
  sms_sender text,
  retention_days int not null default 30 check (retention_days between 30 and 365),
  front_desk_can_call_in boolean not null default false,
  escalation_contacts text not null default '',
  updated_at timestamptz not null default now()
);

create table if not exists core.staff_users (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null unique,
  password_hash text,
  mfa_secret_enc text,
  mfa_enabled boolean not null default false,
  failed_logins int not null default 0,
  locked_until timestamptz,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists core.staff_practice_memberships (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references core.staff_users(id) on delete cascade,
  practice_id uuid not null references core.practices(id) on delete cascade,
  role text not null check (role in ('front_desk','nurse','physician','practice_admin')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (user_id, practice_id, role)
);

create table if not exists core.staff_invitations (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null references core.practices(id) on delete cascade,
  email text not null,
  roles text[] not null,
  token_hash text not null unique,
  invited_by text,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists core.staff_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references core.staff_users(id) on delete cascade,
  secret_hash text not null unique,
  csrf_token text not null,
  mfa_passed boolean not null default false,
  active_practice_id uuid,
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz,
  ip text,
  user_agent text,
  created_at timestamptz not null default now()
);

create table if not exists core.platform_admins (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null unique,
  password_hash text not null,
  mfa_secret_enc text,
  mfa_enabled boolean not null default false,
  failed_logins int not null default 0,
  locked_until timestamptz,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists core.platform_sessions (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references core.platform_admins(id) on delete cascade,
  secret_hash text not null unique,
  csrf_token text not null,
  mfa_passed boolean not null default false,
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists core.platform_config (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists core.break_glass_grants (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null references core.practices(id),
  requested_by uuid not null references core.platform_admins(id),
  reason text not null check (length(reason) >= 10),
  duration_minutes int not null check (duration_minutes between 5 and 240),
  status text not null default 'pending' check (status in ('pending','approved','denied','expired','revoked')),
  approved_by uuid references core.platform_admins(id),
  approved_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists core.notifications (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null references core.practices(id) on delete cascade,
  recipient_id uuid,
  audience text not null default 'clinical' check (audience in ('all','clinical','front_desk','admin')),
  type text not null,
  payload jsonb not null default '{}'::jsonb,   -- generic only; never PHI
  status text not null default 'unread',
  created_at timestamptz not null default now(),
  read_at timestamptz
);
create index if not exists notifications_practice_idx on core.notifications (practice_id, created_at desc);

create table if not exists core.sms_messages (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null references core.practices(id) on delete cascade,
  session_id uuid,
  kind text not null default 'invite',
  provider text not null,
  provider_message_id text,
  template_version text not null,
  to_hash text,
  status text not null default 'queued' check (status in ('queued','sent','delivered','failed','undelivered')),
  error_code text,
  error_message text,
  segments int not null default 1,
  cost_cents numeric(10,2) not null default 0,
  sent_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists sms_session_idx on core.sms_messages (session_id);
create index if not exists sms_provider_idx on core.sms_messages (provider_message_id);

create table if not exists core.sms_opt_outs (
  phone_hash text primary key,
  opted_out_at timestamptz not null default now(),
  source text not null default 'STOP'
);

create table if not exists core.idempotency_keys (
  key text not null,
  practice_id uuid not null,
  session_id uuid,
  action text not null,
  response_json jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '1 day',
  primary key (practice_id, key, action)
);

create table if not exists core.audit_chain_head (
  id int primary key default 1 check (id = 1),
  last_hash text not null default 'genesis',
  seq bigint not null default 0
);
insert into core.audit_chain_head (id) values (1) on conflict do nothing;

create table if not exists core.audit_logs (
  id uuid primary key default gen_random_uuid(),
  seq bigint not null,
  practice_id uuid,
  actor_type text not null check (actor_type in ('staff','patient','system','ai','platform_admin')),
  actor_id text,
  session_id uuid,
  action text not null,
  resource_type text,
  resource_id text,
  timestamp timestamptz not null default now(),
  ip text,
  user_agent text,
  metadata jsonb not null default '{}'::jsonb,
  prev_hash text not null,
  hash text not null
);
create index if not exists audit_practice_idx on core.audit_logs (practice_id, timestamp desc);
create index if not exists audit_session_idx on core.audit_logs (session_id);

-- Append-only enforcement (§14.8). Only the retention job (6 years) may delete.
create or replace function core.audit_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' and current_setting('app.audit_purge', true) = 'on' then
    return old;
  end if;
  raise exception 'audit_logs is append-only';
end $$;
drop trigger if exists audit_no_update on core.audit_logs;
create trigger audit_no_update before update or delete on core.audit_logs
  for each row execute function core.audit_immutable();

create table if not exists core.dsr_requests (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null references core.practices(id),
  patient_id uuid not null,
  type text not null check (type in ('access_export','correction','purge')),
  requested_by uuid not null,
  verification_note text not null,
  status text not null default 'completed',
  response_note text,
  created_at timestamptz not null default now()
);

-- Billing (trial -> monthly subscription). No PHI: practice ids, patient uuids, counts, amounts.
drop table if exists core.subscriptions;

create table if not exists core.billing_accounts (
  practice_id uuid primary key references core.practices(id) on delete cascade,
  status text not null default 'trialing' check (status in ('trialing','active','past_due','canceled')),
  trial_started_at timestamptz not null default now(),
  trial_ends_at timestamptz not null,
  trial_extended_days int not null default 0,
  current_period_start timestamptz not null,
  current_period_end timestamptz not null,
  provider text not null,
  customer_id text,
  payment_method_ready boolean not null default false,
  payment_method_label text,
  subscribed_at timestamptz,
  updated_at timestamptz not null default now()
);

-- One row per intake session a verified patient started; distinct patient_id per billing
-- period = active patients. Kept after clinical retention purge (ids only, no PHI).
create table if not exists core.billing_usage (
  id bigint generated always as identity primary key,
  practice_id uuid not null references core.practices(id) on delete cascade,
  patient_id uuid not null,
  session_id uuid not null unique,
  occurred_at timestamptz not null default now()
);
create index if not exists billing_usage_practice_idx on core.billing_usage (practice_id, occurred_at);

create table if not exists core.billing_invoices (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null references core.practices(id) on delete cascade,
  period_start timestamptz not null,
  period_end timestamptz not null,
  active_patients int not null,
  base_fee_cents int not null,
  per_patient_cents int not null,
  amount_cents int not null,
  status text not null default 'pending' check (status in ('pending','paid','failed','no_charge','void')),
  provider_invoice_id text,
  failure_reason text,
  attempts int not null default 0,
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  unique (practice_id, period_start)
);

create table if not exists core.job_runs (
  name text primary key,
  last_run_at timestamptz,
  last_status text,
  last_error text,
  failures int not null default 0
);

create table if not exists core.dead_letters (
  id uuid primary key default gen_random_uuid(),
  job text not null,
  idempotency_key text,
  error text,
  created_at timestamptz not null default now()
);

create table if not exists core.ops_incidents (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid,
  kind text not null,          -- ai_validation_failure, ai_outage, prompt_injection, sms_failure, ...
  detail jsonb not null default '{}'::jsonb,  -- never PHI
  created_at timestamptz not null default now()
);

-- ─────────────────────────── identity ───────────────────────────
create table if not exists identity.patients (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  name text not null check (length(name) between 1 and 100),
  phone_enc text not null,          -- AES-256-GCM
  phone_hash text not null,         -- HMAC for lookups
  phone_last4 text not null,
  dob_enc text,                     -- AES-256-GCM; verification only, never sent to AI
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists patients_phone_idx on identity.patients (practice_id, phone_hash);
create index if not exists patients_name_idx on identity.patients (practice_id, lower(name));

create table if not exists identity.session_identity_links (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null unique,
  patient_id uuid not null references identity.patients(id) on delete cascade,
  practice_id uuid not null,
  created_at timestamptz not null default now()
);

create table if not exists identity.consents (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  session_id uuid,
  patient_id uuid,
  type text not null check (type in ('sms_consent','ai_disclosure','emergency_disclaimer','npp_reference')),
  version text not null,
  granted boolean not null,
  granted_at timestamptz not null default now(),
  recorded_by text,
  phone_hash text,
  ip text,
  user_agent text
);

-- ─────────────────────────── clinical ───────────────────────────
create table if not exists clinical.intake_sessions (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  status text not null default 'created' check (status in ('created','link_sent','started','in_progress','completed',
      'stopped_patient_called_in','stopped_emergency','stopped_by_patient','expired','cancelled')),
  completion_reason text check (completion_reason in ('sufficient_information','question_limit_reached')),
  termination_reason text check (termination_reason in ('patient_called_in','emergency','patient_ended','expired','staff_cancelled','link_invalidated')),
  questions_answered int not null default 0 check (questions_answered between 0 and 10),
  maximum_questions int not null default 10,
  resend_count int not null default 0,
  link_sent_at timestamptz,
  started_at timestamptz,
  last_activity_at timestamptz,
  completed_at timestamptz,
  expires_at timestamptz,
  terminated_by text,
  terminated_by_role text,
  terminated_at timestamptz,
  patient_called_in_by text,
  patient_called_in_role text,
  patient_called_in_at timestamptz,
  ai_model text,
  prompt_version text,
  safety_rule_version text,
  needs_staff_help boolean not null default false,
  redaction_flag boolean not null default false,
  ai_concern_flag boolean not null default false,
  legal_hold boolean not null default false,
  summary_status text not null default 'none' check (summary_status in ('none','pending','ready','failed')),
  ai_cost_microcents bigint not null default 0,
  version int not null default 1,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists sessions_dash_idx on clinical.intake_sessions (practice_id, status, created_at desc);

create table if not exists clinical.session_tokens (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  session_id uuid not null references clinical.intake_sessions(id) on delete cascade,
  token_hash text not null unique,
  token_prefix text not null,
  status text not null default 'active' check (status in ('active','used','revoked','expired')),
  device_hash text,
  locked_at timestamptz,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_by text,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists tokens_session_idx on clinical.session_tokens (session_id);
create index if not exists tokens_device_idx on clinical.session_tokens (device_hash);

create table if not exists clinical.verify_attempts (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  token_id uuid not null references clinical.session_tokens(id) on delete cascade,
  ip text,
  success boolean not null,
  created_at timestamptz not null default now()
);

create table if not exists clinical.intake_questions (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  session_id uuid not null references clinical.intake_sessions(id) on delete cascade,
  question_number int not null check (question_number between 1 and 10),
  text text not null,
  type text not null check (type in ('free_text','multiple_choice','details')),
  options jsonb not null default '[]'::jsonb check (jsonb_typeof(options) = 'array' and jsonb_array_length(options) <= 7),
  allow_other_text boolean not null default false,
  other_text_required boolean not null default false,
  category text,
  ai_generated boolean not null default false,
  source text not null default 'fixed' check (source in ('fixed','ai','fallback')),
  prompt_version text,
  created_at timestamptz not null default now(),
  unique (session_id, question_number)
);

create table if not exists clinical.intake_responses (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  session_id uuid not null references clinical.intake_sessions(id) on delete cascade,
  question_id uuid not null references clinical.intake_questions(id) on delete cascade,
  response_value text not null,
  additional_text text,
  declined boolean not null default false,
  revision int not null default 1,
  supersedes_id uuid references clinical.intake_responses(id),
  is_current boolean not null default true,
  redaction_count int not null default 0,
  submitted_at timestamptz not null default now(),
  idempotency_key text not null,
  unique (session_id, idempotency_key)
);
create index if not exists responses_session_idx on clinical.intake_responses (session_id, submitted_at);
-- Multi-select multiple-choice questions ("choose all that apply").
alter table clinical.intake_questions add column if not exists multi_select boolean not null default false;
alter table clinical.intake_responses add column if not exists selected_options jsonb;
-- Fixed "details" screen (several single-choice parts on one screen).
alter table clinical.intake_questions drop constraint if exists intake_questions_type_check;
alter table clinical.intake_questions add constraint intake_questions_type_check
  check (type in ('free_text','multiple_choice','details'));

create table if not exists clinical.clinical_summaries (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  session_id uuid not null references clinical.intake_sessions(id) on delete cascade,
  version int not null,
  summary_json jsonb not null,
  is_partial boolean not null,
  is_fallback boolean not null default false,
  review_status text not null default 'awaiting_review' check (review_status in ('awaiting_review','reviewed','follow_up_required')),
  reviewed_by uuid,
  reviewed_by_name text,
  reviewed_at timestamptz,
  generated_at timestamptz not null default now(),
  ai_model text,
  prompt_version text,
  created_at timestamptz not null default now(),
  unique (session_id, version)
);

create table if not exists clinical.physician_notes (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  session_id uuid not null references clinical.intake_sessions(id) on delete cascade,
  author_id uuid not null,
  author_name text not null,
  note text not null check (length(note) between 1 and 5000),
  note_type text not null default 'general',
  supersedes_id uuid references clinical.physician_notes(id),
  is_current boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists clinical.safety_rule_versions (
  id uuid primary key default gen_random_uuid(),
  version text not null unique,
  rules_json jsonb not null,
  effective_at timestamptz not null default now(),
  approved_by text not null,
  created_at timestamptz not null default now()
);

create table if not exists clinical.safety_alerts (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  session_id uuid not null references clinical.intake_sessions(id) on delete cascade,
  alert_type text not null,
  severity text not null,
  instruction_code text not null,
  rule_id text,
  rule_version text not null,
  triggering_response_id uuid,
  status text not null default 'active' check (status in ('active','acknowledged','resolved')),
  acknowledged_by uuid,
  acknowledged_by_name text,
  acknowledged_at timestamptz,
  resolved_by uuid,
  resolved_by_name text,
  resolved_at timestamptz,
  resolution_category text check (resolution_category in ('true_emergency','false_positive','patient_left','other')),
  resolution_note text,
  escalation_count int not null default 0,
  last_escalated_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists alerts_practice_idx on clinical.safety_alerts (practice_id, status);

create table if not exists clinical.ai_interactions (
  id uuid primary key default gen_random_uuid(),
  practice_id uuid not null,
  session_id uuid not null,
  request_id text not null,
  kind text not null check (kind in ('question','summary')),
  prompt_version text not null,
  model text not null,
  input_hash text not null,
  output_enc text,                 -- encrypted model output (7-day retention)
  validation_status text not null,
  validation_errors jsonb not null default '[]'::jsonb,
  latency_ms int,
  input_tokens int,
  output_tokens int,
  created_at timestamptz not null default now()
);
create index if not exists ai_session_idx on clinical.ai_interactions (session_id);

-- ─────────────────────────── RLS (§17.4) ───────────────────────────
do $$
declare t text;
begin
  foreach t in array array[
    'core.practice_settings','core.staff_practice_memberships','core.staff_invitations','core.notifications',
    'core.sms_messages','core.idempotency_keys','core.dsr_requests',
    'core.billing_accounts','core.billing_usage','core.billing_invoices',
    'identity.patients','identity.session_identity_links','identity.consents',
    'clinical.intake_sessions','clinical.session_tokens','clinical.verify_attempts','clinical.intake_questions',
    'clinical.intake_responses','clinical.clinical_summaries','clinical.physician_notes','clinical.safety_alerts',
    'clinical.ai_interactions']
  loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('drop policy if exists tenant_isolation on %s', t);
    execute format('create policy tenant_isolation on %s using (core.tenant_ok(practice_id)) with check (core.tenant_ok(practice_id))', t);
  end loop;
end $$;

-- Audit rows: insert anywhere; read only within the tenant (or system context).
alter table core.audit_logs enable row level security;
alter table core.audit_logs force row level security;
drop policy if exists audit_insert on core.audit_logs;
create policy audit_insert on core.audit_logs for insert with check (true);
drop policy if exists audit_read on core.audit_logs;
create policy audit_read on core.audit_logs for select using (core.tenant_ok(practice_id));
drop policy if exists audit_purge on core.audit_logs;
create policy audit_purge on core.audit_logs for delete using (current_setting('app.system', true) = 'on');
