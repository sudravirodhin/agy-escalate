#!/usr/bin/env node
/**
 * Escalate effort on demand via ephemeral inline `agy -p --mode plan` runs or
 * sibling Web UI threads over ConversationService without mutating settings.json.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

export const DEFAULT_INLINE_TIMEOUT = 300;
export const DEFAULT_HTTP_TIMEOUT = 60;
export const DEFAULT_CONFIG_PATH = '~/.config/agy-escalate/presets.json';

export const STARTER_CONFIG = {
  default_preset: 'deep',
  presets: {
    deep: {
      label: 'High-Reasoning Model',
      model_id: '<replace-with-model-id-from-agy-models>',
      modes: ['inline', 'thread'],
      settings: null,
      description: 'Default deep reasoning preset for read-only plans and sibling threads.',
    },
    frontier: {
      label: 'Frontier Reasoning Model',
      model_id: '<replace-with-model-id-from-agy-models>',
      modes: ['inline', 'thread'],
      settings: null,
      description: 'Highest-capability model for architecture reviews and stubborn root causes.',
    },
  },
};

/**
 * Error with an explicit CLI exit status (e.g. exit 2 for usage/mode mismatch).
 */
export class UsageExitError extends Error {
  /**
   * @param {string} message
   * @param {number} [exitCode]
   */
  constructor(message, exitCode = 2) {
    super(message);
    this.name = 'UsageExitError';
    this.exitCode = exitCode;
  }
}

/**
 * Expands leading `~` and resolves an absolute filesystem path.
 * @param {string} rawPath
 * @param {string} [homeDir]
 * @returns {string}
 */
function expandHome(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || '');
  if (s === '~') {
    return path.resolve(homeDir);
  }
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.resolve(path.join(homeDir, s.slice(2)));
  }
  return path.resolve(s);
}

/**
 * Resolves presets config path: --config > AGY_ESCALATE_CONFIG > XDG_CONFIG_HOME (POSIX) > default.
 * @param {string} [explicitPath]
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, homeDir?: string }} [options]
 * @returns {string}
 */
export function resolveConfigPath(
  explicitPath = '',
  { platform = process.platform, env = process.env, homeDir = os.homedir() } = {},
) {
  const raw = String(explicitPath || '').trim() || String(env.AGY_ESCALATE_CONFIG || '').trim();
  if (!raw && platform !== 'win32') {
    const xdgHome = String(env.XDG_CONFIG_HOME || '').trim();
    if (xdgHome) {
      return path.resolve(path.join(expandHome(xdgHome, homeDir), 'agy-escalate', 'presets.json'));
    }
  }
  return expandHome(raw || DEFAULT_CONFIG_PATH, homeDir);
}

/**
 * Loads and validates presets JSON from disk, returning null when absent.
 * @param {string} configPath
 * @returns {{ default_preset: string, presets: Record<string, any> } | null}
 */
export function loadConfig(configPath) {
  if (!fs.existsSync(configPath)) {
    return null;
  }
  let rawText;
  try {
    rawText = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new Error(`Could not read config file ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid JSON in config file ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Config file ${configPath} must contain a JSON object.`);
  }

  const presets = data.presets === undefined || data.presets === null ? {} : data.presets;
  if (!presets || typeof presets !== 'object' || Array.isArray(presets)) {
    throw new Error(`'presets' in ${configPath} must be a JSON object.`);
  }

  return {
    default_preset: String(data.default_preset || '').trim(),
    presets,
  };
}

/**
 * Returns true if modelId is empty or an unedited `<...>` placeholder.
 * @param {string} modelId
 * @returns {boolean}
 */
export function isPlaceholderModelId(modelId) {
  const text = String(modelId || '').trim();
  return !text || (text.startsWith('<') && text.endsWith('>'));
}

/**
 * Rejects empty or placeholder model IDs with actionable `agy models` guidance.
 * @param {string} modelId
 * @param {string} sourceHint
 * @returns {string}
 */
export function validateModelId(modelId, sourceHint) {
  const text = String(modelId || '').trim();
  if (isPlaceholderModelId(text)) {
    throw new Error(
      `Model ID in ${sourceHint} is not configured (${text || 'empty'}). ` +
      'Run `agy models` to inspect available model IDs, then update your presets config ' +
      'or pass `--model <model-id>` directly.',
    );
  }
  return text;
}

/**
 * Normalizes a preset name or model ID into a clean lowercase tag string.
 * @param {string} value
 * @returns {string}
 */
