'use strict';

function modelOptions(model, ollama) {
  const options = {};
  for (const key of ['temperature','top_p','top_k','max_tokens','seed','num_ctx']) {
    if (model[key] !== undefined) options[ollama && key === 'max_tokens' ? 'num_predict' : key] = model[key];
  }
  if (model.reasoning_effort && model.reasoning_effort !== 'default') options.reasoning_effort = model.reasoning_effort;
  return options;
}

const defaultOllamaURL = 'http://127.0.0.1:11434';

function ollamaBase(value) {
  let url;
  try { url = new URL(value); } catch { /* Report a consistent validation error below. */ }
  if (!url || !/^https?:\/\//i.test(value.trim()) || url.username || url.password || /[?#]/.test(value))
    throw new Error('Enter an HTTP or HTTPS Ollama base URL without credentials, query parameters or fragments.');
  return url.href.replace(/\/+$/, '').replace(/\/api$/, '');
}

async function post(base, endpoint, payload, signal) {
  const response = await fetch(base + '/api/' + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    redirect: 'error', signal, body: JSON.stringify(payload)
  }).catch(error => {
    signal.throwIfAborted();
    throw new Error('Cannot reach Ollama at ' + base + '. ' + (error.cause?.message || error.message));
  });
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    throw new Error('Ollama HTTP ' + response.status + ' — ' + (details.error || response.statusText));
  }
  return response;
}

async function requestOllama({ node, model, history, prompt, signal, onEvent, onModel, onChunk }) {
  const name = model.llm_model;
  if (!name) throw new Error('Set an LLM model name for Ollama, e.g. qwen3.5:4b.');
  const base = ollamaBase(model.ollama_url || defaultOllamaURL);
  const info = await (await post(base, 'show', { model: name }, signal)).json();
  if (info.remote_host || info.remote_model || /[:\-]cloud$/i.test(name))
    throw new Error('Choose a model installed on the selected Ollama server.');
  const { reasoning_effort: effort, ...options } = modelOptions(model, true);
  const think = effort === 'on' ? true : effort === 'off' ? false : effort;
  const levels = info.thinking?.values;
  if (think !== undefined && Array.isArray(levels) && !levels.includes(think)) {
    const allowed = levels.map(v => v === true ? 'On' : v === false ? 'Off' : v);
    throw new Error(name + ' does not support reasoning "' + effort + '". Choose ' + [...allowed,'Model default'].join(', ') + '.');
  }
  const description = 'Ollama / ' + name + ' · ' + base + ' · ' + JSON.stringify({ think, ...options });
  onModel?.(description);
  onEvent?.('model-selected', { node: node.id, message: description });
  const messages = history.flatMap(turn => [{ role: 'user', content: turn.prompt }, { role: 'assistant', content: turn.response }]);
  messages.push({ role: 'user', content: prompt });
  const answer = await post(base, 'chat', { model: name, stream: true, messages, think, options, truncate: false }, signal);
  const decoder = new TextDecoder();
  let pending = '', response = '', complete = false;
  function consume(line) {
    if (!line.trim()) return;
    const part = JSON.parse(line);
    if (part.error) throw new Error('Ollama — ' + part.error);
    const chunk = part.message?.content;
    if (chunk) {
      response += chunk;
      onChunk?.(chunk);
    }
    if (part.done_reason === 'length') throw new Error('Ollama reached its token limit. Increase Max output tokens or context size.');
    if (part.done) complete = true;
  }
  for await (const bytes of answer.body) {
    signal.throwIfAborted();
    const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n');
    pending = lines.pop();
    for (const line of lines) consume(line);
  }
  consume(pending + decoder.decode());
  if (!complete) throw new Error('Ollama ended the stream before completing the response.');
  return response;
}

module.exports = { modelOptions, requestOllama, defaultOllamaURL, ollamaBase };
