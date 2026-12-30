'use strict';

const { shapes, decode } = require('./dot');
const efforts = ['default','off','on','low','medium','high','max'];
const limits = {
  temperature: [0, 2], top_p: [0, 1], top_k: [0, 2147483647, true],
  max_tokens: [1, 2147483647, true], seed: [0, 2147483647, true], num_ctx: [1, 2147483647, true]
};
const modelKeys = ['llm_model','llm_provider','model_connection','ollama_url','reasoning_effort', ...Object.keys(limits)];
const fidelities = new Set(['full', 'truncate', 'compact', 'summary:low', 'summary:medium', 'summary:high']);

function condition(expression) {
  if (!expression?.trim()) return () => true;
  const clause = /\s*(outcome|preferred_label|context(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\s*(!=|=)\s*("(?:\\[\s\S]|[^"\\])*"|[+-]?\d+|[A-Za-z_][A-Za-z0-9_.:-]*)\s*(&&|$)/y;
  const terms = [];
  let offset = 0;
  while (offset < expression.length) {
    clause.lastIndex = offset;
    const match = clause.exec(expression);
    if (!match || (match[4] && !expression.slice(clause.lastIndex).trim())) {
      throw new Error('Invalid condition near ' + JSON.stringify(expression.slice(offset)));
    }
    const [, key, operator, raw] = match;
    terms.push({ key, operator, expected: raw.startsWith('"') ? decode(raw) : raw });
    offset = clause.lastIndex;
  }
  return (outcome, context) => terms.every(({ key, operator, expected }) => {
    const actual = key === 'outcome' ? outcome.status : key === 'preferred_label' ? outcome.preferred_label
      : context[key] ?? context[key.slice(8)];
    const equal = String(actual ?? '') === expected;
    return operator === '=' ? equal : !equal;
  });
}

function stylesheet(text = '') {
  const rules = [];
  const selectorPattern = /\s*(\*|#[A-Za-z_]\w*|\.[a-z0-9-]+|[A-Za-z_]\w*)\s*\{\s*/y;
  const declaration = /\s*(llm_model|llm_provider|reasoning_effort)\s*:\s*("(?:\\[\s\S]|[^"\\])*"|[^;\s{}]+)\s*(;|(?=\}))/y;
  let offset = 0;
  while (text.slice(offset).trim()) {
    selectorPattern.lastIndex = offset;
    const rule = selectorPattern.exec(text);
    if (!rule) throw new Error('Invalid model stylesheet selector at character ' + (offset + 1));
    const selector = rule[1];
    offset = selectorPattern.lastIndex;
    const properties = {};
    while (text[offset] !== '}') {
      declaration.lastIndex = offset;
      const entry = declaration.exec(text);
      if (!entry) throw new Error('Invalid model stylesheet declaration at character ' + (offset + 1));
      const [, key, raw] = entry;
      properties[key] = raw.startsWith('"') ? decode(raw) : raw;
      if (key === 'reasoning_effort' && !efforts.includes(properties[key])) {
        throw new Error('Invalid reasoning effort in model stylesheet');
      }
      offset = declaration.lastIndex;
      while (/\s/.test(text[offset] ?? '')) offset++;
    }
    if (!Object.keys(properties).length) throw new Error('Empty model stylesheet rule for ' + selector);
    offset++;
    const specificity = selector === '*' ? 0 : selector[0] === '#' ? 3 : selector[0] === '.' ? 2 : 1;
    rules.push({ selector, specificity, properties });
  }
  return rules.sort((a, b) => a.specificity - b.specificity);
}

function modelAttributes(graph, node, rules) {
  const values = {};
  for (const key of modelKeys) {
    if (graph.attrs[key] !== undefined) values[key] = graph.attrs[key];
  }
  for (const { selector, specificity, properties } of rules) {
    const matches = [true, (node.attrs.shape || 'box') === selector,
      node.classes.includes(selector.slice(1)), node.id === selector.slice(1)];
    if (matches[specificity]) Object.assign(values, properties);
  }
  for (const key of modelKeys) {
    if (node.attrs[key] !== undefined) values[key] = node.attrs[key];
  }
  return values;
}

function duration(value, fallback = 0) {
  if (value === undefined || value === '') return fallback;
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(String(value));
  if (!match) throw new Error('Invalid duration ' + value);
  const milliseconds = Number(match[1]) * ({ ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[match[2]] ?? 1);
  if (!Number.isSafeInteger(milliseconds) || milliseconds > 2147483647) throw new Error('Duration is out of range');
  return milliseconds;
}

function outputFileError(name) {
  if (typeof name !== 'string' || !name.trim()) return 'Set output_file to a filename such as implementation_plan.md.';
  if (/[\\/]/.test(name)) {
    if (name.split(/[\\/]/).includes('..')) return 'Parent traversal is not allowed.';
    name = name.split(/[\\/]/).pop();
  }
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name) || /[. ]$/.test(name) || name.startsWith('.')
    || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) || /\.dot$/i.test(name)) {
    return 'Choose a valid filename within scope, without a leading dot or a .dot extension.';
  }
}

