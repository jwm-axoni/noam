-- Reviewers per section of a knowledge base, and "Also tell" (the picked
-- option A, "One knowledge base, each section has its own reviewers").
--
-- A section is a folder right under the knowledge base; the knowledge base's
-- own folder stands for "General", the pages right under it. A section with a
-- row sends its pages to those reviewers instead of the knowledge base's
-- (`governance/sweep.ts kb_rule`), and they also count as reviewers for "who
-- can write drafts" (`permissions/kb-drafts.ts`). No row = the knowledge
-- base's reviewers. Moving a section out of the knowledge base leaves its row
-- unused (the sweep joins through the folder chain); the next save drops it.
--
-- `knowledge_base_settings.also_notify` lists people and groups who see the
-- knowledge base's pages that need a check in their Inbox. They cannot
-- publish. The sweep copies it onto each page's verdict
-- (`note_freshness.watchers`), which is what the Needs review feed reads.

CREATE TABLE knowledge_base_section_reviewers (
  kb_folder_id      TEXT NOT NULL REFERENCES knowledge_bases (folder_id) ON DELETE CASCADE,
  section_folder_id TEXT NOT NULL REFERENCES folders (id) ON DELETE CASCADE,
  org_id            TEXT NOT NULL,
  reviewers         JSONB NOT NULL CHECK (jsonb_typeof(reviewers) = 'array'),
  PRIMARY KEY (kb_folder_id, section_folder_id)
);

ALTER TABLE knowledge_base_settings
  ADD COLUMN also_notify JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(also_notify) = 'array');

ALTER TABLE note_freshness
  ADD COLUMN watchers JSONB NOT NULL DEFAULT '[]'::jsonb;
