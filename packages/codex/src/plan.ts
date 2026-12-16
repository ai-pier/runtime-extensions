export type PlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function normalizePlanStatus(raw: unknown): PlanStepStatus {
  const token =
    typeof raw === 'string'
      ? raw
          .trim()
          .replace(/([a-z])([A-Z])/g, '$1_$2')
          .toLowerCase()
          .replace(/[\s-]+/g, '_')
      : '';
  switch (token) {
    case 'in_progress':
    case 'inprogress':
    case 'running':
    case 'active':
    case 'working':
      return 'in_progress';
    case 'completed':
    case 'complete':
    case 'done':
    case 'finished':
    case 'success':
      return 'completed';
    case 'skipped':
    case 'skip':
      return 'skipped';
    case 'failed':
    case 'fail':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
    case 'aborted':
      return 'cancelled';
    case 'pending':
    case 'todo':
    case 'not_started':
    case 'queued':
    default:
      return 'pending';
  }
}

export function isUpdatePlanTool(tool: unknown): boolean {
  const name = str(tool).trim();
  if (!name) return false;
  const tail = name.split('.').at(-1) ?? '';
  return tail === 'update_plan' || tail.endsWith(':update_plan');
}

export function planSteps(value: unknown): PlanStep[] | undefined {
  const plan = Array.isArray(value) ? value : object(value).plan;
  if (!Array.isArray(plan)) return undefined;
  const steps = plan.flatMap((raw) => {
    const v = object(raw);
    const text = (str(v.step) || str(v.text) || str(v.content) || str(v.title)).trim();
    if (!text) return [];
    return [{ text, status: normalizePlanStatus(v.status) }];
  });
  return steps.length ? steps : undefined;
}

export function planExplanation(value: unknown): string {
  return str(object(value).explanation).trim();
}

export function planFingerprint(steps: readonly PlanStep[], explanation?: string): string {
  return JSON.stringify([explanation?.trim() ?? '', steps]);
}
