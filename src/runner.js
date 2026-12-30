'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { condition, stylesheet, modelAttributes, duration, validate, bestEdge, selectEdge, lexical, variableMappings } = require('./rules');
const { startStageLog } = require('./stage-log');
const { expand } = require('./variables');

const success = (context_updates, notes) => ({ status: 'success', context_updates, notes });
const fail = failure_reason => ({ status: 'fail', failure_reason });
const accepted = outcome => ['success', 'partial_success'].includes(outcome?.status);
const retryable = error => error?.retryable === true || [408, 429].includes(error?.status)
  || (error?.status >= 500 && error?.status <= 599)
  || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error?.cause?.code ?? error?.code);
const stageStatuses = new Set(['success', 'partial_success', 'fail', 'retry', 'skipped']);

async function json(directory, file, value) {
  const target = path.join(directory, file);
  const temp = target + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    await fs.rename(temp, target);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

function artifactStore(directory) {
  const base = path.join(directory, 'artifacts');
  function file(id) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Artifact ID must be a nonempty string.');
    return createHash('sha256').update(id).digest('hex') + '.json';
  }
  return {
    async store(id, name, data) {
      const filename = file(id);
      const info = { id, name, size: Buffer.byteLength(JSON.stringify(data)), created_at: new Date().toISOString() };
      await fs.mkdir(base, { recursive: true });
      await json(base, filename, { info, data });
      return info;
    },
    async retrieve(id) {
      const entry = JSON.parse(await fs.readFile(path.join(base, file(id)), 'utf8'));
      return entry.data;
    },
    async remove(id) { await fs.rm(path.join(base, file(id)), { force: true }); }
  };
}

function stageDirectory(runDir, id) {
  // Windows reserves device names and filesystems can fold differences in case.
  const safe = /^[a-z_][a-z0-9_]{0,79}$/.test(id) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|artifacts)$/.test(id);
  return path.join(runDir, safe ? id : 'stage-' + createHash('sha256').update(id).digest('hex').slice(0, 24));
}

