import type { AgyRpc } from '../src/transport.ts';

export function mockRpc(
  handler: (
    method: string,
    params: Record<string, unknown>,
    emit: (frame: Record<string, unknown> | null) => void,
    options?: Parameters<AgyRpc['request']>[2],
  ) => unknown | Promise<unknown>,
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const responses: Array<{ id: string | number; result: unknown }> = [];
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();
  const emit = (frame: Record<string, unknown> | null) => {
    for (const listener of [...observers]) listener(frame);
  };
  const rpc: AgyRpc = {
    supportsFork: true,
    async request(method, params = {}, options) {
      calls.push({ method, params });
      return handler(method, params, emit, options);
    },
    notify(method, params = {}) {
      notifications.push({ method, params });
    },
    respond(id, result) {
      responses.push({ id, result });
    },
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };
  return { rpc, calls, notifications, responses, emit };
}
