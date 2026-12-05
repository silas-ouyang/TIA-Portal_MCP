'use strict';
/*
 * gateway/lib/safety.js — 网关 D 安全护栏与契约校验（源自 #1 v2.7.11 / #2 / #4 / #5 最佳实践）。
 *
 * 职责：
 *  - 只读模式（--read-only / D_READ_ONLY=1 / config.readOnly）：屏蔽写工具、透传拦截与 CallTool 解包
 *  - 绑定预设（config.presets）：project_file_path / plc / export_dir 硬绑定与冲突拦截
 *  - OUTCOME_UNKNOWN 禁重放判定：写操作超时或连接中断时禁止自动重试，强制先核查状态
 *  - 危险导出路径校验（盘符根 / Windows / Program Files / TIA 安装目录 / 路径穿越）
 *  - 导出文件落盘校验（非空、XML/s7res 基本格式可读）
 */

const fs = require('fs');
const path = require('path');

const READ_ONLY_BLOCKED_TOOLS = new Set([
  'd_write_block',
  'd_compile',
  'd_save',
  'd_offline',
  'd_download',
  'd_finish',
]);

const SAFE_READ_EXACT = new Set([
  'ping',
  'status',
  'connect_tia',
  'disconnect_tia',
  'attach_portal',
  'open_project',
  'close_project',
  'bind_project',
  'plc_read',
  'hmi_read',
  'vci_read',
  'library_read',
  'network_read',
  'Ping',
  'Status',
  'Bootstrap',
  'Connect',
  'Disconnect',
  'AttachToOpenProject',
  'OpenProject',
  'CloseProject',
  'FindTools',
  'ValidateClassicHmiMinimalPackagePlcSync',
]);

const SAFE_PREFIX_SNAKE =
  /^(?:get|list|read|browse|search|find|describe|check|detect|inspect|validate|verify|analyze|preview|export|compare)_/;
const SAFE_PREFIX_PASCAL =
  /^(?:Get|List|Read|Browse|Search|Find|Describe|Check|Detect|Inspect|Validate|Verify|Analyze|Preview|Export|Compare)(?=[A-Z0-9])/;

const COMPOUND_MUTATION_TOKEN =
  /(?:And|Or|_)(?:Write|Delete|Remove|Create|Add|Set|Update|Import|Compile|Save|Download|Upload|Apply|Execute|Modify|Rename|Move|Replace|Rebuild|Generate|Install|Uninstall|Fix|Patch|Invoke)(?=[A-Z_]|$)/i;

const OUTCOME_UNKNOWN_RE =
  /超时|timed?\s*out|ETIMEDOUT|AbortError|TimeoutError|进程退出|进程未运行|已停止|EPIPE|ECONNRESET|socket hang up|fetch failed|other side closed/i;

const EXPORT_TOOL_RE = /(?:export|save|archive|backup|dump)/i;
const EXPORT_PATH_KEYS = [
  'exportPath',
  'target_directory',
  'outputPath',
  'output_dir',
  'outputDirectory',
  'savePath',
  'filePath',
];

function isReadOnlyMode(cfg = {}, env = process.env, argv = process.argv) {
  if (Array.isArray(argv) && argv.includes('--read-only')) return true;
  if (env && /^(1|true|yes|on)$/i.test(String(env.D_READ_ONLY || '').trim())) return true;
  if (cfg && cfg.readOnly === true) return true;
  return false;
}

function parseArgsObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return {};
}

function isMutatingUpstreamTool(toolName, args = {}) {
  const name = String(toolName == null ? '' : toolName).trim();
  if (!name) return true; // fail-closed
  const parsedArgs = parseArgsObject(args);
  if (parsedArgs === null) return true;

  if (name === 'CallTool') {
    const innerName = parsedArgs.name || parsedArgs.tool;
    if (!innerName) return true;
    const innerArgs = parseArgsObject(parsedArgs.argumentsJson !== undefined ? parsedArgs.argumentsJson : parsedArgs.arguments);
    if (innerArgs === null) return true;
    return isMutatingUpstreamTool(innerName, innerArgs);
  }

  if (/^Doctor$/i.test(name)) {
    return parsedArgs.fix !== false;
  }

  if (/^(?:OpenProject|open_project)$/i.test(name)) {
    return parsedArgs.closeForeignProject === true || parsedArgs.upgrade === true;
  }

  if (/^(?:InvokeObject|InvokeService)$/i.test(name)) {
    return true;
  }

  if (/^(?:Delete|delete_)/i.test(name)) {
    return parsedArgs.dryRun !== true;
  }

  if (SAFE_READ_EXACT.has(name)) {
    return false;
  }

  if (SAFE_PREFIX_SNAKE.test(name) || SAFE_PREFIX_PASCAL.test(name)) {
    if (COMPOUND_MUTATION_TOKEN.test(name)) return true;
    return false;
  }

  return true;
}

