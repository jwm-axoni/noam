import { AccountMenu, VaultMenu } from "../AccountMenu";

/**
 * Foot of the left activity rail: two buttons, not four. The vault button
 * opens the vault menu (switch, create, join, vault settings); the avatar
 * opens the profile menu (you, Settings, Help, sign out).
 */
export function VaultFooter() {
  return (
    <div className="workspace-vault-footer">
      <VaultMenu />
      <div className="workspace-account-entry" title="Account">
        <AccountMenu compact />
      </div>
    </div>
  );
}