function variableMappings(value) {
  const targets = new Set();
  return String(value ?? '').split(',').filter(pair => pair.trim()).map(pair => {
    const parts = pair.split('=').map(part => part.trim());
    const [from, to = from] = parts;
    if (parts.length > 2 || !/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(from) ||
        (!/^[A-Za-z_]\w*$/.test(to) && !(from === to && /^tool\.(stdout|stderr|output|exit_code|executed)$/.test(to))) ||
        ['__proto__','constructor','prototype','outcome','preferred_label','last_response','last_stage','current_node'].includes(to))
      throw new Error('Use a variable name or source=destination. Enter names without template syntax.');
    if (targets.has(to)) throw new Error('Duplicate destination variable ' + to);
    targets.add(to);
    return { from, to };
  });
}

function validate(graph, { handlers = [], rules = [] } = {}) {
  const diagnostics = [];
  const report = (rule, message, target, severity = 'error') => diagnostics.push({
    rule, message, severity, offset: target?.offset ?? graph.nameToken.start,
    node: target && 'declarations' in target ? target.id : undefined,
    edge: target && 'from' in target ? target.id : undefined
  });
  const warn = (rule, message, target) => report(rule, message, target, 'warning');
  const all = [...graph.nodes.values()];
  const starts = all.filter(node => node.type === 'start');
  const exits = all.filter(node => node.type === 'exit');
  if (starts.length !== 1) report('start_node', 'Expected exactly one start node.');
  if (exits.length !== 1) report('terminal_node', 'Expected exactly one exit node.');
  const visited = new Set();
  const queue = starts.map(n => n.id);
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    if (visited.has(id)) continue;
    visited.add(id);
    for (const edge of graph.outgoing.get(id)) queue.push(edge.to);
  }
  for (const edge of graph.edges) {
    if (!graph.nodes.get(edge.from).declarations.length || !graph.nodes.get(edge.to).declarations.length) {
      report('edge_target_exists', edge.from + ' → ' + edge.to + ' references an undeclared node.', edge);
    }
    if (starts.some(n => n.id === edge.to)) report('start_no_incoming', 'Start cannot have incoming edges.', edge);
    if (exits.some(n => n.id === edge.from)) report('exit_no_outgoing', 'Exit cannot have outgoing edges.', edge);
    try { condition(edge.attrs.condition); } catch (error) { report('condition_syntax', error.message, edge); }
    if (edge.attrs.weight !== undefined && !Number.isInteger(edge.attrs.weight)) {
      report('weight_type', 'Edge weight must be an integer.', edge);
    }
    checkFidelity(edge.attrs.fidelity, edge);
  }
  try { stylesheet(graph.attrs.model_stylesheet); } catch (error) { report('stylesheet_syntax', error.message); }
  const known = new Set([...Object.values(shapes), ...handlers]);
  function checkModel(attrs, node) {
    const prefix = node ? node.id + ' — ' : 'Workflow — ';
    if (attrs.model_connection && !['ollama','vscode'].includes(attrs.model_connection))
      report('model_connection', prefix + 'Choose VS Code or Ollama.', node);
    if (attrs.ollama_url) {
      try { require('./model-options').ollamaBase(attrs.ollama_url); }
      catch (error) { report('ollama_url', prefix + error.message, node); }
    }
    if (attrs.reasoning_effort && !efforts.includes(attrs.reasoning_effort))
      report('reasoning_effort', prefix + 'Unknown reasoning level.', node);
    for (const [key, [min,max,integer]] of Object.entries(limits)) {
      const value = attrs[key];
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
        report('model_option', prefix + key + ' must be ' + (integer ? 'an integer' : 'a number') + ' between ' + min + ' and ' + max + '.', node);
    }
  }
  checkModel(graph.attrs);
  checkFidelity(graph.attrs.default_fidelity);
  checkRetryTargets(graph.attrs);
  checkRetries(graph.attrs.default_max_retries ?? graph.attrs.default_max_retry);
  for (const node of all) {
    const attrs = node.attrs;
    if (node.type === 'codergen') checkModel(attrs, node);
    if (node.type === 'subgraph') {
      if (!/\.dot$/i.test(attrs.graph_file || '')) report('graph_file', node.id + ' — Choose a .dot workflow.', node);
      for (const key of ['inputs', 'outputs']) {
        try { variableMappings(attrs[key]); }
        catch (error) { report(key, node.id + ' ' + key + ' — ' + error.message, node); }
      }
    }
    if (attrs.output_variable || node.type === 'variable.set') {
      if (!/^[A-Za-z_]\w*$/.test(attrs.output_variable || '') ||
        ['__proto__','constructor','prototype','outcome','preferred_label','last_response','last_stage','current_node'].includes(attrs.output_variable))
        report('variable', node.id + ' — Set output_variable to a simple, non-reserved identifier.', node);
    }
    if (/^(file\.(read|edit|delete)|directory\.create)$/.test(node.type) && !attrs.path)
      report('path', node.id + ' — Specify a path.', node);
    if (['file.edit','file.search'].includes(node.type) && !attrs.search)
      report('search', node.id + ' — Enter literal search text.', node);
    if (node.type === 'file.write' || (node.type === 'codergen' && attrs.output_file)) {
      const issue = outputFileError(String(attrs.output_file ?? '').replace(/\$\{[^{}]+\}/g, 'variable'));
      if (issue) report('output_file', node.id + ' — ' + issue, node);
    }
    if (starts.length === 1 && !visited.has(node.id)) {
      warn('reachability', 'Node ' + node.id + ' is unreachable from start.', node);
    }
    if (!known.has(node.type)) warn('type_known', 'Unknown handler ' + node.type + '.', node);
    if (node.type === 'codergen' && !attrs.prompt && !attrs.label) {
      warn('prompt_on_llm_nodes', 'Add a prompt or label for ' + node.id + '.', node);
    }
    if (attrs.goal_gate === true && !attrs.retry_target && !attrs.fallback_retry_target
      && !graph.attrs.retry_target && !graph.attrs.fallback_retry_target) {
      warn('goal_gate_has_retry', 'No retry target for goal gate ' + node.id + '.', node);
    }
    checkFidelity(attrs.fidelity, node);
    checkRetryTargets(attrs, node);
    checkRetries(attrs.max_retries, node);
    try { duration(attrs.timeout); } catch (error) { report('timeout_type', error.message, node); }
  }
  return diagnostics.concat(rules.flatMap(rule => rule(graph)));

  function checkFidelity(value, target) {
    if (value && !fidelities.has(value)) warn('fidelity_valid', 'Unknown fidelity ' + value + '.', target);
  }
  function checkRetryTargets(attrs, target) {
    for (const key of ['retry_target', 'fallback_retry_target']) {
      if (attrs[key] && !graph.nodes.has(attrs[key])) {
        warn('retry_target_exists', key + ' references unknown node ' + attrs[key] + '.', target);
      }
    }
  }
  function checkRetries(value, target) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      report('retry_type', 'Retry count must be a nonnegative integer.', target);
    }
  }
}

