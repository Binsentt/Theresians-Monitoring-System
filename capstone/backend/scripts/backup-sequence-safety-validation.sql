\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\set QUIET on

SELECT current_database() = :'expected_database'
   AND current_user = :'expected_role'
   AND COALESCE(pg_catalog.host(pg_catalog.inet_server_addr()), '') = :'expected_server_address'
   AND pg_catalog.inet_server_port() = :'expected_server_port'::integer
   AND pg_catalog.current_setting('server_version_num')::integer / 10000 = 18
   AS tq_sequence_target_valid
\gset

\if :tq_sequence_target_valid
\else
\echo BACKUP_SEQUENCE_SAFETY=FAIL|TARGET_OR_SERVER_IDENTITY_MISMATCH
SELECT 1 / 0;
\endif

BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

DO $tq_sequence_safety$
DECLARE
  sequence_record record;
  dependency_record record;
  sequence_last_value numeric;
  sequence_next_value numeric;
  sequence_is_called boolean;
  dependency_maximum numeric;
  dependency_minimum numeric;
  greatest_dependent_value numeric;
  least_dependent_value numeric;
  dependent_column_count integer;
  column_type_minimum numeric;
  column_type_maximum numeric;
  dependent_type_minimum numeric;
  dependent_type_maximum numeric;
  sequence_count integer := 0;
  audit_payload jsonb := '[]'::jsonb;
