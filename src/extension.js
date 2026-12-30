'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { exec } = require('node:child_process');
const { parse, visualEdit, shapes, nodeText, clipboardContent, selectionText } = require('./dot');
const { validate, outputFileError } = require('./rules');
const { extract } = require('./extract');
const { runPipeline } = require('./runner');
const { projectFiles } = require('./files');
const { modelOptions, requestOllama, defaultOllamaURL } = require('./model-options');
const { expand } = require('./variables');
const { readStageLog } = require('./stage-log');

const starter = [
  'digraph Review {', '    graph [label="Draft review", goal="Prepare a concise implementation plan"]',
  '    rankdir=TB', '', '    start [shape=Mdiamond, label="Start"]',
  '    draft [shape=box, label="Draft plan", prompt="Draft a plan to achieve this goal: $goal"]',
  '    review [shape=hexagon, label="Review plan"]',
  '    revise [shape=box, label="Revise plan", prompt="Revise the initial plan with a focus on testability."]',
  '    done [shape=Msquare, label="Done"]', '', '    start -> draft -> review',
  '    review -> done [label="[A] Approve"]', '    review -> revise [label="[R] Revise"]',
  '    revise -> review', '}', ''
].join('\n');

async function childFile(root, file, workspace, requireDot = true) {
  if (!root) throw new Error('Save the parent workflow first.');
  if (typeof file !== 'string' || !file.trim() || (requireDot && !/\.dot$/i.test(file)))
    throw new Error('Choose a .dot workflow.');
  const resolved = await fs.realpath(path.resolve(root, file));
  const relative = path.relative(await fs.realpath(workspace || root), resolved);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('Child workflow must be inside the workspace.');
  if (!(await fs.stat(resolved)).isFile()) throw new Error('Choose a workflow file.');
  return resolved;
}

// Record declared children before a shell or model stage can change them.
async function snapshotChildren(graph, root, workspace, signal, depth = 1, snapshots = new Map()) {
  if (depth >= 12) return snapshots;
  for (const node of graph.nodes.values()) {
    signal.throwIfAborted();
    const file = node.type === 'subgraph' ? node.attrs.graph_file :
      node.type === 'stack.manager_loop' ? node.attrs['stack.child_dotfile'] || graph.attrs['stack.child_dotfile'] : undefined;
    if (!file) continue;
    try {
      const child = await childFile(root, file, workspace);
      if (snapshots.has(child)) continue;
      const text = await fs.readFile(child, 'utf8');
      const parsed = parse(text);
      snapshots.set(child, createHash('sha256').update(text).digest('hex'));
      await snapshotChildren(parsed, path.dirname(child), workspace, signal, depth + 1, snapshots);
    } catch {
      // An unused branch may be missing. Resolve it normally if reached, without automatic approval.
      signal.throwIfAborted();
    }
  }
  return snapshots;
}

function configuredOllamaURL(uri) {
  return vscode.workspace.getConfiguration('attractor', uri).get('defaultOllamaURL', defaultOllamaURL).trim() || defaultOllamaURL;
}

