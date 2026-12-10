// Reference data required at runtime (versioned safety rules, platform config).
// Tenants, staff and platform admins are created through the UI, not here (§17.5).
import { sys } from './index.js';
import { rulesSnapshot, SAFETY_RULE_VERSION, SAFETY_APPROVED_BY } from '../safety/rules.js';

export async function seedReferenceData() {
  await sys(async (q) => {
    await q(`insert into clinical.safety_rule_versions (version, rules_json, approved_by)
             values ($1, $2, $3) on conflict (version) do nothing`,
    [SAFETY_RULE_VERSION, JSON.stringify(rulesSnapshot()), SAFETY_APPROVED_BY]);
    await q(`insert into core.platform_config (key, value) values
               ('maintenance_banner', '""'::jsonb),
               ('ai_cost_budget_cents_per_session', '25'::jsonb),
               ('billing_trial_days', '30'::jsonb),
               ('billing_base_fee_cents', '0'::jsonb),
               ('billing_per_active_patient_cents', '200'::jsonb)
             on conflict (key) do nothing`);
  });
}
