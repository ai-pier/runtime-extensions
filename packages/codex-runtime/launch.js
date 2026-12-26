'use strict';
const { validateHeaderName, validateHeaderValue } = require('node:http');
const { isAbsolute } = require('node:path');
const { inspect } = require('node:util');

const fields = [
  'mode',
  'model',
  'providerId',
  'providerName',
  'baseUrl',
  'wireApi',
  'apiKeyEnv',
  'requiresOpenAiAuth',
  'supportsWebSockets',
  'modelCatalogUrl',
  'modelCatalogJson',
  'modelContextWindow',
  'remoteCompaction',
  'requestMaxRetries',
  'streamMaxRetries',
  'disableFeature',
  'disableApps',
  'publicHeaders',
];
function invalid(field) {
  // Config values and credential material must not appear in errors or process diagnostics.
  throw new TypeError('Invalid Codex launch ' + field);
}
function record(input, field) {
  if (
    !input ||
    typeof input !== 'object' ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(input))
  )
    invalid(field);
}
function keys(input, allowed, field) {
  record(input, field);
  if (Object.keys(input).some((key) => !allowed.includes(key))) invalid(field);
}
function text(value, field) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) invalid(field);
  return value;
}
function endpoint(value, field) {
  text(value, field);
  const url = parseUrl(value);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    invalid(field);
  return value;
}
function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}
function headerTable(headers) {
  record(headers, 'publicHeaders');
  const names = new Set();
  const pairs = [];
  for (const [name, value] of Object.entries(headers)) {
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
    } catch {
      invalid('publicHeaders');
    }
    const lower = name.toLowerCase();
    if (
      typeof value !== 'string' ||
      names.has(lower) ||
      /authorization|cookie|token|(?:^|-)api-key(?:$|-)|secret/i.test(name)
    )
      invalid('publicHeaders');
    names.add(lower);
    pairs.push(JSON.stringify(name) + ' = ' + JSON.stringify(value));
  }
  return '{ ' + pairs.join(', ') + ' }';
}

// Compile only provider-owned options. Process creation, source identity, sandbox and approvals belong to the host.
function compile(selection) {
  record(selection, 'selection');
  if (selection.mode === 'native') {
    keys(selection, ['mode'], 'native selection');
    return { args: [] };
  }
  if (selection.mode !== 'override') invalid('mode');
  keys(selection, fields, 'override selection');
  const { providerId, apiKeyEnv, disableFeature } = selection;
  if (typeof providerId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(providerId)) invalid('providerId');
  if (selection.wireApi !== 'responses') invalid('wireApi');
  if (
    apiKeyEnv !== undefined &&
    (typeof apiKeyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*_(?:KEY|TOKEN|SECRET)$/.test(apiKeyEnv))
  )
    invalid('apiKeyEnv');
  if (disableFeature !== undefined && disableFeature !== 'shell_snapshot')
    invalid('disableFeature');
  const args = disableFeature ? ['--disable', disableFeature] : [];
  const setting = (key, value) => args.push('-c', key + '=' + JSON.stringify(value));
  setting('model_provider', providerId);
  setting('model', text(selection.model, 'model'));
  const provider = 'model_providers.' + providerId + '.';
  setting(provider + 'name', text(selection.providerName, 'providerName'));
  setting(provider + 'base_url', endpoint(selection.baseUrl, 'baseUrl'));
  if (selection.modelCatalogUrl !== undefined)
    setting(provider + 'model_catalog_url', endpoint(selection.modelCatalogUrl, 'modelCatalogUrl'));
  if (selection.modelCatalogJson !== undefined) {
    const catalogPath = text(selection.modelCatalogJson, 'modelCatalogJson');
    if (
      catalogPath !== catalogPath.trim() ||
      !isAbsolute(catalogPath) ||
      catalogPath.split(/[\\/]/).includes('..')
    )
      invalid('modelCatalogJson');
    setting('model_catalog_json', catalogPath);
  }
  if (selection.modelContextWindow !== undefined) {
    if (!Number.isSafeInteger(selection.modelContextWindow) || selection.modelContextWindow <= 0)
      invalid('modelContextWindow');
    setting('model_context_window', selection.modelContextWindow);
  }
  if (selection.remoteCompaction !== undefined) {
    if (selection.remoteCompaction !== 'v2') invalid('remoteCompaction');
    setting(provider + 'capabilities.remote_compaction', selection.remoteCompaction);
  }
  setting(provider + 'wire_api', selection.wireApi);
  if (apiKeyEnv !== undefined) setting(provider + 'env_key', apiKeyEnv);
  for (const [field, native] of [
    ['requiresOpenAiAuth', 'requires_openai_auth'],
    ['supportsWebSockets', 'supports_websockets'],
  ]) {
    if (selection[field] === undefined) continue;
    if (typeof selection[field] !== 'boolean') invalid(field);
    setting(provider + native, selection[field]);
  }
  for (const [field, native] of [
    ['requestMaxRetries', 'request_max_retries'],
    ['streamMaxRetries', 'stream_max_retries'],
  ]) {
    if (selection[field] === undefined) continue;
    if (!Number.isSafeInteger(selection[field]) || selection[field] < 0) invalid(field);
    setting(provider + native, selection[field]);
  }
  if (selection.disableApps !== undefined) {
    if (typeof selection.disableApps !== 'boolean') invalid('disableApps');
    if (selection.disableApps) setting('features.apps', false);
  }
  if (selection.publicHeaders !== undefined)
    args.push('-c', provider + 'http_headers=' + headerTable(selection.publicHeaders));
  return { args, apiKeyEnv };
}

function createCodexLaunchPreset(defaultSelection = { mode: 'native' }) {
  const defaults = compile(defaultSelection);
  return {
    prepare(selection, credentials) {
      const { args, apiKeyEnv } = selection === undefined ? defaults : compile(selection);
      const env = {};
      if (credentials !== undefined || apiKeyEnv !== undefined) {
        keys(credentials, ['apiKey'], 'credentials');
        if (!apiKeyEnv) invalid('credentials');
        env[apiKeyEnv] = text(credentials.apiKey, 'credentials');
        const redact = () => ({ [apiKeyEnv]: '[redacted]' });
        Object.defineProperties(env, {
          toJSON: { value: redact },
          [inspect.custom]: { value: redact },
        });
      }
      return { clientArgs: [...args], childOnlyEnv: Object.freeze(env) };
    },
  };
}

exports.createCodexLaunchPreset = createCodexLaunchPreset;
