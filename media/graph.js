'use strict';

const vscode = acquireVsCodeApi();
const app = document.getElementById('app');
const NS = 'http://www.w3.org/2000/svg';
const stageTypes = {
  doubleoctagon: ['Subgraph', '⊞'],
  tab: ['Read file', '⇧'], septagon: ['Search files', '⌕'], folder: ['List directory', '☷'],
  box3d: ['Create directory', '+'], pentagon: ['Edit file', '✎'], octagon: ['Delete file', '×'],
  cylinder: ['Set variable', '='],
  Mdiamond: ['Start', '◇'], box: ['Model task', '▣'], hexagon: ['Human gate', '⬡'],
  diamond: ['Condition', '◆'], component: ['Parallel', '⑂'], tripleoctagon: ['Fan-in', '⊕'],
  note: ['Write file', '⇩'], parallelogram: ['Shell tool', '›_'], house: ['Manager', '⌂'], Msquare: ['Exit', '■']
};
const icons = Object.fromEntries(Object.entries(stageTypes).map(([shape, [title, symbol]]) => [title, symbol]));
const nodeTitles = { start: 'Start', codergen: 'Model task', 'wait.human': 'Human gate', conditional: 'Condition',
  subgraph: 'Subgraph',
  'file.read': 'Read file', 'file.search': 'Search files', 'file.edit': 'Edit file', 'file.delete': 'Delete file',
  'directory.list': 'List directory', 'directory.create': 'Create directory', 'variable.set': 'Set variable',
  parallel: 'Parallel', 'parallel.fan_in': 'Fan-in', 'file.write': 'Write file', tool: 'Shell tool', 'stack.manager_loop': 'Manager', exit: 'Exit' };
const generation = { temperature: 'Temperature', top_p: 'Top P', top_k: 'Top K',
  max_tokens: 'Max output tokens', seed: 'Seed', num_ctx: 'Context size (tokens)' };
const modelLabels = { model_connection: 'Model connection', ollama_url: 'Ollama URL', llm_model: 'Model ID',
  reasoning_effort: 'Reasoning', ...generation };
const shortcuts = {
  graph: ['label', 'goal', 'rankdir', ...Object.keys(modelLabels), 'llm_provider', 'model_stylesheet', 'default_max_retries', 'retry_target',
    'fallback_retry_target', 'default_fidelity', 'default_thread_id', 'stack.child_dotfile'],
  node: ['shape', 'type', 'label', 'prompt', 'max_retries', 'timeout', 'goal_gate', 'retry_target', 'fallback_retry_target',
    'fidelity', 'thread_id', 'llm_model', 'llm_provider', 'reasoning_effort', 'class', 'allow_partial', 'auto_status',
    'tool_command', 'human.default_choice', 'join_policy', 'max_parallel', 'manager.actions', 'manager.poll_interval',
    'manager.max_cycles', 'manager.stop_condition', 'manager.steer_prompt', 'stack.child_autostart'],
  edge: ['label', 'condition', 'weight', 'fidelity', 'thread_id', 'loop_restart']
};
const numeric = new Set([...Object.keys(generation),'default_max_retries', 'max_retries', 'weight', 'max_parallel', 'manager.max_cycles', 'ui.x', 'ui.y']);
const boolean = new Set(['recursive', 'prompt_only', 'goal_gate', 'auto_status', 'allow_partial', 'loop_restart', 'stack.child_autostart']);
const stageFields = {
  'wait.human': ['review_variable', 'output_format'],
  subgraph: ['graph_file', 'inputs', 'outputs'],
  codergen: ['prompt','prompt_only','model_connection','ollama_url','llm_model','reasoning_effort',...Object.keys(generation),
    'output_variable','output_file','output_format'],
  tool: ['tool_command','output_variable','tool_input','simulated_output'],
  'file.write': ['output_file','content','output_variable','overwrite'],
  'file.read': ['path','output_variable'], 'file.delete': ['path','output_variable'],
  'directory.create': ['path','output_variable'],
  'file.edit': ['path','search','replacement','output_variable'],
  'directory.list': ['path','recursive','include','exclude','output_variable'],
  'file.search': ['path','search','recursive','include','exclude','output_variable'],
  'variable.set': ['output_variable','value']
};
let data = {};
let selection = { kind: 'graph' };
let connectFrom;
let drafts;
let pending;
let propertyEdit;
let propertyTimer;
let dirty = false;
let deferred = [];
let zoom = 1;
let autoFit = true;
let camera;
let newStage;
let extractedStage;
let pastedGroup;
let areaMode = false;
let approvedVersion;
const nodeWidth = 172, nodeHeight = 64;
let inspectorWidth = 270;
let trayHeight = 128;
let tab = 'checks';
let message = '';
let drag;
const positions = new Map();

function element(tag, cls, content) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (content !== undefined) el.textContent = content;
  return el;
}
function svg(tag, attrs = {}) {
  const el = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
}
function button(text, action, cls = '', disabled = false, title = text) {
  const el = element('button', cls, text);
  el.type = 'button';
  el.title = title;
  el.disabled = disabled;
  el.addEventListener('click', action);
  return el;
}
function dropdown(values, label) {
  const select = element('select');
  select.setAttribute('aria-label', label);
  for (const [value, label] of values) {
    const option = element('option', '', label);
    option.value = value;
    select.append(option);
  }
  return select;
}

const header = element('header', 'header');
const workspace = element('main', 'workspace');
const graphPane = element('section', 'graph-pane');
const graphTools = element('div', 'graph-tools');
const viewport = element('div', 'viewport');
viewport.setAttribute('aria-label', 'Workflow graph');
const zoomTools = element('div', 'zoom');
const inspector = element('aside', 'inspector');
const splitter = element('div', 'splitter');
splitter.setAttribute('role', 'separator');
splitter.setAttribute('aria-label', 'Resize properties panel');
splitter.setAttribute('aria-orientation', 'vertical');
splitter.setAttribute('tabindex', '0');
const tray = element('section', 'tray');
const traySplitter = element('div', 'tray-splitter');
traySplitter.setAttribute('role', 'separator');
traySplitter.setAttribute('aria-label', 'Resize Checks and Run log panel');
traySplitter.setAttribute('aria-orientation', 'horizontal');
traySplitter.setAttribute('tabindex', '0');
const statusBar = element('div', 'status-bar');
statusBar.setAttribute('aria-live', 'polite');
const empty = element('div', 'empty');
app.append(header, workspace, traySplitter, tray, statusBar);
workspace.append(graphPane, splitter, inspector);
graphPane.append(graphTools, viewport, zoomTools);
const reviewDialog = element('dialog', 'review-dialog');
reviewDialog.setAttribute('aria-labelledby', 'review-title');
reviewDialog.addEventListener('cancel', event => event.preventDefault());
app.append(reviewDialog);

