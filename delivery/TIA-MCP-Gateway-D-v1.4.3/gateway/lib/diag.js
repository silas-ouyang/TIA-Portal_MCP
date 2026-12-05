'use strict';
/*
 * gateway/lib/diag.js — 统一诊断面板 d_diag：
 *  1) 当前已连接 TIA 上游在线状态（GetOnlineState / GetPlcRunStateS7 / get_plc_status）
 *  2) 可选西门子 PLC Web API（/api/jsonrpc：Api.Login / Plc.ReadOperatingMode / DiagnosticBuffer.Browse / PlcProgram.Browse / PlcProgram.Read / Alarms.Browse / Api.Logout）
 *  3) 本地 pending_recovery.json 与 runtime/d.log 结构化审计日志尾部
 */

const fs = require('fs');
const https = require('https');
const { config, ok, fail, textOf, isToolFailure, parseLoose } = require('./utils');
const { computeAuditEntryHash } = require('./lock');
const { normalizeAllowedOnlineTargets, checkOnlineTargetAllowed } = require('./safety');

const SAFE_HOST_RE = /^[A-Za-z0-9._:\[\]-]{1,128}$/;

function clampInt(val, def, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function validatePlcHost(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || !SAFE_HOST_RE.test(s) || s.includes('..')) {
    throw new Error(`非法 plc_ip："${s}"（仅允许 IP / 主机名及可选 :port，禁止路径或特殊字符）`);
  }
  return s;
}

function splitHostPort(hostStr) {
  // 支持 IPv4、域名、host:port 或 [::1]:8443
  if (hostStr.startsWith('[')) {
    const m = hostStr.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!m) throw new Error(`非法 IPv6 plc_ip："${hostStr}"`);
    return { hostname: m[1], port: m[2] ? Number(m[2]) : 443 };
  }
  const colonIdx = hostStr.lastIndexOf(':');
  if (colonIdx > 0 && hostStr.indexOf(':') === colonIdx) {
    const portPart = hostStr.slice(colonIdx + 1);
    if (/^\d+$/.test(portPart)) {
      return { hostname: hostStr.slice(0, colonIdx), port: Number(portPart) };
    }
  }
  return { hostname: hostStr, port: 443 };
}

function buildUsageSummary(parsed) {
  const today = new Date().toISOString().slice(0, 10);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return {
      today,
      todayCount: 0,
      totalCount: 0,
      errorCount: 0,
      byDay: [],
      byTool: {},
    };
  }
  const dayMap = new Map();
  const byTool = {};
  let todayCount = 0;
  let errorCount = 0;
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const isErr = entry.ok === false || Boolean(entry.error);
    if (isErr) errorCount++;
    const day = typeof entry.ts === 'string' && /^\d{4}-\d{2}-\d{2}/.test(entry.ts) ? entry.ts.slice(0, 10) : null;
    if (day) {
      if (day === today) todayCount++;
      const d = dayMap.get(day) || { date: day, count: 0, errors: 0 };
      d.count++;
      if (isErr) d.errors++;
      dayMap.set(day, d);
    }
    const key = String(entry.tool || entry.event || 'unknown');
    if (!byTool[key]) byTool[key] = { count: 0, errors: 0 };
    byTool[key].count++;
    if (isErr) byTool[key].errors++;
  }
  const byDay = [...dayMap.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)).slice(-7);
  return {
    today,
    todayCount,
    totalCount: parsed.length,
    errorCount,
    byDay,
    byTool,
  };
}

