// `continues` orders attempts in the transcript; it is not a dependency edge.
// Context dependencies are snapshots of the exact result attempts used by a turn.
export function annotateTurns(turns) {
  const byId = new Map(turns.map(t => [t.id, t]));
  const roots = new Map(), snapshots = new Map(), latest = new Map();
  const rootOf = (id) => {
    if (roots.has(id)) return roots.get(id);
    const seen = new Set(); let next = id;
    while (byId.has(next) && !seen.has(next)) {
      seen.add(next);
      const parent = byId.get(next).retryOf || byId.get(next).recoveryOf;
      if (!parent || !byId.has(parent)) break;
      if (byId.get(next).goal != null && byId.get(parent).goal != null && byId.get(next).goal !== byId.get(parent).goal) break;
      next = parent;
    }
    roots.set(id, next); return next;
  };
  for (const turn of turns) {
    const root = rootOf(turn.id), candidate = turn.retryOf || turn.recoveryOf;
    const parent = candidate && rootOf(candidate) === root ? candidate : null;
    const sources = Array.isArray(turn.contextSources) ? turn.contextSources
      : parent && snapshots.has(parent) ? snapshots.get(parent) : [...latest.values()].map(t => t.id).slice(turn.contextMode === 'recent' ? -(turn.historyTurns || 12) : 0);
    snapshots.set(turn.id, [...new Set(sources)].filter(id => snapshots.has(id) && rootOf(id) !== root));
    // A failed/in-progress retry has no replacement result for downstream turns.
    if (!latest.has(root) || ['done', 'partial'].includes(turn.status)) { latest.delete(root); latest.set(root, turn); }
  }
  const warnings = new Map();
  const outdated = (id, visiting = new Set()) => {
    if (warnings.has(id)) return warnings.get(id);
    if (visiting.has(id)) return [];
    const seen = new Set(visiting).add(id), causes = new Map();
    for (const sourceId of snapshots.get(id) || []) {
      const replacement = latest.get(rootOf(sourceId));
      if (replacement && replacement.id !== sourceId) causes.set(sourceId, { sourceId, latestId: replacement.id });
      for (const cause of outdated(sourceId, seen)) {
        if (!causes.has(cause.sourceId)) causes.set(cause.sourceId, { ...cause, viaId: sourceId });
      }
    }
    const result = [...causes.values()]; warnings.set(id, result); return result;
  };
  return turns.map(t => ({ ...t, logicalTurnId: rootOf(t.id), latestAttemptId: latest.get(rootOf(t.id))?.id || t.id,
    contextSources: snapshots.get(t.id), outOfDate: outdated(t.id).length > 0, outdatedSources: outdated(t.id) }));
}

// Retain one usable result per question, ordered by when that attempt occurred.
export function latestTurnResults(turns) {
  const selected = new Set(turns.map(t => t.latestAttemptId));
  return turns.filter(t => selected.has(t.id));
}

export function retryContextSources(turns, id) {
  const byId = new Map(turns.map(t => [t.id, t]));
  return [...new Set((byId.get(id)?.contextSources || []).map(sourceId => byId.get(sourceId)?.latestAttemptId || sourceId))];
}
