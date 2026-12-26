import { drainTasks as defaultDrainTasks } from './task-registry.js';

export async function shutdownServer({
  wss,
  activeTasks,
  drain = defaultDrainTasks,
  logger,
  exit,
  taskGraceMs = 5000,
  forcedDrainMs = 1000,
  closeGraceMs = 1000,
}) {
  const serverClosed = new Promise((resolve) => wss.close(resolve));

  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.close(1001, 'Server shutting down');
    }
  }

  const drained = await drain(activeTasks, taskGraceMs);

  if (!drained) {
    logger.warn('Shutdown grace period expired; terminating remaining WebSocket clients.', {
      active_tasks: activeTasks.size,
    });

    for (const client of wss.clients) {
      client.terminate();
    }

    await drain(activeTasks, forcedDrainMs);
  }

  let closeTimer;
  const closeTimeout = new Promise((resolve) => {
    closeTimer = setTimeout(resolve, closeGraceMs);
  });

  await Promise.race([serverClosed, closeTimeout]);
  clearTimeout(closeTimer);

  logger.info('Server shutdown sequence completed.', {
    remaining_tasks: activeTasks.size,
  });

  exit(0);
}
