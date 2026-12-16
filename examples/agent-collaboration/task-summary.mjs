export function summarizeTasks(tasks) {
  if (!Array.isArray(tasks)) {
    throw new TypeError('summarizeTasks expects tasks to be an array.');
  }

  const summary = {
    total: tasks.length,
    done: 0,
    running: 0,
    pending: 0,
    failed: 0,
    unknown: 0,
  };

  for (const task of tasks) {
    const status = task !== null && typeof task === 'object'
      ? task.status
      : undefined;

    switch (status) {
      case 'done':
      case 'running':
      case 'pending':
      case 'failed':
        summary[status] += 1;
        break;
      default:
        summary.unknown += 1;
    }
  }

  return summary;
}
