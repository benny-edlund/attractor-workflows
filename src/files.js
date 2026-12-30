'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { expand } = require('./variables');
const { outputFileError } = require('./rules');

function glob(pattern) {
  if (!pattern) return undefined;
  const parts = pattern.replaceAll('\\', '/').split('/');
  const matchers = parts.map(part => part === '**' ? null :
    new RegExp('^' + part.replace(/[.+^{}$()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.') + '$'));
  return name => {
    const segments = name.split('/');
    let current = new Set([0]);
    for (const matcher of matchers) {
      if (matcher === null) {
        for (let i = Math.min(...current); i <= segments.length; i++) current.add(i);
      } else {
        current = new Set([...current].filter(i => i < segments.length && matcher.test(segments[i])).map(i => i + 1));
      }
    }
    return current.has(segments.length);
  };
}

function inside(base, file) {
  const rel = path.relative(base, file);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep))
    throw new Error('Outside workflow scope: ' + file);
  return rel;
}

async function checked(base, name) {
  if (!name || /[\x00-\x1f]/.test(name) || name.split(/[\\/]/).includes('..'))
    throw new Error('Invalid or traversing path: ' + name);
  const file = path.resolve(base, name);
  const rel = inside(base, file);
  let current = base;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    if (/[:*?"<>|]|[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))
      throw new Error('Unsupported path component: ' + part);
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (stat?.isSymbolicLink() || stat?.isFile() && stat.nlink > 1)
      throw new Error('Linked paths are not allowed: ' + current);
    if (stat) inside(await fs.realpath(base), await fs.realpath(current));
  }
  return file;
}

async function projectFiles(vscode, options, graph, writeOutput) {
  const api = vscode.workspace.fs;
  const uri = file => vscode.Uri.file(file);
  const dir = path.dirname(options.graphFile);
  const workspace = options.workspaceFolder || dir;
  const root = await checked(workspace, graph.attrs.workspace_root
    ? expand(graph.attrs.workspace_root, {}, options) : dir);
  async function target(name, mutate = false) {
    const file = await checked(workspace, root);
    const resolved = await checked(file, name);
    if (inside(workspace, resolved).split(path.sep).some(p => p.startsWith('.')) ||
        mutate && (resolved === root || /\.(dot|code-workspace)$/i.test(resolved)))
      throw new Error('Protected path: ' + resolved);
    return resolved;
  }
  async function write(name, text, signal, original, overwrite, id) {
    const file = await target(name, true);
    if (overwrite === 'never') {
      const exists = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (exists) throw new Error('File already exists: ' + file);
    }
    const issue = outputFileError(path.basename(file));
    if (issue) throw new Error(issue);
    return writeOutput(path.dirname(file), path.basename(file), text, signal, original,
      () => target(name, true), id, overwrite);
  }
  async function read(file) {
    const stat = await api.stat(uri(file));
    if (stat.type !== vscode.FileType.File || stat.size > 1024 * 1024)
      throw new Error('Expected a regular text file up to 1 MiB: ' + file);
    const bytes = await api.readFile(uri(file));
    if (bytes.includes(0)) throw new Error('Binary file: ' + file);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  }
  async function perform(type, a, signal, node) {
    const file = await target(a.path || '.', ['file.edit','file.delete'].includes(type));
    signal.throwIfAborted();
    if (type === 'file.read') return read(file);
    if (type === 'directory.create') {
      await api.createDirectory(uri(file));
      return file;
    }
    if (type === 'file.edit') {
      const before = await read(file);
      if (!a.search || !before.includes(a.search)) throw new Error('Search text was not found in ' + file);
      if (before.indexOf(a.search) !== before.lastIndexOf(a.search))
        throw new Error('Edit requires a unique match in ' + file);
      await write(a.path, before.replace(a.search, () => a.replacement ?? ''), signal, before, node?.attrs.overwrite, node?.id);
      return 'Replaced one match in ' + file;
    }
    if (type === 'file.delete') {
      const before = await fs.lstat(file);
      if (!before.isFile()) throw new Error('Delete file requires a regular file.');
      const choice = await vscode.window.showWarningMessage('Move file to trash?',
        { modal: true, detail: file }, 'Move to Trash');
      if (choice !== 'Move to Trash') throw new Error('Deletion declined.');
      const latest = await fs.lstat(await target(a.path, true));
      if (latest.ino !== before.ino || latest.ctimeMs !== before.ctimeMs ||
          vscode.workspace.textDocuments.some(doc => doc.isDirty && !path.relative(doc.uri.fsPath, file)))
        throw new Error('File changed or has unsaved edits: ' + file);
      signal.throwIfAborted();
      await api.delete(uri(file), { recursive: false, useTrash: true });
      return file;
    }
    const searching = type === 'file.search';
    const include = glob(a.include), exclude = glob(a.exclude);
    const results = [];
    let count = 0, size = 0, scanned = 0;
    function add(line) {
      size += line.length;
      if (size > 200000) throw new Error('Too many results. Narrow the search.');
      results.push(line);
    }
    async function walk(folder) {
      for (const [name, kind] of (await api.readDirectory(uri(folder))).sort(([a],[b]) => a.localeCompare(b))) {
        signal.throwIfAborted();
        if (name.startsWith('.') || kind & vscode.FileType.SymbolicLink) continue;
        if (++count > 5000) throw new Error('Narrow the directory scope to 5000 entries.');
        const full = path.join(folder, name);
        const rel = path.relative(file, full).split(path.sep).join('/');
        if (exclude?.(rel)) continue;
        if (kind === vscode.FileType.Directory) {
          if (!searching) add(rel + '/');
          if (a.recursive ?? searching) await walk(await target(full));
        } else if (kind === vscode.FileType.File && (!include || include(rel))) {
          if (!searching) { add(rel); continue; }
          await target(full);
          const stat = await api.stat(uri(full));
          if (stat.size > 1024 * 1024) continue;
          scanned += stat.size;
          if (scanned > 32 * 1024 * 1024) throw new Error('Narrow the search to 32 MiB of files.');
          const bytes = await api.readFile(uri(full));
          if (bytes.includes(0)) continue;
          Buffer.from(bytes).toString('utf8').split(/\r?\n/).forEach((line, i) => {
            if (line.includes(a.search)) add(rel + ':' + (i + 1) + ': ' + line);
          });
        }
      }
    }
    await walk(file);
    return results.join('\n');
  }
  return { root, write, perform };
}
module.exports = { projectFiles, checked };
