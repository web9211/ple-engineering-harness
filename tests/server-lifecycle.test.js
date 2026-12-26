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
