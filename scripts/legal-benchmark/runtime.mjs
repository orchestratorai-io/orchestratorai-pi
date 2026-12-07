import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { git, maxBuffer, save } from './interop.mjs';
import { sanitizePath, withSafePath } from './safe-path.mjs';

const ollama = 'http://127.0.0.1:11434';
export const model = 'qwen3.6:35b-mlx';
const guardModel = 'clef';
export const npmEnv = { PATH: sanitizePath(process.env.PATH),
  ...(process.env.npm_config_cache && { npm_config_cache: process.env.npm_config_cache }), npm_config_audit: 'false', npm_config_fund: 'false',
  npm_config_update_notifier: 'false' };
const automated = 'Approved by the synthetic benchmark runner. No substantive attorney direction.';
const allowedGates = {
  'contract-review': ['Arbitrated findings ready for attorney direction'],
  'due-diligence': ['Gate 1 - review document classifications and findings', 'Gate 2 - review the risk matrix and deal-breaker flags'],
  'deal-memo': ['Deal memo ready for partner review'],
};

// Write the archive to a private file rather than a child-process buffer, so
// the size of the committed .pi tree never matters. The file is always removed.
// git runs in `root`, so a relative `work` is resolved here: git writes the
// archive and this function removes it at the same absolute path. `--` ends
// git's options, so a revision that begins with "-" is read as a revision and
// rejected, never as an option.
export async function extractTree(root, revision, work, project) {
  const archive = path.resolve(work, `pi-${randomUUID()}.tar`);
  try {
    git(root, ['archive', `--output=${archive}`, '--', revision, '.pi']);
    execFileSync('tar', ['-xf', archive], { cwd: project, env: withSafePath(), maxBuffer });
  } finally {
    await rm(archive, { force: true });
  }
}

export async function setup(root, revision, evidence, work, { inlineSourceBytes, memoThinkingOff }) {
  const project = path.join(work, 'project');
  const agent = path.join(work, 'agent');
  await evidence.createDirectory(project);
  await evidence.createDirectory(agent);
  await evidence.createDirectory(path.join(project, 'data'));
  await extractTree(root, revision, work, project);
  if (inlineSourceBytes) {
    // The native source hook already inlines smaller files. Opt in to the
    // same full-text attachment for the one verified benchmark term sheet.
    const sourceHook = path.join(project, '.pi/extensions/orchestrator/require-source.ts');
    const hook = await readFile(sourceHook, 'utf8');
    const limit = 'const INLINE_SOURCE_BYTES = 8 * 1024;';
    if (hook.split(limit).length !== 2 || inlineSourceBytes > 32 * 1024) {
      throw new Error('Expected the benchmark term sheet within the bounded source adapter');
    }
    await writeFile(sourceHook, hook.replace(limit, `const INLINE_SOURCE_BYTES = ${inlineSourceBytes};`));
  }
  if (memoThinkingOff) {
    // Keep native intake, synthesis, and finalization. Bound only the
    // parallel section writers, which stalled in the native attempt.
    const profileDir = path.join(project, '.pi/agents');
    const source = await readFile(path.join(profileDir, 'deal-memo-drafter.md'), 'utf8');
    const sectionProfile = 'benchmark-memo-section-drafter';
    await writeFile(path.join(profileDir, `${sectionProfile}.md`), source
      .replace(/^name: deal-memo-drafter$/mu, `name: ${sectionProfile}`)
      .replace(/^thinking: medium$/mu, 'thinking: off'));
    const file = path.join(project, '.pi/workflows/deal-memo.yaml');
    const workflow = await readFile(file, 'utf8');
    const marker = '    - kind: parallel\n      label: sections\n';
    const parts = workflow.split(marker);
    if (parts.length !== 2 || parts[1].match(/profile: deal-memo-drafter/gu)?.length !== 5) {
      throw new Error('Expected five saved Deal Memo section profiles');
    }
    await writeFile(file, parts[0] + marker +
      parts[1].replaceAll('profile: deal-memo-drafter', `profile: ${sectionProfile}`));
  }
  const runtimeDir = path.join(project, '.pi/runtime');
  execFileSync(path.join(runtimeDir, 'install'), ['--offline'], { cwd: project, env: npmEnv, maxBuffer });
  const packageDir = path.join(runtimeDir, 'agents');
  // pi-agents 0.21 hardcodes delegated sessions under the OS home even
  // when Pi has an isolated agent directory. Redirect that one path in
  // the disposable dependency copy, leaving the workflow engine intact.
  const runManager = path.join(packageDir, 'node_modules/pi-agents/src/run/runs.ts');
  const runManagerSource = await readFile(runManager, 'utf8');
  const originalSessionRoot = 'os.homedir(),\n    ".pi",\n    "agent",';
  if (runManagerSource.split(originalSessionRoot).length !== 2) {
    throw new Error('Pinned pi-agents session path was not recognized');
  }
  await writeFile(runManager, runManagerSource.replace(originalSessionRoot, JSON.stringify(project) + ","));
  await save(path.join(agent, 'trust.json'), { [await realpath(project)]: true });
  await save(path.join(agent, 'models.json'), { providers: { ollama: {
    api: 'openai-completions', baseUrl: `${ollama}/v1`, apiKey: 'ollama',
    models: [{ id: model, contextWindow: 262144, input: ['text'], reasoning: true }],
  } } });
  return { project, agent, launcher: path.join(runtimeDir, 'pi'), dbPath: path.join(project, 'data/orchestrator.sqlite') };
}