export function slugifyTag(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'custom';
}

/**
 * Resolves `{ tag, label, modelId, settings }` from CLI flags and optional presets config.
 * @param {Record<string, any>} args
 * @param {'inline' | 'thread'} mode
 */
export function resolveTarget(args, mode) {
  const configPath = resolveConfigPath(args.config || '');
  const explicitModel = String(args.model || '').trim();
  const explicitPreset = String(args.preset || '').trim();
  const explicitLabel = String(args.label || '').trim();

  let overrideSettings = null;
  if (args.settingsJson !== null && args.settingsJson !== undefined) {
    try {
      overrideSettings = JSON.parse(args.settingsJson);
    } catch (err) {
      throw new Error(`--settings-json must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!overrideSettings || typeof overrideSettings !== 'object' || Array.isArray(overrideSettings)) {
      throw new Error('--settings-json must decode to a JSON object.');
    }
  }

  if (explicitModel) {
    const modelId = validateModelId(explicitModel, '--model');
    const label = explicitLabel || modelId;
    return {
      tag: slugifyTag(modelId),
      label,
      modelId,
      settings: overrideSettings,
    };
  }

  const config = loadConfig(configPath);
  let presetName = explicitPreset;
  if (!presetName) {
    if (!config || !config.default_preset) {
      throw new Error(
        `No --model or --preset specified and no default_preset found at ${configPath}. ` +
        'Pass `--model <model-id>` (see `agy models`) or run `escalate.mjs init-config` first.',
      );
    }
    presetName = config.default_preset;
  }

  if (!config) {
    throw new Error(
      `Presets config not found at ${configPath}. ` +
      'Run `escalate.mjs init-config` and populate model IDs from `agy models`, ' +
      'or pass `--model <model-id>` directly.',
    );
  }

  const presets = config.presets;
  if (!Object.hasOwn(presets, presetName)) {
    const available = Object.keys(presets).sort().join(', ') || '(none)';
    throw new Error(`Preset '${presetName}' not found in ${configPath}. Available presets: ${available}`);
  }

  const spec = presets[presetName];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`Preset '${presetName}' in ${configPath} must be a JSON object.`);
  }

  let modes;
  if (spec.modes === undefined || spec.modes === null) {
    modes = ['inline', 'thread'];
  } else if (Array.isArray(spec.modes)) {
    modes = spec.modes.map((m) => String(m).trim());
  } else {
    throw new Error(`Preset '${presetName}' field 'modes' in ${configPath} must be a list.`);
  }

  const presetSettings = spec.settings ?? null;
  if (presetSettings !== null && (typeof presetSettings !== 'object' || Array.isArray(presetSettings))) {
    throw new Error(`Preset '${presetName}' field 'settings' in ${configPath} must be an object or null.`);
  }

  const effectiveSettings = overrideSettings !== null ? overrideSettings : presetSettings;

  if (mode === 'thread' && (!modes.includes('thread') || effectiveSettings !== null)) {
    throw new UsageExitError(
      `Preset '${presetName}' is inline-only because ConversationService/CreateConversation ` +
      'accepts a single model ID and cannot pass ephemeral `--settings` overrides.\n' +
      `Use \`inline --preset ${presetName}\` or pick a preset/model supporting \`thread\`.`,
      2,
    );
  }

  if (!modes.includes(mode)) {
    throw new UsageExitError(
      `Preset '${presetName}' does not support mode '${mode}' (allowed: ${modes.join(', ') || 'none'}).`,
      2,
    );
  }

  const modelId = validateModelId(String(spec.model_id || ''), `preset '${presetName}' (${configPath})`);
  const label = explicitLabel || String(spec.label || '').trim() || modelId;
  return {
    tag: slugifyTag(presetName),
    label,
    modelId,
    settings: effectiveSettings,
  };
}

/**
 * Checks whether a candidate path exists and is executable (using POSIX mode bit or Windows file check).
 * @param {string} filePath
 * @param {string} [platform]
 * @returns {boolean}
 */
function isExecutableFile(filePath, platform = process.platform) {
  try {
    if (!fs.statSync(filePath).isFile()) {
      return false;
    }
    if (platform === 'win32') {
      return true;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Searches PATH directories cleanly for `agy` without spawning subshells.
 * @param {string} binName
 * @param {NodeJS.ProcessEnv} env
 * @param {string} platform
 * @param {(p: string) => boolean} accessFn
 * @returns {string | null}
 */
function findOnPath(binName, env, platform, accessFn) {
  const pathVal = String(env.PATH || '');
  const sep = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32'
    ? (String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean))
    : [''];

  for (const dir of pathVal.split(sep).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${binName}${ext}`);
      if (accessFn(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Locates the `agy` CLI executable across PATH, ~/.local/bin, LOCALAPPDATA, and Homebrew paths.
 * @param {string} [explicitPath]
 * @param {{
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   homeDir?: string,
 *   whichFn?: (cmd: string) => string | null,
 *   accessFn?: (p: string) => boolean
 * }} [options]
 * @returns {string}
 */
export function resolveAgyBinary(
  explicitPath = '',
  {
    platform = process.platform,
    env = process.env,
    homeDir = os.homedir(),
    whichFn = null,
    accessFn = null,
  } = {},
) {
  const checkExec = accessFn || ((p) => isExecutableFile(p, platform));

  if (explicitPath) {
    const expanded = expandHome(explicitPath, homeDir);
    if (checkExec(expanded)) {
      return expanded;
    }
    throw new Error(`Specified agy binary is not executable: ${expanded}`);
  }

  const found = whichFn ? whichFn('agy') : findOnPath('agy', env, platform, checkExec);
  if (found) {
    return found;
  }

  const candidates = [];
  if (platform === 'win32') {
    const localAppData = String(env.LOCALAPPDATA || '').trim();
    if (localAppData) {
      candidates.push(path.win32.join(localAppData, 'agy', 'bin', 'agy.exe'));
    }
    candidates.push(path.join(homeDir, '.local', 'bin', 'agy.exe'));
  } else {
    candidates.push('/opt/homebrew/bin/agy', '/usr/local/bin/agy');
  }
  candidates.push(path.join(homeDir, '.local', 'bin', 'agy'));

  for (const candidate of candidates) {
    if (checkExec(candidate)) {
      return candidate;
    }
  }

  throw new Error(`Could not find 'agy' on PATH or at (${candidates.join(', ')}). Pass --agy-bin explicitly.`);
}

/**
 * Reads escalation prompt text from `--prompt`, stdin (`'-'`), or `--prompt-file`.
 * @param {string | null} promptText
 * @param {string | null} promptFile
 * @param {{ readStdinFn?: () => string }} [options]
 * @returns {string}
 */
export function readPromptArg(promptText, promptFile, { readStdinFn = () => fs.readFileSync(0, 'utf8') } = {}) {
  let content;
  if (promptFile) {
    const p = expandHome(promptFile);
    try {
      content = fs.readFileSync(p, 'utf8');
    } catch (err) {
      throw new Error(`Could not read prompt file ${p}: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (promptText === '-') {
    content = readStdinFn();
  } else {
    content = promptText || '';
  }

  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error('Escalation prompt cannot be empty.');
  }
  return trimmed;
}

/**
 * Builds the `transcript.jsonl` path for a local conversation ID.
 * @param {string} conversationId
 * @returns {string}
 */
export function getTranscriptPath(conversationId) {
  const appDataDir = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim() || '~/.gemini/antigravity-cli';
  return path.join(
    expandHome(appDataDir),
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
}

/**
 * Calls `product.v1.ConversationService/<method>` bypassing HTTP proxies.
 * Never retries non-idempotent methods (`CreateConversation`); retries idempotent `UpdateConversation` once on drop.
 * @param {string} method
 * @param {Record<string, unknown>} payload
 * @param {{ timeout?: number }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function callConversationService(method, payload, { timeout = DEFAULT_HTTP_TIMEOUT } = {}) {
  const rawAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const token = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddr || !token) {
    throw new Error(
      'ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is not set in this shell. ' +
      'Run from inside an Antigravity agent shell (outside sandbox if localhost is blocked).',
    );
  }

  const parsedUrl = new URL(`http://${rawAddr}`);
  let host = parsedUrl.hostname;
  if (process.platform === 'win32' && host.toLowerCase() === 'localhost') {
    host = '127.0.0.1';
  }
  const port = parsedUrl.port ? Number(parsedUrl.port) : 80;
  const reqPath = `/product.v1.ConversationService/${method}`;
  const fullUrl = `http://${host}:${port}${reqPath}`;
  const bodyStr = JSON.stringify(payload || {});

  const sendOnce = () => new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const req = http.request(
      {
        host,
        port,
        path: reqPath,
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': token,
        },
      },
      (res) => {
        const chunks = [];
        let ended = false;
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          ended = true;
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            return finish(new Error(`ConversationService/${method} returned HTTP ${status}: ${text}`));
          }
          try {
            return finish(null, text.trim() ? JSON.parse(text) : {});
          } catch (err) {
            return finish(new Error(`ConversationService/${method} invalid JSON: ${err instanceof Error ? err.message : String(err)}`));
          }
        });
        res.on('close', () => {
          if (!ended && !settled) {
            finish(Object.assign(new Error(`Remote closed connection for ${fullUrl}`), { isTransient: true }));
          }
        });
      },
    );

    req.setTimeout(Math.max(1, timeout) * 1000, () => {
      req.destroy(
        Object.assign(
          new Error(`ConversationService/${method} timed out after ${timeout}s against ${fullUrl}. Re-run with a larger --timeout value.`),
          { isTimeout: true },
        ),
      );
    });

    req.on('error', (err) => {
      if (/** @type {{ isTimeout?: boolean }} */ (err).isTimeout) {
        return finish(err);
      }
      const code = /** @type {{ code?: string }} */ (err).code || '';
      if (['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(code) || /socket hang up/i.test(err.message)) {
        return finish(Object.assign(err, { isTransient: true }));
      }
      return finish(
        new Error(`Could not connect to ${fullUrl}: ${err.message}. If running inside a restricted terminal sandbox, re-run outside the sandbox.`),
      );
    });

    req.write(bodyStr);
    req.end();
  });

  const maxAttempts = method === 'UpdateConversation' ? 2 : 1;
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await sendOnce();
    } catch (err) {
      lastErr = err;
      if (attempt + 1 < maxAttempts && /** @type {{ isTransient?: boolean }} */ (err)?.isTransient) {
        continue;
      }
      if (/** @type {{ isTransient?: boolean }} */ (err)?.isTransient) {
        throw new Error(`Could not connect to ${fullUrl}: ${err instanceof Error ? err.message : String(err)}`);
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * Writes a starter presets template without hardcoding provider model IDs.
 */
export function cmdInitConfig({ config = '', force = false, quiet = false } = {}) {
  const configPath = resolveConfigPath(config);
  if (fs.existsSync(configPath) && !force) {
    throw new Error(`Config file already exists at ${configPath}. Pass --force to overwrite.`);
  }

  const parentDir = path.dirname(configPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(parentDir, 0o700);
    } catch {
      // Non-fatal
    }
  }

  fs.writeFileSync(configPath, `${JSON.stringify(STARTER_CONFIG, null, 2)}\n`, 'utf8');
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(configPath, 0o600);
    } catch {
      // Non-fatal
    }
  }

  if (!quiet) {
    console.log(`Wrote starter presets template: ${configPath}`);
    console.log('Next steps:');
    console.log('  1. Run `agy models` to inspect available model IDs on your account.');
    console.log(`  2. Replace the \`<replace-with-model-id-from-agy-models>\` placeholders in ${configPath}.`);
    console.log('  3. Run `node skills/escalate/scripts/escalate.mjs presets` to verify your configured presets.');
  }
  return configPath;
}

