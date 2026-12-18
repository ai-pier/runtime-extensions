-- Public zai-org/ZCode 3.14.3 schema (Apache-2.0).
-- Source: https://github.com/zai-org/ZCode/blob/29628c9acdb81b703bbd4080c207a0e7ce5e276e/apps/zcode-cli/packages/adapters/src/storage/session-store/migrations.ts
-- table dwf_actor
CREATE TABLE dwf_actor (
        id integer primary key autoincrement,
        run_id text not null references dwf_run(id) on delete cascade,
        site_id text not null,
        ordinal integer not null,
        name text,
        persona_json text,
        resolved_model text,
        session_id text,
        time_created integer not null,
        time_updated integer not null,
        unique(run_id, site_id, ordinal)
      );

-- table dwf_event
CREATE TABLE dwf_event (
        id integer primary key autoincrement,
        run_id text not null references dwf_run(id) on delete cascade,
        sequence integer not null,
        type text not null,
        payload_json text not null,
        time_created integer not null,
        unique(run_id, sequence)
      );

-- table dwf_node
CREATE TABLE dwf_node (
        id integer primary key autoincrement,
        run_id text not null references dwf_run(id) on delete cascade,
        site_id text not null,
        ordinal integer not null,
        kind text not null check(kind in ('ask', 'world-read', 'world-run', 'report', 'artifact')),
        actor_site_id text,
        actor_ordinal integer,
        actor_seq integer,
        input_hash text not null,
        input_json text,
        status text not null check(status in ('running', 'completed', 'failed')),
        result_json text,
        error_json text,
        stats_json text,
        message_boundary integer,
        artifact_id text,
        time_created integer not null,
        time_updated integer not null,
        unique(run_id, site_id, ordinal)
      );

-- table dwf_run
CREATE TABLE dwf_run (
        id text primary key,
        parent_session_id text,
        cwd text,
        name text,
        script_text text,
        script_hash text,
        args_json text,
        tool_call_id text,
        resumed_from text,
        caps_max_concurrency integer not null,
        spent_tokens integer not null default 0,
        status text not null check(status in (
          'pending',
          'running',
          'completed',
          'failed',
          'cancelled'
        )),
        result_json text,
        failure_json text,
        time_created integer not null,
        time_updated integer not null
      );

-- table input_history
CREATE TABLE input_history (
        id text primary key,
        project_id text not null,
        session_id text,
        text text not null,
        kind text not null,
        time_created integer not null
      , attachments text);

-- table local_setting
CREATE TABLE local_setting (
        scope text not null,
        scope_id text not null,
        namespace text not null,
        key text not null,
        value text not null,
        schema_version integer not null,
        time_created integer not null,
        time_updated integer not null,
        primary key(scope, scope_id, namespace, key)
      );

-- table message
CREATE TABLE message (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      , sequence integer);

-- table model_usage
CREATE TABLE model_usage (
        id text primary key,
        logical_request_id text not null,
        attempt_index integer not null default 0,
        session_id text not null references session(id) on delete cascade,
        turn_id text,
        trace_id text,
        span_id text,
        assistant_message_id text,
        parent_user_message_id text,
        query_source text not null,
        provider_id text not null,
        model_id text not null,
        variant text,
        agent text,
        mode text,
        task_type text,
        status text not null check(status in ('running', 'completed', 'error', 'cancelled')),
        started_at integer not null,
        first_token_at integer,
        completed_at integer,
        duration_ms integer,
        time_to_first_token_ms integer,
        finish_reason text,
        tool_call_count integer not null default 0,
        input_tokens integer not null default 0,
        output_tokens integer not null default 0,
        reasoning_tokens integer not null default 0,
        cache_creation_input_tokens integer not null default 0,
        cache_read_input_tokens integer not null default 0,
        provider_total_tokens integer,
        computed_total_tokens integer not null default 0,
        retry_count integer not null default 0,
        retryable integer not null default 0 check(retryable in (0, 1)),
        cancelled_by_user integer not null default 0 check(cancelled_by_user in (0, 1)),
        context_exceeded integer not null default 0 check(context_exceeded in (0, 1)),
        error_type text,
        error_code text,
        error_message text,
        raw_usage_json text,
        provider_metadata_json text
      );

-- table part
CREATE TABLE part (
        id text primary key,
        message_id text not null references message(id) on delete cascade,
        session_id text not null,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      , sequence integer);

-- table permission
CREATE TABLE permission (
        project_id text primary key,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      );

-- table schema_migration
CREATE TABLE schema_migration(id TEXT PRIMARY KEY,checksum TEXT NOT NULL,app_version TEXT,time_applied INTEGER NOT NULL);