function reviewMarkdown(text) {
  // Some models wrap a complete plan, including its code samples, in a Markdown fence.
  const wrapper = text.trim().match(/^(#[^\n]*\.md[ \t]*\r?\n\s*)?(\x60{3,}|~{3,})[ \t]*(?:markdown|md)[ \t]*\r?\n([\s\S]*)\r?\n\2$/i);
  if (!wrapper) return text;
  const [, heading, fence, body] = wrapper;
  let nested = false;
  for (const line of body.split(/\r?\n/)) {
    const marker = line.trim();
    if (!marker.startsWith(fence)) continue;
    if (marker === fence && !nested) return text; // A standalone example ended early.
    nested = marker !== fence;
  }
  return (heading || '') + body;
}

function renderReview(question) {
  if (!question) {
    if (reviewDialog.open) {
      reviewDialog.close();
      reviewDialog.replaceChildren();
    }
    return;
  }
  if (reviewDialog.open && reviewDialog.dataset.question === question.id) return;
  reviewDialog.dataset.question = question.id;
  const heading = element('div', 'review-heading');
  const title = element('h2', '', question.title);
  title.id = 'review-title';
  heading.append(title);
  if (question.review) heading.append(element('p', 'quiet', 'Output from ' + question.review.label));
  const content = element('div', 'review-content', question.review?.text ?? 'Choose the next stage.');
  if (question.review?.code) {
    content.replaceChildren(element('pre', '', question.review.text));
    content.classList.add('markdown');
  } else if (question.review?.text) {
    try {
      const md = new window.markdownit({ html: false, linkify: false });
      md.validateLink = url => /^https?:\/\//i.test(url);
      md.renderer.rules.image = (tokens, index) => md.utils.escapeHtml(tokens[index].content);
      content.innerHTML = md.render(reviewMarkdown(question.review.text));
      content.classList.add('markdown');
    } catch (error) {
      console.warn('Showing plain text because Markdown rendering failed', error);
    }
  }
  content.tabIndex = 0;
  const actions = element('div', 'review-actions');
  actions.append(button('Stop run', () => send('cancel'), 'danger'));
  for (const choice of question.choices) {
    actions.append(button(choice.label, () => {
      send('answer', { question: question.id, choice: choice.id });
    }, '', false, 'Continue to ' + choice.to));
  }
  reviewDialog.replaceChildren(heading, content, actions);
  if (!reviewDialog.open) reviewDialog.showModal();
  content.focus();
}

const send = (type, args = {}) => vscode.postMessage({ type, ...args });
function resizeInspector(width) {
  const max = Math.max(235, Math.min(640, workspace.clientWidth - 300));
  inspectorWidth = Math.max(210, Math.min(max, width));
  workspace.style.setProperty('--inspector-width', inspectorWidth + 'px');
  splitter.setAttribute('aria-valuemin', '210');
  splitter.setAttribute('aria-valuemax', String(max));
  splitter.setAttribute('aria-valuenow', String(Math.round(inspectorWidth)));
}
splitter.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  event.preventDefault();
  splitter.setPointerCapture(event.pointerId);
  const move = moveEvent => resizeInspector(workspace.getBoundingClientRect().right - moveEvent.clientX);
  const finish = () => {
    splitter.removeEventListener('pointermove', move);
    splitter.removeEventListener('pointerup', finish);
    splitter.removeEventListener('pointercancel', finish);
  };
  splitter.addEventListener('pointermove', move);
  splitter.addEventListener('pointerup', finish);
  splitter.addEventListener('pointercancel', finish);
});
splitter.addEventListener('keydown', event => {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    resizeInspector(inspectorWidth + (event.key === 'ArrowLeft' ? 20 : -20));
  } else if (event.key === 'Home') {
    event.preventDefault();
    resizeInspector(210);
  } else if (event.key === 'End') {
    event.preventDefault();
    resizeInspector(640);
  }
});
window.addEventListener('resize', () => resizeInspector(inspectorWidth));
resizeInspector(inspectorWidth);
function resizeTray(height) {
  const max = Math.max(96, Math.min(560, Math.floor(window.innerHeight * 0.62)));
  trayHeight = Math.max(72, Math.min(max, height));
  app.style.setProperty('--tray-height', trayHeight + 'px');
  traySplitter.setAttribute('aria-valuemin', '72');
  traySplitter.setAttribute('aria-valuemax', String(max));
  traySplitter.setAttribute('aria-valuenow', String(Math.round(trayHeight)));
}
traySplitter.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  event.preventDefault();
  traySplitter.setPointerCapture(event.pointerId);
  const startHeight = tray.getBoundingClientRect().height;
  const move = moveEvent => resizeTray(startHeight + event.clientY - moveEvent.clientY);
  const finish = () => {
    traySplitter.removeEventListener('pointermove', move);
    traySplitter.removeEventListener('pointerup', finish);
    traySplitter.removeEventListener('pointercancel', finish);
  };
  traySplitter.addEventListener('pointermove', move);
  traySplitter.addEventListener('pointerup', finish);
  traySplitter.addEventListener('pointercancel', finish);
});
traySplitter.addEventListener('keydown', event => {
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault();
    resizeTray(trayHeight + (event.key === 'ArrowUp' ? 24 : -24));
  } else if (event.key === 'Home') {
    event.preventDefault();
    resizeTray(72);
  } else if (event.key === 'End') {
    event.preventDefault();
    resizeTray(560);
  }
});
window.addEventListener('resize', () => resizeTray(trayHeight));
resizeTray(trayHeight);
// Keep a single write in flight. New input stays in the focused field until
// VS Code confirms the document version against which the next edit can run.
function propertyChanged(immediate = false) {
  dirty = true;
  message = '';
  clearTimeout(propertyTimer);
  if (immediate) flushProperties();
  else propertyTimer = setTimeout(flushProperties, 350);
}
function flushProperties() {
  clearTimeout(propertyTimer);
  propertyTimer = undefined;
  if (!dirty || propertyEdit || !drafts) return;
  const item = resolveSelection();
  if (!item) return;
  const { kind } = selection;
  const operation = { kind, id: item.id, name: drafts.name, attrs: { ...drafts.attrs } };
  dirty = false;
  propertyEdit = { id: crypto.randomUUID(), operation };
  send('edit', { version: data.version, editId: propertyEdit.id, operation });
}
function afterProperties(action) {
  flushProperties();
  if (propertyEdit) deferred.push(action);
  else action();
}
window.addEventListener('blur', flushProperties);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushProperties();
});
window.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 's') {
    event.preventDefault();
    afterProperties(() => send('save'));
  }
});
function edit(operation) {
  if (pending) return;
  pending = crypto.randomUUID();
  message = '';
  send('edit', { version: data.version, editId: pending, operation });
  renderChrome();
  renderInspector();
}
function resolveSelection() {
  if (selection.kind === 'group') return selection.ids.every(id => data.graph?.nodes.some(n => n.id === id)) ? selection : undefined;
  if (selection.kind === 'node') return data.graph?.nodes.find(n => n.id === selection.id);
  if (selection.kind === 'edge') {
    if (selection.version !== data.version) {
      const candidates = data.graph?.edges.filter(e => e.from === selection.from && e.to === selection.to) ?? [];
      return candidates[selection.ordinal];
    }
    return data.graph?.edges.find(e => e.id === selection.id);
  }
  return data.graph;
}
function select(kind, id) {
  if (dirty || propertyEdit) return afterProperties(() => select(kind, id));
  const item = kind === 'edge' ? data.graph.edges.find(e => e.id === id) : undefined;
  const ordinal = item && data.graph.edges.filter(edge => edge.id < id && edge.from === item.from && edge.to === item.to).length;
  selection = { kind, id, version: data.version, from: item?.from, to: item?.to, ordinal };
  if (kind === 'group') selection = { kind, ids: id };
  drafts = undefined;
  if (kind === 'node' && resolveSelection()?.type === 'codergen') tab = 'stage';
  renderTray();
  renderInspector();
  draw();
  renderChrome();
}

function insertNode(base, attrs) {
  if (!data.graph || pending) return;
  const ids = new Set(data.graph.nodes.map(n => n.id));
  let id = base;
  for (let suffix = 2; ids.has(id); suffix++) id = base + '_' + suffix;
  const { x, y } = placement();
  connectFrom = undefined;
  autoFit = false;
  newStage = id;
  edit({ kind: 'addNode', id, attrs: { ...attrs, 'ui.x': x, 'ui.y': y } });
}

function graphAction(action) {
  afterProperties(() => {
    if (!data.graph || pending) return;
    const current = resolveSelection();
    if (current && selection.kind === 'group' && ['copy','save','delete'].includes(action)) {
      const ids = selection.ids;
      if (action === 'delete') {
        selection = { kind: 'graph' };
        drafts = undefined;
        edit({ kind: 'deleteGroup', ids });
      } else {
        const items = ids.map(id => ({ id, x: positions.get(id).x, y: positions.get(id).y }));
        send(action + '-group', { items, version: data.version });
      }
      return;
    }
    if (action === 'connect') {
      areaMode = false;
      connectFrom = connectFrom !== undefined ? undefined : selection.kind === 'node' ? selection.id : '';
      renderChrome();
      draw();
    } else if (action === 'paste') send('paste-node', { version: data.version });
    else if (action === 'copy' && current && selection.kind === 'node') {
      send('copy-node', { id: current.id, version: data.version });
    } else if (action === 'delete' && current && ['node','edge'].includes(selection.kind)) {
      const kind = selection.kind === 'node' ? 'deleteNode' : 'deleteEdge';
      selection = { kind: 'graph' };
      drafts = undefined;
      connectFrom = undefined;
      edit({ kind, id: current.id });
    }
  });
}

const canvasMenu = element('div', 'canvas-menu');
canvasMenu.setAttribute('role', 'menu');
canvasMenu.hidden = true;
document.body.append(canvasMenu);
function dismissMenu() {
  canvasMenu.hidden = true;
}
viewport.tabIndex = 0;
viewport.addEventListener('contextmenu', event => {
  event.preventDefault();
  event.stopPropagation();
  if (!data.graph || drag || pending || reviewDialog.open) return;
  const card = event.target.closest('.node');
  const edge = event.target.closest('.transition');
  const kind = card ? 'node' : edge ? 'edge' : 'graph';
  const id = card ? card.dataset.id : edge ? Number(edge.dataset.id) : undefined;
  const group = selection.kind === 'group' && kind === 'node' && selection.ids.includes(id);
  afterProperties(() => {
    if (!data.graph || pending) return;
    connectFrom = undefined;
    areaMode = false;
    if (!group) select(kind, id);
    const entries = [];
    function add(action, label) {
      const item = button(label, () => {
        dismissMenu();
        viewport.focus({ preventScroll: true });
        graphAction(action);
      });
      item.setAttribute('role', 'menuitem');
      entries.push(item);
    }
    if (group) {
      add('delete', 'Delete');
      add('copy', 'Copy');
      add('save', 'Save as');
    } else if (kind === 'node') {
      add('connect', 'Connect');
      add('copy', 'Copy');
    }
    if (!group && kind !== 'edge') add('paste', 'Paste');
    if (!group && kind !== 'graph') add('delete', 'Delete');
    canvasMenu.replaceChildren(...entries);
    canvasMenu.hidden = false;
    canvasMenu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - canvasMenu.offsetWidth - 4)) + 'px';
    canvasMenu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - canvasMenu.offsetHeight - 4)) + 'px';
    entries[0].focus({ preventScroll: true });
  });
});
document.addEventListener('pointerdown', event => {
  if (!canvasMenu.contains(event.target)) dismissMenu();
}, true);
window.addEventListener('blur', dismissMenu);
viewport.addEventListener('wheel', dismissMenu);
canvasMenu.addEventListener('keydown', event => {
  if (event.key === 'Escape' || event.key === 'Tab') {
    dismissMenu();
    viewport.focus({ preventScroll: true });
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const items = [...canvasMenu.children];
    const index = items.indexOf(document.activeElement);
    items[(index + items.length + (event.key === 'ArrowUp' ? -1 : 1)) % items.length].focus();
  } else return;
  event.preventDefault();
  event.stopPropagation();
});
window.addEventListener('keydown', event => {
  if (pending || drag || reviewDialog.open || !canvasMenu.hidden || event.altKey || event.shiftKey ||
      (!viewport.contains(event.target) && event.target !== document.body) ||
      !window.getSelection().isCollapsed) return;
  const key = event.key.toLowerCase();
  const action = event.ctrlKey || event.metaKey
    ? (key === 'c' && ['node','group'].includes(selection.kind) ? 'copy' : key === 'v' ? 'paste' : '')
    : (key === 'delete' && selection.kind !== 'graph' ? 'delete' : '');
  if (!action || event.repeat) return;
  event.preventDefault();
  graphAction(action);
});

