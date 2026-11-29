import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { getMailer } from "../email/mailer.js";
import { storageNow } from "./stats.js";
import { workspaceCount } from "./access.js";

/**
 * Storage and crash alerts, by email, to the people who see server health
 * (`SYSTEM_ADMIN_EMAILS`, else the owners and admins of the server's single
 * workspace). Checked after each sample. At most one storage alert and one
 * crash alert a day. Needs a mailer (SMTP_URL or RESEND_API_KEY); without
 * one, nothing is sent and Settings says so.
 */

export interface AlertSettings {
  enabled: boolean;
  storagePct: number;
  canSend: boolean;
  storageLimitSet: boolean;
  recipients: number;
}

export async function alertRecipients(): Promise<string[]> {
  if (config.systemAdminEmails) return config.systemAdminEmails;
  if ((await workspaceCount()) !== 1) return [];
  const { rows } = await pool.query<{ email: string }>(
    `SELECT DISTINCT u.email FROM member m JOIN "user" u ON u.id = m."userId" WHERE m.role IN ('owner', 'admin') ORDER BY u.email`,
  );
  return rows.map((r) => r.email);
}

export async function readAlertSettings(): Promise<AlertSettings> {
  const { rows } = await pool.query<{ alerts_enabled: boolean; storage_alert_pct: number }>(
    `SELECT alerts_enabled, storage_alert_pct FROM system_settings LIMIT 1`,
  );
  return {
    enabled: rows[0]?.alerts_enabled ?? true,
    storagePct: rows[0]?.storage_alert_pct ?? 80,
    canSend: getMailer() !== null,
    storageLimitSet: config.storageLimitGb !== null,
    recipients: (await alertRecipients()).length,
  };
}

export async function writeAlertSettings(enabled: boolean, storagePct: number, userId: string): Promise<AlertSettings> {
  await pool.query(
    `UPDATE system_settings SET alerts_enabled = $1, storage_alert_pct = $2, updated_at = now(), updated_by = $3`,
    [enabled, storagePct, userId],
  );
  return readAlertSettings();
}

async function send(subject: string, text: string): Promise<boolean> {
  const mailer = getMailer();
  if (!mailer) return false;
  const to = await alertRecipients();
  if (to.length === 0) return false;
  for (const addr of to) {
    try {
      await mailer.send({ to: addr, subject, text, html: `<p>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>` });
    } catch (err) {
      console.error("[email] system alert failed:", err);
    }
  }
  return true;
}

/** Run after each sample. Claims the day's alert with a conditional UPDATE, so instances never double-send. */
export async function checkAlerts(): Promise<void> {
  const s = await readAlertSettings();
  if (!s.enabled || !s.canSend) return;
  if (config.storageLimitGb) {
    const used = (await storageNow()).dbBytes / (config.storageLimitGb * 1024 ** 3);
    if (used * 100 >= s.storagePct) {
      const { rows } = await pool.query(
        `UPDATE system_settings SET last_storage_alert_at = now()
          WHERE last_storage_alert_at IS NULL OR last_storage_alert_at < now() - interval '1 day' RETURNING 1`,
      );
      if (rows.length) {
        await send(
          `Noam storage is ${Math.round(used * 100)}% full`,
          `The Noam database is using ${Math.round(used * 100)}% of the ${config.storageLimitGb} GB set in STORAGE_LIMIT_GB.\nOpen Settings > System in Noam to see what is growing.`,
        );
      }
    }
  }
  const { rows: crashes } = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM system_problems WHERE level = 'crash' AND last_seen >= now() - interval '1 hour'`,
  );
  if (Number(crashes[0].n) > 0) {
    const { rows } = await pool.query(
      `UPDATE system_settings SET last_crash_alert_at = now()
        WHERE last_crash_alert_at IS NULL OR last_crash_alert_at < now() - interval '1 day' RETURNING 1`,
    );
    if (rows.length) {
      await send(
        "Noam restarted unexpectedly",
        "The Noam server stopped without a clean shutdown and has restarted.\nOpen Settings > System > Problems in Noam for details you can copy for support.",
      );
    }
  }
}