/**
 * Prints configured presets or initialization guidance.
 */
export function cmdPresets({ config = '', json = false, quiet = false } = {}) {
  const configPath = resolveConfigPath(config);
  const loaded = loadConfig(configPath);

  if (!loaded) {
    const out = { config_path: configPath, exists: false, default_preset: '', presets: {} };
    if (!quiet) {
      if (json) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log(`No presets config found at ${configPath}.`);
        console.log('You can either:');
        console.log('  1. Initialize a starter config: node skills/escalate/scripts/escalate.mjs init-config');
        console.log('     (then populate model IDs from `agy models`), OR');
        console.log('  2. Pass `--model <model-id>` directly to `inline` or `thread` with zero config.');
      }
    }
    return out;
  }

  const defaultName = loaded.default_preset;
  const presets = loaded.presets;
  const defaultPresetValid = !defaultName || Object.hasOwn(presets, defaultName);

  const normModes = (spec) => {
    if (spec.modes === undefined || spec.modes === null) return ['inline', 'thread'];
    if (Array.isArray(spec.modes)) return spec.modes.map((m) => String(m).trim()).filter(Boolean);
    return [String(spec.modes).trim()].filter(Boolean);
  };

  /** @type {Record<string, any>} */
  const formattedPresets = {};
  for (const [name, spec] of Object.entries(presets)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
    const modelId = String(spec.model_id || '');
    formattedPresets[name] = {
      label: String(spec.label || name),
      model_id: modelId,
      configured: !isPlaceholderModelId(modelId),
      modes: normModes(spec),
      uses_ephemeral_settings: spec.settings !== null && spec.settings !== undefined,
      description: String(spec.description || ''),
    };
  }

  const out = {
    config_path: configPath,
    exists: true,
    default_preset: defaultName,
    default_preset_valid: defaultPresetValid,
    presets: formattedPresets,
  };

  if (!quiet) {
    if (json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Configured presets (${configPath}):\n`);
      if (!defaultPresetValid) {
        console.log(`  Warning: default_preset '${defaultName}' is not defined in \`presets\`.\n`);
      }
      const entries = Object.entries(formattedPresets);
      if (entries.length === 0) {
        console.log('  (none configured — pass `--model <model-id>` directly or add entries to `presets`)');
      } else {
        for (const [name, p] of entries) {
          const defaultTag = name === defaultName ? ' (default)' : '';
          const status = !p.configured ? 'needs model_id' : `model_id=${p.model_id}`;
          console.log(`  ${name.padEnd(18)}${defaultTag} -> ${p.label} [${status}; modes: ${p.modes.join(', ') || '(none)'}]`);
          if (p.description) {
            console.log(`      ${p.description}`);
          }
        }
      }
    }
  }
  return out;
}

