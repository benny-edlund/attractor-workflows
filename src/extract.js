'use strict';

const path = require('node:path');
const { parse, visualEdit, nodeText, formatAttrs, edgeText, freeId, reserved } = require('./dot');
const { validate, variableMappings } = require('./rules');

function variables(nodes, edges) {
  const reads = new Set(), writes = new Set();
  for (const { attrs, type } of nodes) {
    if (type === 'tool') for (const key of ['stdout','stderr','executed','exit_code','output']) writes.add('tool.' + key);
    if (attrs.output_variable) writes.add(attrs.output_variable);
    if (attrs.review_variable) reads.add(attrs.review_variable);
    if (type === 'subgraph') {
      for (const { from } of variableMappings(attrs.inputs)) reads.add(from);
      for (const { to } of variableMappings(attrs.outputs)) writes.add(to);
    }
    for (const value of Object.values(attrs)) {
      for (const [, name] of String(value).matchAll(/\$\{context\.((?:tool\.)?\w+)\}/g)) reads.add(name);
    }
  }
  for (const e of edges) {
    for (const [, name] of String(e.attrs.condition).matchAll(/\bcontext\.((?:tool\.)?\w+)\s*!?=/g)) reads.add(name);
  }
  return { reads, writes };
}

// Share a return for edges going to the same destination, unless they enter
// different branches of another extracted graph or restart the workflow.
function ports(edges) {
  const byKey = new Map(), byEdge = new Map(), taken = new Set();
  for (const e of edges) {
    const key = JSON.stringify([e.to,e.attrs.entry,e.attrs.loop_restart === true]);
    if (!byKey.has(key)) byKey.set(key, { edge:e, value:freeId(e.to,taken) });
    byEdge.set(e,byKey.get(key));
  }
  return { byEdge, all:[...byKey.values()], size:byKey.size };
}