function renderChrome() {
  const graph = data.graph;
  const issueCount = data.issues?.length ?? 0;
  const blocked = !graph || pending || data.issues?.some(i => i.severity === 'error');
  const identity = element('div', 'identity');
  const title = element('strong', '', graph?.attrs.label || graph?.name || 'Attractor');
  const subtitle = graph ? graph.nodes.length + ' stages · ' + graph.edges.length + ' transitions' : 'Workflow editor';
  identity.append(element('span', 'brand-symbol', '↗'), title, element('span', 'count', subtitle));
  const actions = element('div', 'header-actions');
  const more = dropdown([['', 'More actions'], ['simulate', 'Simulate workflow'],
    ['resume', 'Resume checkpoint…'], ['logs', 'Reveal run files']], 'Run options');
  more.options[1].disabled = Boolean(blocked || data.running);
  more.options[2].disabled = Boolean(blocked || data.running);
  more.options[3].disabled = !data.hasRun;
  const automatic = data.running ? data.autoApprove : Boolean(graph && approvedVersion === data.version);
  const approvals = dropdown([['ask', 'Ask first'], ['auto', 'Auto-approve']], 'Run approvals');
  approvals.value = automatic ? 'auto' : 'ask';
  approvals.className = 'run-approvals';
  approvals.disabled = !graph || Boolean(pending || data.running);
  approvals.title = 'Auto-approve runs fixed shell commands and replaces configured files in this graph and its saved subgraphs. ' +
    'Commands can affect your whole system. Editing the graph resets approval. Reviews and deletions still ask.';
  approvals.addEventListener('change', () => {
    const enable = approvals.value === 'auto';
    afterProperties(() => {
      approvedVersion = enable ? data.version : undefined;
      renderChrome();
    });
  });
  function startLive(action) {
    showRun();
    afterProperties(() => send(action, { mode: 'live', version: data.version, autoApprove: approvedVersion === data.version }));
  }
  more.addEventListener('change', () => {
    if (more.value === 'simulate') { showRun(); afterProperties(() => send('run', { mode: 'simulate' })); }
    if (more.value === 'resume') startLive('resume');
    if (more.value === 'logs') send('logs');
    more.value = '';
  });
  const runGroup = element('div', 'run-group');
  runGroup.classList.toggle('automatic', Boolean(automatic));
  runGroup.append(approvals, data.running ? button('■ Stop', () => send('cancel'), 'primary')
    : button('▶ Run', () => startLive('run'), 'primary', Boolean(blocked),
      automatic ? 'Run with automatic approval for configured commands and overwrites' : 'Run with approval prompts'));
  actions.append(button('DOT source', () => afterProperties(() => send('source'))), more, runGroup);
  header.replaceChildren(identity, actions);
  const types = dropdown([['', '+ Add stage'], ...Object.entries(stageTypes).map(([shape, [title]]) => [shape, title])], 'Add stage');
  types.disabled = !graph || pending;
  types.addEventListener('change', () => {
    const shape = types.value;
    if (!shape) return;
    const [label] = stageTypes[shape];
    const base = shape === 'doubleoctagon' ? 'child_workflow' : label.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    afterProperties(() => insertNode(base, { shape, label }));
  });
  const source = connectFrom && graph?.nodes.find(n => n.id === connectFrom);
  viewport.classList.toggle('select-area', areaMode);
  graphTools.replaceChildren(types, button(connectFrom !== undefined ? 'Cancel connection' : '↗ Connect',
    () => graphAction('connect'), connectFrom !== undefined ? 'active-control' : '', !graph || pending),
  button('Workflow', () => select('graph'), selection.kind === 'graph' ? 'active-control' : '', !graph),
  button(areaMode ? 'Cancel selection' : 'Select area', () => afterProperties(() => {
    areaMode = !areaMode;
    connectFrom = undefined;
    renderChrome();
    draw();
  }), areaMode ? 'active-control' : '', !graph || pending, 'Drag a rectangle to select stages (Shift + drag)'),
  button('↓ Layout', () => afterProperties(() => {
    connectFrom = undefined;
    autoFit = true;
    rememberView();
    edit({ kind: 'verticalLayout' });
  }), '', !graph || pending, 'Arrange top to bottom and clear manual node positions (undo with Ctrl+Z)'));
  if (connectFrom !== undefined) graphTools.append(element('span', 'hint', source
    ? 'Choose a destination for ' + (source.attrs.label || source.id) : 'Choose the source stage'));
  const zoomLabel = element('span', 'zoom-label', Math.round(zoom * 100) + '%');
  zoomLabel.title = 'Wheel to zoom · Shift + wheel to scroll vertically · Ctrl + wheel to scroll horizontally';
  zoomTools.replaceChildren(button('−', () => adjustZoom(1 / 1.2), '', !graph, 'Zoom out'), zoomLabel,
    button('+', () => adjustZoom(1.2), '', !graph, 'Zoom in'), button('Fit', fit, '', !graph),
    button('Frame', frameSelected, '', selection.kind !== 'node' || !resolveSelection(), 'Center selected stage at current zoom'));
  statusBar.textContent = message || data.status || (issueCount ? issueCount + ' workflow diagnostics' : 'DOT workspace');
}

function computeLayout(graph) {
  positions.clear();
  const width = nodeWidth;
  const height = nodeHeight;
  const byId = new Map(graph.nodes.map(node => [node.id, []]));
  for (const edge of graph.edges) byId.get(edge.from)?.push(edge.to);
  const depths = new Map();
  const roots = graph.nodes.filter(n => n.type === 'start').map(n => n.id);
  if (!roots.length && graph.nodes[0]) roots.push(graph.nodes[0].id);
  const queue = roots.map(id => [id, 0]);
  for (let index = 0; index < queue.length; index++) {
    const [id, depth] = queue[index];
    if (depths.has(id)) continue;
    depths.set(id, depth);
    for (const target of byId.get(id) ?? []) queue.push([target, depth + 1]);
  }
  const direction = String(graph.attrs.rankdir || 'TB').toUpperCase();
  const vertical = direction === 'TB' || direction === 'BT';
  const reverse = direction === 'RL' || direction === 'BT';
  const maxDepth = Math.max(0, ...depths.values());
  const levels = new Map();
  const sizes = new Map();
  const pinned = node => Number.isFinite(node.attrs['ui.x']) && Number.isFinite(node.attrs['ui.y']);
  for (const node of graph.nodes) {
    if (pinned(node) && !depths.has(node.id)) continue;
    const d = depths.get(node.id) ?? maxDepth + 1;
    sizes.set(d, (sizes.get(d) || 0) + 1);
  }
  const lanes = Math.max(1, ...sizes.values());
  for (const node of graph.nodes) {
    if (pinned(node)) {
      positions.set(node.id, { x: node.attrs['ui.x'], y: node.attrs['ui.y'], width, height });
      if (!depths.has(node.id)) continue;
    }
    let depth = depths.get(node.id) ?? maxDepth + 1;
    const count = sizes.get(depth);
    if (reverse) depth = maxDepth + 1 - depth;
    const lane = levels.get(depth) ?? 0;
    levels.set(depth, lane + 1);
    const x = 68 + (vertical ? lane + (lanes - count) / 2 : depth) * 258;
    const y = 68 + (vertical ? depth : lane) * 146;
    if (!pinned(node)) positions.set(node.id, { x, y, width, height });
  }
}
function bounds() {
  const items = [...positions.values()];
  if (!items.length) items.push({ x: 0, y: 0, width: 320, height: 100 });
  const left = Math.min(...items.map(p => p.x)), top = Math.min(...items.map(p => p.y));
  const right = Math.max(...items.map(p => p.x + p.width)), bottom = Math.max(...items.map(p => p.y + p.height));
  return { left, top, right, bottom, cx: (left+right)/2, cy: (top+bottom)/2 };
}

function viewCenter() {
  if (!camera) return { x: 0, y: 0 };
  return { x: (viewport.scrollLeft + camera.width/2 - camera.left) / camera.scale,
    y: (viewport.scrollTop + camera.height/2 - camera.top) / camera.scale };
}

// Store graph coordinates, independent of editor size and scroll padding.
function rememberView() {
  if (!camera || !data.graph || !viewport.clientWidth || !viewport.clientHeight) return;
  send('canvas-view', autoFit ? { fit: true } : { ...viewCenter(), zoom });
}

function centerView(x, y) {
  viewport.scrollTo(camera.left + x*zoom - camera.width/2, camera.top + y*zoom - camera.height/2);
  camera.scrollX = viewport.scrollLeft;
  camera.scrollY = viewport.scrollTop;
}

function frameSelected() {
  const p = selection.kind === 'node' && positions.get(selection.id);
  if (!p || !camera) return;
  autoFit = false;
  centerView(p.x + p.width/2, p.y + p.height/2);
  rememberView();
}

// Keep one viewport of scrollable space on every side, even at low zoom.
function sizeCanvas(center) {
  const width = viewport.clientWidth, height = viewport.clientHeight;
  const b = bounds();
  const spanX = b.right-b.left, spanY = b.bottom-b.top;
  if (autoFit && width && height) {
    zoom = Math.max(0.02, Math.min(1.25, width/(spanX+136), Math.max(1,height-80)/(spanY+80)));
    center = { x: b.cx, y: b.cy };
  }
  // Leave room for a saved centre near the margin of a previously larger window.
  const padX = Math.max(width, width/2 + (b.left-center.x)*zoom);
  const padY = Math.max(height, height/2 + (b.top-center.y)*zoom);
  const left = padX - b.left*zoom, top = padY - b.top*zoom;
  camera = { left, top, width, height, scale: zoom };
  const frame = surface.parentElement;
  frame.style.width = Math.ceil(padX + spanX*zoom + Math.max(width, width/2 + (center.x-b.right)*zoom)) + 'px';
  frame.style.height = Math.ceil(padY + spanY*zoom + Math.max(height, height/2 + (center.y-b.bottom)*zoom)) + 'px';
  surface.style.transform = 'translate(' + left + 'px,' + top + 'px) scale(' + zoom + ')';
  centerView(center.x, center.y);
}

function adjustZoom(factor, dx = 0, dy = 0) {
  if (!camera || !data.graph || drag || viewport.classList.contains('panning')) return;
  const next = Math.max(0.02, Math.min(2.5, zoom * factor));
  if (next === zoom) return;
  const center = viewCenter();
  // Preserve the graph point under the cursor without rebuilding the canvas.
  center.x += dx * (1/zoom - 1/next);
  center.y += dy * (1/zoom - 1/next);
  autoFit = false;
  zoom = next;
  sizeCanvas(center);
  rememberView();
  for (const handle of handleLayer.children) handle.setAttribute('r', Math.min(11, 6/zoom));
  zoomTools.querySelector('.zoom-label').textContent = Math.round(zoom * 100) + '%';
}

