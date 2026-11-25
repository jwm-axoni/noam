-- Agents as first-class participants (S8; ADR 0003 follow-through).
-- Everything here is ADDITIVE.
--
-- 1. An AGENT participant can be named as a share principal
--    (`principal_type = 'agent'`, `principal_id` = participants.id). It is a
--    grant only: `view` or `edit`, never a lock or a block (the resolver's caps
--    read user/org rows only, so an agent "lock" would restrict nothing).
--    Who it reaches: every credential bound to that participant — its agent
--    tokens (`mcp_tokens.participant_id`, still capped by the minter's own
--    grant) and its service identity (`service_identities.participant_id`,
--    still capped by `max_permission`). No user-keyed check ever reads it:
--    `resolver.ts` and `vault-docs.ts` filter on `principal_type = 'user' |
--    'org' | 'group'` explicitly.
ALTER TABLE shares DROP CONSTRAINT IF EXISTS shares_principal_type_check;
ALTER TABLE shares
  ADD CONSTRAINT shares_principal_type_check
  CHECK (principal_type IN ('user', 'org', 'group', 'agent'));
ALTER TABLE shares
  ADD CONSTRAINT shares_agent_grant_only_chk
  CHECK (principal_type <> 'agent' OR permission IN ('view', 'edit'));

-- 2. Who CREATED a note, as a participant. `created_by` keeps naming a user
--    (the minter for an agent token, NULL for a service identity); this names
--    the agent itself, so the "What's new" feed and the registry can show it.
ALTER TABLE notes
  ADD COLUMN IF NOT EXISTS created_participant TEXT REFERENCES participants (id) ON DELETE SET NULL;

-- 3. A factory may run AS an agent participant. Its sources are then read as
--    min(owner's grant, the agent's Access grants), and its published output
--    is attributed to the agent. NULL = the owner alone (the 034 behaviour).
ALTER TABLE factories
  ADD COLUMN IF NOT EXISTS run_as_participant_id TEXT REFERENCES participants (id) ON DELETE SET NULL;

-- 4. Deactivating an AGENT participant (one-way) takes everything bound to it
--    with it, in the same transaction as the deactivation, whichever path
--    deactivated it (the registry PATCH, a service-identity revoke, anything
--    later): its agent tokens are deleted, its service identity and service
--    tokens are revoked, and its Access grants are removed. The verify paths
--    already refuse a deactivated participant; this makes the rows say so too.
--    A factory that runs AS the agent is deliberately left pointing at it: the
--    source read (`factory/sources.ts`) refuses a dead run-as agent, so every
--    request fails closed until the factory owner re-points or clears it.
--    Clearing the column here would silently widen the factory to the owner's
--    whole reach.
CREATE OR REPLACE FUNCTION participants_agent_deactivated() RETURNS trigger AS $$
BEGIN
  DELETE FROM mcp_tokens WHERE participant_id = NEW.id;
  UPDATE service_tokens SET revoked_at = COALESCE(revoked_at, now())
   WHERE identity_id IN (SELECT id FROM service_identities WHERE participant_id = NEW.id);
  UPDATE service_identities SET revoked_at = COALESCE(revoked_at, now())
   WHERE participant_id = NEW.id;
  DELETE FROM shares WHERE principal_type = 'agent' AND principal_id = NEW.id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER participants_agent_deactivated_trg
  AFTER UPDATE OF deactivated_at ON participants
  FOR EACH ROW
  WHEN (NEW.kind = 'agent' AND OLD.deactivated_at IS NULL AND NEW.deactivated_at IS NOT NULL)
  EXECUTE FUNCTION participants_agent_deactivated();

-- 5. The run-as agent a draft was built under, frozen at draft time, so the
--    published note is attributed to the agent whose reach shaped it even if
--    the factory's run-as changes before review.
ALTER TABLE factory_drafts
  ADD COLUMN IF NOT EXISTS run_as_participant_id TEXT REFERENCES participants (id) ON DELETE SET NULL;
