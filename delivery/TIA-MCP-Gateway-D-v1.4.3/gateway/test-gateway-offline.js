#!/usr/bin/env node
'use strict';
/*
 * test-gateway-offline.js — 网关 D 纯离线单元测试与全 Mock 协议验证。
 *
 * 硬性约束：
 *  - 100% Mock，绝不启动 TiaMcpServer.exe / tia-portal-mcp.exe / TIA Portal / PLCSIM。
 *  - 绝不触碰 8000 端口、D:\TIA_Projects、宿主机运行态目录或外部进程。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const NODE = process.execPath;
const GW_PATH = path.join(__dirname, 'gateway.js');

const results = [];
const cleanupHooks = [];

function record(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  const tail = detail ? ' — ' + String(detail).replace(/\n/g, ' ').slice(0, 160) : '';
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${tail}`);
}

async function runTest(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail);
  } catch (e) {
    record(name, false, (e && e.stack) || String(e));
  }
}

function textOfRes(res) {
  const r = (res && res.result) || res || {};
  if (Array.isArray(r.content)) return r.content.map((c) => c.text).join('\n');
  return JSON.stringify(r);
}

// 与 smoke-test.js:40-54 完全一致的 parse() 契约
function parseRes(res) {
  const raw = textOfRes(res);
  try {
    return JSON.parse(raw);
  } catch {
    const idx = raw.indexOf('\n\n{');
    if (idx >= 0) {
      try {
        return JSON.parse(raw.slice(idx + 2));
      } catch {}
    }
    return null;
  }
}

function listenMockHttp(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const close = () => new Promise((r) => srv.close(() => r()));
      cleanupHooks.push(close);
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}/mcp`,
        close,
      });
    });
  });
}

function createMockHttpA() {
  return listenMockHttp((req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const accept = req.headers.accept || '';
      if (!accept.includes('text/event-stream')) {
        res.writeHead(406, { 'Content-Type': 'text/plain' });
        res.end('Not Acceptable: text/event-stream required');
        return;
      }
      const msg = JSON.parse(body || '{}');
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'mock-a-offline-1' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-06-18', serverInfo: { name: 'mock-a', version: '1.4.1' }, capabilities: {} },
          })
        );
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end('');
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'get_tia_status', inputSchema: { type: 'object', properties: {} } },
                { name: 'detect_tia_installations', inputSchema: { type: 'object', properties: {} } },
                { name: 'connect_tia', inputSchema: { type: 'object', properties: {} } },
                { name: 'archive_project', inputSchema: { type: 'object', properties: {} } },
              ],
            },
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const callName = msg.params && msg.params.name;
      const callArgs = (msg.params && msg.params.arguments) || {};
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: callName, args: callArgs }) }] },
        })
      );
    });
  });
}

function buildMockBScriptSource() {
  return `
const fs = require('fs');
const path = require('path');
let buf = '';
const logPath = process.env.MOCK_LOG || '';
const ctlPath = process.env.MOCK_CTL || '';
const mode = process.env.MOCK_MODE || 'normal';

const readCtl = () => {
  if (!ctlPath) return {};
  try { return JSON.parse(fs.readFileSync(ctlPath, 'utf8')); } catch { return {}; }
};
const rec = (entry) => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify({ ...entry, ts: Date.now() }) + '\\n', 'utf8');
};
const reply = (id, result) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
};
const textRes = (obj, isError = false) => ({
  ...(isError ? { isError: true } : {}),
  content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }],
});

const TOOLS = [
  { name: 'Connect', description: 'Connect TIA', annotations: { readOnlyHint: false }, inputSchema: { type: 'object', properties: {} } },
  { name: 'Disconnect', description: 'Disconnect TIA', inputSchema: { type: 'object', properties: {} } },
  { name: 'GetProject', description: 'Get open project', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
  { name: 'AttachToOpenProject', description: 'Attach open project', inputSchema: { type: 'object', properties: {} } },
  { name: 'OpenProject', description: 'Open project', inputSchema: { type: 'object', properties: {} } },
  { name: 'GoOffline', description: 'Go offline', inputSchema: { type: 'object', properties: {} } },
  { name: 'CompileAndDiagnosePlc', description: 'Compile and diagnose PLC', inputSchema: { type: 'object', properties: {} } },
  { name: 'SaveProject', description: 'Save project', inputSchema: { type: 'object', properties: {} } },
  { name: 'GetBlocksWithHierarchy', description: 'Read block tree', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
  { name: 'ExportBlock', description: 'Export block XML', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
  { name: 'ExportAsDocuments', description: 'Export s7dcl', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
  { name: 'FindTools', description: 'Find tools in full roster', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
  { name: 'CallTool', description: 'Forward tool call', inputSchema: { type: 'object', properties: {} } },
  { name: 'ImportFromDocuments', description: 'Import s7dcl documents', inputSchema: { type: 'object', properties: {} } },
  { name: 'CheckDownloadReadiness', description: 'Check download readiness', inputSchema: { type: 'object', properties: {} } },
  { name: 'DownloadToPlc', description: 'Download to PLC', inputSchema: { type: 'object', properties: {} } },
];

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      rec({ event: 'initialize', argv: process.argv.slice(2), readOnlyEnv: process.env.TIA_MCP_READ_ONLY || null });
      reply(msg.id, { protocolVersion: '2025-06-18', serverInfo: { name: 'mock-b-offline', version: '2.7.11' }, capabilities: {} });
    } else if (msg.method === 'tools/list') {
      reply(msg.id, { tools: TOOLS });
    } else if (msg.method === 'tools/call') {
      const name = msg.params.name;
      const args = msg.params.arguments || {};
      const ctl = readCtl();
      rec({ event: 'tool', name, args });

      if (ctl.hangTools && ctl.hangTools[name]) {
        continue;
      }
      if (ctl.failTools && ctl.failTools[name]) {
        reply(msg.id, textRes(ctl.failTools[name], true));
        continue;
      }
      if (name === 'FindTools') {
        reply(msg.id, textRes({ matches: ['CompileAndDiagnosePlc', 'CompileSoftware'] }));
        continue;
      }
      if (name === 'GetProject') {
        reply(msg.id, textRes({ items: [{ name: 'MockProj' }] }));
        continue;
      }
      if (name === 'GoOffline' && (ctl.mode === 'offline-fail' || mode === 'offline-fail')) {
        reply(msg.id, textRes({ ok: false, message: 'offline failed' }));
        continue;
      }
      if (name === 'CompileAndDiagnosePlc') {
        reply(msg.id, textRes(ctl.compileResult || { State: 'Success', ErrorCount: 0, Errors: [], Meta: { success: true, diagnosticsComplete: true } }));
        continue;
      }
      if (name === 'GetBlocksWithHierarchy') {
        reply(msg.id, textRes(ctl.hierarchy || { root: { blocks: [], groups: [] } }));
        continue;
      }
      if (name === 'ExportBlock') {
        fs.mkdirSync(args.exportPath, { recursive: true });
        const leaf = String(args.blockPath || 'Block').split(/[\\\\/]/).pop();
        fs.writeFileSync(path.join(args.exportPath, leaf + '.xml'), '\\uFEFF<Document><SW.Blocks.FB><!-- 中文注释 --></SW.Blocks.FB></Document>', 'utf8');
        reply(msg.id, textRes({ ok: true, blockPath: args.blockPath }));
        continue;
      }
      reply(msg.id, textRes({ ok: true, tool: name, args }));
    }
  }
});
`;
}

function makeGatewayClient(tag, extraEnv) {
  const env = {
    ...process.env,
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    ...(extraEnv || {}),
  };
  const p = spawn(NODE, [GW_PATH], { cwd: __dirname, stdio: ['pipe', 'pipe', 'pipe'], env });
  let buf = '';
  let seq = 1;
  const pending = new Map();
  const stderr = [];
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const h = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(h.timer);
        h.resolve(msg);
      }
    }
  });
  p.stderr.on('data', (d) => stderr.push(d.toString()));
  p.on('exit', () => {
    for (const [, h] of pending) {
      clearTimeout(h.timer);
      h.resolve({ error: { message: 'gateway exited' } });
    }
    pending.clear();
  });

  const rpc = (method, params, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = seq++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${tag}: timeout on ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
    });

  return {
    p,
    stderr,
    rpc,
    async init() {
      const r = await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: tag, version: '1.0' },
      });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      return r;
    },
    call: (name, args, timeoutMs) => rpc('tools/call', { name, arguments: args || {} }, timeoutMs),
    close: () =>
      new Promise((resolve) => {
        if (p.exitCode !== null) return resolve({ code: p.exitCode });
        let done = false;
        const finish = (code) => {
          if (done) return;
          done = true;
          resolve({ code });
        };
        p.once('exit', (code) => finish(code));
        try {
          p.stdin.end();
        } catch {}
        setTimeout(() => {
          try {
            if (p.exitCode === null) p.kill();
          } catch {}
          finish(null);
        }, 2500);
      }),
  };
}

(async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tia-gw-offline-'));
  const defaultRt = path.join(workDir, 'rt-default');
  process.env.D_RUNTIME_DIR = defaultRt;

  try {
    const g = require(GW_PATH);
    const { collectBlockFiles, writeBlockFile } = require('./lib/utils');
    const { createLockManager } = require('./lib/lock');
    const { StdioUpstream } = require('./lib/upstreams');
    const { createConnectHandlers } = require('./lib/connect');
    const { createBlockHandlers } = require('./lib/blocks');

    /* ------------------------------------------------------------ */
    /* 1. 纯导出函数 + UTF-8 字节计数                                 */
    /* ------------------------------------------------------------ */
    await runTest('gateway.js 导出纯函数 (parseLoose / ok / fail / TOOLS / 等)', () => {
      assert.strictEqual(typeof g.parseLoose, 'function');
      assert.strictEqual(typeof g.ok, 'function');
      assert.strictEqual(typeof g.fail, 'function');
      assert.strictEqual(typeof g.textOf, 'function');
      assert.strictEqual(typeof g.collectBlockFiles, 'function');
      assert(Array.isArray(g.TOOLS) && g.TOOLS.length === 17 && g.TOOLS.some((t) => t.name === 'd_diag') && g.TOOLS.some((t) => t.name === 'd_analyze'));
      assert.deepStrictEqual(g.parseLoose('prefix {"ok":true,"n":1} suffix'), { ok: true, n: 1 });
      assert.strictEqual(g.parseLoose('not json'), null);
      assert.strictEqual(g.parseLoose(undefined), null);
      assert.strictEqual(g.parseLoose(null), null);
      const errRes = g.fail('boom', { finished: false });
      assert.strictEqual(errRes.isError, true);
      assert.deepStrictEqual(parseRes({ result: errRes }), { finished: false });
      assert.strictEqual(g.stripRoot('程序块/工位A/FB_1'), '工位A/FB_1');
      assert.deepStrictEqual(g.normalizeBlockTarget('Program blocks/A/B/FC1', ''), { block: 'FC1', group: 'A/B' });
      return 'exports ok';
    });

    await runTest('collectBlockFiles 按 UTF-8 多字节长度计算 bytes（非 txt.length）', () => {
      const dir = path.join(workDir, 'utf8-files');
      fs.mkdirSync(dir, { recursive: true });
      const sclContent = 'FUNCTION "FC_中文" : Void\n// 中文注释ABC\nBEGIN\nEND_FUNCTION\n';
      const written = writeBlockFile(path.join(dir, 'FC_中文.scl'), sclContent, 'scl');
      const files = collectBlockFiles(dir);
      assert.strictEqual(files.length, 1);
      const rawUtf8 = fs.readFileSync(files[0].path, 'utf8');
      const expectedBytes = Buffer.byteLength(rawUtf8, 'utf8');
      assert.strictEqual(written.bom, true);
      assert.strictEqual(files[0].bytes, expectedBytes);
      assert(files[0].bytes > rawUtf8.length, `expected bytes (${files[0].bytes}) > char length (${rawUtf8.length})`);
      return `chars=${rawUtf8.length} bytes=${files[0].bytes}`;
    });

    /* ------------------------------------------------------------ */
    /* 2. lock.js 原子写/读/心跳/瞬时竞争保护/不误删外部锁            */
    /* ------------------------------------------------------------ */
    await runTest('lock.js 原子抢锁/心跳/瞬时空锁保护与不误删有效外部锁', async () => {
      const rt = path.join(workDir, 'lock-unit');
      let lostCount = 0;
      const lm = createLockManager({
        runtimeDir: rt,
        heartbeatMs: 40,
        onLockLost: () => {
          lostCount++;
        },
      });
      await lm.acquireLock('b');
      const cur = lm.readLock();
      assert(cur && cur.pid === process.pid && cur.server === 'b');

      // 模拟瞬时空文件竞争窗口（<2s）：readLock 返回 null，lockIsStale(null)=false，心跳不误杀，precheckLock 阻止并发
      fs.writeFileSync(lm.LOCK_PATH, '', 'utf8');
      assert.strictEqual(lm.readLock(), null);
      assert.strictEqual(lm.lockIsStale(null), false);
      assert.throws(() => lm.precheckLock(), /正在写入独占锁/);
      await new Promise((r) => setTimeout(r, 90));
      assert.strictEqual(lostCount, 0, 'transient empty file must not trigger spurious onLockLost');

      // 恢复自锁再测：若文件被替换为另一个存活进程（父进程 PID）的锁，releaseLock 绝不能误删！
      lm.writeLockAtomic('b');
      assert.strictEqual(lm.readLock().pid, process.pid);
      const foreignPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : process.pid + 1;
      fs.writeFileSync(lm.LOCK_PATH, JSON.stringify({ pid: foreignPid, server: 'a', ts: Date.now() }), 'utf8');
      lm.releaseLock();
      assert.strictEqual(fs.existsSync(lm.LOCK_PATH), true, 'releaseLock must NOT delete foreign lock');
      assert.strictEqual(JSON.parse(fs.readFileSync(lm.LOCK_PATH, 'utf8')).pid, foreignPid);

      // 还原自锁后可正常释放
      fs.writeFileSync(lm.LOCK_PATH, JSON.stringify({ pid: process.pid, server: 'b', ts: Date.now() }), 'utf8');
      lm.releaseLock();
      assert.strictEqual(fs.existsSync(lm.LOCK_PATH), false, 'releaseLock must remove own lock');

      // 过期(>2s)空/损坏文件允许 acquireLock 原子接管，不抛 TypeError
      fs.writeFileSync(lm.LOCK_PATH, '{broken', 'utf8');
      const past = new Date(Date.now() - 5000);
      fs.utimesSync(lm.LOCK_PATH, past, past);
      await lm.acquireLock('a');
      assert.strictEqual(lm.readLock().pid, process.pid);
      assert.strictEqual(lm.readLock().server, 'a');
      lm.releaseLock();
      return 'lock protections verified';
    });

    /* ------------------------------------------------------------ */
    /* 3. upstreams.js async spawn/exit error 与 stop() 清空状态     */
    /* ------------------------------------------------------------ */
    await runTest('upstreams.js 异步/同步 spawn error 暴露且 stop() 重置 activeVariant=null', async () => {
      const notExe = path.join(workDir, 'not-an-exe.txt');
      fs.writeFileSync(notExe, 'plain text', 'utf8');
      const badUp = new StdioUpstream('b', {
        kind: 'stdio',
        byVersion: { '20': { command: notExe, args: [], version: '20' } },
      });
      let errMsg = '';
      try {
        await badUp.ensure('20');
      } catch (e) {
        errMsg = e.message;
      }
      assert(/启动失败|EFTYPE|ENOEXEC|EINVAL|UNKNOWN/i.test(errMsg), `unexpected error: ${errMsg}`);
      assert(badUp.lastError && badUp.lastError.length > 0, 'lastError should be populated');
      assert.strictEqual(badUp.ready, false);
      assert.strictEqual(badUp.proc, null);
      assert.strictEqual(badUp.activeVariant, null);

      // 异步启动后在 initialize 应答前立即退出：应通过 asyncErrPromise 快速失败，不卡 90s 超时
      const crashUp = new StdioUpstream('b', {
        kind: 'stdio',
        byVersion: {
          '20': {
            command: NODE,
            args: ['-e', 'process.stderr.write("mock stderr crash"); process.exit(3);'],
            version: '20',
          },
        },
      });
      const t0 = Date.now();
      let crashMsg = '';
      try {
        await crashUp.ensure('20');
      } catch (e) {
        crashMsg = e.message;
      }
      const elapsed = Date.now() - t0;
      assert(/进程退出 \(3\)|mock stderr crash/.test(crashMsg), `unexpected crash msg: ${crashMsg}`);
      assert(elapsed < 5000, `async exit should fail fast, took ${elapsed}ms`);
      assert.strictEqual(crashUp.ready, false);
      assert.strictEqual(crashUp.proc, null);
      assert.strictEqual(crashUp.activeVariant, null);

      const mockBFile = path.join(workDir, 'mock-b-unit.js');
      fs.writeFileSync(mockBFile, buildMockBScriptSource(), 'utf8');
      const okUp = new StdioUpstream('b', {
        kind: 'stdio',
        byVersion: { '20': { command: NODE, args: [mockBFile], version: '20' } },
      });
      await okUp.ensure('20');
      assert.strictEqual(okUp.ready, true);
      assert.strictEqual(okUp.activeVariant, '20');
      okUp.stop();
      assert.strictEqual(okUp.ready, false);
      assert.strictEqual(okUp.proc, null);
      assert.strictEqual(okUp.activeVariant, null);
      assert.strictEqual(okUp.serverInfo, null);
      return `${errMsg.slice(0, 35)} | fast-exit=${elapsed}ms`;
    });

    /* ------------------------------------------------------------ */
    /* 4. lib/connect.js: d_doctor 畸形 A 输出 + lock precheck + B plc_name */
    /* ------------------------------------------------------------ */
    await runTest('connect.js d_doctor 容忍畸形 A 输出、带 precheckLock、connectB 记录 plc_name 警告', async () => {
      const rt = path.join(workDir, 'connect-unit');
      const lm = createLockManager({ runtimeDir: rt });
      const mockA = await listenMockHttp((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      const fakeUpA = {
        name: 'a',
        url: mockA.url,
        cfg: { kind: 'http', url: mockA.url, spawn: { command: NODE } },
        ready: true,
        child: null,
        tools: [{ name: 'detect_tia_installations' }],
        isManagedRunning: () => false,
        stop: () => {},
        callTool: async (tool) => {
          if (tool === 'detect_tia_installations') {
            return { content: [{ type: 'text', text: '<<<MALFORMED_NOT_JSON>>>' }] };
          }
          return { content: [{ type: 'text', text: '{}' }] };
        },
      };
      const fakeUpB = {
        name: 'b',
        cfg: { kind: 'stdio', byVersion: { '20': { command: NODE } } },
        ready: true,
        isManagedRunning: () => true,
        stop: () => {},
        resolveLaunchFor: () => ({ command: NODE }),
        callTool: async (tool, a) => {
          if (tool === 'Connect') {
            assert.deepStrictEqual(a, {});
            return { content: [{ type: 'text', text: '{"ok":true}' }] };
          }
          if (tool === 'GetProject') {
            return { content: [{ type: 'text', text: '{"items":[{"name":"Proj1"}]}' }] };
          }
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
      };
      const upMap = new Map([
        ['a', fakeUpA],
        ['b', fakeUpB],
      ]);
      let activeName = null;
      const ch = createConnectHandlers({
        upstreams: upMap,
        ensureUpstream: async (n) => upMap.get(n),
        setActive: async (n) => {
          activeName = n;
          return { up: upMap.get(n), notes: [] };
        },
        deactivate: async () => null,
        clearActive: () => {
          activeName = null;
        },
        readLock: lm.readLock,
        lockIsStale: lm.lockIsStale,
        precheckLock: lm.precheckLock,
        releaseLock: lm.releaseLock,
        probeLocalTia: async () => ({
          ok: true,
          source: 'mock',
          cached: false,
          installed: [{ major: 20, version: 'V20', publicApi: [] }],
          installedMajors: [20],
          excludedEntries: [],
          portals: [],
          opennessGroup: { ok: true, detail: 'ok' },
          bVariants: { '20': { path: NODE, exists: true } },
          cStatus: { enabled: false, installed: false },
        }),
      });

      // 4a. deep A 返回非 JSON 时 d_doctor 不崩溃，且 deep-tia-installed 标记 ok:false
      const docRes = parseRes(await ch.handleDoctor({ deep: true }));
      const deepTia = docRes.checks.find((x) => x.name === 'deep-tia-installed');
      assert(deepTia && deepTia.ok === false, 'malformed detect_tia_installations should yield ok:false check');

      // 4b. 锁文件处于瞬时空窗时 precheckLock 拦截并在 d_doctor 报告 conflict
      fs.mkdirSync(rt, { recursive: true });
      fs.writeFileSync(lm.LOCK_PATH, '', 'utf8');
      const docLockRes = parseRes(await ch.handleDoctor({}));
      const lockChk = docLockRes.checks.find((x) => x.name === 'exclusive-lock');
      assert(lockChk && lockChk.ok === false && typeof lockChk.conflict === 'string');
      fs.unlinkSync(lm.LOCK_PATH);

      // 4c. connectB + handleConnect 带 plc_name 时不静默吞掉
      const bOut = await ch.connectB(fakeUpB, '', { plcName: 'PLC_2' });
      assert(Array.isArray(bOut.warnings) && bOut.warnings.some((w) => w.includes('PLC_2')));
      const connRes = parseRes(await ch.handleConnect({ version: '20', plc_name: 'PLC_2' }));
      assert.strictEqual(activeName, 'b');
      assert(Array.isArray(connRes.notes) && connRes.notes.some((w) => w.includes('PLC_2')));
      return 'doctor & connectB warnings ok';
    });

    /* ------------------------------------------------------------ */
    /* 5. lib/blocks.js: xml 子组定位 + 相对 source_path 拦截          */
    /* ------------------------------------------------------------ */
    await runTest('blocks.js d_read_block(xml) 解析子组 & d_write_block 拒绝相对 source_path', async () => {
      const rt = path.join(workDir, 'blocks-unit');
      const outbox = path.join(rt, 'outbox');
      const inbox = path.join(rt, 'inbox');
      const calls = [];
      const mockB = {
        name: 'b',
        ready: true,
        hasTool: () => true,
        callTool: async (tool, a) => {
          calls.push({ tool, a });
          if (tool === 'GetBlocksWithHierarchy') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    root: {
                      blocks: [],
                      groups: [
                        {
                          name: '工位A',
                          blocks: [],
                          groups: [{ name: '子组1', blocks: [{ name: 'FB_Sub' }] }],
                        },
                        { name: '工位B', blocks: [{ name: 'FB_Dup' }] },
                        { name: '工位C', blocks: [{ name: 'FB_Dup' }] },
                      ],
                    },
                  }),
                },
              ],
            };
          }
          if (tool === 'ExportBlock') {
            fs.mkdirSync(a.exportPath, { recursive: true });
            fs.writeFileSync(path.join(a.exportPath, 'FB_Sub.xml'), '\uFEFF<Document><!-- 测试 --></Document>', 'utf8');
            return { content: [{ type: 'text', text: '{"ok":true}' }] };
          }
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
      };
      const bh = createBlockHandlers({
        getActive: () => 'b',
        upstreams: new Map([['b', mockB]]),
        ensureUpstream: async () => mockB,
        callAnyTool: (u, t, a) => u.callTool(t, a),
        ensureLockOwnership: () => {},
        audit: () => {},
        INBOX_DIR: inbox,
        OUTBOX_DIR: outbox,
        RUNTIME_DIR: rt,
      });

      const rbXml = await bh.handleReadBlock({ block: 'FB_Sub', format: 'xml' });
      assert(!rbXml.isError);
      const rbJson = parseRes({ result: rbXml });
      assert.strictEqual(rbJson.blockPath, '工位A/子组1/FB_Sub');
      const expCall = calls.find((c) => c.tool === 'ExportBlock');
      assert(expCall && expCall.a.blockPath === '工位A/子组1/FB_Sub');
      assert(rbJson.files.some((f) => f.name === 'FB_Sub.xml' && f.bytes > 0));

      const rbDup = await bh.handleReadBlock({ block: 'FB_Dup', format: 'xml' });
      assert.strictEqual(rbDup.isError, true);
      assert(/重名/.test(textOfRes(rbDup)));

      const relWrite = await bh.handleWriteBlock({
        block: 'FB_Rel',
        format: 'scl',
        source_path: 'relative/FB_Rel.scl',
      });
      assert.strictEqual(relWrite.isError, true);
      assert(/绝对路径/.test(textOfRes(relWrite)));
      return rbJson.blockPath;
    });

    /* ------------------------------------------------------------ */
    /* 6. Gateway 子进程端到端 Mock 协议验证（零 TiaMcpServer.exe）     */
    /* ------------------------------------------------------------ */
    const mockHttpA = await createMockHttpA();
    const mockBPath = path.join(workDir, 'mock-b-e2e.js');
    fs.writeFileSync(mockBPath, buildMockBScriptSource(), 'utf8');

    const cfgPath = path.join(workDir, 'mock-d.config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        defaultVersion: '20',
        upstreams: {
          a: { label: 'Mock A', kind: 'http', url: mockHttpA.url, adoptExternal: true },
          b: {
            label: 'Mock B',
            kind: 'stdio',
            byVersion: { '20': { command: NODE, args: [mockBPath], version: '20' } },
          },
          c: { label: 'Mock C', kind: 'stdio', installed: false, command: 'NUL', args: [] },
          w: { label: 'Mock W', kind: 'stdio', installed: false, command: 'NUL', args: [] },
        },
      }),
      'utf8'
    );

    const cfgMissingB = path.join(workDir, 'mock-d-missing-b.config.json');
    fs.writeFileSync(
      cfgMissingB,
      JSON.stringify({
        defaultVersion: '20',
        upstreams: {
          b: {
            label: 'Missing B',
            kind: 'stdio',
            byVersion: { '20': { command: path.join(workDir, 'does-not-exist.exe'), args: [], version: '20' } },
          },
        },
      }),
      'utf8'
    );

    await runTest('Gateway RPC: d_list_tools 锁预检快失败、确保失败不崩溃、且保留 smoke-test 契约与元数据', async () => {
      const rt = path.join(workDir, 'e2e-listtools');
      const logHolder = path.join(workDir, 'b-holder.jsonl');
      const logIntruder = path.join(workDir, 'b-intruder.jsonl');

      const c1 = makeGatewayClient('holder', { D_RUNTIME_DIR: rt, D_GATEWAY_CONFIG: cfgPath, MOCK_LOG: logHolder });
      await c1.init();

      // 6a. 未加锁时 d_list_tools(b) 正常返回 smoke-test.js:801 所需字段 + 只读元数据
      const ltOk = await c1.call('d_list_tools', { server: 'b', filter: 'Compile', limit: 5 });
      assert(!(ltOk.result && ltOk.result.isError));
      const ltJson = parseRes(ltOk);
      assert(ltJson && ltJson.totalMatched > 0 && !!ltJson.fullRoster);
      assert.strictEqual(ltJson.active, false);
      assert.strictEqual(ltJson.started, true);
      assert.strictEqual(ltJson.external, false);

      // 6b. holder 抢锁后，第二个网关实例调用 d_list_tools 必须预检快失败，且不得拉起 mock-b
      const conn1 = await c1.call('d_connect', { version: '20' });
      assert(!(conn1.result && conn1.result.isError));

      const c2 = makeGatewayClient('intruder', { D_RUNTIME_DIR: rt, D_GATEWAY_CONFIG: cfgPath, MOCK_LOG: logIntruder });
      await c2.init();
      const ltBlocked = await c2.call('d_list_tools', { server: 'b' });
      assert.strictEqual(ltBlocked.result && ltBlocked.result.isError, true);
      assert(/另一个网关实例|占用 TIA/.test(textOfRes(ltBlocked)));
      assert.strictEqual(fs.existsSync(logIntruder), false, 'd_list_tools must not spawn upstream when lock conflicts');

      await c2.close();
      await c1.close();

      // 6c. ensureUpstream 失败时 d_list_tools 返回干净的 isError
      const rtMiss = path.join(workDir, 'e2e-miss');
      const cMiss = makeGatewayClient('miss', { D_RUNTIME_DIR: rtMiss, D_GATEWAY_CONFIG: cfgMissingB });
      await cMiss.init();
      const ltMiss = await cMiss.call('d_list_tools', { server: 'b' });
      assert.strictEqual(ltMiss.result && ltMiss.result.isError, true);
      assert(/列出 b 工具失败/.test(textOfRes(ltMiss)));
      await cMiss.close();
      return 'list_tools precheck & metadata verified';
    });

    await runTest('Gateway RPC: d_finish 在 offline/compile/save 失败时均返回 isError:true 且 parse().finished===false', async () => {
      const rt = path.join(workDir, 'e2e-finish');
      const ctlPath = path.join(workDir, 'finish-ctl.json');
      const logPath = path.join(workDir, 'finish-calls.jsonl');
      const setCtl = (obj) => fs.writeFileSync(ctlPath, JSON.stringify(obj), 'utf8');

      setCtl({});
      const gw = makeGatewayClient('finish', {
        D_RUNTIME_DIR: rt,
        D_GATEWAY_CONFIG: cfgPath,
        MOCK_CTL: ctlPath,
        MOCK_LOG: logPath,
      });
      await gw.init();
      await gw.call('d_connect', { version: '20' });

      // 1) offline fail
      setCtl({ mode: 'offline-fail' });
      const offFail = await gw.call('d_finish', {});
      const offParsed = parseRes(offFail);
      assert.strictEqual(offFail.result && offFail.result.isError, true);
      assert(offParsed && offParsed.finished === false && offParsed.steps[0].step === 'offline' && offParsed.steps[0].ok === false);

      // 2) compile fail
      setCtl({ compileResult: { State: 'Error', ErrorCount: 1, Errors: [{ Path: 'FB1', Message: 'bad syntax' }] } });
      const cmpFail = await gw.call('d_finish', {});
      const cmpParsed = parseRes(cmpFail);
      assert.strictEqual(cmpFail.result && cmpFail.result.isError, true);
      assert(cmpParsed && cmpParsed.finished === false);
      assert(cmpParsed.steps.some((s) => s.step === 'compile' && s.ok === false));
      assert(cmpParsed.steps.some((s) => s.step === 'save' && s.ok === false));

      // 3) save fail
      setCtl({ failTools: { SaveProject: 'disk full' } });
      const saveFail = await gw.call('d_finish', {});
      const saveParsed = parseRes(saveFail);
      assert.strictEqual(saveFail.result && saveFail.result.isError, true);
      assert(saveParsed && saveParsed.finished === false);
      assert(saveParsed.steps.some((s) => s.step === 'save' && s.ok === false));

      // 4) success
      setCtl({});
      const okFin = await gw.call('d_finish', {});
      const okParsed = parseRes(okFin);
      assert(!(okFin.result && okFin.result.isError));
      assert.strictEqual(okParsed.finished, true);

      // 验证 shutdown() 优雅断开 Disconnect 并清锁
      const closeRes = await gw.close();
      assert.strictEqual(closeRes.code, 0);
      assert.strictEqual(fs.existsSync(path.join(rt, 'active.lock')), false, 'active.lock must be removed on shutdown');
      const recorded = fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert(recorded.some((e) => e.event === 'tool' && e.name === 'Disconnect'), 'shutdown must call deactivate(Disconnect)');
      return 'offline/compile/save fail + clean shutdown verified';
    });

    await runTest('Gateway RPC: d_read_block(xml) 子组解析 + d_write_block 相对路径拦截 + d_connect plc_name 警告', async () => {
      const rt = path.join(workDir, 'e2e-xml');
      const ctlPath = path.join(workDir, 'xml-ctl.json');
      fs.writeFileSync(
        ctlPath,
        JSON.stringify({
          hierarchy: {
            root: {
              blocks: [],
              groups: [{ name: '工位A', groups: [{ name: '子组1', blocks: [{ name: 'FB_Sub' }] }] }],
            },
          },
        }),
        'utf8'
      );
      const gw = makeGatewayClient('xml-e2e', { D_RUNTIME_DIR: rt, D_GATEWAY_CONFIG: cfgPath, MOCK_CTL: ctlPath });
      await gw.init();

      const conn = await gw.call('d_connect', { version: '20', plc_name: 'PLC_Line1' });
      assert(!(conn.result && conn.result.isError));
      const connJson = parseRes(conn);
      assert(connJson.notes.some((w) => w.includes('PLC_Line1')));
      assert(connJson.result.warnings.some((w) => w.includes('PLC_Line1')));

      const rb = await gw.call('d_read_block', { block: 'FB_Sub', format: 'xml' });
      assert(!(rb.result && rb.result.isError));
      const rbJson = parseRes(rb);
      assert.strictEqual(rbJson.blockPath, '工位A/子组1/FB_Sub');
      assert(rbJson.files.some((f) => f.name === 'FB_Sub.xml'));

      const relW = await gw.call('d_write_block', { block: 'FB_Rel', format: 'scl', source_path: 'FB_Rel.scl' });
      assert.strictEqual(relW.result && relW.result.isError, true);
      assert(/绝对路径/.test(textOfRes(relW)));

      await gw.close();
      return rbJson.blockPath;
    });

    /* ------------------------------------------------------------ */
    await runTest('blocks.js content_hash & expected_hash 乐观并发锁校验与 written_hash 回传', async () => {
      const rt = path.join(workDir, 'blocks-hash');
      const outbox = path.join(rt, 'outbox');
      const inbox = path.join(rt, 'inbox');
      let liveXml = '<Document><!-- v1 --></Document>';
      const mockB = {
        name: 'b',
        ready: true,
        hasTool: () => true,
        callTool: async (tool, a) => {
          if (tool === 'GetBlocksWithHierarchy') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ root: { blocks: [{ name: 'FB_Lock' }], groups: [] } }),
                },
              ],
            };
          }
          if (tool === 'ExportBlock') {
            fs.mkdirSync(a.exportPath, { recursive: true });
            fs.writeFileSync(path.join(a.exportPath, 'FB_Lock.xml'), '\uFEFF' + liveXml, 'utf8');
            return { content: [{ type: 'text', text: '{"ok":true}' }] };
          }
          if (tool === 'ImportBlock') {
            liveXml = fs.readFileSync(a.importPath, 'utf8').replace(/^\uFEFF/, '');
            return { content: [{ type: 'text', text: '{"ok":true}' }] };
          }
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
      };
      const bh = createBlockHandlers({
        getActive: () => 'b',
        upstreams: new Map([['b', mockB]]),
        ensureUpstream: async () => mockB,
        callAnyTool: (u, t, a) => u.callTool(t, a),
        ensureLockOwnership: () => {},
        audit: () => {},
        INBOX_DIR: inbox,
        OUTBOX_DIR: outbox,
        RUNTIME_DIR: rt,
      });

      const rb = await bh.handleReadBlock({ block: 'FB_Lock', format: 'xml' });
      assert(!rb.isError);
      const rbJson = parseRes({ result: rb });
      assert(/^xml:[a-f0-9]{64}$/.test(rbJson.content_hash), `bad content_hash: ${rbJson.content_hash}`);

      // 错误 hash 必须以 state_changed 阻断
      const staleW = await bh.handleWriteBlock({
        block: 'FB_Lock',
        format: 'xml',
        content: '<Document><!-- v2 --></Document>',
        expected_hash: 'xml:' + '0'.repeat(64),
        confirm: true,
      });
      assert.strictEqual(staleW.isError, true);
      const staleJson = parseRes({ result: staleW });
      assert.strictEqual(staleJson.reason, 'state_changed');
      assert.strictEqual(staleJson.actual_hash, rbJson.content_hash);

      // absent 对已存在块也应失败
      const absentW = await bh.handleWriteBlock({
        block: 'FB_Lock',
        format: 'xml',
        content: '<Document><!-- v2 --></Document>',
        expected_hash: 'absent',
        confirm: false,
      });
      assert.strictEqual(absentW.isError, true);
      assert.strictEqual(parseRes({ result: absentW }).reason, 'state_changed');

      // 正确 hash 放行并回传新的 written_hash，可用于下一次链式 CAS
      const okW = await bh.handleWriteBlock({
        block: 'FB_Lock',
        format: 'xml',
        content: '<Document><!-- v2 --></Document>',
        expected_hash: rbJson.content_hash,
        confirm: true,
      });
      assert(!okW.isError, `expected success, got: ${textOfRes(okW)}`);
      const okWJson = parseRes({ result: okW });
      assert.strictEqual(okWJson.executed, true);
      assert(/^xml:[a-f0-9]{64}$/.test(okWJson.written_hash));
      assert.notStrictEqual(okWJson.written_hash, rbJson.content_hash);

      // 旧 hash 再写必败，新 written_hash 可继续写 v3
      const replayOld = await bh.handleWriteBlock({
        block: 'FB_Lock',
        format: 'xml',
        content: '<Document><!-- v3 --></Document>',
        expected_hash: rbJson.content_hash,
        confirm: true,
      });
      assert.strictEqual(replayOld.isError, true);
      const okW2 = await bh.handleWriteBlock({
        block: 'FB_Lock',
        format: 'xml',
        content: '<Document><!-- v3 --></Document>',
        expected_hash: okWJson.written_hash,
        confirm: true,
      });
      assert(!okW2.isError);
      return okWJson.written_hash;
    });

    /* ------------------------------------------------------------ */
    await runTest('diag.js & Gateway RPC: d_diag 在线/PLC Web API/审计日志三合一诊断', async () => {
      const rt = path.join(workDir, 'diag-rt');
      fs.mkdirSync(rt, { recursive: true });
      const logPath = path.join(rt, 'd.log');
      fs.writeFileSync(
        logPath,
        [
          JSON.stringify({ ts: '2026-01-01T00:00:00Z', event: 'connect', server: 'b', ok: true }),
          JSON.stringify({ ts: '2026-01-01T00:00:01Z', event: 'write', tool: 'Compile', ok: false, error: 'syntax' }),
          JSON.stringify({ ts: '2026-01-01T00:00:02Z', event: 'finish', ok: true }),
        ].join('\n') + '\n',
        'utf8'
      );

      const rpcCalls = [];
      const mockRpc = async ({ body, token }) => {
        rpcCalls.push({ method: body.method, token, params: body.params });
        if (body.method === 'Api.Login') {
          return { status: 200, json: { jsonrpc: '2.0', id: body.id, result: { token: 'tok-xyz' } }, text: '' };
        }
        if (body.method === 'Plc.ReadOperatingMode') {
          return { status: 200, json: { jsonrpc: '2.0', id: body.id, result: 'run' }, text: '' };
        }
        if (body.method === 'DiagnosticBuffer.Browse') {
          return {
            status: 200,
            json: { jsonrpc: '2.0', id: body.id, result: { entries: [{ short_text: 'CPU RUN' }] } },
            text: '',
          };
        }
        if (body.method === 'Api.Logout') {
          return { status: 200, json: { jsonrpc: '2.0', id: body.id, result: true }, text: '' };
        }
        return { status: 404, json: null, text: '' };
      };

      const diagFn = g.createDiagHandler({
        getActive: () => null,
        ensureUpstream: async () => null,
        callAnyTool: async () => null,
        precheckLock: () => {},
        readPendingRecovery: () => ({ block: 'FB_Broken', phase: 'compiled' }),
        LOG_PATH: logPath,
        audit: () => {},
        rpcCall: mockRpc,
      });

      const dRes = await diagFn({
        mode: 'all',
        plc_ip: '192.168.0.10',
        username: 'admin',
        password: 'secret-value',
        audit_event: 'write',
      });
      assert(!dRes.isError);
      const dJson = parseRes({ result: dRes });
      assert.strictEqual(dJson.online.skipped, true);
      assert.strictEqual(dJson.plcWeb.authenticated, true);
      assert.strictEqual(dJson.plcWeb.operatingMode, 'run');
      assert.strictEqual(dJson.plcWeb.diagnosticBuffer.entries[0].short_text, 'CPU RUN');
      assert.strictEqual(dJson.audit.hasPendingRecovery, true);
      assert.strictEqual(dJson.audit.entries.length, 1);
      assert.strictEqual(dJson.audit.recentErrors, 1);
      // 密码绝不能出现在输出里
      assert(!JSON.stringify(dJson).includes('secret-value'));
      assert.deepStrictEqual(
        rpcCalls.map((c) => c.method),
        ['Api.Login', 'Plc.ReadOperatingMode', 'DiagnosticBuffer.Browse', 'Api.Logout']
      );

      // Gateway RPC d_diag 未连接时只查本地审计也能工作
      const diagCtlPath = path.join(rt, 'mock-ctl.json');
      fs.writeFileSync(diagCtlPath, JSON.stringify({}), 'utf8');
      const gw = makeGatewayClient('diag-e2e', { D_RUNTIME_DIR: rt, D_GATEWAY_CONFIG: cfgPath, MOCK_CTL: diagCtlPath });
      await gw.init();
      const rpcDiag = await gw.call('d_diag', { mode: 'audit', audit_limit: 2 });
      assert(!(rpcDiag.result && rpcDiag.result.isError));
      const rpcDiagJson = parseRes(rpcDiag);
      assert.strictEqual(rpcDiagJson.audit.totalLines, 3);
      assert.strictEqual(rpcDiagJson.audit.entries.length, 2);
      await gw.close();
      return rpcDiagJson.audit.totalLines;
    });

    /* ------------------------------------------------------------ */
    /* 7. 新增能力专项单测（user_actions / lad_builder / connect / diag / gateway） */
    /* ------------------------------------------------------------ */
    await runTest('user_actions.js 11 类人工场景匹配、无匹配零污染与 enrichFailureResult', () => {
      const cases = [
        ['Changing to online mode failed: The device is not trusted.', 'trust_plc_certificate'],
        ['Please enter password for confidential PLC configuration data.', 'enter_plc_secret_password'],
        ['PC interface "WLAN" was not found.', 'select_pc_interface'],
        ['Target interface "1 X1" not found.', 'select_target_interface'],
        ['Operation not permitted in online mode.', 'already_online'],
        ['下载到模块失败，连接到模块超时。', 'check_download_connection'],
        ['TIA 当前没有打开工程。', 'open_project'],
        ['Please acknowledge the security dialog for Openness authorization.', 'confirm_openness_authorization'],
        ['System.Reflection.TargetInvocationException: 发生调用异常', 'tia_busy_retry'],
        ['System.IO.FileLoadException: HRESULT 0x80131515 (Low Mandatory Level)', 'low_integrity_load_failed'],
        ['SetAttribute IPAddress failed with rc=20 for IP change', 'ip_immutable_existing_device'],
      ];
      for (const [msg, expectedCode] of cases) {
        const hit = g.explainMessage(msg);
        assert(hit && hit.code === expectedCode, `expected ${expectedCode} for "${msg}", got ${hit && hit.code}`);
        assert(Array.isArray(hit.steps) && hit.steps.length >= 2);
      }

      // 未命中时零污染
      assert.strictEqual(g.explainMessage('ordinary syntax error on line 3'), null);
      const plainFail = g.fail('ordinary error');
      assert.strictEqual(plainFail.isError, true);
      assert.strictEqual(plainFail.content[0].text, 'ordinary error');
      const extraFail = g.fail('ordinary error', { finished: false });
      assert.deepStrictEqual(parseRes({ result: extraFail }), { finished: false });

      // 命中时 fail() 自动附着 user_action
      const certFail = g.fail('Online failed', { upstream: 'The device is not trusted.' });
      const certParsed = parseRes({ result: certFail });
      assert.strictEqual(certParsed.needs_user_action, true);
      assert.strictEqual(certParsed.user_action.code, 'trust_plc_certificate');
      assert(typeof certParsed.user_message === 'string' && certParsed.user_message.includes('证书'));

      // enrichFailureResult 对 JSON 与纯文本均生效
      const jsonEnriched = g.enrichFailureResult(
        { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'Not permitted in online mode' }) }] },
        { textOf: g.textOf, isToolFailure: g.isToolFailure, parseLoose: g.parseLoose }
      );
      assert.strictEqual(parseRes({ result: jsonEnriched }).user_action.code, 'already_online');

      const txtEnriched = g.enrichFailureResult(
        { isError: true, content: [{ type: 'text', text: 'System.Reflection.TargetInvocationException' }] },
        { textOf: g.textOf, isToolFailure: g.isToolFailure, parseLoose: g.parseLoose }
      );
      assert.strictEqual(parseRes({ result: txtEnriched }).user_action.code, 'tia_busy_retry');
      return `${cases.length} rules verified`;
    });

    await runTest('lad_builder.js lad-spec 编译、防自反馈/% 地址拦截、.s7dcl 守卫与 B 侧落盘', async () => {
      const rendered = g.renderLadBlock({
        name: 'FB_Conveyor_1',
        kind: 'FB',
        interface: {
          input: { Start: 'Bool', Stop: 'Bool', Val: 'Int' },
          output: { Run: 'Bool', OutVal: 'Int' },
          static: { Latch: 'Bool', EdgeMem: 'Bool' },
        },
        networks: [
          {
            rungs: [
              {
                steps: [
                  { contact: '#Start' },
                  { wire: 'w1' },
                  { nc_contact: '#Stop' },
                  { set_coil: '#Latch' },
                  { coil: '#Run' },
                ],
              },
              {
                start: 'powerrail',
                steps: [{ contact: '#Latch' }, { p_box: '#EdgeMem' }],
                end: 'w1',
              },
            ],
          },
          {
            rungs: [
              {
                steps: [
                  { compare: { operator: '>', left: '#Val', right: 'Int#10', data_type: 'Int' } },
                  { move: { in: '#Val', out: '#OutVal' } },
                ],
              },
            ],
          },
        ],
      });
      assert.strictEqual(rendered.resContent, '<root />');
      assert(rendered.s7dcl.includes('FUNCTION_BLOCK "FB_Conveyor_1"'));
      assert(rendered.s7dcl.includes('{ S7_Language := "LAD" }'));
      assert(rendered.s7dcl.includes('S_Coil( #Latch )'));
      assert(rendered.s7dcl.includes('PBox( #EdgeMem )'));
      assert(rendered.s7dcl.includes('END_RUNG wire#w1'));
      assert.strictEqual(g.validateS7dclSource(rendered.s7dcl).ok, true);

      // 拦截自反馈支路与 % 绝对地址
      assert.throws(
        () =>
          g.renderLadBlock({
            name: 'FB_Loop',
            kind: 'FB',
            networks: [{ rungs: [{ steps: [{ wire: 'w1' }, { coil: '#Q' }] }, { start: 'w1', end: 'w1', steps: [{ contact: '#I' }] }] }],
          }),
        /自反馈/
      );
      assert.throws(
        () =>
          g.renderLadBlock({
            name: 'FC_Abs',
            kind: 'FC',
            networks: [{ rungs: [{ steps: [{ contact: '%M0.0' }, { coil: '"Out"' }] }] }],
          }),
        /绝对地址/
      );
      assert.throws(() => g.renderLadBlock({ name: 'FC_Bad', kind: 'FC', interface: { static: { S: 'Bool' } }, networks: [{ rungs: [{ steps: [{ contact: '#A' }] }] }] }), /static/);
      assert.throws(() => g.renderLadBlock({ name: 'OB_Bad', kind: 'OB', interface: { output: { O: 'Bool' } }, networks: [{ rungs: [{ steps: [{ contact: '#A' }] }] }] }), /OB/);

      // validateS7dclSource 四类规则 + 注释不误报 + 极简无 NETWORK 桩放行
      assert.strictEqual(g.validateS7dclSource('FUNCTION_BLOCK "FB_Stub"\nBEGIN\nEND_FUNCTION_BLOCK').ok, true);
      assert.strictEqual(
        g.validateS7dclSource(
          '{ S7_Optimized := "TRUE"; }\nFUNCTION "FC_Cmt" : Void\n{ S7_Language := "LAD" }\nNETWORK\nRUNG wire#powerrail\n// %M0.0 in comment\nContact("Start")\nCoil("Run")\nEND_RUNG\nEND_NETWORK\nEND_FUNCTION\n'
        ).ok,
        true
      );
      assert.strictEqual(
        g.validateS7dclSource('{ S7_NetworkTitle := "中文标题" }\nNETWORK\nRUNG wire#powerrail\nContact("A")\nEND_RUNG\nEND_NETWORK').ok,
        false
      );
      assert.strictEqual(
        g.validateS7dclSource('FUNCTION "FC_NoLang" : Void\nNETWORK\nRUNG wire#powerrail\nContact("A")\nEND_RUNG\nEND_NETWORK\nEND_FUNCTION').ok,
        false
      );
      assert.strictEqual(
        g.validateS7dclSource('FUNCTION "FC_Loop" : Void\n{ S7_Language := "LAD" }\nNETWORK\nRUNG wire#w1\nContact("A")\nEND_RUNG wire#w1\nEND_NETWORK\nEND_FUNCTION').ok,
        false
      );
      assert.strictEqual(
        g.validateS7dclSource('FUNCTION "FC_Abs" : Void\n{ S7_Language := "LAD" }\nNETWORK\nRUNG wire#powerrail\nContact("%M0.0")\nEND_RUNG\nEND_NETWORK\nEND_FUNCTION').ok,
        false
      );

      // B 侧 d_write_block(format='lad-spec') 干跑与实写
      const rt = path.join(workDir, 'blocks-lad-spec');
      const called = [];
      const mockB = {
        name: 'b',
        ready: true,
        hasTool: (t) => t === 'ImportFromDocuments',
        callTool: async (t, a) => {
          called.push({ t, a });
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
      };
      const bh = createBlockHandlers({
        getActive: () => 'b',
        upstreams: new Map([['b', mockB]]),
        ensureUpstream: async () => mockB,
        callAnyTool: (u, t, a) => u.callTool(t, a),
        ensureLockOwnership: () => {},
        audit: () => {},
        INBOX_DIR: path.join(rt, 'inbox'),
        OUTBOX_DIR: path.join(rt, 'outbox'),
        RUNTIME_DIR: rt,
      });
      const specStr = JSON.stringify({
        kind: 'FC',
        networks: [{ rungs: [{ steps: [{ contact: '"启动"' }, { coil: '"运行"' }] }] }],
      });
      const dryRes = parseRes(await bh.handleWriteBlock({ block: 'FC_Start', format: 'lad-spec', content: specStr }));
      assert.strictEqual(dryRes.plan[0].tool, 'ImportFromDocuments');
      assert(dryRes.prepared && dryRes.prepared.bom === true && dryRes.resFile && dryRes.resFile.bom === true);
      assert.strictEqual(fs.readFileSync(dryRes.resFile.path, 'utf8').replace(/^\uFEFF/, ''), '<root />');
      assert.strictEqual(called.length, 0);

      const execRes = parseRes(await bh.handleWriteBlock({ block: 'FC_Start', format: 'lad-spec', content: specStr, confirm: true }));
      assert.strictEqual(execRes.executed, true);
      assert.strictEqual(called[0].t, 'ImportFromDocuments');
      return 'lad_builder & B lad-spec ok';
    });

    await runTest('connect.js TargetInvocationException 重试/不误回退 & checkIntegrityAndAssemblies 检出 Low/缺 DLL', async () => {
      const rt = path.join(workDir, 'connect-retry');
      const lm = createLockManager({ runtimeDir: rt });
      let bTries = 0;
      let aCalls = 0;
      const fakeA = {
        name: 'a',
        url: 'http://127.0.0.1:8000/mcp',
        cfg: { kind: 'http', url: 'http://127.0.0.1:8000/mcp', spawn: { command: NODE } },
        ready: true,
        isManagedRunning: () => false,
        stop: () => {},
        callTool: async () => {
          aCalls++;
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
      };
      const fakeB = {
        name: 'b',
        cfg: { kind: 'stdio', byVersion: { '20': { command: NODE } } },
        ready: true,
        isManagedRunning: () => true,
        stop: () => {},
        resolveLaunchFor: () => ({ command: NODE }),
        callTool: async (tool) => {
          if (tool === 'Connect') {
            bTries++;
            if (bTries <= 2) throw new Error('System.Reflection.TargetInvocationException: TIA busy');
            return { content: [{ type: 'text', text: '{"ok":true}' }] };
          }
          if (tool === 'GetProject') return { content: [{ type: 'text', text: '{"items":[{"name":"P1"}]}' }] };
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
      };
      const upMap = new Map([
        ['a', fakeA],
        ['b', fakeB],
      ]);
      const ch = createConnectHandlers({
        upstreams: upMap,
        ensureUpstream: async (n) => upMap.get(n),
        setActive: async (n) => ({ up: upMap.get(n), notes: [] }),
        deactivate: async () => null,
        clearActive: () => {},
        readLock: lm.readLock,
        lockIsStale: lm.lockIsStale,
        precheckLock: lm.precheckLock,
        releaseLock: lm.releaseLock,
        connectRetryAttempts: 3,
        connectRetryDelayMs: 10,
        probeLocalTia: async () => ({
          ok: true,
          installed: [{ major: 20, version: 'V20', publicApi: [] }],
          installedMajors: [20],
          excludedEntries: [],
          portals: [],
          opennessGroup: { ok: true, detail: 'ok' },
          bVariants: { '20': { path: NODE, exists: true } },
        }),
      });

      // 1) 前两次 TargetInvocationException，第三次成功
      const okConn = parseRes(await ch.handleConnect({ version: '20' }));
      assert.strictEqual(okConn.routedTo, 'b');
      assert.strictEqual(bTries, 3);
      assert.strictEqual(okConn.result.connectAttempts, 3);

      // 2) 连续 3 次 TargetInvocationException：不误回退 A，且返回 tia_busy_retry 指引
      bTries = 0;
      fakeB.callTool = async (tool) => {
        if (tool === 'Connect') {
          bTries++;
          throw new Error('System.Reflection.TargetInvocationException: dialog open');
        }
        return { content: [{ type: 'text', text: '{}' }] };
      };
      const busyConn = await ch.handleConnect({ version: '20' });
      assert.strictEqual(busyConn.isError, true);
      const busyJson = parseRes({ result: busyConn });
      assert.strictEqual(bTries, 3);
      assert.strictEqual(aCalls, 0, 'TargetInvocationException must not fallback to A');
      assert.strictEqual(busyJson.needs_user_action, true);
      assert.strictEqual(busyJson.user_action.code, 'tia_busy_retry');
      assert(busyJson.error.includes('10–30 秒'));

      // 3) checkIntegrityAndAssemblies 检出 Low Mandatory Level 与缺失 Openness DLL
      const secLow = await g.checkIntegrityAndAssemblies(
        upMap,
        { installed: [{ major: 20, version: 'V20', path: 'C:\\TIA\\Portal V20' }] },
        {
          platform: 'win32',
          _existsSync: (p) => p === NODE,
          _runCmd: async () => ({ ok: true, stdout: 'Mandatory Label\\Low Mandatory Level', stderr: '' }),
        }
      );
      assert.strictEqual(secLow.integrityCheck.ok, false);
      assert.strictEqual(secLow.assembliesCheck.ok, false);
      assert(secLow.fixes.some((f) => f.includes('/setintegritylevel "(OI)(CI)Medium"')));
      return 'retry=3, no-fallback, low-integrity & dll checks ok';
    });

    await runTest('diag.js readAuditTail 汇总 usageSummary + gateway.js buildTools/d_download密码/archive去后缀', async () => {
      const rt = path.join(workDir, 'diag-usage');
      fs.mkdirSync(rt, { recursive: true });
      const logPath = path.join(rt, 'd.log');
      const todayIso = new Date().toISOString().slice(0, 10);
      fs.writeFileSync(
        logPath,
        [
          JSON.stringify({ ts: `${todayIso}T01:00:00Z`, event: 'call', tool: 'Compile', ok: true }),
          JSON.stringify({ ts: `${todayIso}T01:05:00Z`, event: 'call', tool: 'Compile', ok: false, error: 'err' }),
          JSON.stringify({ ts: '2026-01-01T00:00:00Z', event: 'connect', ok: true }),
        ].join('\n') + '\n',
        'utf8'
      );
      const tail = g.readAuditTail(logPath, { limit: 10 });
      assert.strictEqual(tail.usageSummary.todayCount, 2);
      assert.strictEqual(tail.usageSummary.totalCount, 3);
      assert.strictEqual(tail.usageSummary.errorCount, 1);
      assert.strictEqual(tail.usageSummary.byTool.Compile.count, 2);
      assert.strictEqual(tail.usageSummary.byTool.Compile.errors, 1);

      const prefTools = g.buildTools({ preferences: { preferredLanguage: 'LAD', preferredBlock: 'FB_FC' } });
      assert.strictEqual(prefTools.length, 17);
      assert(prefTools.find((t) => t.name === 'd_write_block').description.includes('【配置偏好】'));
      assert(prefTools.find((t) => t.name === 'd_connect').description.includes('默认语言=LAD'));

      // Gateway RPC: d_download 透传 password 且审计日志无明文密码 + d_call a.archive_project 剥离 .zap20
      const rpcRt = path.join(workDir, 'gw-extra-rpc');
      const bLog = path.join(workDir, 'gw-extra-b.jsonl');
      const gw = makeGatewayClient('extra-rpc', { D_RUNTIME_DIR: rpcRt, D_GATEWAY_CONFIG: cfgPath, MOCK_LOG: bLog });
      await gw.init();
      await gw.call('d_connect', { version: '20' });
      const dlRes = await gw.call('d_download', {
        pc_interface_name: 'PLCSIM',
        target_interface: '192.168.0.1',
        password: 'SuperSecretPwd!1',
        confirm: true,
      });
      assert(!(dlRes.result && dlRes.result.isError));
      const bCalls = fs
        .readFileSync(bLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const dlCall = bCalls.find((e) => e.name === 'DownloadToPlc');
      assert(dlCall && dlCall.args.password === 'SuperSecretPwd!1');
      const auditText = fs.existsSync(path.join(rpcRt, 'd.log')) ? fs.readFileSync(path.join(rpcRt, 'd.log'), 'utf8') : '';
      assert(!auditText.includes('SuperSecretPwd!1'), 'd.log must never store plaintext password');

      const archRes = await gw.call('d_call', { server: 'a', tool: 'archive_project', arguments: { archive_name: 'line1.zap20' } });
      assert(!(archRes.result && archRes.result.isError));
      const archBody = parseRes(archRes);
      assert.strictEqual(archBody.args.archive_name, 'line1');
      await gw.close();
      return 'usageSummary + prefTools + password + zap-strip ok';
    });

    await runTest('safety.js 单元测试: 只读分级/绑定预设/OUTCOME_UNKNOWN/危险路径/落盘校验', () => {
      assert.strictEqual(g.isReadOnlyMode({}, {}, ['node', 'gateway.js', '--read-only']), true);
      assert.strictEqual(g.isReadOnlyMode({}, { D_READ_ONLY: '1' }, []), true);
      assert.strictEqual(g.isReadOnlyMode({ readOnly: true }, {}, []), true);
      assert.strictEqual(g.isReadOnlyMode({}, {}, []), false);

      // 只读与变更工具边界
      assert.strictEqual(g.isMutatingUpstreamTool('GetOnlineState'), false);
      assert.strictEqual(g.isMutatingUpstreamTool('CheckDownloadReadiness'), false);
      assert.strictEqual(g.isMutatingUpstreamTool('DescribeBlockLogic'), false);
      assert.strictEqual(g.isMutatingUpstreamTool('ExportBlock'), false);
      assert.strictEqual(g.isMutatingUpstreamTool('FindTools'), false);
      assert.strictEqual(g.isMutatingUpstreamTool('Doctor', { fix: false }), false);
      assert.strictEqual(g.isMutatingUpstreamTool('Doctor', {}), true);
      assert.strictEqual(g.isMutatingUpstreamTool('DeletePlcBlock', { dryRun: true }), false);
      assert.strictEqual(g.isMutatingUpstreamTool('DeletePlcBlock', { dryRun: false }), true);
      assert.strictEqual(g.isMutatingUpstreamTool('SaveProject'), true);
      assert.strictEqual(g.isMutatingUpstreamTool('DownloadToPlc'), true);
      assert.strictEqual(g.isMutatingUpstreamTool('CallTool', { name: 'SaveProject', argumentsJson: '{}' }), true);
      assert.strictEqual(g.isMutatingUpstreamTool('CallTool', { name: 'GetProjectTree', argumentsJson: '{}' }), false);
      assert.strictEqual(g.isMutatingUpstreamTool('UnknownCustomTool'), true);

      // 绑定预设注入与冲突拦截
      const presets = g.normalizePresets({ presets: { project_file_path: 'D:\\Proj\\A.ap20', plc: 'PLC_1' } });
      const okPreset = g.applyBindingPresets('d_connect', { version: '20' }, presets);
      assert.strictEqual(okPreset.ok, true);
      assert.strictEqual(okPreset.args.project_file_path, 'D:\\Proj\\A.ap20');
      assert.strictEqual(okPreset.args.plc_name, 'PLC_1');
      const badPreset = g.applyBindingPresets('d_connect', { project_file_path: 'D:\\Other\\B.ap20' }, presets);
      assert.strictEqual(badPreset.ok, false);
      assert.strictEqual(badPreset.preset_violation, true);

      // OUTCOME_UNKNOWN
      assert.strictEqual(g.isOutcomeUnknownError(new Error('b.SaveProject 超时 500ms')), true);
      assert.strictEqual(g.isOutcomeUnknownError('write EPIPE'), true);
      assert.strictEqual(g.isOutcomeUnknownError('Compile failed on syntax error'), false);

      // 危险导出路径校验
      for (const badP of ['C:\\', 'C:\\Windows\\System32\\out', 'C:\\Program Files\\TIA', 'D:\\TIA_Portal_v20\\Portal V20\\out', 'C:\\Temp\\..\\Windows\\x']) {
        const res = g.validateSafeOutputPath(badP, { platform: 'win32' });
        assert.strictEqual(res.ok, false, `must reject unsafe path: ${badP}`);
        assert.strictEqual(res.unsafe_path, true);
      }
      assert.strictEqual(g.validateSafeOutputPath('D:\\TIA_MCP\\outbox\\blk', { platform: 'win32' }).ok, true);

      // 落盘校验：空文件 & 残缺 XML 拦截；有效 XML & YAML/空占位 .s7res 放行
      const verDir = path.join(workDir, 'verify-files');
      fs.mkdirSync(verDir, { recursive: true });
      const bigXml = path.join(verDir, 'FB_Big.xml');
      fs.writeFileSync(bigXml, '\uFEFF<Document><SW.Blocks.FB>' + 'x'.repeat(120) + '</SW.Blocks.FB></Document>', 'utf8');
      assert.strictEqual(g.verifyExportedFiles([{ name: 'FB_Empty.xml', path: '', bytes: 0, content: '' }]).diskVerified, false);
      assert.strictEqual(g.verifyExportedFiles([{ name: 'FB_Bad.xml', path: '', bytes: 12, content: '<Document><Broken' }]).diskVerified, false);
      assert.strictEqual(
        g.verifyExportedFiles([
          { name: 'FB_Lad.s7dcl', path: '', bytes: 30, content: 'FUNCTION_BLOCK "FB_Lad"\nEND_FUNCTION_BLOCK' },
          { name: 'FB_Lad.s7res', path: '', bytes: 42, content: 'MultiLingualTexts:\n  - id: MLC_1\n    en-US: Title\n' },
          { name: 'FB_EmptyRes.s7res', path: '', bytes: 8, content: '<root />' },
          { name: 'FB_Big.xml', path: bigXml, bytes: 160, chars: 160, omitted: true, content: null },
        ]).diskVerified,
        true
      );
      return 'safety module verified';
    });

    await runTest('collectBlockFiles 超限整项省略(content=null) + computeFilesHash 返回 null + d_read_block 损坏XML拒收', async () => {
      const ovDir = path.join(workDir, 'oversize-dir');
      fs.mkdirSync(ovDir, { recursive: true });
      fs.writeFileSync(path.join(ovDir, 'FB_Huge.xml'), '<Document><Body>' + 'A'.repeat(200) + '</Body></Document>', 'utf8');
      const files = g.collectBlockFiles(ovDir, { maxItemChars: 80 });
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].omitted, true);
      assert.strictEqual(files[0].content, null);
      assert(files[0].chars > 200);
      assert.strictEqual(g.computeFilesHash(files, 'xml'), null);

      // d_read_block 碰到上游写出损坏 XML 时应报错拒收
      const { createBlockHandlers } = require('./lib/blocks');
      const bh = createBlockHandlers({
        getActive: () => 'b',
        upstreams: new Map([['b', { name: 'b', ready: true, hasTool: () => true }]]),
        ensureUpstream: async () => ({
          name: 'b',
          ready: true,
          hasTool: () => true,
          callTool: async (tool, a) => {
            if (tool === 'GetBlocksWithHierarchy') return g.ok({ root: { blocks: [{ name: 'FB_BadXml' }], groups: [] } });
            if (tool === 'ExportBlock') {
              fs.mkdirSync(a.exportPath, { recursive: true });
              fs.writeFileSync(path.join(a.exportPath, 'FB_BadXml.xml'), '<Document>TRUNCATED', 'utf8');
              return g.ok({ ok: true });
            }
            return g.ok({});
          },
        }),
        callAnyTool: async (up, t, a) => up.callTool(t, a),
        ensureLockOwnership: () => {},
        audit: () => {},
        INBOX_DIR: path.join(workDir, 'badxml-in'),
        OUTBOX_DIR: path.join(workDir, 'badxml-out'),
        RUNTIME_DIR: path.join(workDir, 'badxml-rt'),
      });
      const badRead = await bh.handleReadBlock({ block: 'FB_BadXml', format: 'xml' });
      assert.strictEqual(badRead.isError, true);
      const badJson = parseRes({ result: badRead });
      assert.strictEqual(badJson.diskVerification.diskVerified, false);
      assert(badJson.diskVerification.unparsableFiles.includes('FB_BadXml.xml'));
      return 'oversize omit & corrupt xml gate ok';
    });

    await runTest('diag.js queryPlcWebDiagnostics 支持 PlcProgram.Browse/Read 与 Alarms.Browse + Api.Logout', async () => {
      const rpcSeq = [];
      const webRes = await g.queryPlcWebDiagnostics({
        plcIp: '192.168.250.10',
        username: 'admin',
        password: 'pwd',
        browseVar: 'DB_Data',
        readVars: ['"DB_Data".Speed', '"DB_Data".Run'],
        includeAlarms: true,
        rpcCall: async ({ body }) => {
          rpcSeq.push(body.method);
          if (body.method === 'Api.Login') return { status: 200, json: { result: { token: 'tok-9' } } };
          if (body.method === 'Plc.ReadOperatingMode') return { status: 200, json: { result: 'run' } };
          if (body.method === 'DiagnosticBuffer.Browse') return { status: 200, json: { result: { entries: [] } } };
          if (body.method === 'PlcProgram.Browse') return { status: 200, json: { result: [{ name: 'Speed' }, { name: 'Run' }] } };
          if (body.method === 'PlcProgram.Read') return { status: 200, json: { result: body.params.var.includes('Speed') ? 1500 : true } };
          if (body.method === 'Alarms.Browse') return { status: 200, json: { result: { alarms: [{ id: 1 }] } } };
          if (body.method === 'Api.Logout') return { status: 200, json: { result: true } };
          throw new Error(`unexpected ${body.method}`);
        },
      });
      assert.strictEqual(webRes.authenticated, true);
      assert.strictEqual(webRes.programBrowse.length, 2);
      assert.deepStrictEqual(webRes.programValues, [
        { var: '"DB_Data".Speed', ok: true, value: 1500 },
        { var: '"DB_Data".Run', ok: true, value: true },
      ]);
      assert.strictEqual(webRes.alarms.alarms.length, 1);
      assert.deepStrictEqual(rpcSeq, [
        'Api.Login',
        'Plc.ReadOperatingMode',
        'DiagnosticBuffer.Browse',
        'PlcProgram.Browse',
        'PlcProgram.Read',
        'PlcProgram.Read',
        'Alarms.Browse',
        'Api.Logout',
      ]);
      return 'web api browse/read/alarms ok';
    });

    await runTest('Gateway RPC: D_READ_ONLY=1 隐藏写工具/拦截写调用与写透传/传播 --read-only 给 B', async () => {
      const roRt = path.join(workDir, 'gw-ro-rt');
      const roLog = path.join(workDir, 'gw-ro-b.jsonl');
      const roGw = makeGatewayClient('ro-e2e', {
        D_RUNTIME_DIR: roRt,
        D_GATEWAY_CONFIG: cfgPath,
        D_READ_ONLY: '1',
        MOCK_LOG: roLog,
      });
      const initMsg = await roGw.init();
      assert(initMsg.result.capabilities && initMsg.result.capabilities.prompts);
      assert(initMsg.result.instructions.includes('只读模式已激活'));

      const listed = await roGw.rpc('tools/list', {});
      const toolNames = (listed.result.tools || []).map((t) => t.name);
      assert.strictEqual(toolNames.length, 11);
      assert(toolNames.includes('d_analyze'));
      assert(!toolNames.includes('d_write_block') && !toolNames.includes('d_save') && !toolNames.includes('d_download'));

      const wrBlk = await roGw.call('d_write_block', { block: 'FC_1', format: 'scl', content: 'FUNCTION "FC_1" : Void' });
      assert.strictEqual(wrBlk.result.isError, true);
      assert.strictEqual(parseRes(wrBlk).read_only_blocked, true);

      const svBlk = await roGw.call('d_save', {});
      assert.strictEqual(svBlk.result.isError, true);
      assert.strictEqual(parseRes(svBlk).read_only_blocked, true);

      const docClrBlk = await roGw.call('d_doctor', { clear_pending_recovery: true });
      assert.strictEqual(docClrBlk.result.isError, true);
      assert.strictEqual(parseRes(docClrBlk).read_only_blocked, true);

      const callSaveBlk = await roGw.call('d_call', { server: 'b', tool: 'SaveProject', arguments: {} });
      assert.strictEqual(callSaveBlk.result.isError, true);
      assert.strictEqual(parseRes(callSaveBlk).read_only_blocked, true);

      const callReadOk = await roGw.call('d_call', { server: 'b', tool: 'GetProjectTree', arguments: {} });
      assert(!(callReadOk.result && callReadOk.result.isError));

      const bEvents = fs
        .readFileSync(roLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const bInit = bEvents.find((e) => e.event === 'initialize');
      assert(bInit && Array.isArray(bInit.argv) && bInit.argv.includes('--read-only'));
      assert.strictEqual(bInit.readOnlyEnv, '1');
      assert(!bEvents.some((e) => e.name === 'SaveProject'));
      await roGw.close();
      return 'read-only rpc & B propagation ok';
    });

    await runTest('Gateway RPC: presets 硬绑定 + prompts/list&get + unsafe_path + OUTCOME_UNKNOWN 禁重试', async () => {
      const pRt = path.join(workDir, 'gw-preset-rt');
      const pCtl = path.join(workDir, 'gw-preset-ctl.json');
      const pLog = path.join(workDir, 'gw-preset-b.jsonl');
      fs.writeFileSync(pCtl, JSON.stringify({}), 'utf8');
      const presetCfgPath = path.join(workDir, 'mock-d-presets.config.json');
      const baseCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      baseCfg.presets = {
        project_file_path: 'D:\\TIA_Projects\\Demo.ap20',
        plc: 'PLC_Line1',
        export_dir: path.join(workDir, 'preset-outbox'),
      };
      fs.writeFileSync(presetCfgPath, JSON.stringify(baseCfg), 'utf8');

      const pGw = makeGatewayClient('preset-e2e', {
        D_RUNTIME_DIR: pRt,
        D_GATEWAY_CONFIG: presetCfgPath,
        MOCK_CTL: pCtl,
        MOCK_LOG: pLog,
      });
      await pGw.init();

      // 1) presets 从 schema 移除锁定字段，自动注入并在冲突时拦截
      const tl = await pGw.rpc('tools/list', {});
      const connTool = tl.result.tools.find((t) => t.name === 'd_connect');
      assert(!connTool.inputSchema.properties.project_file_path);
      assert(!connTool.inputSchema.properties.plc_name);

      const badConn = await pGw.call('d_connect', { version: '20', project_file_path: 'D:\\Other\\Evil.ap20' });
      assert.strictEqual(badConn.result.isError, true);
      assert.strictEqual(parseRes(badConn).preset_violation, true);

      const okUse = await pGw.call('d_use', { server: 'b' });
      assert(!(okUse.result && okUse.result.isError));
      const cmpOk = await pGw.call('d_compile', {});
      assert(!(cmpOk.result && cmpOk.result.isError));

      // 2) MCP prompts/list & prompts/get
      const pl = await pGw.rpc('prompts/list', {});
      const pNames = (pl.result.prompts || []).map((p) => p.name);
      assert.deepStrictEqual(pNames, [
        'tia_audit_project',
        'tia_safe_edit_block',
        'tia_block_impact',
        'tia_diagnose_plc',
        'tia_code_review',
        'tia_handoff_deploy',
      ]);
      const pgOk = await pGw.rpc('prompts/get', { name: 'tia_safe_edit_block', arguments: { block: 'FB_Valve', format: 'scl' } });
      assert(pgOk.result && pgOk.result.messages[0].content.text.includes('FB_Valve'));
      const pgRev = await pGw.rpc('prompts/get', { name: 'tia_code_review', arguments: { path_or_block: 'FB_Valve' } });
      assert(pgRev.result && pgRev.result.messages[0].content.text.includes('d_analyze'));
      const pgHandoff = await pGw.rpc('prompts/get', { name: 'tia_handoff_deploy', arguments: { target_ip: '192.168.250.10' } });
      assert(pgHandoff.result && pgHandoff.result.messages[0].content.text.includes('192.168.250.10'));
      const pgMissing = await pGw.rpc('prompts/get', { name: 'tia_safe_edit_block', arguments: {} });
      assert(pgMissing.error && pgMissing.error.code === -32602);

      // 3) 危险导出路径前哨拦截
      const unsafeExp = await pGw.call('d_call', {
        server: 'b',
        tool: 'ExportBlock',
        arguments: { softwarePath: 'PLC_Line1', blockPath: 'FB_1', exportPath: 'C:\\Windows\\System32\\out' },
      });
      assert.strictEqual(unsafeExp.result.isError, true);
      assert.strictEqual(parseRes(unsafeExp).unsafe_path, true);

      // 4) OUTCOME_UNKNOWN: SaveProject 超时且传 retries=2 时只执行 1 次，绝不重放
      fs.writeFileSync(pCtl, JSON.stringify({ hangTools: { SaveProject: true } }), 'utf8');
      const hangRes = await pGw.call('d_call', { server: 'b', tool: 'SaveProject', timeoutMs: 300, retries: 2 });
      assert.strictEqual(hangRes.result.isError, true);
      const hangJson = parseRes(hangRes);
      assert.strictEqual(hangJson.outcome_unknown, true);
      assert.strictEqual(hangJson.retry_prohibited, true);

      const bEvents = fs
        .readFileSync(pLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const cmpCall = bEvents.find((e) => e.name === 'CompileAndDiagnosePlc');
      assert(cmpCall && cmpCall.args.softwarePath === 'PLC_Line1');
      assert(!bEvents.some((e) => e.name === 'ExportBlock'));
      const saveAttempts = bEvents.filter((e) => e.name === 'SaveProject').length;
      assert.strictEqual(saveAttempts, 1, `expected 1 attempt on OUTCOME_UNKNOWN, got ${saveAttempts}`);

      await pGw.close();
      return 'presets + prompts + unsafe_path + outcome_unknown ok';
    });

    await runTest('blocks.js applyBlockEdits / buildUnifiedDiff / compareReadBack / checkProtectedBlockGuard', () => {
      // 1) applyBlockEdits + buildUnifiedDiff + $& safe replacement + truncation
      const baseSrc = 'FUNCTION "FC_Demo" : Void\nBEGIN\n    #Run := FALSE;\n    #Speed := 100;\nEND_FUNCTION\n';
      const patched = g.applyBlockEdits(baseSrc, [
        { old_text: '#Run := FALSE;', new_text: '#Run := TRUE;' },
        { old_text: '#Speed := 100;', new_text: '#Speed := "$&";' },
      ]);
      assert.strictEqual(patched.ok, true);
      assert.strictEqual(patched.appliedEdits, 2);
      assert.strictEqual(patched.changed, true);
      assert(patched.content.includes('#Speed := "$&";'), '$& must not be expanded as replacement pattern');
      assert(patched.diff.diff.includes('-    #Run := FALSE;') && patched.diff.diff.includes('+    #Run := TRUE;'));
      assert.strictEqual(patched.diff.addedLines, 2);
      assert.strictEqual(patched.diff.removedLines, 2);

      const notFound = g.applyBlockEdits(baseSrc, [{ old_text: 'NON_EXISTENT', new_text: 'X' }]);
      assert.strictEqual(notFound.ok, false);
      assert.strictEqual(notFound.reason, 'patch_not_found');

      const dupSrc = 'A := 1;\nB := 2;\nA := 1;\n';
      const ambig = g.applyBlockEdits(dupSrc, [{ old_text: 'A := 1;', new_text: 'A := 9;' }]);
      assert.strictEqual(ambig.ok, false);
      assert.strictEqual(ambig.reason, 'patch_ambiguous');
      assert.strictEqual(ambig.matchCount, 2);

      const repAll = g.applyBlockEdits(dupSrc, [{ old_text: 'A := 1;', new_text: 'A := 9;', replace_all: true }]);
      assert.strictEqual(repAll.ok, true);
      assert.strictEqual(repAll.content, 'A := 9;\nB := 2;\nA := 9;\n');

      const bigA = Array.from({ length: 40 }, (_, i) => `L${i}`).join('\n');
      const bigB = Array.from({ length: 40 }, (_, i) => `M${i}`).join('\n');
      const truncDiff = g.buildUnifiedDiff(bigA, bigB, { maxLines: 5 });
      assert.strictEqual(truncDiff.truncated, true);
      assert(truncDiff.diff.includes('... (diff truncated)'));

      // 2) compareReadBack: matched / normalized_match / differed
      assert.strictEqual(g.compareReadBack('A\nB', 'A\nB').status, 'matched');
      const normRb = g.compareReadBack('A\nB', 'A\r\nB');
      assert.strictEqual(normRb.status, 'normalized_match');
      assert.strictEqual(normRb.exactMatch, false);
      assert.strictEqual(normRb.lineEndingNormalizedMatch, true);
      const diffRb = g.compareReadBack('x : LReal;', 'x : Real;');
      assert.strictEqual(diffRb.status, 'differed');
      assert(diffRb.diff.includes('-x : LReal;') && diffRb.diff.includes('+x : Real;'));

      // 3) checkProtectedBlockGuard
      const khBlocked = g.checkProtectedBlockGuard({ exists: true, originPath: 'FB_KH', isKnowHowProtected: true });
      assert.strictEqual(khBlocked.allowed, false);
      assert.strictEqual(khBlocked.code, 'know_how_protected');
      const khAllowed = g.checkProtectedBlockGuard(
        { exists: true, originPath: 'FB_KH', isKnowHowProtected: true },
        { allow_protected_overwrite: true }
      );
      assert.strictEqual(khAllowed.allowed, true);
      assert.strictEqual(khAllowed.warnings.length, 1);

      const libBlocked = g.checkProtectedBlockGuard({ exists: true, originPath: 'FB_Lib', isLibraryInstance: true });
      assert.strictEqual(libBlocked.allowed, false);
      assert.strictEqual(libBlocked.code, 'library_instance_protected');
      const libAllowed = g.checkProtectedBlockGuard(
        { exists: true, originPath: 'FB_Lib', isLibraryInstance: true },
        { allow_library_instance_overwrite: true }
      );
      assert.strictEqual(libAllowed.allowed, true);

      return 'patch, unified diff, readBack & protected-block guard ok';
    });

    await runTest('lock.js + diag.js SHA-256 哈希链审计日志写验与篡改定位', () => {
      const chainRt = path.join(workDir, 'audit-chain-rt');
      const lm = createLockManager({ runtimeDir: chainRt });
      lm.audit({ event: 'connect', server: 'b', ok: true });
      lm.audit({ event: 'write', tool: 'ImportFromDocuments', ok: true });
      lm.audit({ event: 'finish', ok: true });

      const tailOk = g.readAuditTail(lm.LOG_PATH, { limit: 10 });
      assert.strictEqual(tailOk.chainIntegrity.verified, true);
      assert.strictEqual(tailOk.chainIntegrity.valid, true);
      assert.strictEqual(tailOk.chainIntegrity.checkedEntries, 3);
      assert.strictEqual(tailOk.chainIntegrity.legacyEntries, 0);
      assert.strictEqual(tailOk.chainIntegrity.brokenAtIndex, null);

      // 支持历史无 hash 日志前缀 + 篡改检测
      const lines = fs.readFileSync(lm.LOG_PATH, 'utf8').trim().split('\n');
      const legacyLine = JSON.stringify({ ts: '2026-01-01T00:00:00Z', event: 'legacy', ok: true });
      const withLegacy = [legacyLine, ...lines].map((l) => JSON.parse(l));
      const legCheck = g.verifyAuditChain(withLegacy);
      assert.strictEqual(legCheck.valid, true);
      assert.strictEqual(legCheck.legacyEntries, 1);
      assert.strictEqual(legCheck.checkedEntries, 3);

      //篡改第 2 条记录的 ok 字段
      const tampered = lines.map((l) => JSON.parse(l));
      tampered[1].ok = false;
      const badCheck = g.verifyAuditChain(tampered);
      assert.strictEqual(badCheck.valid, false);
      assert.strictEqual(badCheck.brokenAtIndex, 1);
      return 'hash-chained audit & tamper detection ok';
    });

    await runTest('analyzer.js 离线 6 项套件: audit / db_layout / impact / decode_xml / cpu_select / validate_spec', () => {
      // 1) audit: stateful-on-temp, state-machine-deadend, case-missing-else, unbounded-loop, direct-io-in-fb-fc, duplicate-output-write
      const badScl = [
        'FUNCTION_BLOCK "FB_Buggy"',
        'VAR_OUTPUT',
        '  OutRun : Bool;',
        'END_VAR',
        'VAR_TEMP',
        '  tmrDelay : TON;',
        'END_VAR',
        'VAR',
        '  statStep : Int;',
        'END_VAR',
        'BEGIN',
        '  #OutRun := FALSE;',
        '  #OutRun := TRUE;',
        '  %Q0.0 := TRUE;',
        '  WHILE TRUE DO',
        '    #statStep := 1;',
        '  END_WHILE;',
        '  CASE #statStep OF',
        '    0:',
        '      #statStep := 99;',
        '    1:',
        '      #OutRun := FALSE;',
        '  END_CASE;',
        'END_FUNCTION_BLOCK',
      ].join('\n');
      const audBad = g.auditPlcCode({ content: badScl, format: 'scl' });
      assert.strictEqual(audBad.ok, true);
      assert.strictEqual(audBad.qualityPassed, false);
      const rulesHit = new Set(audBad.findings.map((f) => f.rule));
      assert(rulesHit.has('stateful-on-temp'), 'must catch TON in VAR_TEMP');
      assert(rulesHit.has('state-machine-deadend'), 'must catch undefined CASE target & no-exit branch');
      assert(rulesHit.has('case-missing-else'), 'must catch missing ELSE');
      assert(rulesHit.has('unbounded-loop'), 'must catch unbounded WHILE');
      assert(rulesHit.has('direct-io-in-fb-fc'), 'must catch %Q0.0 in FB');
      assert(rulesHit.has('duplicate-output-write'), 'must catch duplicate #OutRun assignment');

      const goodScl = [
        'FUNCTION_BLOCK "FB_Clean"',
        'VAR_INPUT',
        '  Start : Bool;',
        'END_VAR',
        'VAR_OUTPUT',
        '  Running : Bool;',
        'END_VAR',
        'VAR',
        '  statStep : Int;',
        '  statTmr : TON_TIME;',
        'END_VAR',
        'BEGIN',
        '  CASE #statStep OF',
        '    0:',
        '      IF #Start THEN #statStep := 1; END_IF;',
        '    1:',
        '      #statStep := 0;',
        '    ELSE',
        '      #statStep := 0;',
        '  END_CASE;',
        'END_FUNCTION_BLOCK',
      ].join('\n');
      const audGood = g.auditPlcCode({ content: goodScl, format: 'scl' });
      assert.strictEqual(audGood.qualityPassed, true);
      assert.strictEqual(audGood.summary.errors, 0);

      // 2) db_layout: 标准访问 DB + UDT 展开 + 优化访问拒收 + 缺 UDT 报错
      const udtSrc = 'TYPE "UDT_Drive"\nSTRUCT\n  Ready : Bool;\n  Speed : Real;\nEND_STRUCT\nEND_TYPE';
      const stdDb = [
        'DATA_BLOCK "DB_Line"',
        '{ S7_Optimized_Access := \'FALSE\' }',
        'STRUCT',
        '  bAuto : Bool;',
        '  bRun : Bool;',
        '  byStatus : Byte;',
        '  wAlarm : Word;',
        '  rFlow : Real;',
        '  Drive : "UDT_Drive";',
        'END_STRUCT',
        'BEGIN',
        'END_DATA_BLOCK',
      ].join('\n');
      const lay = g.computeDbLayout({ content: stdDb, udtContents: [udtSrc], dbNumber: 12 });
      assert.strictEqual(lay.ok, true);
      const findRow = (p) => lay.rows.find((r) => r.path === p);
      assert.strictEqual(findRow('bAuto').address, 'DB12.DBX0.0');
      assert.strictEqual(findRow('bRun').address, 'DB12.DBX0.1');
      assert.strictEqual(findRow('byStatus').address, 'DB12.DBB1');
      assert.strictEqual(findRow('wAlarm').address, 'DB12.DBW2');
      assert.strictEqual(findRow('rFlow').address, 'DB12.DBD4');
      assert.strictEqual(findRow('Drive.Ready').address, 'DB12.DBX8.0');
      assert.strictEqual(findRow('Drive.Speed').address, 'DB12.DBD10');
      assert.strictEqual(lay.totalBytes, 14);

      const optDb = 'DATA_BLOCK "DB_Opt"\n{ S7_Optimized_Access := \'TRUE\' }\nSTRUCT\n  x : Bool;\nEND_STRUCT\nEND_DATA_BLOCK';
      const optLay = g.computeDbLayout({ content: optDb, dbNumber: 1 });
      assert.strictEqual(optLay.ok, false);
      assert.strictEqual(optLay.reason, 'optimized_db_unsupported');

      const missLay = g.computeDbLayout({ content: stdDb, dbNumber: 12 });
      assert.strictEqual(missLay.ok, false);
      assert(missLay.missingUdts.includes('UDT_Drive'));

      // 3) impact: 调用图 + 传递调用者 + writeOnly 识别
      const imp = g.analyzeReferencesAndImpact({
        files: [
          { path: 'Main.scl', content: 'ORGANIZATION_BLOCK "Main"\nBEGIN\n  "FB_Station"(En := TRUE);\nEND_ORGANIZATION_BLOCK' },
          { path: 'FB_Station.scl', content: 'FUNCTION_BLOCK "FB_Station"\nBEGIN\n  "FB_Valve"(Cmd := TRUE);\n  "DB_HMI".Status := 1;\nEND_FUNCTION_BLOCK' },
          { path: 'FB_Valve.scl', content: 'FUNCTION_BLOCK "FB_Valve"\nBEGIN\n  "DB_HMI".ValveCmd := TRUE;\nEND_FUNCTION_BLOCK' },
        ],
        target: 'FB_Valve',
      });
      assert.strictEqual(imp.ok, true);
      assert.deepStrictEqual(imp.targetImpact.directCallers, ['FB_Station']);
      assert(imp.targetImpact.transitiveCallers.includes('Main'));
      assert(imp.writeOnlySymbols.some((w) => w.symbol === 'DB_HMI.Status'));

      // 4) decode_xml: SimaticML FlgNet 折叠伪 SCL + UId 溯源 + 未知元件告警
      const ladXml = [
        '<Document>',
        '  <SW.Blocks.FC ID="0"><AttributeList><Name>FC_TestLad</Name><ProgrammingLanguage>LAD</ProgrammingLanguage><MemoryLayout>Optimized</MemoryLayout></AttributeList>',
        '    <ObjectList>',
        '      <SW.Blocks.CompileUnit ID="1"><AttributeList><NetworkSource><FlgNet>',
        '        <Parts>',
        '          <Access Scope="GlobalVariable" UId="21"><Symbol><Component Name="StartBtn"/></Symbol></Access>',
        '          <Access Scope="GlobalVariable" UId="22"><Symbol><Component Name="StopBtn"/></Symbol></Access>',
        '          <Access Scope="GlobalVariable" UId="23"><Symbol><Component Name="MotorRun"/></Symbol></Access>',
        '          <Part Name="Contact" UId="24"/>',
        '          <Part Name="Contact" UId="25"><Negated Name="operand"/></Part>',
        '          <Part Name="Coil" UId="26"/>',
        '          <Part Name="WeirdCustomBox" UId="27"/>',
        '        </Parts>',
        '        <Wires>',
        '          <Wire UId="30"><Powerrail/><NameCon UId="24" Name="in"/></Wire>',
        '          <Wire UId="31"><IdentCon UId="21"/><NameCon UId="24" Name="operand"/></Wire>',
        '          <Wire UId="32"><NameCon UId="24" Name="out"/><NameCon UId="25" Name="in"/></Wire>',
        '          <Wire UId="33"><IdentCon UId="22"/><NameCon UId="25" Name="operand"/></Wire>',
        '          <Wire UId="34"><NameCon UId="25" Name="out"/><NameCon UId="26" Name="in"/></Wire>',
        '          <Wire UId="35"><IdentCon UId="23"/><NameCon UId="26" Name="operand"/></Wire>',
        '        </Wires>',
        '      </FlgNet></NetworkSource></AttributeList></SW.Blocks.CompileUnit>',
        '    </ObjectList>',
        '  </SW.Blocks.FC>',
        '</Document>',
      ].join('\n');
      const dec = g.decodeSimaticMl({ content: ladXml });
      assert.strictEqual(dec.ok, true);
      assert.strictEqual(dec.blockName, 'FC_TestLad');
      assert(dec.pseudoScl.includes('"MotorRun" := ("StartBtn" AND NOT "StopBtn"); (* UId=26 *)'));
      assert.strictEqual(dec.unfoldedParts.length, 1);
      assert.strictEqual(dec.unfoldedParts[0].name, 'WeirdCustomBox');

      // 5) cpu_select & validate_spec
      const selF = g.selectSiemensCpu({ io_count: 300, safety: true, motion_axes: 4, web_api: true });
      assert.strictEqual(selF.ok, true);
      assert(selF.recommended.safety === true && selF.recommended.typeIdentifier.startsWith('OrderNumber:6ES7 '));

      const badSpec = g.validateProjectSpec({
        spec: {
          projectName: 'Line1',
          devices: [
            { name: 'PLC1', typeIdentifier: 'OrderNumber:6ES7 214-1AG40-0XB0/V4.6', ipAddress: '192.168.1.10' },
            { name: 'PLC1', typeIdentifier: 'BAD_MLFB', ipAddress: '192.168.2.20' },
          ],
          blocks: [{ name: 'FC_Bad', language: 'STL' }],
        },
      });
      assert.strictEqual(badSpec.valid, false);
      const specRules = new Set(badSpec.violations.map((v) => v.rule));
      assert(specRules.has('UNIQUE_NAMES'));
      assert(specRules.has('ORDER_NUMBER_FORMAT'));
      assert(specRules.has('SUBNET_CONSISTENCY'));
      assert(specRules.has('LANGUAGE_BY_FAMILY'));

      const safetySpec = g.validateProjectSpec({
        spec: {
          projectName: 'SafeLine',
          devices: [{ name: 'F_PLC', typeIdentifier: 'OrderNumber:6ES7 513-1FM03-0AB0/V3.1', ipAddress: '192.168.250.10' }],
          blocks: [{ name: 'FB_Estop', language: 'F_LAD' }],
        },
      });
      assert.strictEqual(safetySpec.valid, true);
      assert(safetySpec.violations.some((v) => v.rule === 'G5_SAFETY_HUMAN_GATE'));
      return 'analyzer 6-in-1 suite ok';
    });

    await runTest('safety.js & Gateway RPC: IP白名单 + F-Safety守卫 + d_analyze只读可用 + C只读参数传播 + W未装提示', async () => {
      // 1) checkProtectedBlockGuard F-Safety G5 gate
      const fBlocked = g.checkProtectedBlockGuard({ exists: true, originPath: 'FB_SafetyStop', programmingLanguage: 'F_LAD' });
      assert.strictEqual(fBlocked.allowed, false);
      assert.strictEqual(fBlocked.code, 'safety_block_blocked');
      const fAllowed = g.checkProtectedBlockGuard(
        { exists: true, originPath: 'FB_SafetyStop', programmingLanguage: 'F_LAD' },
        { allow_safety_overwrite: true }
      );
      assert.strictEqual(fAllowed.allowed, true);

      // 2) normalizeAllowedOnlineTargets / checkOnlineTargetAllowed
      const allowedIps = g.normalizeAllowedOnlineTargets({ allowedOnlineTargets: ['192.168.250.10'] }, { D_ALLOWED_ONLINE_TARGETS: '192.168.250.11' });
      assert.deepStrictEqual(allowedIps, ['192.168.250.10', '192.168.250.11']);
      assert.strictEqual(g.checkOnlineTargetAllowed('192.168.250.10', allowedIps).allowed, true);
      assert.strictEqual(g.checkOnlineTargetAllowed('192.168.250.99', allowedIps).allowed, false);
      assert.strictEqual(g.checkOnlineTargetAllowed('192.168.250.99', []).allowed, true);

      // 3) Gateway RPC with D_ALLOWED_ONLINE_TARGETS + D_READ_ONLY + C/W check
      const secRt = path.join(workDir, 'gw-v150-sec-rt');
      const secGw = makeGatewayClient('v150-sec', {
        D_RUNTIME_DIR: secRt,
        D_GATEWAY_CONFIG: cfgPath,
        D_ALLOWED_ONLINE_TARGETS: '192.168.250.10',
      });
      await secGw.init();

      // d_analyze over RPC
      const anRes = await secGw.call('d_analyze', { action: 'cpu_select', io_count: 100, safety: false });
      assert(!(anRes.result && anRes.result.isError));
      assert.strictEqual(parseRes(anRes).action, 'cpu_select');

      // d_diag(plc_ip) blocked by IP allowlist
      const diagBlocked = await secGw.call('d_diag', { mode: 'plc_web', plc_ip: '10.0.0.5' });
      assert.strictEqual(diagBlocked.result.isError, true);
      assert.strictEqual(parseRes(diagBlocked).code, 'online_target_blocked');

      // d_download blocked by IP allowlist before calling upstream
      await secGw.call('d_connect', { version: '20' });
      const dlBlocked = await secGw.call('d_download', {
        pc_interface_name: 'PLCSIM',
        target_interface: '10.0.0.5',
        confirm: true,
      });
      assert.strictEqual(dlBlocked.result.isError, true);
      assert.strictEqual(parseRes(dlBlocked).code, 'online_target_blocked');

      // Upstream W unconfigured gives clear install message
      const wUse = await secGw.call('d_use', { server: 'w' });
      assert.strictEqual(wUse.result.isError, true);
      assert(JSON.stringify(wUse).includes('asckye/automation-engineering-workbench'));
      await secGw.close();

      // 4) Read-only mode allows d_analyze & propagates --access-mode read-only to C
      const roCRt = path.join(workDir, 'gw-roc-rt');
      const roCLog = path.join(workDir, 'gw-roc.jsonl');
      const roCCfgPath = path.join(workDir, 'mock-roc.config.json');
      const roCCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      roCCfg.upstreams.c = {
        label: 'Mock C',
        kind: 'stdio',
        installed: true,
        command: process.execPath,
        args: [mockBPath],
      };
      fs.writeFileSync(roCCfgPath, JSON.stringify(roCCfg), 'utf8');

      const roCGw = makeGatewayClient('ro-c', {
        D_RUNTIME_DIR: roCRt,
        D_GATEWAY_CONFIG: roCCfgPath,
        D_READ_ONLY: '1',
        MOCK_LOG: roCLog,
      });
      await roCGw.init();
      const roAnalyze = await roCGw.call('d_analyze', { action: 'validate_spec', spec: { projectName: 'P1', devices: [{ name: 'PLC1', typeIdentifier: 'OrderNumber:6ES7 513-1AM03-0AB0/V3.1' }] } });
      assert(!(roAnalyze.result && roAnalyze.result.isError));
      assert.strictEqual(parseRes(roAnalyze).valid, true);

      await roCGw.call('d_use', { server: 'c' });
      const cEvents = fs.readFileSync(roCLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const cInit = cEvents.find((e) => e.event === 'initialize');
      assert(cInit && Array.isArray(cInit.argv) && cInit.argv.includes('--access-mode') && cInit.argv.includes('read-only'));
      await roCGw.close();

      return 'ip allowlist, F-Safety guard, d_analyze read-only & C access-mode verified';
    });

    await runTest('lad_builder V20/V21 方言、全工业原语、并行输出分支、保护块守卫、事务回滚与 preview_lad', async () => {
      // 1) V20 方言：块头 S7_Language、行内模板、PBox、开分支 wire#w1、定时器/计数器空输出、算术/模拟量、初值/常量、标题降级告警
      const v20Out = g.renderLadBlock(
        {
          name: 'FB_V20_Industrial',
          kind: 'FB',
          title: '工业测试块',
          interface: {
            input: { startCmd: 'Bool', rawAi: 'Int', preset: { type: 'Time', default: 'T#2s' } },
            output: { runOut: 'Bool', pressure: 'Real', sumOut: 'Int' },
            static: {
              statStep: { type: 'Int', default: '0' },
              edgeR: 'Bool',
              latchM: 'Bool',
              tmr1: 'TONR_TIME',
              ctr1: 'CTU_INT',
            },
            constant: { RAW_MAX: { type: 'Int', value: '27648' } },
          },
          networks: [
            {
              title: '分支输出',
              rungs: [
                { steps: [{ contact: '#startCmd' }, { wire: 'w1' }, { p_trig: '#edgeR' }, { set_coil: '#runOut' }] },
                { start: 'w1', end: null, steps: [{ reset_coil: '#latchM' }] },
              ],
            },
            {
              rungs: [
                { steps: [{ contact: '#startCmd' }, { tonr: { instance: '#tmr1', r: '#startCmd', pt: '#preset' } }, { coil: '#runOut' }] },
                { steps: [{ contact: '#startCmd' }, { ctu: { instance: '#ctr1', r: '#startCmd', pv: 'Int#10' } }] },
                { steps: [{ contact: '#startCmd' }, { sr: { operand: '#latchM', r1: '#startCmd' } }] },
                { steps: [{ compare: { operator: '>=', left: '#statStep', right: '10', data_type: 'Int' } }, { not: true }, { coil: '#runOut' }] },
                { steps: [{ add: { data_type: 'Int', in1: '#rawAi', in2: '1', out: '#sumOut' } }] },
                { steps: [{ norm_x: { src_type: 'Int', dest_type: 'Real', min: '0', value: '#rawAi', max: '#RAW_MAX', out: '#pressure' } }] },
                { steps: [{ scale_x: { src_type: 'Real', dest_type: 'Real', min: '0.0', value: '#pressure', max: '10.0', out: '#pressure' } }] },
              ],
            },
          ],
        },
        { dialect: 'v20' }
      );
      assert(v20Out.s7dcl.includes('S7_Language := "LAD"'));
      assert(!v20Out.s7dcl.includes('S7_PreferredLanguage'));
      assert(v20Out.s7dcl.includes('PBox( #edgeR )'));
      assert(v20Out.s7dcl.includes('RUNG wire#w1'));
      assert(v20Out.s7dcl.includes('ET => '));
      assert(v20Out.s7dcl.includes('CV => '));
      assert(v20Out.s7dcl.includes('Ge{ SrcType := Int }'));
      assert(v20Out.s7dcl.includes('Normalize{ SrcType := Int; DestType := Real; DisableENO := TRUE }'));
      assert(v20Out.s7dcl.includes('Scale_X{ SrcType := Real; DestType := Real; DisableENO := TRUE }'));
      assert(v20Out.s7dcl.includes('VAR CONSTANT'));
      assert(v20Out.s7dcl.includes('statStep : Int := 0;'));
      assert.strictEqual(v20Out.resContent, '<root />');
      assert(Array.isArray(v20Out.warnings) && v20Out.warnings.some((w) => w.includes('<root />')));
      assert.strictEqual(g.validateS7dclSource(v20Out.s7dcl, { dialect: 'v20' }).ok, true);

      // 2) V21 方言：S7_PreferredLanguage + YAML .s7res (zh-CN + en-US) + 混合 SCL 网络 + P_Trig + GT_Contact
      const v21Out = g.renderLadBlock(
        {
          name: 'FB_V21_Mixed',
          kind: 'FB',
          title: { zh: '混编块', en: 'Mixed Block' },
          interface: { input: { a: 'Int' }, output: { b: 'Int', ok: 'Bool' }, static: { e: 'Bool' } },
          networks: [
            { title: '网络1', rungs: [{ steps: [{ p_trig: '#e' }, { compare: { operator: '>', left: '#a', right: '0', data_type: 'Int' } }, { coil: '#ok' }] }] },
            { language: 'SCL', code: '#b := #a + 1;' },
          ],
        },
        { dialect: 'v21' }
      );
      assert(v21Out.s7dcl.includes('S7_PreferredLanguage := "LAD"'));
      assert(v21Out.s7dcl.includes('P_Trig( #e )'));
      assert(v21Out.s7dcl.includes('GT_Contact('));
      assert(v21Out.s7dcl.includes('{ S7_Language := "SCL" }'));
      assert(v21Out.resContent.includes('MultiLingualTexts:') && v21Out.resContent.includes('en-US:') && v21Out.resContent.includes('zh-CN:'));
      assert.strictEqual(g.validateS7dclSource(v21Out.s7dcl, { dialect: 'v21', resContent: v21Out.resContent }).ok, true);

      // 3) 安全/崩溃拦截：en 保留字、V20 混合 SCL、Norm_X 崩溃、MLC 缺失、Temp 边沿位 & 双线圈警告
      assert.throws(() => g.renderLadBlock({ name: 'FB_En', kind: 'FB', interface: { input: { en: 'Bool' } }, networks: [{ rungs: [{ steps: [{ contact: '#en' }] }] }] }), /EN\/ENO/);
      assert.throws(() => g.renderLadBlock({ name: 'FB_Mix20', kind: 'FB', networks: [{ language: 'SCL', code: 'x := 1;' }] }, { dialect: 'v20' }), /V20/);
      const badNorm = g.validateS7dclSource('{ S7_Language := "LAD" }\nFUNCTION "F" : Void\n{ S7_Language := "LAD" }\nNETWORK\nRUNG wire#powerrail\nNorm_X(MIN:=0,VALUE:=1,MAX:=10,OUT=>#o)\nEND_RUNG\nEND_NETWORK\nEND_FUNCTION');
      assert.strictEqual(badNorm.ok, false);
      const badMlc = g.validateS7dclSource('{ S7_BlockTitle := "MLC_MISSING"; S7_Language := "LAD" }\nFUNCTION "F" : Void\nEND_FUNCTION', { resContent: '<root />' });
      assert.strictEqual(badMlc.ok, false);
      const warnS7 = g.validateS7dclSource('{ S7_Language := "LAD" }\nFUNCTION_BLOCK "F"\nVAR_TEMP edgeT : Bool; END_VAR\nVAR_OUTPUT q : Bool; END_VAR\n{ S7_Language := "LAD" }\nNETWORK\nRUNG wire#powerrail\nContact(#q)\nPBox(#edgeT)\nS_Coil(#q)\nEND_RUNG\nRUNG wire#powerrail\nCoil(#q)\nEND_RUNG\nEND_NETWORK\nEND_FUNCTION_BLOCK', { dialect: 'v20' });
      assert.strictEqual(warnS7.ok, true);
      assert(warnS7.warnings.some((w) => w.includes('VAR_TEMP')));
      assert(warnS7.warnings.some((w) => w.includes('Coil')));

      // 4) lad-spec 保护块守卫 + transactional 编译失败自动 XML 回滚
      const rtTx = path.join(workDir, 'lad-tx-rt');
      const txCalls = [];
      let simFailCompile = true;
      const mockBTx = {
        name: 'b',
        ready: true,
        hasTool: () => true,
        callTool: async (t, a) => {
          txCalls.push({ t, a });
          if (t === 'GetBlocksWithHierarchy') {
            return { content: [{ type: 'text', text: JSON.stringify({ root: { blocks: [{ name: 'FB_Prot', isConsistent: true, isKnowHowProtected: true }, { name: 'FB_Tx', isConsistent: true }], groups: [] } }) }] };
          }
          if (t === 'GetBlockInfo') {
            if (a.blockPath === 'FB_Prot') return { content: [{ type: 'text', text: JSON.stringify({ isConsistent: true, isKnowHowProtected: true }) }] };
            return { content: [{ type: 'text', text: JSON.stringify({ isConsistent: true, typeName: 'FB' }) }] };
          }
          if (t === 'ExportBlock') {
            fs.mkdirSync(a.exportPath, { recursive: true });
            fs.writeFileSync(path.join(a.exportPath, 'FB_Tx.xml'), '\uFEFF<?xml version="1.0"?><Document><SW.Blocks.FB /></Document>', 'utf8');
            return { content: [{ type: 'text', text: 'exported' }] };
          }
          if (t === 'CompileAndDiagnosePlc') {
            if (simFailCompile) {
              return { content: [{ type: 'text', text: JSON.stringify({ state: 'Error', errorCount: 1, errors: [{ path: 'FB_Tx', description: 'compile err' }] }) }] };
            }
            return { content: [{ type: 'text', text: JSON.stringify({ state: 'Success', errorCount: 0, errors: [] }) }] };
          }
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
      };
      const bhTx = createBlockHandlers({
        getActive: () => 'b',
        upstreams: new Map([['b', mockBTx]]),
        ensureUpstream: async () => mockBTx,
        callAnyTool: (u, t, a) => u.callTool(t, a),
        ensureLockOwnership: () => {},
        audit: () => {},
        INBOX_DIR: path.join(rtTx, 'inbox'),
        OUTBOX_DIR: path.join(rtTx, 'outbox'),
        RUNTIME_DIR: rtTx,
      });
      const protRes = parseRes(await bhTx.handleWriteBlock({ block: 'FB_Prot', format: 'lad-spec', content: JSON.stringify({ kind: 'FB', networks: [{ rungs: [{ steps: [{ contact: '"A"' }, { coil: '"B"' }] }] }] }) }));
      assert.strictEqual(protRes.reason, 'know_how_protected');

      const txFail = parseRes(await bhTx.handleWriteBlock({ block: 'FB_Tx', format: 'lad-spec', transactional: true, confirm: true, content: JSON.stringify({ kind: 'FB', networks: [{ rungs: [{ steps: [{ contact: '"A"' }, { coil: '"B"' }] }] }] }) }));
      assert.strictEqual(txFail.executed, false);
      assert.strictEqual(txFail.rollback.state, 'restored');
      assert(txCalls.some((c) => c.t === 'ImportBlock'));

      // 5) d_analyze(preview_lad) 与 audit(.s7dcl)
      const prevRes = parseRes(await g.handleAnalyze({ action: 'preview_lad', content: v20Out.s7dcl }));
      assert.strictEqual(prevRes.ok, true);
      assert(prevRes.ascii.includes('FB "FB_V20_Industrial"') && prevRes.ascii.includes('[ #startCmd ]'));
      const audRes = parseRes(await g.handleAnalyze({ action: 'audit', format: 's7dcl', content: '{ S7_Language := "LAD" }\nFUNCTION_BLOCK "F"\nVAR_TEMP edgeT : Bool; END_VAR\n{ S7_Language := "LAD" }\nNETWORK\nRUNG wire#powerrail\nPBox(#edgeT)\nEND_RUNG\nEND_NETWORK\nEND_FUNCTION_BLOCK' }));
      assert.strictEqual(audRes.qualityPassed, false);
      assert(audRes.findings.some((f) => f.rule === 'lad-edge-on-temp'));

      // 6) checkSclCompileDiagnostics 对 TIA 无块名子路径（Path="Network 9" / "Interface"）fail-closed，同时保留外块隔离
      const net9Diag = g.checkSclCompileDiagnostics(
        { State: 'Error', ErrorCount: 1, Errors: [{ Path: 'Network 9', Description: 'Missing FC' }] },
        'FB_Target',
        ''
      );
      assert.strictEqual(net9Diag.hasTargetErrors, true);
      assert.strictEqual(net9Diag.foreignErrors.length, 0);
      const otherDiag = g.checkSclCompileDiagnostics(
        { State: 'Error', ErrorCount: 1, Errors: [{ Path: '工位B/OtherFB', Description: 'Missing tag' }] },
        'FB_Target',
        ''
      );
      assert.strictEqual(otherDiag.hasTargetErrors, false);
      assert.strictEqual(otherDiag.foreignErrors.length, 1);

      return 'lad_builder V20/V21, protections, rollback & preview_lad verified';
    });

    await runTest('V20 SimaticML MultilingualText 注入/回读与 d_write_block(lad-spec) 中文网络标题闭环', async () => {
      const sampleXml = [
        '\uFEFF<?xml version="1.0" encoding="utf-8"?>',
        '<Document>',
        '  <Engineering version="V20" />',
        '  <SW.Blocks.FB ID="0">',
        '    <AttributeList><Name>FB_Demo</Name><ProgrammingLanguage>LAD</ProgrammingLanguage></AttributeList>',
        '    <ObjectList>',
        '      <MultilingualText ID="1" CompositionName="Comment">',
        '        <ObjectList><MultilingualTextItem ID="2" CompositionName="Items"><AttributeList><Culture>zh-CN</Culture><Text /></AttributeList></MultilingualTextItem></ObjectList>',
        '      </MultilingualText>',
        '      <SW.Blocks.CompileUnit ID="3" CompositionName="CompileUnits">',
        '        <AttributeList><NetworkSource><FlgNet /></NetworkSource><ProgrammingLanguage>LAD</ProgrammingLanguage></AttributeList>',
        '        <ObjectList>',
        '          <MultilingualText ID="4" CompositionName="Comment"><ObjectList><MultilingualTextItem ID="5" CompositionName="Items"><AttributeList><Culture>zh-CN</Culture><Text /></AttributeList></MultilingualTextItem></ObjectList></MultilingualText>',
        '          <MultilingualText ID="6" CompositionName="Title"><ObjectList><MultilingualTextItem ID="7" CompositionName="Items"><AttributeList><Culture>zh-CN</Culture><Text /></AttributeList></MultilingualTextItem></ObjectList></MultilingualText>',
        '        </ObjectList>',
        '      </SW.Blocks.CompileUnit>',
        '      <SW.Blocks.CompileUnit ID="8" CompositionName="CompileUnits">',
        '        <AttributeList><NetworkSource><FlgNet /></NetworkSource><ProgrammingLanguage>LAD</ProgrammingLanguage></AttributeList>',
        '        <ObjectList />',
        '      </SW.Blocks.CompileUnit>',
        '      <MultilingualText ID="1A" CompositionName="Title">',
        '        <ObjectList><MultilingualTextItem ID="1B" CompositionName="Items"><AttributeList><Culture>zh-CN</Culture><Text>Old</Text></AttributeList></MultilingualTextItem></ObjectList>',
        '      </MultilingualText>',
        '    </ObjectList>',
        '  </SW.Blocks.FB>',
        '</Document>',
      ].join('\n');

      const spec = {
        name: 'FB_Demo',
        kind: 'FB',
        title: '反应釜主控制块 & <安全>',
        comment: '块级中文说明',
        networks: [
          { title: '网络1：起保停 & 联锁', comment: '包含急停 <NC> 保护', rungs: [{ steps: [{ contact: '#a' }, { coil: '#b' }] }] },
          { title: '网络2：缺省ObjectList插入', rungs: [{ steps: [{ contact: '#b' }, { coil: '#c' }] }] },
        ],
      };

      const inj = g.injectSimaticMlMultilingualTexts(sampleXml, spec);
      assert.strictEqual(inj.ok, true);
      assert.strictEqual(inj.blockTitleInjected, true);
      assert.strictEqual(inj.blockCommentInjected, true);
      assert.strictEqual(inj.networksInjected, 2);
      assert.deepStrictEqual(inj.cultures, ['zh-CN']);

      // Verify all IDs in injected XML are globally unique uppercase hex
      const ids = [...inj.xml.matchAll(/\bID="([0-9A-Fa-f]+)"/g)].map((m) => m[1].toUpperCase());
      assert.strictEqual(new Set(ids).size, ids.length, 'SimaticML IDs must be unique');

      // Verify XML entity escaping & round-trip extraction
      assert(inj.xml.includes('&amp;') && inj.xml.includes('&lt;安全&gt;') && inj.xml.includes('&lt;NC&gt;'));
      const parsed = g.extractSimaticMlMultilingualTexts(inj.xml);
      assert.strictEqual(parsed.title['zh-CN'], '反应釜主控制块 & <安全>');
      assert.strictEqual(parsed.comment['zh-CN'], '块级中文说明');
      assert.strictEqual(parsed.networks.length, 2);
      assert.strictEqual(parsed.networks[0].title['zh-CN'], '网络1：起保停 & 联锁');
      assert.strictEqual(parsed.networks[0].comment['zh-CN'], '包含急停 <NC> 保护');
      assert.strictEqual(parsed.networks[1].title['zh-CN'], '网络2：缺省ObjectList插入');

      // Verify CompileUnit count mismatch fails closed
      const badMismatch = g.injectSimaticMlMultilingualTexts(sampleXml, { ...spec, networks: [spec.networks[0]] });
      assert.strictEqual(badMismatch.ok, false);

      // Verify d_write_block(lad-spec) dry-run plan, opt-out, and transactional confirm execution
      const rt = path.join(workDir, 'v20-title-rt');
      let importedXml = '';
      const callSeq = [];
      const mockB = {
        name: 'b',
        ready: true,
        hasTool: () => true,
        callTool: async (t, a) => {
          callSeq.push(t);
          if (t === 'GetBlocksWithHierarchy') {
            return { content: [{ type: 'text', text: JSON.stringify({ root: { blocks: [], groups: [] } }) }] };
          }
          if (t === 'ExportBlock') {
            fs.mkdirSync(a.exportPath, { recursive: true });
            fs.writeFileSync(path.join(a.exportPath, 'FB_Demo.xml'), sampleXml, 'utf8');
            return { content: [{ type: 'text', text: 'exported' }] };
          }
          if (t === 'ImportBlock') {
            importedXml = fs.readFileSync(a.importPath, 'utf8');
            return { content: [{ type: 'text', text: 'imported' }] };
          }
          if (t === 'CompileAndDiagnosePlc') {
            return { content: [{ type: 'text', text: JSON.stringify({ state: 'Success', errorCount: 0, errors: [] }) }] };
          }
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
      };
      const bh = createBlockHandlers({
        getActive: () => 'b',
        upstreams: new Map([['b', mockB]]),
        ensureUpstream: async () => mockB,
        callAnyTool: (u, t, a) => u.callTool(t, a),
        ensureLockOwnership: () => {},
        audit: () => {},
        INBOX_DIR: path.join(rt, 'inbox'),
        OUTBOX_DIR: path.join(rt, 'outbox'),
        RUNTIME_DIR: rt,
      });

      const specInput = JSON.stringify({
        name: 'FB_Demo',
        kind: 'FB',
        title: '反应釜主控制块',
        interface: { input: { a: 'Bool' }, output: { b: 'Bool', c: 'Bool' } },
        networks: [
          { title: '网络1：起保停', comment: '中文注释1', rungs: [{ steps: [{ contact: '#a' }, { coil: '#b' }] }] },
          { title: '网络2：输出', rungs: [{ steps: [{ contact: '#b' }, { coil: '#c' }] }] },
        ],
      });

      const dryWithTitles = parseRes(await bh.handleWriteBlock({ block: 'FB_Demo', format: 'lad-spec', content: specInput }));
      assert.strictEqual(dryWithTitles.v20TitleInjection.planned, true);
      assert.strictEqual(dryWithTitles.v20TitleInjection.networksWithMeta, 2);
      assert.deepStrictEqual(dryWithTitles.plan.map((p) => p.tool), ['ImportFromDocuments', 'ExportBlock', 'ImportBlock']);

      const dryOptOut = parseRes(await bh.handleWriteBlock({ block: 'FB_Demo', format: 'lad-spec', inject_v20_titles: false, content: specInput }));
      assert.strictEqual(dryOptOut.v20TitleInjection, undefined);
      assert.deepStrictEqual(dryOptOut.plan.map((p) => p.tool), ['ImportFromDocuments']);

      const execTx = parseRes(await bh.handleWriteBlock({ block: 'FB_Demo', format: 'lad-spec', transactional: true, confirm: true, content: specInput }));
      assert.strictEqual(execTx.executed, true);
      assert.strictEqual(execTx.v20TitleInjection.ok, true);
      assert.strictEqual(execTx.v20TitleInjection.networksInjected, 2);
      assert(callSeq.includes('ExportBlock') && callSeq.includes('ImportBlock'));
      const parsedImported = g.extractSimaticMlMultilingualTexts(importedXml);
      assert.strictEqual(parsedImported.title['zh-CN'], '反应釜主控制块');
      assert.strictEqual(parsedImported.networks[0].title['zh-CN'], '网络1：起保停');
      assert.strictEqual(parsedImported.networks[0].comment['zh-CN'], '中文注释1');
      assert.strictEqual(parsedImported.networks[1].title['zh-CN'], '网络2：输出');

      return 'V20 SimaticML MultilingualText injection & round-trip verified';
    });

    await runTest('xlsx_io.js: OOXML .xlsx 读写往返 + 模糊表头/封面页跳过 + 14类前置防呆拦截', async () => {
      const xlsxIo = require('./lib/xlsx_io');
      const testXlsx = path.join(workDir, 'test_roundtrip.xlsx');

      // 1) Round-trip OOXML .xlsx write -> read with cover sheet & fuzzy Chinese headers
      xlsxIo.writeXlsxWorkbook(testXlsx, [
        { name: '说明封面', rows: [['项目说明：本页无表头应自动跳过'], ['备注信息']] },
        {
          name: '点表页',
          rows: [
            ['标题行：产线点表', '', '', '', '', '', ''],
            ['位号', '通道地址', '类型', '信号分类', '工位', '安全极性', '工艺说明'],
            ['急停通道1_NC', '%I0.0', 'Bool', 'DI', 'ESTOP', 'NC', '急停1常闭'],
            ['急停通道2_NC', 'I0.1', 'Bool', 'DI', 'ESTOP', '常闭', '缺省%应自动补齐并给warning'],
            ['M1_正转接触器', '%Q0.0', 'Bool', 'DO', 'M01', 'NO', '电机1正转'],
            ['M1_热继过载_NC', '%I0.2', 'Bool', 'DI', 'M01', 'NC', '电机1热继常闭'],
            ['CYL1_缩回限位', '%IX0.3', 'Bool', 'DI', 'CYL01', 'NO', 'IEC位地址测试'],
            ['上料输送阻挡气缸伸出阀', '%QX0.2', 'Bool', 'DO', 'CYL01', 'NO', '复合名称气缸优先'],
            ['AI1_压力', '%IW64', 'Int', 'AI', 'AI01', '', '0..27648'],
          ],
        },
      ]);
      const wb = xlsxIo.readXlsxWorkbook(testXlsx);
      assert.strictEqual(wb.sheets.length, 2);
      const okCheck = xlsxIo.validateIoExcel({ file_path: testXlsx });
      assert.strictEqual(okCheck.valid, true);
      assert.strictEqual(okCheck.errorCount, 0);
      assert.strictEqual(okCheck.warningCount, 1); // I0.1 missing % normalized with warning
      assert.deepStrictEqual(okCheck.skippedSheets, ['说明封面']);
      assert.strictEqual(okCheck.summary.total, 7);
      assert.strictEqual(okCheck.summary.cylinderCount, 1);
      assert.strictEqual(okCheck.summary.motorCount, 1);
      const parsedOk = xlsxIo.parseAndValidateIo({ file_path: testXlsx });
      const cylRet = parsedOk.entries.find((e) => e.tagName === 'CYL1_缩回限位');
      const cylExt = parsedOk.entries.find((e) => e.tagName === '上料输送阻挡气缸伸出阀');
      assert.strictEqual(cylRet.normalizedAddress, '%I0.3');
      assert.strictEqual(cylRet.role, 'cyl_ret_lim');
      assert.strictEqual(cylExt.normalizedAddress, '%Q0.2');
      assert.strictEqual(cylExt.role, 'cyl_ext_cmd');

      // 2) Pre-flight fail-closed traps
      const dirtyRows = [
        { tagName: 'TagA', address: '%I0.0', dataType: 'Bool', ioType: 'DI', role: 'estop_ch1', polarity: 'NO' }, // SAFETY_POLARITY_VIOLATION
        { tagName: 'TagB', address: '%I0.1', dataType: 'Bool', ioType: 'DI', role: 'estop_ch2' }, // SAFETY_POLARITY_UNSPECIFIED
        { tagName: 'TagA', address: '%I0.2', dataType: 'Bool', ioType: 'DI' }, // DUPLICATE_TAG_NAME
        { tagName: 'WordOverlap1', address: '%IW0', dataType: 'Int', ioType: 'AI' }, // ADDRESS_CONFLICT with %I0.0..0.2
        { tagName: 'WordOverlap2', address: '%IW64', dataType: 'Int', ioType: 'AI' },
        { tagName: 'WordOverlap3', address: '%IW65', dataType: 'Int', ioType: 'AI' }, // ADDRESS_CONFLICT byte 65
        { tagName: 'BitBad', address: '%I1.8', dataType: 'Bool', ioType: 'DI' }, // BIT_OUT_OF_RANGE
        { tagName: 'OobAddr', address: '%I40000.0', dataType: 'Bool', ioType: 'DI' }, // ADDRESS_OUT_OF_BOUNDS
        { tagName: 'BadType', address: '%Q0.0', dataType: 'String', ioType: 'DO' }, // ILLEGAL_DATA_TYPE
        { tagName: 'WidthMismatch', address: '%QW10', dataType: 'Bool', ioType: 'AO' }, // ADDRESS_TYPE_MISMATCH + IO_DIRECTION_MISMATCH
        { tagName: 'DirMismatch', address: '%Q0.1', dataType: 'Bool', ioType: 'DI' }, // IO_DIRECTION_MISMATCH
        { tagName: 'BadAnalog', address: '%IW70', dataType: 'Int', ioType: 'AI', engMin: 100, engMax: 10, alarmLL: 50, alarmL: 20, alarmH: 80, alarmHH: 90 }, // ANALOG_RANGE_INVALID
        { tagName: 'OrphanMotor', address: '%I2.0', dataType: 'Bool', ioType: 'DI', equipment: 'M99', role: 'motor_overload', polarity: 'NC' }, // EQUIPMENT_INCOMPLETE_WIRING
      ];
      const badRes = xlsxIo.validateIoExcel({ rows: dirtyRows });
      assert.strictEqual(badRes.valid, false);
      const rules = new Set(badRes.violations.filter((v) => v.severity === 'error').map((v) => v.rule));
      for (const expectedRule of [
        'SAFETY_POLARITY_VIOLATION',
        'SAFETY_POLARITY_UNSPECIFIED',
        'DUPLICATE_TAG_NAME',
        'ADDRESS_CONFLICT',
        'BIT_OUT_OF_RANGE',
        'ADDRESS_OUT_OF_BOUNDS',
        'ILLEGAL_DATA_TYPE',
        'ADDRESS_TYPE_MISMATCH',
        'IO_DIRECTION_MISMATCH',
        'ANALOG_RANGE_INVALID',
        'EQUIPMENT_INCOMPLETE_WIRING',
      ]) {
        assert(rules.has(expectedRule), `Expected validation rule ${expectedRule}, got: ${[...rules].join(', ')}`);
      }

      return `xlsx round-trip + ${rules.size} pre-flight traps verified`;
    });

    await runTest('station_gen.js & d_analyze RPC: 48点产线点表整站综合 + V20 LAD + HMI报警 + 脏表拦截 + Harness Lint', async () => {
      const repoRoot = path.resolve(__dirname, '..', '..', '..');
      const sampleXlsx = path.join(repoRoot, 'benchmarks', 'station_builder', 'sample_line_io.xlsx');
      const sampleProc = path.join(repoRoot, 'benchmarks', 'station_builder', 'sample_line_process.json');
      const { lintSclSource } = require(path.join(repoRoot, 'benchmarks', 'runner', 'generate-plc-harness'));
      const { writeXlsxWorkbook } = require('./lib/xlsx_io');

      const stRt = path.join(workDir, 'gw-station-rt');
      const stGw = makeGatewayClient('station-rpc', {
        D_RUNTIME_DIR: stRt,
        D_GATEWAY_CONFIG: cfgPath,
      });
      await stGw.init();

      // 1) Valid 48-point xlsx over Gateway D d_analyze(validate_io_excel + plan_station)
      const valRpc = await stGw.call('d_analyze', { action: 'validate_io_excel', file_path: sampleXlsx });
      assert(!(valRpc.result && valRpc.result.isError));
      const valParsed = parseRes(valRpc);
      assert.strictEqual(valParsed.valid, true);
      assert.strictEqual(valParsed.summary.total, 48);

      const outDir = path.join(workDir, 'station_out');
      const planRpc = await stGw.call('d_analyze', {
        action: 'plan_station',
        file_path: sampleXlsx,
        process_path: sampleProc,
        out_dir: outDir,
      });
      assert(!(planRpc.result && planRpc.result.isError));
      const planParsed = parseRes(planRpc);
      assert.strictEqual(planParsed.ok, true);
      assert.strictEqual(planParsed.staticAudit.errors, 0);
      assert.strictEqual(planParsed.specValidation.valid, true);
      assert(planParsed.hmiAlarms.alarms.length >= 10);
      assert(planParsed.hmiAlarms.alarms.every((a) => /^%DB100\.DBX\d+\.\d+$/.test(a.address)));
      assert(fs.existsSync(path.join(outDir, '05_lad_blocks', 'Main.s7dcl')));
      assert(fs.existsSync(path.join(outDir, '08_hmi_alarms', 'hmi_alarms_v20.json')));

      // Verify all generated SCL blocks & PLCSIM verify harness pass lintSclSource with 0 errors
      const bp = planParsed.blueprint;
      assert.strictEqual(bp.hardwareModules.length, 4);
      assert.deepStrictEqual(
        bp.hardwareModules.map((m) => `${m.kind}@${m.startAddress}`),
        ['DI32@0', 'DQ32@0', 'AI8@64', 'AQ4@64']
      );
      for (const sclObj of [...bp.globalDbs, ...bp.goldenScls, ...bp.instanceDbs, ...bp.stationFcs]) {
        const lintRes = lintSclSource('\uFEFF' + sclObj.scl, { label: sclObj.name });
        assert.strictEqual(lintRes.errors.length, 0, `${sclObj.name} lint errors: ${lintRes.errors.join('; ')}`);
      }
      const prodCtrlDb = bp.globalDbs.find((d) => d.name === 'DB_StationCtrl');
      const prodInputMap = bp.stationFcs.find((f) => f.name === 'FC_IO_InputMap');
      assert(prodCtrlDb && !prodCtrlDb.scl.includes('bSimMode'), 'production DB_StationCtrl must not expose bSimMode bypass');
      assert(prodInputMap && !prodInputMap.scl.includes('bSimMode'), 'production FC_IO_InputMap must not contain bSimMode bypass');
      assert(bp.verifyHarness.simInputMapScl && bp.verifyHarness.simInputMapScl.includes('"DB_StationVerify".bSimMode'));
      assert.strictEqual(lintSclSource('\uFEFF' + bp.verifyHarness.simInputMapScl, { label: 'FC_IO_InputMap_Sim' }).errors.length, 0);
      for (const vf of bp.verifyHarness.files) {
        const lintRes = lintSclSource('\uFEFF' + vf.content, { label: vf.name });
        assert.strictEqual(lintRes.errors.length, 0, `${vf.name} lint errors: ${lintRes.errors.join('; ')}`);
      }

      // 2) Dirty .xlsx fails closed and blocks plan_station
      const dirtyXlsx = path.join(workDir, 'dirty_estop.xlsx');
      writeXlsxWorkbook(dirtyXlsx, [
        {
          name: 'IO',
          rows: [
            ['变量名', '地址', '数据类型', '信号类型', '所属设备', '极性'],
            ['急停1', '%I0.0', 'Bool', 'DI', 'ESTOP', 'NO'],
            ['电机1', '%I0.0', 'Bool', 'DO', 'M01', 'NO'],
          ],
        },
      ]);
      const dirtyPlan = await stGw.call('d_analyze', { action: 'plan_station', file_path: dirtyXlsx });
      assert.strictEqual(dirtyPlan.result.isError, true);
      const dirtyPayload = parseRes(dirtyPlan);
      assert.strictEqual(dirtyPayload.blocked, true);
      assert(dirtyPayload.validation.errorCount >= 2);

      // 3) Unsafe out_dir blocked
      const unsafePlan = await stGw.call('d_analyze', {
        action: 'plan_station',
        file_path: sampleXlsx,
        out_dir: 'C:\\Windows\\System32\\tia_bad',
      });
      assert.strictEqual(unsafePlan.result.isError, true);
      assert.strictEqual(parseRes(unsafePlan).unsafe_path, true);

      await stGw.close();
      return `48-pt station synthesized, ${planParsed.hmiAlarms.alarms.length} HMI alarms, 0 SCL lint errors & dirty xlsx blocked`;
    });

    await runTest('blocks.js: Upstream B 超长响应 GetExport 自动翻页拼接 (GetBlocksWithHierarchy > 20k chars)', async () => {
      const fullHierJson = JSON.stringify({
        root: {
          name: '程序块',
          groups: [
            {
              name: 'Station1',
              groups: [],
              blocks: [
                { name: 'FB_PagedTarget', isConsistent: true, isKnowHowProtected: false, attributes: [{ name: 'Number', value: 12 }, { name: 'AutoNumber', value: true }] },
              ],
            },
          ],
          blocks: [{ name: 'Main', isConsistent: true, isKnowHowProtected: false, attributes: [] }],
        },
      });
      const splitAt = Math.floor(fullHierJson.length / 2);
      const page1 = fullHierJson.slice(0, splitAt);
      const page2 = fullHierJson.slice(splitAt);
      const getExportOffsets = [];
      const rtPaged = path.join(workDir, 'paged-export-rt');
      const mockBPaged = {
        name: 'b',
        ready: true,
        hasTool: (t) => ['GetBlocksWithHierarchy', 'GetExport', 'ExportBlock', 'ImportBlock', 'ImportPlcExternalSource', 'DeletePlcExternalSource', 'GenerateBlocksFromExternalSource', 'CompileAndDiagnosePlc', 'MoveBlockToGroup', 'DeletePlcBlock'].includes(t),
        callTool: async (t, a) => {
          if (t === 'GetBlocksWithHierarchy') {
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  message: page1,
                  meta: {
                    truncated: true,
                    exportId: 'ex_test_001',
                    offset: 0,
                    returned: page1.length,
                    totalLength: fullHierJson.length,
                    nextOffset: page1.length,
                    eof: false,
                  },
                }),
              }],
            };
          }
          if (t === 'GetExport') {
            getExportOffsets.push(a.offset);
            assert.strictEqual(a.exportId, 'ex_test_001');
            assert.strictEqual(a.offset, page1.length);
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  message: page2,
                  meta: {
                    ok: true,
                    exportId: 'ex_test_001',
                    offset: a.offset,
                    returned: page2.length,
                    totalLength: fullHierJson.length,
                    nextOffset: null,
                    eof: true,
                  },
                }),
              }],
            };
          }
          if (t === 'ExportBlock') {
            fs.mkdirSync(a.exportPath, { recursive: true });
            fs.writeFileSync(path.join(a.exportPath, 'FB_PagedTarget.xml'), '<Document><SW.Blocks.FB><AttributeList><Name>FB_PagedTarget</Name></AttributeList></SW.Blocks.FB></Document>', 'utf8');
            return { content: [{ type: 'text', text: 'exported' }] };
          }
          if (t === 'CompileAndDiagnosePlc') {
            return { content: [{ type: 'text', text: JSON.stringify({ state: 'Success', errorCount: 0, errors: [] }) }] };
          }
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
        },
      };
      const bhPaged = createBlockHandlers({
        getActive: () => 'b',
        upstreams: new Map([['b', mockBPaged]]),
        ensureUpstream: async () => mockBPaged,
        callAnyTool: (u, t, a) => u.callTool(t, a),
        ensureLockOwnership: () => {},
        audit: () => {},
        INBOX_DIR: path.join(rtPaged, 'inbox'),
        OUTBOX_DIR: path.join(rtPaged, 'outbox'),
        RUNTIME_DIR: rtPaged,
      });

      const dryPaged = parseRes(await bhPaged.handleWriteBlock({
        block: 'FB_PagedTarget',
        format: 'scl',
        plc: 'PLC_1',
        content: 'FUNCTION_BLOCK "FB_PagedTarget"\nBEGIN\nEND_FUNCTION_BLOCK\n',
      }));
      assert.strictEqual(dryPaged.preflight.exists, true);
      assert.strictEqual(dryPaged.preflight.originPath, 'Station1/FB_PagedTarget');
      assert.strictEqual(dryPaged.preflight.number, 12);
      assert.deepStrictEqual(getExportOffsets, [page1.length]);

      return `GetExport 2-page unwrap verified (${fullHierJson.length} chars)`;
    });

    await runTest('station_gen.js: 通用6步步序表(JSON) + 旧4步向后兼容 + 非法步序拦截', async () => {
      const repoRoot = path.resolve(__dirname, '..', '..', '..');
      const stationGen = require('./lib/station_gen');
      const analyzerMod = require('./lib/analyzer');
      const { lintSclSource } = require(path.join(repoRoot, 'benchmarks', 'runner', 'generate-plc-harness'));
      const sampleXlsx = path.join(repoRoot, 'benchmarks', 'station_builder', 'sample_line_io.xlsx');
      const smartSortJson = path.join(repoRoot, 'benchmarks', 'station_builder', 'smart_sort_process.json');
      const legacyJson = path.join(repoRoot, 'benchmarks', 'station_builder', 'sample_line_process.json');

      const smartCfg = JSON.parse(fs.readFileSync(smartSortJson, 'utf8'));
      const plan = stationGen.generateStationPlan({ file_path: sampleXlsx }, smartCfg);
      assert.strictEqual(plan.ok, true);
      assert.strictEqual(plan.process.sequenceMode, 'custom');
      assert.strictEqual(plan.process.sequence.steps.length, 6);
      assert.strictEqual(plan.verifyHarness.totalCases, 9);

      const seqBlock = plan.ladBlocks.find((b) => b.name === 'FB_StationSeq_LAD');
      assert(seqBlock && seqBlock.s7dclValidation && seqBlock.s7dclValidation.ok, 'FB_StationSeq_LAD .s7dcl must validate');
      assert.strictEqual(seqBlock.spec.networks.length, 20);
      assert(seqBlock.s7dcl.includes('tempCurStep'), 'Expected #tempCurStep snapshot anti-cascade');
      assert(seqBlock.s7dcl.includes('tTimeout_10 : Time := T#1200ms'), 'Expected static timeout preset variable');
      assert(seqBlock.s7dcl.includes('tonTimeout_10'), 'Expected Step 10 timeout monitor');
      assert(seqBlock.s7dcl.includes('PBox( #statStep60Edge )'), 'Expected PBox batch counting on Step 60');

      const stepTitles = seqBlock.spec.networks.map((n) => n.title);
      const i60 = stepTitles.findIndex((t) => /: 步 60\b/.test(t));
      const i50 = stepTitles.findIndex((t) => /: 步 50\b/.test(t));
      const i10 = stepTitles.findIndex((t) => /: 步 10\b/.test(t));
      const i0 = stepTitles.findIndex((t) => /: 步 0\b/.test(t));
      assert(i60 >= 0 && i50 > i60 && i10 > i50 && i0 > i10, `Transition networks must emit in descending step order, got: ${JSON.stringify(stepTitles)}`);

      const fcIn = plan.stationFcs.find((f) => f.name === 'FC_IO_InputMap');
      assert(fcIn && !/bSimMode/i.test(fcIn.scl), 'Production FC_IO_InputMap must contain zero bSimMode');
      const dbAlarms = plan.globalDbs.find((d) => d.name === 'DB_HMI_Alarms');
      assert(dbAlarms && dbAlarms.scl.includes('bSeqTimeoutFault'), 'DB_HMI_Alarms must include bSeqTimeoutFault');

      for (const blk of [...plan.globalDbs, ...plan.instanceDbs, ...plan.stationFcs]) {
        const lint = lintSclSource('\uFEFF' + blk.scl, { label: blk.name });
        assert.strictEqual(lint.errors.length, 0, `Unexpected SCL lint errors in ${blk.name}: ${lint.errors.join('; ')}`);
        const aud = analyzerMod.auditPlcCode({ content: blk.scl, language: 'SCL' });
        assert.strictEqual(aud.ok, true);
        assert.strictEqual(aud.summary.errors, 0, `Unexpected audit errors in ${blk.name}`);
      }

      // 100% backward compatible with legacy sample_line_process.json
      const legacyCfg = JSON.parse(fs.readFileSync(legacyJson, 'utf8'));
      const legacyPlan = stationGen.generateStationPlan({ file_path: sampleXlsx }, legacyCfg);
      assert.strictEqual(legacyPlan.ok, true);
      assert.strictEqual(legacyPlan.process.sequenceMode, 'legacy');
      assert.strictEqual(legacyPlan.verifyHarness.totalCases, 7);

      // Fail-closed invalid sequences
      const dupPlan = stationGen.generateStationPlan(
        { file_path: sampleXlsx },
        { stationName: 'DupTest', sequence: { startStep: 10, steps: [
          { step: 10, name: 'A', actions: [{ motor_fwd: 'M01' }], transitions: [{ when: { sensor: '上料入口光电传感器', state: true }, next: 20 }] },
          { step: 10, name: 'B', actions: [], transitions: [{ when: 'always', next: 10 }] },
        ] } }
      );
      assert.strictEqual(dupPlan.ok, false);
      assert.strictEqual(dupPlan.blocked, true);

      const badTargetPlan = stationGen.generateStationPlan(
        { file_path: sampleXlsx },
        { stationName: 'BadTarget', sequence: { startStep: 10, steps: [
          { step: 10, name: 'A', actions: [], transitions: [{ when: 'always', next: 999 }] },
        ] } }
      );
      assert.strictEqual(badTargetPlan.ok, false);
      assert.strictEqual(badTargetPlan.blocked, true);

      const badEquipPlan = stationGen.generateStationPlan(
        { file_path: sampleXlsx },
        { stationName: 'BadEquip', sequence: { startStep: 10, steps: [
          { step: 10, name: 'A', actions: [{ motor_fwd: 'M99_NotExist' }], transitions: [{ when: 'always', next: 10 }] },
        ] } }
      );
      assert.strictEqual(badEquipPlan.ok, false);
      assert.strictEqual(badEquipPlan.blocked, true);

      return '6-step custom sequence + legacy backward compatibility + fail-closed validation verified';
    });

    await runTest('xlsx_io.js & station_gen.js: Excel「工艺步序」页解析与无需JSON整站生成', async () => {
      const repoRoot = path.resolve(__dirname, '..', '..', '..');
      const xlsxIo = require('./lib/xlsx_io');
      const stationGen = require('./lib/station_gen');
      const sampleXlsx = path.join(repoRoot, 'benchmarks', 'station_builder', 'sample_line_io.xlsx');
      const wb = xlsxIo.readXlsxWorkbook(sampleXlsx);

      const seqRows = [
        ['步号', '步骤名称', '并行动作', '跳转条件', '下一步', '超时时间', '批次计数', '说明'],
        ['10', 'Excel上料等待', 'M01:正转; CYL03:缩回', '传感器:上料入口光电传感器=1', '20', '1.5s', '否', '入口检测'],
        ['20', 'Excel夹紧定位', 'CYL01:伸出; CYL03:伸出; aux:工位照明灯控制', '伸出到位:CYL01 & 传感器:加工工位到位光电=1', '30', '1200ms', '否', '并行定位'],
        ['30', 'Excel主轴检测分支', 'CYL01:伸出; M02:正转', '延时:300ms & 传感器:成品高度检测光电=1', '40', '', '否', '合格分支'],
        ['30', 'Excel主轴检测分支', '', '延时:300ms & 传感器:成品高度检测光电=0', '50', '', '否', '剔除分支'],
        ['40', 'Excel合格出料', 'CYL01:缩回; CYL03:缩回; M03:正转', '延时:200ms', '60', '', '否', '合格品流转'],
        ['50', 'Excel剔除推料', 'CYL01:缩回; CYL02:伸出', '伸出到位:CYL02', '60', '1000ms', '否', '不良剔除'],
        ['60', 'Excel复位计数', 'CYL02:缩回', '无条件', '10', '', '是', '完成一轮计数'],
      ];
      const procXlsxPath = path.join(workDir, 'station_with_process_sheet.xlsx');
      xlsxIo.writeXlsxWorkbook(procXlsxPath, [...wb.sheets, { name: '工艺步序', rows: seqRows }]);

      const val = xlsxIo.validateIoExcel({ file_path: procXlsxPath });
      assert.strictEqual(val.valid, true, `Excel validation failed: ${JSON.stringify(val.violations)}`);
      assert.strictEqual(val.hasProcessSequence, true, 'Expected hasProcessSequence=true');
      const parsedVal = xlsxIo.parseAndValidateIo({ file_path: procXlsxPath });
      assert(parsedVal.processSequence && parsedVal.processSequence.steps.length === 6, 'Expected 6 steps parsed from Excel process sheet');

      const planFromExcel = stationGen.generateStationPlan({ file_path: procXlsxPath }, { stationName: 'ExcelSeq_Station' });
      assert.strictEqual(planFromExcel.ok, true);
      assert.strictEqual(planFromExcel.process.sequenceMode, 'custom');
      assert.strictEqual(planFromExcel.verifyHarness.totalCases, 9);
      for (const b of planFromExcel.ladBlocks) {
        assert.strictEqual(b.s7dclValidation.ok, true, `LAD validation failed for ${b.name}`);
      }

      return 'Excel process sheet parsed cleanly (6 steps, branch + timeout + custom LAD validated)';
    });

    await runTest('analyzer.js decode_xml: 定时器/计数器/算术/定标/Sr-Rs/FB与FC Call 逆向解码', async () => {
      const analyzerMod = require('./lib/analyzer');
      const simaticXml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<Document>',
        '  <SW.Blocks.FB ID="0">',
        '    <AttributeList><Name>FB_DecodeUnit</Name><ProgrammingLanguage>LAD</ProgrammingLanguage><MemoryLayout>Optimized</MemoryLayout></AttributeList>',
        '    <ObjectList>',
        '      <SW.Blocks.CompileUnit ID="1" CompositionName="CompileUnits"><AttributeList><NetworkSource><FlgNet xmlns="http://www.siemens.com/automation/Openness/SW/NetworkSource/FlgNet/v4">',
        '        <Parts>',
        '          <Access Scope="LocalVariable" UId="21"><Symbol><Component Name="bEn"/></Symbol></Access>',
        '          <Access Scope="LiteralConstant" UId="22"><Constant><ConstantType>Time</ConstantType><ConstantValue>T#500ms</ConstantValue></Constant></Access>',
        '          <Access Scope="LocalVariable" UId="23"><Symbol><Component Name="bOutTon"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="24"><Symbol><Component Name="bPulse"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="25"><Symbol><Component Name="statEdge"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="26"><Symbol><Component Name="bRst"/></Symbol></Access>',
        '          <Access Scope="LiteralConstant" UId="27"><Constant><ConstantType>Int</ConstantType><ConstantValue>10</ConstantValue></Constant></Access>',
        '          <Access Scope="LocalVariable" UId="28"><Symbol><Component Name="cntVal"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="29"><Symbol><Component Name="bCtuQ"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="30"><Symbol><Component Name="bCd"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="31"><Symbol><Component Name="bLd"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="32"><Symbol><Component Name="bCtudUp"/></Symbol></Access>',
        '          <Part Name="Contact" UId="40"/>',
        '          <Part Name="TON" Version="1.0" UId="41"><Instance Scope="LocalVariable" UId="42"><Component Name="ton1"/></Instance></Part>',
        '          <Part Name="Coil" UId="43"/>',
        '          <Part Name="Contact" UId="44"/>',
        '          <Part Name="PBox" UId="45"/>',
        '          <Part Name="CTU" Version="1.0" UId="46"><Instance Scope="LocalVariable" UId="47"><Component Name="ctu1"/></Instance></Part>',
        '          <Part Name="Coil" UId="48"/>',
        '          <Part Name="CTUD" Version="1.0" UId="49"><Instance Scope="LocalVariable" UId="50"><Component Name="ctud1"/></Instance></Part>',
        '          <Part Name="Coil" UId="51"/>',
        '        </Parts>',
        '        <Wires>',
        '          <Wire UId="60"><Powerrail/><NameCon UId="40" Name="in"/></Wire>',
        '          <Wire UId="61"><IdentCon UId="21"/><NameCon UId="40" Name="operand"/></Wire>',
        '          <Wire UId="62"><NameCon UId="40" Name="out"/><NameCon UId="41" Name="IN"/></Wire>',
        '          <Wire UId="63"><IdentCon UId="22"/><NameCon UId="41" Name="PT"/></Wire>',
        '          <Wire UId="64"><NameCon UId="41" Name="Q"/><NameCon UId="43" Name="in"/></Wire>',
        '          <Wire UId="65"><IdentCon UId="23"/><NameCon UId="43" Name="operand"/></Wire>',
        '          <Wire UId="66"><Powerrail/><NameCon UId="44" Name="in"/></Wire>',
        '          <Wire UId="67"><IdentCon UId="24"/><NameCon UId="44" Name="operand"/></Wire>',
        '          <Wire UId="68"><NameCon UId="44" Name="out"/><NameCon UId="45" Name="in"/></Wire>',
        '          <Wire UId="69"><IdentCon UId="25"/><NameCon UId="45" Name="bit"/></Wire>',
        '          <Wire UId="70"><NameCon UId="45" Name="out"/><NameCon UId="46" Name="CU"/></Wire>',
        '          <Wire UId="71"><IdentCon UId="26"/><NameCon UId="46" Name="R"/></Wire>',
        '          <Wire UId="72"><IdentCon UId="27"/><NameCon UId="46" Name="PV"/></Wire>',
        '          <Wire UId="73"><NameCon UId="46" Name="CV"/><IdentCon UId="28"/></Wire>',
        '          <Wire UId="74"><NameCon UId="46" Name="Q"/><NameCon UId="48" Name="in"/></Wire>',
        '          <Wire UId="75"><IdentCon UId="29"/><NameCon UId="48" Name="operand"/></Wire>',
        '          <Wire UId="76"><Powerrail/><NameCon UId="49" Name="CU"/></Wire>',
        '          <Wire UId="77"><IdentCon UId="30"/><NameCon UId="49" Name="CD"/></Wire>',
        '          <Wire UId="78"><IdentCon UId="26"/><NameCon UId="49" Name="R"/></Wire>',
        '          <Wire UId="79"><IdentCon UId="31"/><NameCon UId="49" Name="LD"/></Wire>',
        '          <Wire UId="80"><IdentCon UId="27"/><NameCon UId="49" Name="PV"/></Wire>',
        '          <Wire UId="81"><NameCon UId="49" Name="QU"/><NameCon UId="51" Name="in"/></Wire>',
        '          <Wire UId="82"><IdentCon UId="32"/><NameCon UId="51" Name="operand"/></Wire>',
        '        </Wires>',
        '      </FlgNet></NetworkSource></AttributeList></SW.Blocks.CompileUnit>',
        '      <SW.Blocks.CompileUnit ID="2" CompositionName="CompileUnits"><AttributeList><NetworkSource><FlgNet xmlns="http://www.siemens.com/automation/Openness/SW/NetworkSource/FlgNet/v4">',
        '        <Parts>',
        '          <Access Scope="LiteralConstant" UId="101"><Constant><ConstantType>Int</ConstantType><ConstantValue>0</ConstantValue></Constant></Access>',
        '          <Access Scope="LocalVariable" UId="102"><Symbol><Component Name="rawAi"/></Symbol></Access>',
        '          <Access Scope="LiteralConstant" UId="103"><Constant><ConstantType>Int</ConstantType><ConstantValue>27648</ConstantValue></Constant></Access>',
        '          <Access Scope="LocalVariable" UId="104"><Symbol><Component Name="normVal"/></Symbol></Access>',
        '          <Access Scope="LiteralConstant" UId="105"><Constant><ConstantType>Real</ConstantType><ConstantValue>100.0</ConstantValue></Constant></Access>',
        '          <Access Scope="LocalVariable" UId="106"><Symbol><Component Name="scaledVal"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="107"><Symbol><Component Name="a"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="108"><Symbol><Component Name="b"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="109"><Symbol><Component Name="sum"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="110"><Symbol><Component Name="rOut"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="111"><Symbol><Component Name="bEn"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="112"><Symbol><Component Name="statLatch"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="113"><Symbol><Component Name="bRst"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="114"><Symbol><Component Name="bLatchQ"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="115"><Symbol><Component Name="bCmpQ"/></Symbol></Access>',
        '          <Access Scope="LocalVariable" UId="116"><Symbol><Component Name="iRet"/></Symbol></Access>',
        '          <Part Name="Normalize" UId="120"/>',
        '          <Part Name="Scale_X" UId="121"/>',
        '          <Part Name="Add" UId="122"/>',
        '          <Part Name="Convert" UId="123"/>',
        '          <Part Name="Contact" UId="124"/>',
        '          <Part Name="Ge" UId="125"/>',
        '          <Part Name="Coil" UId="126"/>',
        '          <Part Name="Contact" UId="127"/>',
        '          <Part Name="Sr" UId="128"/>',
        '          <Part Name="Coil" UId="129"/>',
        '          <Call UId="130"><CallInfo Name="FC_SubHelper" BlockType="FC"><Parameter Name="in1" Section="Input" Type="Int"/><Parameter Name="ioVal" Section="InOut" Type="Int"/><Parameter Name="out1" Section="Output" Type="Int"/><Parameter Name="Ret_Val" Section="Return" Type="Int"/></CallInfo></Call>',
        '        </Parts>',
        '        <Wires>',
        '          <Wire UId="140"><Powerrail/><NameCon UId="120" Name="en"/></Wire>',
        '          <Wire UId="141"><IdentCon UId="101"/><NameCon UId="120" Name="min"/></Wire>',
        '          <Wire UId="142"><IdentCon UId="102"/><NameCon UId="120" Name="value"/></Wire>',
        '          <Wire UId="143"><IdentCon UId="103"/><NameCon UId="120" Name="max"/></Wire>',
        '          <Wire UId="144"><NameCon UId="120" Name="out"/><IdentCon UId="104"/></Wire>',
        '          <Wire UId="145"><NameCon UId="120" Name="eno"/><NameCon UId="121" Name="en"/></Wire>',
        '          <Wire UId="146"><IdentCon UId="101"/><NameCon UId="121" Name="min"/></Wire>',
        '          <Wire UId="147"><IdentCon UId="104"/><NameCon UId="121" Name="value"/></Wire>',
        '          <Wire UId="148"><IdentCon UId="105"/><NameCon UId="121" Name="max"/></Wire>',
        '          <Wire UId="149"><NameCon UId="121" Name="out"/><IdentCon UId="106"/></Wire>',
        '          <Wire UId="150"><Powerrail/><NameCon UId="122" Name="en"/></Wire>',
        '          <Wire UId="151"><IdentCon UId="107"/><NameCon UId="122" Name="in1"/></Wire>',
        '          <Wire UId="152"><IdentCon UId="108"/><NameCon UId="122" Name="in2"/></Wire>',
        '          <Wire UId="153"><NameCon UId="122" Name="out"/><IdentCon UId="109"/></Wire>',
        '          <Wire UId="154"><Powerrail/><NameCon UId="123" Name="en"/></Wire>',
        '          <Wire UId="155"><IdentCon UId="109"/><NameCon UId="123" Name="in"/></Wire>',
        '          <Wire UId="156"><NameCon UId="123" Name="out"/><IdentCon UId="110"/></Wire>',
        '          <Wire UId="157"><Powerrail/><NameCon UId="124" Name="in"/></Wire>',
        '          <Wire UId="158"><IdentCon UId="111"/><NameCon UId="124" Name="operand"/></Wire>',
        '          <Wire UId="159"><NameCon UId="124" Name="out"/><NameCon UId="125" Name="pre"/></Wire>',
        '          <Wire UId="160"><IdentCon UId="107"/><NameCon UId="125" Name="in1"/></Wire>',
        '          <Wire UId="161"><IdentCon UId="101"/><NameCon UId="125" Name="in2"/></Wire>',
        '          <Wire UId="162"><NameCon UId="125" Name="out"/><NameCon UId="126" Name="in"/></Wire>',
        '          <Wire UId="163"><IdentCon UId="115"/><NameCon UId="126" Name="operand"/></Wire>',
        '          <Wire UId="164"><Powerrail/><NameCon UId="127" Name="in"/></Wire>',
        '          <Wire UId="165"><IdentCon UId="111"/><NameCon UId="127" Name="operand"/></Wire>',
        '          <Wire UId="166"><NameCon UId="127" Name="out"/><NameCon UId="128" Name="s"/></Wire>',
        '          <Wire UId="167"><IdentCon UId="112"/><NameCon UId="128" Name="operand"/></Wire>',
        '          <Wire UId="168"><IdentCon UId="113"/><NameCon UId="128" Name="r1"/></Wire>',
        '          <Wire UId="169"><NameCon UId="128" Name="q"/><NameCon UId="129" Name="in"/></Wire>',
        '          <Wire UId="170"><IdentCon UId="114"/><NameCon UId="129" Name="operand"/></Wire>',
        '          <Wire UId="171"><Powerrail/><NameCon UId="130" Name="en"/></Wire>',
        '          <Wire UId="172"><IdentCon UId="107"/><NameCon UId="130" Name="in1"/></Wire>',
        '          <Wire UId="173"><IdentCon UId="108"/><NameCon UId="130" Name="ioVal"/></Wire>',
        '          <Wire UId="174"><NameCon UId="130" Name="out1"/><IdentCon UId="109"/></Wire>',
        '          <Wire UId="175"><NameCon UId="130" Name="Ret_Val"/><IdentCon UId="116"/></Wire>',
        '        </Wires>',
        '      </FlgNet></NetworkSource></AttributeList></SW.Blocks.CompileUnit>',
        '    </ObjectList>',
        '  </SW.Blocks.FB>',
        '</Document>',
      ].join('\n');

      const dec = analyzerMod.decodeSimaticMl({ content: simaticXml });
      assert.strictEqual(dec.ok, true);
      assert.strictEqual(dec.unfoldedParts.length, 0, `Expected 0 unfoldedParts, got ${JSON.stringify(dec.unfoldedParts)}`);
      for (const tok of [
        '#ton1(',
        'R_EDGE(mem := #statEdge)',
        '#ctu1(',
        '#ctud1(',
        'NORM_X(',
        'SCALE_X(',
        '(#a + #b)',
        'CONVERT(',
        '(#bEn AND (#a >= 0))',
        '(* SR UId=128 *)',
        '"FC_SubHelper"(',
        'ioVal := #b',
        'out1 => #sum',
        '#iRet := "FC_SubHelper"',
      ]) {
        assert(dec.pseudoScl.includes(tok), `Missing decoded token "${tok}" in:\n${dec.pseudoScl}`);
      }

      return 'decode_xml verified TON/CTU/CTUD/PBox/Normalize/Scale_X/Add/Convert/Ge+pre/Sr/FC Call (0 unfoldedParts)';
    });

    await runTest('analyzer.js decode_xml: 省略未连线可选引脚(:= ?)与消除 Network N 重复标题前缀', async () => {
      const analyzerMod = require('./lib/analyzer');
      const polishXml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<Document>',
        '  <SW.Blocks.FB ID="0">',
        '    <AttributeList><Name>FB_DecodePolish</Name><ProgrammingLanguage>LAD</ProgrammingLanguage><MemoryLayout>Optimized</MemoryLayout></AttributeList>',
        '    <ObjectList>',
        '      <SW.Blocks.CompileUnit ID="1" CompositionName="CompileUnits">',
        '        <AttributeList><NetworkSource><FlgNet xmlns="http://www.siemens.com/automation/Openness/SW/NetworkSource/FlgNet/v4">',
        '          <Parts>',
        '            <Access Scope="LocalVariable" UId="10"><Symbol><Component Name="enCmd"/></Symbol></Access>',
        '            <Access Scope="LocalVariable" UId="11"><Symbol><Component Name="rstCmd"/></Symbol></Access>',
        '            <Access Scope="LocalVariable" UId="12"><Symbol><Component Name="delayPt"/></Symbol></Access>',
        '            <Access Scope="LocalVariable" UId="13"><Symbol><Component Name="tonrQ"/></Symbol></Access>',
        '            <Access Scope="LocalVariable" UId="14"><Symbol><Component Name="tonrOptQ"/></Symbol></Access>',
        '            <Part Name="TONR" Version="1.0" UId="20"><Instance Scope="LocalVariable" UId="21"><Component Name="tonrWired"/></Instance></Part>',
        '            <Part Name="Coil" UId="22"/>',
        '            <Part Name="TONR" Version="1.0" UId="23"><Instance Scope="LocalVariable" UId="24"><Component Name="tonrUnwired"/></Instance></Part>',
        '            <Part Name="Coil" UId="25"/>',
        '          </Parts>',
        '          <Wires>',
        '            <Wire UId="30"><IdentCon UId="10"/><NameCon UId="20" Name="IN"/></Wire>',
        '            <Wire UId="31"><IdentCon UId="11"/><NameCon UId="20" Name="R"/></Wire>',
        '            <Wire UId="32"><IdentCon UId="12"/><NameCon UId="20" Name="PT"/></Wire>',
        '            <Wire UId="33"><NameCon UId="20" Name="Q"/><NameCon UId="22" Name="in"/></Wire>',
        '            <Wire UId="34"><IdentCon UId="13"/><NameCon UId="22" Name="operand"/></Wire>',
        '            <Wire UId="35"><IdentCon UId="10"/><NameCon UId="23" Name="IN"/></Wire>',
        '            <Wire UId="36"><OpenCon UId="99"/><NameCon UId="23" Name="R"/></Wire>',
        '            <Wire UId="37"><IdentCon UId="12"/><NameCon UId="23" Name="PT"/></Wire>',
        '            <Wire UId="38"><NameCon UId="23" Name="Q"/><NameCon UId="25" Name="in"/></Wire>',
        '            <Wire UId="39"><IdentCon UId="14"/><NameCon UId="25" Name="operand"/></Wire>',
        '          </Wires>',
        '        </FlgNet></NetworkSource></AttributeList>',
        '        <ObjectList><MultilingualText ID="2" CompositionName="Title"><ObjectList><MultilingualTextItem ID="3" CompositionName="Items"><AttributeList><Culture>zh-CN</Culture><Text>Network 1: 定时器 TON 与 TONR</Text></AttributeList></MultilingualTextItem></ObjectList></MultilingualText></ObjectList>',
        '      </SW.Blocks.CompileUnit>',
        '      <SW.Blocks.CompileUnit ID="4" CompositionName="CompileUnits">',
        '        <AttributeList><NetworkSource><FlgNet xmlns="http://www.siemens.com/automation/Openness/SW/NetworkSource/FlgNet/v4">',
        '          <Parts>',
        '            <Access Scope="LocalVariable" UId="40"><Symbol><Component Name="pulseIn"/></Symbol></Access>',
        '            <Access Scope="LocalVariable" UId="41"><Symbol><Component Name="downCmd"/></Symbol></Access>',
        '            <Access Scope="LiteralConstant" UId="42"><Constant><ConstantType>Int</ConstantType><ConstantValue>8</ConstantValue></Constant></Access>',
        '            <Access Scope="LocalVariable" UId="43"><Symbol><Component Name="quWired"/></Symbol></Access>',
        '            <Access Scope="LocalVariable" UId="44"><Symbol><Component Name="quUnwired"/></Symbol></Access>',
        '            <Part Name="CTUD" Version="1.0" UId="50"><Instance Scope="LocalVariable" UId="51"><Component Name="ctudWired"/></Instance></Part>',
        '            <Part Name="Coil" UId="52"/>',
        '            <Part Name="CTUD" Version="1.0" UId="53"><Instance Scope="LocalVariable" UId="54"><Component Name="ctudUnwired"/></Instance></Part>',
        '            <Part Name="Coil" UId="55"/>',
        '          </Parts>',
        '          <Wires>',
        '            <Wire UId="60"><IdentCon UId="40"/><NameCon UId="50" Name="CU"/></Wire>',
        '            <Wire UId="61"><IdentCon UId="41"/><NameCon UId="50" Name="CD"/></Wire>',
        '            <Wire UId="62"><IdentCon UId="42"/><NameCon UId="50" Name="PV"/></Wire>',
        '            <Wire UId="63"><NameCon UId="50" Name="QU"/><NameCon UId="52" Name="in"/></Wire>',
        '            <Wire UId="64"><IdentCon UId="43"/><NameCon UId="52" Name="operand"/></Wire>',
        '            <Wire UId="65"><IdentCon UId="40"/><NameCon UId="53" Name="CU"/></Wire>',
        '            <Wire UId="66"><OpenCon UId="98"/><NameCon UId="53" Name="CD"/></Wire>',
        '            <Wire UId="67"><IdentCon UId="42"/><NameCon UId="53" Name="PV"/></Wire>',
        '            <Wire UId="68"><NameCon UId="53" Name="QU"/><NameCon UId="55" Name="in"/></Wire>',
        '            <Wire UId="69"><IdentCon UId="44"/><NameCon UId="55" Name="operand"/></Wire>',
        '          </Wires>',
        '        </FlgNet></NetworkSource></AttributeList>',
        '      </SW.Blocks.CompileUnit>',
        '      <SW.Blocks.CompileUnit ID="5" CompositionName="CompileUnits">',
        '        <AttributeList><NetworkSource><FlgNet xmlns="http://www.siemens.com/automation/Openness/SW/NetworkSource/FlgNet/v4">',
        '          <Parts>',
        '            <Access Scope="LocalVariable" UId="70"><Symbol><Component Name="enCmd"/></Symbol></Access>',
        '            <Access Scope="LocalVariable" UId="71"><Symbol><Component Name="outSum"/></Symbol></Access>',
        '            <Call UId="72"><CallInfo Name="FC_OptionalCall" BlockType="FC"><Parameter Name="inReq" Section="Input" Type="Int"/><Parameter Name="inOpt" Section="Input" Type="Int"/><Parameter Name="outVal" Section="Output" Type="Int"/></CallInfo></Call>',
        '          </Parts>',
        '          <Wires>',
        '            <Wire UId="80"><Powerrail/><NameCon UId="72" Name="en"/></Wire>',
        '            <Wire UId="81"><IdentCon UId="70"/><NameCon UId="72" Name="inReq"/></Wire>',
        '            <Wire UId="82"><NameCon UId="72" Name="outVal"/><IdentCon UId="71"/></Wire>',
        '          </Wires>',
        '        </FlgNet></NetworkSource></AttributeList>',
        '        <ObjectList><MultilingualText ID="6" CompositionName="Title"><ObjectList><MultilingualTextItem ID="7" CompositionName="Items"><AttributeList><Culture>zh-CN</Culture><Text>模拟量定标与调用</Text></AttributeList></MultilingualTextItem></ObjectList></MultilingualText></ObjectList>',
        '      </SW.Blocks.CompileUnit>',
        '    </ObjectList>',
        '  </SW.Blocks.FB>',
        '</Document>',
      ].join('\n');

      const dec = analyzerMod.decodeSimaticMl({ content: polishXml });
      assert.strictEqual(dec.ok, true);
      assert.strictEqual(dec.unfoldedParts.length, 0, `Expected 0 unfoldedParts, got ${JSON.stringify(dec.unfoldedParts)}`);
      assert(!dec.pseudoScl.includes(':= ?'), `Unexpected ":= ?" in decoded pseudoScl:\n${dec.pseudoScl}`);
      assert(!dec.pseudoScl.includes('Network 1: Network 1'), `Duplicate Network 1 prefix:\n${dec.pseudoScl}`);
      assert(!dec.pseudoScl.includes('Network 2: Network 2'), `Duplicate Network 2 prefix:\n${dec.pseudoScl}`);
      assert(dec.pseudoScl.includes('// Network 1: 定时器 TON 与 TONR'), `Missing Network 1 header:\n${dec.pseudoScl}`);
      assert(dec.pseudoScl.includes('// Network 2\n'), `Missing Network 2 fallback header:\n${dec.pseudoScl}`);
      assert(dec.pseudoScl.includes('// Network 3: 模拟量定标与调用'), `Missing Network 3 header:\n${dec.pseudoScl}`);
      assert(dec.pseudoScl.includes('#tonrWired(IN := #enCmd, R := #rstCmd, PT := #delayPt);'), `Expected wired TONR.R:\n${dec.pseudoScl}`);
      assert(dec.pseudoScl.includes('#tonrUnwired(IN := #enCmd, PT := #delayPt);'), `Expected unwired TONR.R omitted:\n${dec.pseudoScl}`);
      assert(dec.pseudoScl.includes('#ctudWired(CU := #pulseIn, CD := #downCmd, PV := 8);'), `Expected wired CTUD.CD:\n${dec.pseudoScl}`);
      assert(dec.pseudoScl.includes('#ctudUnwired(CU := #pulseIn, PV := 8);'), `Expected unwired CTUD.CD omitted:\n${dec.pseudoScl}`);
      assert(dec.pseudoScl.includes('"FC_OptionalCall"(inReq := #enCmd, outVal => #outSum);'), `Expected unwired optional Call input omitted:\n${dec.pseudoScl}`);

      return 'decode_xml omitted unwired optional pins (no := ?) & deduplicated Network N headers';
    });

    await runTest('analyzer.js redteam_audit & impact: 存量工程混合目录体检与 XML 写追踪', async () => {
      const analyzerMod = require('./lib/analyzer');
      const rtDir = path.join(workDir, 'legacy_redteam_proj');
      fs.mkdirSync(rtDir, { recursive: true });

      const dbStdXml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<Document><SW.Blocks.GlobalDB ID="0"><AttributeList>',
        '  <Name>DB_StdLegacy</Name><MemoryLayout>Standard</MemoryLayout>',
        '</AttributeList></SW.Blocks.GlobalDB></Document>',
      ].join('\n');
      fs.writeFileSync(path.join(rtDir, 'DB_StdLegacy.xml'), dbStdXml, 'utf8');

      const fcDoubleCoilXml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<Document><SW.Blocks.FC ID="0"><AttributeList><Name>FC_LegacyBad</Name><ProgrammingLanguage>LAD</ProgrammingLanguage><MemoryLayout>Optimized</MemoryLayout></AttributeList>',
        '<ObjectList><SW.Blocks.CompileUnit ID="1" CompositionName="CompileUnits"><AttributeList><NetworkSource><FlgNet xmlns="http://www.siemens.com/automation/Openness/SW/NetworkSource/FlgNet/v4">',
        '  <Parts>',
        '    <Access Scope="GlobalVariable" UId="20"><Symbol><Component Name="DB_StdLegacy"/><Component Name="Flag"/></Symbol></Access>',
        '    <Access Scope="LiteralConstant" UId="21"><Constant><ConstantType>Int</ConstantType><ConstantValue>1</ConstantValue></Constant></Access>',
        '    <Access Scope="GlobalVariable" UId="22"><Symbol><Component Name="DB_StdLegacy"/><Component Name="Val"/></Symbol></Access>',
        '    <Part Name="Coil" UId="30"/>',
        '    <Part Name="Coil" UId="31"/>',
        '    <Part Name="Move" UId="32"/>',
        '  </Parts>',
        '  <Wires>',
        '    <Wire UId="40"><Powerrail/><NameCon UId="30" Name="in"/></Wire>',
        '    <Wire UId="41"><IdentCon UId="20"/><NameCon UId="30" Name="operand"/></Wire>',
        '    <Wire UId="42"><Powerrail/><NameCon UId="31" Name="in"/></Wire>',
        '    <Wire UId="43"><IdentCon UId="20"/><NameCon UId="31" Name="operand"/></Wire>',
        '    <Wire UId="44"><Powerrail/><NameCon UId="32" Name="en"/></Wire>',
        '    <Wire UId="45"><IdentCon UId="21"/><NameCon UId="32" Name="in"/></Wire>',
        '    <Wire UId="46"><NameCon UId="32" Name="out1"/><IdentCon UId="22"/></Wire>',
        '  </Wires>',
        '</FlgNet></NetworkSource></AttributeList></SW.Blocks.CompileUnit></ObjectList></SW.Blocks.FC></Document>',
      ].join('\n');
      fs.writeFileSync(path.join(rtDir, 'FC_LegacyBad.xml'), fcDoubleCoilXml, 'utf8');

      const ob1Xml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<Document><SW.Blocks.OB ID="0"><AttributeList><Name>Main</Name><ProgrammingLanguage>LAD</ProgrammingLanguage><MemoryLayout>Optimized</MemoryLayout></AttributeList>',
        '<ObjectList><SW.Blocks.CompileUnit ID="1" CompositionName="CompileUnits"><AttributeList><NetworkSource><FlgNet xmlns="http://www.siemens.com/automation/Openness/SW/NetworkSource/FlgNet/v4">',
        '  <Parts><Call UId="10"><CallInfo Name="FC_LegacyBad" BlockType="FC"/></Call></Parts>',
        '  <Wires><Wire UId="11"><Powerrail/><NameCon UId="10" Name="en"/></Wire></Wires>',
        '</FlgNet></NetworkSource></AttributeList></SW.Blocks.CompileUnit></ObjectList></SW.Blocks.OB></Document>',
      ].join('\n');
      fs.writeFileSync(path.join(rtDir, 'Main.xml'), ob1Xml, 'utf8');

      fs.writeFileSync(
        path.join(rtDir, 'FB_OrphanLegacy.scl'),
        'FUNCTION_BLOCK "FB_OrphanLegacy"\nVERSION : 0.1\nBEGIN\n    "DB_StdLegacy".Flag := TRUE;\nEND_FUNCTION_BLOCK\n',
        'utf8'
      );

      const rt = analyzerMod.redteamAuditProject({ dir: rtDir });
      assert.strictEqual(rt.ok, true);
      assert(typeof rt.summaryMarkdown === 'string' && rt.summaryMarkdown.includes('红队体检报告'), 'Expected Chinese redteam markdown summary');
      const rules = new Set(rt.findings.map((f) => f.rule));
      assert(rules.has('xml-double-coil'), `Expected xml-double-coil, got ${[...rules].join(',')}`);
      assert(rules.has('standard-access-db'), `Expected standard-access-db, got ${[...rules].join(',')}`);
      assert(rules.has('orphan-block'), `Expected orphan-block, got ${[...rules].join(',')}`);

      const imp = analyzerMod.analyzeReferencesAndImpact({ dir: rtDir, target: 'DB_StdLegacy.Val' });
      assert.strictEqual(imp.ok, true);
      const valRefs = (imp.targetImpact && imp.targetImpact.symbolReferences && imp.targetImpact.symbolReferences['DB_StdLegacy.Val']) || [];
      assert(valRefs.some((w) => w.block === 'FC_LegacyBad' && w.access === 'Write'), `Expected XML Move write tracking, got ${JSON.stringify(valRefs)}`);

      return `redteam_audit verified (${rt.findings.length} findings, impact valRefs=${valRefs.length})`;
    });
  } finally {
    for (const fn of cleanupHooks) {
      try {
        await fn();
      } catch {}
    }
    try {
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n===== 离线单测结果: ${results.length - failed.length}/${results.length} 通过 =====`);
  if (failed.length) {
    console.log('失败项: ' + failed.map((f) => f.name).join(' | '));
    process.exit(1);
  }
  process.exit(0);
})();