/**
 * Optionally prepends a read-only transcript pointer to an inline prompt.
 * @param {string} rawPrompt
 * @param {boolean} includeTranscript
 * @param {string} sourceId
 * @returns {string}
 */
export function buildInlinePrompt(rawPrompt, includeTranscript, sourceId) {
  if (!includeTranscript) {
    return rawPrompt;
  }
  const convId = String(sourceId || '').trim();
  if (!convId) {
    throw new Error('--include-transcript requires ANTIGRAVITY_CONVERSATION_ID or an explicit --source-id.');
  }
  const transcriptPath = getTranscriptPath(convId);
  return (
    'Context: if needed, inspect the parent conversation transcript read-only via `read_file` ' +
    `(tail first for latest state, head for initial goal) at: ${transcriptPath}\n\n${rawPrompt}`
  );
}

/**
 * Executes a read-only escalated turn via headless `agy --mode plan`.
 */
export function cmdInline(args, { spawnFn = spawnSync, quiet = false } = {}) {
  if (!Number.isFinite(args.timeout) || args.timeout <= 0) {
    throw new Error('--timeout must be a positive integer.');
  }

  const { tag: targetName, label, modelId, settings: settingsObj } = resolveTarget(args, 'inline');
  const rawPrompt = readPromptArg(args.prompt, args.promptFile);
  const finalPrompt = buildInlinePrompt(rawPrompt, Boolean(args.includeTranscript), args.sourceId || '');
  const cwd = expandHome(args.cwd || process.cwd());
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`--cwd directory does not exist: ${cwd}`);
  }

  const agyBin = args.dryRun && !args.agyBin ? 'agy' : resolveAgyBinary(args.agyBin || '');

  const cmdArgs = [
    '--mode',
    'plan',
    '--model',
    modelId,
    '--output-format',
    'json',
    '--print-timeout',
    `${args.timeout}s`,
  ];
  if (settingsObj !== null) {
    cmdArgs.push('--settings', JSON.stringify(settingsObj));
  }
  const projectId = String(args.project || '').trim();
  if (projectId) {
    cmdArgs.push('--project', projectId);
  }
  for (const extraDir of args.addDir || []) {
    cmdArgs.push('--add-dir', expandHome(extraDir));
  }
  cmdArgs.push('-p', finalPrompt);

  if (args.dryRun) {
    const preview = finalPrompt.length <= 400 ? finalPrompt : `${finalPrompt.slice(0, 400)}\n...[truncated]`;
    if (!quiet) {
      console.log('Dry run — inline read-only escalation:');
      console.log(`  Target : ${targetName} (${label})`);
      console.log(`  Model  : ${modelId}`);
      console.log(`  Cwd    : ${cwd}`);
      console.log(`  Cmd    : ${JSON.stringify([agyBin, ...cmdArgs.slice(0, -1), '<PROMPT>'])}`);
      console.log(`  Prompt :\n${preview}`);
    }
    return { dry_run: true, targetName, label, modelId, cmd: [agyBin, ...cmdArgs] };
  }

  const proc = spawnFn(agyBin, cmdArgs, {
    cwd,
    encoding: 'utf8',
    timeout: (args.timeout + 30) * 1000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (proc.error) {
    const e = /** @type {{ code?: string, message?: string }} */ (proc.error);
    if (e.code === 'ETIMEDOUT') {
      throw new Error(`Inline escalation timed out after ${args.timeout + 30}s (model=${label}).`);
    }
    throw new Error(`Inline escalation process error: ${e.message || String(proc.error)}`);
  }

  const stdout = String(proc.stdout || '').trim();
  const stderr = String(proc.stderr || '').trim();

  if (/read-only file system/i.test(stderr) || /read-only file system/i.test(stdout)) {
    throw new Error(
      'agy could not write runtime files inside the terminal sandbox (read-only file system). ' +
      `Re-run ONLY this escalate.mjs command with BypassSandbox: true.\nDetails:\n${stderr || stdout}`,
    );
  }

  let parsed = null;
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = null;
    }
  }

  if (proc.status !== 0) {
    const detail = (parsed && typeof parsed === 'object' && parsed.error)
      ? String(parsed.error)
      : stderr || stdout;
    throw new Error(`Inline escalation failed (exit ${proc.status}, model=${label}): ${detail}`);
  }

  if (args.json) {
    if (!quiet) {
      console.log(parsed !== null ? JSON.stringify(parsed, null, 2) : stdout);
    }
    return parsed ?? stdout;
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed.status && parsed.status !== 'SUCCESS') {
      throw new Error(
        `Inline escalation returned status=${parsed.status} (model=${label}): ${parsed.error || parsed.response || stdout}`,
      );
    }
    if (!quiet) {
      const meta = [`Escalated Inline Result — ${label}`];
      if (parsed.duration_seconds !== undefined && parsed.duration_seconds !== null) {
        meta.push(`duration=${parsed.duration_seconds}s`);
      }
      const totTok = parsed.usage?.total_tokens;
      if (totTok !== undefined && totTok !== null) {
        meta.push(`tokens=${totTok}`);
      }
      console.log(meta.join(' | '));
      console.log('-'.repeat(60));
      console.log(String(parsed.response || '').trimEnd());
    }
    return parsed;
  }

  if (stdout) {
    if (!quiet) {
      console.log(`Escalated Inline Result — ${label}`);
      console.log('-'.repeat(60));
      console.log(stdout);
    }
    return stdout;
  }
  if (stderr) {
    throw new Error(`Inline escalation produced no stdout. stderr:\n${stderr}`);
  }
  return '';
}