viewport.addEventListener('wheel', event => {
  if (!data.graph || (!event.deltaY && !event.deltaX)) return;
  if (event.ctrlKey || event.shiftKey) {
    event.preventDefault();
    event.stopPropagation();
    const page = event.ctrlKey ? viewport.clientWidth : viewport.clientHeight;
    const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? page : 1;
    const distance = (event.deltaY || event.deltaX) * unit;
    if (event.ctrlKey) viewport.scrollLeft += distance;
    else viewport.scrollTop += distance;
    return;
  }
  if (!event.deltaY) return;
  event.preventDefault();
  event.stopPropagation();
  const rect = viewport.getBoundingClientRect();
  const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 100 : 1;
  const steps = Math.max(-3, Math.min(3, -event.deltaY * unit / 100));
  adjustZoom(1.2 ** steps, event.clientX - rect.left - viewport.clientWidth/2,
    event.clientY - rect.top - viewport.clientHeight/2);
}, { passive: false });

viewport.addEventListener('scroll', () => {
  if (!camera) return;
  if (viewport.scrollLeft !== camera.scrollX || viewport.scrollTop !== camera.scrollY) {
    camera.scrollX = viewport.scrollLeft;
    camera.scrollY = viewport.scrollTop;
    autoFit = false;
    rememberView();
  }
  viewport.style.backgroundPosition = (camera.left-viewport.scrollLeft) + 'px ' + (camera.top-viewport.scrollTop) + 'px';
});
function emptyCanvas(target) {
  return target?.closest('.canvas-frame') && !target.closest('.node, .transition, .port-handle');
}
viewport.addEventListener('dblclick', event => {
  // Panning captures the pointer on the viewport, so check the actual hit point.
  if (drag || pending || event.button !== 0 ||
      !emptyCanvas(document.elementFromPoint(event.clientX, event.clientY))) return;
  connectFrom = undefined;
  select('graph');
});
viewport.addEventListener('pointerdown', event => {
  if ((!areaMode && !event.shiftKey) || event.button !== 0 || pending || drag ||
      !data.graph || !event.target.closest('.canvas-frame')) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  viewport.focus({ preventScroll: true });
  const start = { x:event.clientX, y:event.clientY };
  const pointer = event.pointerId;
  const version = data.version;
  const rectangle = element('div', 'selection-box');
  viewport.firstElementChild.append(rectangle);
  drag = rectangle;
  viewport.setPointerCapture(pointer);
  const cards = [...nodeLayer.children];
  function preview(e) {
    const frame = rectangle.parentElement.getBoundingClientRect();
    const view = viewport.getBoundingClientRect();
    const x = clamp(e.clientX, view.left, view.right);
    const y = clamp(e.clientY, view.top, view.bottom);
    const left = Math.min(start.x,x), top = Math.min(start.y,y);
    const right = Math.max(start.x,x), bottom = Math.max(start.y,y);
    Object.assign(rectangle.style, { left: left-frame.left+'px', top: top-frame.top+'px',
      width: right-left+'px', height: bottom-top+'px' });
    const selected = [];
    for (const card of cards) {
      const r = card.getBoundingClientRect();
      const hit = r.left < right && r.right > left && r.top < bottom && r.bottom > top;
      card.classList.toggle('selected', hit);
      if (hit) selected.push(card.dataset.id);
    }
    return selected;
  }
  function move(e) { if (e.pointerId === pointer) preview(e); }
  function stop(e) {
    if (e.type === 'keydown' ? e.key !== 'Escape' : e.pointerId !== pointer) return;
    viewport.removeEventListener('pointermove', move);
    viewport.removeEventListener('pointerup', stop);
    viewport.removeEventListener('pointercancel', stop);
    viewport.removeEventListener('lostpointercapture', stop);
    window.removeEventListener('keydown', stop);
    const ids = e.type === 'pointerup' && version === data.version ? preview(e) : undefined;
    rectangle.remove();
    if (viewport.hasPointerCapture(pointer)) viewport.releasePointerCapture(pointer);
    drag = undefined;
    areaMode = false;
    connectFrom = undefined;
    if (!ids) { draw(); renderChrome(); return; }
    if (ids.length > 1) select('group', ids);
    else if (ids.length) select('node', ids[0]);
    else select('graph');
  }
  viewport.addEventListener('pointermove', move);
  viewport.addEventListener('pointerup', stop);
  viewport.addEventListener('pointercancel', stop);
  viewport.addEventListener('lostpointercapture', stop);
  window.addEventListener('keydown', stop);
}, true);
viewport.addEventListener('pointerdown', event => {
  if (drag || event.button !== 0 || !emptyCanvas(event.target)) return;
  event.preventDefault();
  const x = viewport.scrollLeft, y = viewport.scrollTop;
  viewport.setPointerCapture(event.pointerId);
  viewport.classList.add('panning');
  function pan(e) {
    if (e.pointerId !== event.pointerId) return;
    autoFit = false;
    viewport.scrollTo(x + event.clientX-e.clientX, y + event.clientY-e.clientY);
  }
  function release(e) {
    if (e.pointerId !== event.pointerId) return;
    viewport.classList.remove('panning');
    viewport.removeEventListener('pointermove', pan);
    viewport.removeEventListener('lostpointercapture', release);
  }
  viewport.addEventListener('pointermove', pan);
  viewport.addEventListener('lostpointercapture', release);
});

new ResizeObserver(() => {
  if (!camera || !data.graph || drag || !viewport.clientWidth || !viewport.clientHeight) return;
  if (camera.width === viewport.clientWidth && camera.height === viewport.clientHeight) return;
  sizeCanvas(viewCenter());
  drawEdges();
  renderChrome();
}).observe(viewport);

function placement(nodeWidth = 172, nodeHeight = 64) {
  const center = viewCenter();
  const x = Math.round(center.x-nodeWidth/2), y = Math.round(center.y-nodeHeight/2);
  const gap = 16;
  const boxes = [...positions.values()];
  // For each candidate row, slide left or right to the nearest free interval.
  const rows = new Set([y]);
  for (const box of boxes) {
    rows.add(Math.floor(box.y-nodeHeight-gap));
    rows.add(Math.ceil(box.y+box.height+gap));
  }
  let best;
  for (const row of [...rows].sort((a,b) => Math.abs(a-y)-Math.abs(b-y))) {
    if (best && Math.abs(row-y) >= best.score) break;
    const blocked = boxes.filter(p => p.y < row+nodeHeight+gap && p.y+p.height+gap > row)
      .sort((a,b) => a.x-b.x);
    let right = x, left = x;
    for (const p of blocked) {
      if (right+nodeWidth+gap > p.x && right < p.x+p.width+gap) right = Math.ceil(p.x+p.width+gap);
    }
    for (const p of blocked.reverse()) {
      if (left+nodeWidth+gap > p.x && left < p.x+p.width+gap) left = Math.floor(p.x-nodeWidth-gap);
    }
    for (const col of [left,right]) {
      const visible = (Math.abs(col-x)+nodeWidth/2)*zoom <= viewport.clientWidth/2 &&
        (Math.abs(row-y)+nodeHeight/2)*zoom <= viewport.clientHeight/2;
      const score = Math.hypot(col-x,row-y) + (visible ? 0 : 100000);
      if (!best || score < best.score) best = { x: col, y: row, score };
    }
  }
  return best;
}
function fit() {
  if (!data.graph) return;
  autoFit = true;
  draw();
  rememberView();
  renderChrome();
}

let edgeLayer;
let handleLayer;
let nodeLayer;
let surface;
function draw(center = viewCenter()) {
  const graph = data.graph;
  if (!graph) {
    empty.replaceChildren(element('strong', '', data.error ? 'DOT needs attention' : 'Opening workflow…'));
    if (data.error) empty.append(element('p', '', data.error), button('Open DOT source', () => send('source')));
    viewport.replaceChildren(empty);
    return;
  }
  if (!camera && data.canvasView) {
    const saved = data.canvasView;
    if ([saved.x, saved.y, saved.zoom].every(Number.isFinite) && saved.zoom >= 0.02 && saved.zoom <= 2.5) {
      autoFit = false;
      zoom = saved.zoom;
      center = saved;
    }
  }
  if (!drag) computeLayout(graph);
  const b = bounds();
  const width = Math.max(1, b.right+80), height = Math.max(1, b.bottom+75);
  const frame = element('div', 'canvas-frame');
  surface = element('div', 'canvas');
  Object.assign(surface.style, { width: width + 'px', height: height + 'px' });
  edgeLayer = svg('svg', { class: 'edge-layer', width, height, 'aria-label': 'Transitions' });
  nodeLayer = element('div', 'node-layer');
  handleLayer = svg('svg', { class: 'handle-layer', width, height });
  surface.append(edgeLayer, nodeLayer, handleLayer);
  frame.append(surface);
  viewport.replaceChildren(frame);
  sizeCanvas(center);
  if (!graph.nodes.length) surface.append(element('p', 'empty-tip', 'Add a stage to start building.'));
  drawEdges();
  for (const node of graph.nodes) {
    const position = positions.get(node.id);
    const title = nodeTitles[node.type] || node.type;
    const label = node.attrs.label || node.id;
    const stage = data.stages?.[node.id];
    const card = button('', event => {
      if (card.dataset.dragged === 'true') { delete card.dataset.dragged; return; }
      if (connectFrom !== undefined && !pending) {
        if (!connectFrom) {
          connectFrom = node.id;
          renderChrome();
          draw();
        } else {
          const from = connectFrom;
          const ordinal = graph.edges.filter(edge => edge.from === from && edge.to === node.id).length;
          connectFrom = undefined;
          afterProperties(() => {
            selection = { kind: 'edge', from, to: node.id, ordinal };
            drafts = undefined;
            edit({ kind: 'addEdge', id: from, to: node.id });
          });
        }
      } else if (node.type === 'subgraph' && event.detail === 2 && selection.kind === 'node' && selection.id === node.id) {
        subgraphFile(Boolean(!node.attrs.graph_file));
      } else select('node', node.id);
    }, 'node', false, String(label));
    card.setAttribute('aria-label', label + ', ' + title + (stage ? ', ' + stage : ''));
    card.dataset.id = node.id;
    card.classList.toggle('selected', selection.kind === 'group' ? selection.ids.includes(node.id) :
      selection.kind === 'node' && selection.id === node.id);
    card.classList.toggle('connecting', connectFrom === node.id);
    if (['start', 'exit'].includes(node.type)) card.classList.add('terminal');
    if (node.type === 'wait.human' || node.type === 'conditional') card.classList.add('gate');
    if (stage) card.dataset.status = stage;
    card.style.left = position.x + 'px';
    card.style.top = position.y + 'px';
    const mark = element('span', 'node-mark', icons[title] || '·');
    mark.setAttribute('aria-hidden', 'true');
    const text = element('span', 'node-text');
    const subtitle = node.type === 'subgraph' ? node.attrs.graph_file || 'Choose a DOT file' : title;
    text.append(element('strong', '', label), element('span', 'node-kind', stage ? title + ' · ' + stage.replaceAll('_', ' ') : subtitle));
    card.append(mark, text);
    if (!node.declared) card.classList.add('implicit');
    card.addEventListener('pointerdown', event => beginDrag(event, node, card));
    nodeLayer.append(card);
  }
}
function beginDrag(event, node, card) {
  if (event.button !== 0 || connectFrom !== undefined || pending || !node.declared) return;
  const startX = event.clientX;
  const startY = event.clientY;
  const position = positions.get(node.id);
  const original = { ...position };
  let moved = false;
  function move(event) {
    const dx = (event.clientX - startX) / zoom;
    const dy = (event.clientY - startY) / zoom;
    if (!moved && Math.hypot(dx, dy) < 5) return;
    if (!moved) { card.setPointerCapture(event.pointerId); drag = card; moved = true; }
    autoFit = false;
    position.x = Math.round(original.x + dx);
    position.y = Math.round(original.y + dy);
    card.style.left = position.x + 'px';
    card.style.top = position.y + 'px';
    drawEdges();
  }
  function finish(event) {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    if (!moved) return;
    drag = undefined;
    card.dataset.dragged = 'true';
    if (event.type === 'pointercancel') { draw(); return; }
    afterProperties(() => {
      const current = data.graph.nodes.find(item => item.id === node.id);
      if (current) edit({ kind: 'node', id: current.id, attrs: { ...current.own, 'ui.x': position.x, 'ui.y': position.y } });
    });
  }
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
}
const normals = { top: [0,-1], bottom: [0,1], left: [-1,0], right: [1,0] };
const across = side => side === 'top' || side === 'bottom';
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
let portDrag;

