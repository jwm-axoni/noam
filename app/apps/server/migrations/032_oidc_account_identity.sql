-- Workforce SSO (src/auth/oidc.ts): one IdP identity, one account row.
--
-- An OIDC account's "accountId" is `<issuer>#<sub>`, the person's identity at
-- that IdP. Better Auth's `account` table has no uniqueness on
-- (providerId, accountId), so two first sign-ins of the same person racing
-- each other could each insert a row, and the identity would then resolve to
-- whichever row a lookup happened to return. This index makes the second
-- insert fail instead; oidc.ts catches that and signs the loser in through the
-- winner's row.
--
-- Partial: only rows this feature writes. No other provider's rows are
-- constrained, so nothing existing can violate it.
CREATE UNIQUE INDEX IF NOT EXISTS account_oidc_identity_uidx
  ON account ("providerId", "accountId")
  WHERE "providerId" = 'oidc';
