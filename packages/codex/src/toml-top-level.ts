import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface CodexConfigTomlPollution {
  readonly hasModelCatalogJson: boolean;
  readonly hasModelContextWindow: boolean;
  readonly polluted: boolean;
}

export interface CodexConfigPollutionReport extends CodexConfigTomlPollution {
  readonly configPath: string;
  readonly exists: boolean;
  readonly readError?: string;
}

function isBareKeyChar(ch: string): boolean {
  return /[A-Za-z0-9_-]/.test(ch);
}

function decodeBasicString(
  raw: string,
  start: number,
): { value: string; next: number } | undefined {
  let i = start + 1;
  let out = '';
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\n' || ch === '\r') return undefined;
    if (ch === '"') return { value: out, next: i + 1 };
    if (ch === '\\') {
      const esc = raw[i + 1];
      if (esc === undefined) return undefined;
      if (esc === 'b') {
        out += '\b';
        i += 2;
      } else if (esc === 't') {
        out += '\t';
        i += 2;
      } else if (esc === 'n') {
        out += '\n';
        i += 2;
      } else if (esc === 'f') {
        out += '\f';
        i += 2;
      } else if (esc === 'r') {
        out += '\r';
        i += 2;
      } else if (esc === '"' || esc === '\\') {
        out += esc;
        i += 2;
      } else if (esc === 'u' || esc === 'U') {
        const hexLen = esc === 'u' ? 4 : 8;
        const hex = raw.slice(i + 2, i + 2 + hexLen);
        if (hex.length !== hexLen || !/^[0-9A-Fa-f]+$/.test(hex)) return undefined;
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return undefined;
        out += String.fromCodePoint(codePoint);
        i += 2 + hexLen;
      } else {
        return undefined;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return undefined;
}

function decodeLiteralString(
  raw: string,
  start: number,
): { value: string; next: number } | undefined {
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\n' || ch === '\r') return undefined;
    if (ch === "'") return { value: raw.slice(start + 1, i), next: i + 1 };
    i += 1;
  }
  return undefined;
}

function parseKeySegment(raw: string, start: number): { value: string; next: number } | undefined {
  const ch = raw[start];
  if (ch === '"') return decodeBasicString(raw, start);
  if (ch === "'") return decodeLiteralString(raw, start);
  let i = start;
  while (i < raw.length && isBareKeyChar(raw[i])) i += 1;
  if (i === start) return undefined;
  return { value: raw.slice(start, i), next: i };
}

function skipMultilineBasicString(raw: string, start: number): number {
  let i = start + 3;
  while (i < raw.length) {
    if (raw[i] === '\\') {
      i += 2;
      continue;
    }
    if (raw[i] === '"' && raw[i + 1] === '"' && raw[i + 2] === '"') {
      let run = 3;
      while (raw[i + run] === '"' && run < 5) run += 1;
      return i + run;
    }
    i += 1;
  }
  return raw.length;
}

function skipMultilineLiteralString(raw: string, start: number): number {
  let i = start + 3;
  while (i < raw.length) {
    if (raw[i] === "'" && raw[i + 1] === "'" && raw[i + 2] === "'") {
      let run = 3;
      while (raw[i + run] === "'" && run < 5) run += 1;
      return i + run;
    }
    i += 1;
  }
  return raw.length;
}

function skipBasicString(raw: string, start: number): number {
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    if (ch === '\n' || ch === '\r') return i;
    i += 1;
  }
  return raw.length;
}

function skipLiteralString(raw: string, start: number): number {
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "'") return i + 1;
    if (ch === '\n' || ch === '\r') return i;
    i += 1;
  }
  return raw.length;
}

/**
 * Strictly scan TOML 1.0 top-level statements (before the first `[table]` header)
 * and return all direct top-level assigned keys. Handles UTF-8 BOM, bare and quoted
 * keys, single/multi-line basic & literal strings, nested `[...]` / `{...}` expressions,
 * and `#` comments without false positives or early table termination.
 */