function verifyAuditChain(parsed) {
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return {
      verified: true,
      valid: true,
      checkedEntries: 0,
      legacyEntries: 0,
      brokenAtIndex: null,
      lastHash: null,
    };
  }
  let expectedPrev = 'GENESIS';
  let checkedEntries = 0;
  let legacyEntries = 0;
  let brokenAtIndex = null;
  let valid = true;
  let lastHash = null;

  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    if (!entry || typeof entry !== 'object') {
      valid = false;
      brokenAtIndex = i;
      break;
    }
    if (typeof entry.entry_hash !== 'string' || !entry.entry_hash) {
      legacyEntries++;
      continue;
    }
    checkedEntries++;
    const { prev_hash: prevHash, entry_hash: entryHash, ...rest } = entry;
    const expectedHash = computeAuditEntryHash(prevHash, rest);
    if (prevHash !== expectedPrev || String(entryHash).toLowerCase() !== expectedHash) {
      valid = false;
      brokenAtIndex = i;
      break;
    }
    expectedPrev = expectedHash;
    lastHash = expectedHash;
  }

  return {
    verified: true,
    valid,
    checkedEntries,
    legacyEntries,
    brokenAtIndex,
    lastHash,
  };
}

function readAuditTail(logPath, opts = {}) {
  const limit = clampInt(opts.limit, 30, 1, 200);
  const eventFilter = opts.event ? String(opts.event).trim() : '';
  if (!logPath || !fs.existsSync(logPath)) {
    return {
      logPath: logPath || null,
      exists: false,
      totalLines: 0,
      matchedLines: 0,
      parseErrors: 0,
      recentErrors: 0,
      entries: [],
      chainIntegrity: verifyAuditChain([]),
      usageSummary: buildUsageSummary([]),
    };
  }
  const raw = fs.readFileSync(logPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let parseErrors = 0;
  const parsed = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      parsed.push(obj);
    } catch {
      parseErrors++;
    }
  }
  const chainIntegrity = verifyAuditChain(parsed);
  if (parseErrors > 0 && chainIntegrity.valid) {
    chainIntegrity.valid = false;
  }
  const filtered = eventFilter ? parsed.filter((e) => e && e.event === eventFilter) : parsed;
  const entries = filtered.slice(-limit);
  const recentErrors = entries.filter((e) => e && (e.ok === false || e.error)).length;
  return {
    logPath,
    exists: true,
    totalLines: lines.length,
    matchedLines: filtered.length,
    parseErrors,
    recentErrors,
    entries,
    chainIntegrity,
    usageSummary: buildUsageSummary(parsed),
  };
}

function postJsonRpcHttps({ plcIp, body, token, allowInsecureTls = false, timeoutMs = 5000 }) {
  const { hostname, port } = splitHostPort(plcIp);
  const payload = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
  };
  if (token) headers['X-Auth-Token'] = String(token);

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname,
        port,
        path: '/api/jsonrpc',
        method: 'POST',
        headers,
        timeout: timeoutMs,
        rejectUnauthorized: allowInsecureTls !== true,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode || 0, json, text });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`PLC Web API 请求超时 (${timeoutMs}ms): ${plcIp}`));
    });
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

