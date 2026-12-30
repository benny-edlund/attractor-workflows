'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { parse } = require('../src/dot');
const { runPipeline } = require('../src/runner');
const { extract } = require('../src/extract');

for (const automatic of [false, true]) for (const failure of ['none', 'msvc', 'mingw', 'verify', 'denied']) {
  test((automatic ? 'extracted' : 'manual') + ' build subgraph with failure at ' + failure, async t => {
    const logsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'build-review-'));
    t.after(() => fs.rm(logsRoot, { recursive: true, force: true }));
    const reviews = [], writes = [];
    let failed = false;
    const read = file => fs.readFile(path.join(__dirname, '../examples', file), 'utf8');
    const files = new Map();
    if (automatic) {
      const items = ['choose','msvc','mingw','verify','repair'].map((id,i) => ({id,x:i*200,y:i*100}));
      const result = extract(await read('BuildWithSubgraph.dot'), items, 'Build.dot', logsRoot);
      files.set('ReviewBuild.dot',result.parent);
      files.set('Build.dot',result.child);
      const call = parse(result.parent).nodes.get(result.id);
      assert.equal(call.attrs.inputs, 'compiler,source');
      assert.equal(call.attrs.outputs, 'source,Build_route');
    }
    async function run(file, initialContext, initialModel) {
      const graph = parse(files.get(file) ?? await read(file));
      return runPipeline(graph, {
        logsRoot, initialContext, mode: 'live', maxStages: 25,
        initialModel, child: args => run(args.file, args.initialContext, args.initialModel),
        files: async () => 'sample plan',
        writeOutput: async (name, text) => { writes.push(text); return name; },
        backend: async ({ node }) => node.id === 'generate' ? 'original' : 'corrected',
        ask: async ({ review }) => { reviews.push(review); return 'Approve'; },
        tool: async ({ node }) => {
          if (node.id === 'check') return failure === 'msvc' ? 'cl.exe' : 'g++.exe';
          if (failure === 'denied') throw new Error('Command declined');
          if (!failed && node.id === failure) {
            failed = true;
            return { exitCode: 1, stderr: 'diagnostics' };
          }
          return 'Hello, World!';
        }
      });
    }
    const result = await run('ReviewBuild.dot');
    if (failure === 'denied') {
      assert.equal(result.outcome.status, 'fail');
      assert.match(result.outcome.failure_reason, /declined/);
    } else {
      assert.equal(result.outcome.status, 'success', result.outcome.failure_reason);
      if (automatic) assert.equal(result.context.Build_route, 'done');
      else assert.equal(result.context.route, 'verified');
    }
    const expected = ['none', 'denied'].includes(failure) ? ['original'] : ['original', 'corrected'];
    assert.deepEqual(reviews.map(review => review.text), expected);
    assert.ok(reviews.every(review => review.code));
    assert.deepEqual(writes, expected);
  });
}