-- table session
CREATE TABLE session (
        id text primary key,
        project_id text not null,
        workspace_id text,
        parent_id text,
        slug text not null,
        directory text not null,
        path text,
        title text not null,
        version text not null,
        share_url text,
        summary_additions integer,
        summary_deletions integer,
        summary_files integer,
        summary_diffs text,
        revert text,
        permission text,
        time_created integer not null,
        time_updated integer not null,
        time_compacting integer,
        time_archived integer
      , task_type text not null default 'interactive', title_source text not null default 'first_input'
        check(title_source in ('default', 'first_input', 'generated', 'custom')), title_message_id text, time_title_updated integer, trace_id text);

-- table session_entry
CREATE TABLE session_entry (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        type text not null,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      );

-- table session_input
CREATE TABLE session_input (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        kind text not null,
        delivery text not null check(delivery in ('startNow', 'guide', 'queue')),
        payload text not null,
        admitted_sequence integer not null,
        promoted_sequence integer,
        promoted_message_id text,
        status text not null check(status in ('admitted', 'promoted', 'cancelled', 'discarded', 'failed')),
        status_reason text,
        time_created integer not null,
        time_updated integer not null
      );

-- table session_target
CREATE TABLE "session_target" (
        session_id text primary key references session(id) on delete cascade,
        target_id text not null,
        objective text not null,
        status text not null check(status in ('active', 'paused', 'budget_limited', 'complete')),
        token_budget integer,
        tokens_used integer not null default 0,
        time_used_seconds integer not null default 0,
        time_created integer not null,
        time_updated integer not null
      , summary_title text, active_input_id text, active_run_started_at integer, active_run_last_seen_at integer);

-- table session_task_link
CREATE TABLE session_task_link (
        id text primary key,
        root_workflow_run_id text references workflow_run(id) on delete cascade,
        parent_link_id text references session_task_link(id) on delete cascade,
        activity_id text references workflow_activity(id) on delete set null,
        parent_session_id text references session(id) on delete set null,
        child_session_id text not null references session(id) on delete cascade,
        role text not null,
        depth integer not null default 0,
        path text not null,
        phase text,
        label text,
        agent_type text,
        model text,
        status text not null,
        time_created integer not null,
        time_updated integer not null,
        unique(child_session_id)
      );

-- sqlite_sequence is created automatically by AUTOINCREMENT.

-- table todo
CREATE TABLE todo (
        session_id text not null references session(id) on delete cascade,
        content text not null,
        status text not null,
        priority text not null,
        position integer not null,
        time_created integer not null,
        time_updated integer not null,
        primary key(session_id, position)
      );

-- table tool_usage
CREATE TABLE tool_usage (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        turn_id text,
        trace_id text,
        tool_call_id text not null,
        tool_name text not null,
        side_effect_scope text,
        read_only integer check(read_only in (0, 1)),
        destructive integer check(destructive in (0, 1)),
        approval_status text,
        status text not null check(status in ('running', 'completed', 'error', 'cancelled')),
        started_at integer not null,
        first_output_at integer,
        completed_at integer,
        duration_ms integer,
        time_to_first_output_ms integer,
        exit_code integer,
        output_bytes integer not null default 0,
        stdout_bytes integer not null default 0,
        stderr_bytes integer not null default 0,
        truncated integer not null default 0 check(truncated in (0, 1)),
        retry_count integer not null default 0,
        retryable integer not null default 0 check(retryable in (0, 1)),
        cancelled_by_user integer not null default 0 check(cancelled_by_user in (0, 1)),
        error_type text,
        error_code text,
        error_message text
      );

-- table turn_usage
CREATE TABLE turn_usage (
        session_id text not null references session(id) on delete cascade,
        turn_id text not null,
        trace_id text,
        user_message_id text,
        status text not null check(status in ('running', 'completed', 'error', 'cancelled')),
        started_at integer not null,
        first_model_start_at integer,
        first_token_at integer,
        completed_at integer,
        duration_ms integer,
        time_to_first_token_ms integer,
        model_request_count integer not null default 0,
        model_retry_count integer not null default 0,
        tool_call_count integer not null default 0,
        tool_error_count integer not null default 0,
        input_tokens integer not null default 0,
        output_tokens integer not null default 0,
        reasoning_tokens integer not null default 0,
        cache_creation_input_tokens integer not null default 0,
        cache_read_input_tokens integer not null default 0,
        computed_total_tokens integer not null default 0,
        retryable integer not null default 0 check(retryable in (0, 1)),
        cancelled_by_user integer not null default 0 check(cancelled_by_user in (0, 1)),
        context_exceeded integer not null default 0 check(context_exceeded in (0, 1)),
        error_type text,
        error_code text,
        primary key(session_id, turn_id)
      );