/**
 * Derives a concise default Web UI title when `--title` is omitted.
 * @param {string} explicitTitle
 * @param {string} targetName
 * @param {string} rawPrompt
 * @returns {string}
 */
export function deriveThreadTitle(explicitTitle, targetName, rawPrompt) {
  if (explicitTitle && explicitTitle.trim()) {
    return explicitTitle.trim();
  }
  const singleLine = rawPrompt.trim().replace(/\s+/g, ' ');
  const snippet = singleLine.length > 60 ? `${singleLine.slice(0, 60).trimEnd()}...` : singleLine;
  return `[Escalated: ${targetName}] ${snippet}`;
}

/**
 * Builds the initial prompt for an escalated sibling Web UI conversation.
 * @param {string} rawPrompt
 * @param {string} sourceId
 * @param {boolean} execute
 * @returns {string}
 */
export function buildThreadHandoffPrompt(rawPrompt, sourceId, execute) {
  const sections = [];
  const convId = String(sourceId || '').trim();
  if (convId) {
    const transcriptPath = getTranscriptPath(convId);
    sections.push(
      `This conversation was escalated from [source conversation](conversation://${convId}) ` +
      `(Conversation ID: \`${convId}\`).\n` +
      `If you need prior context beyond the brief below, inspect \`${transcriptPath}\` read-only ` +
      'via `read_file` (check the tail for latest state and the head for the initial goal).',
    );
  }

  sections.push(`## Escalated Task & Brief\n\n${rawPrompt}`);

  if (execute) {
    sections.push(
      '## Handoff Mode\n\n' +
      'Proceed directly with executing this task while following all active workspace `AGENTS.md` ' +
      'and safety rules.',
    );
  } else {
    sections.push(
      '## Handoff Mode (Read-Only Until Confirmed)\n\n' +
      '1. Inspect the source transcript/files and verify assumptions read-only.\n' +
      '2. Reply with your analysis and concrete plan (or diffs/SQL proposals).\n' +
      '3. Strictly do NOT run mutating commands, file edits, external posts, or deploys until I confirm.',
    );
  }

  return sections.join('\n\n');
}