function checkReadOnlyGate(toolName, args = {}, opts = {}) {
  const readOnly =
    opts.readOnly !== undefined ? Boolean(opts.readOnly) : isReadOnlyMode(opts.config, opts.env, opts.argv);
  if (!readOnly) return { allowed: true };

  const name = String(toolName || '').trim();
  if (READ_ONLY_BLOCKED_TOOLS.has(name)) {
    return {
      allowed: false,
      code: 'read_only_blocked',
      reason: `网关当前处于只读模式（--read-only / D_READ_ONLY），禁止调用写入/变更类工具 "${name}"。`,
    };
  }

  if (name === 'd_doctor' && args && args.clear_pending_recovery === true) {
    return {
      allowed: false,
      code: 'read_only_blocked',
      reason: '网关当前处于只读模式（--read-only / D_READ_ONLY），禁止 d_doctor(clear_pending_recovery: true) 修改运行期恢复标记。',
    };
  }

  if (name === 'd_call') {
    const targetTool = args && (args.tool || args.name);
    const callArgs = args && args.arguments ? args.arguments : {};
    if (isMutatingUpstreamTool(targetTool, callArgs)) {
      return {
        allowed: false,
        code: 'read_only_blocked',
        reason: `网关当前处于只读模式（--read-only / D_READ_ONLY），d_call 拒绝透传可能变更状态的上游工具 "${targetTool || '(empty)'}"。`,
      };
    }
  }

  return { allowed: true };
}

function normalizePresets(cfg = {}) {
  const raw = cfg && cfg.presets && typeof cfg.presets === 'object' && !Array.isArray(cfg.presets) ? cfg.presets : null;
  if (!raw) return {};
  const out = {};
  for (const key of ['project_file_path', 'plc', 'export_dir']) {
    if (typeof raw[key] === 'string' && raw[key].trim()) {
      out[key] = raw[key].trim();
    }
  }
  return out;
}

function normPresetCompare(field, value) {
  const s = String(value == null ? '' : value).trim();
  if (field === 'project_file_path') {
    return path.normalize(s).replace(/\\+$/, '').toLowerCase();
  }
  return s;
}

function applyBindingPresets(toolName, rawArgs = {}, presets = {}) {
  const merged = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  const cleanPresets = presets && typeof presets === 'object' ? presets : {};
  const locks = [];

  if (toolName === 'd_connect') {
    if (cleanPresets.project_file_path) {
      locks.push({ argKey: 'project_file_path', presetKey: 'project_file_path', value: cleanPresets.project_file_path });
    }
    if (cleanPresets.plc) {
      locks.push({ argKey: 'plc_name', presetKey: 'plc', value: cleanPresets.plc });
    }
  } else if (['d_read_block', 'd_write_block', 'd_compile', 'd_offline', 'd_download', 'd_finish', 'd_diag'].includes(toolName)) {
    if (cleanPresets.plc) {
      locks.push({ argKey: 'plc', presetKey: 'plc', value: cleanPresets.plc });
    }
  }

  for (const lock of locks) {
    const incoming = merged[lock.argKey];
    if (typeof incoming === 'string' && incoming.trim()) {
      if (normPresetCompare(lock.presetKey, incoming) !== normPresetCompare(lock.presetKey, lock.value)) {
        return {
          ok: false,
          preset_violation: true,
          field: lock.argKey,
          expected: lock.value,
          received: incoming,
          error: `参数 ${lock.argKey} 已由 d.config.json presets.${lock.presetKey} 锁定为 "${lock.value}"，拒绝传入冲突值 "${incoming}"。`,
        };
      }
    }
    merged[lock.argKey] = lock.value;
  }

  return { ok: true, args: merged };
}

function isOutcomeUnknownError(errOrMsg) {
  const msg = String((errOrMsg && errOrMsg.message) || errOrMsg || '');
  if (!msg) return false;
  return OUTCOME_UNKNOWN_RE.test(msg);
}

