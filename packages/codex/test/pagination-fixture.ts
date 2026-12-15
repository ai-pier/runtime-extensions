/** Model the native paginated API from a test thread without changing its facts. */
export function paginatedFixture(
  method: string,
  params: Record<string, unknown>,
  thread: { turns?: { id: string; items: unknown[] }[] },
) {
  const turns = thread.turns ?? [];
  if (method === 'thread/turns/list') {
    const ordered = params.sortDirection === 'desc' ? [...turns].reverse() : turns;
    const start =
      params.cursor === undefined ? 0 : ordered.findIndex(({ id }) => id === params.cursor);
    const end = start + (Number(params.limit) || 100);
    const data = ordered
      .slice(start, end)
      .map((turn) =>
        params.itemsView === 'full'
          ? { ...turn, itemsView: 'full' }
          : { ...turn, items: [], itemsView: 'notLoaded' },
      );
    return { data, nextCursor: ordered[end]?.id ?? null };
  }
  if (method === 'thread/items/list') {
    const turn = turns.find((value) => value.id === params.turnId);
    return {
      data: (turn?.items ?? []).map((item) => ({ turnId: turn!.id, item })),
      nextCursor: null,
    };
  }
}
