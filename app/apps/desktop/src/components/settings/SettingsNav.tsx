// SPDX-License-Identifier: Apache-2.0

import {
  SETTINGS_GROUPS,
  type SettingsSectionDefinition,
  type SettingsSectionId,
} from "./settingsRegistry";

/** Row icons, drawn only in the phone list (iOS Settings puts one on every row). */
const SECTION_ICON_PATHS: Record<SettingsSectionId, string> = {
  general: "M12 8a4 4 0 100 8 4 4 0 000-8zM3 12h2M19 12h2M12 3v2M12 19v2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4",
  appearance: "M12 3a9 9 0 100 18c1 0 1.5-.8 1.5-1.6 0-1-.8-1.4-.8-2.3 0-.9.7-1.6 1.6-1.6H17a4 4 0 004-4c0-4.7-4-8.5-9-8.5zM7.5 11.5h.01M10 7.5h.01M15 7.5h.01",
  interface: "M7 3h10a2 2 0 012 2v14a2 2 0 01-2 2H7a2 2 0 01-2-2V5a2 2 0 012-2zM11 18h2",
  editor: "M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4",
  vaults: "M4 7a2 2 0 012-2h4l2 2h6a2 2 0 012 2v8a2 2 0 01-2 2H6a2 2 0 01-2-2V7z",
  "import-export": "M12 3v12M8 11l4 4 4-4M5 21h14",
  mcp: "M9 7l-5 5 5 5M15 7l5 5-5 5",
  versioning: "M12 7v5l3 2M4 12a8 8 0 108-8 8 8 0 00-6.3 3M4 4v4h4",
  github: "M6 3v12M6 21a3 3 0 100-6 3 3 0 000 6zM18 9a3 3 0 100-6 3 3 0 000 6zM18 9a9 9 0 01-9 9",
  profile: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0",
  status: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 8v4l2 2",
  notifications: "M6 16V11a6 6 0 1112 0v5l2 2H4l2-2zM10 21h4",
  connection: "M5 12.5a10 10 0 0114 0M8.5 16a5 5 0 017 0M12 19.5h.01M2 9a14 14 0 0120 0",
  members: "M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM2.5 20a6.5 6.5 0 0113 0M16 4.5a3.5 3.5 0 010 6.5M18 14a6 6 0 013.5 6",
  access: "M6 11h12v10H6zM8.5 11V7a3.5 3.5 0 017 0v4",
  billing: "M3 6h18v12H3zM3 10h18M7 15h3",
  updates: "M12 3v12M8 11l4 4 4-4M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2",
  about: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 11v5M12 7.5v.5",
};

function SectionIcon({ id }: { id: SettingsSectionId }) {
  return (
    <svg className="settings-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={SECTION_ICON_PATHS[id]} />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg className="settings-nav-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

export function SettingsNav({
  sections,
  activeSection,
  lockedSections,
  query,
  onQueryChange,
  onSelect,
}: {
  sections: readonly SettingsSectionDefinition[];
  activeSection: SettingsSectionId;
  lockedSections: ReadonlySet<SettingsSectionId>;
  query: string;
  onQueryChange: (query: string) => void;
  onSelect: (section: SettingsSectionId) => void;
}) {
  return (
    <aside className="settings-nav-pane">
      <div className="settings-search-wrap">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-4-4" />
        </svg>
        <input
          className="settings-search"
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="Search settings…"
          aria-label="Search settings"
        />
      </div>
      <nav className="settings-nav" aria-label="Settings sections">
        {SETTINGS_GROUPS.map((group) => {
          const groupSections = sections.filter((section) => section.group === group.id);
          if (groupSections.length === 0) return null;
          return (
            <div className="settings-nav-group" key={group.id}>
              <div className="settings-nav-group-label">{group.label}</div>
              {groupSections.map((section) => {
                const locked = lockedSections.has(section.id);
                return (
                  <button
                    key={section.id}
                    type="button"
                    className={`settings-nav-item${activeSection === section.id && !query ? " active" : ""}${locked ? " locked" : ""}`}
                    aria-current={activeSection === section.id && !query ? "page" : undefined}
                    title={locked ? "Turn on sync to unlock" : undefined}
                    onClick={() => onSelect(section.id)}
                  >
                    <SectionIcon id={section.id} />
                    <span>{section.label}</span>
                    {locked && <span className="settings-nav-hint">Needs sync</span>}
                    {locked && <LockIcon />}
                  </button>
                );
              })}
            </div>
          );
        })}
        {lockedSections.size > 0 && (
          <p className="settings-nav-footnote">Settings with a lock need sync turned on for this workspace.</p>
        )}
      </nav>
    </aside>
  );
}