-- table workflow_activity
CREATE TABLE workflow_activity (
        id text primary key,
        run_id text not null references workflow_run(id) on delete cascade,
        parent_activity_id text,
        call_index integer not null,
        call_path text not null,
        attempt integer not null default 1,
        type text not null,
        phase text,
        label text,
        input_hash text not null,
        prompt text,
        opts_json text,
        status text not null check(status in (
          'queued',
          'running',
          'completed',
          'failed',
          'skipped',
          'cancelled',
          'cached',
          'lost'
        )),
        child_session_id text references session(id) on delete set null,
        result_json text,
        error_json text,
        time_created integer not null,
        time_started integer,
        time_updated integer not null,
        time_completed integer,
        unique(run_id, call_path, attempt)
      );

-- table workflow_definition
CREATE TABLE workflow_definition (
        id text primary key,
        name text not null,
        source text not null check(source in ('builtin', 'user')),
        trusted integer not null default 0 check(trusted in (0, 1)),
        enabled integer not null default 1 check(enabled in (0, 1)),
        script_path text,
        script_hash text not null,
        meta_json text not null,
        time_created integer not null,
        time_updated integer not null
      , scope text not null default 'explicit'
        check(scope in ('builtin', 'explicit', 'project', 'user')));

-- table workflow_event
CREATE TABLE workflow_event (
        id text primary key,
        run_id text not null references workflow_run(id) on delete cascade,
        sequence integer not null,
        type text not null,
        phase text,
        activity_id text references workflow_activity(id) on delete set null,
        payload_json text,
        time_created integer not null,
        unique(run_id, sequence)
      );

-- table workflow_run
CREATE TABLE workflow_run (
        id text primary key,
        definition_id text,
        name text not null,
        kind text not null default 'script',
        parent_session_id text references session(id) on delete set null,
        cwd text not null,
        script_path text,
        script_hash text not null,
        args_json text,
        args_hash text,
        status text not null check(status in (
          'pending',
          'running',
          'paused',
          'completed',
          'failed',
          'cancelled'
        )),
        current_phase text,
        budget_total integer,
        budget_spent integer not null default 0,
        stats_json text,
        failure_json text,
        time_created integer not null,
        time_started integer,
        time_updated integer not null,
        time_completed integer
      );

-- index dwf_actor_run_idx
CREATE INDEX dwf_actor_run_idx on dwf_actor(run_id);

-- index dwf_event_artifact_idx
CREATE INDEX dwf_event_artifact_idx
        on dwf_event(run_id, json_extract(payload_json, '$.artifactId'), sequence);

-- index dwf_node_artifact_idx
CREATE INDEX dwf_node_artifact_idx on dwf_node(run_id, artifact_id);

-- index dwf_node_run_idx
CREATE INDEX dwf_node_run_idx on dwf_node(run_id);

-- index dwf_run_cwd_idx
CREATE INDEX dwf_run_cwd_idx on dwf_run(cwd, time_updated);

-- index input_history_project_time_idx
CREATE INDEX input_history_project_time_idx
        on input_history(project_id, time_created desc, id desc);

-- index input_history_time_idx
CREATE INDEX input_history_time_idx
        on input_history(time_created desc, id desc);

-- index local_setting_namespace_key_idx
CREATE INDEX local_setting_namespace_key_idx
        on local_setting(namespace, key);

-- index local_setting_scope_idx
CREATE INDEX local_setting_scope_idx
        on local_setting(scope, scope_id);

-- index message_session_sequence_idx
CREATE INDEX message_session_sequence_idx
        on message(session_id, sequence, time_created, id);

-- index message_session_time_created_id_idx
CREATE INDEX message_session_time_created_id_idx
        on message(session_id, time_created, id);

-- index model_usage_query_source_idx
CREATE INDEX model_usage_query_source_idx
        on model_usage(query_source);

-- index model_usage_session_turn_idx
CREATE INDEX model_usage_session_turn_idx
        on model_usage(session_id, turn_id);

-- index model_usage_started_model_idx
CREATE INDEX model_usage_started_model_idx
        on model_usage(started_at, provider_id, model_id);

-- index model_usage_trace_idx
CREATE INDEX model_usage_trace_idx
        on model_usage(trace_id);

-- index part_message_id_id_idx
CREATE INDEX part_message_id_id_idx on part(message_id, id);

-- index part_message_sequence_idx
CREATE INDEX part_message_sequence_idx
        on part(message_id, sequence, time_created, id);

-- index part_session_idx
CREATE INDEX part_session_idx on part(session_id);

-- index part_session_message_sequence_idx
CREATE INDEX part_session_message_sequence_idx
        on part(session_id, message_id, sequence);

