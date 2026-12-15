'use strict';

// Modern app-server sends all three terminal outcomes through turn/completed.
// Legacy clients also consume flat, method-specific terminal notifications from older drivers.
function codexTurnEnd(method, params) {
  if (!['turn/completed', 'turn/failed', 'turn/cancelled'].includes(method) || !params) return;
  const turn = params.turn;
  const turnId = turn?.id ?? params.turnId;
  if (typeof turnId !== 'string' || !turnId) return;
  const native = turn?.status ?? params.status;
  let status;
  if (method === 'turn/failed' || native === 'failed') status = 'failed';
  else if (method === 'turn/cancelled' || ['interrupted', 'cancelled', 'canceled'].includes(native))
    status = 'interrupted';
  else if (native === 'completed' || (turn === undefined && native === undefined))
    status = 'completed';
  else status = 'unknown';
  return {
    turnId,
    status,
    message: turn?.error?.message ?? params.error?.message ?? params.message,
  };
}

function toolStatus(item) {
  const status = String(item.status || '').toLowerCase();
  if (['failed', 'error', 'declined'].includes(status) || item.success === false) return 'failed';
  if (['interrupted', 'canceled', 'cancelled', 'aborted'].includes(status)) return 'interrupted';
  if (['inprogress', 'running'].includes(status)) return 'running';
  const code = item.exitCode;
  if (typeof code === 'number' && Number.isInteger(code))
    return code === 0 ? 'completed' : 'failed';
  if (item.success === true || ['completed', 'success', 'succeeded', 'finished'].includes(status))
    return 'completed';
  return 'unknown';
}

// The item contract is shared by thread/read and item/{started,updated,completed}.
// Preserve complete native input/output; consumers own labels, redaction and presentation.
function codexToolItem(item, notificationItemId) {
  if (!item || (item.type !== 'commandExecution' && item.type !== 'fileChange')) return;
  const id = String(item.id || notificationItemId || '');
  const status = toolStatus(item);
  if (item.type === 'commandExecution')
    return {
      kind: 'command',
      id,
      name: 'exec_command',
      status,
      input: { command: item.command, cwd: item.cwd },
      output: item.aggregatedOutput ?? item.output,
      exitCode: item.exitCode,
    };
  return {
    kind: 'fileChange',
    id,
    name: 'apply_patch',
    status,
    input: { changes: item.changes },
    output: item.changes,
  };
}

exports.codexTurnEnd = codexTurnEnd;
exports.codexToolItem = codexToolItem;
