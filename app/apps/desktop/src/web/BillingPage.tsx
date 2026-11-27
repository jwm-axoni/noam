import { useCallback, useEffect, useState } from "react";
import type { ApiClient, BillingConfig, MyBilling, OrgBilling } from "../lib/api";
import { AdminTop } from "./AdminBits";
import { billingErrorText, billingView, cancelText, transferTargets } from "./billingModel";
import { ICON } from "./WebChrome";
import { useWebHost } from "./host";

// Vault settings → Billing (picked option A: one page per item). One
// subscription per vault: the plan, members, next invoice; the payment
// provider's portal for plan, card and invoices; Cancel (owner) and Transfer
// (owner) through `/api/billing/orgs/:orgId/…`. A server with no billing
// provider says so plainly. Every decision is in `billingModel.ts`.

type Load =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "off" }
  | { status: "ready"; config: BillingConfig; billing: OrgBilling; mine: MyBilling };

export function BillingPage({ api, orgId, vaultName }: { api: ApiClient; orgId: string; vaultName: string }) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const webHost = useWebHost();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<"cancel" | "transfer" | null>(null);
  const [target, setTarget] = useState("");
  const [status, setStatus] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const config = await api.getBillingConfig();
    if (!config.enabled) return setLoad({ status: "off" });
    const [billing, mine] = await Promise.all([api.getOrgBilling(orgId), api.getMyBilling()]);
    setLoad({ status: "ready", config, billing, mine });
  }, [api, orgId]);

  useEffect(() => {
    let cancelled = false;
    reload().catch((e) => !cancelled && setLoad({ status: "error", message: billingErrorText(e) }));
    return () => {
      cancelled = true;
    };
  }, [reload]);

  const go = async (what: () => Promise<{ url: string }>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { url } = await what();
      if (/^https:\/\//i.test(url)) webHost.leaveTo(url);
      else setError("The payment provider sent back an address that isn't https, so it wasn't opened.");
    } catch (e) {
      setError(billingErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  const act = async (what: () => Promise<unknown>, done: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await what();
      await reload();
      setStep(null);
      setStatus(done);
    } catch (e) {
      setError(billingErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const head = (
    <>
      <AdminTop page="Billing" status={status ? <span className="web-features-status is-saved" role="status">{status}</span> : undefined} />
      <h1>Billing</h1>
      <p className="web-features-lede">One subscription for the whole workspace.</p>
    </>
  );

  if (load.status === "loading") return <div className="web-features web-review-quiet">Loading…</div>;
  if (load.status === "error") return <div className="web-features web-review-quiet">{load.message}</div>;
  if (load.status === "off") {
    return (
      <div className="web-features web-admin">
        <div className="web-features-main">
          {head}
          <section className="web-admin-card" aria-label="Billing">
            <div className="web-admin-body web-admin-row">
              <span className="web-admin-ic">{ICON.card}</span>
              <div>
                <b>Billing isn't set up on this server.</b>
                <p className="web-features-muted web-admin-tight">
                  Whoever runs it hasn't connected a payment provider, so there's nothing to pay and no plan limits apply to {vaultName}.
                </p>
              </div>
            </div>
          </section>
        </div>
      </div>
    );
  }

  const mine = load.mine.vaults.find((v) => v.orgId === orgId) ?? null;
  const v = billingView(load.config, load.billing, mine);
  const targets = transferTargets(load.mine, orgId);

  return (
    <div className="web-features web-admin">
      <div className="web-features-main">
        {head}
        <section className="web-admin-card" aria-label="Plan">
          <div className="web-admin-body">
            <div className="web-admin-plan">
              <div>
                <div className="web-admin-row">
                  <b className="web-admin-big">{v.planName}</b>
                  <span className={`web-admin-pill is-${v.status.tone}`}>{v.status.label}</span>
                </div>
                <div className="web-features-muted">{v.priceLine}</div>
              </div>
              <div>
                <div>
                  <b className="web-admin-big">{v.seats.members}</b>
                  {v.seats.limit !== null && <span className="web-features-muted"> of {v.seats.limit}</span>}
                </div>
                <div className="web-features-muted">{v.seats.sub}</div>
              </div>
              <div>
                {v.next ? (
                  <>
                    <b className="web-admin-big">{v.next.amount}</b>
                    <div className="web-features-muted">Next invoice · {v.next.date}</div>
                  </>
                ) : (
                  <div className="web-features-muted">No invoice coming up</div>
                )}
              </div>
              <div className="web-admin-plan-act">
                {v.planAction === "checkout" && (
                  <button type="button" className="web-btn primary-dark" disabled={busy} onClick={() => void go(() => api.createBillingCheckout(orgId, "month"))}>
                    Upgrade
                  </button>
                )}
                {v.planAction === "portal" && (
                  <button type="button" className="web-btn" disabled={busy} onClick={() => void go(() => api.getBillingPortalUrl(orgId))}>
                    Change plan
                  </button>
                )}
              </div>
            </div>
            {v.seats.ratio !== null && (
              <div className="web-admin-meter" role="meter" aria-label="Members used" aria-valuemin={0} aria-valuemax={1} aria-valuenow={v.seats.ratio}>
                <span style={{ width: `${Math.round(v.seats.ratio * 100)}%` }} />
              </div>
            )}
          </div>
        </section>

        <section className="web-admin-card" aria-labelledby="billing-pay">
          <div className="web-admin-head">
            <h2 id="billing-pay">Payment and invoices</h2>
          </div>
          <div className="web-admin-body web-admin-row">
            <span className="web-admin-ic">{ICON.card}</span>
            <span className="web-admin-grow">
              The card, the billing email and past invoices are kept by the payment provider; Noam never sees your card.
            </span>
            {v.portal ? (
              <button type="button" className="web-btn" disabled={busy} onClick={() => void go(() => api.getBillingPortalUrl(orgId))}>
                Open billing portal
              </button>
            ) : (
              <span className="web-features-muted">Available once the workspace has a subscription.</span>
            )}
          </div>
        </section>

        {error && (
          <p className="web-features-error" role="alert">
            {error}
          </p>
        )}

        <div className="web-admin-row web-admin-foot">
          <span className="web-features-muted">Billing owner: {v.owner ?? "the workspace owner"}.</span>
          {v.transfer && (
            <button type="button" className="web-admin-link" onClick={() => setStep(step === "transfer" ? null : "transfer")}>
              Transfer to another workspace
            </button>
          )}
          <span className="web-admin-sp" />
          {v.cancel && (
            <button type="button" className="web-admin-link is-danger" onClick={() => setStep(step === "cancel" ? null : "cancel")}>
              Cancel subscription
            </button>
          )}
          {v.ownerOnlyNote && <span className="web-features-muted">{v.ownerOnlyNote}</span>}
        </div>

        {step === "cancel" && (
          <div className="web-admin-confirm is-danger" role="alertdialog" aria-labelledby="billing-cancel">
            <b id="billing-cancel">Cancel the subscription?</b>
            <p>{cancelText(load.billing, vaultName)}</p>
            <div className="web-admin-row">
              <button
                type="button"
                className="web-btn web-admin-danger"
                disabled={busy}
                onClick={() => void act(() => api.cancelSubscription(orgId, "period_end"), "Saved · the subscription ends at the period end")}
              >
                Cancel at period end
              </button>
              <button type="button" className="web-btn" onClick={() => setStep(null)}>
                Keep it
              </button>
            </div>
          </div>
        )}
        {step === "transfer" && (
          <div className="web-admin-confirm" role="alertdialog" aria-labelledby="billing-transfer">
            <b id="billing-transfer">Move this subscription to another workspace you own</b>
            {targets.length === 0 ? (
              <p>You don't own another workspace without a subscription of its own.</p>
            ) : (
              <div className="web-admin-row">
                <select aria-label="Workspace to move it to" value={target} onChange={(e) => setTarget(e.target.value)}>
                  <option value="">Pick a workspace…</option>
                  {targets.map((t) => (
                    <option key={t.orgId} value={t.orgId}>
                      {t.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="web-btn primary-dark"
                  disabled={busy || !target}
                  onClick={() => void act(() => api.transferSubscription(orgId, target), "Saved · the subscription moved")}
                >
                  Move it
                </button>
                <button type="button" className="web-btn" onClick={() => setStep(null)}>
                  Cancel
                </button>
              </div>
            )}
            <p>{vaultName} moves to Free; the other workspace keeps the paid plan and its renewal date.</p>
          </div>
        )}
      </div>
    </div>
  );
}