function activate(context) {
  const diagnostics = vscode.languages.createDiagnosticCollection('attractor');
  const output = vscode.window.createOutputChannel('Attractor');
  const store = context.storageUri ?? context.globalStorageUri;
  const sessions = new Map();
  const customHandlers = new Map();
  const transforms = [];
  const lintRules = [];

  function refresh(session, editId) {
    const { document } = session;
    try {
      session.graph = parse(document.getText());
      session.issues = validate(session.graph, { handlers: customHandlers.keys(), rules: lintRules });
      session.error = '';
    } catch (error) {
      session.graph = undefined;
      session.error = error.message;
      session.issues = [{ rule: 'dot_syntax', message: error.message, severity: 'error', offset: error.offset ?? 0 }];
    }
    diagnostics.set(document.uri, session.issues.map(issue => {
      const start = document.positionAt(issue.offset ?? 0);
      const line = document.lineAt(start.line);
      const range = new vscode.Range(start, new vscode.Position(start.line, Math.max(start.character, line.text.length)));
      const diagnostic = new vscode.Diagnostic(range, issue.message, issue.severity === 'error'
        ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
      diagnostic.source = 'Attractor';
      diagnostic.code = issue.rule;
      return diagnostic;
    }));
    update(session, editId);
  }
  function broadcast(session, message) {
    for (const panel of session.panels) void panel.webview.postMessage(message);
  }
  function update(session, editId) {
    const { graph } = session;
    broadcast(session, {
      type: 'document', editId, version: session.document.version, error: session.error, issues: session.issues,
      graph: graph && {
        name: graph.name, attrs: graph.attrs,
        nodes: [...graph.nodes.values()].map(({ id, type, attrs, own, declarations }) => ({
          id, type, attrs, own, declared: declarations.length > 0
        })),
        edges: graph.edges.map(({ id, from, to, own, attrs }) => ({ id, from, to, own, attrs }))
      },
      shapes, running: Boolean(session.run), hasRun: Boolean(session.lastDirectory),
      autoApprove: session.autoApprove === true, canvasView: session.canvasView,
      defaultOllamaURL: configuredOllamaURL(session.document.uri),
      stages: session.stages, status: session.status, events: session.events, context: session.context,
      review: session.reviews.values().next().value?.question
    });
  }
  function resolveCustomTextEditor(document, panel) {
    const key = document.uri.toString();
    let session = sessions.get(key);
    if (!session) {
      const viewKey = 'canvas.' + createHash('sha256').update(key).digest('hex');
      session = { document, panels: new Set(), logViews: new Map(), editQueue: Promise.resolve(),
        viewKey, canvasView: context.globalState.get(viewKey),
        events: [], stages: Object.create(null), status: '', lastDirectory: '', reviews: new Map() };
      sessions.set(key, session);
    }
    session.panels.add(panel);
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    panel.webview.html = webviewHtml(panel.webview, media);
    const subscription = panel.webview.onDidReceiveMessage(message => {
      const report = error => {
        void panel.webview.postMessage({ type: 'error', editId: message.editId, message: error.message ?? String(error) });
        update(session);
      };
      if (message?.type === 'ready') refresh(session);
      else if (message?.type === 'choose-subgraph' || message?.type === 'open-subgraph') {
        void (async () => {
          const stage = session.graph?.nodes.get(message.id);
          if (stage?.type !== 'subgraph' || message.version !== document.version) return;
          if (document.isUntitled) throw new Error('Save the parent workflow first.');
          const root = path.dirname(document.uri.fsPath);
          const workspace = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
          const choose = message.type === 'choose-subgraph';
          let file = stage.attrs.graph_file;
          if (choose) {
            const [picked] = await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.file(root),
              canSelectMany: false, canSelectFolders: false, canSelectFiles: true,
              filters: { 'Attractor workflows': ['dot'] }, openLabel: 'Use subgraph' }) ?? [];
            if (!picked) return;
            file = picked.fsPath;
          }
          const target = await childFile(root, file, workspace);
          if (!path.relative(await fs.realpath(document.uri.fsPath), target))
            throw new Error('A workflow cannot call itself.');
          if (choose) {
            await panel.webview.postMessage({ type: 'chosen-subgraph', id: stage.id, version: message.version,
              value: path.relative(root, target).split(path.sep).join('/') });
          } else {
            await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(target), 'attractor.graph',
              { preview: false, viewColumn: panel.viewColumn });
          }
        })().catch(report);
      }
      else if (message?.type === 'canvas-view') {
        const { x, y, zoom } = message;
        if (message.fit === true) session.canvasView = undefined;
        else if ([x, y, zoom].every(Number.isFinite) && zoom >= 0.02 && zoom <= 2.5)
          session.canvasView = { x, y, zoom };
        else return;
        clearTimeout(session.viewTimer);
        session.viewTimer = setTimeout(() => saveView(session), 160);
      }
      else if (message?.type === 'save-group') {
        session.editQueue = session.editQueue.then(async () => {
          if (!session.graph || message.version !== document.version) throw new Error('Workflow changed. Select the stages again.');
          if (document.isUntitled || document.uri.scheme !== 'file') throw new Error('Save the parent workflow to disk first.');
          const root = path.dirname(document.uri.fsPath);
          const workspace = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath || root;
          const file = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(path.join(root, 'Selection.dot')),
            filters: { 'Attractor workflows': ['dot'] }, saveLabel: 'Save as'
          });
          if (!file) return;
          if (file.scheme !== 'file' || !/\.dot$/i.test(file.fsPath)) throw new Error('Choose a new .dot file.');
          const dir = await fs.realpath(path.dirname(file.fsPath));
          const base = await fs.realpath(workspace);
          const rel = path.relative(base, dir);
          if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
            throw new Error('Save the subgraph inside the current workspace.');
          const existing = await fs.lstat(file.fsPath).catch(error => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (existing) throw new Error('File already exists. Choose a new name for the subgraph.');
          const parentDir = await fs.realpath(root);
          if (document.isClosed || message.version !== document.version) throw new Error('Workflow changed. Select the stages again.');
          const name = path.relative(parentDir, path.join(dir, path.basename(file.fsPath))).split(path.sep).join('/');
          const source = document.getText();
          const result = extract(source, message.items, name, parentDir, base);
          const changes = new vscode.WorkspaceEdit();
          changes.createFile(file, { overwrite:false, contents:Buffer.from(result.child, 'utf8') });
          await applyText(session, source, result.parent, message.editId, changes);
          await panel.webview.postMessage({ type: 'extracted', id:result.id, message:'Extracted ' + name });
        }).catch(report);
      }
      else if (['copy-node','copy-group','paste-node'].includes(message?.type)) {
        session.editQueue = session.editQueue.then(async () => {
          if (!session.graph || document.version !== message.version) throw new Error('Workflow changed. Try again.');
          if (message.type === 'copy-group') {
            await vscode.env.clipboard.writeText(selectionText(session.graph, message.items));
            await panel.webview.postMessage({ type: 'clipboard', message: 'Copied ' + message.items.length + ' nodes as DOT' });
          } else if (message.type === 'copy-node') {
            const node = session.graph.nodes.get(message.id);
            if (!node) throw new Error('The selected stage no longer exists.');
            await vscode.env.clipboard.writeText(nodeText(node));
            await panel.webview.postMessage({ type: 'clipboard', message: 'Copied ' + node.id + ' as DOT' });
          } else {
            const content = clipboardContent(await vscode.env.clipboard.readText(), session.graph);
            await panel.webview.postMessage({ type: 'clipboard', ...content, version: message.version });
          }
        }).catch(error => panel.webview.postMessage({ type: 'clipboard', message: error.message }));
      }
      else if (message?.type === 'choose-root') {
        const base = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ?? path.dirname(document.uri.fsPath);
        void Promise.resolve(vscode.window.showOpenDialog({ defaultUri: vscode.Uri.file(base),
          canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Set workflow scope' }))
          .then(async selected => {
            if (!selected?.length) return;
            const folder = await require('./files').checked(base, selected[0].fsPath);
            const rel = path.relative(base, folder).split(path.sep).join('/');
            await panel.webview.postMessage({ type: 'chosen-root', value: '${workspaceFolder}' + (rel ? '/' + rel : '') });
          }).catch(report);
      }
      else if (message?.type === 'stage-log') {
        session.logViews.delete(panel);
        if (!session.graph?.nodes.has(message.node)) return;
        const view = { node: message.node, token: message.token };
        session.logViews.set(panel, view);
        const reply = fields => {
          if (session.logViews.get(panel) === view) {
            void panel.webview.postMessage({ type: 'stage-history', token: view.token, ...fields });
          }
        };
        void readStageLog(document.uri.fsPath, view.node).then(records => reply({ records }),
          error => reply({ error: error.message }));
      } else if (message?.type === 'edit') {
        session.editQueue = session.editQueue.then(() => edit(session, message)).catch(report);
      } else if (message?.type === 'save') {
        void session.editQueue.then(() => document.save()).catch(report);
      } else if (message?.type === 'answer') {
        const pending = session.reviews.get(message.question);
        if (pending?.question.choices.some(choice => choice.id === message.choice)) pending.resolve(message.choice);
      } else if (message?.type === 'source') {
        void vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside }).catch(report);
      } else if (message?.type === 'run' || message?.type === 'resume') {
        void run(session, message.type === 'resume', message.mode, message).catch(report);
      } else if (message?.type === 'cancel') {
        session.run?.abort(new Error('Run cancelled.'));
      } else if (message?.type === 'logs') {
        if (session.lastDirectory) {
          void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(session.lastDirectory)).then(undefined, report);
        } else output.show(true);
      }
    });
    panel.onDidDispose(() => {
      saveView(session);
      subscription.dispose();
      session.panels.delete(panel);
      session.logViews.delete(panel);
      if (!session.panels.size && session.reviews.size) session.run?.abort(new Error('Review closed.'));
      release(session);
    });
  }
  function saveView(session) {
    if (!session.viewTimer) return;
    clearTimeout(session.viewTimer);
    session.viewTimer = undefined;
    void context.globalState.update(session.viewKey, session.canvasView).then(undefined,
      error => output.appendLine('Could not save canvas view: ' + error.message));
  }
  function release(session) {
    if (session.panels.size || session.run) return;
    diagnostics.delete(session.document.uri);
    sessions.delete(session.document.uri.toString());
  }
  async function edit(session, message) {
    const { document } = session;
    if (message.version !== document.version) throw new Error('The DOT document changed. Check the latest properties before editing.');
    const source = document.getText();
    const next = visualEdit(source, parse(source), message.operation);
    if (next === source) { update(session, message.editId); return; }
    parse(next);
    return applyText(session, source, next, message.editId, new vscode.WorkspaceEdit());
  }
  async function applyText(session, source, next, editId, workspaceEdit) {
    const { document } = session;
    let prefix = 0;
    let suffix = 0;
    while (prefix < Math.min(source.length, next.length) && source[prefix] === next[prefix]) prefix++;
    while (suffix < Math.min(source.length, next.length) - prefix && source.at(-1 - suffix) === next.at(-1 - suffix)) suffix++;
    // VS Code positions cannot address the interior of CRLF.
    if (source[prefix - 1] === '\r' && source[prefix] === '\n') prefix--;
    if (source[source.length - suffix - 1] === '\r' && source[source.length - suffix] === '\n') suffix--;
    workspaceEdit.replace(document.uri, new vscode.Range(document.positionAt(prefix), document.positionAt(source.length - suffix)),
      next.slice(prefix, next.length - suffix));
    session.applying = { text: next, id: editId };
    try {
      if (!await vscode.workspace.applyEdit(workspaceEdit)) throw new Error('VS Code could not apply the graph edit.');
    } catch (error) {
      session.applying = undefined;
      throw error;
    }
  }
  async function run(session, resume, requestedMode, request) {
    if (session.run) return;
    if (!session.graph || session.issues.some(issue => issue.severity === 'error')) throw new Error('Resolve the graph errors before running.');
    const controller = new AbortController();
    const automatic = request.autoApprove === true && requestedMode === 'live';
    session.autoApprove = automatic;
    session.run = controller;
    update(session);
    try {
      let resumeFrom;
      let mode = requestedMode === 'live' ? 'live' : 'simulate';
      if (resume) {
        const files = await vscode.window.showOpenDialog({
          defaultUri: vscode.Uri.joinPath(store, 'runs'), canSelectMany: false,
          openLabel: 'Resume Attractor run', filters: { JSON: ['json'] }
        });
        if (!files?.length) return;
        if (path.basename(files[0].fsPath) !== 'checkpoint.json') throw new Error('Select checkpoint.json from the run directory.');
        resumeFrom = path.dirname(files[0].fsPath);
        const manifest = JSON.parse(await fs.readFile(path.join(resumeFrom, 'manifest.json'), 'utf8'));
        mode = manifest.mode;
        if (!['live', 'simulate'].includes(mode)) throw new Error('The selected checkpoint has an unknown run mode.');
      }
      if (mode === 'live' && !vscode.workspace.isTrusted) throw new Error('Live runs require a trusted workspace.');
      controller.signal.throwIfAborted();
      // Capture the same document version for parsing and the checkpoint identity.
      const document = session.document;
      if (automatic && request.version !== document.version) throw new Error('Workflow changed. Review it before running again.');
      session.autoApprove = automatic && mode === 'live';
      const source = document.getText();
      const graph = parse(source);
      const folder = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
      const cwd = folder ?? (document.uri.scheme === 'file' ? path.dirname(document.uri.fsPath) : undefined);
      session.stages = Object.create(null);
      session.events = [];
      session.context = {};
      session.status = mode === 'live' ? 'Live run · ' + (automatic ? 'Auto-approve' : 'Ask first') : 'Simulation';
      session.events.push(session.status);
      update(session);
      const shared = {
        mode, handlers: new Map(customHandlers), transforms: [...transforms], rules: [...lintRules],
        ask: question => interview(session, question, () => update(session)),
      };
      const onEvent = event => {
        if (event.context) session.context = event.context;
        if (event.type === 'pipeline-started' || event.type === 'pipeline-restarted') {
          session.lastDirectory = event.directory;
          session.stages = Object.create(null);
        }
        if (event.type === 'stage-started') session.stages[event.node] = 'running';
        if (event.type === 'stage-completed') session.stages[event.node] = event.status;
        const detail = [
          event.type,
          event.node,
          event.status ?? event.outcome?.status,
          event.outcome?.failure_reason,
          event.outcome?.notes,
          event.message
        ].filter(Boolean).join(' · ');
        output.appendLine(detail);
        if (event.type !== 'checkpoint') session.events = [...session.events.slice(-99), detail];
        update(session);
      };
      async function runGraph(dot, text, graphFile, signal, logsRoot, events, ancestry, extra = {}, approved = session.autoApprove) {
        const root = graphFile && path.dirname(graphFile);
        const environment = Object.create(null);
        const requested = [...new Set([...text.matchAll(/\$\{env:([a-zA-Z_]\w*)\}/g)].map(m => m[1]))];
        if (requested.length && mode === 'live') {
          const allow = await vscode.window.showWarningMessage('Share environment values with this workflow?',
            { modal: true, detail: graphFile + '\n' + requested.join(', ') +
              '\nValues may appear in model requests, files and logs. Never approve secrets.' }, 'Share values');
          if (allow !== 'Share values') throw new Error('Environment access declined.');
        }
        for (const key of requested) {
          if (mode === 'live' && process.env[key] === undefined) throw new Error('Missing environment variable ' + key);
          environment[key] = mode === 'live' ? process.env[key] : 'simulated-' + key;
        }
        signal.throwIfAborted();
        const settings = { graphFile, workspaceFolder: cwd, environment };
        const ollamaURL = configuredOllamaURL(vscode.Uri.file(graphFile));
        const approvals = approvalPlan(dot, settings, approved);
        const project = await projectFiles(vscode, settings, dot, (dir, name, contents, token, original, check, id, overwrite) =>
          writeOutput(dir, name, contents, token, original, check,
            approvals.files.get(id) === path.join(dir, name), overwrite));
        return runPipeline(dot, {
          ...shared, ...extra, signal, logsRoot, graphFile, onEvent: events,
          backend: mode === 'live' ? args => modelRequest(args, ollamaURL) : undefined,
          workspaceFolder: cwd, environment, files: project.perform, writeOutput: project.write,
          tool: mode === 'live' ? args => runTool(args, dot.attrs.workspace_root ? project.root : cwd,
            approvals.commands.has(args.node.id) && approvals.commands.get(args.node.id) === args.command) : undefined,
          onStageLog: entry => {
            for (const open of sessions.values()) {
              if (open.document.uri.fsPath !== graphFile) continue;
              for (const [panel, view] of open.logViews) {
                if (view.node !== entry.node) continue;
                // Once the panel has the input, only send newly generated text.
                if (entry.status === 'running' && entry.response && view.streamId === entry.id) {
                  const chunk = entry.response.slice(view.length);
                  view.length = entry.response.length;
                  void panel.webview.postMessage({ type: 'stage-update', token: view.token, id: entry.id, chunk });
                } else {
                  view.streamId = entry.id;
                  view.length = entry.response?.length ?? 0;
                  void panel.webview.postMessage({ type: 'stage-update', token: view.token, entry });
                }
              }
            }
          },
          fingerprint: createHash('sha256').update(text).digest('hex'),
          child: async ({ file, stageDir, signal: childSignal, steering, initialContext, initialModel, onEvent: childEvent }) => {
            const childPath = await childFile(root, file, cwd, initialContext !== undefined);
            const key = process.platform === 'win32' ? childPath.toLowerCase() : childPath;
            if (ancestry.includes(key) || ancestry.length >= 12) throw new Error('Recursive child workflow.');
            if (initialContext && vscode.workspace.textDocuments.some(doc =>
              doc.isDirty && !path.relative(doc.uri.fsPath, childPath)))
              throw new Error('Save changes to ' + file + ' before running the subgraph.');
            const childText = await fs.readFile(childPath, 'utf8');
            const inherit = approved && childSnapshots.get(childPath) === createHash('sha256').update(childText).digest('hex');
            if (approved && !inherit) onEvent({ type: 'approval-mode', message: file + ' changed or was unavailable at startup · Ask first' });
            return runGraph(parse(childText), childText, childPath, childSignal,
              path.join(stageDir, 'children'), childEvent, [...ancestry, key], { steering, initialContext, initialModel }, inherit);
          }
        });
      }
      const filePath = document.uri.fsPath;
      if (!path.isAbsolute(filePath) || document.isUntitled) throw new Error('Save the DOT file before running.');
      const real = filePath && await fs.realpath(filePath).catch(() => filePath);
      const childSnapshots = session.autoApprove
        ? await snapshotChildren(graph, path.dirname(filePath), cwd, controller.signal) : new Map();
      const result = await runGraph(graph, source, filePath, controller.signal,
        vscode.Uri.joinPath(store, 'runs').fsPath, onEvent, real ? [process.platform === 'win32' ? real.toLowerCase() : real] : [],
        { resumeFrom });
      session.status = result.outcome.failure_reason || 'Run finished · ' + result.outcome.status.replaceAll('_', ' ');
    } catch (error) {
      session.status = controller.signal.aborted ? 'Run cancelled' : error.message;
      if (!controller.signal.aborted) output.appendLine(error.stack ?? error.message);
    } finally {
      session.run = undefined;
      session.autoApprove = false;
      update(session);
      release(session);
    }
  }

  const provider = { resolveCustomTextEditor };
  context.subscriptions.push(
    diagnostics, output,
    vscode.workspace.onDidChangeConfiguration(event => {
      for (const session of sessions.values()) {
        if (event.affectsConfiguration('attractor.defaultOllamaURL', session.document.uri)) update(session);
      }
    }),
    vscode.window.registerCustomEditorProvider('attractor.graph', provider, { supportsMultipleEditorsPerDocument: true }),
    vscode.workspace.onDidChangeTextDocument(event => {
      const session = sessions.get(event.document.uri.toString());
      if (session && event.contentChanges.length) {
        const applying = session.applying;
        session.applying = undefined;
        const ownEdit = applying && event.document.getText() === applying.text;
        refresh(session, ownEdit ? applying.id : undefined);
      }
    }),
    vscode.commands.registerCommand('attractor.new', async () => {
      const parent = vscode.workspace.workspaceFolders?.[0]?.uri;
      const uri = await vscode.window.showSaveDialog({
        defaultUri: parent && vscode.Uri.joinPath(parent, 'workflow.attractor.dot'),
        filters: { 'Attractor DOT': ['dot'] }, saveLabel: 'Create Workflow'
      });
      if (!uri) return;
      if (uri.scheme !== 'file') throw new Error('Select a local or workspace file.');
      try { await fs.writeFile(uri.fsPath, starter, { flag: 'wx' }); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        void vscode.window.showErrorMessage('That file already exists. Open it with Attractor: Open Graph.');
        return;
      }
      await vscode.commands.executeCommand('vscode.openWith', uri, 'attractor.graph');
    }),
    vscode.commands.registerCommand('attractor.open', async uri => {
      uri ??= vscode.window.activeTextEditor?.document.uri;
      if (!uri || !uri.path.endsWith('.dot')) {
        [uri] = await vscode.window.showOpenDialog({ filters: { DOT: ['dot'] }, canSelectMany: false }) ?? [];
      }
      if (uri) await vscode.commands.executeCommand('vscode.openWith', uri, 'attractor.graph');
    }),
    { dispose: () => {
      for (const session of sessions.values()) {
        saveView(session);
        session.run?.abort(new Error('Extension stopped.'));
      }
    } }
  );
  return {
    registerHandler(type, handler) {
      if (customHandlers.has(type)) throw new Error('Handler already registered: ' + type);
      customHandlers.set(type, handler);
      for (const session of sessions.values()) refresh(session);
      return new vscode.Disposable(() => {
        customHandlers.delete(type);
        for (const session of sessions.values()) refresh(session);
      });
    },
    registerTransform(transform) { return register(transforms, transform); },
    registerLintRule(rule) { return register(lintRules, rule); }
  };
  function register(list, item) {
    list.push(item);
    for (const session of sessions.values()) refresh(session);
    return new vscode.Disposable(() => {
      const index = list.indexOf(item);
      if (index >= 0) list.splice(index, 1);
      for (const session of sessions.values()) refresh(session);
    });
  }
}

