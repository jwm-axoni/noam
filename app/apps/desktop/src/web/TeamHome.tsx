import { SHIELD_FILLED } from "./VerifiedShield";
import { useEffect, useState, type ReactNode } from "react";
import type { ApiClient } from "../lib/api";
import { textOn } from "../lib/presence/color";
import type { TeamHome as TeamHomeData } from "../lib/sidebarTypes";
import { homeCard, homeSections, initials, type HomeRow, type HomeSection, type TeamLink } from "./teamHomeModel";

// A team's linked home (picked option A, `docs/design/team-spaces/`): what a
// team space opens to. The properties card says where the team sits, who
// leads it and who is in it; below it, its pages by kind in two columns. A
// roll-up (a team with teams under it) shows its teams and "What changed this
// week" instead. Every word and decision is in the pure `teamHomeModel.ts`.

export type TeamHomeState =
  | { status: "loading" }
  | { status: "ready"; home: TeamHomeData }
  | { status: "error"; message: string };

/**
 * The home of one team in one workspace; only the newest request lands.
 * `visit` changes each time Home is shown again: the home is re-read then,
 * keeping what is on screen until the new answer lands.
 */
export function useTeamHome(
  api: ApiClient,
  vaultId: string | null,
  groupId: string | null,
  visit = 0,
): TeamHomeState | null {
  const [state, setState] = useState<{ key: string; value: TeamHomeState } | null>(null);
  const key = vaultId && groupId ? `${vaultId}|${groupId}` : null;
  useEffect(() => {
    if (!vaultId || !groupId) return;
    let cancelled = false;
    const k = `${vaultId}|${groupId}`;
    setState((prev) => (prev && prev.key === k && prev.value.status === "ready" ? prev : { key: k, value: { status: "loading" } }));
    api.teamHome(vaultId, groupId).then(
      (home) => !cancelled && setState({ key: k, value: { status: "ready", home } }),
      (e: unknown) =>
        !cancelled &&
        setState({
          key: k,
          value: { status: "error", message: e instanceof Error && e.message ? e.message : "Couldn't load this team's home." },
        }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, groupId, visit]);
  if (!key) return null;
  return state && state.key === key ? state.value : { status: "loading" };
}

const stroke = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);
const PAGE_ICON = stroke(<path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20zM14 3.5v4h4" />);
const SHIELD_ICON = stroke(
  <>
    <path d="M12 3.5 5.5 6v5.5c0 4 2.8 7.3 6.5 8.9 3.7-1.6 6.5-4.9 6.5-8.9V6z" />
    <path d="m9.2 12 2 2 3.8-4" />
  </>,
);

function Face({ name, color }: { name: string; color: string | null }) {
  const bg = color ?? "#64748b";
  return (
    <span className="web-team-face" style={{ background: bg, color: textOn(bg) }} title={name} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

function Chip({ link, onOpen }: { link: TeamLink; onOpen: (groupId: string) => void }) {
  if (!link.opens) return <span className="web-team-chip is-static">{link.name}</span>;
  return (
    <button type="button" className="web-team-chip" onClick={() => onOpen(link.groupId)}>
      {link.name}
    </button>
  );
}

function Row({ row, onOpenNote }: { row: HomeRow; onOpenNote: (docId: string) => void }) {
  const badge = row.badge && (
    <span className={`web-team-badge is-${row.badge.tone}`}>
      {row.badge.tone === "verified" && SHIELD_FILLED}
      {row.badge.label}
    </span>
  );
  return (
    <li>
      <button type="button" className="web-team-row" onClick={() => onOpenNote(row.docId)}>
        <span className="web-team-row-icon">{PAGE_ICON}</span>
        <span className="web-team-row-title">{row.title}</span>
        {row.badgeFirst && <span className="web-team-row-cell is-badge">{badge}</span>}
        {row.cells.map((c, i) => (
          <span key={i} className="web-team-row-cell">
            {c}
          </span>
        ))}
        {!row.badgeFirst && row.badge && <span className="web-team-row-cell is-badge">{badge}</span>}
      </button>
    </li>
  );
}

function Section({ section, onOpenNote }: { section: HomeSection; onOpenNote: (docId: string) => void }) {
  const id = `web-team-sec-${section.key}`;
  return (
    <section className={`web-team-section is-${section.key}`} aria-labelledby={id}>
      <h2 id={id}>
        {section.key === "knowledgeBase" && <span className="web-team-kb-icon">{SHIELD_ICON}</span>}
        <span>{section.title}</span>
        <span className="web-team-total">{section.total}</span>
      </h2>
      {section.rows.length === 0 ? (
        <p className="web-team-empty">{section.empty}</p>
      ) : (
        <ul>
          {section.rows.map((r) => (
            <Row key={r.docId} row={r} onOpenNote={onOpenNote} />
          ))}
        </ul>
      )}
    </section>
  );
}

export function TeamHome({
  state,
  isSpace,
  onOpenTeam,
  onOpenNote,
}: {
  state: TeamHomeState;
  /** Is this team one of the reader's spaces in this workspace (so a chip can open it)? */
  isSpace: (groupId: string) => boolean;
  onOpenTeam: (groupId: string) => void;
  onOpenNote: (docId: string) => void;
}) {
  if (state.status !== "ready") {
    return (
      <div className="web-team-home">
        <p className="web-team-quiet" role={state.status === "error" ? "alert" : undefined}>
          {state.status === "error" ? state.message : "Loading…"}
        </p>
      </div>
    );
  }
  const { home } = state;
  const card = homeCard(home, isSpace);
  const sections = homeSections(home, new Date());
  return (
    <div className="web-team-home">
      <h1 className="web-team-title">{home.team.name}</h1>
      <dl className="web-team-card">
        {card.partOf && (
          <div>
            <dt>Part of</dt>
            <dd>
              <Chip link={card.partOf.chip} onOpen={onOpenTeam} />
              {card.partOf.above && <span className="web-team-quiet-inline">which is part of {card.partOf.above}</span>}
            </dd>
          </div>
        )}
        <div>
          <dt>Lead</dt>
          <dd>
            {card.lead ? (
              <>
                <Face name={card.lead.name} color={card.lead.color} />
                <span>{card.lead.name}</span>
              </>
            ) : (
              <span className="web-team-quiet-inline">No lead yet</span>
            )}
          </dd>
        </div>
        {card.teams && (card.teams.length > 0 || card.teamsMore) && (
          <div>
            <dt>Teams</dt>
            <dd className="web-team-chips">
              {card.teams.map((t) => (
                <Chip key={t.groupId} link={t} onOpen={onOpenTeam} />
              ))}
              {card.teamsMore && <span className="web-team-quiet-inline">{card.teamsMore}</span>}
            </dd>
          </div>
        )}
        <div>
          <dt>People</dt>
          <dd>
            {card.people.faces.length > 0 && (
              <span className="web-team-faces">
                {card.people.faces.map((f, i) => (
                  <Face key={`${f.name}:${i}`} name={f.name} color={f.color} />
                ))}
              </span>
            )}
            {card.people.text && (
              <span className={card.people.faces.length > 0 ? "web-team-quiet-inline" : ""}>{card.people.text}</span>
            )}
          </dd>
        </div>
      </dl>
      <div className="web-team-grid">
        {sections.map((s) => (
          <Section key={s.key} section={s} onOpenNote={onOpenNote} />
        ))}
      </div>
    </div>
  );
}
