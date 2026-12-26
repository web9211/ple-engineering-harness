export function trackTask(activeTasks, taskPromise) {
  const tracked = Promise.resolve(taskPromise);
  activeTasks.add(tracked);

  tracked.then(
    () => activeTasks.delete(tracked),
    () => activeTasks.delete(tracked),
  );

  return tracked;
}

export async function drainTasks(activeTasks, timeoutMs = 5000) {
  const tasks = [...activeTasks];
  if (tasks.length === 0) return true;

  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });

  const drained = await Promise.race([
    Promise.allSettled(tasks).then(() => true),
    timeout,
  ]);

  clearTimeout(timer);
  return drained;
}