function portPoint(p) {
  const { box, side, fraction } = p;
  const [nx, ny] = normals[side];
  const length = across(side) ? box.width : box.height;
  const offset = clamp(length * fraction, 10, length - 10);
  return { x: box.x + (nx ? (nx > 0 ? box.width : 0) : offset),
    y: box.y + (ny ? (ny > 0 ? box.height : 0) : offset), nx, ny };
}

function edgePorts(graph) {
  const groups = new Map();
  const vertical = ['TB','BT'].includes(String(graph.attrs.rankdir || 'TB').toUpperCase());
  function port(edge, end, box, other, side) {
    const dragging = portDrag?.id === edge.id && portDrag.end === end;
    const saved = dragging ? portDrag.value : edge.attrs['ui.' + end];
    const [pinned, ratio] = String(saved || '').split(':');
    const fixed = Object.hasOwn(normals, pinned) && Number.isFinite(Number(ratio));
    if (fixed) side = pinned;
    const p = { box, side, fixed, fraction: Number(ratio), order: across(side) ? other.x : other.y };
    const key = (end === 'source' ? edge.from : edge.to) + ':' + side;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
    return p;
  }
  const middle = bounds().cx;
  const routes = graph.edges.map(edge => {
    const a = positions.get(edge.from), b = positions.get(edge.to);
    const dx = b.x - a.x, dy = b.y - a.y;
    const gapX = Math.abs(dx) - a.width, gapY = Math.abs(dy) - a.height;
    let source, target;
    if (a === b) {
      source = target = 'right';
    } else if (vertical && dy < -180 && Math.abs(dx) < 300) {
      // Return paths stay outside the column instead of crossing intermediate stages.
      source = target = a.x + b.x + a.width > 2*middle ? 'right' : 'left';
    } else if ((gapY >= 20 && (vertical || gapX < 20)) || (gapY > gapX && gapX < 20)) {
      [source, target] = dy >= 0 ? ['bottom','top'] : ['top','bottom'];
    } else {
      [source, target] = dx >= 0 ? ['right','left'] : ['left','right'];
    }
    return { edge, source: port(edge, 'source', a, b, source), target: port(edge, 'target', b, a, target) };
  });
  for (const ports of groups.values()) {
    // Sort by the opposite node to avoid crossings. Reserve manually placed points.
    const auto = ports.filter(p => !p.fixed).sort((a,b) => a.order - b.order);
    if (auto.length === ports.length) {
      auto.forEach((p,i) => { p.fraction = (i+1)/(auto.length+1); });
      continue;
    }
    const occupied = ports.filter(p => p.fixed).map(p => portPoint(p));
    const horizontal = across(ports[0].side);
    const length = horizontal ? ports[0].box.width : ports[0].box.height;
    const start = horizontal ? ports[0].box.x : ports[0].box.y;
    const spacing = Math.min(15, (length - 20) / ports.length);
    const slots = Array.from({ length: ports.length }, (_, i) => (i + 1) / (ports.length + 1));
    for (const point of occupied) {
      const ratio = ((horizontal ? point.x : point.y) - start) / length;
      const nearest = slots.reduce((a,b) => Math.abs(b-ratio) < Math.abs(a-ratio) ? b : a);
      slots.splice(slots.indexOf(nearest), 1);
    }
    auto.forEach((p,i) => {
      p.fraction = slots[i];
      // If a pin falls between slots, move its neighbour into the nearest free space.
      const blocked = occupied.map(point => (horizontal ? point.x : point.y) - start);
      let best = -1;
      for (let offset = 10; offset <= length-10; offset++) {
        if (blocked.some(value => Math.abs(value-offset) < spacing)) continue;
        if (best < 0 || Math.abs(offset-length*p.fraction) < Math.abs(best-length*p.fraction)) best = offset;
      }
      if (best >= 0) p.fraction = best / length;
      occupied.push(portPoint(p));
    });
  }
  return routes;
}

function beginPortDrag(event, edge, end, port) {
  if (event.button !== 0 || pending || drag || connectFrom !== undefined) return;
  event.preventDefault();
  event.stopPropagation();
  const version = data.version;
  const svgLayer = handleLayer;
  const pointer = event.pointerId;
  svgLayer.setPointerCapture(pointer);
  drag = svgLayer;
  function move(e) {
    if (e.pointerId !== pointer) return;
    const rect = svgLayer.getBoundingClientRect();
    const box = port.box;
    const x = (e.clientX - rect.left) / zoom - box.x;
    const y = (e.clientY - rect.top) / zoom - box.y;
    const point = [ ['top', x, box.width, y], ['bottom', x, box.width, y-box.height],
      ['left', y, box.height, x], ['right', y, box.height, x-box.width] ]
      .map(([side, along, length, normal]) => {
        const offset = clamp(along, 10, length-10);
        return { side, distance: Math.hypot(normal, along-offset), ratio: offset/length };
      }).sort((a,b) => a.distance-b.distance)[0];
    portDrag = { id: edge.id, end, value: point.side + ':' + point.ratio.toFixed(4) };
    drawEdges();
  }
  function finish(e) {
    if (e.pointerId !== pointer) return;
    svgLayer.removeEventListener('pointermove', move);
    svgLayer.removeEventListener('pointerup', finish);
    svgLayer.removeEventListener('lostpointercapture', finish);
    svgLayer.removeEventListener('pointercancel', finish);
    const value = portDrag?.value;
    portDrag = drag = undefined;
    if (!value || e.type !== 'pointerup' || version !== data.version) { draw(); return; }
    afterProperties(() => {
      const current = resolveSelection();
      if (selection.kind === 'edge' && current?.from === edge.from && current.to === edge.to) {
        edit({ kind: 'edge', id: current.id, attrs: { ...current.own, ['ui.' + end]: value } });
      } else draw();
    });
  }
  svgLayer.addEventListener('pointermove', move);
  svgLayer.addEventListener('pointerup', finish);
  svgLayer.addEventListener('pointercancel', finish);
  svgLayer.addEventListener('lostpointercapture', finish);
}

