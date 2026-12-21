-- users.provider_group becomes the admin-granted set of provider groups, and routing now
-- requires a provider to match both the user's groups and the key's groups. Before this,
-- routing used the key's groups alone and users.provider_group was a derived union of them
-- that could drift (admin edits did not cascade). Widen every user's grant to cover all of
-- its live keys so that no key loses a provider it could reach before this migration.
WITH split_groups AS (
  SELECT u.id AS user_id, btrim(g) AS grp
  FROM "users" u
  CROSS JOIN LATERAL regexp_split_to_table(
    COALESCE(NULLIF(btrim(u.provider_group), ''), 'default'), E'[,，\r\n]+'
  ) AS g
  WHERE u.deleted_at IS NULL
  UNION
  SELECT k.user_id, btrim(g) AS grp
  FROM "keys" k
  CROSS JOIN LATERAL regexp_split_to_table(
    COALESCE(NULLIF(btrim(k.provider_group), ''), 'default'), E'[,，\r\n]+'
  ) AS g
  WHERE k.deleted_at IS NULL
),
merged AS (
  SELECT user_id, string_agg(grp, ',' ORDER BY grp COLLATE "C") AS grp
  FROM split_groups
  WHERE grp <> ''
  GROUP BY user_id
)
UPDATE "users" u
SET provider_group = m.grp
FROM merged m
WHERE u.id = m.user_id
  AND u.deleted_at IS NULL
  AND u.provider_group IS DISTINCT FROM m.grp
  AND length(m.grp) <= 200;
