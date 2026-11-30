-- Every days setting on the Verification (governance) page is a positive whole
-- number. Migration 035 let the approval-drift and never-approved days be 0;
-- the web page and the API now refuse 0 like the other days fields, so a
-- stored 0 becomes 1 (the closest value the page accepts) and the CHECKs
-- match the API's 1 to 3650.
UPDATE governance_policies SET approval_drift_days = 1 WHERE approval_drift_days = 0;
UPDATE governance_policies SET flag_unapproved_in_managed_after_days = 1 WHERE flag_unapproved_in_managed_after_days = 0;

ALTER TABLE governance_policies DROP CONSTRAINT IF EXISTS governance_policies_approval_drift_days_check;
ALTER TABLE governance_policies
  ADD CONSTRAINT governance_policies_approval_drift_days_check CHECK (approval_drift_days BETWEEN 1 AND 3650);
ALTER TABLE governance_policies DROP CONSTRAINT IF EXISTS governance_policies_flag_unapproved_in_managed_after_days_check;
ALTER TABLE governance_policies
  ADD CONSTRAINT governance_policies_flag_unapproved_in_managed_after_days_check
  CHECK (flag_unapproved_in_managed_after_days BETWEEN 1 AND 3650);