function drawEdges() {
  edgeLayer.replaceChildren();
  handleLayer.replaceChildren();
  const selected = selection.kind === 'edge' ? resolveSelection() : undefined;
  const seen = new Map();
  for (const { edge, source, target } of edgePorts(data.graph)) {
    const key = edge.from + ':' + edge.to;
    const index = seen.get(key) || 0;
    seen.set(key, index + 1);
    const a = portPoint(source), b = portPoint(target);
    const coords = edgePath(a, b, source, target, index);
    if (selected?.id === edge.id) {
      for (const [end, port, point] of [['source',source,a], ['target',target,b]]) {
        const handle = svg('circle', { cx: point.x, cy: point.y, r: Math.min(11, 6/zoom),
          class: 'port-handle' + (portDrag?.end === end ? ' dragging' : ''), 'data-end': end });
        const hint = svg('title');
        hint.textContent = 'Drag ' + end + ' connection around the stage';
        handle.append(hint);
        handle.addEventListener('pointerdown', e => beginPortDrag(e, edge, end, port));
        handleLayer.append(handle);
      }
    }
    const caption = String(edge.attrs.label || edge.attrs.condition || '');
    const compact = !edge.attrs.label ? caption.replace(/^outcome=(fail|success)\s*&&.+$/, '$1 …') : caption;
    const limit = a.nx && b.nx && a.nx !== b.nx ? clamp(Math.floor(Math.abs(b.x-a.x)/7)-2, 5, 34) : 34;
    const short = compact.length > limit ? compact.slice(0, limit-1) + '…' : compact;
    const group = svg('g', { class: 'transition' + (selected?.id === edge.id ? ' selected' : ''),
      tabindex: '0', role: 'button', 'aria-label': edge.from + ' to ' + edge.to + (caption ? ', ' + caption : '') });
    const title = svg('title');
    title.textContent = group.getAttribute('aria-label');
    group.append(title, svg('path', { d: coords.path, class: 'edge-hit' }),
      svg('path', { d: coords.path, class: edge.attrs.condition ? 'edge-line conditional' : 'edge-line' }),
      svg('polygon', { points: coords.arrow, class: 'edge-arrow' }));
    if (short) {
      const shift = !a.nx && !b.nx && Math.abs(a.x-b.x) > 140 ? (a.x < b.x ? -12 : 12) : 0;
      const label = svg('text', { x: coords.x, y: coords.y - 7 + shift, class: 'edge-label' });
      label.textContent = short;
      group.append(label);
    }
    group.dataset.id = edge.id;
    group.addEventListener('click', () => select('edge', edge.id));
    group.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select('edge', edge.id); }
    });
    edgeLayer.append(group);
  }
}
function edgePath(a, b, source, target, index) {
  // The shaft ends at the centre of the arrow base. Both base corners
  // are perpendicular to the final tangent, including on curved edges.
  const x = b.x + 10*b.nx, y = b.y + 10*b.ny;
  const arrow = [b.x,b.y, x-5*b.ny,y+5*b.nx, x+5*b.ny,y-5*b.nx].join(' ');
  // A pinned port can face away from its destination. Round the nearest
  // corner of its card before turning back towards the other endpoint.
  if (source.side !== target.side && source.box !== target.box && (source.fixed || target.fixed)) {
    function shoulder(p, q, box) {
      const away = (q.x-p.x)*p.nx + (q.y-p.y)*p.ny < 0;
      const first = [p.x+p.nx*24, p.y+p.ny*24];
      if (!away) return [first];
      const { x: left, y: top, width, height } = box;
      const corner = p.nx
        ? [first[0], q.y < top+height/2 ? top-22 : top+height+22]
        : [q.x < left+width/2 ? left-22 : left+width+22, first[1]];
      return [first, corner];
    }
    const head = shoulder(a,b,source.box), tail = shoulder(b,a,target.box);
    if (head.length > 1 || tail.length > 1) {
      const points = [[a.x,a.y], ...head, ...tail.reverse(), [x,y]];
      let path = 'M ' + points[0].join(' ');
      for (let i=1; i<points.length-1; i++) {
        const [cx,cy] = points[i];
        const toward = ([px,py]) => {
          const scale = Math.min(0.45, 14 / (Math.hypot(px-cx,py-cy) || 1));
          return [cx+(px-cx)*scale,cy+(py-cy)*scale].join(' ');
        };
        path += ' L ' + toward(points[i-1]) + ' Q ' + cx + ' ' + cy + ' ' + toward(points[i+1]);
      }
      return { path: path + ' L ' + x + ' ' + y, arrow,
        x: (head.at(-1)[0]+tail[0][0])/2, y: (head.at(-1)[1]+tail[0][1])/2 };
    }
  }
  const facing = a.nx === -b.nx && a.ny === -b.ny;
  const reach = clamp((facing ? Math.abs(a.nx ? x-a.x : y-a.y) : Math.hypot(x-a.x, y-a.y))*0.5, 18, 120);
  let u = a.x + a.nx*reach, v = a.y + a.ny*reach;
  let s = x + b.nx*reach, t = y + b.ny*reach;
  let path = 'M ' + a.x + ' ' + a.y;
  if (source.side === target.side) {
    const lift = 58 + index*20;
    if (a.nx && Math.abs(a.y-y) > 160) {
      const edgeX = a.nx > 0 ? Math.max(a.x,x) : Math.min(a.x,x);
      const rail = edgeX + a.nx * (36 + index*12);
      const turn = Math.sign(y-a.y)*32;
      path += ' C ' + [rail,a.y,rail,a.y,rail,a.y+turn].join(' ') +
        ' L ' + rail + ' ' + (y-turn) + ' C ' + [rail,y,rail,y,x,y].join(' ');
      return { path, arrow, x: rail, y: (a.y+y)/2 };
    }
    if (a.nx) {
      const side = a.nx > 0 ? Math.max(a.x,x) : Math.min(a.x,x);
      u = s = side + lift*a.nx;
    } else {
      const side = a.ny > 0 ? Math.max(a.y,y) : Math.min(a.y,y);
      v = t = side + lift*a.ny;
    }
  } else if (source.box === target.box && facing) {
    const box = source.box;
    const fx = a.x + a.nx*36, fy = a.y + a.ny*36;
    const gx = x + b.nx*36, gy = y + b.ny*36;
    const midX = a.nx ? box.x + box.width/2 : box.x + box.width + 36;
    const midY = a.nx ? box.y + box.height + 36 : box.y + box.height/2;
    const via = a.nx ? [fx,midY,gx,midY] : [midX,fy,midX,gy];
    path += ' L ' + [fx,fy,...via,gx,gy,x,y].join(' ');
    return { path, arrow, x: midX, y: midY };
  }
  path += ' C ' + [u,v,s,t,x,y].join(' ');
  return { path, arrow, x: (a.x+3*u+3*s+x)/8, y: (a.y+3*v+3*t+y)/8 };
}

function subgraphFile(choose) {
  afterProperties(() => {
    const node = resolveSelection();
    if (selection.kind === 'node' && node?.type === 'subgraph') {
      send(choose ? 'choose-subgraph' : 'open-subgraph', { id: node.id, version: data.version });
    }
  });
}

function mappingFields(key, value) {
  const input = key === 'inputs';
  const [source, destination] = input ? ['Parent', 'Child'] : ['Child', 'Parent'];
  const section = element('div', 'mapping-fields');
  const list = element('div', 'mapping-list');
  const label = input ? 'input' : 'output';
  section.append(element('strong', '', input ? 'Input variables' : 'Output variables'),
    element('span', 'quiet', source + ' → ' + destination), list);
  function sync() {
    const pairs = [];
    for (const row of list.children) {
      const [a,b] = row.querySelectorAll('input');
      const from = a.value.trim(), to = b.value.trim();
      b.placeholder = from || 'Same name';
      if (from || to) pairs.push(to ? from + '=' + to : from);
    }
    if (pairs.length) drafts.attrs[key] = pairs.join(',');
    else delete drafts.attrs[key];
    propertyChanged();
  }
  function addPair(pair) {
    const row = element('div', 'variable-pair');
    const parts = pair.split('=');
    const a = element('input'), b = element('input');
    a.value = parts.shift().trim();
    b.value = parts.join('=').trim();
    a.placeholder = 'Variable';
    b.placeholder = a.value || 'Same name';
    a.setAttribute('aria-label', source + ' ' + label + ' variable');
    b.setAttribute('aria-label', destination + ' ' + label + ' variable');
    a.disabled = b.disabled = Boolean(pending);
    row.append(a, element('span', 'quiet', '→'), b, button('×', () => {
      row.remove();
      sync();
    }, 'remove-attribute', pending, 'Remove ' + label));
    row.addEventListener('input', sync);
    list.append(row);
    return a;
  }
  for (const pair of String(value ?? '').split(',').filter(s => s.trim())) addPair(pair);
  section.append(button('+ Add ' + label, () => addPair('').focus(), '', pending));
  return section;
}

function updateOllamaField() {
  const field = inspector.querySelector('[data-ollama-url]');
  if (!field) return;
  const node = selection.kind === 'node';
  const stage = node && resolveSelection();
  const inherited = key => node && ((!Object.hasOwn(stage?.own || {}, key) && stage?.attrs[key]) || data.graph?.attrs[key]);
  const connection = drafts.attrs.model_connection || inherited('model_connection') || 'vscode';
  field.closest('.attribute-row').style.display = node && connection !== 'ollama' ? 'none' : '';
  field.placeholder = inherited('ollama_url') || data.defaultOllamaURL || '';
  field.title = 'Leave blank to use ' + field.placeholder + '. Enter a trusted HTTP or HTTPS server base URL.';
}