-- index session_entry_session_idx
CREATE INDEX session_entry_session_idx on session_entry(session_id);

-- index session_entry_session_type_idx
CREATE INDEX session_entry_session_type_idx on session_entry(session_id, type);

-- index session_entry_time_created_idx
CREATE INDEX session_entry_time_created_idx on session_entry(time_created);

-- index session_input_session_admitted_idx
CREATE INDEX session_input_session_admitted_idx
        on session_input(session_id, admitted_sequence);

-- index session_input_session_status_idx
CREATE INDEX session_input_session_status_idx
        on session_input(session_id, status);

-- index session_parent_idx
CREATE INDEX session_parent_idx on session(parent_id);

-- index session_project_idx
CREATE INDEX session_project_idx on session(project_id);

-- index session_task_link_activity_idx
CREATE INDEX session_task_link_activity_idx
        on session_task_link(activity_id);

-- index session_task_link_parent_idx
CREATE INDEX session_task_link_parent_idx
        on session_task_link(parent_link_id);

-- index session_task_link_root_workflow_idx
CREATE INDEX session_task_link_root_workflow_idx
        on session_task_link(root_workflow_run_id, depth, path);

-- index session_task_type_idx
CREATE INDEX session_task_type_idx on session(task_type);

-- index session_trace_idx
CREATE INDEX session_trace_idx on session(trace_id);

-- index session_workspace_idx
CREATE INDEX session_workspace_idx on session(workspace_id);

-- index todo_session_idx
CREATE INDEX todo_session_idx on todo(session_id);

-- index tool_usage_session_tool_call_idx
CREATE UNIQUE INDEX tool_usage_session_tool_call_idx
        on tool_usage(session_id, tool_call_id);

-- index tool_usage_session_turn_idx
CREATE INDEX tool_usage_session_turn_idx
        on tool_usage(session_id, turn_id);

-- index tool_usage_started_tool_idx
CREATE INDEX tool_usage_started_tool_idx
        on tool_usage(started_at, tool_name);

-- index turn_usage_started_idx
CREATE INDEX turn_usage_started_idx
        on turn_usage(started_at);

-- index workflow_activity_child_session_idx
CREATE INDEX workflow_activity_child_session_idx
        on workflow_activity(child_session_id);

-- index workflow_activity_run_status_idx
CREATE INDEX workflow_activity_run_status_idx
        on workflow_activity(run_id, status, call_index);

-- index workflow_definition_source_idx
CREATE INDEX workflow_definition_source_idx
        on workflow_definition(source, enabled);

-- index workflow_event_run_sequence_idx
CREATE INDEX workflow_event_run_sequence_idx
        on workflow_event(run_id, sequence);

-- index workflow_run_cwd_status_idx
CREATE INDEX workflow_run_cwd_status_idx
        on workflow_run(cwd, status, time_updated desc);

-- index workflow_run_definition_idx
CREATE INDEX workflow_run_definition_idx
        on workflow_run(definition_id);

-- index workflow_run_parent_session_idx
CREATE INDEX workflow_run_parent_session_idx
        on workflow_run(parent_session_id);

-- trigger message_sequence_autofill
CREATE TRIGGER message_sequence_autofill
      after insert on message
      when new.sequence is null
      begin
        update message
        set sequence = (
          select coalesce(max(sequence), -1) + 1
          from message
          where session_id = new.session_id
        )
        where id = new.id;
      end;

-- trigger part_sequence_autofill
CREATE TRIGGER part_sequence_autofill
      after insert on part
      when new.sequence is null
      begin
        update part
        set sequence = (
          select coalesce(max(sequence), -1) + 1
          from part
          where message_id = new.message_id
        )
        where id = new.id;
      end;


-- Synthetic ledger data using the official public migration IDs; hashes are not product evidence.
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0001_base_session_store', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0002_local_setting', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0003_backfill_permission_local_setting', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0004_session_target', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0005_session_target_accounting', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0006_input_history_attachments', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0007_workflow_script_runtime', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0008_workflow_definition_scope', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0009_session_title_metadata', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0010_usage_observability', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0011_session_target_summary_title', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0012_session_trace_id', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0013_session_target_active_run_accounting', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0014_message_part_sequence', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0015_message_part_sequence_backfill_and_guard', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0016_session_input_ledger', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0017_session_input_start_now_delivery', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0018_session_input_failed_status', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0019_dwf_journal', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0020_provider_model_selection', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0021_official_glm_selection', 'synthetic-fixture-checksum', NULL, 1);
INSERT INTO schema_migration(id, checksum, app_version, time_applied) VALUES ('0022_backfilled_session_reasoning', 'synthetic-fixture-checksum', NULL, 1);
