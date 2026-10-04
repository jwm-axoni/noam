// SPDX-License-Identifier: Apache-2.0

import {
  SETTINGS_GROUPS,
  type SettingsSectionDefinition,
  type SettingsSectionId,
} from "./settingsRegistry";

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
                    <span>{section.label}</span>
                    {locked && <LockIcon />}
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>
    </aside>
  );
}