function collectTopLevelTomlKeys(source: string): ReadonlySet<string> {
  const raw = source.startsWith('\uFEFF') ? source.slice(1) : source;
  const keys = new Set<string>();
  let i = 0;
  let nestDepth = 0;
  let atStatementStart = true;

  while (i < raw.length) {
    const ch = raw[i];
    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      i += 1;
      if (nestDepth === 0) atStatementStart = true;
      continue;
    }
    if (ch === '#') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }

    if (atStatementStart && nestDepth === 0) {
      if (ch === '[') break;
      const key = parseKeySegment(raw, i);
      if (key) {
        let j = key.next;
        while (j < raw.length && (raw[j] === ' ' || raw[j] === '\t')) j += 1;
        if (raw[j] === '=') {
          keys.add(key.value);
          i = j + 1;
          atStatementStart = false;
          continue;
        }
        i = j;
        atStatementStart = false;
        continue;
      }
      atStatementStart = false;
    }

    if (ch === '"' && raw[i + 1] === '"' && raw[i + 2] === '"') {
      i = skipMultilineBasicString(raw, i);
    } else if (ch === "'" && raw[i + 1] === "'" && raw[i + 2] === "'") {
      i = skipMultilineLiteralString(raw, i);
    } else if (ch === '"') {
      i = skipBasicString(raw, i);
    } else if (ch === "'") {
      i = skipLiteralString(raw, i);
    } else if (ch === '[' || ch === '{') {
      nestDepth += 1;
      i += 1;
    } else if (ch === ']' || ch === '}') {
      if (nestDepth > 0) nestDepth -= 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  return keys;
}

/**
 * Strictly inspect TOML 1.0 top-level statements (before the first `[table]` header)
 * for a direct key assignment matching `targetKey`.
 */
export function hasTopLevelTomlKey(source: string, targetKey: string): boolean {
  return collectTopLevelTomlKeys(source).has(targetKey);
}

/**
 * Pure read-only check of raw `config.toml` content for top-level pollution keys
 * (`model_catalog_json`, `model_context_window`), ignoring comments, multiline strings,
 * inline tables, dotted keys, and subtables such as `[profiles.*]` or `[model_providers.*]`.
 */
export function inspectCodexConfigToml(content: string): CodexConfigTomlPollution {
  const keys = collectTopLevelTomlKeys(content);
  const hasModelCatalogJson = keys.has('model_catalog_json');
  const hasModelContextWindow = keys.has('model_context_window');
  return {
    hasModelCatalogJson,
    hasModelContextWindow,
    polluted: hasModelCatalogJson || hasModelContextWindow,
  };
}

/**
 * Strictly read-only inspection of `CODEX_HOME/config.toml` (defaults to `process.env.CODEX_HOME`
 * or `~/.codex` only when `home` is omitted). Passing an explicit blank `home` string never falls
 * back to the host profile. Never creates or mutates files on disk, and surfaces `EISDIR`/`EACCES`/
 * `EPERM` via `readError` instead of throwing or silently pretending the file does not exist.
 */
export async function inspectCodexConfigPollution(
  home?: string,
): Promise<CodexConfigPollutionReport> {
  if (home !== undefined && home.trim() === '') {
    return {
      configPath: '',
      exists: false,
      hasModelCatalogJson: false,
      hasModelContextWindow: false,
      polluted: false,
    };
  }
  const resolvedHome = resolve(
    home !== undefined ? home.trim() : process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'),
  );
  const configPath = join(resolvedHome, 'config.toml');
  let content: string;
  try {
    content = await readFile(configPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        configPath,
        exists: false,
        hasModelCatalogJson: false,
        hasModelContextWindow: false,
        polluted: false,
      };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        configPath,
        exists: true,
        hasModelCatalogJson: false,
        hasModelContextWindow: false,
        polluted: false,
        readError: code,
      };
    }
    const readError = code || (error instanceof Error ? error.message : String(error));
    return {
      configPath,
      exists: false,
      hasModelCatalogJson: false,
      hasModelContextWindow: false,
      polluted: false,
      readError,
    };
  }
  return {
    configPath,
    exists: true,
    ...inspectCodexConfigToml(content),
  };
}

/**
 * Detect whether `CODEX_HOME/config.toml` sets a top-level `model_context_window`,
 * which overrides catalog `context_window` unless explicitly neutralized per thread.
 */
export async function hasConfigModelContextWindow(home: string): Promise<boolean> {
  return (await inspectCodexConfigPollution(home)).hasModelContextWindow;
}
