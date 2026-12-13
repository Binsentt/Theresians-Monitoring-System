WITH target_rows AS MATERIALIZED (
  SELECT
    lf.id,
    lf.source_learning_file_id,
    COALESCE(lf.content_role, 'question_set') AS content_role,
    COALESCE(lf.published, false) AS published,
    LOWER(COALESCE(lf.publish_status, '')) = 'active' AS publish_status_active,
    LOWER(BTRIM(COALESCE(lf.grade_level, ''))) IN ('1', 'grade 1', 'grade1') AS grade_one,
    LOWER(COALESCE(lf.generation_status, '')) AS generation_status,
    lf.file_url,
    CASE
      WHEN lf.file_url IS NULL OR LEFT(lf.file_url, 4) = 'http' THEN NULL
      ELSE REGEXP_REPLACE(lf.file_url, '/uploads/', 'uploads/')
    END AS stored_local_path_key,
    CASE
      WHEN lf.file_url IS NULL OR LEFT(lf.file_url, 4) = 'http' THEN false
      ELSE (
        REGEXP_REPLACE(lf.file_url, '/uploads/', 'uploads/') ~ '(^|/)[.][.](/|$)'
        OR POSITION(CHR(92) IN REGEXP_REPLACE(lf.file_url, '/uploads/', 'uploads/')) > 0
        OR LEFT(REGEXP_REPLACE(lf.file_url, '/uploads/', 'uploads/'), 1) = '/'
        OR REGEXP_REPLACE(lf.file_url, '/uploads/', 'uploads/') ~ '^[A-Za-z]:'
        OR REGEXP_REPLACE(lf.file_url, '/uploads/', 'uploads/') ~ '^[A-Za-z][A-Za-z0-9+.-]*:'
      )
    END AS unsafe_local_path_shape
  FROM public.learning_files AS lf
  WHERE lf.deleted_at IS NOT NULL
    AND (
      LOWER(BTRIM(COALESCE(lf.title, ''))) = 'ppt for grd 1'
      OR LOWER(REGEXP_REPLACE(BTRIM(COALESCE(lf.file_name, '')), '[.](ppt|pptx|pdf)$', '')) = 'ppt for grd 1'
    )
  ORDER BY lf.id
  LIMIT 21
),
active_grade_one_question_sets AS MATERIALIZED (
  SELECT
    lf.id,
    lf.source_learning_file_id,
    CASE
      WHEN lf.file_url IS NULL OR LEFT(lf.file_url, 4) = 'http' THEN NULL
      ELSE REGEXP_REPLACE(lf.file_url, '/uploads/', 'uploads/')
    END AS stored_local_path_key
  FROM public.learning_files AS lf
  WHERE lf.deleted_at IS NULL
    AND COALESCE(lf.content_role, 'question_set') = 'question_set'
    AND LOWER(BTRIM(COALESCE(lf.grade_level, ''))) IN ('1', 'grade 1', 'grade1')
    AND (COALESCE(lf.published, false) OR LOWER(COALESCE(lf.publish_status, '')) = 'active')
  ORDER BY lf.id
  LIMIT 101
),
target_summary AS (
  SELECT
    COUNT(*)::integer AS selected_trash_record_count,
    COUNT(*) = 21 AS target_selection_may_be_truncated,
    COALESCE(
      JSONB_AGG(
        JSONB_BUILD_OBJECT(
          'record_id', t.id,
          'source_record_id', t.source_learning_file_id,
          'source_record_exists', EXISTS (
            SELECT 1 FROM public.learning_files AS src WHERE src.id = t.source_learning_file_id
          ),
          'source_record_is_trashed', EXISTS (
            SELECT 1 FROM public.learning_files AS src
            WHERE src.id = t.source_learning_file_id AND src.deleted_at IS NOT NULL
          ),
          'content_role', t.content_role,
          'is_trashed', true,
          'published', t.published,
          'publish_status_active', t.publish_status_active,
          'grade_one', t.grade_one,
          'generation_status', t.generation_status,
          'question_count', (
            SELECT COUNT(*)::integer FROM public.questions AS q WHERE q.learning_file_id = t.id
          ),
          'historical_game_result_count', (
            SELECT COUNT(*)::integer FROM public.game_results AS gr WHERE gr.question_set_id = t.id
          ),
          'nontrashed_child_record_ids', COALESCE((
            SELECT JSONB_AGG(ch.id ORDER BY ch.id)
            FROM public.learning_files AS ch
            WHERE ch.source_learning_file_id = t.id AND ch.deleted_at IS NULL
          ), '[]'::jsonb),
          'trashed_child_record_ids', COALESCE((
            SELECT JSONB_AGG(ch.id ORDER BY ch.id)
            FROM public.learning_files AS ch
            WHERE ch.source_learning_file_id = t.id AND ch.deleted_at IS NOT NULL
          ), '[]'::jsonb),
          'active_grade_one_question_set_child_ids', COALESCE((
            SELECT JSONB_AGG(ch.id ORDER BY ch.id)
            FROM public.learning_files AS ch
            WHERE ch.source_learning_file_id = t.id
              AND ch.deleted_at IS NULL
              AND COALESCE(ch.content_role, 'question_set') = 'question_set'
              AND LOWER(BTRIM(COALESCE(ch.grade_level, ''))) IN ('1', 'grade 1', 'grade1')
              AND (COALESCE(ch.published, false) OR LOWER(COALESCE(ch.publish_status, '')) = 'active')
          ), '[]'::jsonb),
          'same_stored_local_path_other_record_ids', CASE
            WHEN t.stored_local_path_key IS NULL THEN '[]'::jsonb
            ELSE COALESCE((
              SELECT JSONB_AGG(other.id ORDER BY other.id)
              FROM public.learning_files AS other
              WHERE other.id <> t.id
                AND other.file_url IS NOT NULL
                AND LEFT(other.file_url, 4) <> 'http'
                AND REGEXP_REPLACE(other.file_url, '/uploads/', 'uploads/') = t.stored_local_path_key
            ), '[]'::jsonb)
          END,
          'same_stored_local_path_active_record_ids', CASE
            WHEN t.stored_local_path_key IS NULL THEN '[]'::jsonb
            ELSE COALESCE((
              SELECT JSONB_AGG(other.id ORDER BY other.id)
              FROM public.learning_files AS other
              WHERE other.id <> t.id
                AND other.deleted_at IS NULL
                AND other.file_url IS NOT NULL
                AND LEFT(other.file_url, 4) <> 'http'
                AND REGEXP_REPLACE(other.file_url, '/uploads/', 'uploads/') = t.stored_local_path_key
            ), '[]'::jsonb)
          END,
          'unsafe_local_path_shape', t.unsafe_local_path_shape
        ) ORDER BY t.id
      ),
      '[]'::jsonb
    ) AS trash_records
  FROM target_rows AS t
),
active_set_summary AS (
  SELECT
    COUNT(*)::integer AS active_grade_one_question_set_count,
    COUNT(*) = 101 AS active_set_selection_may_be_truncated,
    COALESCE(
      JSONB_AGG(
        JSONB_BUILD_OBJECT(
          'question_set_id', aset.id,
          'source_record_id', aset.source_learning_file_id,
          'source_is_selected_trash', EXISTS (
            SELECT 1 FROM target_rows AS t WHERE t.id = aset.source_learning_file_id
          ),
          'source_record_is_trashed', EXISTS (
            SELECT 1 FROM public.learning_files AS src
            WHERE src.id = aset.source_learning_file_id AND src.deleted_at IS NOT NULL
          ),
          'question_count', (
            SELECT COUNT(*)::integer FROM public.questions AS q WHERE q.learning_file_id = aset.id
          ),
          'historical_game_result_count', (
            SELECT COUNT(*)::integer FROM public.game_results AS gr WHERE gr.question_set_id = aset.id
          ),
          'same_stored_local_path_as_selected_trash', EXISTS (
            SELECT 1 FROM target_rows AS t
            WHERE t.stored_local_path_key IS NOT NULL
              AND aset.stored_local_path_key = t.stored_local_path_key
          )
        ) ORDER BY aset.id
      ),
      '[]'::jsonb
    ) AS active_grade_one_question_sets
  FROM active_grade_one_question_sets AS aset
),
permission_summary AS (
  SELECT
    current_user = 'tq_website_runtime_pr61' AS connected_as_expected_runtime_role,
    COALESCE((SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user), false) AS current_role_is_superuser,
    has_table_privilege('tq_website_runtime_pr61', 'public.questions', 'DELETE') AS effective_delete_questions,
    has_table_privilege('tq_website_runtime_pr61', 'public.learning_files', 'DELETE') AS effective_delete_learning_files,
    (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = 'tq_website_runtime_pr61') AS runtime_role_is_superuser,
    EXISTS (
      SELECT 1 FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'questions'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = 'tq_website_runtime_pr61')
    ) AS runtime_role_owns_questions,
    EXISTS (
      SELECT 1 FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'learning_files'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = 'tq_website_runtime_pr61')
    ) AS runtime_role_owns_learning_files,
    (
      SELECT COUNT(*)::integer
      FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND has_table_privilege('tq_website_runtime_pr61', c.oid, 'DELETE')
    ) AS effective_delete_relation_count_public,
    (
      SELECT COUNT(*)::integer
      FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND c.relname NOT IN ('questions', 'learning_files')
        AND has_table_privilege('tq_website_runtime_pr61', c.oid, 'DELETE')
    ) AS effective_delete_relation_count_public_outside_approved_targets,
    (
      SELECT COUNT(*)::integer
      FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_%'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND has_table_privilege('tq_website_runtime_pr61', c.oid, 'DELETE')
    ) AS effective_delete_relation_count_non_system,
    (
      SELECT COUNT(*)::integer
      FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL ACLEXPLODE(COALESCE(c.relacl, ACLDEFAULT('r', c.relowner))) AS acl
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_%'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND acl.grantee = 0
        AND acl.privilege_type = 'DELETE'
    ) AS public_delete_acl_relation_count
)
SELECT JSONB_BUILD_OBJECT(
  'inspection_marker', 'PR66_READ_ONLY_DBA_INSPECTION_V1',
  'trash_selection_count', ts.selected_trash_record_count,
  'trash_selection_may_be_truncated', ts.target_selection_may_be_truncated,
  'trash_records', ts.trash_records,
  'active_grade_one_question_set_count', ass.active_grade_one_question_set_count,
  'active_question_set_list_may_be_truncated', ass.active_set_selection_may_be_truncated,
  'active_grade_one_question_sets', ass.active_grade_one_question_sets,
  'permissions', TO_JSONB(ps)
) AS sanitized_result
FROM target_summary AS ts
CROSS JOIN active_set_summary AS ass
CROSS JOIN permission_summary AS ps;
