import { describe, expect, it } from "vitest";
import type { BillingConfig, MyBilling, MyBillingVault, OrgBilling } from "../../lib/api";
import { billingErrorText, billingView, cancelText, money, transferTargets } from "../billingModel";

const config: BillingConfig = {
  enabled: true,
  plans: [
    { id: "m", label: "Team monthly", amount: 800, currency: "usd", interval: "month" },
    { id: "y", label: "Team yearly", amount: 8000, currency: "usd", interval: "year" },
  ],
  freeLimits: { vaultsPerUser: 1, membersPerVault: 5 },
};
const free: OrgBilling = {
  plan: "free",
  status: "none",
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  interval: null,
  amount: null,
  currency: null,
  seats: { members: 3, pendingInvitations: 1, limit: 5 },
};
const paid: OrgBilling = {
  ...free,
  plan: "pro",
  status: "active",
  currentPeriodEnd: "2026-12-24T12:00:00Z",
  interval: "month",
  amount: 800,
  currency: "usd",
  seats: { members: 12, pendingInvitations: 0, limit: null },
};
const mine = (over: Partial<MyBillingVault>): MyBillingVault => ({
  orgId: "o1",
  name: "Acme",
  role: "owner",
  ...free,
  billingOwner: { userId: "u", name: "Dana Owner", email: "d@example.invalid" },
  canManage: true,
  canTransfer: false,
  ...over,
});

describe("money", () => {
  it("formats minor units", () => {
    expect(money(800, "usd")).toBe("$8.00");
    expect(money(null, "usd")).toBeNull();
  });
});

describe("billingView", () => {
  it("shows a free vault with an upgrade for owners", () => {
    const v = billingView(config, free, mine({}));
    expect(v).toMatchObject({ planName: "Free", status: { label: "Free" }, planAction: "checkout", portal: false, cancel: false, next: null });
    expect(v.priceLine).toBe("Free: up to 5 members per workspace");
    expect(v.seats).toMatchObject({ label: "3 of 5", sub: "Members · 1 invited", ratio: 0.8 });
    expect(v.owner).toBe("Dana Owner");
  });

  it("shows a paid vault with portal, next invoice and cancel", () => {
    const v = billingView(config, paid, mine({ ...paid, canTransfer: true }));
    expect(v).toMatchObject({ planName: "Team monthly", status: { label: "Active", tone: "green" }, planAction: "portal", portal: true, cancel: true, transfer: true });
    expect(v.priceLine).toBe("$8.00 per month, billed monthly");
    expect(v.next?.amount).toBe("$8.00");
    expect(v.seats).toMatchObject({ label: "12", ratio: null });
    expect(v.seats.sub).toContain("no limit");
  });

  it("an ending subscription has no next invoice and no cancel", () => {
    const v = billingView(config, { ...paid, cancelAtPeriodEnd: true }, mine({}));
    expect(v.status.label).toMatch(/^Ends /);
    expect(v.next).toBeNull();
    expect(v.cancel).toBe(false);
  });

  it("an admin manages but cannot cancel; a member does nothing", () => {
    const a = billingView(config, paid, mine({ role: "admin" }));
    expect(a).toMatchObject({ cancel: false, planAction: "portal" });
    expect(a.ownerOnlyNote).toMatch(/Only the workspace owner/);
    const m = billingView(config, paid, mine({ role: "member", canManage: false }));
    expect(m).toMatchObject({ planAction: null, portal: false, cancel: false });
  });

  it("past due is amber", () => {
    expect(billingView(config, { ...paid, status: "past_due" }, mine({})).status).toEqual({ label: "Payment due", tone: "amber" });
  });
});

describe("transferTargets", () => {
  it("lists other owned vaults without a live subscription", () => {
    const m: MyBilling = {
      vaults: [
        mine({ orgId: "o1" }),
        mine({ orgId: "o2", name: "Zed" }),
        mine({ orgId: "o3", name: "Beta" }),
        mine({ orgId: "o4", name: "Paid", status: "active" }),
        mine({ orgId: "o5", name: "Not mine", role: "admin" }),
      ],
      orphaned: [],
      freeLimits: { vaultsPerUser: 1, membersPerVault: 5, freeVaultsUsed: 2 },
    };
    expect(transferTargets(m, "o1").map((t) => t.name)).toEqual(["Beta", "Zed"]);
  });
});

describe("words", () => {
  it("cancel keeps the paid time", () => {
    expect(cancelText(paid, "Acme")).toMatch(/^Acme keeps its paid plan until Dec 24, 2026/);
    expect(cancelText(free, "Acme")).toMatch(/end of the billing period/);
  });
  it("errors", () => {
    expect(billingErrorText({ status: 409, body: { error: "already_subscribed" } })).toMatch(/already has a subscription/);
    expect(billingErrorText({ status: 502, body: {} })).toMatch(/didn't answer/);
  });
});
