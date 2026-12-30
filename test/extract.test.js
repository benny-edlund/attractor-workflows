'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { parse, selectionText } = require('../src/dot');
const { extract } = require('../src/extract');
const { runPipeline } = require('../src/runner');

const items = (...ids) => ids.map((id,i) => ({id,x:i*300,y:100}));
const source = 'digraph Demo { graph [goal="Do it", llm_model="small"] start [shape=Mdiamond] done [shape=Msquare] ' +
  'pick [shape=hexagon] left [shape=cylinder,output_variable="result",value="A"] right [shape=cylinder,output_variable="result",value="B"] ' +
  'show [shape=hexagon,review_variable="result"] start -> pick pick -> left [label="First"] pick -> right [label="Second"] ' +
  'left -> show right -> show show -> done [label="OK"] }';

test('multiple entries, one shared destination, filename collisions and selected terminals', async t => {
  const logsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'extract-'));
  t.after(() => fs.rm(logsRoot,{recursive:true,force:true}));
  const result = extract(source,items('start','left','right','done'),'pick.dot', logsRoot);
  const parent = parse(result.parent), child = parse(result.child);
  assert.equal(result.id,'pick_2');
  assert.equal(parent.outgoing.get(result.id).length,1);
  assert.equal(child.attrs.llm_model,'small');
  assert.equal(child.attrs.goal,'Do it');
  assert.equal(parent.nodes.get('start').type,'start');
  for (const [choice, expected] of [['First','A'],['Second','B']]) {
    const seen = [];
    const run = await runPipeline(parent,{logsRoot,ask:async ({review}) => {
      if (!review) return choice;
      seen.push(review.text);
      return 'OK';
    },child:args => runPipeline(child,{logsRoot,initialContext:args.initialContext})});
    assert.equal(run.outcome.status,'success',run.outcome.failure_reason);
    assert.deepEqual(seen,[expected]);
  }
});

test('chained edges, nested file paths, class defaults and ordinary copy survive extraction', () => {
  const dot = 'digraph Demo { start [shape=Mdiamond] done [shape=Msquare] ' +
    'a [shape=doubleoctagon, graph_file="inner.dot"] b [shape=box] c [shape=box] ' +
    'start -> a -> b -> c -> done [weight=2] // keep me\n}';
  const group = items('a','b');
  const result = extract(dot,group,'children/My task.dot',process.cwd());
  const child = parse(result.child);
  assert.equal(child.attrs.workspace_root,'${workspaceFolder}');
  assert.equal(child.nodes.get('a').attrs.graph_file,'../inner.dot');
  assert.equal(child.outgoing.get('a')[0].attrs.weight,2);
  assert.match(result.parent,/keep me/);
  assert.deepEqual(parse(result.parent).edges.map(e => [e.from,e.to]),
    [['start','My_task'],['My_task','c'],['c','done']]);
  const copied = selectionText(parse(dot), group);
  assert.match(copied,/a -> b/);
  assert.doesNotMatch(copied,/start|return_|done/);
  assert.throws(() => extract(dot,items('start','done'),'x.dot',process.cwd()),/connection/);
});

test('failure guards are evaluated inside the child and tool diagnostics are exported', () => {
  const dot = 'digraph D { start [shape=Mdiamond] done [shape=Msquare] a [shape=box] b [shape=parallelogram,tool_command="build"] ' +
    'fix [shape=box,prompt="Fix ${context.tool.stderr}"] start -> a -> b b -> done [condition="outcome=success"] ' +
    'b -> fix [condition="outcome=fail && context.tool.executed=true"] fix -> done }';
  const result = extract(dot,items('a','b'),'compile.dot',process.cwd());
  assert.match(parse(result.parent).nodes.get(result.id).attrs.outputs,/tool.stderr/);
  assert.equal(parse(result.child).outgoing.get('b')[1].attrs.condition,'outcome=fail && context.tool.executed=true');
});
