// Vault settings → Billing (picked option A: one page per item). Pure: the
// plan card, seats, next invoice and which actions the caller gets are decided
// here from `/api/billing/config`, `/api/billing/orgs/:orgId` and
// `/api/billing/mine`.
//
// A self-hosted server with no billing provider answers `enabled: false`; the
// page then says so and nothing else (no limits apply).

import type { BillingConfig, MyBilling, MyBillingVault, OrgBilling } from "../lib/api";

export function money(amount: number | null, currency: string | null): string | null {
  if (amount === null || !currency) return null;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(amount / 100);
  } catch {
    return `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

export function dayText(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export type Tone = "green" | "amber" | "gray" | "red";

export interface BillingView {
  planName: string;
  status: { label: string; tone: Tone };
  priceLine: string;
  seats: { members: number; limit: number | null; label: string; sub: string; ratio: number | null };
  next: { amount: string; date: string } | null;
  /** "checkout" upgrades a free vault; "portal" changes plan, card and invoices at the provider. */
  planAction: "checkout" | "portal" | null;
  portal: boolean;
  cancel: boolean;
  transfer: boolean;
  owner: string | null;
  ownerOnlyNote: string | null;
}

/** The plan card and the actions this caller may take. */
export function billingView(
  config: BillingConfig,
  billing: OrgBilling,
  mine: MyBillingVault | null,
): BillingView {
  const active = billing.status === "active" || billing.status === "past_due";
  const plan = active
    ? (config.plans ?? []).find((p) => p.interval === billing.interval && p.amount === billing.amount) ??
      (config.plans ?? []).find((p) => p.interval === billing.interval)
    : undefined;
  const price = money(billing.amount, billing.currency);
  const per = billing.interval === "year" ? "year" : "month";
  const priceLine = active
    ? price
      ? `${price} per ${per}, billed ${billing.interval === "year" ? "yearly" : "monthly"}`
      : "Paid plan"
    : config.freeLimits
      ? `Free: up to ${config.freeLimits.membersPerVault} members per workspace`
      : "Free";
  const status: BillingView["status"] =
    billing.status === "past_due"
      ? { label: "Payment due", tone: "amber" }
      : billing.status === "active" && billing.cancelAtPeriodEnd
        ? { label: `Ends ${dayText(billing.currentPeriodEnd) ?? "soon"}`, tone: "amber" }
        : billing.status === "active"
          ? { label: "Active", tone: "green" }
          : billing.status === "canceled"
            ? { label: "Cancelled", tone: "gray" }
            : { label: "Free", tone: "gray" };
  const limit = billing.seats.limit;
  const members = billing.seats.members;
  const pending = billing.seats.pendingInvitations;
  const seats = {
    members,
    limit,
    label: limit === null ? `${members}` : `${members} of ${limit}`,
    sub: `${members === 1 ? "Member" : "Members"}${pending ? ` · ${pending} invited` : ""}${limit === null ? " · no limit" : ""}`,
    ratio: limit === null || limit <= 0 ? null : Math.min(1, (members + pending) / limit),
  };
  const nextDate = dayText(billing.currentPeriodEnd);
  const next = billing.status === "active" && !billing.cancelAtPeriodEnd && price && nextDate ? { amount: price, date: nextDate } : null;
  const role = mine?.role ?? "member";
  const canManage = mine?.canManage ?? false;
  const hadSubscription = billing.status !== "none";
  return {
    planName: active ? (plan?.label ?? "Paid") : "Free",
    status,
    priceLine,
    seats,
    next,
    planAction: !canManage ? null : active ? "portal" : "checkout",
    portal: canManage && hadSubscription,
    cancel: role === "owner" && billing.status === "active" && !billing.cancelAtPeriodEnd,
    transfer: mine?.canTransfer ?? false,
    owner: mine?.billingOwner?.name || mine?.billingOwner?.email || null,
    ownerOnlyNote: role === "admin" && billing.status === "active" ? "Only the workspace owner can cancel or move the subscription." : null,
  };
}

/** Vaults the subscription may move to: ones the caller owns that have none of their own. */
export function transferTargets(mine: MyBilling, fromOrgId: string): { orgId: string; name: string }[] {
  return mine.vaults
    .filter((v) => v.orgId !== fromOrgId && v.role === "owner" && v.status !== "active" && v.status !== "past_due")
    .map((v) => ({ orgId: v.orgId, name: v.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The words of the cancel confirm: the paid time is kept, nothing renews. */
export function cancelText(billing: OrgBilling, vaultName: string): string {
  const until = dayText(billing.currentPeriodEnd);
  return until
    ? `${vaultName} keeps its paid plan until ${until}, then moves to Free. Nothing is charged after that.`
    : `${vaultName} moves to Free at the end of the billing period. Nothing is charged after that.`;
}

export function billingErrorText(error: unknown): string {
  const status = (error as { status?: number } | null)?.status;
  const body = (error as { body?: unknown } | null)?.body as { error?: unknown; message?: unknown } | undefined;
  const code = typeof body?.error === "string" ? body.error : null;
  const words: Record<string, string> = {
    already_subscribed: "This workspace already has a subscription. Change it in the billing portal.",
    no_subscription: "This workspace has no subscription to change.",
    subscription_cancel_failed: "The payment provider didn't confirm the cancellation. Nothing changed; try again in a minute.",
    subscription_resume_failed: "The payment provider couldn't restart the subscription, so it wasn't moved.",
    subscription_not_active: "Only a live subscription can be moved.",
    same_vault: "Pick a different workspace.",
    unknown_vault: "That workspace no longer exists.",
    target_already_subscribed: "That workspace already has its own subscription.",
  };
  if (code && words[code]) return words[code];
  if (code === "No billing customer for this vault" || code === "No billing customer for this workspace") return "This workspace has never had a subscription, so there's no billing portal yet.";
  if (status === 403) return code ?? "Only the workspace owner or an admin can do that.";
  if (status === 502) return "The payment provider didn't answer. Try again in a minute.";
  if (code) return code;
  return error instanceof Error ? error.message : String(error);
}
