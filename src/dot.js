'use strict';

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const keyPattern = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const valuePattern = /^[+-]?\d+(?:\.\d+|ms|[smhd])?$/;
const reserved = new Set(['graph', 'node', 'edge', 'subgraph', 'digraph', 'strict']);
const shapes = Object.freeze({
  Mdiamond: 'start', Msquare: 'exit', box: 'codergen', hexagon: 'wait.human',
  diamond: 'conditional', component: 'parallel', tripleoctagon: 'parallel.fan_in',
  parallelogram: 'tool', house: 'stack.manager_loop', doubleoctagon: 'subgraph', note: 'file.write',
  tab: 'file.read', folder: 'directory.list', box3d: 'directory.create',
  septagon: 'file.search', pentagon: 'file.edit', octagon: 'file.delete', cylinder: 'variable.set'
});
const record = () => Object.create(null);
const decode = raw => raw.slice(1, -1).replace(/\\(?:\r?\n|["\\nrtbf]|u[0-9a-f]{4})/gi, escape => {
  if (/\n/.test(escape)) return '';
  try { return JSON.parse('"' + escape + '"'); } catch { return escape; }
});
const literal = value => {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
};

class DotError extends Error {
  constructor(message, source, offset) {
    const lines = source.slice(0, offset).split(/\r\n|\r|\n/);
    super('Line ' + lines.length + ', column ' + (lines.at(-1).length + 1) + ': ' + message);
    this.offset = offset;
  }
}

function parse(source) {
  const tokenPattern = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|->|[{}[\],=;]|[+-]?\d+(?:\.\d+|ms|[smhd])?(?![\w.])|[A-Za-z_][A-Za-z0-9_.]*/y;
  const tokens = [];
  let offset = 0;
  while (offset < source.length) {
    tokenPattern.lastIndex = offset;
    const match = tokenPattern.exec(source);
    if (!match) throw new DotError('Unexpected character ' + JSON.stringify(source[offset]), source, offset);
    const raw = match[0];
    if (!/^(?:\s|\/\/|\/\*)/.test(raw)) tokens.push({ raw, start: offset, end: tokenPattern.lastIndex });
    offset = tokenPattern.lastIndex;
  }
  tokens.push({ raw: '', start: offset, end: offset });
  let index = 0;
  const peek = () => tokens[index];
  function take(test, expected) {
    const token = peek();
    if (!test(token.raw)) throw new DotError('Expected ' + expected, source, token.start);
    index++;
    return token;
  }
  const expect = raw => take(text => text === raw, JSON.stringify(raw));
  const id = () => take(raw => identifier.test(raw) && !reserved.has(raw), 'an identifier');
  function readValue() {
    const token = take(raw => raw.startsWith('"') || keyPattern.test(raw) || valuePattern.test(raw), 'an attribute value');
    const { raw } = token;
    if (raw.startsWith('"')) token.value = decode(raw);
    else if (raw === 'true' || raw === 'false') token.value = raw === 'true';
    else if (/^[+-]?\d+(?:\.\d+)?$/.test(raw)) {
      token.value = Number(raw);
      if (!Number.isFinite(token.value)) throw new DotError('Number is out of range', source, token.start);
    } else token.value = raw;
    return token;
  }
  function block() {
    const open = expect('[');
    const entries = [];
    while (peek().raw !== ']') {
      const key = take(raw => keyPattern.test(raw), 'an attribute name');
      expect('=');
      entries.push({ key, value: readValue() });
      if (peek().raw === ']') break;
      expect(',');
    }
    return { entries, start: open.start, end: expect(']').end };
  }
  function scope() {
    expect('{');
    const statements = [];
    while (peek().raw !== '}') {
      if (peek().raw === ';') { index++; continue; }
      const first = take(raw => keyPattern.test(raw), 'a statement or "}"');
      const statement = { kind: '', first, start: first.start, blocks: [] };
      if (first.raw === 'subgraph') {
        statement.kind = 'subgraph';
        if (peek().raw !== '{') statement.name = id().raw;
        statement.scope = scope();
      } else if (['graph', 'node', 'edge'].includes(first.raw) && peek().raw === '[') {
        statement.kind = first.raw + 'Attrs';
        while (peek().raw === '[') statement.blocks.push(block());
      } else if (peek().raw === '=') {
        statement.kind = 'assignment';
        expect('=');
        statement.value = readValue();
      } else {
        if (!identifier.test(first.raw) || reserved.has(first.raw)) throw new DotError('Invalid node ID', source, first.start);
        statement.ids = [first];
        while (peek().raw === '->') {
          index++;
          statement.ids.push(id());
        }
        statement.kind = statement.ids.length === 1 ? 'node' : 'edge';
        while (peek().raw === '[') statement.blocks.push(block());
      }
      statement.contentEnd = tokens[index - 1].end;
      statement.end = peek().raw === ';' ? expect(';').end : statement.contentEnd;
      statements.push(statement);
    }
    return { statements, close: expect('}') };
  }
  expect('digraph');
  const name = id();
  const ast = scope();
  if (peek().raw === ';') index++;
  expect('');
  return compile(name, ast);
}

const entriesOf = statement => statement.kind === 'assignment'
  ? [{ key: statement.first, value: statement.value }] : statement.blocks.flatMap(block => block.entries);
const attrsOf = statements => Object.assign(record(), Object.fromEntries(statements.flatMap(entriesOf)
  .map(({ key, value }) => [key.raw, value.value])));
const graphStatements = scope => scope.statements.filter(s => s.kind === 'graphAttrs' || s.kind === 'assignment');
const classNames = text => String(text ?? '').split(',').map(name => name.trim()).filter(Boolean);

function compile(name, ast) {
  const attrs = attrsOf(graphStatements(ast));
  const nodes = new Map();
  const edges = [];
  const statements = [];
  function visit(scope, nodeDefaults, edgeDefaults, classes) {
    for (const s of scope.statements) {
      statements.push(s);
      if (s.kind === 'nodeAttrs') nodeDefaults = { ...nodeDefaults, ...attrsOf([s]) };
      if (s.kind === 'edgeAttrs') edgeDefaults = { ...edgeDefaults, ...attrsOf([s]) };
      if (s.kind === 'subgraph') {
        const subattrs = attrsOf(graphStatements(s.scope));
        const derived = String(subattrs.label ?? '').toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
        visit(s.scope, nodeDefaults, edgeDefaults, derived ? [...classes, derived] : classes);
      }
      if (s.kind === 'node' || s.kind === 'edge') {
        for (const token of s.ids) {
          if (!nodes.has(token.raw)) nodes.set(token.raw, {
            id: token.raw, offset: token.start, defaults: nodeDefaults, declarations: [], classes: new Set(classes)
          });
          const node = nodes.get(token.raw);
          if (s.kind === 'node') {
            node.declarations.push(s);
            for (const cls of classes) node.classes.add(cls);
          }
        }
      }
      if (s.kind === 'edge') {
        const own = attrsOf([s]);
        for (let i = 0; i < s.ids.length - 1; i++) edges.push({
          id: edges.length, from: s.ids[i].raw, to: s.ids[i + 1].raw,
          offset: s.ids[i].start, own, attrs: Object.assign(record(), edgeDefaults, own), statement: s, index: i
        });
      }
    }
  }
  visit(ast, record(), record(), []);
  for (const node of nodes.values()) {
    node.own = attrsOf(node.declarations);
    node.attrs = Object.assign(record(), node.defaults, node.own);
    node.classes = [...new Set([...node.classes, ...classNames(node.attrs.class)])];
    node.type = node.attrs.type || (Object.hasOwn(shapes, node.attrs.shape) ? shapes[node.attrs.shape] : undefined)
      || (['start', 'Start'].includes(node.id) && !node.attrs.shape ? 'start' : undefined)
      || (['exit', 'end'].includes(node.id) && !node.attrs.shape ? 'exit' : 'codergen');
  }
  const outgoing = new Map([...nodes.keys()].map(id => [id, []]));
  for (const edge of edges) outgoing.get(edge.from).push(edge);
  return { name: name.raw, nameToken: name, ast, attrs, nodes, edges, statements, outgoing };
}

const formatAttrs = attrs => Object.keys(attrs).length
  ? ' [' + Object.entries(attrs).map(([key, value]) => key + '=' + literal(value)).join(', ') + ']' : '';

function visualEdit(source, graph, operation) {
  const changes = [];
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const replace = (start, end, text) => changes.push({ start, end, text });
  function append(text) {
    const offset = graph.ast.close.start;
    const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
    const ownLine = !source.slice(lineStart, offset).trim();
    const at = ownLine ? lineStart : offset;
    replace(at, at, (ownLine ? '' : eol) + '    ' + text + eol);
  }
  function checkId(id) {
    if (!identifier.test(id) || reserved.has(id)) throw new Error('Use a bare DOT identifier for the ID.');
  }
  function editAttributes(statements, old, next, add) {
    const pending = { ...next };
    const seen = new Set();
    for (const s of [...statements].reverse()) {
      if (s.kind === 'assignment' && !Object.hasOwn(next, s.first.raw)) {
        replace(s.start, s.end, '');
        continue;
      }
      if (s.kind === 'assignment') patchEntry(entriesOf(s)[0]);
      for (const block of [...s.blocks].reverse()) {
        if (block.entries.some(e => !Object.hasOwn(next, e.key.raw))) {
          const surviving = record();
          for (const e of [...block.entries].reverse()) {
            if (!Object.hasOwn(next, e.key.raw) || Object.hasOwn(surviving, e.key.raw)) continue;
            surviving[e.key.raw] = seen.has(e.key.raw) ? e.value.value : next[e.key.raw];
            seen.add(e.key.raw);
            delete pending[e.key.raw];
          }
          replace(block.start, block.end, formatAttrs(surviving).trimStart());
        } else {
          for (const e of [...block.entries].reverse()) patchEntry(e);
        }
      }
    }
    if (Object.keys(pending).length) add(pending);
    function patchEntry({ key, value }) {
      if (seen.has(key.raw)) return;
      seen.add(key.raw);
      delete pending[key.raw];
      if (old[key.raw] !== next[key.raw]) replace(value.start, value.end, literal(next[key.raw]));
    }
  }
  function removeStatement(statement) {
    const start = source.lastIndexOf('\n', statement.start - 1) + 1;
    const rest = /^[ \t]*\r?\n/.exec(source.slice(statement.end));
    if (rest && !source.slice(start, statement.start).trim()) replace(start, statement.end + rest[0].length, '');
    else replace(statement.start, statement.end, '');
  }
  function split(statement, transform) {
    const lineStart = source.lastIndexOf('\n', statement.start - 1) + 1;
    const indent = /^\s*/.exec(source.slice(lineStart, statement.start))[0];
    const text = graph.edges.filter(edge => edge.statement === statement).map(transform).filter(Boolean);
    if (!text.length && kind === 'extractGroup') return removeStatement(statement);
    replace(statement.start, statement.end, text.join(eol + indent));
  }
  const { kind, id, attrs = {} } = operation;
  for (const [key, value] of Object.entries(attrs)) {
    if (!keyPattern.test(key) || !['string', 'number', 'boolean'].includes(typeof value)
      || (typeof value === 'number' && !Number.isFinite(value))) throw new Error('Invalid attribute ' + key);
  }
  const node = graph.nodes.get(id);
  const edge = graph.edges[id];
  if (kind === 'verticalLayout') {
    editAttributes(graphStatements(graph.ast), graph.attrs, { ...graph.attrs, rankdir: 'TB' },
      more => append('graph' + formatAttrs(more)));
    for (const item of graph.nodes.values()) {
      const next = { ...item.own };
      delete next['ui.x'];
      delete next['ui.y'];
      editAttributes(item.declarations, item.own, next, () => {});
    }
  } else if (kind === 'graph') {
    checkId(operation.name);
    if (operation.name !== graph.name) replace(graph.nameToken.start, graph.nameToken.end, operation.name);
    editAttributes(graphStatements(graph.ast), graph.attrs, attrs, more => append('graph' + formatAttrs(more)));
  } else if (kind === 'addNode') {
    checkId(id);
    if (graph.nodes.has(id)) throw new Error('That node already exists.');
    append(id + formatAttrs(attrs));
  } else if (kind === 'node' && node) {
    if (operation.name !== undefined) {
      checkId(operation.name);
      if (operation.name !== id && graph.nodes.has(operation.name)) throw new Error('That node already exists.');
    }
    if (!node.declarations.length) append(id + formatAttrs(attrs));
    else editAttributes(node.declarations, node.own, attrs, more => {
      const at = node.declarations.at(-1).contentEnd;
      replace(at, at, formatAttrs(more));
    });
  } else if (kind === 'addGroup') {
    const group = parseFragment(operation.text);
    if (!Number.isFinite(operation.x) || !Number.isFinite(operation.y)) throw new Error('Invalid group position.');
    const lines = [];
    for (const n of group.nodes.values()) {
      if (graph.nodes.has(n.id)) throw new Error('That node already exists.');
      n.attrs['ui.x'] = Number(n.attrs['ui.x']) + operation.x;
      n.attrs['ui.y'] = Number(n.attrs['ui.y']) + operation.y;
      lines.push(nodeText(n));
    }
    for (const e of group.edges) lines.push(edgeText(e, e.attrs));
    append(lines.join(eol + '    '));
  } else if ((kind === 'deleteNode' && node) || kind === 'deleteGroup' || kind === 'extractGroup') {
    const ids = new Set(kind === 'deleteNode' ? [id] : operation.ids);
    for (const key of ids) {
      const item = graph.nodes.get(key);
      if (!item) throw new Error('Selection changed.');
      for (const s of item.declarations) removeStatement(s);
    }
    const incident = e => ids.has(e.from) || ids.has(e.to);
    for (const s of new Set(graph.edges.filter(incident).map(e => e.statement))) {
      split(s, e => !incident(e) ? edgeText(e, e.own) : kind === 'extractGroup' ? operation.rewire(e) : '');
    }
    if (kind === 'extractGroup') append(id + formatAttrs(attrs) + ';');
  } else if (kind === 'addEdge' && node && graph.nodes.has(operation.to)) {
    append(edgeText({ from: id, to: operation.to }, attrs));
  } else if ((kind === 'edge' || kind === 'deleteEdge') && edge) {
    const s = edge.statement;
    if (kind === 'edge' && s.ids.length === 2) {
      editAttributes([s], edge.own, attrs, more => replace(s.contentEnd, s.contentEnd, formatAttrs(more)));
    } else {
      split(s, e => e === edge && kind === 'deleteEdge' ? '' : edgeText(e, e === edge ? attrs : e.own));
    }
  } else throw new Error('The selected graph element no longer exists.');
  const edited = changes.sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce((text, change) => text.slice(0, change.start) + change.text + text.slice(change.end), source);
  if (kind === 'node' && operation.name !== undefined && operation.name !== id) {
    return renameNode(edited, id, operation.name);
  }
  return edited;
}

function renameNode(source, id, name) {
  const replacements = [];
  const graph = parse(source);
  for (const statement of graph.statements) {
    for (const token of statement.ids ?? []) {
      if (token.raw === id) replacements.push({ ...token, text: name });
    }
    if (statement.kind === 'graphAttrs' || statement.kind === 'assignment' || statement.kind === 'nodeAttrs' || statement.kind === 'node') {
      for (const { key, value } of entriesOf(statement)) {
        if (['retry_target', 'fallback_retry_target', 'human.default_choice'].includes(key.raw) && value.value === id) {
          replacements.push({ ...value, text: literal(name) });
        }
      }
    }
  }
  // Keep ID selectors on the renamed stage. Strings inside property values are consumed as a unit.
  const selectors = /"(?:\\[\s\S]|[^"\\])*"|(?:^|(?<=\}))\s*#([A-Za-z_]\w*)(?=\s*\{)/g;
  for (const statement of graphStatements(graph.ast)) {
    for (const { key, value } of entriesOf(statement)) {
      if (key.raw !== 'model_stylesheet' || typeof value.value !== 'string') continue;
      const updated = value.value.replace(selectors, (match, selector) => selector === id ? match.replace('#' + id, '#' + name) : match);
      if (updated !== value.value) replacements.push({ ...value, text: literal(updated) });
    }
  }
  return replacements.sort((a, b) => b.start - a.start)
    .reduce((text, token) => text.slice(0, token.start) + token.text + text.slice(token.end), source);
}

