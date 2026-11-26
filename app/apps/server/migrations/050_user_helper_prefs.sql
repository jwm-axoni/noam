-- Your helper (src/helper/, GET/PUT /api/me/helper): how a person's Ask
-- mascot looks and talks. ONE row per user, not per org, because these follow
-- the person to every workspace and every device. Only that person reads or
-- writes their row (the routes take the user id from the session, never from
-- the request), and it goes with the account (ON DELETE CASCADE).
--
-- `prefs` is the validated object `parseHelperPrefs` returns:
--   { name, color, accessory, tone, customInstructions, instructionsDocId }
-- The CHECK is a backstop for the route's own validation, not a replacement.
-- `instructionsDocId` is only a pointer: the Ask reads that page through the
-- MCP read layer as the asker, every time, and leaves it out when the read is
-- refused, so storing an id here grants nothing.
CREATE TABLE user_helper_prefs (
  user_id    TEXT PRIMARY KEY REFERENCES "user" (id) ON DELETE CASCADE,
  prefs      JSONB NOT NULL CHECK (
               jsonb_typeof(prefs) = 'object'
               AND jsonb_typeof(prefs -> 'name') = 'string'
               AND prefs ->> 'tone' IN ('friendly', 'brief', 'analyst', 'custom')
               AND octet_length(prefs::text) <= 8192
             ),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Which style an ask was answered in, so an admin can tell a "Your own" answer
-- from a preset one. Never the instructions text (the audit stores no question
-- text either): one of friendly | brief | analyst | custom_text | custom_page,
-- or custom_page_unavailable when the person's style page could not be read
-- for this ask (it then answered in the default tone). NULL on rows written
-- before this migration.
ALTER TABLE ask_audit ADD COLUMN style TEXT;