function buildOutcomeUnknownPayload(meta = {}) {
  return {
    outcome_unknown: true,
    retry_prohibited: true,
    ...meta,
    next_step:
      '写操作因超时或通信中断导致结果未知，TIA 端可能已执行或部分执行。严禁自动重试！请先通过 d_status / d_tree / d_read_block 核实实际工程状态后再决定后续操作。',
  };
}

function validateSafeOutputPath(targetPath, opts = {}) {
  const raw = String(targetPath == null ? '' : targetPath).trim();
  if (!raw) {
    return { ok: false, unsafe_path: true, path: targetPath, reason: '输出路径不能为空' };
  }
  if (/^\\\\[.?]\\/.test(raw)) {
    return { ok: false, unsafe_path: true, path: targetPath, reason: '禁止使用 Windows 设备命名空间路径' };
  }
  const segments = raw.split(/[\\/]+/);
  if (segments.includes('..')) {
    return { ok: false, unsafe_path: true, path: targetPath, reason: '输出路径禁止包含 .. 路径穿越片段' };
  }

  const isWin = opts.platform ? opts.platform === 'win32' : process.platform === 'win32';
  const resolved = isWin ? path.win32.resolve(raw) : path.resolve(raw);
  const norm = resolved.replace(/[\\/]+$/, '').toLowerCase();

  if (isWin) {
    if (/^[a-z]:$/.test(norm) || /^[a-z]:\\?$/.test(resolved.toLowerCase())) {
      return { ok: false, unsafe_path: true, path: resolved, reason: '禁止直接导出到磁盘根目录' };
    }
    if (/^[a-z]:\\users$/.test(norm)) {
      return { ok: false, unsafe_path: true, path: resolved, reason: '禁止直接导出到 Users 根目录' };
    }
    if (/^[a-z]:\\(?:windows|program files|program files \(x86\)|programdata)(?:\\|$)/.test(norm)) {
      return { ok: false, unsafe_path: true, path: resolved, reason: '禁止导出到 Windows 系统或程序安装目录' };
    }
  } else if (norm === '' || norm === '/' || /^\/(?:bin|sbin|usr|etc|var|sys|proc|dev)(?:\/|$)/.test(norm)) {
    return { ok: false, unsafe_path: true, path: resolved, reason: '禁止导出到系统根目录' };
  }

  const normSlash = norm.replace(/\\/g, '/');
  if (/(?:^|\/)siemens\/automation(?:\/|$)/.test(normSlash) || /(?:^|\/)portal v\d{2}(?:\/|$)/.test(normSlash)) {
    return { ok: false, unsafe_path: true, path: resolved, reason: '禁止导出到 TIA Portal 安装目录' };
  }

  if (Array.isArray(opts.tiaInstallPaths)) {
    for (const p of opts.tiaInstallPaths) {
      if (!p || typeof p !== 'string') continue;
      const base = path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
      if (base && (norm === base || norm.startsWith(base + '\\') || norm.startsWith(base + '/'))) {
        return { ok: false, unsafe_path: true, path: resolved, reason: `禁止导出到已安装 TIA 目录 (${p})` };
      }
    }
  }

  return { ok: true, resolved };
}

function checkCallOutputPaths(toolName, callArgs = {}, opts = {}) {
  const name = String(toolName || '').trim();
  if (!EXPORT_TOOL_RE.test(name)) return { ok: true };
  let effectiveArgs = parseArgsObject(callArgs) || {};
  if (name === 'CallTool') {
    const innerName = String(effectiveArgs.name || '');
    if (!EXPORT_TOOL_RE.test(innerName)) return { ok: true };
    effectiveArgs = parseArgsObject(effectiveArgs.argumentsJson) || {};
  }
  for (const key of EXPORT_PATH_KEYS) {
    const val = effectiveArgs[key];
    if (typeof val === 'string' && val.trim()) {
      const check = validateSafeOutputPath(val, opts);
      if (!check.ok) {
        return { ...check, field: key, tool: name };
      }
    }
  }
  return { ok: true };
}

function readFileTextForVerify(fileEntry) {
  if (!fileEntry || typeof fileEntry !== 'object') return '';
  if (typeof fileEntry.content === 'string') return fileEntry.content;
  if (fileEntry.omitted && fileEntry.path) {
    try {
      return fs.readFileSync(fileEntry.path, 'utf8');
    } catch {
      return '';
    }
  }
  return '';
}

