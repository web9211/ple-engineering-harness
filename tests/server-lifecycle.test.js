import test from 'node:test';
import assert from 'node:assert/strict';
import { trackTask, drainTasks } from '../src/server/task-registry.js';

test('tracked tasks remain active until their promises settle', async () => {
  const activeTasks = new Set();
  let resolveTask;

  const task = new Promise((resolve) => {
    resolveTask = resolve;
  });

  trackTask(activeTasks, task);

  assert.equal(activeTasks.size, 1);

  resolveTask();
  await task;
  await Promise.resolve();

  assert.equal(activeTasks.size, 0);
});

test('drainTasks waits for active tasks to finish', async () => {
  const activeTasks = new Set();
  let resolveTask;

  const task = new Promise((resolve) => {
    resolveTask = resolve;
  });

  trackTask(activeTasks, task);

  const draining = drainTasks(activeTasks, 1000);
  resolveTask();

  assert.equal(await draining, true);
  assert.equal(activeTasks.size, 0);
});

test('drainTasks reports when its grace period expires', async () => {
  const activeTasks = new Set();
  const task = new Promise(() => {});

  trackTask(activeTasks, task);

  assert.equal(await drainTasks(activeTasks, 10), false);
  assert.equal(activeTasks.size, 1);
});

import { shutdownServer } from '../src/server/shutdown.js';

function createShutdownFixture() {
  const events = [];
  const client = {
    readyState: 1,
    close(code, reason) {
      events.push(`close:${code}:${reason}`);
      this.readyState = 3;
    },
    terminate() {
      events.push('terminate');
      this.readyState = 3;
    },
  };

  const wss = {
    clients: new Set([client]),
    close(callback) {
      events.push('server-close');
      queueMicrotask(callback);
    },
  };

  const logger = {
    info(message) { events.push(`info:${message}`); },
    warn(message) { events.push(`warn:${message}`); },
  };

  return { events, client, wss, logger };
}

test('shutdown closes clients and exits after active tasks drain', async () => {
  const fixture = createShutdownFixture();
  const activeTasks = new Set([Promise.resolve()]);
  let exitCode;

  await shutdownServer({
    ...fixture,
    activeTasks,
    drain: async () => {
      fixture.events.push('drain');
      return true;
    },
    exit: (code) => { exitCode = code; },
    taskGraceMs: 50,
    closeGraceMs: 50,
  });

  assert.ok(fixture.events.includes('server-close'));
  assert.ok(fixture.events.some((event) => event.startsWith('close:1001:')));
  assert.ok(fixture.events.includes('drain'));
  assert.ok(!fixture.events.includes('terminate'));
  assert.equal(exitCode, 0);
});

test('shutdown terminates clients when the task grace period expires', async () => {
  const fixture = createShutdownFixture();
  const activeTasks = new Set([new Promise(() => {})]);
  const drainResults = [false, true];
  let exitCode;

  await shutdownServer({
    ...fixture,
    activeTasks,
    drain: async () => drainResults.shift(),
    exit: (code) => { exitCode = code; },
    taskGraceMs: 10,
    forcedDrainMs: 10,
    closeGraceMs: 50,
  });

  assert.ok(fixture.events.includes('terminate'));
  assert.ok(fixture.events.some((event) => event.startsWith('warn:')));
  assert.equal(exitCode, 0);
});

test('shutdown exits when the WebSocket server close callback never fires', {
  timeout: 1000,
}, async () => {
  const fixture = createShutdownFixture();
  fixture.wss.close = () => {
    fixture.events.push('server-close-stalled');
  };

  let exitCode;

  await shutdownServer({
    ...fixture,
    activeTasks: new Set(),
    drain: async () => true,
    exit: (code) => { exitCode = code; },
    closeGraceMs: 10,
  });

  assert.ok(fixture.events.includes('server-close-stalled'));
  assert.equal(exitCode, 0);
});