/**
 * Spawns a sibling Web UI conversation via ConversationService/CreateConversation.
 */
export async function cmdThread(args, { rpcFn = callConversationService, quiet = false } = {}) {
  if (!Number.isFinite(args.timeout) || args.timeout <= 0) {
    throw new Error('--timeout must be a positive integer.');
  }

  const { tag: targetName, label, modelId } = resolveTarget(args, 'thread');
  const rawPrompt = readPromptArg(args.prompt, args.promptFile);
  const title = deriveThreadTitle(args.title || '', targetName, rawPrompt);
  const handoffPrompt = buildThreadHandoffPrompt(rawPrompt, args.sourceId || '', Boolean(args.execute));

  /** @type {Record<string, unknown>} */
  const payload = {
    title,
    model: modelId,
    tags: ['escalated', targetName],
    prompt: [{ text: handoffPrompt }],
  };
  const projectId = String(args.projectId || '').trim();
  if (projectId) {
    payload.projectId = projectId;
  }

  if (args.dryRun) {
    if (!quiet) {
      console.log('Dry run — ConversationService/CreateConversation payload:');
      console.log(`  Target : ${targetName} (${label})`);
      console.log(`  Pin    : ${Boolean(args.pin)}`);
      console.log(`  Execute: ${Boolean(args.execute)}`);
      console.log(JSON.stringify(payload, null, 2));
    }
    return { dry_run: true, payload };
  }

  const resp = await rpcFn('CreateConversation', payload, { timeout: args.timeout });
  const conv = /** @type {Record<string, any>} */ (resp.conversation || resp);
  const newId = typeof conv.id === 'string' ? conv.id : '';
  if (!newId) {
    throw new Error(`CreateConversation did not return a conversation id: ${JSON.stringify(resp)}`);
  }

  if (args.pin) {
    await rpcFn(
      'UpdateConversation',
      { conversationId: newId, annotations: { pinned: true } },
      { timeout: args.timeout },
    );
  }

  if (!quiet) {
    console.log('Escalated sibling thread created:');
    console.log(`  Conversation ID : ${newId}`);
    console.log(`  Model           : ${label}`);
    console.log(`  Project ID      : ${projectId || '(default)'}`);
    console.log(`  Mode            : ${args.execute ? 'execute' : 'read-only handoff until confirmed'}`);
    console.log(`  Pinned          : ${Boolean(args.pin)}`);
    console.log(`  Link            : [${title}](conversation://${newId})`);
  }

  return { dry_run: false, conversationId: newId, label, projectId, pinned: Boolean(args.pin) };
}

