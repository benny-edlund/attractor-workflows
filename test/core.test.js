'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parse, visualEdit } = require('../src/dot');
const { condition, validate, stylesheet, modelAttributes, selectEdge } = require('../src/rules');
const { runPipeline, success } = require('../src/runner');

async function runArea(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'attractor-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('scoped defaults, class selectors and comments survive visual changes', () => {
  const dot = 'digraph D {\r\n  graph [model_stylesheet="* { llm_model: global; } .test-suite { llm_model: suite; } #b { llm_model: best; }"]\r\n'
    + '  start [shape=Mdiamond]\r\n  end [shape=Msquare]\r\n'
    + '  subgraph cluster { label="Test Suite"; node [timeout=5s]; a [label="a // comment", prompt="One\\nTwo"]; b [label="B"]; }\r\n'
    + '  start -> a -> b -> end [weight=2] // keep this\r\n}';
  let graph = parse(dot);
  assert.equal(graph.nodes.get('a').attrs.timeout, '5s');
  assert.equal(graph.nodes.get('a').attrs.prompt, 'One\nTwo');
  assert.equal(modelAttributes(graph, graph.nodes.get('a'), stylesheet(graph.attrs.model_stylesheet)).llm_model, 'suite');
  let edited = visualEdit(dot, graph, { kind: 'edge', id: 1, attrs: { weight: 4, label: 'review' } });
  assert.match(edited, /\/\/ keep this/);
  graph = parse(edited);
  assert.deepEqual(graph.edges.map(e => e.attrs.weight), [2, 4, 2]);
  edited = visualEdit(edited, graph, { kind: 'node', id: 'b', name: 'review', attrs: { label: 'Review' } });
  graph = parse(edited);
  assert.equal(graph.nodes.has('b'), false);
  assert.equal(graph.edges[1].to, 'review');
  assert.equal(modelAttributes(graph, graph.nodes.get('review'), stylesheet(graph.attrs.model_stylesheet)).llm_model, 'best');
  edited = visualEdit(edited, graph, { kind: 'deleteNode', id: 'a' });
  assert.deepEqual(parse(edited).edges.map(e => [e.from, e.to]), [['review', 'end']]);
});

test('routing prefers matched conditions, then labels, suggestions and weighted lexical targets', () => {
  const graph = parse('digraph D { start -> c [label="[R] Review"] start -> b [weight=10] '
    + 'start -> a [weight=10] start -> z [condition="outcome=success && context.ready=true"] }');
  const edges = graph.outgoing.get('start');
  const outcome = { status: 'success', preferred_label: 'review', suggested_next_ids: ['b'] };
  assert.equal(selectEdge(edges, outcome, { ready: true }).to, 'z');
  assert.equal(selectEdge(edges, outcome, {}).to, 'c');
  assert.equal(selectEdge(edges, { ...outcome, preferred_label: '' }, {}).to, 'b');
  assert.equal(selectEdge(edges, success(), {}).to, 'a');
  assert.equal(condition('context.value="x && y" && context.none=""')(success(), { value: 'x && y' }), true);
  assert.throws(() => condition('outcome==success'));
  assert.throws(() => condition('outcome=success && '));
  assert.throws(() => parse('strict digraph D {}'));
  assert.ok(validate(graph).some(issue => issue.rule === 'edge_target_exists'));
});

test('goal gates route back after failure and human choices preserve keyboard accelerators', async t => {
  const graph = parse('digraph D { graph [goal="done"] start [shape=Mdiamond] end [shape=Msquare] '
    + 'task [prompt="Achieve $goal", goal_gate=true, retry_target=task, max_retries=1] gate [shape=hexagon] '
    + 'start -> task task -> end [condition="outcome=fail"] task -> gate '
    + 'gate -> end [label="[A] Approve"] gate -> task [label="[R] Revise"] }');
  let attempts = 0;
  const result = await runPipeline(graph, {
    logsRoot: await runArea(t), retryDelay: () => 0,
    backend: ({ prompt }) => {
      assert.match(prompt, /Achieve done/);
      attempts++;
      if (attempts === 1) return { status: 'retry' };
      if (attempts === 2) return { status: 'fail' };
      return 'Done';
    },
    ask: ({ choices }) => choices.find(choice => choice.key === 'A').id
  });
  assert.equal(result.outcome.status, 'success');
  assert.equal(attempts, 3);
  assert.equal(result.context['human.gate.selected'], 'A');
  assert.match(await fs.readFile(path.join(result.directory, 'task', 'response.md'), 'utf8'), /Done/);
});

