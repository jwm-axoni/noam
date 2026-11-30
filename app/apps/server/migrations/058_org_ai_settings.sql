-- Workspace AI settings, set on the admin Connections page (picked option B,
-- docs/design/connections/). One row per organization; no row = the defaults.
--
-- personal_tools: whose AI people may use (picked option A, one company-wide
--   choice). 'allowed' = the company's AI (the Ask) AND people's own MCP tools
--   (Claude Code, Codex, Claude Desktop… signed in as themselves);
--   'company_only' = the Ask only: /api/mcp refuses a person's own credential
--   (an OAuth sign-in or a personal mcp_ token). Company agents (agent and
--   service tokens) are not personal tools and are unaffected.
-- anthropic_key_enc: the workspace's Anthropic API key for the Ask, AES-256-GCM
--   (`v1:` + base64, src/connections/ai-settings.ts). ASK_ANTHROPIC_API_KEY on
--   the server always wins over it. No route ever returns it; only its last four
--   characters are kept in the clear, to show which key is set.
CREATE TABLE org_ai_settings (
  org_id             TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  personal_tools     TEXT NOT NULL DEFAULT 'allowed' CHECK (personal_tools IN ('allowed', 'company_only')),
  anthropic_key_enc  TEXT,
  anthropic_key_last4 TEXT,
  updated_by         TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