export async function modelInfo() {
  const get = async (route) => {
    const response = await fetch(ollama + route, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Ollama ${route} returned HTTP ${response.status}`);
    return response.json();
  };
  const [tags, version] = await Promise.all([get('/api/tags'), get('/api/version')]);
  const models = [model, `${guardModel}:latest`].map((tag) => {
    const found = tags.models.find(({ name }) => name === tag);
    if (!found || !/^[a-f0-9]{64}$/u.test(found.digest) || found.remote_model) {
      throw new Error(`Required on-device model is unavailable: ${tag}`);
    }
    return { tag, digest: found.digest };
  });
  return { ollama: version.version, models };
}

function send(child, id, op, data) {
  child.stdin.write(JSON.stringify({ type: 'prompt', id, message: `/orchestrator ${op} ${JSON.stringify(data)}` }) + '\n');
}

function reply(line) {
  let event;
  try { event = JSON.parse(line); } catch { return undefined; }
  const message = event.message;
  return event.type === 'message_start' && message?.customType === 'orchestrator:reply'
    ? JSON.parse(message.content) : undefined;
}

async function sessionMetrics(events, project, evidence) {
  const paths = [...new Set(events.filter(({ type }) => type === 'node_session').map(({ detail }) => detail))];
  const requests = [];
  let availableSessions = 0;
  for (const file of paths) {
    if (!file) continue;
    const absolute = path.resolve(project, file);
    if (!absolute.startsWith(project + path.sep)) throw new Error('Delegated session escaped the isolated project');
    let contents;
    try { contents = (await evidence.read(absolute)).toString('utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; continue; }
    availableSessions++;
    for (const line of contents.trim().split('\n')) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const message = event.message;
      if (event.type !== 'message' || message?.role !== 'assistant' || !message.usage) continue;
      const { input, cacheRead, cacheWrite, output } = message.usage;
      requests.push({ provider: message.provider, model: message.model, input, cacheRead, cacheWrite, output,
        stop: message.stopReason });
    }
  }
  const inputCounts = requests.map(({ input, cacheRead, cacheWrite }) => input + (cacheRead ?? 0) + (cacheWrite ?? 0))
    .filter((count) => Number.isFinite(count) && count > 0);
  return { availableSessions, journaledSessions: paths.length, requests,
    peak_input_tokens: inputCounts.length ? Math.max(...inputCounts) : null };
}

export async function verifyJournalFiles(evidence, dbPath, { allowMissing = false } = {}) {
  await evidence.file(dbPath, allowMissing);
  for (const suffix of ['-wal', '-shm', '-journal']) await evidence.file(dbPath + suffix, true);
}

export async function drive(runtime, workflow, params, evidence, work, timeoutMs, signal, resumeRunId) {
  const id = resumeRunId ?? randomUUID();
  const op = resumeRunId ? 'resume' : 'start';
  const { project, agent, dbPath } = runtime;
  const env = { ...npmEnv, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', ORCHESTRATORAI_CONSOLE: '1',
    DECISION_BASE_URL: ollama, DECISION_MODEL: guardModel };
  await evidence.directory(work);
  await evidence.directory(agent);
  await verifyJournalFiles(evidence, dbPath, { allowMissing: true });
  const log = createWriteStream(path.join(work, `${id}${resumeRunId ? '.' + randomUUID() : ''}.stderr.log`), { flags: 'wx', mode: 0o600 });
  await new Promise((resolve, reject) => log.once('open', resolve).once('error', reject));
  const child = spawn(runtime.launcher, ['--mode', 'rpc', '--approve', '--no-session', '--provider', 'ollama', '--model', model],
    { cwd: project, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.pipe(log);
  child.stdin.on('error', () => {});
  const lines = readline.createInterface({ input: child.stdout });
  let ping, start, exited, db, launchError, row;
  const closed = new Promise((resolve) => child.once('close', () => { exited = true; resolve(); }));
  child.on('error', (error) => { launchError = error.message; });
  lines.on('line', (line) => {
    const response = reply(line);
    if (response?.op === 'ping') ping = response;
    if (response?.op === op) start = response;
  });
  const started = Date.now();
  const isTerminal = (state) => state && ['completed', 'failed', 'stopped'].includes(state.status);
  let getRun, deadlineOrExitError;
  try {
    send(child, 'ping', 'ping', {});
    while (!ping && !exited && !launchError && Date.now() - started < 30_000 && !signal.aborted) await delay(100);
    if (!ping?.ok || ping.store !== dbPath) throw new Error(launchError || 'Pi RPC did not confirm the isolated store');
    await verifyJournalFiles(evidence, dbPath);
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    getRun = db.prepare('SELECT * FROM runs WHERE id = ?');
    const pending = db.prepare("SELECT id, title FROM checkpoints WHERE run_id = ? AND kind = 'gate' AND status = 'pending'");
    const approve = db.prepare("UPDATE checkpoints SET status = 'approved', decision_comment = ?, decided_at = ? WHERE id = ? AND status = 'pending'");
    send(child, id, op, resumeRunId ? { runId: id, model } : { runId: id, workflow, model, params, sourceDocument: params.target });
    while (!exited && !signal.aborted && Date.now() - started <= timeoutMs) {
      row = getRun.get(id);
      if (start?.ok === false) throw new Error(start.error);
      if (isTerminal(row) && (!resumeRunId || start?.ok)) break;
      for (const gate of pending.all(id)) {
        if (!allowedGates[workflow].includes(gate.title)) throw new Error(`Unexpected benchmark gate: ${gate.title}`);
        approve.run(automated, new Date().toISOString(), gate.id);
      }
      await delay(400);
    }
    row = getRun.get(id);
    if (!isTerminal(row)) {
      if (signal.aborted) throw new Error('Interrupted');
      deadlineOrExitError = exited ? 'Pi exited before a terminal journal state' : 'Workflow deadline exceeded';
    }
  } catch (error) {
    launchError = error.message;
  } finally {
    if (!exited && child.pid) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await Promise.race([closed, delay(3000, undefined, { ref: false })]);
      if (!exited) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        await closed;
      }
    }
    lines.close();
  }
  // The journal can commit between the final poll and process exit. The
  // isolated process group is now closed, so this snapshot is final.
  if (getRun) row = getRun.get(id);
  if (deadlineOrExitError && !isTerminal(row)) launchError = deadlineOrExitError;
  const events = db?.prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq').all(id) ?? [];
  const checkpoints = db?.prepare('SELECT id, kind, title, status, requested_at, decided_at FROM checkpoints WHERE run_id = ? ORDER BY requested_at').all(id) ?? [];
  const guards = db?.prepare('SELECT rubric, decision, model, input_tokens FROM evaluations WHERE run_id = ? ORDER BY at').all(id) ?? [];
  db?.close();
  const metrics = await sessionMetrics(events, project, evidence);
  return {
    workflow, id, params, status: launchError ? 'failed' : row.status, error: launchError ?? row.error,
    journal_status: row?.status ?? null,
    started_at: row?.started_at ?? new Date(started).toISOString(),
    completed_at: row?.completed_at ?? new Date().toISOString(),
    wall_time_sec: row?.started_at && row.completed_at
      ? (Date.parse(row.completed_at) - Date.parse(row.started_at)) / 1000 : (Date.now() - started) / 1000,
    report: row?.result_markdown ?? null, checkpoints, guards, metrics,
    steps: events.filter(({ type }) => ['node_completed', 'node_failed', 'node_model', 'gate_skipped', 'report_guard', 'submitted_via_prose_adapter', 'diligence_inventory_coverage'].includes(type)),
  };
}