test('cancellation resumes at the next stage from the last committed checkpoint', async t => {
  const graph = parse('digraph D { start [shape=Mdiamond] end [shape=Msquare] a [label=A] b [label=B] start -> a -> b -> end }');
  const options = { logsRoot: await runArea(t), fingerprint: 'same-source' };
  const abort = new AbortController();
  let directory;
  await assert.rejects(runPipeline(graph, {
    ...options, signal: abort.signal, onEvent: event => {
      if (event.type === 'pipeline-started') directory = event.directory;
      if (event.type === 'checkpoint' && event.node === 'a') abort.abort(new Error('test interruption'));
    }
  }), /test interruption/);
  const calls = [];
  const resumed = await runPipeline(graph, { ...options, resumeFrom: directory,
    backend: ({ node }) => { calls.push(node.id); return 'yes'; } });
  assert.equal(resumed.outcome.status, 'success');
  assert.deepEqual(calls, ['b']);
  const saved = JSON.parse(await fs.readFile(path.join(directory, 'checkpoint.json'), 'utf8'));
  assert.deepEqual(saved.completed_nodes, ['start', 'a', 'b', 'end']);
  assert.equal(saved.finished, true);
});

test('fan-out isolates branch context and fan-in selects the best successful branch', async t => {
  const graph = parse('digraph D { start [shape=Mdiamond] end [shape=Msquare] fork [shape=component, max_parallel=2] '
    + 'a [label=A] b [label=B] join [shape=tripleoctagon] start -> fork '
    + 'fork -> a -> join fork -> b -> join join -> end }');
  const seen = [];
  const result = await runPipeline(graph, {
    logsRoot: await runArea(t),
    backend: ({ node, context }) => {
      seen.push([node.id, context.branch]);
      if (node.id === 'a') return { status: 'success', context_updates: { branch: 'a' } };
      return { status: 'partial_success', context_updates: { branch: 'b' } };
    }
  });
  assert.equal(result.outcome.status, 'success');
  assert.equal(result.context['parallel.fan_in.best_id'], 'a');
  assert.equal(result.context.branch, undefined);
  assert.deepEqual(seen.sort(), [['a', undefined], ['b', undefined]]);
});

test('loop restart uses a fresh directory and passes the selected destination', async t => {
  const graph = parse('digraph D { start [shape=Mdiamond] end [shape=Msquare] a [label=A] '
    + 'start -> a [loop_restart=true] a -> end }');
  const directories = [];
  const result = await runPipeline(graph, { logsRoot: await runArea(t),
    onEvent: event => {
      if (['pipeline-started', 'pipeline-restarted'].includes(event.type)) directories.push(event.directory);
    }
  });
  assert.equal(result.outcome.status, 'success');
  assert.equal(new Set(directories).size, 2);
  assert.equal(result.directory, directories[1]);
});

test('manager observes a child and tool stage reads an attempt-local status file', async t => {
  const graph = parse('digraph D { graph [stack.child_dotfile="child.dot"] start [shape=Mdiamond] end [shape=Msquare] '
    + 'manager [shape=house, manager.poll_interval=1ms] tool [shape=parallelogram, tool_command="example"] '
    + 'start -> manager -> tool -> end }');
  const result = await runPipeline(graph, {
    logsRoot: await runArea(t),
    child: async ({ file, onEvent }) => {
      assert.equal(file, 'child.dot');
      onEvent({ type: 'stage-completed', node: 'child', status: 'success' });
      return { outcome: success() };
    },
    tool: async ({ command, stageDir }) => {
      assert.equal(command, 'example');
      await fs.writeFile(path.join(stageDir, 'status.json'), JSON.stringify(success({ published: true })));
      return 'tool stdout';
    }
  });
  assert.equal(result.outcome.status, 'success');
  assert.equal(result.context['stack.child.status'], 'completed');
  assert.equal(result.context['tool.output'], 'tool stdout');
  assert.equal(result.context.published, true);
});
