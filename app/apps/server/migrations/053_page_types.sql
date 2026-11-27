-- Page types (src/pagetypes/): what a workspace's types ARE. A type is a name
-- ("Meeting") and the properties its pages carry, some of them marked required.
--
-- A page is of a type when its frontmatter says so (`type: meeting`), or, with
-- no `type` of its own, when it carries every required property of exactly one
-- type. That second rule is read at list time (`pagetypes/match.ts`); nothing
-- here ever rewrites a page. A type with no row is still a type (any `type`
-- value pages carry shows in the sidebar): a row only adds its properties.
--
-- `key` is the type's name trimmed and lowercased (the form governance rules
-- store), so "Meeting" and "meeting" are one type. `properties` is the
-- validated array `parseTypeProperties` returns:
--   [{ key, kind: text|number|date|checkbox|tags|people|pages, required }]
-- Types are shared structure: only owners and admins write rows. They decide
-- how pages are grouped and listed, never who can read one: nothing under
-- src/permissions/ reads this table.
CREATE TABLE page_types (
  vault_id   TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  key        TEXT NOT NULL CHECK (char_length(key) BETWEEN 1 AND 40),
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  properties JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (
               jsonb_typeof(properties) = 'array'
               AND jsonb_array_length(properties) <= 20
               AND octet_length(properties::text) <= 8192
             ),
  updated_by TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (vault_id, key)
);
