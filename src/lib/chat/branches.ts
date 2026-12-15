type MessageNode = { id: string; parentId: string | null; createdAt: number };

/** Build once for the transcript. Rendering each row and following a branch use parent lookups. */
export function indexMessageBranches(rows: Iterable<MessageNode>) {
  const children = new Map<string | null, MessageNode[]>();
  for (const row of rows) {
    const siblings = children.get(row.parentId);
    if (siblings) siblings.push(row);
    else children.set(row.parentId, [row]);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a.createdAt - b.createdAt);
  return {
    siblings(parentId: string | null): readonly MessageNode[] {
      return children.get(parentId) ?? [];
    },
    latestLeaf(id: string): string {
      let child = children.get(id)?.at(-1);
      while (child) {
        id = child.id;
        child = children.get(id)?.at(-1);
      }
      return id;
    },
  };
}
