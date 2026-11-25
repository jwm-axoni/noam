-- Per-table fingerprint of the public schema: `table|rows|hash`.
--
-- hash = md5 over the sorted md5s of every row's text form, so it does not
-- depend on physical row order (a restore does not keep it) but does change if
-- any byte of any row changes, bytea columns included. Read-only.
--
-- Run by deploy/ops/lib.sh `fingerprint`, which sorts the output.
SELECT format(
  'SELECT %L || ''|'' || count(*) || ''|'' || coalesce(md5(string_agg(h, '''' ORDER BY h)), ''-'') FROM (SELECT md5(t::text) AS h FROM %I.%I t) s',
  table_name, table_schema, table_name
)
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY table_name
\gexec
