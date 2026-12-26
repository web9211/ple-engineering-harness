import { WebSocketServer } from 'ws';
import { getConfig } from './src/config.js';
import { ProtocolSession, containsUnpairedSurrogates } from './src/protocol/session.js';
import { ModelClient } from './src/models/client.js';
import { McpBridge } from './src/mcp/client.js';
import { createBaseline, enforceWorkspaceGuard } from './src/workspace/snapshot.js';
import { discoverWorkspace } from './src/workspace/discovery.js';
import { AgentLoop } from './src/agent/loop.js';
import { runExitGate } from './src/verification/exit-gate.js';
import { log } from './src/utils/log.js';
import { trackTask, drainTasks } from './src/server/task-registry.js';

const config = getConfig();
const model = new ModelClient(config);

function safeJson(raw, isBinary = false) {
  if (isBinary) return null;
  try {
    const value = JSON.parse(raw.toString());
    if (containsUnpairedSurrogates(value)) return null;
    return value;
  } catch {
    return null;
  }
}

async function handleTask(ws, task) {
  const session = new ProtocolSession(ws, task);
  const startTime = Date.now();
  let baseline;
  let agent;
  try {
    if (task.type !== 'task' || task.protocol !== 1) {
      session.sendOneWay('error', { message: 'Unsupported PLE task message or protocol version.' });
      return;
    }
    if (typeof task.workdir !== 'string' || !task.workdir.trim() || typeof task.instruction !== 'string') {
      session.sendOneWay('error', { message: 'Task message is missing workdir or instruction.' });
      return;
    }
    if (!model.configured) throw new Error('No model configured.');

    session.log('PLE engineering harness started: workspace discovery and baseline protection.');
    baseline = await createBaseline(session);
    const discovery = await discoverWorkspace(session, baseline, config);
    const mcpBridge = new McpBridge(session);
    const mcpTools = await mcpBridge.initialize();
    session.log(`Discovered ${discovery.files.length} workspace files; ${mcpTools.length} task MCP tools available.`);

    agent = new AgentLoop({ model, session, config, discovery, baseline, mcpBridge });
    const run = await agent.start();
    session.latestSummary = run.latestSummary || session.latestSummary;

    if (session.cancelled) {
      session.finish(`TASK_CANCELLED (${session.cancelReason || 'cancelled'}). Best available state: ${session.latestSummary}. The five-pass exit gate was not completed.`);
      return;
    }

    const gate = await runExitGate({
      session,
      config,
      discovery,
      baseline,
      allowedEntries: agent.allowedEntries,
      model,
      agent,
    });
    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    const finalMessage = `${gate.finalMessage}\nAgent summary: ${agent.latestSummary}\nElapsed: ${elapsedSec}s.`;
    session.latestSummary = finalMessage;
    session.finish(finalMessage);
  } catch (error) {
    if (session.closed || session.cancelled) return;
    log.error('Task handler failed', { error_type: error?.name || 'Error' });
    session.log('Harness stopped after an internal error; task details were not written to the run log.');
    if (baseline) {
      try {
        const guard = await enforceWorkspaceGuard(session, baseline, agent?.allowedEntries || []);
        if (guard.unauthorized.length) session.log(`Unauthorized workspace changes remain: ${guard.unauthorized.length}. No input backup was retained for rollback.`);
      } catch (guardError) {
        session.log(`Final workspace scan failed (${guardError?.name || 'Error'}).`);
      }
    }
    const summary = `UNVERIFIED_WITH_ERRORS. Harness stopped before successful sign-off (error type: ${error?.name || 'Error'}). Best available state: ${agent?.latestSummary || 'No summary available.'}`;
    session.finish(summary);
  }
}

const wss = new WebSocketServer({
  host: '0.0.0.0',
  port: config.port,
  maxPayload: 16 * 1024 * 1024,
  perMessageDeflate: false,
  clientTracking: true,
});

const activeTasks = new Set();

wss.on('connection', (ws) => {
  if (shuttingDown) {
    ws.close(1001, 'Server shutting down');
    return;
  }

  let started = false;
  const timer = setTimeout(() => {
    if (!started) {
      try { ws.send(JSON.stringify({ type: 'error', message: 'No task message received within 120 seconds.' })); } catch { /* ignore */ }
      ws.close();
    }
  }, 120000);
  ws.once('message', (raw, isBinary) => {
    started = true;
    clearTimeout(timer);
    const task = safeJson(raw, isBinary);
    if (!task) {
      try { ws.send(JSON.stringify({ type: 'error', message: 'First WebSocket frame must be valid text JSON without unpaired Unicode surrogates.' })); } finally { ws.close(); }
      return;
    }
    if (shuttingDown) {
      ws.close(1001, 'Server shutting down');
      return;
    }

    const taskPromise = handleTask(ws, task).catch((error) => {
      log.error('Uncaught task promise failure', { error_type: error?.name || 'Error' });
      try { ws.send(JSON.stringify({ type: 'done', final_message: `UNVERIFIED_WITH_ERRORS: internal error (${error?.name || 'Error'}).` })); } catch { /* ignore */ }
    });
    trackTask(activeTasks, taskPromise);
  });
  ws.on('close', () => clearTimeout(timer));
});

wss.on('listening', () => log.info('PLE WebSocket server listening', { port: config.port, provider_chain: model.providerNames, official_mode: config.officialMode }));
wss.on('error', (error) => log.error('WebSocket server error', { error_type: error?.name || 'Error' }));

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('Received shutdown signal; draining active tasks.', { signal });

  const serverClosed = new Promise((resolve) => wss.close(resolve));

  for (const client of wss.clients) {
    if (client.readyState === 1) client.close(1001, 'Server shutting down');
  }

  const drained = await drainTasks(activeTasks, 5000);

  if (!drained) {
    log.warn('Shutdown grace period expired; terminating remaining WebSocket clients.', {
      active_tasks: activeTasks.size,
    });

    for (const client of wss.clients) client.terminate();
    await drainTasks(activeTasks, 1000);
  }

  // Do not let a stuck connection prevent process shutdown indefinitely.
  await Promise.race([
    serverClosed,
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);

  log.info('Server shutdown sequence completed.', {
    remaining_tasks: activeTasks.size,
  });
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
