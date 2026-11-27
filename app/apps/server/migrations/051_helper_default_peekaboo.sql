-- The Ask helper's default name is now "Peekaboo" (the mascot's own name),
-- not "Pip". A row still named "Pip" kept the old default the person never
-- changed (the feature shipped with "Pip" prefilled a few hours earlier), so
-- it follows the new default. Anyone who typed another name keeps it.
UPDATE user_helper_prefs
   SET prefs = jsonb_set(prefs, '{name}', '"Peekaboo"'),
       updated_at = now()
 WHERE prefs ->> 'name' = 'Pip';