function verifyExportedFiles(files) {
  const list = Array.isArray(files) ? files : [];
  const emptyFiles = [];
  const unparsableFiles = [];
  let totalBytes = 0;

  for (const f of list) {
    if (!f || typeof f !== 'object') continue;
    const name = String(f.name || f.path || 'unknown');
    const bytes = typeof f.bytes === 'number' ? f.bytes : 0;
    totalBytes += bytes;

    const text = readFileTextForVerify(f);
    const cleaned = text.replace(/^\uFEFF/, '').trim();
    if (bytes === 0 || (typeof f.chars === 'number' && f.chars === 0) || (!f.omitted && !cleaned)) {
      emptyFiles.push(name);
      continue;
    }

    if (/\.xml$/i.test(name)) {
      if (
        !cleaned.startsWith('<') ||
        !cleaned.endsWith('>') ||
        (!/<\/[A-Za-z_][\w:.-]*>\s*$/.test(cleaned) && !/\/>\s*$/.test(cleaned))
      ) {
        unparsableFiles.push(name);
      }
    } else if (/\.s7res$/i.test(name)) {
      if (cleaned.startsWith('<')) {
        if (
          !cleaned.endsWith('>') ||
          (!/<\/[A-Za-z_][\w:.-]*>\s*$/.test(cleaned) && !/\/>\s*$/.test(cleaned))
        ) {
          unparsableFiles.push(name);
        }
      } else if (!/^MultiLingualTexts\s*:|^[A-Za-z_][\w.-]*\s*:/m.test(cleaned)) {
        unparsableFiles.push(name);
      }
    }
  }

  return {
    diskVerified: list.length > 0 && emptyFiles.length === 0 && unparsableFiles.length === 0,
    filesWritten: list.length,
    emptyFiles,
    unparsableFiles,
    totalBytes,
  };
}

const IPV4_TARGET_RE = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function normalizeAllowedOnlineTargets(cfg = {}, env = process.env) {
  const seen = new Set();
  const list = [];
  const add = (raw) => {
    const s = String(raw == null ? '' : raw).trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    list.push(s);
  };
  if (cfg && Array.isArray(cfg.allowedOnlineTargets)) {
    for (const item of cfg.allowedOnlineTargets) add(item);
  }
  if (env && typeof env.D_ALLOWED_ONLINE_TARGETS === 'string' && env.D_ALLOWED_ONLINE_TARGETS.trim()) {
    for (const item of env.D_ALLOWED_ONLINE_TARGETS.split(',')) add(item);
  }
  return list;
}

function checkOnlineTargetAllowed(targetIpOrHost, allowedList = []) {
  const list = Array.isArray(allowedList) ? allowedList.filter(Boolean) : [];
  if (list.length === 0) {
    return { allowed: true, enforced: false };
  }
  const raw = String(targetIpOrHost == null ? '' : targetIpOrHost).trim();
  if (!raw) {
    return {
      allowed: false,
      enforced: true,
      code: 'online_target_blocked',
      target: raw,
      allowedTargets: list,
      reason: `已启用在线/下载目标 IP 白名单（allowedOnlineTargets），但目标地址为空；允许列表：${list.join(', ')}。`,
    };
  }
  const stripped = raw.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1').replace(/:\d+$/, '').trim();
  if (!IPV4_TARGET_RE.test(stripped)) {
    // 非 IPv4（例如上游 A V21 传接口名 "PN/IE_1" 或 "1 X1"）放行并提示
    return { allowed: true, enforced: true, nonIpv4Interface: true, target: raw };
  }
  if (list.includes(stripped)) {
    return { allowed: true, enforced: true, target: stripped };
  }
  return {
    allowed: false,
    enforced: true,
    code: 'online_target_blocked',
    target: stripped,
    allowedTargets: list,
    reason: `目标 PLC IP "${stripped}" 不在 allowedOnlineTargets / D_ALLOWED_ONLINE_TARGETS 允许白名单（${list.join(', ')}）内，已阻断在线/下载请求。`,
  };
}

module.exports = {
  READ_ONLY_BLOCKED_TOOLS,
  isReadOnlyMode,
  isMutatingUpstreamTool,
  checkReadOnlyGate,
  normalizePresets,
  applyBindingPresets,
  isOutcomeUnknownError,
  buildOutcomeUnknownPayload,
  validateSafeOutputPath,
  checkCallOutputPaths,
  verifyExportedFiles,
  normalizeAllowedOnlineTargets,
  checkOnlineTargetAllowed,
};