async function withSignal(action, signal, timeout = 0) {
  signal.throwIfAborted();
  const timer = new AbortController();
  const stageSignal = AbortSignal.any([signal, timer.signal]);
  const handle = timeout > 0 ? setTimeout(() => timer.abort(new Error('Stage timed out.')), timeout) : undefined;
  let abort;
  try {
    const cancellation = new Promise((_, reject) => {
      abort = () => reject(stageSignal.reason);
      stageSignal.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([cancellation, Promise.resolve().then(() => action(stageSignal))]);
  } finally {
    stageSignal.removeEventListener('abort', abort);
    clearTimeout(handle);
  }
}

function preamble(fidelity, state) {
  const context = state.context;
  if (fidelity === 'truncate') return [context['graph.goal'], context.last_response].filter(Boolean).join('\n');
  const budget = { 'summary:low': 2400, 'summary:medium': 6000, 'summary:high': 12000, compact: 4200 }[fidelity] ?? 4200;
  const completed = state.completed.slice(-25).map(id => id + ': ' + state.outcomes[id]?.status);
  return ('Completed stages: ' + completed.join(', ') + '\nContext: ' + JSON.stringify(context)).slice(0, budget);
}

async function runPipeline(graph, options) {
  for (const transform of options.transforms ?? []) graph = await transform(graph);
  const handlers = options.handlers ?? new Map();
  const diagnostics = validate(graph, { handlers: handlers.keys(), rules: options.rules });
  const errors = diagnostics.filter(d => d.severity === 'error');
  if (errors.length) throw new Error(errors.map(d => d.message).join('\n'));
  const signal = options.signal ?? new AbortController().signal;
  const rules = stylesheet(graph.attrs.model_stylesheet);
  const emit = (type, fields = {}) => options.onEvent?.({ type, ...fields });
  const start = [...graph.nodes.values()].find(node => node.type === 'start').id;
  const limit = { remaining: options.maxStages ?? 1000 };
  const threads = new Map();
  const fingerprint = options.fingerprint;
  const initialContext = () => Object.assign(Object.create(null),
    Object.fromEntries(Object.entries(graph.attrs).map(([key, value]) => ['graph.' + key, value])),
    { 'graph.goal': graph.attrs.goal ?? '' }, options.initialContext);
  let runDir = options.resumeFrom;
  let state;
  if (runDir) {
    const manifest = JSON.parse(await fs.readFile(path.join(runDir, 'manifest.json'), 'utf8'));
    if (fingerprint && manifest.fingerprint !== fingerprint) throw new Error('The workflow changed since this run.');
    if (manifest.mode && options.mode && manifest.mode !== options.mode) throw new Error('Resume requires the original run mode.');
    const saved = JSON.parse(await fs.readFile(path.join(runDir, 'checkpoint.json'), 'utf8'));
    if (saved.finished) throw new Error('This run already finished.');
    if (!graph.nodes.has(saved.next_node)) throw new Error('The checkpoint has no valid next stage.');
    state = { context: Object.assign(Object.create(null), saved.context), completed: saved.completed_nodes,
      outcomes: Object.assign(Object.create(null), saved.node_outcomes), previous: saved.current_node,
      logs: saved.logs ?? [], degradeFull: true, lastModel: saved.last_model };
    const lastId = state.context.last_stage;
    if (!state.lastModel && graph.nodes.get(lastId)?.type === 'codergen') {
      const file = path.join(stageDirectory(runDir, lastId), 'response.md');
      const text = await fs.readFile(file, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (text) state.lastModel = { id: lastId, text };
    }
    limit.remaining = saved.remaining ?? limit.remaining;
    startRun(saved.next_node, graph.edges[saved.incoming_edge], saved.restart === true);
  } else {
    state = { context: initialContext(), completed: [], outcomes: Object.create(null), logs: [], lastModel: options.initialModel };
    runDir = await freshDirectory();
    startRun(start);
  }

  function startRun(next, incoming, restart = false) {
    state.next = next;
    state.incoming = incoming;
    state.restart = restart;
  }
  async function freshDirectory() {
    await fs.mkdir(options.logsRoot, { recursive: true });
    const directory = await fs.mkdtemp(path.join(options.logsRoot, 'run-'));
    await fs.mkdir(path.join(directory, 'artifacts'));
    await json(directory, 'manifest.json', {
      name: graph.name, goal: graph.attrs.goal ?? '', fingerprint, mode: options.mode, started_at: new Date().toISOString()
    });
    return directory;
  }
  function retryTarget(node, includeGraph = true) {
    return [node.attrs.retry_target, node.attrs.fallback_retry_target,
      ...(includeGraph ? [graph.attrs.retry_target, graph.attrs.fallback_retry_target] : [])]
      .find(id => graph.nodes.has(id));
  }
  async function checkpoint(frame, dir, next, edge, outcome, finished = false) {
    await json(dir, 'checkpoint.json', {
      timestamp: new Date().toISOString(), current_node: frame.previous, next_node: next, incoming_edge: edge?.id,
      completed_nodes: frame.completed, node_outcomes: frame.outcomes, context: frame.context, last_model: frame.lastModel,
      node_retries: Object.fromEntries(Object.entries(frame.context).filter(([key]) => key.startsWith('internal.retry_count.'))
        .map(([key, value]) => [key.slice('internal.retry_count.'.length), value])),
      logs: frame.logs, outcome, remaining: limit.remaining, finished, restart: edge?.attrs.loop_restart === true
    });
    emit('checkpoint', { directory: dir, node: frame.previous });
  }

  async function traverse(frame, current, incoming, dir, runSignal, boundary, sessions) {
    while (current) {
      runSignal.throwIfAborted();
      if (current === boundary) {
        return { outcome: frame.outcomes[frame.previous] ?? success(), join: current, frame };
      }
      if (--limit.remaining < 0) return { outcome: fail('Stage limit reached.'), frame };
      const node = graph.nodes.get(current);
      if (boundary && node.type === 'exit') return { outcome: fail('Branch bypassed its fan-in.'), frame };
      const edges = graph.outgoing.get(current);
      if (node.type === 'exit') {
        const gate = [...graph.nodes.values()].find(n => n.attrs.goal_gate === true
          && frame.outcomes[n.id] && !accepted(frame.outcomes[n.id]));
        if (gate) {
          const target = retryTarget(gate);
          if (!target) return { outcome: fail('Unsatisfied goal gate ' + gate.id), frame };
          current = target;
          incoming = undefined;
          continue;
        }
      }
      frame.context.current_node = current;
      const stageDir = stageDirectory(dir, node.id);
      await fs.mkdir(stageDir, { recursive: true });
      emit('stage-started', { node: current, directory: stageDir });
      const outcome = await execute(node, frame, incoming, stageDir, dir, edges, runSignal, sessions);
      runSignal.throwIfAborted();
      Object.assign(frame.context, outcome.context_updates, { outcome: outcome.status, preferred_label: outcome.preferred_label ?? '' });
      frame.outcomes[current] = outcome;
      for (const branch of outcome.context_updates?.['parallel.results'] ?? []) {
        for (const [id, result] of Object.entries(branch.node_outcomes ?? {})) {
          if (graph.nodes.get(id)?.attrs.goal_gate === true
            && (!frame.outcomes[id] || !accepted(result))) frame.outcomes[id] = result;
        }
      }
      frame.previous = current;
      frame.completed.push(current);
      frame.logs.push(current + ': ' + outcome.status);
      await json(stageDir, 'status.json', outcome);
      emit('stage-completed', { node: current, status: outcome.status, outcome, context: { ...frame.context } });
      let nextEdge;
      let next;
      if (outcome.join) {
        next = outcome.join;
      } else if (outcome.status === 'fail') {
        nextEdge = bestEdge(edges.filter(edge => /(?:^|&&)\s*outcome\s*=\s*(?:fail|"fail")\s*(?:&&|$)/.test(edge.attrs.condition ?? '')
          && condition(edge.attrs.condition)(outcome, frame.context)));
        next = nextEdge?.to ?? retryTarget(node, false);
      } else {
        nextEdge = selectEdge(edges, outcome, frame.context);
        next = nextEdge?.to;
      }
      const restart = !boundary && nextEdge?.attrs.loop_restart === true;
      await checkpoint(frame, dir, next, nextEdge, outcome, !next);
      if (restart) return { outcome, restart: next, incoming: nextEdge, frame };
      current = next;
      incoming = nextEdge;
      if (!current) return { outcome, frame };
    }
  }

  async function execute(node, frame, incoming, stageDir, dir, edges, runSignal, sessions) {
    const attrs = node.attrs;
    const retries = attrs.max_retries ?? graph.attrs.default_max_retries ?? graph.attrs.default_max_retry ?? 0;
    const retryKey = 'internal.retry_count.' + node.id;
    frame.context[retryKey] = 0;
    for (let attempt = 0; attempt <= retries; attempt++) {
      runSignal.throwIfAborted();
      const log = options.graphFile && await startStageLog(options.graphFile, node, path.basename(runDir),
        options.mode, attempt + 1, options.onStageLog);
      let outcome;
      try {
        const timeout = duration(attrs.timeout);
        outcome = await withSignal(stageSignal => handle(node, frame, incoming, stageDir, dir, edges, stageSignal,
          sessions, timeout, log), runSignal, node.type === 'wait.human' ? 0 : timeout);
        if (outcome == null && attrs.auto_status === true) outcome = success();
        if (!stageStatuses.has(outcome?.status)) throw new Error('Handler returned an invalid outcome.');
      } catch (error) {
        if (runSignal.aborted) {
          await log?.finish({ status: 'cancelled', failure_reason: runSignal.reason?.message });
          runSignal.throwIfAborted();
        }
        outcome = retryable(error) ? { status: 'retry', failure_reason: error.message } : fail(error.message ?? String(error));
        if (node.type === 'tool') outcome.context_updates = { 'tool.output': '', 'tool.stdout': '',
          'tool.stderr': outcome.failure_reason, 'tool.exit_code': null, 'tool.executed': false };
      }
      if (outcome.status === 'retry' && attempt === retries) {
        outcome = attrs.allow_partial === true
          ? { ...outcome, status: 'partial_success', notes: 'Retry limit reached; partial result accepted.' }
          : { ...outcome, status: 'fail', failure_reason: outcome.failure_reason ?? 'Retry limit reached.' };
      }
      await log?.finish(outcome);
      if (outcome.status !== 'retry') return outcome;
      frame.context[retryKey]++;
      emit('stage-retry', { node: node.id, attempt: attempt + 1 });
      const delay = options.retryDelay?.(attempt) ?? Math.min(60000, 200 * 2 ** attempt) * (0.5 + Math.random());
      await sleep(delay, undefined, { signal: runSignal });
    }
  }

  async function handle(node, frame, incoming, stageDir, dir, edges, stageSignal, sessions, timeout, log) {
    const attrs = node.attrs;
    const render = value => expand(value, frame.context, options, stageDir);
    const named = value => attrs.output_variable ? { [attrs.output_variable]: value } : {};
    const simulated = options.mode === 'simulate';
    async function saveOutput(text, updates = {}) {
      if (text == null) return fail('No model output is available to write.');
      const name = render(attrs.output_file);
      const result = file => ({ ...named(file), ...updates, 'file.path': file });
      if (simulated) return success(result(name), 'Simulated write to ' + name);
      if (!options.writeOutput) return fail('File output is unavailable in this runner.');
      const file = await options.writeOutput(name, text, stageSignal, undefined, attrs.overwrite, node.id);
      return success(result(file), 'Wrote ' + file);
    }
    async function request(input, history = []) {
      stageSignal.throwIfAborted();
      log?.input(input, history);
      const response = options.backend
        ? await options.backend({
          node, prompt: input, history, model: modelAttributes(graph, node, rules),
          context: frame.context, signal: stageSignal, onEvent: emit,
          onModel: name => log?.model(name), onChunk: text => log?.chunk(text)
        })
        : '[Simulated] Response for stage: ' + node.id;
      stageSignal.throwIfAborted();
      if (typeof response === 'string') log?.response(response);
      return response;
    }
    const prompt = ['codergen','parallel.fan_in'].includes(node.type) ? render(attrs.prompt || attrs.label || node.id) : '';
    const custom = handlers.get(node.type);
    if (custom) return custom({ node, graph, context: frame.context, stageDir, signal: stageSignal, emit,
      artifacts: artifactStore(dir) });
    switch (node.type) {
      case 'start':
      case 'exit':
      case 'conditional':
        return success();
      case 'file.write':
        return saveOutput(attrs.content ? render(attrs.content) : frame.lastModel?.text);
      case 'variable.set':
        return success(named(render(attrs.value)));
      case 'file.read':
      case 'file.edit':
      case 'file.search':
      case 'directory.list':
      case 'directory.create':
      case 'file.delete': {
        const args = { recursive: attrs.recursive };
        for (const k of ['path','search','replacement','include','exclude']) args[k] = render(attrs[k]);
        if (!simulated && !options.files) return fail('Workspace files are unavailable.');
        const value = simulated ? '[Simulated] ' + node.id : await options.files(node.type, args, stageSignal, node);
        return success({ 'file.output': value, ...named(value) });
      }
      case 'codergen': {
        let fidelity = incoming?.attrs.fidelity || attrs.fidelity || graph.attrs.default_fidelity || 'compact';
        if (frame.degradeFull && fidelity === 'full') fidelity = 'summary:high';
        frame.degradeFull = false;
        const thread = attrs.thread_id || incoming?.attrs.thread_id || graph.attrs.default_thread_id
          || node.classes[0] || frame.previous || node.id;
        const history = fidelity === 'full' && !attrs.prompt_only ? sessions.get(thread) ?? [] : [];
        const carryover = fidelity === 'full' || attrs.prompt_only ? '' : preamble(fidelity, frame);
        const steering = options.steering?.();
        const reviewed = graph.nodes.get(frame.previous)?.type === 'wait.human' && frame.lastModel;
        const includeReview = !attrs.prompt_only && reviewed && history.at(-1)?.response !== reviewed.text;
        const input = [prompt, carryover && 'Workflow context:\n' + carryover,
          includeReview && 'Reviewed output from ' + reviewed.id + ':\n' + reviewed.text,
          steering && 'Supervisor instruction:\n' + steering]
          .filter(Boolean).join('\n\n');
        await fs.writeFile(path.join(stageDir, 'prompt.md'), input);
        let response = await request(input, history);
        if (typeof response !== 'string') return response;
        if (attrs.output_format === 'code') {
          const block = response.trim().match(/^(?:\x60{3}|~~~)[^\r\n]*\r?\n([\s\S]*?)\r?\n(?:\x60{3}|~~~)$/);
          if (block) response = block[1] + '\n';
        }
        if (!response.trim()) return fail('The model returned an empty response for ' + node.id + '.');
        await fs.writeFile(path.join(stageDir, 'response.md'), response);
        const updates = { last_stage: node.id, last_response: response.slice(0, 200), ...named(response) };
        const result = attrs.output_file ? await saveOutput(response, updates) : success(updates);
        if (!accepted(result)) return result;
        frame.lastModel = { id: node.id, text: response, label: attrs.label || node.id, code: attrs.output_format === 'code' };
        if (fidelity === 'full') sessions.set(thread, [...history, { prompt: input, response }]);
        return result;
      }
      case 'wait.human': {
        if (!options.ask) return fail('No interviewer configured.');
        const choices = edges.map(edge => {
          const label = String(edge.attrs.label || edge.to);
          const key = (/^(?:\[([A-Za-z0-9])\]|([A-Za-z0-9])(?:\)|\s+-\s+))/.exec(label)?.slice(1)
            .find(Boolean) || label[0]).toUpperCase();
          return { id: edge.id, to: edge.to, key, label };
        });
        if (!choices.length) return fail('Human gate has no choices.');
        const variable = attrs.review_variable?.trim();
        if (variable && (typeof frame.context[variable] !== 'string' || !frame.context[variable].trim())) {
          return fail('Review variable ' + variable + ' must contain non-empty text.');
        }
        emit('interview-started', { node: node.id, choices });
        const source = graph.nodes.get(frame.lastModel?.id);
        const review = variable
          ? { label: variable, text: frame.context[variable], code: attrs.output_format === 'code' }
          : frame.lastModel && { label: frame.lastModel.label || source?.attrs.label || frame.lastModel.id,
            text: frame.lastModel.text, code: attrs.output_format === 'code' ||
              (frame.lastModel.code ?? source?.attrs.output_format === 'code') };
        const answer = await options.ask({ node, choices, signal: stageSignal, timeout, review });
        emit('interview-completed', { node: node.id, answer });
        if (answer === 'skip' || answer === undefined) return fail('Human gate dismissed.');
        const selector = answer === 'timeout' ? attrs['human.default_choice'] : answer;
        const selected = choices.find(choice => choice.id === selector || choice.key === selector
          || choice.label === selector || choice.to === selector);
        if (!selected) return { status: 'retry', failure_reason: 'No human gate choice selected.' };
        if (variable) frame.lastModel = { id: node.id, ...review };
        return { ...success({ 'human.gate.selected': selected.key, 'human.gate.label': selected.label }),
          preferred_label: selected.label, suggested_next_ids: [selected.to], selected_edge_id: selected.id };
      }
      case 'tool':
        if (!attrs.tool_command) return fail('No tool_command specified.');
        if (!options.tool || simulated) {
          const value = attrs.simulated_output ?? '[Simulated] ' + attrs.tool_command;
          return success({ 'tool.output': value, 'tool.stdout': value, 'tool.stderr': '', 'tool.exit_code': 0,
            'tool.executed': false, ...named(value) });
        }
        return toolOutcome(node, stageDir, stageSignal, render(attrs.tool_input), named);
      case 'parallel':
        return parallel(node, frame, edges, stageDir, stageSignal, sessions);
      case 'parallel.fan_in': {
        const candidates = frame.context['parallel.results'] ?? [];
        const score = item => ({ success: 3, partial_success: 2, skipped: 1, fail: 0 })[item.outcome.status] ?? 0;
        const ranked = candidates.filter(item => accepted(item.outcome)).sort((a, b) => score(b) - score(a)
          || (b.outcome.score ?? 0) - (a.outcome.score ?? 0) || lexical(a.id, b.id));
        if (!ranked.length) return fail('No successful parallel candidate.');
        let winner = ranked[0];
        if (attrs.prompt && options.backend) {
          const choice = await request(prompt + '\nReturn only the best candidate ID.\n' + JSON.stringify(ranked));
          winner = ranked.find(item => item.id === String(choice).trim()) ?? winner;
        }
        return success({ 'parallel.fan_in.best_id': winner.id, 'parallel.fan_in.best_outcome': winner.outcome });
      }
      case 'subgraph': {
        if (!options.child) return fail('Child workflows are unavailable.');
        const file = attrs.graph_file;
        // Branch-local variables may not exist on every path through an extracted group.
        const mapValues = (key, context) => Object.fromEntries(variableMappings(attrs[key]).filter(({from}) =>
          !attrs.return_route || from === attrs.return_route || Object.hasOwn(context, from)).map(({ from, to }) => {
          if (!Object.hasOwn(context, from)) throw new Error(file + ' — Missing ' + key.slice(0,-1) + ' variable ' + from);
          return [to, structuredClone(context[from])];
        }));
        const initialContext = mapValues('inputs', frame.context);
        if (attrs.entry_variable) {
          if (!incoming?.attrs.entry) return fail('Missing entry on the incoming edge to ' + node.id);
          initialContext[attrs.entry_variable] = incoming.attrs.entry;
        }
        const child = await options.child({ file, stageDir, signal: stageSignal, initialContext,
          initialModel: attrs.carry_model ? frame.lastModel : undefined,
          onEvent(event) {
            if (event.type === 'stage-started' || event.type === 'stage-completed' || event.type === 'subgraph-stage') {
              emit('subgraph-stage', { node: node.id, status: event.status,
                message: [file, event.node, event.message || event.outcome?.failure_reason].filter(Boolean).join(' · ') });
            }
          }
        });
        stageSignal.throwIfAborted();
        if (!accepted(child.outcome)) return fail(file + ' — ' + (child.outcome.failure_reason || child.outcome.status));
        const updates = mapValues('outputs', child.context);
        if (attrs.return_route && (!Object.hasOwn(updates, attrs.return_route) ||
          !selectEdge(edges, child.outcome, { ...frame.context, ...updates })))
          return fail(file + ' — Missing or unknown return route.');
        if (attrs.carry_model && child.lastModel) frame.lastModel = child.lastModel;
        return { status: child.outcome.status, context_updates: updates,
          notes: 'Completed ' + file };
      }
      case 'stack.manager_loop':
        return manage(node, frame, stageDir, stageSignal);
      default:
        return fail('No handler registered for ' + node.type);
    }
  }

  async function toolOutcome(node, stageDir, stageSignal, input, named) {
    // Use an attempt-local path so a previous visit's status file cannot be mistaken for new output.
    const attemptDir = await fs.mkdtemp(path.join(stageDir, 'tool-'));
    const command = node.attrs.tool_command;
    const response = await options.tool({ node, command, input, stageDir: attemptDir, signal: stageSignal });
    const { stdout = '', stderr = '', exitCode = 0 } = typeof response === 'string' ? { stdout: response } : response;
    const updates = { 'tool.output': stdout, 'tool.stdout': stdout, 'tool.stderr': stderr,
      'tool.exit_code': exitCode, 'tool.executed': true, ...named(stdout.trimEnd()) };
    stageSignal.throwIfAborted();
    if (exitCode !== 0) return { ...fail('Exit ' + exitCode + ' · ' + (stderr || stdout || 'Command failed').slice(0, 4000)),
      context_updates: updates };
    const statusText = await fs.readFile(path.join(attemptDir, 'status.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (statusText === undefined) return success(updates);
    const outcome = JSON.parse(statusText);
    return { ...outcome, context_updates: { ...updates, ...outcome.context_updates } };
  }

  async function parallel(node, frame, edges, stageDir, stageSignal, sessions) {
    const branches = edges.filter(edge => condition(edge.attrs.condition)(frame.outcomes[frame.previous] ?? success(), frame.context));
    const paths = branches.map(edge => reachableJoins(edge.to));
    const join = [...(paths[0] ?? [])].find(id => paths.every(set => set.has(id)));
    if (!join) return fail('Parallel branches require a shared fan-in node.');
    const max = Number(node.attrs.max_parallel ?? 4);
    if (!Number.isSafeInteger(max) || max < 1) return fail('max_parallel must be a positive integer.');
    const first = node.attrs.join_policy === 'first_success';
    const controller = new AbortController();
    const branchSignal = AbortSignal.any([stageSignal, controller.signal]);
    const results = [];
    const visitDir = await fs.mkdtemp(path.join(stageDir, 'parallel-'));
    let index = 0;
    async function worker() {
      while (!branchSignal.aborted && index < branches.length) {
        const i = index++;
        const edge = branches[i];
        const branchDir = path.join(visitDir, 'branch-' + (i + 1));
        await fs.mkdir(branchDir);
        const branchFrame = { context: Object.assign(Object.create(null), structuredClone(frame.context)),
          completed: [], outcomes: Object.create(null), logs: [], previous: node.id, lastModel: frame.lastModel };
        try {
          const result = await traverse(branchFrame, edge.to, edge, branchDir, branchSignal, join, new Map(sessions));
          const outcome = result.join ? result.outcome : !accepted(result.outcome) ? result.outcome : fail('Branch stopped before fan-in.');
          results[i] = { id: edge.to, outcome, node_outcomes: branchFrame.outcomes };
          if (first && accepted(outcome)) controller.abort();
        } catch (error) {
          if (!controller.signal.aborted || stageSignal.aborted) throw error;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(max, branches.length) }, worker));
    stageSignal.throwIfAborted();
    const completed = results.filter(Boolean);
    const successCount = completed.filter(item => accepted(item.outcome)).length;
    return { status: first ? (successCount ? 'success' : 'fail') : (successCount === completed.length ? 'success' : 'partial_success'),
      context_updates: { 'parallel.results': completed }, join };
  }

  function reachableJoins(startId) {
    const seen = new Set();
    const found = new Set();
    const queue = [startId];
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      if (seen.has(id)) continue;
      seen.add(id);
      if (graph.nodes.get(id)?.type === 'parallel.fan_in') found.add(id);
      for (const edge of graph.outgoing.get(id) ?? []) queue.push(edge.to);
    }
    return found;
  }

  async function manage(node, frame, stageDir, stageSignal) {
    const file = node.attrs['stack.child_dotfile'] || graph.attrs['stack.child_dotfile'];
    if (!file || !options.child) return fail('No child workflow configured for the manager.');
    if (node.attrs['stack.child_autostart'] === false) return fail('This manager requires an auto-started child.');
    const attrs = node.attrs;
    const interval = duration(attrs['manager.poll_interval'], 45000);
    const max = Number(attrs['manager.max_cycles'] ?? 1000);
    const actions = String(attrs['manager.actions'] ?? 'observe,wait').split(',').map(x => x.trim());
    const stop = attrs['manager.stop_condition'] ? condition(attrs['manager.stop_condition']) : undefined;
    const controller = new AbortController();
    const childSignal = AbortSignal.any([stageSignal, controller.signal]);
    const telemetry = {};
    let instruction;
    let result;
    const child = Promise.resolve().then(() => options.child({ file, stageDir, signal: childSignal,
      steering: () => { const next = instruction; instruction = undefined; return next; },
      onEvent: event => {
        if (event.node) telemetry['stack.child.stage'] = event.node;
        if (event.type === 'stage-completed') telemetry['stack.child.stage_outcome'] = event.status;
      } })).then(value => { result = value.outcome; }, error => { result = fail(error.message); });
    try {
      for (let cycle = 0; cycle < max; cycle++) {
        stageSignal.throwIfAborted();
        if (actions.includes('observe')) {
          telemetry['stack.child.status'] = result ? (accepted(result) ? 'completed' : 'failed') : 'running';
          if (result) telemetry['stack.child.outcome'] = result.status;
        }
        if (result) return { ...result, context_updates: { ...result.context_updates, ...telemetry } };
        if (stop?.(success(), { ...frame.context, ...telemetry })) return success(telemetry, 'Manager stop condition met.');
        if (actions.includes('steer') && attrs['manager.steer_prompt']) {
          instruction = String(attrs['manager.steer_prompt']);
          await fs.writeFile(path.join(stageDir, 'steering.md'), instruction);
        }
        const turn = new AbortController();
        try {
          await Promise.race([child, sleep(actions.includes('wait') ? interval : 0, undefined,
            { signal: AbortSignal.any([stageSignal, turn.signal]) })]);
        } finally { turn.abort(); }
      }
      return result ?? fail('Manager cycle limit reached.');
    } finally {
      controller.abort();
      await child;
    }
  }

  emit('pipeline-started', { directory: runDir, resumed: Boolean(options.resumeFrom) });
  try {
    for (;;) {
      if (state.restart) {
        runDir = await freshDirectory();
        state = { context: initialContext(), completed: [], outcomes: Object.create(null),
          logs: [], next: state.next, incoming: state.incoming };
        threads.clear();
        emit('pipeline-restarted', { directory: runDir });
      }
      const result = await traverse(state, state.next, state.incoming, runDir, signal, undefined, threads);
      if (!result.restart) {
        await json(runDir, 'result.json', result.outcome);
        emit('pipeline-completed', { directory: runDir, outcome: result.outcome });
        return { outcome: result.outcome, directory: runDir, context: state.context, lastModel: state.lastModel };
      }
      startRun(result.restart, result.incoming, true);
    }
  } catch (error) {
    emit(signal.aborted ? 'pipeline-cancelled' : 'pipeline-error', { directory: runDir, message: error.message });
    throw error;
  }
}

module.exports = { runPipeline, success, fail, withSignal };