const HELP_TEXT = `Usage: node escalate.mjs <subcommand> [options]

Escalate reasoning effort on demand without mutating settings.json.

Subcommands:
  init-config [--config PATH] [--force]
  presets [--config PATH] [--json]
  inline (--model ID | --preset NAME) (--prompt TEXT | --prompt - | --prompt-file PATH) [options]
  thread (--model ID | --preset NAME) (--prompt TEXT | --prompt - | --prompt-file PATH) [options]

Inline options:
  --label TEXT           Human-readable summary label
  --settings-json JSON   Ephemeral JSON passed to agy --settings
  --include-transcript   Prepend read-only pointer to parent transcript.jsonl
  --source-id ID         Conversation ID for --include-transcript
  --project ID           Project ID/name for agy --project
  --add-dir PATH         Additional directory passed to agy --add-dir (repeatable)
  --cwd PATH             Working directory for agy -p
  --timeout SECS         Print timeout in seconds (default: ${DEFAULT_INLINE_TIMEOUT})
  --agy-bin PATH         Explicit path to agy executable
  --json                 Emit raw JSON output
  --dry-run              Preview command without running agy

Thread options:
  --label TEXT           Human-readable summary label
  --title TEXT           Custom title for sibling thread
  --project-id UUID      Target project UUID (default: $ANTIGRAVITY_PROJECT_ID)
  --source-id ID         Source conversation ID for transcript handoff
  --execute              Allow immediate execution instead of read-only handoff
  --pin                  Pin the spawned Web UI thread
  --timeout SECS         HTTP timeout in seconds (default: ${DEFAULT_HTTP_TIMEOUT})
  --dry-run              Preview CreateConversation JSON payload without calling server
`;

