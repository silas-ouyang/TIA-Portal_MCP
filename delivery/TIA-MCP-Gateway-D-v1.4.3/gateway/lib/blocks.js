'use strict';
/*
 * gateway/lib/blocks.js — 块读写、P0-1 B 侧 .scl 备份/回滚事务与 P1-2 s7dcl 读取增强。
 *
 * 职责：
 *  - 纯函数导出：parseSclDeclarations / findBlockInHierarchy / decideBackupPolicy / checkSclCompileDiagnostics
 *  - createBlockHandlers(ctx)：构造并导出 handleReadBlock / handleWriteBlock / runPlan
 *  - 依赖 ctx 注入：{ getActive, upstreams, ensureUpstream, callAnyTool,
 *    ensureLockOwnership, audit, INBOX_DIR, OUTBOX_DIR,
 *    RUNTIME_DIR?, readPendingRecovery?, writePendingRecovery?, clearPendingRecovery? }
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  ensureDir,
  writeBlockFile,
  slug,
  stripRoot,
  stamp,
  textOf,
  ok,
  fail,
  isToolFailure,
  parseLoose,
  compileHasErrors,
  collectBlockFiles,
  normalizeBlockTarget,
  isTolerableFailure,
  sha256Text,
  computeFilesHash,
} = require('./utils');
const { attachUserAction } = require('./user_actions');
const {
  renderLadBlock,
  validateLadSpec,
  validateS7dclSource,
  renderLadAsciiPreview,
  injectSimaticMlMultilingualTexts,
  extractSimaticMlMultilingualTexts,
} = require('./lad_builder');
const {
  verifyExportedFiles,
  isOutcomeUnknownError,
  buildOutcomeUnknownPayload,
  validateSafeOutputPath,
} = require('./safety');

const EXT_BY_FORMAT = { scl: '.scl', s7dcl: '.s7dcl', xml: '.xml', 'lad-spec': '.json' };
const SOFTWARE_UNITS_RE = /^software\s+units(?:[\\/]|$)/i;

function isAbsoluteSourcePath(p) {
  if (!p) return false;
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p);
  }
  return path.isAbsolute(p);
}

function failJson(message, payload) {
  const enriched = attachUserAction({ ok: false, error: message, ...(payload || {}) }, message, payload);
  return {
    content: [{ type: 'text', text: JSON.stringify(enriched, null, 1) }],
    isError: true,
  };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* ------------------------------------------------------------------ */
/* 纯函数：SCL 声明解析 / 层次树定位 / 备份策略 / 编译诊断过滤          */
/* ------------------------------------------------------------------ */

/**
 * 有限状态机剥离 SCL 注释（// 行注释、(* *) 与 /* *\/ 块注释），
 * 同时尊重单引号字符串 '...' 与双引号标识符 "..."，保留换行以便行首匹配。
 */
function stripSclComments(text) {
  const src = String(text || '');
  const out = [];
  let state = 'normal';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'normal') {
      if (ch === '/' && next === '/') {
        state = 'line';
        out.push(' ', ' ');
        i++;
      } else if (ch === '(' && next === '*') {
        state = 'paren';
        out.push(' ', ' ');
        i++;
      } else if (ch === '/' && next === '*') {
        state = 'slash';
        out.push(' ', ' ');
        i++;
      } else if (ch === "'") {
        state = 'sq';
        out.push(ch);
      } else if (ch === '"') {
        state = 'dq';
        out.push(ch);
      } else {
        out.push(ch);
      }
    } else if (state === 'line') {
      if (ch === '\n' || ch === '\r') {
        state = 'normal';
        out.push(ch);
      } else {
        out.push(' ');
      }
    } else if (state === 'paren') {
      if (ch === '*' && next === ')') {
        state = 'normal';
        out.push(' ', ' ');
        i++;
      } else {
        out.push(ch === '\n' || ch === '\r' ? ch : ' ');
      }
    } else if (state === 'slash') {
      if (ch === '*' && next === '/') {
        state = 'normal';
        out.push(' ', ' ');
        i++;
      } else {
        out.push(ch === '\n' || ch === '\r' ? ch : ' ');
      }
    } else if (state === 'sq') {
      out.push(ch);
      if (ch === '$' && next !== undefined) {
        out.push(next);
        i++;
      } else if (ch === "'") {
        if (next === "'") {
          out.push(next);
          i++;
        } else {
          state = 'normal';
        }
      }
    } else if (state === 'dq') {
      out.push(ch);
      if (ch === '"') state = 'normal';
    }
  }
  return out.join('');
}

/**
 * 解析 SCL 顶层块 / UDT 声明。
 * @returns {{ declarations: Array<{kind: string, name: string}>, names: string[], hasMultiple: boolean }}
 */
function parseSclDeclarations(content) {
  const cleaned = stripSclComments(content);
  const declRe =
    /^\s*(ORGANIZATION_BLOCK|FUNCTION_BLOCK|FUNCTION|DATA_BLOCK|TYPE)\s+(?:"([^"\r\n]+)"|([A-Za-z_\u0080-\uFFFF][A-Za-z0-9_.\u0080-\uFFFF]*))/gim;
  const declarations = [];
  let m;
  while ((m = declRe.exec(cleaned)) !== null) {
    const kind = m[1].toUpperCase();
    const name = (m[2] || m[3] || '').trim();
    if (name) declarations.push({ kind, name });
  }
  const names = declarations.map((d) => d.name);
  return {
    declarations,
    names,
    hasMultiple: declarations.length > 1,
  };
}

function extractBlockAttributes(attrs) {
  let number = null;
  let autoNumber = null;
  let isLibraryInstance = false;
  let libraryConformance = null;
  const libraryTypeInfo = {};

  const recordAttr = (rawKey, val) => {
    const k = String(rawKey || '').trim().toLowerCase();
    if (!k) return;
    if (k === 'number' && val !== undefined && val !== null) {
      const n = Number(val);
      if (!Number.isNaN(n)) number = n;
    } else if (k === 'autonumber' && val !== undefined && val !== null) {
      if (typeof val === 'boolean') autoNumber = val;
      else if (typeof val === 'string') {
        if (/^true$/i.test(val)) autoNumber = true;
        else if (/^false$/i.test(val)) autoNumber = false;
      }
    } else if (k === 'islibrarytypeinstance' || k === 'islibraryinstance') {
      if (val === true || /^true$/i.test(String(val))) {
        isLibraryInstance = true;
        libraryTypeInfo[rawKey] = val;
      }
    } else if (k === 'libraryconformance') {
      if (val !== undefined && val !== null && String(val).trim() !== '' && !/^(none|false)$/i.test(String(val).trim())) {
        libraryConformance = String(val).trim();
        isLibraryInstance = true;
        libraryTypeInfo.libraryConformance = libraryConformance;
      }
    } else if (k === 'librarytype' || k === 'librarytypeversion' || k === 'typeversion' || k === 'librarystate') {
      if (val !== undefined && val !== null && String(val).trim() !== '' && !/^(none|false)$/i.test(String(val).trim())) {
        isLibraryInstance = true;
        libraryTypeInfo[rawKey] = val;
      }
    } else if (k === 'inwork') {
      if (val === true || /^true$/i.test(String(val))) {
        isLibraryInstance = true;
        libraryTypeInfo.inWork = true;
      }
    }
  };

  if (Array.isArray(attrs)) {
    for (const item of attrs) {
      if (!item || typeof item !== 'object') continue;
      recordAttr(item.name ?? item.Name ?? '', item.value ?? item.Value);
    }
  } else if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      recordAttr(k, v);
    }
  }
  return {
    number,
    autoNumber,
    isLibraryInstance,
    libraryConformance,
    libraryTypeInfo: Object.keys(libraryTypeInfo).length ? libraryTypeInfo : null,
  };
}

/**
 * 在 GetBlocksWithHierarchy 的返回结构中按块名精确查找位置（大小写不敏感）。
 * 根节点（Program blocks / 程序块）本身不计入 groupPath。
 */
function findBlockInHierarchy(payload, targetBlockName) {
  const obj = typeof payload === 'string' ? parseLoose(payload) : payload;
  if (!obj || typeof obj !== 'object') {
    return { valid: false, found: false, count: 0, ambiguous: false, match: null, matches: [], allBlocks: [], allBlockMap: new Map() };
  }
  const root = obj.root ?? obj.Root ?? (obj.blocks || obj.Blocks || obj.groups || obj.Groups ? obj : null);
  if (!root || typeof root !== 'object') {
    return { valid: false, found: false, count: 0, ambiguous: false, match: null, matches: [], allBlocks: [], allBlockMap: new Map() };
  }

  const allBlocks = [];
  const allBlockMap = new Map();
  const matches = [];
  const want = String(targetBlockName || '').trim().toLowerCase();

  function walk(node, groupParts) {
    if (!node || typeof node !== 'object') return;
    const groupPath = groupParts.join('/');
    const blocks = node.blocks ?? node.Blocks ?? [];
    if (Array.isArray(blocks)) {
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        const name = String(b.name ?? b.Name ?? '').trim();
        if (!name) continue;
        const originPath = groupPath ? `${groupPath}/${name}` : name;
        const rawConsistent = b.isConsistent ?? b.IsConsistent;
        const rawProtected = b.isKnowHowProtected ?? b.IsKnowHowProtected;
        const rawLib = b.isLibraryInstance ?? b.IsLibraryInstance;
        const attrs = extractBlockAttributes(b.attributes ?? b.Attributes);
        const isLib =
          typeof rawLib === 'boolean'
            ? rawLib || attrs.isLibraryInstance
            : Boolean(attrs.isLibraryInstance || b.libraryType || b.LibraryType || b.libraryTypeVersion || b.LibraryTypeVersion);
        const entry = {
          name,
          originGroup: groupPath,
          originPath,
          typeName: b.typeName ?? b.TypeName ?? null,
          programmingLanguage: b.programmingLanguage ?? b.ProgrammingLanguage ?? null,
          isConsistent: typeof rawConsistent === 'boolean' ? rawConsistent : null,
          isKnowHowProtected: typeof rawProtected === 'boolean' ? rawProtected : null,
          isLibraryInstance: isLib,
          libraryTypeInfo: attrs.libraryTypeInfo,
          number: attrs.number,
          autoNumber: attrs.autoNumber,
        };
        allBlocks.push(entry);
        const key = name.toLowerCase();
        if (!allBlockMap.has(key)) allBlockMap.set(key, entry);
        if (want && key === want) matches.push(entry);
      }
    }
    const groups = node.groups ?? node.Groups ?? [];
    if (Array.isArray(groups)) {
      for (const g of groups) {
        if (!g || typeof g !== 'object') continue;
        const gName = stripRoot(g.name ?? g.Name ?? '');
        if (!gName) continue;
        walk(g, [...groupParts, gName]);
      }
    }
  }

  walk(root, []);
  return {
    valid: true,
    found: matches.length > 0,
    count: matches.length,
    ambiguous: matches.length > 1,
    match: matches.length === 1 ? matches[0] : null,
    matches,
    allBlocks,
    allBlockMap,
  };
}

/**
 * 纯表驱动备份策略判定：决定新建 / 正常备份 / 不一致阻断 / 显式跳过备份。
 */
function decideBackupPolicy(preflight, options = {}) {
  const overwrite = options.overwrite !== false;
  const allowUnbacked =
    options.allow_unbacked_overwrite === true || options.allowUnbackedOverwrite === true;

  if (!preflight || preflight.exists === false) {
    return {
      action: 'none',
      shouldBackup: false,
      allowed: true,
      status: 'not_needed',
      reason: '目标块不存在（新建块，无需备份）',
    };
  }
  if (preflight.exists === null || preflight.exists === undefined) {
    return {
      action: 'unknown',
      shouldBackup: false,
      allowed: true,
      status: 'not_probed',
      reason: '未探测工程（仅生成预览计划）',
    };
  }
  if (!overwrite) {
    return {
      action: 'abort',
      shouldBackup: false,
      allowed: false,
      status: 'blocked_exists',
      reason: `目标块 "${preflight.originPath || ''}" 已存在且 overwrite=false；B 的外部源生成不会覆盖已有块，已中止。`,
    };
  }
  if (preflight.isConsistent === false) {
    if (allowUnbacked) {
      return {
        action: 'skip_unbacked',
        shouldBackup: false,
        allowed: true,
        status: 'skipped_unbacked',
        reason: '旧块 IsConsistent=false 无法导出 XML 备份，已按显式 allow_unbacked_overwrite=true 放行覆盖',
      };
    }
    return {
      action: 'abort',
      shouldBackup: false,
      allowed: false,
      status: 'blocked_inconsistent',
      reason:
        `旧块 "${preflight.originPath || ''}" 处于 IsConsistent=false 状态，TIA Openness 拒绝导出备份（ExportBlock 不支持不一致块）。` +
        '请先执行 d_compile 使旧块一致后再试；若确认旧块本身有错需强行覆盖，请显式传入 allow_unbacked_overwrite: true。',
    };
  }
  return {
    action: 'backup',
    shouldBackup: true,
    allowed: true,
    status: 'required',
    reason: '目标块存在且可导出，删除前必须先导出 SimaticML XML 备份',
  };
}

function extractDiagFields(item) {
  if (item && typeof item === 'object') {
    const itemPath = String(item.path ?? item.Path ?? item.objectPath ?? item.ObjectPath ?? item.blockName ?? item.BlockName ?? '').trim();
    const text = String(item.description ?? item.Description ?? item.message ?? item.Message ?? JSON.stringify(item));
    return { itemPath, raw: text };
  }
  const s = String(item || '');
  const pathMatch = s.match(/(?:^|;\s*)(?:Path|ObjectPath|BlockName)\s*=\s*([^;]+)/i);
  return { itemPath: pathMatch ? pathMatch[1].trim() : '', raw: s };
}

function pathMatchesBlock(itemPath, blockName, targetGroup) {
  if (!itemPath || !blockName) return false;
  const cleaned = stripRoot(itemPath).replace(/\\/g, '/').trim();
  if (!cleaned) return false;
  const want = blockName.toLowerCase();
  const segRe = new RegExp(`^${escapeRegExp(blockName)}(?:\\s*\\[[^\\]]+\\])?$`, 'i');
  const segments = cleaned.split('/').filter(Boolean);
  const last = segments[segments.length - 1] || '';
  if (segRe.test(last)) return true;
  if (segments.some((seg) => seg.toLowerCase() === want)) return true;
  if (targetGroup && cleaned.toLowerCase() === `${targetGroup}/${blockName}`.toLowerCase()) return true;
  return false;
}

const UNSCOPED_DIAG_LOCATION_RE =
  /^(?:Network(?:\s*\d+)?|Rung(?:\s*\d+)?|Line(?:\s*\d+)?|Row(?:\s*\d+)?|Segment(?:\s*\d+)?|网络(?:\s*\d+)?|梯级(?:\s*\d+)?|行(?:\s*\d+)?|Interface|Inputs?|Outputs?|InOut|Static|Temp|Constant|Block\s*title|Compiler)(?:[\s:\/,\-].*)?$/i;

function isUnscopedDiagLocation(itemPath) {
  const cleaned = String(itemPath || '').replace(/\\/g, '/').trim();
  if (!cleaned) return true;
  if (UNSCOPED_DIAG_LOCATION_RE.test(cleaned)) return true;
  return false;
}

/**
 * 解析 CompileAndDiagnosePlc 结果，隔离“归属目标块错误”与“工程其他块既有错误（foreignErrors）”。
 * 只要出现 errorCount>0 / state=Error / meta.success=false 且未能 100% 归因到其他块（含 TIA 仅报 Network N / Interface 等无块名子路径），一律 fail-closed 视为目标块错误。
 */
function checkSclCompileDiagnostics(compileRes, targetBlockName, targetGroup) {
  const rawText = typeof compileRes === 'string' ? compileRes : textOf(compileRes);
  const mcpIsError = !!(compileRes && typeof compileRes === 'object' && compileRes.isError);
  const obj = typeof compileRes === 'string' ? parseLoose(compileRes) : parseLoose(rawText) || (compileRes && !compileRes.content ? compileRes : null);

  if (!obj || typeof obj !== 'object') {
    const textErr = mcpIsError || compileHasErrors(rawText);
    return {
      ok: !textErr,
      hasTargetErrors: textErr,
      hasErrors: textErr,
      state: null,
      errorCount: null,
      targetErrors: textErr ? [rawText.slice(0, 1000) || '编译返回非结构化失败'] : [],
      foreignErrors: [],
      diagnosticsComplete: false,
    };
  }

  const state = obj.state ?? obj.State ?? obj.overallState ?? obj.OverallState ?? null;
  const rawCount = obj.errorCount ?? obj.ErrorCount ?? obj.totalErrorCount ?? obj.total_error_count;
  const errorCount = typeof rawCount === 'number' ? rawCount : null;
  const meta = obj.meta ?? obj.Meta ?? {};
  const metaSuccess = meta.success ?? meta.Success;
  const diagComplete = meta.diagnosticsComplete ?? meta.DiagnosticsComplete;
  const errArray = Array.isArray(obj.errors ?? obj.Errors) ? (obj.errors ?? obj.Errors) : [];

  const targetErrors = [];
  const foreignErrors = [];
  let unattributed = 0;

  for (const item of errArray) {
    const { itemPath, raw } = extractDiagFields(item);
    if (!itemPath || isUnscopedDiagLocation(itemPath)) {
      unattributed++;
      targetErrors.push(raw);
    } else if (pathMatchesBlock(itemPath, targetBlockName, targetGroup)) {
      targetErrors.push(raw);
    } else {
      foreignErrors.push(raw);
    }
  }

  const overallFailed =
    mcpIsError ||
    metaSuccess === false ||
    obj.ok === false ||
    obj.success === false ||
    (typeof state === 'string' && /^(error|failed|failure)$/i.test(state.trim())) ||
    (errorCount !== null && errorCount > 0) ||
    errArray.length > 0;

  const missingDetails =
    overallFailed &&
    (errArray.length === 0 ||
      diagComplete === false ||
      (errorCount !== null && errArray.length < errorCount));

  if (missingDetails && targetErrors.length === 0) {
    targetErrors.push(
      `编译失败但无法将全部错误隔离到其他块（state=${state}, errorCount=${errorCount}, detailCount=${errArray.length}, diagnosticsComplete=${diagComplete}）`
    );
  }

  const hasTargetErrors = targetErrors.length > 0 || (overallFailed && unattributed > 0) || missingDetails;

  return {
    ok: !hasTargetErrors,
    hasTargetErrors,
    hasErrors: overallFailed,
    state,
    errorCount,
    targetErrors,
    foreignErrors,
    diagnosticsComplete: diagComplete !== false,
  };
}