const normalizeLabel = label => String(label ?? '').trim()
  .replace(/^(?:\[[A-Za-z0-9]\]\s*|[A-Za-z0-9](?:\)\s*|\s+-\s+))/, '').toLowerCase();
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function bestEdge(edges) {
  return [...edges].sort((a, b) => (b.attrs.weight ?? 0) - (a.attrs.weight ?? 0) || lexical(a.to, b.to))[0];
}
function selectEdge(edges, outcome, context) {
  const matched = edges.filter(edge => edge.attrs.condition && condition(edge.attrs.condition)(outcome, context));
  if (matched.length) return bestEdge(matched);
  const unconditional = edges.filter(edge => !edge.attrs.condition);
  if (outcome.selected_edge_id !== undefined) {
    const selected = unconditional.find(edge => edge.id === outcome.selected_edge_id);
    if (selected) return selected;
  }
  if (outcome.preferred_label) {
    const selected = unconditional.find(edge => normalizeLabel(edge.attrs.label) === normalizeLabel(outcome.preferred_label));
    if (selected) return selected;
  }
  for (const id of outcome.suggested_next_ids ?? []) {
    const selected = unconditional.find(edge => edge.to === id);
    if (selected) return selected;
  }
  return bestEdge(unconditional);
}

module.exports = { condition, stylesheet, modelAttributes, duration, validate, bestEdge, selectEdge, lexical, outputFileError, variableMappings };
