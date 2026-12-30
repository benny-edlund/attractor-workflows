'use strict';

const path = require('node:path');

function expand(value, context, options, stageDir) {
  const graphDir = options.graphFile && path.dirname(options.graphFile);
  const workspaceFolder = options.workspaceFolder || graphDir;
  const vars = { workspaceFolder, workspaceFolderBasename: workspaceFolder && path.basename(workspaceFolder),
    graphDir, fileDirname: graphDir, file: options.graphFile, stageDir, goal: context['graph.goal'],
    workspaceRoot: workspaceFolder, pathSeparator: path.sep };
  // One pass only. Inserted file or model text is data, never another template.
  return String(value ?? '').replace(/\$goal\b|\$\{([^{}]+)\}/g, (token, key = 'goal') => {
    if (key.startsWith('env:') && Object.hasOwn(options.environment || {}, key.slice(4)))
      return options.environment[key.slice(4)];
    const source = key.startsWith('context.') ? context : vars;
    const name = source === context ? key.slice(8) : key;
    if (!Object.hasOwn(source, name) || source[name] === undefined)
      throw new Error('Unknown workflow variable ' + token);
    return typeof source[name] === 'string' ? source[name] : JSON.stringify(source[name]);
  });
}

module.exports = { expand };