async function queryPlcWebDiagnostics(opts) {
  const plcIp = validatePlcHost(opts.plcIp);
  const allowInsecureTls = opts.allowInsecureTls === true;
  const bufferCount = clampInt(opts.bufferCount, 20, 1, 100);
  const language = opts.language ? String(opts.language).trim() : 'en-US';
  const rpcCall = opts.rpcCall || postJsonRpcHttps;

  let nextId = 1;
  const callRpc = (method, params, token) =>
    rpcCall({
      plcIp,
      token,
      allowInsecureTls,
      timeoutMs: opts.timeoutMs || 5000,
      body: {
        id: nextId++,
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      },
    });

  let token = null;
  let loggedIn = false;
  const out = {
    plcIp,
    allowInsecureTls,
    authenticated: false,
    operatingMode: null,
    diagnosticBuffer: null,
    errors: [],
  };

  try {
    if (opts.username && opts.password) {
      const loginRes = await callRpc('Api.Login', {
        user: String(opts.username),
        password: String(opts.password),
        include_web_application_cookie: true,
      });
      const loginJson = loginRes && loginRes.json;
      if (loginJson && loginJson.result && loginJson.result.token) {
        token = loginJson.result.token;
        loggedIn = true;
        out.authenticated = true;
      } else {
        out.errors.push({
          step: 'Api.Login',
          status: loginRes && loginRes.status,
          error: (loginJson && loginJson.error) || (loginRes && loginRes.text && loginRes.text.slice(0, 400)) || '登录失败',
        });
        return out;
      }
    }

    try {
      const modeRes = await callRpc('Plc.ReadOperatingMode', undefined, token);
      const modeJson = modeRes && modeRes.json;
      if (modeJson && modeJson.error) {
        out.errors.push({ step: 'Plc.ReadOperatingMode', error: modeJson.error });
      } else {
        out.operatingMode = (modeJson && modeJson.result !== undefined ? modeJson.result : modeJson) || modeRes.text;
      }
    } catch (e) {
      out.errors.push({ step: 'Plc.ReadOperatingMode', error: e.message || String(e) });
    }

    try {
      const bufRes = await callRpc(
        'DiagnosticBuffer.Browse',
        {
          language,
          count: bufferCount,
          filters: { mode: 'include', attributes: ['short_text', 'long_text', 'help_text'] },
        },
        token
      );
      const bufJson = bufRes && bufRes.json;
      if (bufJson && bufJson.error) {
        out.errors.push({ step: 'DiagnosticBuffer.Browse', error: bufJson.error });
      } else {
        out.diagnosticBuffer = (bufJson && bufJson.result !== undefined ? bufJson.result : bufJson) || bufRes.text;
      }
    } catch (e) {
      out.errors.push({ step: 'DiagnosticBuffer.Browse', error: e.message || String(e) });
    }

    if (opts.browseVar !== undefined && opts.browseVar !== null) {
      const browseRoot = String(opts.browseVar).trim();
      try {
        const browseParams = { mode: 'children', ...(browseRoot ? { var: browseRoot } : {}) };
        const browseRes = await callRpc('PlcProgram.Browse', browseParams, token);
        const browseJson = browseRes && browseRes.json;
        if (browseJson && browseJson.error) {
          out.errors.push({ step: 'PlcProgram.Browse', var: browseRoot || null, error: browseJson.error });
        } else {
          out.programBrowse =
            (browseJson && browseJson.result !== undefined ? browseJson.result : browseJson) || browseRes.text;
        }
      } catch (e) {
        out.errors.push({ step: 'PlcProgram.Browse', var: browseRoot || null, error: e.message || String(e) });
      }
    }

    if (Array.isArray(opts.readVars) && opts.readVars.length > 0) {
      const capped = opts.readVars.slice(0, 50);
      out.programValues = [];
      for (const rawVar of capped) {
        const varName = String(rawVar == null ? '' : rawVar).trim();
        if (!varName) continue;
        try {
          const readRes = await callRpc('PlcProgram.Read', { var: varName }, token);
          const readJson = readRes && readRes.json;
          if (readJson && readJson.error) {
            out.programValues.push({ var: varName, ok: false, error: readJson.error });
          } else {
            const value =
              (readJson && readJson.result !== undefined ? readJson.result : readJson) ?? readRes.text;
            out.programValues.push({ var: varName, ok: true, value });
          }
        } catch (e) {
          out.programValues.push({ var: varName, ok: false, error: e.message || String(e) });
        }
      }
    }

    if (opts.includeAlarms === true) {
      try {
        const alarmRes = await callRpc('Alarms.Browse', { language, count: bufferCount }, token);
        const alarmJson = alarmRes && alarmRes.json;
        if (alarmJson && alarmJson.error) {
          out.errors.push({ step: 'Alarms.Browse', error: alarmJson.error });
        } else {
          out.alarms = (alarmJson && alarmJson.result !== undefined ? alarmJson.result : alarmJson) || alarmRes.text;
        }
      } catch (e) {
        out.errors.push({ step: 'Alarms.Browse', error: e.message || String(e) });
      }
    }

    return out;
  } finally {
    if (loggedIn && token) {
      try {
        await callRpc('Api.Logout', undefined, token);
      } catch {}
    }
  }
}

