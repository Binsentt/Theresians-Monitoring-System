-- DBA-review-only permission delta for PR61 restricted Website runtime.
-- This file is not a migration and is not executed by application startup.
-- Apply only after focused DBA review and separate owner authorization.
-- These columns are selected by the shared Student Analytics evidence query
-- and consumed by exact question-topic, map/encounter, completion-date, and
-- response-time analytics. Unused projections were removed from that query.

GRANT SELECT (canonical_battle_id, current_map, map_id, question_id,
              quest_graph_version, response_time_seconds)
ON TABLE public.game_results TO tq_website_runtime_pr61;

GRANT SELECT (completed_at, map_id)
ON TABLE public.student_quest_milestones TO tq_website_runtime_pr61;