async function interview(session, { node, choices, signal, timeout, review }, refresh) {
  signal.throwIfAborted();
  if (!session.panels.size) {
    session.run?.abort(new Error('Review closed.'));
    return 'skip';
  }
  const id = randomBytes(12).toString('hex');
  const question = { id, title: String(node.attrs.label || node.id), choices, review };
  let timer;
  let cancel;
  try {
    return await new Promise(resolve => {
      cancel = () => resolve('skip');
      signal.addEventListener('abort', cancel, { once: true });
      if (timeout) timer = setTimeout(() => resolve('timeout'), timeout);
      session.reviews.set(id, { question, resolve });
      refresh();
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    session.reviews.delete(id);
    refresh();
  }
}

async function modelRequest({ node, model, history, prompt, signal, onEvent, onModel, onChunk }, ollamaURL) {
  if (model.model_connection === 'ollama')
    return requestOllama({ node, model: { ...model, ollama_url: model.ollama_url || ollamaURL },
      history, prompt, signal, onEvent, onModel, onChunk });
  const cancel = new vscode.CancellationTokenSource();
  const abort = () => cancel.cancel();
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const available = await vscode.lm.selectChatModels({});
    signal.throwIfAborted();
    const candidate = available.find(item => (!model.llm_provider || item.vendor === model.llm_provider)
      && (!model.llm_model || item.id === model.llm_model || item.family === model.llm_model));
    if (!candidate) {
      const requested = [model.llm_provider, model.llm_model].filter(Boolean).join('/');
      const detail = requested ? ' matching ' + requested : '';
      throw new Error('VS Code returned no available chat models' + detail
        + '. Sign in to a model provider such as GitHub Copilot Chat, make sure its chat models are available in this VS Code window, then run the workflow again. Simulation remains available from More actions.');
    }
    const ollama = candidate.vendor === 'ollama-models';
    const options = modelOptions(model, ollama);
    if (ollama && options.reasoning_effort !== undefined)
      throw new Error('For per-task reasoning, select Ollama under Model connection. The Ollama VS Code provider uses a global thinking setting.');
    const requested = Object.keys(options).length ? ' · requested ' + JSON.stringify(options) : '';
    onModel?.(candidate.vendor + ' / ' + candidate.id + requested);
    onEvent?.('model-selected', { node: node.id, message: [
      candidate.name || candidate.family || candidate.id,
      'vendor=' + candidate.vendor,
      'id=' + candidate.id,
      candidate.family && 'family=' + candidate.family,
      candidate.version && 'version=' + candidate.version,
      'maxInputTokens=' + candidate.maxInputTokens + requested
    ].filter(Boolean).join(' · ') });
    const messages = history.flatMap(turn => [vscode.LanguageModelChatMessage.User(turn.prompt),
      vscode.LanguageModelChatMessage.Assistant(turn.response)]);
    messages.push(vscode.LanguageModelChatMessage.User(prompt));
    let answer;
    try {
      answer = await candidate.sendRequest(messages, requested ? { modelOptions: options } : {}, cancel.token);
    } catch (error) {
      throw describeModelError(error, candidate);
    }
    let response = '';
    try {
      for await (const chunk of answer.text) {
        signal.throwIfAborted();
        response += chunk;
        onChunk?.(chunk);
      }
    } catch (error) {
      throw describeModelError(error, candidate);
    }
    return response;
  } finally {
    signal.removeEventListener('abort', abort);
    cancel.dispose();
  }
}

function describeModelError(error, model) {
  const fields = ['name', 'message', 'code', 'cause', 'status', 'retryAfter']
    .filter(key => error?.[key] !== undefined)
    .map(key => {
      let value;
      try { value = typeof error[key] === 'string' ? error[key] : JSON.stringify(error[key]); }
      catch { value = String(error[key]); }
      return key + '=' + value;
    });
  const explanation = fields.length ? fields.join(' · ') : String(error);
  const providerMessage = error?.message;
  const genericProviderFailure = typeof providerMessage === 'string'
    && /provider reported a failed response without any error details/i.test(providerMessage);
  const nextStep = genericProviderFailure
    ? '. VS Code did not provide the underlying API error. Check that this model can answer in VS Code Chat with the same provider configuration and API key.'
    : '';
  return new Error('Request to ' + (model.name || model.family || model.id) + ' (vendor ' + model.vendor
    + ', id ' + model.id + ') failed: ' + explanation + nextStep);
}

function approvalPlan(graph, settings, enabled) {
  const commands = new Map(), files = new Map();
  if (enabled) {
    const root = graph.attrs.workspace_root
      ? path.resolve(settings.workspaceFolder, expand(graph.attrs.workspace_root, {}, settings))
      : path.dirname(settings.graphFile);
    for (const node of graph.nodes.values()) {
      if (node.type === 'tool' && typeof node.attrs.tool_command === 'string') {
        commands.set(node.id, node.attrs.tool_command);
      }
      const target = node.type === 'file.edit' ? node.attrs.path :
        ['codergen', 'file.write'].includes(node.type) ? node.attrs.output_file : undefined;
      if (!target || node.attrs.overwrite === 'never') continue;
      try {
        files.set(node.id, path.resolve(root, expand(target, { 'graph.goal': graph.attrs.goal ?? '' }, settings)));
      } catch {
        // Paths that require runtime context retain normal replacement prompts.
      }
    }
  }
  return { commands, files };
}

async function writeOutput(root, name, contents, signal, original, recheck, automatic, overwrite) {
  const issue = outputFileError(name);
  if (issue) throw new Error(issue);
  const file = path.join(root, name);
  const existing = await fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  function checkEditor() {
    const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
    if (vscode.workspace.textDocuments.some(doc => doc.isDirty && normalize(doc.uri.fsPath) === normalize(file))) {
      throw new Error('Save your unsaved edits to ' + file + ' before writing this output.');
    }
  }
  checkEditor();
  signal.throwIfAborted();
  if (original !== undefined && (!existing || await fs.readFile(file, 'utf8') !== original))
    throw new Error('File changed before editing: ' + file);
  if (existing) {
    if (overwrite === 'never') throw new Error('File already exists: ' + file);
    if (!existing.isFile()) throw new Error('Expected a regular output file at ' + file);
    if (await fs.readFile(file, 'utf8') === contents) return file;
    if (!automatic) {
      const choice = await vscode.window.showWarningMessage('Replace ' + name + '?',
        { modal: true, detail: file }, 'Replace');
      if (choice !== 'Replace') throw new Error('Replacement declined for ' + file);
    }
  }
  signal.throwIfAborted();
  const temporary = path.join(root, '.attractor-' + randomBytes(16).toString('hex') + '.tmp');
  await recheck();
  signal.throwIfAborted();
  try {
    await fs.writeFile(temporary, contents, { flag: 'wx', signal, mode: existing?.mode ?? 0o644 });
    if (existing) {
      const latest = await fs.lstat(file);
      if (!latest.isFile() || latest.ino !== existing.ino || latest.ctimeMs !== existing.ctimeMs) {
        throw new Error('Output changed while waiting for confirmation: ' + file);
      }
      checkEditor();
      signal.throwIfAborted();
      await fs.rename(temporary, file);
    } else {
      // Publish the complete file only if another writer hasn't created it.
      checkEditor();
      signal.throwIfAborted();
      await fs.link(temporary, file);
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return file;
}

async function runTool({ node, command, input, stageDir, signal }, cwd, automatic) {
  if (!cwd) throw new Error('Open a workspace or save the workflow before running shell commands.');
  if (!automatic) {
    const answer = await vscode.window.showWarningMessage('Run shell command for ' + node.id + '?', {
      modal: true, detail: command + '\n\nWorking directory: ' + cwd + (input ? '\nATTRACTOR_INPUT: ' + input : '')
    }, 'Run Command');
    if (answer !== 'Run Command') throw new Error('Shell command was declined.');
  }
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    exec(command, { cwd, signal, windowsHide: true, maxBuffer: 1024 * 1024,
      env: { ...process.env, ATTRACTOR_STAGE_DIR: stageDir, ATTRACTOR_INPUT: input } }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ stdout, stderr, exitCode: error?.code ?? 0 });
    });
  });
}

function webviewHtml(webview, media) {
  const nonce = randomBytes(18).toString('base64');
  const uri = name => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ' + webview.cspSource +
    ' \'unsafe-inline\'; script-src \'nonce-' + nonce + '\';">' +
    '<link rel="stylesheet" href="' + uri('graph.css') + '"><title>Attractor Graph</title></head>' +
    '<body><div id="app"></div><script nonce="' + nonce + '" src="' + uri('markdown-it.min.js') + '"></script>' +
    '<script nonce="' + nonce + '" src="' + uri('graph.js') + '"></script></body></html>';
}

module.exports = { activate };