function isEngineeringNotSupportedError(text) {
  if (!text) return false;
  if (!/EngineeringNotSupportedException/i.test(text)) return false;
  if (/\bnot found\b|does not exist|未找到|不存在|IsConsistent|inconsistent|online mode|No project is open/i.test(text)) {
    return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* 纯函数：统一 Diff / 受保护补丁 / 写后回读对比 / 保护块守卫          */
/* ------------------------------------------------------------------ */

function computeLineDiffOps(aLines, bLines) {
  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < aLines.length - prefix &&
    suffix < bLines.length - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: ' ', line: aLines[i], oldLine: i + 1, newLine: i + 1 });
  }

  const midA = aLines.slice(prefix, aLines.length - suffix);
  const midB = bLines.slice(prefix, bLines.length - suffix);

  if (midA.length === 0 && midB.length === 0) {
    // nothing in middle
  } else if (midA.length * midB.length <= 200000) {
    const m = midA.length;
    const n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: ' ', line: midA[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: '-', line: midA[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++;
      } else {
        ops.push({ type: '+', line: midB[j], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: '-', line: midA[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      i++;
    }
    while (j < n) {
      ops.push({ type: '+', line: midB[j], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      j++;
    }
  } else {
    for (let i = 0; i < midA.length; i++) {
      ops.push({ type: '-', line: midA[i], oldLine: prefix + i + 1, newLine: prefix + 1 });
    }
    for (let j = 0; j < midB.length; j++) {
      ops.push({ type: '+', line: midB[j], oldLine: prefix + midA.length + 1, newLine: prefix + j + 1 });
    }
  }

  const tailOldStart = aLines.length - suffix;
  const tailNewStart = bLines.length - suffix;
  for (let k = 0; k < suffix; k++) {
    ops.push({ type: ' ', line: aLines[tailOldStart + k], oldLine: tailOldStart + k + 1, newLine: tailNewStart + k + 1 });
  }
  return ops;
}

function buildUnifiedDiff(beforeText, afterText, opts = {}) {
  const aClean = String(beforeText == null ? '' : beforeText).replace(/^\uFEFF/, '');
  const bClean = String(afterText == null ? '' : afterText).replace(/^\uFEFF/, '');
  const identical = aClean === bClean;
  const aNorm = aClean.replace(/\r\n/g, '\n');
  const bNorm = bClean.replace(/\r\n/g, '\n');
  const lineEndingOnly = !identical && aNorm === bNorm;

  if (identical || lineEndingOnly) {
    return { identical, lineEndingOnly, addedLines: 0, removedLines: 0, diff: '', truncated: false };
  }

  const contextLines = Number.isInteger(opts.contextLines) && opts.contextLines >= 0 ? opts.contextLines : 3;
  const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 80;
  const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : 6000;

  const aLines = aNorm.split('\n');
  const bLines = bNorm.split('\n');
  const ops = computeLineDiffOps(aLines, bLines);

  const changeIndices = [];
  let addedLines = 0;
  let removedLines = 0;
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== ' ') {
      changeIndices.push(i);
      if (ops[i].type === '+') addedLines++;
      else removedLines++;
    }
  }

  if (changeIndices.length === 0) {
    return { identical: true, lineEndingOnly: false, addedLines: 0, removedLines: 0, diff: '', truncated: false };
  }

  const ranges = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const outLines = [];
  for (const r of ranges) {
    const slice = ops.slice(r.start, r.end + 1);
    const oldStart = slice[0].oldLine;
    const newStart = slice[0].newLine;
    const oldCount = slice.filter((o) => o.type !== '+').length;
    const newCount = slice.filter((o) => o.type !== '-').length;
    outLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const o of slice) {
      outLines.push(`${o.type}${o.line}`);
    }
  }

  let truncated = false;
  let kept = [];
  let charCount = 0;
  for (const line of outLines) {
    const nextChars = charCount + line.length + (kept.length > 0 ? 1 : 0);
    if (kept.length >= maxLines || nextChars > maxChars) {
      truncated = true;
      break;
    }
    kept.push(line);
    charCount = nextChars;
  }
  if (truncated) {
    kept.push('... (diff truncated)');
  }

  return {
    identical: false,
    lineEndingOnly: false,
    addedLines,
    removedLines,
    diff: kept.join('\n'),
    truncated,
  };
}

function applyBlockEdits(baseText, edits, opts = {}) {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, reason: 'invalid_edit', editIndex: 0, error: 'edits 必须是非空数组' };
  }
  const baseClean = String(baseText == null ? '' : baseText).replace(/^\uFEFF/, '');
  let current = baseClean;

  for (let i = 0; i < edits.length; i++) {
    const item = edits[i];
    if (!item || typeof item !== 'object') {
      return { ok: false, reason: 'invalid_edit', editIndex: i, error: `edits[${i}] 必须是对象` };
    }
    const oldText = item.old_text !== undefined ? item.old_text : item.oldText;
    const newText = item.new_text !== undefined ? item.new_text : item.newText;
    const replaceAll = item.replace_all === true || item.replaceAll === true;

    if (typeof oldText !== 'string' || oldText.length === 0) {
      return { ok: false, reason: 'invalid_edit', editIndex: i, error: `edits[${i}].old_text 必须是非空字符串` };
    }
    if (typeof newText !== 'string') {
      return { ok: false, reason: 'invalid_edit', editIndex: i, error: `edits[${i}].new_text 必须是字符串` };
    }

    let count = 0;
    let searchPos = 0;
    while (true) {
      const idx = current.indexOf(oldText, searchPos);
      if (idx < 0) break;
      count++;
      searchPos = idx + oldText.length;
    }

    if (count === 0) {
      return {
        ok: false,
        reason: 'patch_not_found',
        editIndex: i,
        error: `edits[${i}] 未在目标块源码中匹配到 old_text（长度 ${oldText.length}），请先用 d_read_block 获取最新内容后精确匹配`,
      };
    }
    if (count > 1 && !replaceAll) {
      return {
        ok: false,
        reason: 'patch_ambiguous',
        editIndex: i,
        matchCount: count,
        error: `edits[${i}].old_text 匹配到 ${count} 处（存在歧义），请补充更多上下文使匹配唯一，或显式传 replace_all: true`,
      };
    }

    // 用 split/join 避免 String.prototype.replace 对 $& / $1 的特殊转义
    current = current.split(oldText).join(newText);
  }

  const diff = buildUnifiedDiff(baseClean, current, opts);
  return {
    ok: true,
    content: current,
    appliedEdits: edits.length,
    beforeHash: sha256Text(baseClean),
    afterHash: sha256Text(current),
    changed: baseClean !== current,
    diff,
  };
}

function compareReadBack(submittedText, observedText, opts = {}) {
  const sub = String(submittedText == null ? '' : submittedText).replace(/^\uFEFF/, '');
  const obs = String(observedText == null ? '' : observedText).replace(/^\uFEFF/, '');
  const exactMatch = sub === obs;
  const lineEndingNormalizedMatch = sub.replace(/\r\n/g, '\n') === obs.replace(/\r\n/g, '\n');
  const status = exactMatch ? 'matched' : lineEndingNormalizedMatch ? 'normalized_match' : 'differed';
  const diffInfo = !exactMatch ? buildUnifiedDiff(sub, obs, { maxLines: opts.maxLines ?? 60, maxChars: opts.maxChars ?? 5000 }) : null;

  return {
    status,
    exactMatch,
    lineEndingNormalizedMatch,
    submittedHash: sha256Text(sub),
    observedHash: sha256Text(obs),
    submittedChars: sub.length,
    observedChars: obs.length,
    diff: diffInfo ? diffInfo.diff : '',
    diffTruncated: diffInfo ? diffInfo.truncated : false,
    addedLines: diffInfo ? diffInfo.addedLines : 0,
    removedLines: diffInfo ? diffInfo.removedLines : 0,
  };
}

function checkProtectedBlockGuard(preflight, opts = {}) {
  const warnings = [];
  if (!preflight || preflight.exists === false) {
    return { allowed: true, warnings };
  }
  const allowProtected = opts.allow_protected_overwrite === true || opts.allowProtectedOverwrite === true;
  const allowLibrary =
    opts.allow_library_instance_overwrite === true || opts.allowLibraryInstanceOverwrite === true;
  const allowSafety = opts.allow_safety_overwrite === true || opts.allowSafetyOverwrite === true;

  if (preflight.isKnowHowProtected === true) {
    if (!allowProtected) {
      return {
        allowed: false,
        code: 'know_how_protected',
        reason:
          `目标块 "${preflight.originPath || preflight.blockName || ''}" 启用了 Know-How 保护（IsKnowHowProtected=true），` +
          'TIA Openness 不允许明文导出备份且直接覆写可能破坏受保护块。如确认强行覆盖，请显式传入 allow_protected_overwrite: true。',
        warnings,
      };
    }
    warnings.push(
      `目标块 "${preflight.originPath || preflight.blockName || ''}" 启用了 Know-How 保护，已按显式 allow_protected_overwrite=true 放行。`
    );
  }

  if (preflight.isLibraryInstance === true) {
    if (!allowLibrary) {
      return {
        allowed: false,
        code: 'library_instance_protected',
        reason:
          `目标块 "${preflight.originPath || preflight.blockName || ''}" 为受控库类型实例（Library Type Instance），` +
          '直接覆写可能破坏库版本一致性或 InWork 测试实例。如确认覆写，请显式传入 allow_library_instance_overwrite: true。',
        warnings,
      };
    }
    warnings.push(
      `目标块 "${preflight.originPath || preflight.blockName || ''}" 为库类型实例，已按显式 allow_library_instance_overwrite=true 放行。`
    );
  }

  const progLang = String(preflight.programmingLanguage ?? preflight.ProgrammingLanguage ?? '').trim();
  const contentText = typeof opts.content === 'string' ? opts.content : '';
  const isSafetyBlock =
    preflight.isSafety === true ||
    preflight.IsSafety === true ||
    preflight.isFailsafe === true ||
    preflight.Safety === true ||
    /^F_(?:LAD|FBD|DB|STL|CALL)$/i.test(progLang) ||
    /<ProgrammingLanguage>\s*F_(?:LAD|FBD|DB|STL)\s*<\/ProgrammingLanguage>/i.test(contentText) ||
    /\bS7_Language\s*:=\s*'?(?:F_LAD|F_FBD|F_DB)'?/i.test(contentText);

  if (isSafetyBlock) {
    if (!allowSafety) {
      return {
        allowed: false,
        code: 'safety_block_blocked',
        reason:
          `目标块 "${preflight.originPath || preflight.blockName || ''}" 属于 F-Safety 功能安全块` +
          (progLang ? `（${progLang}）` : '') +
          '。按 G5 功能安全门控规范禁止 AI 自主覆写安全逻辑；必须经持证安全工程师人工确认后显式传入 allow_safety_overwrite: true 才可放行。',
        warnings,
      };
    }
    warnings.push(
      `目标块 "${preflight.originPath || preflight.blockName || ''}" 属于 F-Safety 功能安全块，已按人工确认 allow_safety_overwrite=true 放行。`
    );
  }

  return { allowed: true, warnings };
}

/* ------------------------------------------------------------------ */
/* 上游处理器工厂                                                      */
/* ------------------------------------------------------------------ */

