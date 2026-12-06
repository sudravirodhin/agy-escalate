import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  UsageExitError,
  callConversationService,
  cmdInline,
  cmdThread,
  resolveAgyBinary,
  resolveConfigPath,
} from '../skills/escalate/scripts/escalate.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'skills', 'escalate', 'scripts', 'escalate.mjs');

/** @type {string[]} */
const tempRoots = [];

/**
 * Creates a tracked temporary directory cleaned up after each test.
 * @returns {string}
 */
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-esc-test-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * Runs `escalate.mjs` in a subprocess with clean `AGY_ESCALATE_CONFIG` isolation.
 * @param {string[]} args
 * @param {{ env?: Record<string, string | undefined>, input?: string }} [options]
 */
function runCli(args, { env = {}, input } = {}) {
  const mergedEnv = { ...process.env };
  delete mergedEnv.AGY_ESCALATE_CONFIG;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete mergedEnv[k];
    else mergedEnv[k] = v;
  }
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    input,
    encoding: 'utf8',
    env: mergedEnv,
  });
}

describe('agy-escalate', () => {
  it('manages init-config lifecycle and presets missing vs loaded JSON output', () => {
    const tmp = makeTempDir();
    const cfgPath = path.join(tmp, 'presets.json');

    const missing = runCli(['presets', '--config', cfgPath, '--json']);
    assert.equal(missing.status, 0, missing.stderr);
    const missingData = JSON.parse(missing.stdout);
    assert.equal(missingData.exists, false);
    assert.deepEqual(missingData.presets, {});

    const initRes = runCli(['init-config', '--config', cfgPath]);
    assert.equal(initRes.status, 0, initRes.stderr);
    assert.equal(fs.existsSync(cfgPath), true);

    const dupRes = runCli(['init-config', '--config', cfgPath]);
    assert.notEqual(dupRes.status, 0);
    assert.match(dupRes.stderr, /--force/);

    const forceRes = runCli(['init-config', '--config', cfgPath, '--force']);
    assert.equal(forceRes.status, 0, forceRes.stderr);

    const loaded = runCli(['presets', '--config', cfgPath, '--json']);
    assert.equal(loaded.status, 0, loaded.stderr);
    const loadedData = JSON.parse(loaded.stdout);
    assert.equal(loadedData.exists, true);
    assert.equal(loadedData.default_preset_valid, true);
    assert.equal(loadedData.default_preset, 'deep');
    assert.equal(loadedData.presets.deep.configured, false);
  });

  it('respects config precedence (--config > AGY_ESCALATE_CONFIG > XDG_CONFIG_HOME)', () => {
    const tmp = makeTempDir();
    const envCfg = path.join(tmp, 'from_env.json');
    fs.writeFileSync(
      envCfg,
      JSON.stringify({
        default_preset: 'custom',
        presets: { custom: { label: 'From Env', model_id: 'env-model-id', modes: ['inline'] } },
      }),
      'utf8',
    );

    const resEnv = runCli(['presets', '--json'], { env: { AGY_ESCALATE_CONFIG: envCfg } });
    assert.equal(resEnv.status, 0, resEnv.stderr);
    const dataEnv = JSON.parse(resEnv.stdout);
    assert.equal(path.resolve(dataEnv.config_path), path.resolve(envCfg));
    assert.equal(dataEnv.presets.custom.configured, true);

    const explicitCfg = path.join(tmp, 'explicit.json');
    const resExp = runCli(['presets', '--config', explicitCfg, '--json'], {
      env: { AGY_ESCALATE_CONFIG: envCfg },
    });
    assert.equal(resExp.status, 0, resExp.stderr);
    const dataExp = JSON.parse(resExp.stdout);
    assert.equal(dataExp.exists, false);
    assert.equal(path.resolve(dataExp.config_path), path.resolve(explicitCfg));

    const xdgRoot = path.join(tmp, 'xdg_home');
    const resolved = resolveConfigPath('', {
      platform: 'linux',
      env: { XDG_CONFIG_HOME: xdgRoot, AGY_ESCALATE_CONFIG: '' },
    });
    assert.equal(resolved, path.resolve(xdgRoot, 'agy-escalate', 'presets.json'));
  });

  it('supports direct model dry-run and rejects unconfigured template placeholders', () => {
    const tmp = makeTempDir();
    const cfgPath = path.join(tmp, 'presets.json');

    const res = runCli([
      'inline',
      '--model',
      'my-reasoning-model',
      '--label',
      'Reasoning Tier',
      '--prompt',
      'Review cache invalidation logic',
      '--dry-run',
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Model\s+: my-reasoning-model/);
    assert.match(res.stdout, /"--mode","plan","--model","my-reasoning-model","--output-format","json"/);

    runCli(['init-config', '--config', cfgPath]);
    const bad = runCli([
      'inline',
      '--config',
      cfgPath,
      '--preset',
      'deep',
      '--prompt',
      'Should fail',
      '--dry-run',
    ]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /agy models/);
  });

  it('supports ephemeral inline settings presets and enforces inline-only exits cleanly', () => {
    const tmp = makeTempDir();
    const cfgPath = path.join(tmp, 'presets.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        default_preset: 'missing-default',
        presets: {
          'multi-phase': {
            label: 'Multi-Phase Deep Review',
            model_id: 'custom-orchestrator-model',
            modes: ['inline'],
            settings: { planner: { effort: 'high' }, executor: { effort: 'medium' } },
            description: 'Inline-only preset with ephemeral settings.',
          },
          disabled: {
            label: 'Disabled Preset',
            model_id: 'some-model',
            modes: [],
          },
        },
      }),
      'utf8',
    );

    const presetsRes = runCli(['presets', '--config', cfgPath, '--json']);
    assert.equal(presetsRes.status, 0, presetsRes.stderr);
    const pdata = JSON.parse(presetsRes.stdout);
    assert.equal(pdata.default_preset_valid, false);
    assert.deepEqual(pdata.presets.disabled.modes, []);

    const res = runCli([
      'inline',
      '--config',
      cfgPath,
      '--preset',
      'multi-phase',
      '--prompt',
      'Audit migration script',
      '--dry-run',
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Target : multi-phase \(Multi-Phase Deep Review\)/);
    assert.match(res.stdout, /"--settings"/);
    assert.match(res.stdout, /custom-orchestrator-model/);

    const threadErr = runCli([
      'thread',
      '--config',
      cfgPath,
      '--preset',
      'multi-phase',
      '--prompt',
      'Should exit 2',
      '--dry-run',
    ]);
    assert.equal(threadErr.status, 2);
    assert.match(threadErr.stderr, /inline-only/);
  });

  it('reads stdin / --prompt-file prompts, includes transcript, and validates errors', () => {
    const tmp = makeTempDir();
    const cfgPath = path.join(tmp, 'presets.json');

    const stdinRes = runCli(
      ['inline', '--model', 'my-reasoning-model', '--prompt', '-', '--include-transcript', '--source-id', 'conv-abc-123', '--dry-run'],
      { input: 'Inspect race condition from stdin\n', env: { ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: tmp } },
    );
    assert.equal(stdinRes.status, 0, stdinRes.stderr);
    assert.match(stdinRes.stdout, /transcript\.jsonl/);
    assert.match(stdinRes.stdout, /Inspect race condition from stdin/);

    const brief = path.join(tmp, 'brief.md');
    fs.writeFileSync(brief, 'Multi-line prompt from file\nLine 2\n', 'utf8');
    const fileRes = runCli(['inline', '--model', 'my-reasoning-model', '--prompt-file', brief, '--dry-run']);
    assert.equal(fileRes.status, 0, fileRes.stderr);
    assert.match(fileRes.stdout, /Multi-line prompt from file/);

    const noSrc = runCli(
      ['inline', '--model', 'my-reasoning-model', '--prompt', 'Hello', '--include-transcript', '--dry-run'],
      { env: { ANTIGRAVITY_CONVERSATION_ID: '' } },
    );
    assert.notEqual(noSrc.status, 0);
    assert.match(noSrc.stderr, /ANTIGRAVITY_CONVERSATION_ID/);

    const badJson = runCli([
      'inline', '--model', 'my-reasoning-model', '--settings-json', '[1,2,3]', '--prompt', 'Hello', '--dry-run',
    ]);
    assert.notEqual(badJson.status, 0);
    assert.match(badJson.stderr, /JSON object/);

    fs.writeFileSync(cfgPath, '{not-json', 'utf8');
    const badCfg = runCli(['presets', '--config', cfgPath]);
    assert.notEqual(badCfg.status, 0);
    assert.match(badCfg.stderr, /Invalid JSON/);
  });

  it('builds thread dry-run payloads for read-only handoff and --execute', () => {
    const resRo = runCli(
      ['thread', '--model', 'my-reasoning-model', '--source-id', 'conv-source-123', '--prompt', 'Inspect auth session race', '--dry-run'],
      { env: { ANTIGRAVITY_CONVERSATION_ID: '' } },
    );
    assert.equal(resRo.status, 0, resRo.stderr);
    const payloadRo = JSON.parse(resRo.stdout.slice(resRo.stdout.indexOf('{')));
    assert.equal(payloadRo.model, 'my-reasoning-model');
    assert.deepEqual(payloadRo.tags, ['escalated', 'my-reasoning-model']);
    assert.match(payloadRo.prompt[0].text, /Read-Only Until Confirmed/);
    assert.match(payloadRo.prompt[0].text, /conv-source-123/);

    const resExec = runCli(['thread', '--model', 'my-reasoning-model', '--execute', '--prompt', 'Apply approved fix', '--dry-run']);
    assert.equal(resExec.status, 0, resExec.stderr);
    const payloadExec = JSON.parse(resExec.stdout.slice(resExec.stdout.indexOf('{')));
    assert.match(payloadExec.prompt[0].text, /Proceed directly with executing this task/);
  });

  it('resolves Windows LOCALAPPDATA agy.exe fallback cleanly', () => {
    const tmp = makeTempDir();
    const fakeLocalAppData = path.join(tmp, 'LocalAppData');
    const fakeAgy = path.win32.join(fakeLocalAppData, 'agy', 'bin', 'agy.exe');

    const resolved = resolveAgyBinary('', {
      platform: 'win32',
      env: { LOCALAPPDATA: fakeLocalAppData, PATH: '' },
      homeDir: tmp,
      whichFn: () => null,
      accessFn: (p) => p === fakeAgy,
    });
    assert.equal(resolved, fakeAgy);
  });

  it('handles mocked cmdInline success, sandbox read-only error, and non-SUCCESS status', () => {
    const tmp = makeTempDir();
    const fakeAgy = path.join(tmp, 'fake-agy');
    fs.writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const baseArgs = {
      config: '',
      model: 'test-model',
      preset: '',
      label: 'Test Tier',
      settingsJson: null,
      prompt: 'Check lock behavior',
      promptFile: null,
      includeTranscript: false,
      sourceId: '',
      project: '',
      addDir: [],
      cwd: tmp,
      timeout: 60,
      agyBin: fakeAgy,
      json: false,
      dryRun: false,
    };

    const okRes = cmdInline(baseArgs, {
      quiet: true,
      spawnFn: () => ({
        status: 0,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          duration_seconds: 3.2,
          usage: { total_tokens: 512 },
          response: 'Looks safe after adding lock.',
        }),
        stderr: '',
      }),
    });
    assert.equal(okRes.status, 'SUCCESS');
    assert.equal(okRes.response, 'Looks safe after adding lock.');

    assert.throws(
      () =>
        cmdInline(baseArgs, {
          quiet: true,
          spawnFn: () => ({ status: 1, stdout: '', stderr: 'open ~/.gemini/state.json: read-only file system' }),
        }),
      /BypassSandbox: true/,
    );

    assert.throws(
      () =>
        cmdInline(baseArgs, {
          quiet: true,
          spawnFn: () => ({ status: 0, stdout: JSON.stringify({ status: 'ERROR', error: 'quota exceeded' }), stderr: '' }),
        }),
      /quota exceeded/,
    );
  });

  it('spawns thread with real HTTP server, --pin retry-safety, proxy bypass, and timeouts', async () => {
    const calls = [];
    let mode = 'ok';
    let createAttempts = 0;

    const server = http.createServer((req, res) => {
      assert.equal(req.headers['connect-protocol-version'], '1');
      assert.equal(req.headers['x-antigravity-csrf-token'], 'csrf-secret-xyz');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        calls.push({ url: req.url, body });

        if (req.url?.endsWith('/CreateConversation')) {
          createAttempts++;
          if (mode === 'drop-create') {
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: { id: 'conv-new-777' } }));
          return;
        }
        if (req.url?.endsWith('/UpdateConversation')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: { id: 'conv-new-777' } }));
          return;
        }
        if (mode === 'slow') {
          setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end('{}');
            }
          }, 1500);
          return;
        }
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('bad payload');
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());

    const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const prevHttpProxy = process.env.HTTP_PROXY;

    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-secret-xyz';
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';

    try {
      const res = await cmdThread(
        {
          config: '',
          model: 'test-model',
          preset: '',
          label: 'Frontier Tier',
          title: 'Mock Thread',
          projectId: 'proj-123',
          sourceId: 'conv-orig-1',
          prompt: 'Investigate regression',
          promptFile: null,
          execute: false,
          pin: true,
          timeout: 10,
          dryRun: false,
        },
        { quiet: true },
      );

      assert.equal(res.conversationId, 'conv-new-777');
      assert.equal(res.pinned, true);
      assert.equal(calls.length, 2);
      assert.equal(calls[0].url, '/product.v1.ConversationService/CreateConversation');
      assert.equal(calls[0].body.projectId, 'proj-123');
      assert.equal(calls[1].url, '/product.v1.ConversationService/UpdateConversation');
      assert.deepEqual(calls[1].body, { conversationId: 'conv-new-777', annotations: { pinned: true } });

      // CreateConversation must NOT be retried on socket drop
      mode = 'drop-create';
      createAttempts = 0;
      await assert.rejects(
        () => callConversationService('CreateConversation', { model: 'm1' }),
        /Could not connect/,
      );
      assert.equal(createAttempts, 1);

      mode = 'slow';
      await assert.rejects(
        () => callConversationService('SlowCall', {}, { timeout: 0.15 }),
        /timed out/,
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prevHttpProxy;
    }
  });

  it('executes --help cleanly and passes public hygiene checks', () => {
    const out = execFileSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
    assert.match(out, /^Usage:/m);
    assert.equal(new UsageExitError('bad', 2).exitCode, 2);

    const forbidden = [
      /\bpython3?\b/i,
      /\.py\b/i,
      /Co-Authored-By/i,
      /Generated with /i,
      /\/home\/(?!user\b)[a-z0-9_-]+\/environment/i,
    ];

    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'tests' || entry.name === '.cache') {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && /\.(mjs|json|md|sh|ps1)$/i.test(entry.name)) {
          files.push(full);
        }
      }
    };
    walk(REPO_ROOT);

    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      for (const re of forbidden) {
        assert.equal(re.test(text), false, `Forbidden pattern ${re} found in ${path.relative(REPO_ROOT, f)}`);
      }
    }
  });
});