function extract(source, items, file, parentDir, workspace = parentDir) {
  const graph = parse(source);
  const nodes = [...graph.nodes.values()];
  if (!items.every(n => graph.nodes.has(n.id) && Number.isFinite(n.x) && Number.isFinite(n.y)))
    throw new Error('Selection changed. Select the stages again.');
  // The outer workflow keeps its terminals, even when the marquee includes them.
  items = items.filter(n => !['start','exit'].includes(graph.nodes.get(n.id).type));
  const ids = new Set(items.map(n => n.id));
  const inside = nodes.filter(n => ids.has(n.id));
  const outside = nodes.filter(n => !ids.has(n.id));
  const incoming = graph.edges.filter(e => !ids.has(e.from) && ids.has(e.to));
  const outgoing = graph.edges.filter(e => ids.has(e.from) && !ids.has(e.to));
  const entries = ports(incoming);
  const exits = ports(outgoing);
  if (!entries.size || !exits.size) throw new Error('Select stages with a connection into and out of the group. Use Copy for disconnected nodes.');
  for (const n of [...nodes, graph]) {
    for (const target of [n.attrs.retry_target, n.attrs.fallback_retry_target]) {
      if (target && ids.has(n.id) !== ids.has(target))
        throw new Error('Retry target ' + target + ' crosses the selection. Include both stages or use a failure edge.');
    }
  }
  const inner = variables(inside, graph.edges.filter(e => ids.has(e.from)));
  const outer = variables(outside, graph.edges.filter(e => !ids.has(e.from)));
  const taken = new Set([...reserved, ...graph.nodes.keys(), ...inner.reads, ...inner.writes, ...outer.reads, ...outer.writes]);
  const label = path.basename(file).slice(0,-4);
  const base = label.replace(/\W+/g, '_').replace(/^(?=\d)/, '_') || 'workflow';
  const id = freeId(base, taken);
  const route = freeId(id + '_route', taken);
  const entry = entries.size > 1 && freeId(id + '_entry', taken);
  const inputs = [...inner.reads].filter(key => !inner.writes.has(key) || outer.writes.has(key));
  const outputs = [...inner.writes].filter(key => outer.reads.has(key) || outer.writes.has(key));
  const xs = items.map(n => n.x), ys = items.map(n => n.y);
  const left = Math.min(...xs), top = Math.min(...ys);
  const x = Math.round((left + Math.max(...xs))/2);
  const y = Math.round((top + Math.max(...ys))/2);
  const attrs = { shape:'doubleoctagon', type:'subgraph', label, graph_file:file,
    ...(inputs.length && { inputs:inputs.join(',') }), outputs:[...outputs,route].join(','),
    ...(entry && { entry_variable:entry }), return_route:route,
    ...(inside.some(n => ['codergen','wait.human','file.write','subgraph'].includes(n.type)) && { carry_model:true }),
    'ui.x':x, 'ui.y':y };
  const start = freeId('start', taken), end = freeId('end', taken);
  const returns = new Map();
  const defaults = { ...graph.attrs, label, rankdir:'TB' };
  delete defaults.retry_target;
  delete defaults.fallback_retry_target;
  const childDir = path.resolve(parentDir, path.dirname(file));
  const relative = target => path.relative(childDir, path.resolve(parentDir, target)).split(path.sep).join('/');
  if (path.relative(parentDir, childDir)) {
    const dir = path.relative(workspace, parentDir).split(path.sep).join('/');
    const root = '${workspaceFolder}' + (dir ? '/' + dir : '');
    defaults.workspace_root = (defaults.workspace_root || '${graphDir}').replace(/\$\{(graphDir|fileDirname)\}/g, () => root);
    if (defaults['stack.child_dotfile']) defaults['stack.child_dotfile'] = relative(defaults['stack.child_dotfile']);
  }
  const middle = Math.max(x-left+68, 68+(exits.size-1)*135);
  const bottom = Math.max(...ys)-top+360;
  const lines = ['graph' + formatAttrs(defaults), start + formatAttrs({shape:'Mdiamond',label:'Start','ui.x':middle,'ui.y':68})];
  for (const p of items) {
    const n = graph.nodes.get(p.id);
    const a = { ...n.attrs, 'ui.x':p.x-left+68, 'ui.y':p.y-top+214 };
    if (n.type === 'subgraph') a.graph_file = relative(a.graph_file);
    if (a['stack.child_dotfile']) a['stack.child_dotfile'] = relative(a['stack.child_dotfile']);
    lines.push(nodeText({ ...n, attrs:a }));
  }
  for (const { edge:{to}, value } of exits.all) {
    const pos = middle + (returns.size-(exits.size-1)/2)*270;
    const name = freeId('return_' + to, taken);
    returns.set(value,name);
    lines.push(name + formatAttrs({shape:'cylinder', label:'Return to ' + (graph.nodes.get(to).attrs.label || to),
      output_variable:route, value, 'ui.x':pos, 'ui.y':bottom}));
  }
  lines.push(end + formatAttrs({shape:'Msquare',label:'End','ui.x':middle,'ui.y':bottom+146}));
  for (const {edge, value} of entries.all) {
    lines.push(edgeText({from:start,to:edge.to}, {
      ...(entry && { condition:'context.' + entry + '=' + value }),
      ...(edge.attrs.entry && { entry:edge.attrs.entry })
    }));
  }
  for (const e of graph.edges) {
    if (!ids.has(e.from)) continue;
    if (ids.has(e.to)) lines.push(edgeText(e,e.attrs));
    else {
      const a = { ...e.attrs };
      delete a['ui.target'];
      delete a.loop_restart;
      if (!a.label && graph.nodes.get(e.from).type === 'wait.human') a.label = e.to;
      lines.push(edgeText({from:e.from,to:returns.get(exits.byEdge.get(e).value)},a));
    }
  }
  for (const from of returns.values()) lines.push(edgeText({from,to:end},{}));
  const child = 'digraph ' + id + ' {\n    ' + lines.join('\n    ') + '\n}\n';
  const parent = visualEdit(source, graph, {kind:'extractGroup', ids, id, attrs, rewire(e) {
    if (ids.has(e.to)) {
      if (ids.has(e.from)) return '';
      const a = { ...e.own };
      delete a['ui.target'];
      if (entry) a.entry = entries.byEdge.get(e).value;
      if (!e.attrs.label && graph.nodes.get(e.from).type === 'wait.human') a.label = e.to;
      return edgeText({from:e.from,to:id},a);
    }
    const port = exits.byEdge.get(e);
    if (port.edge !== e) return '';
    const a = { ...e.own, condition:'context.' + route + '=' + port.value };
    delete a['ui.source'];
    if (exits.size > 1 && !e.attrs.label) a.label = graph.nodes.get(e.to).attrs.label || e.to;
    return edgeText({from:id,to:e.to},a);
  }});
  for (const text of [child,parent]) {
    const issue = validate(parse(text)).find(d => d.severity === 'error');
    if (issue) throw new Error('Cannot extract selection. ' + issue.message);
  }
  return { id, parent, child };
}

module.exports = { extract };
