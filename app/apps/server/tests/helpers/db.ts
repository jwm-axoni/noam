import { pool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";

let migrated = false;

export async function ensureMigrated(): Promise<void> {
  if (migrated) return;
  await runMigrations();
  migrated = true;
}

const TABLES = [
  "note_versions",
  "vault_checkpoint_docs",
  "vault_checkpoints",
  "billing_events",
  "subscriptions",
  "mcp_audit",
  "egress_audit",
  "ask_audit",
  "admin_audit",
  "system_samples",
  "system_runs",
  "system_problem_days",
  "system_problems",
  "system_tokens",
  "mcp_tokens",
  "shares",
  "notes",
  "files",
  "folders",
  "vaults",
  "doc_updates",
  "doc_snapshots",
  "blobs",
  "invitation",
  "member",
  "participants",
  "organization",
  "session",
  "account",
  "verification",
  '"user"',
];

/**
 * `egress_audit` and `ask_audit` refuse TRUNCATE (migrations 033, 038). The reset turns those
 * triggers off INSIDE its own transaction and back on before COMMIT: ALTER
 * TABLE takes an ACCESS EXCLUSIVE lock and is transactional, so no other
 * session ever sees the table without the trigger, and a failed reset rolls
 * the trigger back on. Only the table owner can do this, which is the limit
 * the trigger has in production too (it guards against the app, not the
 * owner). Production code never truncates it.
 */
export async function resetDb(): Promise<void> {
  await ensureMigrated();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE egress_audit DISABLE TRIGGER egress_audit_no_truncate");
    await client.query("ALTER TABLE ask_audit DISABLE TRIGGER ask_audit_no_truncate");
    await client.query("ALTER TABLE admin_audit DISABLE TRIGGER admin_audit_no_truncate");
    await client.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    await client.query("ALTER TABLE egress_audit ENABLE TRIGGER egress_audit_no_truncate");
    await client.query("ALTER TABLE ask_audit ENABLE TRIGGER ask_audit_no_truncate");
    await client.query("ALTER TABLE admin_audit ENABLE TRIGGER admin_audit_no_truncate");
    await client.query(
      `UPDATE system_settings SET alerts_enabled = true, storage_alert_pct = 80,
              last_storage_alert_at = NULL, last_crash_alert_at = NULL, updated_by = NULL, updated_at = now()`,
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export { pool };