function edgeText(edge, attrs) {
  return edge.from + ' -> ' + edge.to + formatAttrs(attrs) + ';';
}

function nodeText(node) {
  // Preserve inherited attributes when transferring a stage to a different graph.
  const attrs = { ...node.attrs };
  if (node.classes.length) attrs.class = node.classes.join(',');
  if (!attrs.shape && !attrs.type && node.type !== 'codergen') attrs.type = node.type;
  return node.id + formatAttrs(attrs) + ';';
}

function parseFragment(text) {
  const invalid = 'Paste requires DOT node declarations and optionally connections between them.';
  let graph;
  try {
    graph = parse('digraph Clipboard {\n' + text + '\n}');
  } catch {
    throw new Error(invalid);
  }
  if (!graph.nodes.size || graph.statements.some(s => !['node','edge'].includes(s.kind)) ||
      [...graph.nodes.values()].some(n => !n.declarations.length)) throw new Error(invalid);
  return graph;
}

function freeId(base, taken) {
  let id = base;
  for (let i=2; taken.has(id); i++) id = base + '_' + i;
  taken.add(id);
  return id;
}

function selectionText(graph, items) {
  const ids = new Set(items.map(n => n.id));
  const lines = [];
  const left = Math.min(...items.map(n => n.x));
  const top = Math.min(...items.map(n => n.y));
  for (const { id, x, y } of items) {
    const node = graph.nodes.get(id);
    if (!node || !Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Selection changed.');
    const attrs = { ...node.attrs, 'ui.x': x-left+68, 'ui.y': y-top+214 };
    lines.push(nodeText({ ...node, attrs }));
  }
  for (const e of graph.edges) {
    if (ids.has(e.from) && ids.has(e.to)) lines.push(edgeText(e, e.attrs));
  }
  return lines.join('\n');
}

function clipboardContent(text, target) {
  const graph = parseFragment(text);
  const nodes = [...graph.nodes.values()];
  if (nodes.length === 1 && !graph.edges.length) return { node: { id:nodes[0].id, attrs:nodes[0].attrs } };
  const taken = new Set(target.nodes.keys());
  const ids = new Map(nodes.map(n => [n.id, freeId(n.id, taken)]));
  const xs = nodes.map(n => Number.isFinite(n.attrs['ui.x']) ? n.attrs['ui.x'] : 0);
  const ys = nodes.map((n,i) => Number.isFinite(n.attrs['ui.y']) ? n.attrs['ui.y'] : i*146);
  const left = Math.min(...xs), top = Math.min(...ys);
  const lines = nodes.map((node,i) => {
    const attrs = { ...node.attrs, 'ui.x':xs[i]-left, 'ui.y':ys[i]-top };
    for (const key of ['retry_target','fallback_retry_target','human.default_choice']) {
      if (ids.has(attrs[key])) attrs[key] = ids.get(attrs[key]);
    }
    return nodeText({ ...node, id:ids.get(node.id), attrs });
  });
  for (const e of graph.edges) lines.push(edgeText({ from:ids.get(e.from), to:ids.get(e.to) }, e.attrs));
  return { group: { text:lines.join('\n'), ids:[...ids.values()], dx:Math.max(...xs)-left, dy:Math.max(...ys)-top } };
}

module.exports = { parse, visualEdit, shapes, DotError, decode, nodeText, clipboardContent, selectionText,
  formatAttrs, edgeText, freeId, reserved };