function createDiagHandler(ctx) {
  const {
    getActive,
    ensureUpstream,
    callAnyTool,
    precheckLock,
    readPendingRecovery,
    LOG_PATH,
    audit,
    rpcCall,
  } = ctx;

  async function probeOnlineSection(plcName) {
    const active = getActive();
    if (!active) {
      return { connected: false, skipped: true, reason: '未连接 TIA（未调用 d_connect）' };
    }
    precheckLock();
    const up = await ensureUpstream(active);
    const probes = [];
    const probeSpecs =
      active === 'b'
        ? [
            { tool: 'GetOnlineState', args: plcName ? { softwarePath: plcName } : {} },
            { tool: 'GetPlcRunStateS7', args: {} },
          ]
        : [{ tool: 'get_plc_status', args: plcName ? { plc_name: plcName } : {} }];

    for (const spec of probeSpecs) {
      const supported =
        typeof up.hasTool === 'function' && (up.hasTool(spec.tool) || (active === 'b' && up.hasTool('CallTool')));
      if (!supported) {
        probes.push({ tool: spec.tool, skipped: true, reason: '上游未提供该工具' });
        continue;
      }
      try {
        const res = await callAnyTool(up, spec.tool, spec.args, 30000);
        const text = textOf(res);
        const bad = isToolFailure(res);
        probes.push({
          tool: spec.tool,
          ok: !bad,
          data: parseLoose(text) || text.slice(0, 2000),
        });
      } catch (e) {
        probes.push({ tool: spec.tool, ok: false, error: e.message || String(e) });
      }
    }
    return { connected: true, active, probes };
  }

  return async function handleDiag(args = {}) {
    const mode = args.mode || 'all';
    const wantOnline = mode === 'all' || mode === 'online';
    const wantWeb = (mode === 'all' || mode === 'plc_web') && !!args.plc_ip;
    const wantAudit = mode === 'all' || mode === 'audit';

    const report = { mode, ts: new Date().toISOString() };

    if (wantOnline) {
      try {
        report.online = await probeOnlineSection(args.plc);
      } catch (e) {
        report.online = { connected: !!getActive(), active: getActive(), ok: false, error: e.message || String(e) };
      }
    }

    if (mode === 'plc_web' && !args.plc_ip) {
      report.plcWeb = { skipped: true, reason: 'plc_web 模式需要显式传入 plc_ip' };
    } else if (wantWeb) {
      const allowedList =
        typeof ctx.getAllowedOnlineTargets === 'function'
          ? ctx.getAllowedOnlineTargets()
          : normalizeAllowedOnlineTargets(config, process.env);
      const targetCheck = checkOnlineTargetAllowed(args.plc_ip, allowedList);
      if (!targetCheck.allowed) {
        if (typeof audit === 'function') {
          audit({ event: 'diag', mode, ok: false, blocked: 'online_target_blocked', plc_ip: String(args.plc_ip || '') });
        }
        return fail(targetCheck.reason, targetCheck);
      }
      try {
        report.plcWeb = await queryPlcWebDiagnostics({
          plcIp: args.plc_ip,
          username: args.username,
          password: args.password,
          allowInsecureTls: args.allow_insecure_tls === true,
          bufferCount: args.buffer_count,
          language: args.language,
          readVars: args.read_vars,
          browseVar: args.browse_var,
          includeAlarms: args.include_alarms === true,
          rpcCall,
        });
      } catch (e) {
        report.plcWeb = { plcIp: String(args.plc_ip || ''), ok: false, error: e.message || String(e) };
      }
    }

    if (wantAudit) {
      const pending = typeof readPendingRecovery === 'function' ? readPendingRecovery() : null;
      report.audit = {
        hasPendingRecovery: !!pending,
        pendingRecovery: pending,
        ...readAuditTail(LOG_PATH, { limit: args.audit_limit, event: args.audit_event }),
      };
    }

    if (typeof audit === 'function') {
      audit({ event: 'diag', mode, has_plc_ip: !!args.plc_ip });
    }
    return ok(report);
  };
}

module.exports = {
  createDiagHandler,
  queryPlcWebDiagnostics,
  readAuditTail,
  verifyAuditChain,
  validatePlcHost,
  splitHostPort,
};