function createBlockHandlers(ctx) {
  const {
    getActive,
    upstreams,
    ensureUpstream,
    callAnyTool,
    ensureLockOwnership,
    audit,
    INBOX_DIR,
    OUTBOX_DIR,
  } = ctx;

  const runtimeDir = ctx.RUNTIME_DIR || (OUTBOX_DIR ? path.dirname(OUTBOX_DIR) : null);
  const pendingRecoveryPath = runtimeDir ? path.join(runtimeDir, 'pending_recovery.json') : null;

  const readPendingRecovery =
    ctx.readPendingRecovery ||
    (() => {
      if (!pendingRecoveryPath) return null;
      try {
        return JSON.parse(fs.readFileSync(pendingRecoveryPath, 'utf8'));
      } catch {
        return null;
      }
    });

  const writePendingRecovery =
    ctx.writePendingRecovery ||
    ((entry) => {
      if (!pendingRecoveryPath) return entry;
      ensureDir(path.dirname(pendingRecoveryPath));
      const payload = JSON.stringify(entry, null, 2);
      const tmp = `${pendingRecoveryPath}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, payload, 'utf8');
        fs.renameSync(tmp, pendingRecoveryPath);
      } catch {
        fs.writeFileSync(pendingRecoveryPath, payload, 'utf8');
      } finally {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {}
      }
      return entry;
    });

  const clearPendingRecovery =
    ctx.clearPendingRecovery ||
    ((reason) => {
      if (!pendingRecoveryPath) return false;
      try {
        if (fs.existsSync(pendingRecoveryPath)) {
          fs.unlinkSync(pendingRecoveryPath);
          if (typeof audit === 'function') {
            audit({ event: 'clear-pending-recovery', reason: reason || 'resolved' });
          }
          return true;
        }
      } catch {}
      return false;
    });

  function canCallTool(up, tool) {
    if (!up) return false;
    if (typeof up.hasTool === 'function' && up.hasTool(tool)) return true;
    return up.name === 'b' && typeof up.hasTool === 'function' && up.hasTool('CallTool');
  }

  function getExportMeta(obj) {
    if (!obj || typeof obj !== 'object') return {};
    if (obj.meta && typeof obj.meta === 'object') return obj.meta;
    if (obj.Meta && typeof obj.Meta === 'object') return obj.Meta;
    return obj;
  }

  function extractExportSlice(obj) {
    for (const key of ['message', 'Message', 'text', 'Text', 'chunk', 'Chunk', 'content', 'Content', 'data', 'Data']) {
      if (typeof obj[key] === 'string') return obj[key];
    }
    return null;
  }

  async function unwrapPagedExportText(up, tool, rawText, timeoutMs, customCaller) {
    if (!up || (up.name !== 'b' && up.name !== 'w') || tool === 'GetExport') {
      return { ok: true, unwrapped: false, text: rawText };
    }
    if (typeof rawText !== 'string' || !rawText.includes('"exportId"')) {
      return { ok: true, unwrapped: false, text: rawText };
    }
    let obj;
    try {
      obj = JSON.parse(rawText);
    } catch {
      return { ok: true, unwrapped: false, text: rawText };
    }
    const meta = getExportMeta(obj);
    const exportId = meta.exportId ?? meta.ExportId ?? obj.exportId ?? obj.ExportId ?? '';
    const initEof =
      typeof meta.eof === 'boolean'
        ? meta.eof
        : typeof meta.Eof === 'boolean'
          ? meta.Eof
          : typeof obj.eof === 'boolean'
            ? obj.eof
            : obj.Eof;
    if (!exportId || typeof exportId !== 'string' || typeof initEof !== 'boolean') {
      return { ok: true, unwrapped: false, text: rawText };
    }
    const headSlice = extractExportSlice(obj);
    if (headSlice === null) {
      return { ok: true, unwrapped: false, text: rawText };
    }
    if (initEof === true) {
      return { ok: true, unwrapped: true, text: headSlice };
    }
    if (!customCaller && !canCallTool(up, 'GetExport')) {
      return { ok: true, unwrapped: false, text: rawText };
    }

    const chunks = [headSlice];
    let offset = Number(meta.nextOffset ?? meta.NextOffset ?? obj.nextOffset ?? obj.NextOffset ?? headSlice.length);
    let eof = false;
    const maxPages = 50;
    for (let page = 0; page < maxPages && !eof; page++) {
      if (!Number.isFinite(offset) || offset < 0) break;
      const pageRes = customCaller
        ? await customCaller(up, 'GetExport', { exportId, offset }, timeoutMs)
        : await callAnyTool(up, 'GetExport', { exportId, offset }, timeoutMs);
      const pageText = textOf(pageRes);
      if (isToolFailure(pageRes)) {
        return { ok: false, error: `GetExport(${exportId}, offset=${offset}) 失败：${pageText}` };
      }
      let p;
      try {
        p = JSON.parse(pageText);
      } catch {
        return { ok: false, error: `GetExport(${exportId}, offset=${offset}) 返回非 JSON：${pageText.slice(0, 300)}` };
      }
      const pMeta = getExportMeta(p);
      const pageErr = pMeta.error || pMeta.Error || (p && (p.error || p.Error));
      if (pageErr) {
        return { ok: false, error: `GetExport(${exportId}, offset=${offset}) 返回错误：${pageErr}` };
      }
      const slice = p && typeof p === 'object' ? extractExportSlice(p) : null;
      if (slice === null) {
        return { ok: false, error: `GetExport(${exportId}, offset=${offset}) 缺少分片文本字段` };
      }
      chunks.push(slice);
      const pageEof = pMeta.eof !== undefined ? pMeta.eof : pMeta.Eof !== undefined ? pMeta.Eof : (p.eof ?? p.Eof);
      eof = Boolean(pageEof);
      const rawNext = pMeta.nextOffset ?? pMeta.NextOffset ?? p.nextOffset ?? p.NextOffset;
      const nextOff = rawNext !== undefined && rawNext !== null ? Number(rawNext) : offset + slice.length;
      if (!Number.isFinite(nextOff) || nextOff <= offset) break;
      offset = nextOff;
    }
    if (!eof) {
      return { ok: false, error: `GetExport(${exportId}) 超过最大页数 ${maxPages} 仍未结束` };
    }
    return { ok: true, unwrapped: true, text: chunks.join('') };
  }

  async function invokeTool(up, tool, toolArgs, timeoutMs = 900000, customCaller = null) {
    try {
      const res = customCaller
        ? await customCaller(up, tool, toolArgs, timeoutMs)
        : await callAnyTool(up, tool, toolArgs, timeoutMs);
      const rawText = textOf(res);
      const bad = isToolFailure(res);
      if (bad) {
        return { ok: false, res, text: rawText, error: rawText };
      }
      const paged = await unwrapPagedExportText(up, tool, rawText, timeoutMs, customCaller);
      if (!paged.ok) {
        return { ok: false, res, text: paged.error, error: paged.error };
      }
      return { ok: true, res, text: paged.text, error: null };
    } catch (e) {
      return { ok: false, res: null, text: e.message || String(e), error: e.message || String(e) };
    }
  }

  async function runPlan(plan, opts = {}) {
    const steps = [];
    const customCaller = opts && typeof opts.call === 'function' ? opts.call : null;
    let outcomeUnknownMeta = null;
    for (const step of plan) {
      ensureLockOwnership();
      const up = upstreams.get(step.server);
      if (!up || !up.ready) {
        const tolerated = !!step.optional;
        steps.push({
          server: step.server,
          tool: step.tool,
          ok: false,
          optional: !!step.optional,
          ignored: tolerated,
          error: `上游 ${step.server} 未就绪`,
        });
        if (!tolerated) break;
        continue;
      }
      try {
        const res = customCaller
          ? await customCaller(up, step.tool, step.arguments, 900000)
          : await callAnyTool(up, step.tool, step.arguments, 900000);
        const text = textOf(res);
        const bad = isToolFailure(res);
        const ignored = bad && isTolerableFailure(step, text);
        steps.push({
          server: step.server,
          tool: step.tool,
          ok: !bad,
          optional: !!step.optional,
          ignored,
          output: text.slice(0, 4000),
        });
        audit({ event: 'write', server: step.server, tool: step.tool, ok: !bad, ignored });
        if (bad && !ignored) break;
      } catch (e) {
        const ignored = !!step.optional;
        const unknownOutcome = !ignored && isOutcomeUnknownError(e);
        if (unknownOutcome) {
          outcomeUnknownMeta = buildOutcomeUnknownPayload({
            server: step.server,
            tool: step.tool,
            error: e.message,
          });
        }
        steps.push({
          server: step.server,
          tool: step.tool,
          ok: false,
          optional: !!step.optional,
          ignored,
          ...(unknownOutcome ? { outcome_unknown: true, retry_prohibited: true } : {}),
          error: e.message,
        });
        audit({
          event: 'write',
          server: step.server,
          tool: step.tool,
          ok: false,
          ignored,
          ...(unknownOutcome ? { outcome_unknown: true } : {}),
          error: e.message,
        });
        if (!ignored) break;
      }
    }
    const effective = steps.filter((s) => !s.ignored);
    const done = steps.length === plan.length && effective.every((s) => s.ok);
    if (!done) {
      return failJson('执行写入计划失败', {
        executed: false,
        ...(outcomeUnknownMeta || {}),
        steps,
      });
    }
    return ok({ executed: true, steps });
  }

  function parseExpectedHash(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return null;
    if (s.toLowerCase() === 'absent') return { raw: s, absent: true, tag: null, hex: null };
    const m = s.match(/^(logic|s7dcl|xml|a):([a-f0-9]{64})$/i);
    if (m) return { raw: s, absent: false, tag: m[1].toLowerCase(), hex: m[2].toLowerCase() };
    return { raw: s, absent: false, tag: null, hex: s.toLowerCase() };
  }

  function hashesMatch(parsedExpected, actualHash) {
    if (!parsedExpected) return true;
    if (parsedExpected.absent) return actualHash === 'absent';
    if (!actualHash || actualHash === 'absent') return false;
    const actualHex = String(actualHash).includes(':') ? String(actualHash).split(':').slice(1).join(':') : String(actualHash);
    if (parsedExpected.tag) {
      return String(actualHash).toLowerCase() === `${parsedExpected.tag}:${parsedExpected.hex}`;
    }
    return actualHex.toLowerCase() === parsedExpected.hex;
  }

  function isNotFoundText(text) {
    return /\bnot found\b|does not exist|未找到|不存在/i.test(String(text || ''));
  }

  async function resolveBlockPathB(up, plc, block, parsedGroup, parsedName) {
    let resolvedBlockPath = parsedGroup ? `${parsedGroup}/${parsedName}` : block;
    if (!parsedGroup && canCallTool(up, 'GetBlocksWithHierarchy')) {
      const hierCall = await invokeTool(up, 'GetBlocksWithHierarchy', { softwarePath: plc }, 300000);
      if (hierCall.ok) {
        const hier = findBlockInHierarchy(hierCall.text, parsedName);
        if (hier.valid) {
          if (hier.ambiguous) {
            return {
              ok: false,
              error: `块 "${parsedName}" 在多个分组中存在重名，请传入完整组路径`,
              candidates: hier.matches.map((m) => m.originPath),
            };
          }
          if (hier.match) resolvedBlockPath = hier.match.originPath;
        }
      }
    }
    return { ok: true, resolvedBlockPath };
  }

  async function probeLiveBlockHash({ up, active, plc, block, parsedGroup, parsedName, basisTag }) {
    if (active === 'b') {
      const resolved = await resolveBlockPathB(up, plc, block, parsedGroup, parsedName);
      if (!resolved.ok) return { ok: false, reason: 'ambiguous', error: resolved.error, candidates: resolved.candidates };
      const bp = resolved.resolvedBlockPath;
      const tag = basisTag === 'logic' || basisTag === 's7dcl' || basisTag === 'xml' ? basisTag : 'xml';
      if (tag === 'logic') {
        const lr = await invokeTool(up, 'DescribeBlockLogic', { softwarePath: plc, blockPath: bp }, 300000);
        if (!lr.ok) {
          if (isNotFoundText(lr.text)) return { ok: true, hash: 'absent', tag };
          return { ok: false, reason: 'probe_failed', error: lr.text.slice(0, 1200) };
        }
        return { ok: true, hash: `logic:${sha256Text(lr.text)}`, tag };
      }
      const dir = ensureDir(path.join(OUTBOX_DIR, `${stamp()}_hash_${slug(bp)}`));
      const tool = tag === 's7dcl' ? 'ExportAsDocuments' : 'ExportBlock';
      const expRes = await invokeTool(up, tool, { softwarePath: plc, blockPath: bp, exportPath: dir, preservePath: false }, 300000);
      const files = collectBlockFiles(dir);
      if (!expRes.ok && files.length === 0) {
        if (isNotFoundText(expRes.text)) return { ok: true, hash: 'absent', tag };
        return { ok: false, reason: /is inconsistent/i.test(expRes.text) ? 'inconsistent' : 'probe_failed', error: expRes.text.slice(0, 1200) };
      }
      const h = computeFilesHash(files, tag);
      return h ? { ok: true, hash: h, tag } : { ok: true, hash: 'absent', tag };
    }
    if (active === 'a') {
      const dir = ensureDir(path.join(OUTBOX_DIR, `${stamp()}_hash_${slug(block)}`));
      const expRes = await invokeTool(up, 'export_program_blocks', { target_directory: dir, block_names: [block], ...(plc ? { plc_name: plc } : {}) }, 300000);
      const files = collectBlockFiles(dir);
      if (!expRes.ok && files.length === 0) {
        if (isNotFoundText(expRes.text)) return { ok: true, hash: 'absent', tag: 'a' };
        return { ok: false, reason: 'probe_failed', error: expRes.text.slice(0, 1200) };
      }
      const h = computeFilesHash(files, 'a');
      return h ? { ok: true, hash: h, tag: 'a' } : { ok: true, hash: 'absent', tag: 'a' };
    }
    return { ok: false, reason: 'unsupported_upstream', error: `当前上游 ${active} 请改用 d_call 调用原生哈希检查` };
  }

  /* ---------------------------------------------------------------- */
  /* P1-2：d_read_block（子组自动解析 + EngineeringNotSupported 引导）*/
  /* ---------------------------------------------------------------- */

  async function handleReadBlock(args) {
    const active = getActive();
    if (!active) return fail('还没有活动上游，先 d_connect');
    ensureLockOwnership();
    const up = await ensureUpstream(active);
    const { block: parsedName, group: parsedGroup } = normalizeBlockTarget(args.block, args.group);
    const block = stripRoot(args.block);
    if (!block || !parsedName) return fail('缺少 block 参数（块名，如 Main 或 Group/Sub/Name）');
    const plc = args.plc || 'PLC';

    let exportBase = OUTBOX_DIR;
    const customExportBase = typeof ctx.getExportDir === 'function' ? ctx.getExportDir() : null;
    if (customExportBase) {
      const safeExp = validateSafeOutputPath(customExportBase);
      if (!safeExp.ok) {
        return fail(`预设导出目录不安全：${safeExp.reason}`, safeExp);
      }
      exportBase = safeExp.resolved;
    }

    const collectOmittedMeta = (files) => {
      const omitted = (files || []).filter((f) => f && f.omitted === true);
      if (omitted.length === 0) return {};
      return {
        omitted_files: omitted.map((f) => ({
          name: f.name,
          path: f.path,
          chars: f.chars,
          bytes: f.bytes,
          maxItemChars: f.maxItemChars,
        })),
      };
    };

    if (active === 'b') {
      const fmt = args.format ? String(args.format).toLowerCase() : '';
      if (!fmt) {
        const logicRes = await invokeTool(up, 'DescribeBlockLogic', { softwarePath: plc, blockPath: block }, 600000);
        if (!logicRes.ok) {
          return fail(`读取块逻辑失败（DescribeBlockLogic）：${logicRes.text.slice(0, 1500)}`, {
            server: 'b',
            blockPath: block,
          });
        }
        const contentHash = `logic:${sha256Text(logicRes.text)}`;
        const parsedLogic = parseLoose(logicRes.text);
        if (parsedLogic && typeof parsedLogic === 'object' && !Array.isArray(parsedLogic)) {
          return ok({ ...parsedLogic, content_hash: contentHash });
        }
        return ok({ server: 'b', format: 'logic', blockPath: block, content_hash: contentHash, logic: logicRes.text });
      }
      if (fmt !== 's7dcl' && fmt !== 'xml') {
        return fail(`B 上 d_read_block 仅支持默认逻辑骨架或 format=s7dcl / xml（收到：${args.format}）`);
      }

      // ExportAsDocuments / ExportBlock 在不带组路径时只查根目录，不递归子组；若未传 group 则先用工程树解析唯一位置
      const resolved = await resolveBlockPathB(up, plc, block, parsedGroup, parsedName);
      if (!resolved.ok) {
        return fail(resolved.error, {
          server: 'b',
          block: parsedName,
          candidates: resolved.candidates,
        });
      }
      const resolvedBlockPath = resolved.resolvedBlockPath;

      const dir = ensureDir(path.join(exportBase, `${stamp()}_${slug(resolvedBlockPath)}`));
      const tool = fmt === 's7dcl' ? 'ExportAsDocuments' : 'ExportBlock';
      const expRes = await invokeTool(
        up,
        tool,
        { softwarePath: plc, blockPath: resolvedBlockPath, exportPath: dir, preservePath: false },
        600000
      );
      const files = collectBlockFiles(dir);

      if (!expRes.ok && files.length === 0) {
        const errText = expRes.text || '';
        const fallbackToXml = args.fallback_to_xml === true || args.fallbackToXml === true;
        if (fmt === 's7dcl' && isEngineeringNotSupportedError(errText)) {
          if (!fallbackToXml) {
            return fail(
              `块 "${resolvedBlockPath}" 不支持导出为 .s7dcl（TIA V20 ExportAsDocuments 不支持 SCL 或混合语言块：EngineeringNotSupportedException）。` +
                `请改用 format="xml" 获取完整 SimaticML XML（含接口与逻辑，可回写），或传 fallback_to_xml: true 自动回退导出 XML；` +
                `若仅需查看代码正文可省略 format（注意 DescribeBlockLogic 不含 VAR 接口声明）。`,
              {
                server: 'b',
                requested_format: 's7dcl',
                blockPath: resolvedBlockPath,
                upstream: errText.slice(0, 1500),
              }
            );
          }
          const xmlRes = await invokeTool(
            up,
            'ExportBlock',
            { softwarePath: plc, blockPath: resolvedBlockPath, exportPath: dir, preservePath: false },
            600000
          );
          const xmlFiles = collectBlockFiles(dir);
          if (!xmlRes.ok && xmlFiles.length === 0) {
            return fail('s7dcl 不支持该块且回退 ExportBlock(xml) 也失败', {
              server: 'b',
              requested_format: 's7dcl',
              blockPath: resolvedBlockPath,
              fallback_reason: errText.slice(0, 600),
              upstream: xmlRes.text.slice(0, 1500),
            });
          }
          const xmlDiskVerification = verifyExportedFiles(xmlFiles);
          if (xmlFiles.length > 0 && !xmlDiskVerification.diskVerified) {
            return fail('导出落盘校验未通过（存在空文件或损坏 XML/s7res）', {
              server: 'b',
              requested_format: 's7dcl',
              blockPath: resolvedBlockPath,
              exportedTo: dir,
              diskVerification: xmlDiskVerification,
              upstreamResult: xmlRes.text.slice(0, 2000),
            });
          }
          return ok({
            server: 'b',
            format: 'xml',
            requested_format: 's7dcl',
            actual_format: 'xml',
            fallback_used: true,
            fallback_reason: errText.slice(0, 600),
            blockPath: resolvedBlockPath,
            content_hash: computeFilesHash(xmlFiles, 'xml'),
            diskVerification: xmlDiskVerification,
            ...collectOmittedMeta(xmlFiles),
            exportedTo: dir,
            upstreamResult: xmlRes.text.slice(0, 2000),
            files: xmlFiles,
            note: '该块不支持 .s7dcl 导出，已按 fallback_to_xml=true 自动回退为 ExportBlock(xml) 并读回 SimaticML XML',
          });
        }
        if (/is inconsistent/i.test(errText)) {
          return fail(`块 "${resolvedBlockPath}" 当前处于未编译一致状态（IsConsistent=false），TIA Openness 拒绝导出不一致块，请先运行 d_compile 编译后再读取`, {
            server: 'b',
            format: fmt,
            blockPath: resolvedBlockPath,
            inconsistent: true,
            upstream: errText.slice(0, 1500),
          });
        }
        return fail(`导出块失败（${tool} 报错且目录里没有任何文件）`, {
          server: 'b',
          format: fmt,
          blockPath: resolvedBlockPath,
          upstream: errText.slice(0, 2000),
        });
      }

      const diskVerification = verifyExportedFiles(files);
      if (files.length > 0 && !diskVerification.diskVerified) {
        return fail('导出落盘校验未通过（存在空文件或损坏 XML/s7res）', {
          server: 'b',
          format: fmt,
          blockPath: resolvedBlockPath,
          exportedTo: dir,
          diskVerification,
          upstreamResult: expRes.text.slice(0, 2000),
        });
      }

      return ok({
        server: 'b',
        format: fmt,
        blockPath: resolvedBlockPath,
        content_hash: computeFilesHash(files, fmt),
        diskVerification,
        ...collectOmittedMeta(files),
        exportedTo: dir,
        upstreamResult: expRes.text.slice(0, 2000),
        files,
        note: files.length ? `已通过 ${tool} 导出并读回块文件` : '目录里没有块文件，看 upstreamResult',
      });
    }

    if (active === 'a') {
      const dir = ensureDir(path.join(exportBase, `${stamp()}_${slug(block)}`));
      const params = { target_directory: dir, block_names: [block] };
      if (args.format) params.export_format = args.format; // A 的默认是 simaticml，不要硬塞 xml
      if (args.plc) params.plc_name = args.plc;
      const expRes = await invokeTool(up, 'export_program_blocks', params, 600000);
      // 目录是本次调用专属的，直接递归读目录，不依赖上游返回文本的路径格式
      const files = collectBlockFiles(dir);
      if (!expRes.ok && files.length === 0) {
        return fail('导出块失败（上游报错且目录里没有任何文件）', { upstream: expRes.text.slice(0, 2000) });
      }
      const diskVerification = verifyExportedFiles(files);
      if (files.length > 0 && !diskVerification.diskVerified) {
        return fail('导出落盘校验未通过（存在空文件或损坏 XML/s7res）', {
          server: 'a',
          exportedTo: dir,
          diskVerification,
          upstreamResult: expRes.text.slice(0, 2000),
        });
      }
      return ok({
        server: 'a',
        content_hash: computeFilesHash(files, 'a'),
        diskVerification,
        ...collectOmittedMeta(files),
        exportedTo: dir,
        upstreamResult: expRes.text.slice(0, 2000),
        files,
        note: files.length ? '已把导出目录里的块文件（含 .s7res）内容带回' : '目录里没有块文件，看 upstreamResult',
      });
    }

    return fail('C 的读块要用 plc_read(operations=[...])，形状较特殊，请用 d_call 指定参数');
  }

  /* ---------------------------------------------------------------- */
  /* P0-1：B 侧 .scl 预检、备份校验、事务执行与补偿回滚               */
  /* ---------------------------------------------------------------- */

  async function probeBlockPreflight({ up, softwarePath, block, requestedGroup, ancillaryDecls, isConfirm }) {
    const base = {
      probed: false,
      probeError: null,
      exists: null,
      blockName: block,
      originPath: null,
      originGroup: null,
      targetGroup: requestedGroup || '',
      relocate: false,
      blockType: null,
      number: null,
      autoNumber: null,
      pinnedBlockNumber: null,
      isConsistent: null,
      isKnowHowProtected: null,
      isLibraryInstance: false,
      libraryTypeInfo: null,
      crossReferenceAvailable: null,
      crossReferenceCount: null,
      existingAncillaryBlocks: [],
      multiBlockSource: ancillaryDecls.length > 0,
      ancillaryDeclarations: ancillaryDecls,
    };

    if (!canCallTool(up, 'GetBlocksWithHierarchy')) {
      return { ok: true, preflight: base };
    }

    const hierCall = await invokeTool(up, 'GetBlocksWithHierarchy', { softwarePath }, 300000);
    if (!hierCall.ok) {
      base.probeError = hierCall.text.slice(0, 600);
      if (isConfirm) {
        return {
          ok: false,
          error: `预检失败（GetBlocksWithHierarchy 无法获取工程块树，为安全起见中止写入）：${base.probeError}`,
          preflight: base,
        };
      }
      return { ok: true, preflight: base };
    }

    const hier = findBlockInHierarchy(hierCall.text, block);
    if (!hier.valid) {
      base.probeError = 'GetBlocksWithHierarchy 返回结构无法解析';
      if (isConfirm) {
        return { ok: false, error: `预检失败：${base.probeError}`, preflight: base };
      }
      return { ok: true, preflight: base };
    }

    if (hier.ambiguous) {
      return {
        ok: false,
        error: `工程中存在多个同名块 "${block}"（${hier.matches.map((m) => m.originPath).join(', ')}），无法安全定位覆盖目标`,
        preflight: base,
      };
    }

    base.probed = true;
    base.existingAncillaryBlocks = ancillaryDecls
      .filter((d) => hier.allBlockMap.has(d.name.toLowerCase()))
      .map((d) => ({ ...d, originPath: hier.allBlockMap.get(d.name.toLowerCase()).originPath }));

    if (!hier.found) {
      base.exists = false;
      return { ok: true, preflight: base };
    }

    const m = hier.match;
    base.exists = true;
    base.blockName = m.name;
    base.originPath = m.originPath;
    base.originGroup = m.originGroup;
    base.targetGroup = requestedGroup || m.originGroup || '';
    base.relocate = base.targetGroup !== (m.originGroup || '');
    base.blockType = m.typeName;
    base.programmingLanguage = m.programmingLanguage || null;
    base.isConsistent = m.isConsistent;
    base.isKnowHowProtected = m.isKnowHowProtected;
    base.isLibraryInstance = !!m.isLibraryInstance;
    base.libraryTypeInfo = m.libraryTypeInfo || null;
    base.number = m.number;
    base.autoNumber = m.autoNumber;
    if (m.autoNumber === false && m.number !== null) {
      base.pinnedBlockNumber = m.number;
    }

    // 实时核实 IsConsistent 与属性（避免层次树缓存缺字段）
    if (canCallTool(up, 'GetBlockInfo')) {
      const infoCall = await invokeTool(up, 'GetBlockInfo', { softwarePath, blockPath: m.originPath }, 300000);
      if (infoCall.ok) {
        const infoObj = parseLoose(infoCall.text);
        if (infoObj && typeof infoObj === 'object') {
          const ic = infoObj.isConsistent ?? infoObj.IsConsistent;
          if (typeof ic === 'boolean') base.isConsistent = ic;
          const kp = infoObj.isKnowHowProtected ?? infoObj.IsKnowHowProtected;
          if (typeof kp === 'boolean') base.isKnowHowProtected = kp;
          const libFlag = infoObj.isLibraryInstance ?? infoObj.IsLibraryInstance;
          if (typeof libFlag === 'boolean' && libFlag) base.isLibraryInstance = true;
          const tn = infoObj.typeName ?? infoObj.TypeName;
          if (tn) base.blockType = tn;
          const pl = infoObj.programmingLanguage ?? infoObj.ProgrammingLanguage;
          if (pl) base.programmingLanguage = pl;
          if (infoObj.isSafety === true || infoObj.IsSafety === true || infoObj.isFailsafe === true) {
            base.isSafety = true;
          }
          const attrs = extractBlockAttributes(infoObj.attributes ?? infoObj.Attributes);
          if (attrs.isLibraryInstance) base.isLibraryInstance = true;
          if (attrs.libraryTypeInfo) {
            base.libraryTypeInfo = { ...(base.libraryTypeInfo || {}), ...attrs.libraryTypeInfo };
          }
          if (attrs.number !== null) base.number = attrs.number;
          if (attrs.autoNumber !== null) base.autoNumber = attrs.autoNumber;
          if (base.autoNumber === false && base.number !== null) {
            base.pinnedBlockNumber = base.number;
          }
        }
      }
    }

    // 干跑预览且未阻止时，调一次只读 DeletePlcBlock(dryRun:true) 取 pinnedBlockNumber 与交叉引用
    if (!isConfirm && base.isConsistent !== false && canCallTool(up, 'DeletePlcBlock')) {
      const delPreview = await invokeTool(
        up,
        'DeletePlcBlock',
        { softwarePath, blockPath: m.originPath, dryRun: true },
        300000
      );
      if (delPreview.ok) {
        const delObj = parseLoose(delPreview.text);
        const data = delObj && (delObj.data || delObj.Data || delObj);
        if (data && typeof data === 'object') {
          const pinned = data.pinnedBlockNumber ?? data.PinnedBlockNumber;
          if (typeof pinned === 'number') {
            base.pinnedBlockNumber = pinned;
            base.number = pinned;
            base.autoNumber = false;
          }
          const crAvail = data.crossReferenceAvailable ?? data.CrossReferenceAvailable;
          const crCount = data.crossReferenceCount ?? data.CrossReferenceCount;
          if (typeof crAvail === 'boolean') base.crossReferenceAvailable = crAvail;
          if (typeof crCount === 'number') base.crossReferenceCount = crCount;
        }
      }
    }

    return { ok: true, preflight: base };
  }

  function verifyBackupXml(backupDir, blockName, metaInfo) {
    let xmlPath = path.join(backupDir, `${blockName}.xml`);
    if (!fs.existsSync(xmlPath)) {
      const xmls = fs.readdirSync(backupDir).filter((f) => /\.xml$/i.test(f));
      if (xmls.length > 0) xmlPath = path.join(backupDir, xmls[0]);
    }
    if (!fs.existsSync(xmlPath)) {
      return { ok: false, error: `ExportBlock 未在 ${backupDir} 生成 .xml 备份文件` };
    }
    const buf = fs.readFileSync(xmlPath);
    if (buf.length === 0) {
      return { ok: false, error: `导出的备份文件为空（0 字节）：${xmlPath}` };
    }
    const txt = buf.toString('utf8').replace(/^\uFEFF/, '');
    if (!/<\s*Document\b/i.test(txt)) {
      return { ok: false, error: `导出的备份 XML 缺少 <Document 根节点：${xmlPath}` };
    }
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const metaPath = path.join(backupDir, 'backup.json');
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ ...metaInfo, xmlPath, sha256, bytes: buf.length }, null, 2),
      'utf8'
    );
    return { ok: true, xmlPath, metaPath, sha256, bytes: buf.length };
  }

  async function cleanupBlockResidue({ up, softwarePath, block, originGroup, targetGroup, steps, recordStep }) {
    const pathsToDelete = new Set();
    if (canCallTool(up, 'GetBlocksWithHierarchy')) {
      const hierCall = await invokeTool(up, 'GetBlocksWithHierarchy', { softwarePath }, 300000);
      if (hierCall.ok) {
        const hier = findBlockInHierarchy(hierCall.text, block);
        if (hier.valid) {
          for (const m of hier.matches) pathsToDelete.add(m.originPath);
        }
      }
    }
    if (pathsToDelete.size === 0) {
      pathsToDelete.add(String(block));
      if (targetGroup) pathsToDelete.add(`${targetGroup}/${block}`);
      if (originGroup) pathsToDelete.add(`${originGroup}/${block}`);
    }

    let allCleaned = true;
    const errors = [];
    for (const bp of pathsToDelete) {
      const args = { softwarePath, blockPath: bp, dryRun: false };
      const r = await invokeTool(up, 'DeletePlcBlock', args, 300000);
      const ignored = !r.ok && isTolerableFailure({ allowNotFound: true }, r.text);
      recordStep('rollback', 'DeletePlcBlock', args, r.ok, ignored, r.text);
      if (!r.ok && !ignored) {
        allCleaned = false;
        errors.push(`清理残片 "${bp}" 失败：${r.text.slice(0, 400)}`);
      }
    }
    return { ok: allCleaned, errors };
  }

  async function performRollback({
    up,
    softwarePath,
    block,
    preflight,
    backup,
    failedStep,
    steps,
    recordStep,
  }) {
    const originGroup = preflight.originGroup || '';
    const targetGroup = preflight.targetGroup || '';
    const rollback = {
      needed: true,
      attempted: true,
      ok: false,
      state: 'failed',
      restoredGroup: null,
      residueRemoved: false,
      numberBefore: preflight.pinnedBlockNumber ?? preflight.number ?? null,
      numberAfter: null,
      manualRecovery: null,
      errors: [],
    };

    // 新建块在 compile 失败时只需清除新建的残片，无需导入旧 XML
    if (preflight.exists === false) {
      const clean = await cleanupBlockResidue({
        up,
        softwarePath,
        block,
        originGroup,
        targetGroup,
        steps,
        recordStep,
      });
      rollback.residueRemoved = clean.ok;
      rollback.ok = clean.ok;
      rollback.state = clean.ok ? 'cleaned_new_block' : 'failed';
      rollback.errors.push(...clean.errors);
      return rollback;
    }

    if (!backup.path) {
      rollback.state = 'impossible_no_backup';
      rollback.errors.push('本次为无备份覆盖（allow_unbacked_overwrite=true），无法回滚恢复原块');
      writePendingRecovery({
        ts: new Date().toISOString(),
        phase: failedStep,
        softwarePath,
        block,
        originPath: preflight.originPath,
        originGroup,
        backupXmlPath: null,
        reason: `无备份覆盖在 ${failedStep} 失败`,
      });
      return rollback;
    }

    const clean = await cleanupBlockResidue({
      up,
      softwarePath,
      block,
      originGroup,
      targetGroup,
      steps,
      recordStep,
    });
    rollback.residueRemoved = clean.ok;
    rollback.errors.push(...clean.errors);

    const primaryImportArgs = { softwarePath, groupPath: originGroup, importPath: backup.path };
    let impRes = await invokeTool(up, 'ImportBlock', primaryImportArgs, 600000);
    recordStep('rollback', 'ImportBlock', primaryImportArgs, impRes.ok, false, impRes.text);

    if (impRes.ok) {
      rollback.ok = true;
      rollback.state = 'restored';
      rollback.restoredGroup = originGroup;
    } else {
      rollback.errors.push(`ImportBlock(${originGroup || '<root>'}) 失败：${impRes.text.slice(0, 400)}`);
      const groupMissing =
        !!originGroup && /group|not found|未找到|不存在/i.test(impRes.text);
      let restoredViaCreate = false;

      if (groupMissing && canCallTool(up, 'CreatePlcBlockGroup')) {
        const grpArgs = { softwarePath, groupPath: originGroup };
        const grpRes = await invokeTool(up, 'CreatePlcBlockGroup', grpArgs, 300000);
        recordStep('rollback', 'CreatePlcBlockGroup', grpArgs, grpRes.ok, false, grpRes.text);
        if (grpRes.ok) {
          const retryRes = await invokeTool(up, 'ImportBlock', primaryImportArgs, 600000);
          recordStep('rollback', 'ImportBlock', primaryImportArgs, retryRes.ok, false, retryRes.text);
          if (retryRes.ok) {
            rollback.ok = true;
            rollback.state = 'restored';
            rollback.restoredGroup = originGroup;
            restoredViaCreate = true;
          } else {
            rollback.errors.push(`建组后重试 ImportBlock 失败：${retryRes.text.slice(0, 400)}`);
          }
        } else {
          rollback.errors.push(`CreatePlcBlockGroup("${originGroup}") 失败：${grpRes.text.slice(0, 300)}`);
        }
      }

      if (!restoredViaCreate && originGroup) {
        const rootImportArgs = { softwarePath, groupPath: '', importPath: backup.path };
        const rootRes = await invokeTool(up, 'ImportBlock', rootImportArgs, 600000);
        recordStep('rollback', 'ImportBlock', rootImportArgs, rootRes.ok, false, rootRes.text);
        if (rootRes.ok) {
          rollback.ok = true;
          rollback.state = 'restored_to_root';
          rollback.restoredGroup = '';
        } else {
          rollback.errors.push(`降级根目录 ImportBlock 失败：${rootRes.text.slice(0, 400)}`);
        }
      }
    }

    if (rollback.ok && canCallTool(up, 'CompileAndDiagnosePlc')) {
      const rbCmp = await invokeTool(up, 'CompileAndDiagnosePlc', { softwarePath }, 900000);
      const rbDiag = checkSclCompileDiagnostics(
        rbCmp.res || rbCmp.text,
        preflight.blockName || block,
        rollback.restoredGroup || ''
      );
      rollback.recompiled = !rbDiag.hasTargetErrors;
      if (typeof recordStep === 'function') {
        recordStep('rollback_compile', 'CompileAndDiagnosePlc', { softwarePath }, rollback.recompiled, true, rbCmp.text);
      }
    }

    if (rollback.ok && canCallTool(up, 'GetBlockInfo')) {
      const checkPath = rollback.restoredGroup
        ? `${rollback.restoredGroup}/${preflight.blockName || block}`
        : preflight.blockName || block;
      const verifyCall = await invokeTool(up, 'GetBlockInfo', { softwarePath, blockPath: checkPath }, 300000);
      if (verifyCall.ok) {
        const info = parseLoose(verifyCall.text);
        const attrs = extractBlockAttributes(info && (info.attributes ?? info.Attributes));
        if (attrs.number !== null) rollback.numberAfter = attrs.number;
        if (
          rollback.numberBefore !== null &&
          rollback.numberAfter !== null &&
          rollback.numberBefore !== rollback.numberAfter
        ) {
          if (rollback.state === 'restored') rollback.state = 'restored_number_mismatch';
          rollback.errors.push(
            `块已恢复，但块号变化：原 ${rollback.numberBefore} → 现 ${rollback.numberAfter}`
          );
        }
      }
    }

    if (!rollback.ok) {
      rollback.manualRecovery = {
        tool: 'ImportBlock',
        arguments: primaryImportArgs,
        ...(originGroup ? { fallbackArguments: { softwarePath, groupPath: '', importPath: backup.path } } : {}),
        backupMetaPath: backup.metaPath,
      };
      writePendingRecovery({
        ts: new Date().toISOString(),
        phase: failedStep,
        softwarePath,
        block,
        originPath: preflight.originPath,
        originGroup,
        backupXmlPath: backup.path,
        backupMetaPath: backup.metaPath,
        sha256: backup.sha256,
        reason: rollback.errors.join(' | ').slice(0, 800) || failedStep,
        manualRecovery: rollback.manualRecovery,
      });
    }

    return rollback;
  }

  async function executeSclWriteTransaction({
    up,
    softwarePath,
    block,
    safeBlock,
    filePath,
    preflight,
    backupPolicy,
    overwrite,
    onCompileError,
    warnings,
  }) {
    const steps = [];
    let phase = 'preflight';
    let failedStep = null;
    let failureReason = '';
    let hasDeletedBlock = false;
    let compileDiagnostics = null;
    let placed = false;
    let residueAt = null;

    const backup = {
      status: backupPolicy.status,
      path: null,
      metaPath: null,
      sha256: null,
      bytes: 0,
    };

    let rollback = {
      needed: false,
      attempted: false,
      ok: null,
      state: 'not_needed',
      restoredGroup: null,
      residueRemoved: false,
      numberBefore: preflight.pinnedBlockNumber ?? preflight.number ?? null,
      numberAfter: null,
      manualRecovery: null,
      errors: [],
    };

    const recordStep = (stepPhase, tool, toolArgs, isOk, ignored, output) => {
      steps.push({
        server: 'b',
        phase: stepPhase,
        tool,
        arguments: toolArgs,
        ok: isOk,
        ignored: !!ignored,
        output: String(output || '').slice(0, 4000),
      });
      audit({ event: 'write', phase: stepPhase, server: 'b', tool, ok: isOk, ignored: !!ignored });
    };

    const runStep = async (stepPhase, tool, toolArgs, opts = {}) => {
      ensureLockOwnership();
      const r = await invokeTool(up, tool, toolArgs, opts.timeoutMs || 900000);
      const ignored = !r.ok && isTolerableFailure(opts, r.text);
      recordStep(stepPhase, tool, toolArgs, r.ok, ignored, r.text);
      return { ...r, effectiveOk: r.ok || ignored };
    };

    try {
      // 1) 备份阶段（仅当旧块存在且一致）
      if (backupPolicy.shouldBackup) {
        phase = 'backup';
        const backupDir = ensureDir(path.join(OUTBOX_DIR, `${stamp()}_${safeBlock}_backup`));
        const expArgs = {
          softwarePath,
          blockPath: preflight.originPath,
          exportPath: backupDir,
          preservePath: false,
        };
        const exp = await runStep('backup', 'ExportBlock', expArgs, { timeoutMs: 600000 });
        if (!exp.effectiveOk) {
          backup.status = 'failed';
          failedStep = 'ExportBlock';
          failureReason = `备份导出失败，已在任何删除操作前中止：${exp.text.slice(0, 600)}`;
          return failJson(failureReason, {
            executed: false,
            phase,
            failedStep,
            preflight,
            backup,
            rollback,
            warnings,
            steps,
          });
        }
        const verified = verifyBackupXml(backupDir, preflight.blockName || block, {
          ts: new Date().toISOString(),
          softwarePath,
          blockName: preflight.blockName || block,
          originPath: preflight.originPath,
          originGroup: preflight.originGroup || '',
          targetGroup: preflight.targetGroup || '',
          blockType: preflight.blockType,
          pinnedBlockNumber: preflight.pinnedBlockNumber,
          isConsistent: preflight.isConsistent,
        });
        if (!verified.ok) {
          backup.status = 'failed';
          failedStep = 'VerifyBackup';
          failureReason = `备份校验失败，已在任何删除操作前中止：${verified.error}`;
          return failJson(failureReason, {
            executed: false,
            phase,
            failedStep,
            preflight,
            backup,
            rollback,
            warnings,
            steps,
          });
        }
        backup.status = 'created';
        backup.path = verified.xmlPath;
        backup.metaPath = verified.metaPath;
        backup.sha256 = verified.sha256;
        backup.bytes = verified.bytes;
      } else if (backupPolicy.status === 'skipped_unbacked') {
        audit({
          event: 'unbacked-overwrite',
          softwarePath,
          block,
          originPath: preflight.originPath,
          reason: 'allow_unbacked_overwrite',
        });
      }

      // 2) 暂存外部源（在 DeletePlcBlock 之前导入，失败可零代价中止）
      phase = 'staged';
      const delSrcPre = await runStep(
        'staged',
        'DeletePlcExternalSource',
        { softwarePath, externalSourceName: safeBlock },
        { allowNotFound: true }
      );
      if (!delSrcPre.effectiveOk) {
        failedStep = 'DeletePlcExternalSource';
        failureReason = `清理同名外部源失败：${delSrcPre.text.slice(0, 600)}`;
        return failJson(failureReason, { executed: false, phase, failedStep, preflight, backup, rollback, warnings, steps });
      }
      const impSrc = await runStep('staged', 'ImportPlcExternalSource', {
        softwarePath,
        groupPath: '',
        filePath,
      });
      if (!impSrc.effectiveOk) {
        failedStep = 'ImportPlcExternalSource';
        failureReason = `导入外部源失败：${impSrc.text.slice(0, 600)}`;
        return failJson(failureReason, { executed: false, phase, failedStep, preflight, backup, rollback, warnings, steps });
      }

      // 3) 破坏性删除旧块（若已知存在或未探测）
      if (overwrite && preflight.exists !== false) {
        phase = 'deleted';
        const delPath = preflight.originPath || (preflight.targetGroup ? `${preflight.targetGroup}/${block}` : String(block));
        const delOpts = preflight.exists === true ? {} : { allowNotFound: true };
        const delRes = await runStep(
          'deleted',
          'DeletePlcBlock',
          { softwarePath, blockPath: delPath, dryRun: false },
          delOpts
        );
        if (!delRes.effectiveOk) {
          failedStep = 'DeletePlcBlock';
          failureReason = `删除旧块 "${delPath}" 失败：${delRes.text.slice(0, 600)}`;
          // 若 Delete 抛异常但实际已把块删掉，触发回滚保护；若块仍在则直接中止
          if (preflight.exists === true && canCallTool(up, 'GetBlockInfo')) {
            const checkStillThere = await invokeTool(up, 'GetBlockInfo', { softwarePath, blockPath: delPath }, 120000);
            if (!checkStillThere.ok && /\bnot found\b|不存在|未找到/i.test(checkStillThere.text)) {
              hasDeletedBlock = true;
            }
          }
          if (hasDeletedBlock) {
            rollback = await performRollback({ up, softwarePath, block, preflight, backup, failedStep, steps, recordStep });
          }
          return failJson(failureReason, {
            executed: false,
            phase,
            failedStep,
            preflight,
            backup,
            rollback,
            warnings,
            steps,
          });
        }
        if (preflight.exists === true || delRes.ok) {
          hasDeletedBlock = true;
        }
      }

      // 4) 从外部源生成块
      phase = 'generated';
      const genRes = await runStep('generated', 'GenerateBlocksFromExternalSource', {
        softwarePath,
        externalSourceName: safeBlock,
      });
      if (!genRes.effectiveOk) {
        failedStep = 'GenerateBlocksFromExternalSource';
        failureReason = `从外部源生成块失败：${genRes.text.slice(0, 600)}`;
        if (hasDeletedBlock) {
          rollback = await performRollback({ up, softwarePath, block, preflight, backup, failedStep, steps, recordStep });
        }
        return failJson(failureReason, {
          executed: false,
          phase,
          failedStep,
          preflight,
          backup,
          rollback,
          warnings,
          steps,
        });
      }

      // 5) 编译门：始终走 CompileAndDiagnosePlc 并区分本块错误与 foreignErrors
      phase = 'compiled';
      ensureLockOwnership();
      const cmpArgs = { softwarePath };
      const cmpCall = await invokeTool(up, 'CompileAndDiagnosePlc', cmpArgs, 900000);
      compileDiagnostics = checkSclCompileDiagnostics(
        cmpCall.res || cmpCall.text,
        preflight.blockName || block,
        preflight.targetGroup || ''
      );
      recordStep('compiled', 'CompileAndDiagnosePlc', cmpArgs, !compileDiagnostics.hasTargetErrors, false, cmpCall.text);

      if (compileDiagnostics.hasTargetErrors) {
        failedStep = 'CompileAndDiagnosePlc';
        failureReason = `SCL 编译未通过：${compileDiagnostics.targetErrors.slice(0, 3).join(' | ')}`;
        if (onCompileError === 'keep') {
          if (preflight.targetGroup) {
            placed = false;
            residueAt = '<root>';
          }
          rollback = { ...rollback, needed: false, attempted: false, state: 'skipped_on_compile_error_keep' };
        } else if (hasDeletedBlock || preflight.exists === false) {
          rollback = await performRollback({ up, softwarePath, block, preflight, backup, failedStep, steps, recordStep });
        }
        return failJson(failureReason, {
          executed: false,
          phase,
          failedStep,
          placed,
          ...(residueAt ? { residueAt } : {}),
          preflight,
          backup,
          rollback,
          compileDiagnostics,
          warnings,
          steps,
        });
      }

      // 6) 移入目标分组
      if (preflight.targetGroup) {
        phase = 'placed';
        const movRes = await runStep('placed', 'MoveBlockToGroup', {
          softwarePath,
          blockName: String(preflight.blockName || block),
          targetGroupPath: preflight.targetGroup,
          autoCreateGroup: true,
        });
        if (!movRes.effectiveOk) {
          failedStep = 'MoveBlockToGroup';
          failureReason = `移动块到分组 "${preflight.targetGroup}" 失败：${movRes.text.slice(0, 600)}`;
          if (hasDeletedBlock || preflight.exists === false) {
            rollback = await performRollback({ up, softwarePath, block, preflight, backup, failedStep, steps, recordStep });
          }
          return failJson(failureReason, {
            executed: false,
            phase,
            failedStep,
            placed: false,
            preflight,
            backup,
            rollback,
            compileDiagnostics,
            warnings,
            steps,
          });
        }
        placed = true;

        // MoveBlockToGroup 内部通过导出/删除/重导 XML 移组，会将新位置块重置为 IsConsistent=false，必须随手重编译恢复一致态
        phase = 'post_move_compiled';
        ensureLockOwnership();
        const postCmpCall = await invokeTool(up, 'CompileAndDiagnosePlc', cmpArgs, 900000);
        const postDiag = checkSclCompileDiagnostics(
          postCmpCall.res || postCmpCall.text,
          preflight.blockName || block,
          preflight.targetGroup || ''
        );
        compileDiagnostics = postDiag;
        recordStep('post_move_compiled', 'CompileAndDiagnosePlc', cmpArgs, !postDiag.hasTargetErrors, false, postCmpCall.text);
        if (postDiag.hasTargetErrors) {
          failedStep = 'CompileAndDiagnosePlc';
          failureReason = `移入分组后复编译未通过：${postDiag.targetErrors.slice(0, 3).join(' | ')}`;
          if (onCompileError === 'keep') {
            rollback = { ...rollback, needed: false, attempted: false, state: 'skipped_on_compile_error_keep' };
          } else if (hasDeletedBlock || preflight.exists === false) {
            rollback = await performRollback({ up, softwarePath, block, preflight, backup, failedStep, steps, recordStep });
          }
          return failJson(failureReason, {
            executed: false,
            phase,
            failedStep,
            placed,
            preflight,
            backup,
            rollback,
            compileDiagnostics,
            warnings,
            steps,
          });
        }
      }

      // 7) 清理临时外部源 & 若同块曾挂起恢复则自动清标
      phase = 'cleaned';
      await runStep(
        'cleaned',
        'DeletePlcExternalSource',
        { softwarePath, externalSourceName: safeBlock },
        { allowNotFound: true, optional: true }
      );
      const pending = readPendingRecovery();
      if (
        pending &&
        !pending.corrupt &&
        pending.block &&
        String(pending.block).toLowerCase() === String(block).toLowerCase() &&
        (!pending.softwarePath || pending.softwarePath === softwarePath)
      ) {
        clearPendingRecovery('overwrite-succeeded');
      }

      return ok({
        executed: true,
        phase,
        placed,
        targetGroup: preflight.targetGroup || '',
        preflight,
        backup,
        rollback,
        compileDiagnostics,
        warnings,
        steps,
      });
    } catch (e) {
      // 例如 ensureLockOwnership() 失锁异常：若已删除旧块，记录挂起恢复但不继续操作他人接管的 TIA
      failedStep = failedStep || phase;
      failureReason = e.message || String(e);
      if (hasDeletedBlock && backup.path) {
        writePendingRecovery({
          ts: new Date().toISOString(),
          phase,
          softwarePath,
          block,
          originPath: preflight.originPath,
          originGroup: preflight.originGroup || '',
          backupXmlPath: backup.path,
          backupMetaPath: backup.metaPath,
          sha256: backup.sha256,
          reason: `事务在 ${phase} 阶段异常中断：${failureReason}`,
          manualRecovery: {
            tool: 'ImportBlock',
            arguments: { softwarePath, groupPath: preflight.originGroup || '', importPath: backup.path },
          },
        });
        rollback = { ...rollback, needed: true, attempted: false, ok: false, state: 'aborted_lock_lost' };
      }
      return failJson(failureReason, {
        executed: false,
        phase,
        failedStep,
        preflight,
        backup,
        rollback,
        warnings,
        steps,
      });
    } finally {
      // 尽最大努力清理外部源（仅当仍持锁且未到达 cleaned）
      if (phase !== 'cleaned') {
        try {
          ensureLockOwnership();
          const cl = await invokeTool(
            up,
            'DeletePlcExternalSource',
            { softwarePath, externalSourceName: safeBlock },
            120000
          );
          recordStep('cleanup', 'DeletePlcExternalSource', { softwarePath, externalSourceName: safeBlock }, cl.ok, true, cl.text);
        } catch {}
      }
    }
  }

  async function checkProtectedBlockB({ up, softwarePath, block, group, rawBlockInput, args, content }) {
    const warnings = [];
    if (!canCallTool(up, 'GetBlockInfo')) return { allowed: true, warnings };
    try {
      let infoPath = group ? `${group}/${block}` : rawBlockInput;
      if (!group && canCallTool(up, 'GetBlocksWithHierarchy')) {
        const hierRes = await invokeTool(up, 'GetBlocksWithHierarchy', { softwarePath }, 120000);
        if (hierRes.ok) {
          const hier = findBlockInHierarchy(hierRes.text, block);
          if (hier.valid && hier.match) infoPath = hier.match.originPath;
        }
      }
      const infoCall = await invokeTool(up, 'GetBlockInfo', { softwarePath, blockPath: infoPath }, 120000);
      if (infoCall.ok) {
        const infoObj = parseLoose(infoCall.text);
        if (infoObj && typeof infoObj === 'object') {
          const attrs = extractBlockAttributes(infoObj.attributes ?? infoObj.Attributes);
          const pre = {
            exists: true,
            blockName: block,
            originPath: infoPath,
            programmingLanguage: infoObj.programmingLanguage ?? infoObj.ProgrammingLanguage ?? null,
            isSafety: Boolean(infoObj.isSafety ?? infoObj.IsSafety ?? infoObj.isFailsafe),
            isKnowHowProtected: infoObj.isKnowHowProtected ?? infoObj.IsKnowHowProtected ?? null,
            isLibraryInstance: Boolean(
              infoObj.isLibraryInstance ?? infoObj.IsLibraryInstance ?? attrs.isLibraryInstance
            ),
          };
          const protGuard = checkProtectedBlockGuard(pre, {
            allow_protected_overwrite: args.allow_protected_overwrite,
            allowProtectedOverwrite: args.allowProtectedOverwrite,
            allow_library_instance_overwrite: args.allow_library_instance_overwrite,
            allowLibraryInstanceOverwrite: args.allowLibraryInstanceOverwrite,
            allow_safety_overwrite: args.allow_safety_overwrite,
            allowSafetyOverwrite: args.allowSafetyOverwrite,
            content,
          });
          if (!protGuard.allowed) {
            return { allowed: false, code: protGuard.code, reason: protGuard.reason, preflight: pre };
          }
          warnings.push(...protGuard.warnings);
        }
      }
    } catch {}
    return { allowed: true, warnings };
  }

  async function injectV20LadTitlesViaXml({
    up,
    softwarePath,
    block,
    safeBlock,
    group,
    spec,
    alreadyCompiled,
    recordStep,
  }) {
    const expDir = ensureDir(path.join(OUTBOX_DIR, `${stamp()}_${safeBlock}_v20titles_exp`));
    const blockPath = group ? `${group}/${block}` : block;
    const expArgs = { softwarePath, blockPath, exportPath: expDir, preservePath: false };

    let compiledNow = Boolean(alreadyCompiled);
    let precompileErrMsg = '';
    let expRes = await invokeTool(up, 'ExportBlock', expArgs, 600000);
    recordStep('title_export', 'ExportBlock', expArgs, expRes.ok, false, expRes.text);

    if (!expRes.ok && !compiledNow) {
      const cmpArgs = { softwarePath };
      const cmpRes = await invokeTool(up, 'CompileAndDiagnosePlc', cmpArgs, 900000);
      const cmpDiag = checkSclCompileDiagnostics(cmpRes.res || cmpRes.text, block, group || '');
      recordStep('title_precompile', 'CompileAndDiagnosePlc', cmpArgs, !cmpDiag.hasTargetErrors, false, cmpRes.text);
      compiledNow = true;
      if (!cmpDiag.hasTargetErrors) {
        expRes = await invokeTool(up, 'ExportBlock', expArgs, 600000);
        recordStep('title_export_retry', 'ExportBlock', expArgs, expRes.ok, false, expRes.text);
      } else {
        precompileErrMsg = (cmpDiag.targetErrors || []).slice(0, 5).join(' | ') || cmpRes.text.slice(0, 800);
      }
    }

    if (!expRes.ok) {
      return {
        attempted: true,
        ok: false,
        phase: precompileErrMsg ? 'title_precompile' : 'title_export',
        error: precompileErrMsg
          ? `title_precompile 编译错误（${block}）：${precompileErrMsg}`
          : `ExportBlock 导出待注入 XML 失败：${expRes.text.slice(0, 600)}`,
      };
    }

    let xmlPath = path.join(expDir, `${block}.xml`);
    if (!fs.existsSync(xmlPath)) {
      const xmls = fs.readdirSync(expDir).filter((f) => /\.xml$/i.test(f));
      if (xmls.length > 0) xmlPath = path.join(expDir, xmls[0]);
    }
    if (!fs.existsSync(xmlPath)) {
      return {
        attempted: true,
        ok: false,
        phase: 'title_export',
        error: `ExportBlock 未在 ${expDir} 生成 .xml 文件`,
      };
    }

    const rawXml = fs.readFileSync(xmlPath, 'utf8');
    const injected = injectSimaticMlMultilingualTexts(rawXml, spec);
    if (!injected.ok) {
      return {
        attempted: true,
        ok: false,
        phase: 'title_inject',
        error: injected.error || 'SimaticML MultilingualText 注入失败',
      };
    }

    const patchDir = ensureDir(path.join(INBOX_DIR, `${stamp()}_${safeBlock}_v20titles`));
    const patchedXmlPath = path.join(patchDir, `${safeBlock}.xml`);
    writeBlockFile(patchedXmlPath, injected.xml.replace(/^\uFEFF+/, ''), 'xml');

    const impArgs = { softwarePath, groupPath: group, importPath: patchedXmlPath };
    const impRes = await invokeTool(up, 'ImportBlock', impArgs, 600000);
    recordStep('title_import', 'ImportBlock', impArgs, impRes.ok, false, impRes.text);
    if (!impRes.ok) {
      return {
        attempted: true,
        ok: false,
        phase: 'title_import',
        error: `ImportBlock 回导中文标题 XML 失败：${impRes.text.slice(0, 600)}`,
        xmlPath: patchedXmlPath,
      };
    }

    if (compiledNow) {
      const postCmpArgs = { softwarePath };
      const postCmp = await invokeTool(up, 'CompileAndDiagnosePlc', postCmpArgs, 900000);
      const postDiag = checkSclCompileDiagnostics(postCmp.res || postCmp.text, block, group || '');
      recordStep('title_postcompile', 'CompileAndDiagnosePlc', postCmpArgs, !postDiag.hasTargetErrors, false, postCmp.text);
      if (postDiag.hasTargetErrors) {
        return {
          attempted: true,
          ok: false,
          phase: 'title_postcompile',
          error: `回导中文标题 XML 后编译报错：${postDiag.targetErrors.slice(0, 3).join(' | ')}`,
          compileDiagnostics: postDiag,
          xmlPath: patchedXmlPath,
        };
      }
    }

    return {
      attempted: true,
      ok: true,
      cultures: injected.cultures,
      blockTitleInjected: injected.blockTitleInjected,
      blockCommentInjected: injected.blockCommentInjected,
      networksInjected: injected.networksInjected,
      xmlPath: patchedXmlPath,
    };
  }

  async function executeDocWriteTransaction({
    up,
    softwarePath,
    block,
    safeBlock,
    dir,
    group,
    preflight,
    backupPolicy,
    overwrite,
    onCompileError,
    warnings,
    v20TitleSpec,
  }) {
    const steps = [];
    let phase = 'preflight';
    let failedStep = null;
    let failureReason = '';
    let compileDiagnostics = null;
    const backup = { status: backupPolicy.status, path: null, metaPath: null, sha256: null, bytes: 0 };
    let rollback = {
      needed: false,
      attempted: false,
      ok: null,
      state: 'not_needed',
      restoredGroup: null,
      residueRemoved: false,
      numberBefore: preflight.pinnedBlockNumber ?? preflight.number ?? null,
      numberAfter: null,
      manualRecovery: null,
      errors: [],
    };

    const recordStep = (stepPhase, tool, toolArgs, isOk, ignored, output) => {
      steps.push({
        server: 'b',
        phase: stepPhase,
        tool,
        arguments: toolArgs,
        ok: isOk,
        ignored: !!ignored,
        output: String(output || '').slice(0, 4000),
      });
      audit({ event: 'write', phase: stepPhase, server: 'b', tool, ok: isOk, ignored: !!ignored });
    };

    const runStep = async (stepPhase, tool, toolArgs, opts = {}) => {
      ensureLockOwnership();
      const r = await invokeTool(up, tool, toolArgs, opts.timeoutMs || 900000);
      const ignored = !r.ok && isTolerableFailure(opts, r.text);
      recordStep(stepPhase, tool, toolArgs, r.ok, ignored, r.text);
      return { ...r, effectiveOk: r.ok || ignored };
    };

    try {
      if (backupPolicy.shouldBackup) {
        phase = 'backup';
        const backupDir = ensureDir(path.join(OUTBOX_DIR, `${stamp()}_${safeBlock}_backup`));
        const expArgs = { softwarePath, blockPath: preflight.originPath, exportPath: backupDir, preservePath: false };
        const exp = await runStep('backup', 'ExportBlock', expArgs, { timeoutMs: 600000 });
        if (!exp.effectiveOk) {
          backup.status = 'failed';
          failedStep = 'ExportBlock';
          failureReason = `备份导出失败，已在覆写前中止：${exp.text.slice(0, 600)}`;
          return failJson(failureReason, { executed: false, phase, failedStep, preflight, backup, rollback, warnings, steps });
        }
        const verified = verifyBackupXml(backupDir, preflight.blockName || block, {
          ts: new Date().toISOString(),
          softwarePath,
          blockName: preflight.blockName || block,
          originPath: preflight.originPath,
          originGroup: preflight.originGroup || '',
          targetGroup: preflight.targetGroup || '',
          blockType: preflight.blockType,
          pinnedBlockNumber: preflight.pinnedBlockNumber,
          isConsistent: preflight.isConsistent,
        });
        if (!verified.ok) {
          backup.status = 'failed';
          failedStep = 'VerifyBackup';
          failureReason = `备份校验失败，已在覆写前中止：${verified.error}`;
          return failJson(failureReason, { executed: false, phase, failedStep, preflight, backup, rollback, warnings, steps });
        }
        backup.status = 'created';
        backup.path = verified.xmlPath;
        backup.metaPath = verified.metaPath;
        backup.sha256 = verified.sha256;
        backup.bytes = verified.bytes;
      }

      phase = 'imported';
      const impArgs = {
        softwarePath,
        groupPath: group,
        importPath: dir,
        fileNameWithoutExtension: safeBlock,
        importOption: overwrite ? 'Override' : 'None',
      };
      const impRes = await runStep('imported', 'ImportFromDocuments', impArgs, { timeoutMs: 600000 });
      if (!impRes.effectiveOk) {
        failedStep = 'ImportFromDocuments';
        failureReason = `ImportFromDocuments 导入失败：${impRes.text.slice(0, 600)}`;
        return failJson(failureReason, { executed: false, phase, failedStep, preflight, backup, rollback, warnings, steps });
      }

      phase = 'compiled';
      ensureLockOwnership();
      const cmpArgs = { softwarePath };
      const cmpCall = await invokeTool(up, 'CompileAndDiagnosePlc', cmpArgs, 900000);
      compileDiagnostics = checkSclCompileDiagnostics(
        cmpCall.res || cmpCall.text,
        preflight.blockName || block,
        preflight.targetGroup || ''
      );
      recordStep('compiled', 'CompileAndDiagnosePlc', cmpArgs, !compileDiagnostics.hasTargetErrors, false, cmpCall.text);

      if (compileDiagnostics.hasTargetErrors) {
        failedStep = 'CompileAndDiagnosePlc';
        failureReason = `S7DCL/LAD 编译未通过：${compileDiagnostics.targetErrors.slice(0, 3).join(' | ')}`;
        if (onCompileError === 'keep') {
          rollback = { ...rollback, needed: false, attempted: false, state: 'skipped_on_compile_error_keep' };
        } else {
          rollback = await performRollback({ up, softwarePath, block, preflight, backup, failedStep, steps, recordStep });
        }
        return failJson(failureReason, {
          executed: false,
          phase,
          failedStep,
          preflight,
          backup,
          rollback,
          compileDiagnostics,
          warnings,
          steps,
        });
      }

      let v20TitleInjection = null;
      if (v20TitleSpec) {
        phase = 'title_injected';
        ensureLockOwnership();
        v20TitleInjection = await injectV20LadTitlesViaXml({
          up,
          softwarePath,
          block,
          safeBlock,
          group,
          spec: v20TitleSpec,
          alreadyCompiled: true,
          recordStep,
        });
        if (!v20TitleInjection.ok) {
          failedStep = v20TitleInjection.phase || 'title_injected';
          failureReason = v20TitleInjection.error || 'V20 中文网络标题 XML 注入失败';
          if (onCompileError === 'keep') {
            rollback = { ...rollback, needed: false, attempted: false, state: 'skipped_on_compile_error_keep' };
          } else {
            rollback = await performRollback({ up, softwarePath, block, preflight, backup, failedStep, steps, recordStep });
          }
          return failJson(failureReason, {
            executed: false,
            phase,
            failedStep,
            preflight,
            backup,
            rollback,
            v20TitleInjection,
            compileDiagnostics: v20TitleInjection.compileDiagnostics || compileDiagnostics,
            warnings,
            steps,
          });
        }
      }

      const pending = readPendingRecovery();
      if (
        pending &&
        !pending.corrupt &&
        pending.block &&
        String(pending.block).toLowerCase() === String(block).toLowerCase() &&
        (!pending.softwarePath || pending.softwarePath === softwarePath)
      ) {
        clearPendingRecovery('overwrite-succeeded');
      }

      return ok({
        executed: true,
        transactional: true,
        phase,
        preflight,
        backup,
        rollback,
        compileDiagnostics,
        ...(v20TitleInjection ? { v20TitleInjection } : {}),
        warnings,
        steps,
      });
    } catch (e) {
      failedStep = failedStep || phase;
      failureReason = e.message || String(e);
      if (backup.path) {
        writePendingRecovery({
          ts: new Date().toISOString(),
          phase,
          softwarePath,
          block,
          originPath: preflight.originPath,
          originGroup: preflight.originGroup || '',
          backupXmlPath: backup.path,
          backupMetaPath: backup.metaPath,
          sha256: backup.sha256,
          reason: `S7DCL/LAD 事务在 ${phase} 阶段异常中断：${failureReason}`,
          manualRecovery: {
            tool: 'ImportBlock',
            arguments: { softwarePath, groupPath: preflight.originGroup || '', importPath: backup.path },
          },
        });
        rollback = { ...rollback, needed: true, attempted: false, ok: false, state: 'aborted_lock_lost' };
      }
      return failJson(failureReason, { executed: false, phase, failedStep, preflight, backup, rollback, warnings, steps });
    }
  }

  async function handleWriteBlock(args) {
    const active = getActive();
    if (!active) return fail('还没有活动上游，先 d_connect');
    ensureLockOwnership();
    const up = await ensureUpstream(active);
    const rawBlockInput = stripRoot(args.block);
    const rawGroupInput = stripRoot(args.group);
    // 剥掉 AI 可能照抄的"程序块/Program blocks"根容器前缀；支持 block 写 "Group/Sub/Name"
    const { block, group } = normalizeBlockTarget(args.block, args.group);
    const format = args.format || 'scl';
    if (!block) return fail('缺少 block 参数');
    if (!EXT_BY_FORMAT[format]) return fail(`不支持的 format：${format}（可选 scl / s7dcl / xml / lad-spec）`);

    let content = args.content;
    let resolvedSourcePath = null;
    let loadedSourceText = null;
    const hasEdits = args.edits !== undefined;

    if (hasEdits) {
      if (!Array.isArray(args.edits) || args.edits.length === 0) {
        return fail('edits 必须是非空数组（每项含 old_text / new_text）');
      }
      if (content !== undefined && content !== null && content !== '') {
        return fail('edits 与 content 不能同时传入，请二选一（edits 可配合 source_path 使用，或留空自动读取工程当前块）');
      }
      if (format === 'lad-spec') {
        return fail('edits 补丁模式仅支持 scl / s7dcl / xml 格式，不支持 lad-spec');
      }
    }

    if ((!content || hasEdits) && args.source_path !== undefined && args.source_path !== null) {
      const srcPath = typeof args.source_path === 'string' ? args.source_path.trim() : '';
      if (!srcPath) return fail('source_path 不能为空');
      if (!isAbsoluteSourcePath(srcPath)) {
        return fail(
          `source_path 必须是绝对路径（收到相对路径 "${srcPath}"）。网关进程的 cwd（${process.cwd()}）不是你的工程目录，请传完整绝对路径，或改用 content 直接传源码。`
        );
      }
      resolvedSourcePath = srcPath;
      try {
        loadedSourceText = fs.readFileSync(srcPath, 'utf8').replace(/^\uFEFF/, '');
      } catch (e) {
        return fail(`读不到 source_path：${e.message}`);
      }
      if (!loadedSourceText) return fail(`source_path 文件内容为空：${srcPath}`);
      if (!hasEdits) content = loadedSourceText;
    }

    let patchInfo = null;
    let autoPatchedResContent = null;

    if (hasEdits) {
      let baseText = loadedSourceText;
      if (baseText === null) {
        if (active === 'b' && format === 'scl') {
          return failJson(
            'B 侧 .scl 无法直接在线导出源码（V20 ExportAsDocuments 不支持 SCL 且 DescribeBlockLogic 不含 VAR 声明）。请传 source_path 指定已导出的 .scl 文件后再用 edits，或改用 format="xml" 执行实时读取补丁。',
            { executed: false, phase: 'patch', reason: 'scl_read_unsupported_for_patch', block }
          );
        }
        const plcName = args.plc || (active === 'b' ? 'PLC' : undefined);
        const dir = ensureDir(path.join(OUTBOX_DIR, `${stamp()}_patch_${slug(rawBlockInput)}`));
        let files = [];
        if (active === 'b') {
          const resolved = await resolveBlockPathB(up, plcName, rawBlockInput, group, block);
          if (!resolved.ok) {
            return failJson(resolved.error, {
              executed: false,
              phase: 'patch',
              reason: 'ambiguous',
              candidates: resolved.candidates,
            });
          }
          const tool = format === 's7dcl' ? 'ExportAsDocuments' : 'ExportBlock';
          const expRes = await invokeTool(
            up,
            tool,
            { softwarePath: plcName, blockPath: resolved.resolvedBlockPath, exportPath: dir, preservePath: false },
            600000
          );
          files = collectBlockFiles(dir);
          if (!expRes.ok && files.length === 0) {
            return failJson(`补丁前导出块失败（${tool}）：${expRes.text.slice(0, 1200)}`, {
              executed: false,
              phase: 'patch',
              reason: 'patch_read_failed',
              block: resolved.resolvedBlockPath,
            });
          }
        } else if (active === 'a') {
          const expRes = await invokeTool(
            up,
            'export_program_blocks',
            { target_directory: dir, block_names: [rawBlockInput], ...(plcName ? { plc_name: plcName } : {}) },
            600000
          );
          files = collectBlockFiles(dir);
          if (!expRes.ok && files.length === 0) {
            return failJson(`补丁前导出块失败：${expRes.text.slice(0, 1200)}`, {
              executed: false,
              phase: 'patch',
              reason: 'patch_read_failed',
              block: rawBlockInput,
            });
          }
        } else {
          return fail('C 的补丁请使用 d_call 调用原生 plc_write(patch_block_logic)。');
        }

        const diskVer = verifyExportedFiles(files);
        if (!diskVer.diskVerified) {
          return failJson('补丁前导出校验失败（空文件或损坏 XML/s7res）', {
            executed: false,
            phase: 'patch',
            reason: 'patch_read_invalid',
            diskVerification: diskVer,
          });
        }
        const wantExt = EXT_BY_FORMAT[format];
        const primary = files.find((f) => f && f.name && f.name.toLowerCase().endsWith(wantExt)) || files[0];
        if (!primary || typeof primary.content !== 'string') {
          return failJson(`未能读取到用于补丁的 ${wantExt} 源码文本（文件可能超大被省略）`, {
            executed: false,
            phase: 'patch',
            reason: 'patch_read_omitted',
          });
        }
        baseText = primary.content.replace(/^\uFEFF/, '');
        if (format === 's7dcl' && !args.res_content) {
          const resEntry = files.find((f) => f && f.name && /\.s7res$/i.test(f.name) && typeof f.content === 'string');
          if (resEntry) autoPatchedResContent = resEntry.content.replace(/^\uFEFF/, '');
        }
      }

      const patchRes = applyBlockEdits(baseText, args.edits);
      if (!patchRes.ok) {
        return failJson(patchRes.error, {
          executed: false,
          phase: 'patch',
          reason: patchRes.reason,
          editIndex: patchRes.editIndex,
          ...(patchRes.matchCount !== undefined ? { matchCount: patchRes.matchCount } : {}),
        });
      }
      content = patchRes.content;
      patchInfo = {
        appliedEdits: patchRes.appliedEdits,
        beforeHash: patchRes.beforeHash,
        afterHash: patchRes.afterHash,
        changed: patchRes.changed,
        addedLines: patchRes.diff.addedLines,
        removedLines: patchRes.diff.removedLines,
        diffTruncated: patchRes.diff.truncated,
        diff: patchRes.diff.diff,
      };
    }

    if (!content) return fail('缺少 content、source_path 或 edits');
    const overwrite = args.overwrite !== false;
    const writtenSourceHash = sha256Text(typeof content === 'string' ? content : JSON.stringify(content));
    const parsedExpectedHash = parseExpectedHash(args.expected_hash);
    if (parsedExpectedHash) {
      const defaultTag = active === 'a' ? 'a' : format === 's7dcl' || format === 'lad-spec' ? 's7dcl' : 'xml';
      const basisTag = parsedExpectedHash.tag || defaultTag;
      const probe = await probeLiveBlockHash({
        up,
        active,
        plc: args.plc || (active === 'b' ? 'PLC' : undefined),
        block: rawBlockInput,
        parsedGroup: group,
        parsedName: block,
        basisTag,
      });
      if (!probe.ok) {
        return failJson(`并发哈希校验失败（无法读取目标块当前状态）：${probe.error}`, {
          executed: false,
          reason: probe.reason || 'hash_probe_failed',
          phase: 'hash_check',
          block,
          expected_hash: parsedExpectedHash.raw,
        });
      }
      if (!hashesMatch(parsedExpectedHash, probe.hash)) {
        return failJson(
          `并发校验失败：目标块 "${block}" 状态已变化（expected_hash="${parsedExpectedHash.raw}", actual_hash="${probe.hash}"），已拦截写入`,
          {
            executed: false,
            reason: 'state_changed',
            phase: 'hash_check',
            block,
            expected_hash: parsedExpectedHash.raw,
            actual_hash: probe.hash,
          }
        );
      }
    }

    async function performReadBackCheck(submittedComparableText) {
      const plcName = args.plc || (active === 'b' ? 'PLC' : undefined);
      try {
        if (active === 'b') {
          const resolved = await resolveBlockPathB(up, plcName, rawBlockInput, group, block);
          const bp = resolved.ok ? resolved.resolvedBlockPath : rawBlockInput;
          if (format === 'scl') {
            if (!canCallTool(up, 'DescribeBlockLogic')) {
              return { status: 'unavailable', error: 'B 未提供 DescribeBlockLogic 工具' };
            }
            const lr = await invokeTool(up, 'DescribeBlockLogic', { softwarePath: plcName, blockPath: bp }, 300000);
            if (!lr.ok) return { status: 'unavailable', error: lr.text.slice(0, 600) };
            return {
              status: 'observed',
              basis: 'DescribeBlockLogic',
              exactMatch: null,
              submittedHash: sha256Text(submittedComparableText),
              observedHash: sha256Text(lr.text),
              submittedChars: String(submittedComparableText || '').length,
              observedChars: lr.text.length,
              note: 'TIA V20 不支持导出 .scl 源码文件，已通过 DescribeBlockLogic 采集逻辑文本供核验',
            };
          }
          const dir = ensureDir(path.join(OUTBOX_DIR, `${stamp()}_rb_${slug(bp)}`));
          const tool = format === 's7dcl' || format === 'lad-spec' ? 'ExportAsDocuments' : 'ExportBlock';
          const expRes = await invokeTool(
            up,
            tool,
            { softwarePath: plcName, blockPath: bp, exportPath: dir, preservePath: false },
            300000
          );
          const files = collectBlockFiles(dir);
          if (!expRes.ok && files.length === 0) {
            return { status: 'unavailable', error: expRes.text.slice(0, 600) };
          }
          const wantExt = format === 'xml' ? '.xml' : '.s7dcl';
          const targetFile = files.find((f) => f && f.name && f.name.toLowerCase().endsWith(wantExt)) || files[0];
          if (!targetFile || typeof targetFile.content !== 'string') {
            return { status: 'unavailable', error: `回读导出文件缺失或超大被省略（${wantExt}）` };
          }
          const cmp = compareReadBack(submittedComparableText, targetFile.content);
          return {
            ...cmp,
            basis: tool,
            file: targetFile.name,
            filesHash: computeFilesHash(files, format === 'xml' ? 'xml' : 's7dcl'),
          };
        }
        if (active === 'a') {
          const dir = ensureDir(path.join(OUTBOX_DIR, `${stamp()}_rb_${slug(rawBlockInput)}`));
          const expRes = await invokeTool(
            up,
            'export_program_blocks',
            { target_directory: dir, block_names: [rawBlockInput], ...(plcName ? { plc_name: plcName } : {}) },
            300000
          );
          const files = collectBlockFiles(dir);
          if (!expRes.ok && files.length === 0) {
            return { status: 'unavailable', error: expRes.text.slice(0, 600) };
          }
          const wantExt = EXT_BY_FORMAT[format] || '.xml';
          const targetFile = files.find((f) => f && f.name && f.name.toLowerCase().endsWith(wantExt));
          if (targetFile && typeof targetFile.content === 'string') {
            const cmp = compareReadBack(submittedComparableText, targetFile.content);
            return {
              ...cmp,
              basis: 'export_program_blocks',
              file: targetFile.name,
              filesHash: computeFilesHash(files, 'a'),
            };
          }
          return {
            status: 'observed',
            basis: 'export_program_blocks',
            files: files.map((f) => f.name),
            observedHash: computeFilesHash(files, 'a'),
          };
        }
        return { status: 'unavailable', error: `当前上游 ${active} 不支持网关级回读` };
      } catch (e) {
        return { status: 'unavailable', error: e.message || String(e) };
      }
    }

    async function finalizeWriteResult(okResult, opts = {}) {
      if (!okResult || okResult.isError) return okResult;
      const wantHash = !!parsedExpectedHash;
      const wantReadBack = args.read_back === true;
      if (!wantHash && !wantReadBack && !patchInfo) return okResult;

      const body = parseLoose(textOf(okResult));
      if (!body || typeof body !== 'object') return okResult;

      const extra = {};
      if (patchInfo) extra.patch = patchInfo;

      if (wantHash) {
        extra.written_source_hash = writtenSourceHash;
        const basisTag =
          parsedExpectedHash.tag || (active === 'a' ? 'a' : format === 's7dcl' || format === 'lad-spec' ? 's7dcl' : 'xml');
        let postHash = null;
        try {
          const postProbe = await probeLiveBlockHash({
            up,
            active,
            plc: args.plc || (active === 'b' ? 'PLC' : undefined),
            block: rawBlockInput,
            parsedGroup: group,
            parsedName: block,
            basisTag,
          });
          if (postProbe.ok && postProbe.hash !== 'absent') postHash = postProbe.hash;
        } catch {}
        if (postHash) extra.written_hash = postHash;
      }

      if (wantReadBack) {
        const subText =
          opts.submittedComparableText !== undefined
            ? opts.submittedComparableText
            : typeof content === 'string'
              ? content
              : JSON.stringify(content);
        const rb = await performReadBackCheck(subText);
        if (rb && rb.filesHash && !extra.written_hash) {
          extra.written_hash = rb.filesHash;
        }
        extra.readBack = rb;
      }

      return ok({ ...body, ...extra });
    }

    /* ---- lad-spec：A 走 write_lad_block，B 经 lad_builder 转 .s7dcl 走 ImportFromDocuments ---- */
    if (format === 'lad-spec') {
      let spec;
      try {
        spec = typeof content === 'string' ? JSON.parse(content) : content;
      } catch (e) {
        return fail(`lad-spec 不是合法 JSON：${e.message}`);
      }
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        return fail('lad-spec 必须是 JSON 对象。');
      }
      if (!spec.name) {
        spec = { ...spec, name: block };
      }

      const bDialect = spec.dialect || (active === 'b' && up && String(up.activeVariant || '') === '21' ? 'v21' : 'v20');
      let renderedLad;
      try {
        renderedLad = validateLadSpec(spec, { dialect: bDialect });
      } catch (e) {
        return failJson(`lad-spec 静态校验未通过：${e.message}`, {
          executed: false,
          phase: 'preflight',
          format: 'lad-spec',
          error: e.message,
        });
      }

      if (active === 'a') {
        const plan = [
          {
            server: 'a',
            tool: 'write_lad_block',
            arguments: {
              spec,
              ...(args.plc ? { plc_name: args.plc } : {}),
              ...(group ? { target_folder_path: group } : {}),
              allow_overwrite: overwrite,
              confirm_write: true,
              compile_after: false,
            },
          },
        ];
        if (args.confirm !== true) {
          return ok({ prepared: null, written_source_hash: writtenSourceHash, plan, note: '写入计划，确认后带 confirm:true 重放' });
        }
        const res = await runPlan(plan);
        return finalizeWriteResult(res);
      }

      if (active === 'b') {
        const softwarePath = args.plc || 'PLC';
        const wantV20TitleInject =
          renderedLad.dialect === 'v20' &&
          Boolean(renderedLad.hasMultilingualMeta) &&
          args.inject_v20_titles !== false &&
          args.injectV20Titles !== false;
        const ladWarnings = (renderedLad.warnings || []).filter(
          (w) => !(wantV20TitleInject && /不兼容 V21 YAML \.s7res 多语言标题/.test(w))
        );
        if (overwrite) {
          const prot = await checkProtectedBlockB({
            up,
            softwarePath,
            block,
            group,
            rawBlockInput,
            args,
            content: renderedLad.s7dcl,
          });
          if (!prot.allowed) {
            return failJson(prot.reason, {
              executed: false,
              phase: 'preflight',
              reason: prot.code,
              preflight: prot.preflight,
            });
          }
          ladWarnings.push(...prot.warnings);
        }

        const safeBlock = slug(block);
        const dir = ensureDir(path.join(INBOX_DIR, `${stamp()}_${safeBlock}`));
        const s7dclPath = path.join(dir, `${safeBlock}.s7dcl`);
        const s7resPath = path.join(dir, `${safeBlock}.s7res`);
        const written = writeBlockFile(s7dclPath, renderedLad.s7dcl, 's7dcl');
        const resFile = writeBlockFile(s7resPath, args.res_content || renderedLad.resContent, 's7dcl');
        const wantTransactional = args.transactional === true || args.on_compile_error !== undefined || args.onCompileError !== undefined;
        const v20TitlePlanSteps = wantV20TitleInject
          ? [
              {
                server: 'b',
                tool: 'ExportBlock',
                arguments: { softwarePath, blockPath: group ? `${group}/${block}` : block, exportPath: `<OUTBOX_DIR>/${stamp()}_${safeBlock}_v20titles_exp`, preservePath: false },
                note: '导出 SimaticML XML 并注入中文块/网络 MultilingualText 标题与注释',
              },
              {
                server: 'b',
                tool: 'ImportBlock',
                arguments: { softwarePath, groupPath: group, importPath: `<INBOX_DIR>/${stamp()}_${safeBlock}_v20titles/${safeBlock}.xml` },
              },
            ]
          : [];
        const v20TitlePlanMeta = wantV20TitleInject
          ? {
              planned: true,
              blockTitle: Boolean(renderedLad.multilingualMeta && renderedLad.multilingualMeta.blockTitle),
              blockComment: Boolean(renderedLad.multilingualMeta && renderedLad.multilingualMeta.blockComment),
              networksWithMeta: (renderedLad.multilingualMeta && renderedLad.multilingualMeta.networks
                ? renderedLad.multilingualMeta.networks.filter((n) => n.title || n.comment).length
                : 0),
            }
          : null;

        if (wantTransactional) {
          const isConfirm = args.confirm === true;
          const probeRes = await probeBlockPreflight({
            up,
            softwarePath,
            block,
            requestedGroup: group,
            ancillaryDecls: [],
            isConfirm,
          });
          if (!probeRes.ok) {
            return failJson(probeRes.error, { executed: false, phase: 'preflight', preflight: probeRes.preflight });
          }
          const preflight = probeRes.preflight;
          const backupPolicy = decideBackupPolicy(preflight, {
            overwrite,
            allow_unbacked_overwrite: args.allow_unbacked_overwrite,
            allowUnbackedOverwrite: args.allowUnbackedOverwrite,
          });
          if (!backupPolicy.allowed) {
            return failJson(backupPolicy.reason, {
              executed: false,
              phase: 'preflight',
              preflight,
              backup: { status: backupPolicy.status },
            });
          }
          if (!isConfirm) {
            const txPlan = [];
            if (backupPolicy.shouldBackup) {
              txPlan.push({
                server: 'b',
                tool: 'ExportBlock',
                arguments: { softwarePath, blockPath: preflight.originPath, exportPath: `<OUTBOX_DIR>/${stamp()}_${safeBlock}_backup`, preservePath: false },
              });
            }
            txPlan.push(
              {
                server: 'b',
                tool: 'ImportFromDocuments',
                arguments: {
                  softwarePath,
                  groupPath: group,
                  importPath: dir,
                  fileNameWithoutExtension: safeBlock,
                  importOption: overwrite ? 'Override' : 'None',
                },
              },
              { server: 'b', tool: 'CompileAndDiagnosePlc', arguments: { softwarePath } },
              ...v20TitlePlanSteps,
              ...(wantV20TitleInject ? [{ server: 'b', tool: 'CompileAndDiagnosePlc', arguments: { softwarePath } }] : [])
            );
            return ok({
              prepared: written,
              resFile,
              dialect: renderedLad.dialect,
              renderedS7dcl: renderedLad.s7dcl,
              written_source_hash: writtenSourceHash,
              transactional: true,
              preflight,
              backup: { status: backupPolicy.status, reason: backupPolicy.reason },
              ...(v20TitlePlanMeta ? { v20TitleInjection: v20TitlePlanMeta } : {}),
              ...(ladWarnings.length ? { warnings: ladWarnings } : {}),
              plan: txPlan,
              note: '这是事务模式 lad-spec 写入计划（含 XML 备份 + 编译门 + 失败自动回滚）。确认后带 confirm:true 重放。',
            });
          }
          const onCompileError = args.on_compile_error === 'keep' || args.onCompileError === 'keep' ? 'keep' : 'rollback';
          const txRes = await executeDocWriteTransaction({
            up,
            softwarePath,
            block,
            safeBlock,
            dir,
            group,
            preflight,
            backupPolicy,
            overwrite,
            onCompileError,
            warnings: ladWarnings,
            v20TitleSpec: wantV20TitleInject ? spec : null,
          });
          return finalizeWriteResult(txRes, { submittedComparableText: renderedLad.s7dcl });
        }

        const plan = [
          {
            server: 'b',
            tool: 'ImportFromDocuments',
            arguments: {
              softwarePath,
              groupPath: group,
              importPath: dir,
              fileNameWithoutExtension: safeBlock,
              importOption: overwrite ? 'Override' : 'None',
            },
          },
          ...v20TitlePlanSteps,
        ];
        if (args.confirm !== true) {
          return ok({
            prepared: written,
            resFile,
            dialect: renderedLad.dialect,
            renderedS7dcl: renderedLad.s7dcl,
            written_source_hash: writtenSourceHash,
            ...(v20TitlePlanMeta ? { v20TitleInjection: v20TitlePlanMeta } : {}),
            ...(ladWarnings.length ? { warnings: ladWarnings } : {}),
            plan,
            note: wantV20TitleInject
              ? '这是 V20 lad-spec 写入计划（.s7dcl 导入 -> SimaticML XML 注入中文标题/注释 -> ImportBlock 回导）。确认后带 confirm:true 重放。'
              : '这是 lad-spec 编译为 .s7dcl 的写入计划，已通过静态防崩校验并生成配对 .s7res。确认后带 confirm:true 重放。',
          });
        }
        const impOnlyRes = await runPlan([plan[0]]);
        if (!impOnlyRes || impOnlyRes.isError) {
          return impOnlyRes;
        }
        if (wantV20TitleInject) {
          const impBody = parseLoose(textOf(impOnlyRes)) || {};
          const titleSteps = [];
          const recordTitleStep = (stepPhase, tool, toolArgs, isOk, ignored, output) => {
            titleSteps.push({
              server: 'b',
              phase: stepPhase,
              tool,
              arguments: toolArgs,
              ok: isOk,
              ignored: !!ignored,
              output: String(output || '').slice(0, 4000),
            });
            audit({ event: 'write', phase: stepPhase, server: 'b', tool, ok: isOk, ignored: !!ignored });
          };
          const titleRes = await injectV20LadTitlesViaXml({
            up,
            softwarePath,
            block,
            safeBlock,
            group,
            spec,
            alreadyCompiled: false,
            recordStep: recordTitleStep,
          });
          if (!titleRes.ok) {
            return failJson(titleRes.error || 'V20 中文网络标题 XML 注入失败', {
              executed: false,
              phase: titleRes.phase || 'title_inject',
              v20TitleInjection: titleRes,
              results: impBody.results || [],
              titleSteps,
            });
          }
          const combined = ok({
            ...impBody,
            v20TitleInjection: titleRes,
            titleSteps,
          });
          return finalizeWriteResult(combined, { submittedComparableText: renderedLad.s7dcl });
        }
        return finalizeWriteResult(impOnlyRes, { submittedComparableText: renderedLad.s7dcl });
      }

      return fail('C 仅支持 XML 格式（plc_write），不支持 lad-spec，请用 d_call 或切到 a / b。');
    }

    /* ---- B + .scl 前置静态校验与 Phase 0 预检 ---- */
    if (active === 'b' && format === 'scl') {
      if (SOFTWARE_UNITS_RE.test(rawBlockInput) || SOFTWARE_UNITS_RE.test(rawGroupInput) || SOFTWARE_UNITS_RE.test(group)) {
        return fail(
          'd_write_block 暂不支持对 "Software units/..." 路径执行 B 侧 .scl 外部源事务（Software units 独立于主 Program blocks 树）。请改用 d_call 调用单元相关工具。'
        );
      }
      if (/^(OB1|Main)$/i.test(String(block).trim())) {
        return fail(
          'B 上不能用 .scl 外部源写 OB1/Main（会和 CPU 自动生成的 OB1 冲突，整批回滚）。' +
            '请改用 format=s7dcl，或把逻辑放进 FC/FB 再由 OB1 调用。'
        );
      }
      const parsedScl = parseSclDeclarations(content);
      if (parsedScl.declarations.length === 0) {
        return fail('SCL 内容中未识别到有效的顶层块声明（FUNCTION_BLOCK / FUNCTION / DATA_BLOCK / ORGANIZATION_BLOCK / TYPE）。');
      }
      if (
        parsedScl.declarations.some(
          (d) => d.kind === 'ORGANIZATION_BLOCK' && /^(OB1|Main)$/i.test(d.name)
        )
      ) {
        return fail(
          'B 上不能用 .scl 外部源写 OB1/Main（源码内声明了 ORGANIZATION_BLOCK "OB1/Main"，会与 CPU 自动生成的 OB1 冲突）。'
        );
      }
      const matchedDecl = parsedScl.declarations.find((d) => d.name.toLowerCase() === block.toLowerCase());
      if (!matchedDecl) {
        const declaredList = parsedScl.declarations.map((d) => `${d.kind} "${d.name}"`).join(', ');
        return failJson(
          `SCL 源码声明的块名（${declaredList}）与参数 block="${block}" 不一致。为防止删除 "${block}" 后生成同名新块导致原块丢失，已拦截。`,
          { executed: false, phase: 'preflight', block, declared: parsedScl.declarations }
        );
      }

      const softwarePath = args.plc || 'PLC';
      const ancillaryDecls = parsedScl.declarations.filter((d) => d.name.toLowerCase() !== block.toLowerCase());
      const allowMultiBlock = args.allow_multi_block === true || args.allowMultiBlock === true;
      const isConfirm = args.confirm === true;

      const probeRes = await probeBlockPreflight({
        up,
        softwarePath,
        block,
        requestedGroup: group,
        ancillaryDecls,
        isConfirm,
      });
      if (!probeRes.ok) {
        return failJson(probeRes.error, { executed: false, phase: 'preflight', preflight: probeRes.preflight });
      }
      const preflight = probeRes.preflight;
      preflight.declared = parsedScl.declarations;

      if (ancillaryDecls.length > 0 && !allowMultiBlock && isConfirm) {
        const extraNames = ancillaryDecls.map((d) => `${d.kind} "${d.name}"`).join(', ');
        const existingNames = preflight.existingAncillaryBlocks.map((d) => d.originPath).join(', ');
        return failJson(
          `单份 .scl 文件包含多块顶层声明（附属声明：${extraNames}` +
            (existingNames ? `；工程中已存在：${existingNames}` : '') +
            '）。为防止 GenerateBlocksFromExternalSource 在无备份情况下连带改写或冲突，已阻断；请拆分文件或显式传入 allow_multi_block: true。',
          { executed: false, phase: 'preflight', preflight }
        );
      }

      const backupPolicy = decideBackupPolicy(preflight, {
        overwrite,
        allow_unbacked_overwrite: args.allow_unbacked_overwrite,
        allowUnbackedOverwrite: args.allowUnbackedOverwrite,
      });
      if (!backupPolicy.allowed) {
        return failJson(backupPolicy.reason, {
          executed: false,
          phase: 'preflight',
          preflight,
          backup: { status: backupPolicy.status },
        });
      }

      const protGuard = overwrite
        ? checkProtectedBlockGuard(preflight, {
            allow_protected_overwrite: args.allow_protected_overwrite,
            allowProtectedOverwrite: args.allowProtectedOverwrite,
            allow_library_instance_overwrite: args.allow_library_instance_overwrite,
            allowLibraryInstanceOverwrite: args.allowLibraryInstanceOverwrite,
            allow_safety_overwrite: args.allow_safety_overwrite,
            allowSafetyOverwrite: args.allowSafetyOverwrite,
            content,
          })
        : { allowed: true, warnings: [] };
      if (!protGuard.allowed) {
        return failJson(protGuard.reason, {
          executed: false,
          phase: 'preflight',
          reason: protGuard.code,
          preflight,
        });
      }

      const warnings = [...protGuard.warnings];
      if (ancillaryDecls.length > 0 && !allowMultiBlock) {
        warnings.push(
          `单份 .scl 含多块顶层声明（${ancillaryDecls.map((d) => `${d.kind} "${d.name}"`).join(', ')}）` +
            (preflight.existingAncillaryBlocks.length
              ? `，且工程中已存在 ${preflight.existingAncillaryBlocks.map((d) => d.originPath).join(', ')}`
              : '') +
            '；confirm:true 时必须拆分文件或显式传入 allow_multi_block: true。'
        );
      }
      if (preflight.pinnedBlockNumber !== null) {
        warnings.push(
          `目标块 "${block}" 启用了手动固定块号 ${preflight.pinnedBlockNumber}（AutoNumber=false）。` +
            `B 保持 lite 档位且 .scl 外部源必须删旧重建，成功覆盖后该号将被重置为自动编号（失败回滚时可通过 XML 备份恢复原号 ${preflight.pinnedBlockNumber}）；` +
            `如需保留手动块号，请改用 format="s7dcl" 或 format="xml"。`
        );
      }

      const safeBlock = slug(block);
      const dir = ensureDir(path.join(INBOX_DIR, `${stamp()}_${safeBlock}`));
      const fileName = `${safeBlock}.scl`;
      const filePath = path.join(dir, fileName);
      const written = writeBlockFile(filePath, content, 'scl');

      if (!isConfirm) {
        const previewPlan = [];
        if (backupPolicy.shouldBackup) {
          previewPlan.push({
            server: 'b',
            tool: 'ExportBlock',
            arguments: {
              softwarePath,
              blockPath: preflight.originPath,
              exportPath: `<OUTBOX_DIR>/${stamp()}_${safeBlock}_backup`,
              preservePath: false,
            },
          });
        }
        previewPlan.push(
          {
            server: 'b',
            tool: 'DeletePlcExternalSource',
            arguments: { softwarePath, externalSourceName: safeBlock },
            allowNotFound: true,
          },
          {
            server: 'b',
            tool: 'ImportPlcExternalSource',
            arguments: { softwarePath, groupPath: '', filePath },
          }
        );
        if (overwrite && preflight.exists !== false) {
          const delPath = preflight.originPath || (preflight.targetGroup ? `${preflight.targetGroup}/${block}` : String(block));
          previewPlan.push({
            server: 'b',
            tool: 'DeletePlcBlock',
            arguments: { softwarePath, blockPath: delPath, dryRun: false },
            allowNotFound: true,
          });
          if (!preflight.probed && preflight.targetGroup) {
            previewPlan.push({
              server: 'b',
              tool: 'DeletePlcBlock',
              arguments: { softwarePath, blockPath: String(block), dryRun: false },
              allowNotFound: true,
            });
          }
        }
        previewPlan.push(
          {
            server: 'b',
            tool: 'GenerateBlocksFromExternalSource',
            arguments: { softwarePath, externalSourceName: safeBlock },
          },
          {
            server: 'b',
            tool: 'CompileAndDiagnosePlc',
            arguments: { softwarePath },
          }
        );
        if (preflight.targetGroup) {
          previewPlan.push(
            {
              server: 'b',
              tool: 'MoveBlockToGroup',
              arguments: {
                softwarePath,
                blockName: String(preflight.blockName || block),
                targetGroupPath: preflight.targetGroup,
                autoCreateGroup: true,
              },
            },
            {
              server: 'b',
              tool: 'CompileAndDiagnosePlc',
              arguments: { softwarePath },
            }
          );
        }
        previewPlan.push({
          server: 'b',
          tool: 'DeletePlcExternalSource',
          arguments: { softwarePath, externalSourceName: safeBlock },
          allowNotFound: true,
        });

        return ok({
          prepared: written,
          written_source_hash: writtenSourceHash,
          ...(patchInfo ? { patch: patchInfo } : {}),
          preflight,
          backup: { status: backupPolicy.status, reason: backupPolicy.reason },
          warnings,
          plan: previewPlan,
          note:
            '这是写入计划，文件已按编码规则落盘。确认后带 confirm:true 重放（覆盖已存在块时将先导出 XML 备份并在失败时自动回滚）。' +
            (warnings.length ? ' 注意：' + warnings.join(' ') : ''),
        });
      }

      const onCompileError =
        args.on_compile_error === 'keep' || args.onCompileError === 'keep' ? 'keep' : 'rollback';
      const sclRes = await executeSclWriteTransaction({
        up,
        softwarePath,
        block,
        safeBlock,
        filePath,
        preflight,
        backupPolicy,
        overwrite,
        onCompileError,
        warnings,
      });
      return finalizeWriteResult(sclRes);
    }

    let resContent = args.res_content || autoPatchedResContent;
    let resAutoLoadedFrom = null;
    if (format === 's7dcl' && !resContent && resolvedSourcePath) {
      const siblingRes = resolvedSourcePath.replace(/\.[^.\\/]+$/, '') + '.s7res';
      if (siblingRes !== resolvedSourcePath && fs.existsSync(siblingRes)) {
        try {
          resContent = fs.readFileSync(siblingRes, 'utf8').replace(/^\uFEFF/, '');
          resAutoLoadedFrom = siblingRes;
        } catch {}
      }
    }

    const s7dclWarnings = [];
    if (format === 's7dcl') {
      const bDialect = active === 'b' && up && String(up.activeVariant || '') === '21' ? 'v21' : 'v20';
      const s7Check = validateS7dclSource(content, {
        ...(resContent ? { resContent } : {}),
        dialect: bDialect,
      });
      if (!s7Check.ok) {
        return failJson(`s7dcl 静态校验未通过（已提前拦截防 TIA 导入失败或崩溃）：${s7Check.errors.join('；')}`, {
          executed: false,
          phase: 'preflight',
          format: 's7dcl',
          validationErrors: s7Check.errors,
        });
      }
      if (Array.isArray(s7Check.warnings) && s7Check.warnings.length > 0) {
        s7dclWarnings.push(...s7Check.warnings);
      }
      if (active === 'b' && !resContent && /\bS7_(?:NetworkTitle|BlockTitle|NetworkComment|BlockComment)\s*:=\s*"MLC_/i.test(content)) {
        return failJson(
          '.s7dcl 引用了 MLC_* 多语言资源 ID，但未提供 res_content 且未找到同目录配对 .s7res；请传入 res_content 或改用 format="lad-spec"。',
          { executed: false, phase: 'preflight', format: 's7dcl', reason: 'missing_s7res_for_mlc' }
        );
      }
    }

    const guardWarnings = [...s7dclWarnings];
    if (active === 'b' && overwrite) {
      const prot = await checkProtectedBlockB({
        up,
        softwarePath: args.plc || 'PLC',
        block,
        group,
        rawBlockInput,
        args,
        content,
      });
      if (!prot.allowed) {
        return failJson(prot.reason, {
          executed: false,
          phase: 'preflight',
          reason: prot.code,
          preflight: prot.preflight,
        });
      }
      guardWarnings.push(...prot.warnings);
    }

    const safeBlock = slug(block);
    const dir = ensureDir(path.join(INBOX_DIR, `${stamp()}_${safeBlock}`));
    const fileName = `${safeBlock}${EXT_BY_FORMAT[format]}`;
    const filePath = path.join(dir, fileName);
    const written = writeBlockFile(filePath, content, format);

    let resFile = null;
    let resAutoPlaceholder = false;
    if (format === 's7dcl') {
      const effectiveRes = resContent || (active === 'b' ? '<root />' : null);
      if (effectiveRes) {
        const resPath = path.join(dir, `${safeBlock}.s7res`);
        resFile = writeBlockFile(resPath, effectiveRes, 's7dcl');
        if (!resContent) resAutoPlaceholder = true;
      }
    }

    const plan = [];

    if (active === 'a') {
      if (format === 'xml') {
        plan.push({
          server: 'a',
          tool: 'import_program_blocks',
          arguments: {
            source_path: filePath,
            ...(args.plc ? { plc_name: args.plc } : {}),
            ...(group ? { target_folder_path: group } : {}),
            confirm_import: true,
          },
        });
      } else {
        // SCL / S7DCL 源码文本走 write_program_blocks，它自带 overwrite 与外部源清理
        const isOb = /^(OB\d+|Main)$/i.test(String(block).trim());
        if (isOb && args.allow_ob_source !== true) {
          return fail(
            `A 的 write_program_blocks 默认拒绝用外部源写 OB（${block}）——会静默丢掉优化块访问属性。` +
              `确认要这么做就带 allow_ob_source: true；否则改用 format=lad-spec 或 xml。`
          );
        }
        plan.push({
          server: 'a',
          tool: 'write_program_blocks',
          arguments: {
            source_text: content,
            source_file_name: fileName,
            ...(args.plc ? { plc_name: args.plc } : {}),
            ...(group ? { target_folder_path: group } : {}),
            allow_overwrite: overwrite,
            cleanup_external_source: true,
            allow_ob_source: args.allow_ob_source === true,
            confirm_write: true,
          },
        });
      }
    } else if (active === 'b') {
      if (format === 's7dcl') {
        plan.push({
          server: 'b',
          tool: 'ImportFromDocuments',
          arguments: {
            softwarePath: args.plc || 'PLC',
            groupPath: group,
            importPath: dir,
            fileNameWithoutExtension: safeBlock,
            importOption: overwrite ? 'Override' : 'None',
          },
        });
      } else if (format === 'xml') {
        const isPlcType = /<\s*SW\.Types\.PlcStruct\b|<\s*SW\.Types\./i.test(content);
        plan.push({
          server: 'b',
          tool: isPlcType ? 'ImportType' : 'ImportBlock',
          arguments: {
            softwarePath: args.plc || 'PLC',
            groupPath: group,
            importPath: filePath,
          },
        });
      } else {
        return fail(`B 不支持的 format：${format}`);
      }
    } else {
      return fail('C 写块需要先 plc_read 拿 contentHash，再 plc_write 带 expectedContentHash，请用 d_call 分两步做。');
    }

    if (active === 'b' && format === 's7dcl' && (args.transactional === true || args.on_compile_error !== undefined || args.onCompileError !== undefined)) {
      const softwarePath = args.plc || 'PLC';
      const isConfirm = args.confirm === true;
      const probeRes = await probeBlockPreflight({
        up,
        softwarePath,
        block,
        requestedGroup: group,
        ancillaryDecls: [],
        isConfirm,
      });
      if (!probeRes.ok) {
        return failJson(probeRes.error, { executed: false, phase: 'preflight', preflight: probeRes.preflight });
      }
      const preflight = probeRes.preflight;
      const backupPolicy = decideBackupPolicy(preflight, {
        overwrite,
        allow_unbacked_overwrite: args.allow_unbacked_overwrite,
        allowUnbackedOverwrite: args.allowUnbackedOverwrite,
      });
      if (!backupPolicy.allowed) {
        return failJson(backupPolicy.reason, {
          executed: false,
          phase: 'preflight',
          preflight,
          backup: { status: backupPolicy.status },
        });
      }
      if (!isConfirm) {
        const txPlan = [];
        if (backupPolicy.shouldBackup) {
          txPlan.push({
            server: 'b',
            tool: 'ExportBlock',
            arguments: { softwarePath, blockPath: preflight.originPath, exportPath: `<OUTBOX_DIR>/${stamp()}_${safeBlock}_backup`, preservePath: false },
          });
        }
        txPlan.push(...plan, { server: 'b', tool: 'CompileAndDiagnosePlc', arguments: { softwarePath } });
        return ok({
          prepared: written,
          written_source_hash: writtenSourceHash,
          ...(patchInfo ? { patch: patchInfo } : {}),
          ...(guardWarnings.length ? { warnings: guardWarnings } : {}),
          resFile,
          ...(resAutoLoadedFrom ? { resAutoLoadedFrom } : {}),
          transactional: true,
          preflight,
          backup: { status: backupPolicy.status, reason: backupPolicy.reason },
          plan: txPlan,
          note:
            '这是事务模式 .s7dcl 写入计划（含 XML 备份 + 编译门 + 失败自动回滚）。确认后带 confirm:true 重放。' +
            (resAutoPlaceholder ? ' 注意：未传 res_content，已自动写入占位 <root /> .s7res。' : ''),
        });
      }
      const onCompileError = args.on_compile_error === 'keep' || args.onCompileError === 'keep' ? 'keep' : 'rollback';
      const txRes = await executeDocWriteTransaction({
        up,
        softwarePath,
        block,
        safeBlock,
        dir,
        group,
        preflight,
        backupPolicy,
        overwrite,
        onCompileError,
        warnings: guardWarnings,
      });
      return finalizeWriteResult(txRes);
    }

    if (args.confirm !== true) {
      return ok({
        prepared: written,
        written_source_hash: writtenSourceHash,
        ...(patchInfo ? { patch: patchInfo } : {}),
        ...(guardWarnings.length ? { warnings: guardWarnings } : {}),
        resFile,
        ...(resAutoLoadedFrom ? { resAutoLoadedFrom } : {}),
        plan,
        note:
          '这是写入计划，文件已按编码规则落盘。确认后带 confirm:true 重放。' +
          (format === 's7dcl' && !resContent
            ? ' 注意：未传 res_content，已自动生成占位 <root /> .s7res；若含标题/中文注释请在 V21 下显式提供 res_content（或同目录配对 .s7res）。'
            : '') +
          (active === 'b' && format === 'xml' && !overwrite
            ? ' 注意：B 的 XML 导入固定以 Override 方式执行，不支持 overwrite:false。'
            : ''),
      });
    }

    const planRes = await runPlan(plan);
    return finalizeWriteResult(planRes);
  }

  return {
    handleReadBlock,
    handleWriteBlock,
    runPlan,
  };
}

module.exports = {
  createBlockHandlers,
  parseSclDeclarations,
  findBlockInHierarchy,
  decideBackupPolicy,
  checkSclCompileDiagnostics,
  isEngineeringNotSupportedError,
  buildUnifiedDiff,
  applyBlockEdits,
  compareReadBack,
  checkProtectedBlockGuard,
  renderLadBlock,
  validateLadSpec,
  validateS7dclSource,
  renderLadAsciiPreview,
  injectSimaticMlMultilingualTexts,
  extractSimaticMlMultilingualTexts,
};
