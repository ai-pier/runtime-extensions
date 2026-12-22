import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createClaudeWaitScanner,
  scanClaudeWaits,
  type ClaudeWaitRow,
} from '../src/wait-tracker.ts';

const at = '2026-12-18T10:00:00.000Z';
const later = '2026-12-18T10:01:00.000Z';

test('run_id isolates stale notifications, out-of-order starts, late events, and scanner clones', () => {
  const rows: ClaudeWaitRow[] = [
    {
      type: 'system',
      subtype: 'task_started',
      timestamp: at,
      task_id: 'worker-7',
      run_id: 'run-1',
      task_type: 'local_agent',
      description: 'First attempt',
    },
    {
      type: 'system',
      subtype: 'task_started',
      timestamp: later,
      task_id: 'worker-7',
      run_id: 'run-2',
      task_type: 'local_agent',
      description: 'Second attempt',
    },
    // Delayed terminal notices from run-1 must not close run-2.
    {
      type: 'system',
      subtype: 'task_notification',
      timestamp: later,
      task_id: 'worker-7',
      run_id: 'run-1',
      status: 'completed',
    },
    {
      type: 'system',
      subtype: 'task_updated',
      timestamp: later,
      task_id: 'worker-7',
      run_id: 'run-1',
      patch: { status: 'stopped' },
    },
    {
      type: 'user',
      timestamp: later,
      origin: { kind: 'task-notification', runId: 'run-1' },
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<task-notification><task-id>worker-7</task-id><status>completed</status></task-notification>',
          },
        ],
      },
    },
  ];
  assert.equal(scanClaudeWaits(rows).length, 1);
  assert.equal(scanClaudeWaits(rows)[0]?.id, 'worker-7');

  // Matching run-2 notification closes the wait cleanly, and late run-1/run-2 events never resurrect it.
  const closedRows: ClaudeWaitRow[] = [
    ...rows,
    {
      type: 'system',
      subtype: 'task_notification',
      timestamp: later,
      task_id: 'worker-7',
      run_id: 'run-2',
      status: 'completed',
    },
    {
      type: 'system',
      subtype: 'task_started',
      timestamp: later,
      task_id: 'worker-7',
      run_id: 'run-1',
      task_type: 'local_agent',
      description: 'Late duplicate start',
    },
    {
      type: 'system',
      subtype: 'task_progress',
      timestamp: later,
      task_id: 'worker-7',
      run_id: 'run-2',
      description: 'Late progress',
    },
  ];
  assert.deepEqual(scanClaudeWaits(closedRows), []);

  // Out-of-order task_started(02) -> task_started(01) -> notification(01) keeps run 02 active,
  // and clone() deep-copies activeRunIds and terminatedRuns independently.
  const scanner = createClaudeWaitScanner();
  scanner.ingest({
    type: 'system',
    subtype: 'task_started',
    timestamp: later,
    task_id: 'worker-8',
    run_id: '02',
    task_type: 'local_agent',
    description: 'Run 02',
  });
  scanner.ingest({
    type: 'system',
    subtype: 'task_started',
    timestamp: at,
    task_id: 'worker-8',
    run_id: '01',
    task_type: 'local_agent',
    description: 'Run 01',
  });
  const cloned = scanner.clone();
  cloned.ingest({
    type: 'system',
    subtype: 'task_notification',
    timestamp: later,
    task_id: 'worker-8',
    run_id: '01',
    status: 'completed',
  });
  assert.equal(cloned.entries().length, 1);
  cloned.ingest({
    type: 'system',
    subtype: 'task_notification',
    timestamp: later,
    task_id: 'worker-8',
    run_id: '02',
    status: 'completed',
  });
  assert.equal(cloned.entries().length, 0);
  // Late progress on terminated run 01 in clone does not resurrect; original scanner stays intact.
  cloned.ingest({
    type: 'system',
    subtype: 'task_progress',
    timestamp: later,
    task_id: 'worker-8',
    run_id: '01',
    description: 'Late progress on 01',
  });
  assert.equal(cloned.entries().length, 0);
  assert.equal(scanner.entries().length, 1);
});