function renderInspector() {
  if (selection.kind === 'group') {
    inspector.dataset.nodeType = 'group';
    const heading = element('div', 'inspector-heading');
    heading.append(element('h2', '', selection.ids.length + ' nodes selected'),
      element('p', 'quiet', 'Right-click a selected node to copy, delete or save the group as a new workflow.'));
    inspector.replaceChildren(heading);
    return;
  }
  const item = resolveSelection();
  if (!item) {
    inspector.replaceChildren(element('h2', '', 'Properties'));
    return;
  }
  const kind = selection.kind;
  inspector.dataset.nodeType = kind === 'node' ? item.type : '';
  const own = kind === 'graph' ? item.attrs : item.own;
  const title = kind === 'graph' ? 'Workflow' : kind === 'node' ? (item.attrs.label || item.id) : item.from + ' → ' + item.to;
  const heading = element('div', 'inspector-heading');
  heading.append(element('span', 'eyebrow', kind === 'graph' ? 'Graph properties' : kind === 'node' ? 'Stage properties' : 'Transition properties'),
    element('h2', '', title));
  const form = element('form', 'properties');
  const fields = element('div', 'fields');
  if (!drafts) drafts = { name: item.name ?? item.id, attrs: { ...own } };
  if (kind !== 'edge') {
    const field = element('label', 'field', kind === 'graph' ? 'Graph ID' : 'Stage ID');
    const input = element('input');
    input.value = drafts.name;
    input.required = true;
    input.pattern = '[A-Za-z_][A-Za-z0-9_]*';
    input.disabled = Boolean(pending);
    input.addEventListener('input', () => {
      const name = input.value;
      const duplicate = kind === 'node' && data.graph.nodes.some(n => n.id === name && name !== selection.id);
      const reserved = ['graph', 'node', 'edge', 'subgraph', 'digraph', 'strict'].includes(name);
      input.setCustomValidity(duplicate ? 'That stage ID already exists.' : reserved ? 'Reserved DOT identifier.' : '');
      if (!input.validity.valid) {
        input.reportValidity();
        return;
      }
      drafts.name = name;
      propertyChanged();
    });
    input.addEventListener('blur', () => {
      if (!input.validity.valid) {
        input.value = drafts.name;
        input.setCustomValidity('');
      }
    });
    field.append(input);
    fields.append(field);
  }
  const preferred = kind === 'graph' ? ['label', 'goal'] : kind === 'node' ? ['label'] : ['label', 'condition', 'weight'];
  if (kind === 'graph') preferred.push('workspace_root');
  if (kind === 'node') preferred.push(...(stageFields[item.type] || ['prompt']));
  const keys = [...new Set([...preferred, ...Object.keys(drafts.attrs)])].filter(key => !['ui.x', 'ui.y'].includes(key));
  const tuning = element('details', 'tuning');
  tuning.append(element('summary', '', 'Generation settings'));
  tuning.open = Object.keys(generation).some(k => drafts.attrs[k] !== undefined);
  keys.sort((a, b) => (preferred.includes(a) ? preferred.indexOf(a) : 99) - (preferred.includes(b) ? preferred.indexOf(b) : 99));
  for (const key of keys) {
    const exists = Object.hasOwn(drafts.attrs, key);
    const value = drafts.attrs[key];
    if (kind === 'node' && item.type === 'subgraph' && ['inputs','outputs'].includes(key)) {
      fields.append(mappingFields(key, value ?? item.attrs[key]));
      continue;
    }
    const row = element('div', 'attribute-row');
    const field = element('label', 'field', key === 'prompt_only' ? 'Input' :
      Object.hasOwn(modelLabels,key) ? modelLabels[key] : key.replaceAll('_', ' '));
    let input;
    if (key === 'shape') {
      const shapes = Object.keys(stageTypes);
      if (value && !shapes.includes(value)) shapes.push(value);
      input = dropdown(shapes.map(shape => [shape, stageTypes[shape]?.[0] || shape]), 'Shape');
    } else if (key === 'model_connection') {
      const base = kind === 'node' && data.graph.attrs.model_connection === 'ollama' ? 'Ollama' : 'VS Code';
      input = dropdown([['','Inherit (' + base + ')'],['vscode','VS Code'],['ollama','Ollama']], 'Model connection');
    } else if (key === 'reasoning_effort') {
      input = dropdown([['','Inherit'],['default','Model default'],['off','Off'],['on','On'],
        ['low','Low'],['medium','Medium'],['high','High'],['max','Max']], 'Reasoning');
    } else if (key === 'overwrite') {
      input = dropdown([['', 'Use run approval mode'], ['never', 'Fail if file exists']], key);
    } else if (key === 'output_format') {
      input = dropdown([['', 'Original text'], ['code', 'Source code']], key);
    } else if (key === 'prompt_only') {
      input = dropdown([['true', 'Prompt'], ['false', 'Prompt & context']], 'Input');
    } else if (boolean.has(key) || typeof value === 'boolean') {
      input = dropdown([['true', 'true'], ['false', 'false']], key);
    } else {
      input = element(['content','value','replacement','search','prompt', 'goal', 'model_stylesheet', 'tool_command'].includes(key) ? 'textarea' : 'input');
      if (input.tagName === 'TEXTAREA') input.rows = key === 'prompt' || key === 'model_stylesheet' ? 4 : 2;
      if (numeric.has(key) || typeof value === 'number') { input.type = 'number'; input.step = 'any'; }
      input.placeholder = !exists && own !== item.attrs && item.attrs[key] !== undefined ? 'Inherited: ' + item.attrs[key] : '';
    }
    input.value = value === undefined ? '' : String(value);
    if (key === 'ollama_url') {
      input.dataset.ollamaUrl = '';
      input.setAttribute('aria-label', 'Ollama URL');
      input.spellcheck = false;
    }
    if (kind === 'node' && (key === 'llm_model' || Object.hasOwn(generation,key))) {
      input.placeholder ||= String(data.graph.attrs[key] ?? (key === 'llm_model' ? 'Provider default' : 'Model default'));
    }
    if (!input.placeholder && input.tagName !== 'SELECT') input.placeholder = ({
      path: 'Relative to workflow scope', workspace_root: '${graphDir}', output_variable: 'e.g. source',
      review_variable: 'Latest model response', content: 'Latest model response', tool_input: 'Passed as ATTRACTOR_INPUT',
      search: 'Literal text', include: '**/*.cpp', exclude: 'build/**'
    })[key] || '';
    if (key === 'recursive' && value === undefined) input.value = String(item.type === 'file.search');
    if (key === 'prompt_only' && value === undefined) input.value = String(item.attrs[key] ?? false);
    if (key === 'output_file' && !input.placeholder) {
      input.placeholder = item.type === 'file.write' ? 'implementation_plan.md' : 'Optional filename';
      input.title = 'Save within the workflow scope. Create parent directories first.';
    }
    input.disabled = Boolean(pending);
    const updateField = event => {
      if (event.isComposing || input.validity.badInput) return;
      if (Object.hasOwn(modelLabels,key) && input.value === '') delete drafts.attrs[key];
      else if (input.type === 'number') {
        if (input.value === '') delete drafts.attrs[key];
        else drafts.attrs[key] = Number(input.value);
      } else if (boolean.has(key) || typeof value === 'boolean') drafts.attrs[key] = input.value === 'true';
      else drafts.attrs[key] = input.value;
      remove.hidden = !Object.hasOwn(drafts.attrs, key);
      if (key === 'model_connection') updateOllamaField();
      propertyChanged(input.tagName === 'SELECT');
    };
    input.addEventListener(input.tagName === 'SELECT' ? 'change' : 'input', updateField);
    input.addEventListener('compositionend', updateField);
    field.append(input);
    if (kind === 'graph' && key === 'workspace_root') field.append(button('Choose folder…', () => send('choose-root')));
    row.append(field);
    const remove = button('×', () => {
      delete drafts.attrs[key];
      renderInspector();
      propertyChanged(true);
    }, 'remove-attribute', pending, 'Remove ' + key);
    remove.hidden = !exists;
    row.append(remove);
    if (item.type === 'codergen' && Object.hasOwn(generation,key)) {
      if (!tuning.parentElement) fields.append(tuning);
      tuning.append(row);
    } else fields.append(row);
    if (key === 'reasoning_effort') fields.append(element('p', 'quiet',
      'Levels depend on the model. For Qwen 3.5, choose Ollama and use On or Off. VS Code providers may ignore options.'));
    if (kind === 'node' && item.type === 'subgraph' && key === 'graph_file') {
      input.placeholder = 'e.g. Build.dot';
      input.value = value ?? item.attrs.graph_file ?? '';
      const controls = element('div', 'subgraph-actions');
      const open = button('Open graph', () => subgraphFile(false), '', pending || !input.value);
      input.addEventListener('input', () => { open.disabled = !input.value.trim(); });
      controls.append(button('Browse…', () => subgraphFile(true), '', pending), open);
      fields.append(controls, element('p', 'quiet', 'Waits for the saved workflow to finish. Only mapped variables are shared.'));
    }
  }
  const advanced = element('div', 'advanced');
  const add = element('input');
  add.setAttribute('aria-label', 'Attribute name');
  add.placeholder = 'Add attribute';
  const attrList = element('datalist');
  attrList.id = 'attributes';
  add.setAttribute('list', attrList.id);
  for (const key of shortcuts[kind].filter(key => !keys.includes(key))) {
    const option = element('option');
    option.value = key;
    attrList.append(option);
  }
  function addAttribute() {
    const key = add.value.trim();
    if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(key)) {
      message = 'Use a DOT attribute name.';
      renderChrome();
      return;
    }
    if (!Object.hasOwn(drafts.attrs, key)) {
      const defaultValue = key === 'shape' ? 'box' : boolean.has(key) ? false : numeric.has(key) ? 0 : '';
      const initial = Object.hasOwn(item.attrs, key) ? item.attrs[key] : defaultValue;
      drafts.attrs = { ...drafts.attrs, [key]: initial };
      renderInspector();
      propertyChanged(true);
    }
  }
  add.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); addAttribute(); }
  });
  advanced.append(add, attrList, button('+', addAttribute, '', pending, 'Add attribute'));
  const actions = element('div', 'inspector-actions');
  if (kind === 'edge') {
    fields.append(element('p', 'quiet', 'Drag either circular handle around its stage to move the connection.'));
    if (drafts.attrs['ui.source'] || drafts.attrs['ui.target']) actions.append(button('Auto-connect', () => {
      delete drafts.attrs['ui.source'];
      delete drafts.attrs['ui.target'];
      renderInspector();
      propertyChanged(true);
    }, '', pending, 'Restore automatic placement for both ends'));
  }
  if (kind === 'node' && !item.declared) {
    actions.append(button('Declare stage', () => propertyChanged(true), 'primary', pending));
  }
  if (kind === 'node' && Object.hasOwn(drafts.attrs, 'ui.x')) actions.append(button('Auto-position', () => {
    delete drafts.attrs['ui.x'];
    delete drafts.attrs['ui.y'];
    renderInspector();
    propertyChanged(true);
  }, '', pending));
  form.addEventListener('submit', event => {
    event.preventDefault();
    flushProperties();
  });
  form.addEventListener('focusout', event => {
    // Canvas and toolbar actions flush on click so a redraw cannot remove
    // their pointer target between pointerdown and click.
    if (form.contains(event.relatedTarget)) flushProperties();
  });
  if (kind !== 'graph') {
    const inherited = Object.entries(item.attrs).filter(([key]) => !Object.hasOwn(own, key));
    if (inherited.length) {
      const details = element('details', 'inherited');
      details.append(element('summary', '', 'Inherited attributes'));
      for (const [key, value] of inherited) details.append(element('div', '', key + ' = ' + String(value)));
      fields.append(details);
    }
  }
  form.append(fields, advanced, actions);
  inspector.replaceChildren(heading, form);
  updateOllamaField();
}

let stageView;
function showRun() {
  if (tab !== 'stage' || selection.kind !== 'node') setTab('run');
}
function setTab(next) { tab = next; renderTray(); }

function watchStage(entries) {
  const node = selection.kind === 'node' && resolveSelection();
  if (!node) {
    entries.append(element('p', 'quiet', 'Select a stage to see its history.'));
    return;
  }
  const token = crypto.randomUUID();
  stageView = { token, node: node.id, entries, rows: new Map(), follow: true };
  entries.classList.add('stage-entries');
  entries.append(element('p', 'quiet', 'Loading stage history…'));
  entries.addEventListener('scroll', () => {
    if (stageView?.token !== token) return;
    const first = entries.firstElementChild;
    if (first?.dataset.status !== 'running') return;
    const distance = first.getBoundingClientRect().bottom - entries.getBoundingClientRect().bottom;
    stageView.follow = Math.abs(distance) < 28 || first.offsetHeight <= entries.clientHeight && entries.scrollTop < 5;
  });
  send('stage-log', { node: node.id, token });
}

