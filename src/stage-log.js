'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');

// Parallel branches and simultaneous child pipelines can visit the same node.
const writes = new Map();
const active = new Map();

function logPath(graphFile, node) {
  if (!/^[A-Za-z_]\w*$/.test(node)) throw new Error('Invalid stage ID.');
  let name = node;
  if (node.length > 100 || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(node) || /[A-Z]/.test(node)) {
    name = node.slice(0, 60) + '-' + createHash('sha256').update(node).digest('hex').slice(0, 12);
  }
  return path.join(path.dirname(graphFile), '.logs', path.basename(graphFile), name + '.json');
}

async function load(file, create) {
  try {
    const directory = path.dirname(file);
    for (const folder of [path.dirname(directory), directory]) {
      if (create) await fs.mkdir(folder).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      if (!(await fs.lstat(folder)).isDirectory()) throw new Error('Expected a log directory at ' + folder);
    }
    if (!(await fs.lstat(file)).isFile()) throw new Error('Expected a regular log file at ' + file);
    const records = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!Array.isArray(records)) throw new Error('Expected a list of stage entries.');
    return records;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error('Cannot read ' + file + ' — ' + error.message);
  }
}

async function persist(file, entry) {
  const previous = writes.get(file) ?? Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    const records = await load(file, true);
    const index = records.findIndex(record => record.id === entry.id);
    if (index < 0) records.unshift(entry);
    else records[index] = entry;
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, JSON.stringify(records, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, file);
    } finally {
      await fs.rm(temp, { force: true });
    }
  });
  writes.set(file, write);
  try { await write; }
  finally { if (writes.get(file) === write) writes.delete(file); }
}

async function readStageLog(graphFile, node) {
  const file = logPath(graphFile, node);
  await writes.get(file);
  const records = await load(file, false);
  return records.map(record => {
    if (active.has(record.id)) return active.get(record.id);
    return record.status === 'running' ? { ...record, status: 'unfinished' } : record;
  });
}

async function startStageLog(graphFile, node, run, mode, attempt, notify) {
  const file = logPath(graphFile, node.id);
  const entry = {
    id: randomUUID(), run, mode, attempt, started: new Date().toISOString(),
    node: node.id, label: node.attrs.label || node.id, status: 'running'
  };
  if (node.type === 'tool') entry.command = node.attrs.tool_command;
  active.set(entry.id, entry);
  try { await persist(file, entry); }
  catch (error) {
    active.delete(entry.id);
    throw error;
  }
  let timer;
  let snapshot;
  // Coalesce tokens into occasional disk snapshots. The final write always
  // runs after any outstanding snapshot and reports persistent write errors.
  function scheduleSnapshot() {
    if (snapshot) return;
    snapshot = setTimeout(() => {
      snapshot = undefined;
      void persist(file, { ...entry }).catch(() => {});
    }, 3000);
  }
  function publish() {
    timer = undefined;
    notify?.(entry);
  }
  publish();
  return {
    input(prompt, history) {
      entry.history = history;
      entry.prompt = prompt;
      entry.response = '';
      scheduleSnapshot();
      publish();
    },
    model(name) { entry.model = name; publish(); },
    chunk(text) {
      if (entry.status !== 'running') return;
      entry.response += text;
      scheduleSnapshot();
      if (!timer) timer = setTimeout(publish, 80);
    },
    response(text) { entry.response = text; },
    async finish(outcome) {
      clearTimeout(timer);
      clearTimeout(snapshot);
      entry.finished = new Date().toISOString();
      entry.status = outcome.status;
      entry.error = outcome.failure_reason;
      entry.notes = outcome.notes;
      entry.choice = outcome.context_updates?.['human.gate.label'];
      entry.output = outcome.context_updates?.['tool.output'];
      entry.stderr = outcome.context_updates?.['tool.stderr'];
      entry.exitCode = outcome.context_updates?.['tool.exit_code'];
      if (entry.prompt === undefined && !entry.choice && !entry.command) entry.updates = outcome.context_updates;
      publish();
      try { await persist(file, entry); }
      finally { active.delete(entry.id); }
    }
  };
}

module.exports = { startStageLog, readStageLog };