BEGIN
  FOR sequence_record IN
    SELECT relation.oid AS sequence_oid,
           namespace.nspname AS sequence_schema,
           relation.relname AS sequence_name,
           sequence.seqincrement AS increment_by,
           sequence.seqmin AS minimum_value,
           sequence.seqmax AS maximum_value,
           sequence.seqcycle AS cycles
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      JOIN pg_catalog.pg_sequence AS sequence ON sequence.seqrelid = relation.oid
     WHERE relation.relkind = 'S'
       AND namespace.nspname <> 'information_schema'
       AND namespace.nspname !~ '^pg_'
     ORDER BY namespace.nspname COLLATE "C", relation.relname COLLATE "C"
  LOOP
    IF sequence_record.cycles THEN
      RAISE EXCEPTION 'TQ_BACKUP_SEQUENCE_UNSAFE:CYCLING_SEQUENCE_UNSUPPORTED' USING ERRCODE = 'P0001';
    END IF;
    IF sequence_record.increment_by = 0 THEN
      RAISE EXCEPTION 'TQ_BACKUP_SEQUENCE_UNSAFE:ZERO_SEQUENCE_INCREMENT' USING ERRCODE = 'P0001';
    END IF;

    EXECUTE pg_catalog.format(
      'SELECT last_value::numeric, is_called FROM %I.%I',
      sequence_record.sequence_schema, sequence_record.sequence_name
    ) INTO sequence_last_value, sequence_is_called;

    dependent_column_count := 0;
    greatest_dependent_value := NULL;
    least_dependent_value := NULL;
    dependent_type_minimum := NULL;
    dependent_type_maximum := NULL;

    FOR dependency_record IN
      SELECT DISTINCT table_namespace.nspname AS table_schema,
             table_relation.relname AS table_name,
             table_attribute.attname AS column_name,
             table_attribute.atttypid AS column_type_oid
        FROM (
          SELECT dependency.refobjid AS table_oid,
                 dependency.refobjsubid AS column_number
            FROM pg_catalog.pg_depend AS dependency
           WHERE dependency.classid = 'pg_catalog.pg_class'::regclass
             AND dependency.objid = sequence_record.sequence_oid
             AND dependency.refclassid = 'pg_catalog.pg_class'::regclass
             AND dependency.deptype IN ('a', 'i')
          UNION
          SELECT attribute_default.adrelid AS table_oid,
                 attribute_default.adnum AS column_number
            FROM pg_catalog.pg_depend AS dependency
            JOIN pg_catalog.pg_attrdef AS attribute_default
              ON dependency.classid = 'pg_catalog.pg_attrdef'::regclass
             AND dependency.objid = attribute_default.oid
           WHERE dependency.refclassid = 'pg_catalog.pg_class'::regclass
             AND dependency.refobjid = sequence_record.sequence_oid
        ) AS sequence_dependency
        JOIN pg_catalog.pg_class AS table_relation ON table_relation.oid = sequence_dependency.table_oid
        JOIN pg_catalog.pg_namespace AS table_namespace ON table_namespace.oid = table_relation.relnamespace
        JOIN pg_catalog.pg_attribute AS table_attribute
          ON table_attribute.attrelid = sequence_dependency.table_oid
         AND table_attribute.attnum = sequence_dependency.column_number
       WHERE table_relation.relkind IN ('r', 'p')
         AND table_namespace.nspname <> 'information_schema'
         AND table_namespace.nspname !~ '^pg_'
         AND table_attribute.attnum > 0
         AND NOT table_attribute.attisdropped
       ORDER BY table_namespace.nspname COLLATE "C",
                table_relation.relname COLLATE "C",
                table_attribute.attnum
    LOOP
      IF dependency_record.column_type_oid NOT IN (20, 21, 23) THEN
        RAISE EXCEPTION 'TQ_BACKUP_SEQUENCE_UNSAFE:DEPENDENT_COLUMN_TYPE_UNSUPPORTED' USING ERRCODE = 'P0001';
      END IF;
      IF dependency_record.column_type_oid = 21 THEN
        column_type_minimum := -32768;
        column_type_maximum := 32767;
      ELSIF dependency_record.column_type_oid = 23 THEN
        column_type_minimum := -2147483648;
        column_type_maximum := 2147483647;
      ELSIF dependency_record.column_type_oid = 20 THEN
        column_type_minimum := -9223372036854775808;
        column_type_maximum := 9223372036854775807;
      END IF;
      IF dependent_type_minimum IS NULL OR column_type_minimum > dependent_type_minimum THEN
        dependent_type_minimum := column_type_minimum;
      END IF;
      IF dependent_type_maximum IS NULL OR column_type_maximum < dependent_type_maximum THEN
        dependent_type_maximum := column_type_maximum;
      END IF;

      EXECUTE pg_catalog.format(
        'SELECT max(%I)::numeric, min(%I)::numeric FROM %I.%I',
        dependency_record.column_name,
        dependency_record.column_name,
        dependency_record.table_schema,
        dependency_record.table_name
      ) INTO dependency_maximum, dependency_minimum;

      dependent_column_count := dependent_column_count + 1;
      IF dependency_maximum IS NOT NULL AND
         (greatest_dependent_value IS NULL OR dependency_maximum > greatest_dependent_value) THEN
        greatest_dependent_value := dependency_maximum;
      END IF;
      IF dependency_minimum IS NOT NULL AND
         (least_dependent_value IS NULL OR dependency_minimum < least_dependent_value) THEN
        least_dependent_value := dependency_minimum;
      END IF;
    END LOOP;

    IF dependent_column_count = 0 THEN
      RAISE EXCEPTION 'TQ_BACKUP_SEQUENCE_UNSAFE:SEQUENCE_HAS_NO_DEPENDENT_INTEGER_COLUMN' USING ERRCODE = 'P0001';
    END IF;

    sequence_next_value := CASE
      WHEN sequence_is_called THEN sequence_last_value + sequence_record.increment_by
      ELSE sequence_last_value
    END;

    IF sequence_next_value < dependent_type_minimum OR sequence_next_value > dependent_type_maximum THEN
      RAISE EXCEPTION 'TQ_BACKUP_SEQUENCE_UNSAFE:SEQUENCE_NEXT_VALUE_OUTSIDE_DEPENDENT_COLUMN_RANGE' USING ERRCODE = 'P0001';
    END IF;

    IF sequence_record.increment_by > 0 THEN
      IF sequence_next_value > sequence_record.maximum_value OR
         sequence_next_value < sequence_record.minimum_value THEN
        RAISE EXCEPTION 'TQ_BACKUP_SEQUENCE_UNSAFE:SEQUENCE_NEXT_VALUE_OUT_OF_RANGE' USING ERRCODE = 'P0001';
      END IF;
      IF greatest_dependent_value IS NOT NULL AND sequence_next_value <= greatest_dependent_value THEN
        RAISE EXCEPTION 'TQ_BACKUP_SEQUENCE_UNSAFE:SEQUENCE_NEXT_VALUE_NOT_ABOVE_RESTORED_DATA' USING ERRCODE = 'P0001';
      END IF;
    ELSE
      IF sequence_next_value < sequence_record.minimum_value OR
         sequence_next_value > sequence_record.maximum_value THEN
        RAISE EXCEPTION 'TQ_BACKUP_SEQUENCE_UNSAFE:SEQUENCE_NEXT_VALUE_OUT_OF_RANGE' USING ERRCODE = 'P0001';
      END IF;
      IF least_dependent_value IS NOT NULL AND sequence_next_value >= least_dependent_value THEN
        RAISE EXCEPTION 'TQ_BACKUP_SEQUENCE_UNSAFE:SEQUENCE_NEXT_VALUE_NOT_BELOW_RESTORED_DATA' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    sequence_count := sequence_count + 1;
    audit_payload := audit_payload || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'sequenceSchema', sequence_record.sequence_schema,
      'sequenceName', sequence_record.sequence_name,
      'increment', sequence_record.increment_by,
      'minimum', sequence_record.minimum_value,
      'maximum', sequence_record.maximum_value,
      'lastValue', sequence_last_value,
      'isCalled', sequence_is_called,
      'nextValue', sequence_next_value,
      'dependentColumnCount', dependent_column_count,
      'greatestDependentValue', greatest_dependent_value,
      'leastDependentValue', least_dependent_value
    ));
  END LOOP;

  PERFORM pg_catalog.set_config('tq.backup_sequence_count', sequence_count::text, true);
  PERFORM pg_catalog.set_config(
    'tq.backup_sequence_audit_sha256',
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(audit_payload::text, 'UTF8')), 'hex'),
    true
  );
END
$tq_sequence_safety$;

SELECT 'BACKUP_SEQUENCE_SAFETY=PASS|'
       || pg_catalog.current_setting('tq.backup_sequence_count') || '|'
       || pg_catalog.current_setting('tq.backup_sequence_audit_sha256');

ROLLBACK;