function logSection(container, title, value) {
  if (value == null || value === '') return;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  container.append(element('h4', '', title), element('pre', '', text));
}
function stageBody(record) {
  const body = element('div', 'stage-body');
  for (const turn of record.history ?? []) {
    logSection(body, 'Previous input', turn.prompt);
    logSection(body, 'Previous output', turn.response);
  }
  logSection(body, 'Model input', record.prompt);
  logSection(body, 'Model output', record.response);
  logSection(body, 'Command', record.command);
  logSection(body, 'Output', record.output);
  logSection(body, 'Standard error', record.stderr);
  logSection(body, 'Exit code', record.exitCode);
  logSection(body, 'Choice', record.choice);
  logSection(body, 'Context updates', record.updates);
  logSection(body, 'Notes', record.notes);
  logSection(body, 'Error', record.error);
  if (record.status === 'running' && !record.response) {
    body.append(element('p', 'quiet', record.prompt ? 'Waiting for model output…' : 'Running…'));
  }
  return body;
}
function renderRecord(record, fromHistory = false) {
  const { entries, rows } = stageView;
  let row = rows.get(record.id);
  if (row && fromHistory) return; // A live update may have arrived while reading the file.
  if (!row) {
    if (!rows.size) entries.replaceChildren();
    const details = element('details', 'stage-record');
    const summary = element('summary');
    const status = element('span', 'stage-status');
    const metadata = element('span', 'stage-metadata');
    summary.append(status, metadata);
    details.append(summary);
    row = { details, metadata, status };
    rows.set(record.id, row);
    details.open = !fromHistory || !entries.childElementCount || record.status === 'running';
    if (fromHistory) entries.append(details);
    else {
      entries.prepend(details);
      stageView.follow = true;
      entries.scrollTop = 0;
    }
    details.addEventListener('toggle', () => {
      if (details.open && !row.body) {
        row.body = stageBody(row.record);
        details.append(row.body);
      }
    });
  }
  const { details, status, metadata } = row;
  details.dataset.status = record.status;
  status.textContent = record.status.replaceAll('_', ' ');
  metadata.textContent = [record.label, new Date(record.started).toLocaleString(), record.mode,
    record.model, record.run, record.attempt > 1 && 'Attempt ' + record.attempt].filter(Boolean).join(' · ');
  const streaming = row.record?.response && record.response?.startsWith(row.record.response)
    && record.status === 'running';
  if (streaming && row.body) {
    row.body.lastElementChild.append(record.response.slice(row.record.response.length));
  } else if (details.open || row.body) {
    const body = stageBody(record);
    if (row.body) row.body.replaceWith(body);
    else details.append(body);
    row.body = body;
  }
  row.record = record;
  if (stageView.follow && details.open && details === entries.firstElementChild
    && record.response && (!fromHistory || record.status === 'running')) {
    entries.scrollTop = Math.max(0, details.offsetHeight - entries.clientHeight + 6);
  }
}

function renderTray() {
  const selected = selection.kind === 'node' && resolveSelection();
  if (tab === 'stage' && stageView && stageView.node === selected?.id) {
    tray.querySelector('.stage-title').textContent = selected.attrs.label || selected.id;
    return;
  }
  if (stageView) {
    send('stage-log', { node: null });
    stageView = undefined;
  }
  const tabs = element('div', 'tray-tabs');
  const entries = element('div', 'tray-entries');
  const issues = data.issues ?? [];
  tabs.append(button('Checks' + (issues.length ? ' (' + issues.length + ')' : ''), () => setTab('checks'),
    tab === 'checks' ? 'current' : ''),
  button('Run log', () => setTab('run'), tab === 'run' ? 'current' : ''),
  button('Stage log', () => setTab('stage'), tab === 'stage' ? 'current' : ''),
  button('Context', () => setTab('context'), tab === 'context' ? 'current' : ''));
  if (tab === 'stage' && selected) tabs.append(element('strong', 'stage-title', selected.attrs.label || selected.id));
  if (tab === 'checks') {
    if (!issues.length) entries.append(element('p', 'quiet', data.graph ? 'No workflow diagnostics.' : ''));
    for (const issue of issues) {
      const row = button((issue.severity === 'error' ? 'Error' : 'Warning') + ' · ' + issue.message, () => {
        if (issue.node != null) select('node', issue.node);
        else if (issue.edge != null) select('edge', issue.edge);
        else select('graph');
      }, 'issue ' + issue.severity);
      entries.append(row);
    }
  } else if (tab === 'context') {
    const body = element('div', 'stage-body');
    const keys = Object.keys(data.context || {}).filter(k => !k.startsWith('internal.')).sort();
    if (!keys.length) body.append(element('p', 'quiet', 'Run a workflow to inspect its variables.'));
    for (const key of keys) logSection(body, '${context.' + key + '}', data.context[key] === '' ? '""' : data.context[key]);
    entries.append(body);
  } else if (tab === 'stage') {
    watchStage(entries);
  } else {
    if (!data.events?.length) entries.append(element('p', 'quiet', 'Run a workflow to see stage activity.'));
    for (const event of data.events ?? []) entries.append(element('div', 'log-event', event));
  }
  tray.replaceChildren(tabs, entries);
  if (tab === 'run') entries.scrollTop = entries.scrollHeight;
}
window.addEventListener('message', event => {
  const next = event.data;
  if (next.type === 'extracted') {
    message = next.message;
    if (data.graph?.nodes.some(n => n.id === next.id)) select('node', next.id);
    else extractedStage = next.id;
    renderChrome();
    return;
  }
  if (next.type === 'clipboard') {
    if (next.group && next.version === data.version && !pending) {
      afterProperties(() => {
        const { text, ids, dx, dy } = next.group;
        const { x, y } = placement(nodeWidth + dx, nodeHeight + dy);
        autoFit = false;
        pastedGroup = ids;
        edit({ kind: 'addGroup', text, x, y });
      });
    } else if (next.node && next.version === data.version && !pending) {
      afterProperties(() => insertNode(next.node.id, next.node.attrs));
    } else {
      message = next.message || 'Workflow changed. Paste again.';
      renderChrome();
    }
    return;
  }
  if (next.type === 'chosen-subgraph') {
    if (selection.kind === 'node' && selection.id === next.id && drafts && next.version === data.version) {
      drafts.attrs.graph_file = next.value;
      renderInspector();
      propertyChanged(true);
    }
    return;
  }
  if (next.type === 'chosen-root') {
    if (selection.kind === 'graph' && drafts) {
      drafts.attrs.workspace_root = next.value;
      renderInspector();
      propertyChanged(true);
    }
    return;
  }
  if (next.type === 'stage-history' || next.type === 'stage-update') {
    if (!stageView || stageView.token !== next.token) return;
    if (next.chunk !== undefined) {
      const row = stageView.rows.get(next.id);
      if (row) renderRecord({ ...row.record, response: (row.record.response ?? '') + next.chunk });
    } else if (next.entry) renderRecord(next.entry);
    else if (next.error) stageView.entries.replaceChildren(element('p', 'log-error', next.error));
    else if (!next.records.length && !stageView.rows.size) {
      stageView.entries.replaceChildren(element('p', 'quiet', 'No recorded runs for this stage yet.'));
    } else {
      for (const record of next.records) renderRecord(record, true);
    }
    return;
  }
  if (next.type === 'error') {
    pastedGroup = undefined;
    newStage = undefined;
    if (propertyEdit && next.editId === propertyEdit.id) {
      propertyEdit = undefined;
      deferred = [];
      dirty = true;
      clearTimeout(propertyTimer);
      message = next.message;
      renderChrome();
      return;
    }
    pending = undefined;
    message = next.message;
    renderChrome();
    renderInspector();
    return;
  }
  if (next.type !== 'document') return;
  const changed = next.version !== data.version;
  if (changed) approvedVersion = undefined;
  if (changed) dismissMenu();
  const wasPending = pending && next.editId === pending;
  const confirmed = propertyEdit && next.editId === propertyEdit.id;
  data = next;
  renderReview(data.review);
  if (extractedStage && data.graph?.nodes.some(n => n.id === extractedStage)) {
    selection = { kind:'node', id:extractedStage };
    extractedStage = undefined;
  }
  const created = wasPending && newStage && data.graph?.nodes.some(n => n.id === newStage);
  const pasted = wasPending && pastedGroup;
  if (wasPending) {
    pending = undefined;
    if (pasted) selection = { kind: 'group', ids: pasted };
    pastedGroup = undefined;
    if (created) {
      selection = { kind: 'node', id: newStage };
    }
    newStage = undefined;
  }
  if (confirmed) {
    const { kind, name, id } = propertyEdit.operation;
    const previousType = inspector.dataset.nodeType;
    propertyEdit = undefined;
    if (kind === 'node' && name !== id) {
      selection.id = name;
      if (connectFrom === id) connectFrom = name;
    }
    const current = resolveSelection();
    if (kind === 'node' && current) {
      if (previousType !== current.type && !inspector.querySelector('input:focus, textarea:focus')) renderInspector();
      inspector.querySelector('h2').textContent = current.attrs.label || current.id;
      if (current.declared) inspector.querySelector('.inspector-actions .primary')?.remove();
    }
    message = '';
  } else if (changed || wasPending) {
    clearTimeout(propertyTimer);
    dirty = false;
    propertyEdit = undefined;
    deferred = [];
    drafts = undefined;
    if (!resolveSelection()) selection = { kind: 'graph' };
    if (connectFrom && !data.graph?.nodes.some(node => node.id === connectFrom)) connectFrom = undefined;
  }
  if (!drag) draw();
  if (pasted && selection.kind === 'group') {
    const points = pasted.map(id => positions.get(id));
    const xs = points.map(p => p.x), ys = points.map(p => p.y);
    centerView((Math.min(...xs)+Math.max(...xs)+nodeWidth)/2, (Math.min(...ys)+Math.max(...ys)+nodeHeight)/2);
    rememberView();
  }
  if (created) {
    const p = positions.get(selection.id), c = viewCenter();
    if (p && ((Math.abs(p.x+p.width/2-c.x)+p.width/2)*zoom > viewport.clientWidth/2 ||
      (Math.abs(p.y+p.height/2-c.y)+p.height/2)*zoom > viewport.clientHeight/2)) frameSelected();
  }
  renderChrome();
  if (!confirmed && (changed || wasPending)) renderInspector();
  else if (drafts) updateOllamaField();
  renderTray();
  if (confirmed) {
    if (dirty && (deferred.length || propertyTimer === undefined)) flushProperties();
    if (!dirty && !propertyEdit) {
      for (const action of deferred.splice(0)) action();
    }
  }
});
send('ready');
renderChrome();
renderInspector();
renderTray();