/**
 * Parses CLI flags cleanly for `escalate.mjs`.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    return { help: true };
  }

  const subcommand = argv[0] === 'init' ? 'init-config' : argv[0];
  if (!['init-config', 'presets', 'inline', 'thread'].includes(subcommand)) {
    throw new UsageExitError(`Unknown subcommand: ${argv[0]}`, 2);
  }

  const bools = new Set([
    'force', 'json', 'include-transcript', 'execute', 'pin', 'dry-run', 'help', 'h',
  ]);
  const strings = new Set([
    'config', 'model', 'preset', 'label', 'settings-json', 'prompt', 'prompt-file',
    'source-id', 'project', 'project-id', 'title', 'cwd', 'timeout', 'agy-bin',
  ]);
  const repeatables = new Set(['add-dir']);

  /** @type {Record<string, any>} */
  const flags = { addDir: [] };
  const tokens = argv.slice(1);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '-h' || tok === '--help') {
      return { help: true };
    }
    if (!tok.startsWith('--')) {
      throw new UsageExitError(`Unexpected positional argument: ${tok}`, 2);
    }
    const eq = tok.indexOf('=');
    const key = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
    const inlineVal = eq >= 0 ? tok.slice(eq + 1) : null;

    if (bools.has(key)) {
      if (inlineVal !== null) throw new UsageExitError(`Flag --${key} does not take a value`, 2);
      flags[key] = true;
    } else if (strings.has(key) || repeatables.has(key)) {
      let val = inlineVal;
      if (val === null) {
        if (i + 1 >= tokens.length) throw new UsageExitError(`Flag --${key} requires a value`, 2);
        val = tokens[++i];
      }
      if (repeatables.has(key)) flags.addDir.push(val);
      else flags[key] = val;
    } else {
      throw new UsageExitError(`Unknown option: --${key}`, 2);
    }
  }

  if (flags.model && flags.preset) {
    throw new UsageExitError('--model and --preset are mutually exclusive', 2);
  }
  if ((flags.prompt !== undefined) && (flags['prompt-file'] !== undefined)) {
    throw new UsageExitError('--prompt and --prompt-file are mutually exclusive', 2);
  }

  if ((subcommand === 'inline' || subcommand === 'thread') && flags.prompt === undefined && flags['prompt-file'] === undefined) {
    throw new UsageExitError(`${subcommand} requires --prompt or --prompt-file`, 2);
  }

  const defaultTimeout = subcommand === 'inline' ? DEFAULT_INLINE_TIMEOUT : DEFAULT_HTTP_TIMEOUT;
  const timeout = flags.timeout !== undefined ? Number(flags.timeout) : defaultTimeout;

  return {
    help: false,
    subcommand,
    config: flags.config || '',
    force: Boolean(flags.force),
    json: Boolean(flags.json),
    model: flags.model || '',
    preset: flags.preset || '',
    label: flags.label || '',
    settingsJson: flags['settings-json'] ?? null,
    prompt: flags.prompt ?? null,
    promptFile: flags['prompt-file'] ?? null,
    includeTranscript: Boolean(flags['include-transcript']),
    sourceId: flags['source-id'] ?? (process.env.ANTIGRAVITY_CONVERSATION_ID || ''),
    project: flags.project ?? (process.env.ANTIGRAVITY_PROJECT_ID || ''),
    projectId: flags['project-id'] ?? (process.env.ANTIGRAVITY_PROJECT_ID || ''),
    addDir: flags.addDir,
    cwd: flags.cwd || process.cwd(),
    timeout,
    agyBin: flags['agy-bin'] || '',
    dryRun: Boolean(flags['dry-run']),
    title: flags.title || '',
    execute: Boolean(flags.execute),
    pin: Boolean(flags.pin),
  };
}

/**
 * CLI entrypoint.
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    console.error(HELP_TEXT);
    return err instanceof UsageExitError ? err.exitCode : 2;
  }

  if (opts.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  try {
    if (opts.subcommand === 'init-config') {
      cmdInitConfig(opts);
    } else if (opts.subcommand === 'presets') {
      cmdPresets(opts);
    } else if (opts.subcommand === 'inline') {
      cmdInline(opts);
    } else if (opts.subcommand === 'thread') {
      await cmdThread(opts);
    }
    return 0;
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return err instanceof UsageExitError ? err.exitCode : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
