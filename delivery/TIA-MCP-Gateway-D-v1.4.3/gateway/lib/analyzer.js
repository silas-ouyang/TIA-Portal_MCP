'use strict';
/*
 * gateway/lib/analyzer.js — Gateway D 离线工程分析、解码、布局与选型套件（100% 零第三方依赖）。
 *
 * 融合开源生态最佳实践（MIT / Apache-2.0）：
 *  - audit         : 语义/安全静态审计（源自 asckye v4.1.2 + Czarnak/totally-integrated-claude）
 *  - db_layout     : 标准访问全局 DB 绝对地址与字节偏移表（源自 asckye v4.1.2）
 *  - impact        : 离线跨文件调用图与变更爆炸半径分析（源自 Sparkz400 + asckye）
 *  - decode_xml    : SimaticML LAD/FBD FlgNet XML → 可读伪 SCL 与 UId 溯源解码（源自 Czarnak/simaticml-decoder）
 *  - cpu_select    : S7-1200 / S7-1500 CPU 离线启发式选型与 MLFB TypeIdentifier（源自 renanlido/tia-harness）
 *  - validate_spec : 工程 JSON 规格离线校验与 G5 安全红线门控（源自 renanlido/tia-harness）
 */

const fs = require('fs');
const path = require('path');
const { ok, fail } = require('./utils');
const { validateS7dclSource, renderLadAsciiPreview } = require('./lad_builder');
const { validateSafeOutputPath } = require('./safety');
const { validateIoExcel } = require('./xlsx_io');
const { generateStationPlan, buildHmiAlarmTable, writeStationArtifacts } = require('./station_gen');

const MAX_ANALYZE_FILE_BYTES = 512 * 1024;
const MAX_ANALYZE_FILES = 200;

/* ------------------------------------------------------------------ */
/* 通用文件收集与注释剥离                                              */
/* ------------------------------------------------------------------ */

function stripSclCommentsPreserveLines(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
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

function collectAnalyzeFiles({ content, file_path, files, dir, format } = {}) {
  const out = [];
  const skipped = [];

  if (typeof content === 'string' && content.trim()) {
    const ext =
      format === 'xml' ? '.xml' : format === 's7dcl' ? '.s7dcl' : /^\s*</.test(content) ? '.xml' : '.scl';
    out.push({ path: file_path || `inline${ext}`, content });
    return { items: out, skipped };
  }

  if (Array.isArray(files)) {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!f) continue;
      if (typeof f === 'string') {
        try {
          const st = fs.statSync(f);
          if (st.size > MAX_ANALYZE_FILE_BYTES) {
            skipped.push({ path: f, reason: `exceeds_${MAX_ANALYZE_FILE_BYTES}_bytes` });
            continue;
          }
          out.push({ path: f, content: fs.readFileSync(f, 'utf8') });
        } catch (e) {
          skipped.push({ path: f, reason: e.message });
        }
      } else if (typeof f === 'object') {
        if (typeof f.content === 'string') {
          out.push({ path: f.path || f.name || `item_${i}.scl`, content: f.content });
        } else if (typeof f.path === 'string') {
          try {
            const st = fs.statSync(f.path);
            if (st.size > MAX_ANALYZE_FILE_BYTES) {
              skipped.push({ path: f.path, reason: `exceeds_${MAX_ANALYZE_FILE_BYTES}_bytes` });
              continue;
            }
            out.push({ path: f.path, content: fs.readFileSync(f.path, 'utf8') });
          } catch (e) {
            skipped.push({ path: f.path, reason: e.message });
          }
        }
      }
    }
    return { items: out, skipped };
  }

  const singlePath = file_path;
  if (typeof singlePath === 'string' && singlePath.trim()) {
    const st = fs.statSync(singlePath);
    if (st.isDirectory()) {
      dir = singlePath;
    } else {
      if (st.size > MAX_ANALYZE_FILE_BYTES) {
        skipped.push({ path: singlePath, reason: `exceeds_${MAX_ANALYZE_FILE_BYTES}_bytes` });
        return { items: out, skipped };
      }
      out.push({ path: singlePath, content: fs.readFileSync(singlePath, 'utf8') });
      return { items: out, skipped };
    }
  }

  if (typeof dir === 'string' && dir.trim()) {
    const allowedExt = new Set(['.scl', '.s7dcl', '.xml', '.st', '.udt', '.db']);
    const walk = (cur) => {
      if (out.length >= MAX_ANALYZE_FILES) return;
      const entries = fs.readdirSync(cur, { withFileTypes: true });
      for (const ent of entries) {
        if (out.length >= MAX_ANALYZE_FILES) break;
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === 'node_modules' || ent.name === '.git') continue;
          walk(full);
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (!allowedExt.has(ext)) continue;
          try {
            const st = fs.statSync(full);
            if (st.size > MAX_ANALYZE_FILE_BYTES) {
              skipped.push({ path: full, reason: `exceeds_${MAX_ANALYZE_FILE_BYTES}_bytes` });
              continue;
            }
            out.push({ path: full, content: fs.readFileSync(full, 'utf8') });
          } catch (e) {
            skipped.push({ path: full, reason: e.message });
          }
        }
      }
    };
    walk(dir);
  }

  return { items: out, skipped };
}

function detectFormat(item) {
  const ext = path.extname(String(item.path || '')).toLowerCase();
  const txt = String(item.content || '').replace(/^\uFEFF/, '');
  if (ext === '.xml' || /^\s*<\?xml|^\s*<Document\b/i.test(txt)) return 'xml';
  if (ext === '.s7dcl' || /\bNETWORK\b[\s\S]*\bS7_Language\s*:=/i.test(txt)) return 's7dcl';
  return 'scl';
}

function lineNumberAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function extractBlockHeaderName(text, fmt, fallbackPath) {
  if (fmt === 'xml') {
    const m = String(text).match(/<Name>([^<]+)<\/Name>/i);
    if (m) return m[1].trim();
  } else {
    const m = String(text).match(
      /^\s*(?:ORGANIZATION_BLOCK|FUNCTION_BLOCK|FUNCTION|DATA_BLOCK|TYPE)\s+(?:"([^"\r\n]+)"|([A-Za-z_\u0080-\uFFFF][\w.\u0080-\uFFFF]*))/im
    );
    if (m) return (m[1] || m[2] || '').trim();
  }
  return path.basename(String(fallbackPath || 'unknown')).replace(/\.[^.]+$/, '');
}

/* ------------------------------------------------------------------ */
/* 1. 静态语义与安全审计 (audit)                                        */
/* ------------------------------------------------------------------ */

const STATEFUL_TYPES_RE =
  /\b(?:IEC_TIMER|IEC_COUNTER|IEC_LTIMER|IEC_SCOUNTER|IEC_DCOUNTER|IEC_UCOUNTER|TON|TOF|TP|TONR|TON_TIME|TOF_TIME|TP_TIME|TONR_TIME|CTU|CTD|CTUD|CTU_INT|CTD_INT|CTUD_INT|CTU_DINT|CTD_DINT|CTUD_DINT|R_TRIG|F_TRIG|SR|RS)\b/i;

function auditSingleFile(item, enabledRules) {
  const findings = [];
  const raw = String(item.content || '').replace(/^\uFEFF/, '');
  const fmt = detectFormat(item);
  const blockName = extractBlockHeaderName(raw, fmt, item.path);
  const want = (r) => !enabledRules || enabledRules.has(r);

  if (want('safety-block-detected')) {
    if (
      (fmt === 'xml' && /<ProgrammingLanguage>\s*F_(?:LAD|FBD|DB|STL)\s*<\/ProgrammingLanguage>/i.test(raw)) ||
      (fmt !== 'xml' && /\bS7_Language\s*:=\s*'?(?:F_LAD|F_FBD|F_DB)'?/i.test(raw))
    ) {
      findings.push({
        rule: 'safety-block-detected',
        severity: 'info',
        file: item.path,
        block: blockName,
        line: 1,
        symbol: blockName,
        message: '检测到 F-Safety 安全块：任何安全逻辑变更受 G5 人工审批门控，禁止无人值守部署。',
      });
    }
  }

  if (fmt === 'xml') {
    if (want('stateful-on-temp')) {
      const tempMatch = raw.match(/<Section\s+Name="Temp"[^>]*>([\s\S]*?)<\/Section>/i);
      if (tempMatch) {
        const tempBody = tempMatch[1];
        const tempStartLine = lineNumberAt(raw, tempMatch.index || 0);
        const memberRe = /<Member\s+Name="([^"]+)"[^>]*Datatype="([^"]+)"[^>]*>/gi;
        let mm;
        while ((mm = memberRe.exec(tempBody)) !== null) {
          const sym = mm[1];
          const dt = mm[2].replace(/^"|"$/g, '');
          if (STATEFUL_TYPES_RE.test(dt)) {
            findings.push({
              rule: 'stateful-on-temp',
              severity: 'error',
              file: item.path,
              block: blockName,
              line: tempStartLine + lineNumberAt(tempBody, mm.index) - 1,
              symbol: sym,
              message: `状态型实例 "${sym} : ${dt}" 声明在 Temp 区（每周期清零导致定时器/计数器/边沿失效），必须移至 Static (VAR) 或独立背景 DB。`,
            });
          }
        }
      }
    }

    if (want('direct-io-in-fb-fc')) {
      const isFbOrFc = /<SW\.Blocks\.(?:FB|FC)\b/i.test(raw);
      if (isFbOrFc) {
        const absRe = /<Address\b[^>]*Area="(Input|Output|Memory)"[^>]*BitOffset="(\d+)"[^>]*>/gi;
        let am;
        while ((am = absRe.exec(raw)) !== null) {
          findings.push({
            rule: 'direct-io-in-fb-fc',
            severity: 'warning',
            file: item.path,
            block: blockName,
            line: lineNumberAt(raw, am.index),
            symbol: `${am[1]}@${am[2]}`,
            message: `FB/FC 内直接访问绝对 I/O 或 M 存储区（${am[1]}），破坏块封装与可复用性，建议通过块接口（Input/Output/InOut）传递。`,
          });
        }
      }
    }
    return findings;
  }

  // SCL / S7DCL text analysis
  const cleaned = stripSclCommentsPreserveLines(raw);
  const blockKindMatch = cleaned.match(/^\s*(ORGANIZATION_BLOCK|FUNCTION_BLOCK|FUNCTION|DATA_BLOCK|TYPE)\b/im);
  const blockKind = blockKindMatch ? blockKindMatch[1].toUpperCase() : 'UNKNOWN';

  // 1) stateful-on-temp
  if (want('stateful-on-temp')) {
    const varTempRe = /\bVAR_TEMP\b([\s\S]*?)\bEND_VAR\b/gi;
    let vt;
    while ((vt = varTempRe.exec(cleaned)) !== null) {
      const section = vt[1];
      const baseLine = lineNumberAt(cleaned, vt.index);
      const lines = section.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const decl = line.match(/^\s*([A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*|"[^"]+")\s*:\s*([^;:=]+)/);
        if (!decl) continue;
        const sym = decl[1].replace(/^"|"$/g, '');
        const dt = decl[2].trim().replace(/^"|"$/g, '');
        if (STATEFUL_TYPES_RE.test(dt)) {
          findings.push({
            rule: 'stateful-on-temp',
            severity: 'error',
            file: item.path,
            block: blockName,
            line: baseLine + i,
            symbol: sym,
            message: `状态型实例 "${sym} : ${dt}" 声明在 VAR_TEMP 中，下个扫描周期将丢失内部状态；应声明在 VAR (Static) 或传入 InOut。`,
          });
        }
      }
    }
  }

  // Extract body after BEGIN (for SCL) or whole cleaned text (for S7DCL)
  const beginIdx = cleaned.search(/\bBEGIN\b/i);
  const body = beginIdx >= 0 ? cleaned.slice(beginIdx) : cleaned;
  const bodyBaseLine = beginIdx >= 0 ? lineNumberAt(cleaned, beginIdx) : 1;

  // 2) state-machine-deadend + case-missing-else
  if (want('state-machine-deadend') || want('case-missing-else')) {
    const caseRe = /\bCASE\s+([#A-Za-z0-9_."]+)\s+OF\b([\s\S]*?)\bEND_CASE\b/gi;
    let cm;
    while ((cm = caseRe.exec(body)) !== null) {
      const stateExpr = cm[1].trim();
      const caseInner = cm[2];
      const caseLine = bodyBaseLine + lineNumberAt(body, cm.index) - 1;
      const hasElse = /\bELSE\b/i.test(caseInner);

      if (want('case-missing-else') && !hasElse) {
        findings.push({
          rule: 'case-missing-else',
          severity: 'warning',
          file: item.path,
          block: blockName,
          line: caseLine,
          symbol: stateExpr,
          message: `CASE ${stateExpr} OF 缺少 ELSE 分支，非法状态码可能导致状态机静默停滞。`,
        });
      }

      if (want('state-machine-deadend')) {
        const withoutElse = caseInner.split(/\bELSE\b/i)[0];
        const caseLines = withoutElse.split(/\r?\n/);
        const definedLabels = new Set();
        const branches = [];
        let curBranch = null;

        const labelRe = /^\s*([A-Za-z_0-9#]+(?:\s*,\s*[A-Za-z_0-9#]+)*)\s*:(?!=)/;
        for (let i = 0; i < caseLines.length; i++) {
          const ln = caseLines[i];
          const lm = ln.match(labelRe);
          if (lm) {
            if (curBranch) branches.push(curBranch);
            const labels = lm[1]
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            for (const lb of labels) definedLabels.add(lb);
            curBranch = {
              label: lm[1].trim(),
              line: caseLine + i,
              text: ln.slice(lm[0].length) + '\n',
            };
          } else if (curBranch) {
            curBranch.text += ln + '\n';
          }
        }
        if (curBranch) branches.push(curBranch);

        const escExpr = stateExpr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const assignRe = new RegExp(`(?:^|[^\\w.])${escExpr}\\s*:=\\s*([^;]+);`, 'gi');
        for (const br of branches) {
          let am;
          let assigns = 0;
          assignRe.lastIndex = 0;
          while ((am = assignRe.exec(br.text)) !== null) {
            assigns++;
            const rhs = am[1].trim();
            if (/^(?:\d+|#[A-Za-z_]\w*|[A-Za-z_]\w*)$/.test(rhs) && !definedLabels.has(rhs)) {
              findings.push({
                rule: 'state-machine-deadend',
                severity: 'warning',
                file: item.path,
                block: blockName,
                line: br.line,
                symbol: `${stateExpr} := ${rhs}`,
                message: `CASE 分支 "${br.label}" 将状态变量 ${stateExpr} 跳转到未定义分支标签 "${rhs}"。`,
              });
            }
          }
          if (assigns === 0 && branches.length > 1) {
            findings.push({
              rule: 'state-machine-deadend',
              severity: 'info',
              file: item.path,
              block: blockName,
              line: br.line,
              symbol: br.label,
              message: `CASE 分支 "${br.label}" 内未发现对 ${stateExpr} 的转移赋值（若非故意驻留态请核对）。`,
            });
          }
        }
      }
    }
  }

  // 3) unbounded-loop
  if (want('unbounded-loop')) {
    const loopRe = /\b(WHILE|REPEAT)\b([\s\S]*?)\bEND_(?:WHILE|REPEAT)\b/gi;
    let lm;
    while ((lm = loopRe.exec(body)) !== null) {
      if (!/\bEXIT\b/i.test(lm[2]) && !/\b\w+\s*:=\s*\w+\s*[+-]\s*1\b/.test(lm[2])) {
        findings.push({
          rule: 'unbounded-loop',
          severity: 'warning',
          file: item.path,
          block: blockName,
          line: bodyBaseLine + lineNumberAt(body, lm.index) - 1,
          symbol: lm[1].toUpperCase(),
          message: `检测到 ${lm[1].toUpperCase()} 循环且未见显式步进计数或 EXIT 保护，存在触发 PLC 看门狗超时风险。`,
        });
      }
    }
  }

  // 4) direct-io-in-fb-fc
  if (want('direct-io-in-fb-fc') && (blockKind === 'FUNCTION_BLOCK' || blockKind === 'FUNCTION')) {
    const ioRe = /(?:^|[^A-Za-z0-9_])(%[IQM][XBWDL]?\d+(?:\.\d+)?|%P[IQ][BWD]?\d+)/gi;
    let im;
    while ((im = ioRe.exec(body)) !== null) {
      findings.push({
        rule: 'direct-io-in-fb-fc',
        severity: 'warning',
        file: item.path,
        block: blockName,
        line: bodyBaseLine + lineNumberAt(body, im.index) - 1,
        symbol: im[1],
        message: `${blockKind} 内硬编码绝对地址 ${im[1]}，破坏块可复用性，请通过接口参数传入。`,
      });
    }
  }

  // 5b) .s7dcl LAD-specific checks (edge memory in VAR_TEMP, mixed Coil + S/R, V20 header)
  if (fmt === 's7dcl') {
    const s7 = validateS7dclSource(raw, { dialect: 'v20' });
    for (const errMsg of s7.errors || []) {
      findings.push({
        rule: 'lad-s7dcl-guard',
        severity: 'error',
        file: item.path,
        block: blockName,
        line: 1,
        symbol: blockName,
        message: errMsg,
      });
    }
    for (const warnMsg of s7.warnings || []) {
      const rule = /VAR_TEMP/.test(warnMsg)
        ? 'lad-edge-on-temp'
        : /Coil/.test(warnMsg)
          ? 'lad-mixed-coil'
          : /S7_PreferredLanguage/.test(warnMsg)
            ? 'lad-v20-header'
            : 'lad-s7dcl-warning';
      if (want(rule)) {
        findings.push({
          rule,
          severity: rule === 'lad-edge-on-temp' ? 'error' : 'warning',
          file: item.path,
          block: blockName,
          line: 1,
          symbol: blockName,
          message: warnMsg,
        });
      }
    }
  }

  // 5) duplicate-output-write (top-level unconditional assignments to VAR_OUTPUT / VAR_IN_OUT outside IF/CASE/FOR/WHILE)
  if (want('duplicate-output-write') && fmt === 'scl') {
    const tempNames = new Set();
    const vtRe = /\bVAR_TEMP\b([\s\S]*?)\bEND_VAR\b/gi;
    let vtm;
    while ((vtm = vtRe.exec(cleaned)) !== null) {
      for (const ln of vtm[1].split(/\r?\n/)) {
        const dm = ln.match(/^\s*(?:"([^"]+)"|([A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*))\s*:/);
        if (dm) tempNames.add(`#${(dm[1] || dm[2]).toLowerCase()}`);
      }
    }
    const outNames = new Set();
    const voRe = /\b(?:VAR_OUTPUT|VAR_IN_OUT)\b([\s\S]*?)\bEND_VAR\b/gi;
    let vom;
    while ((vom = voRe.exec(cleaned)) !== null) {
      for (const ln of vom[1].split(/\r?\n/)) {
        const dm = ln.match(/^\s*(?:"([^"]+)"|([A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*))\s*:/);
        if (dm) outNames.add(`#${(dm[1] || dm[2]).toLowerCase()}`);
      }
    }
    const lines = body.split(/\r?\n/);
    const topWrites = new Map();
    let depth = 0;
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (/\b(?:IF|CASE|FOR|WHILE|REPEAT)\b/i.test(ln)) {
        depth++;
        continue;
      }
      if (/\bEND_(?:IF|CASE|FOR|WHILE|REPEAT)\b/i.test(ln)) {
        depth = Math.max(0, depth - 1);
        continue;
      }
      if (depth > 0) continue;
      const wm = ln.match(/^\s*(#[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)\s*:=\s*/);
      if (wm) {
        const sym = wm[1];
        const lowerSym = sym.toLowerCase();
        if (tempNames.has(lowerSym) || /^#temp/i.test(sym)) continue;
        if (outNames.size > 0 && !outNames.has(lowerSym)) continue;
        const prev = topWrites.get(sym) || [];
        prev.push(bodyBaseLine + i);
        topWrites.set(sym, prev);
      }
    }
    for (const [sym, hitLines] of topWrites.entries()) {
      if (hitLines.length > 1) {
        findings.push({
          rule: 'duplicate-output-write',
          severity: 'warning',
          file: item.path,
          block: blockName,
          line: hitLines[1],
          symbol: sym,
          message: `符号 ${sym} 在同块顶层无条件分支中被多次赋值（第 ${hitLines.join(', ')} 行），后者将静默覆盖前者（双线圈风险）。`,
        });
      }
    }
  }

  return findings;
}

function auditPlcCode(args = {}) {
  const { items, skipped } = collectAnalyzeFiles(args);
  if (items.length === 0) {
    return {
      ok: false,
      error: '未提供可审计的代码内容或目录（请传 content / file_path / files / dir）',
      skipped,
    };
  }
  const enabledRules = Array.isArray(args.rules) && args.rules.length ? new Set(args.rules.map(String)) : null;
  const findings = [];
  for (const item of items) {
    findings.push(...auditSingleFile(item, enabledRules));
  }
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  const infos = findings.filter((f) => f.severity === 'info').length;
  return {
    ok: true,
    action: 'audit',
    qualityPassed: errors === 0,
    summary: {
      filesScanned: items.length,
      filesSkipped: skipped.length,
      errors,
      warnings,
      infos,
    },
    findings,
    skipped,
  };
}

/* ------------------------------------------------------------------ */
/* 2. 标准访问 DB 绝对地址布局计算 (db_layout)                          */
/* ------------------------------------------------------------------ */

const PRIMITIVE_SIZES = {
  bool: { size: 0, align: 0, isBool: true },
  byte: { size: 1, align: 1 },
  char: { size: 1, align: 1 },
  sint: { size: 1, align: 1 },
  usint: { size: 1, align: 1 },
  word: { size: 2, align: 2 },
  int: { size: 2, align: 2 },
  uint: { size: 2, align: 2 },
  s5time: { size: 2, align: 2 },
  date: { size: 2, align: 2 },
  wchar: { size: 2, align: 2 },
  dword: { size: 4, align: 2 },
  dint: { size: 4, align: 2 },
  udint: { size: 4, align: 2 },
  real: { size: 4, align: 2 },
  time: { size: 4, align: 2 },
  tod: { size: 4, align: 2 },
  time_of_day: { size: 4, align: 2 },
  lword: { size: 8, align: 2 },
  lint: { size: 8, align: 2 },
  ulint: { size: 8, align: 2 },
  lreal: { size: 8, align: 2 },
  ltime: { size: 8, align: 2 },
  ldt: { size: 8, align: 2 },
  ltime_of_day: { size: 8, align: 2 },
  ltod: { size: 8, align: 2 },
  date_and_time: { size: 8, align: 2 },
  dt: { size: 8, align: 2 },
  dtl: { size: 12, align: 2 },
};

function parseStructFieldsFromSclText(bodyText) {
  const lines = stripSclCommentsPreserveLines(bodyText).split(/\r?\n/);
  const root = [];
  const stack = [{ fields: root }];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^END_STRUCT\b/i.test(line)) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const structOpen = line.match(/^("[^"]+"|[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)\s*:\s*STRUCT\b/i);
    if (structOpen) {
      const name = structOpen[1].replace(/^"|"$/g, '');
      const node = { name, type: 'STRUCT', children: [] };
      stack[stack.length - 1].fields.push(node);
      stack.push({ fields: node.children });
      continue;
    }
    const fieldMatch = line.match(/^("[^"]+"|[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)\s*:\s*([^;:=]+)(?::=[^;]*)?;/);
    if (fieldMatch) {
      const name = fieldMatch[1].replace(/^"|"$/g, '');
      const type = fieldMatch[2].trim();
      stack[stack.length - 1].fields.push({ name, type });
    }
  }
  return root;
}

function parseXmlMembersRecursive(sectionXml) {
  const fields = [];
  let pos = 0;
  while (pos < sectionXml.length) {
    const openIdx = sectionXml.indexOf('<Member ', pos);
    if (openIdx < 0) break;
    const tagEnd = sectionXml.indexOf('>', openIdx);
    if (tagEnd < 0) break;
    const header = sectionXml.slice(openIdx, tagEnd + 1);
    const nameM = header.match(/\bName="([^"]+)"/i);
    const typeM = header.match(/\bDatatype="([^"]+)"/i);
    const selfClosing = /\/>\s*$/.test(header);
    const name = nameM ? nameM[1] : 'Member';
    const dataType = typeM ? typeM[1].replace(/&quot;/g, '"') : 'Unknown';

    if (selfClosing) {
      fields.push({ name, type: dataType });
      pos = tagEnd + 1;
      continue;
    }

    // Find matching </Member> tracking nested <Member
    let depth = 1;
    let scan = tagEnd + 1;
    let closeIdx = -1;
    while (scan < sectionXml.length && depth > 0) {
      const nextOpen = sectionXml.indexOf('<Member', scan);
      const nextClose = sectionXml.indexOf('</Member>', scan);
      if (nextClose < 0) break;
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const nEnd = sectionXml.indexOf('>', nextOpen);
        if (nEnd >= 0 && !/\/>\s*$/.test(sectionXml.slice(nextOpen, nEnd + 1))) {
          depth++;
        }
        scan = nEnd >= 0 ? nEnd + 1 : nextOpen + 7;
      } else {
        depth--;
        if (depth === 0) {
          closeIdx = nextClose;
          break;
        }
        scan = nextClose + 9;
      }
    }
    const inner = closeIdx >= 0 ? sectionXml.slice(tagEnd + 1, closeIdx) : '';
    if (/^Struct$/i.test(dataType) && inner.includes('<Member')) {
      fields.push({ name, type: 'STRUCT', children: parseXmlMembersRecursive(inner) });
    } else {
      fields.push({ name, type: dataType });
    }
    pos = closeIdx >= 0 ? closeIdx + 9 : tagEnd + 1;
  }
  return fields;
}

function parseUdtCatalog(udtContents) {
  const map = new Map();
  if (!udtContents) return map;
  const list = Array.isArray(udtContents) ? udtContents : [udtContents];
  for (const rawEntry of list) {
    const text = typeof rawEntry === 'string' ? rawEntry : rawEntry && rawEntry.content;
    if (!text) continue;
    const cleaned = String(text).replace(/^\uFEFF/, '');
    if (/^\s*</.test(cleaned)) {
      const nameM = cleaned.match(/<SW\.Types\.PlcStruct[\s\S]*?<Name>([^<]+)<\/Name>/i);
      const secM = cleaned.match(/<Section\s+Name="None"[^>]*>([\s\S]*?)<\/Section>/i);
      if (nameM && secM) {
        map.set(nameM[1].trim().toLowerCase(), parseXmlMembersRecursive(secM[1]));
      }
    } else {
      const typeRe = /TYPE\s+(?:"([^"]+)"|([A-Za-z_][\w]*))[\s\S]*?\bSTRUCT\b([\s\S]*?)\bEND_STRUCT\b[\s\S]*?END_TYPE/gi;
      let tm;
      while ((tm = typeRe.exec(cleaned)) !== null) {
        const udtName = (tm[1] || tm[2] || '').trim();
        if (udtName) map.set(udtName.toLowerCase(), parseStructFieldsFromSclText(tm[3]));
      }
    }
  }
  return map;
}

function formatDbAddress(dbNum, byteOffset, bitOffset, sizeBytes, isBool) {
  const prefix = `DB${dbNum}`;
  if (isBool) return `${prefix}.DBX${byteOffset}.${bitOffset}`;
  if (sizeBytes === 1) return `${prefix}.DBB${byteOffset}`;
  if (sizeBytes === 2) return `${prefix}.DBW${byteOffset}`;
  if (sizeBytes === 4) return `${prefix}.DBD${byteOffset}`;
  return `P#${prefix}.DBX${byteOffset}.0 BYTE ${sizeBytes}`;
}

function computeDbLayout(args = {}) {
  const raw = String(args.content || '').replace(/^\uFEFF/, '');
  if (!raw.trim()) {
    return { ok: false, error: 'db_layout 需要传入 DB 的 SCL 或 SimaticML XML content。' };
  }
  const dbNumber = Number.isInteger(args.dbNumber) && args.dbNumber > 0 ? args.dbNumber : 1;
  const isXml = /^\s*</.test(raw);
  let dbName = `DB${dbNumber}`;
  let fields = [];

  if (isXml) {
    if (/<MemoryLayout>\s*Optimized\s*<\/MemoryLayout>/i.test(raw)) {
      return {
        ok: false,
        reason: 'optimized_db_unsupported',
        error: '目标 DB 为优化访问（MemoryLayout=Optimized），不存在确定性绝对地址偏移。请先在属性关闭「优化块访问」后重试。',
      };
    }
    const nm = raw.match(/<Name>([^<]+)<\/Name>/i);
    if (nm) dbName = nm[1].trim();
    const numM = raw.match(/<Number>(\d+)<\/Number>/i);
    const effectiveDbNum = Number.isInteger(args.dbNumber) ? args.dbNumber : numM ? Number(numM[1]) : dbNumber;
    const secM = raw.match(/<Section\s+Name="Static"[^>]*>([\s\S]*?)<\/Section>/i);
    if (!secM) {
      return { ok: false, error: 'SimaticML XML 中未找到 Static 变量区（仅支持全局 DB）。' };
    }
    fields = parseXmlMembersRecursive(secM[1]);
    return layoutFields(dbName, effectiveDbNum, fields, args.udtContents);
  }

  // SCL / .db text
  if (/S7_Optimized_Access\s*:=\s*'TRUE'/i.test(raw)) {
    return {
      ok: false,
      reason: 'optimized_db_unsupported',
      error: '目标 DB 启用了 S7_Optimized_Access := TRUE，不存在确定性绝对地址偏移。',
    };
  }
  const dbM = raw.match(/DATA_BLOCK\s+(?:"([^"]+)"|([A-Za-z_][\w]*))/i);
  if (dbM) dbName = (dbM[1] || dbM[2]).trim();
  const structM = raw.match(/\bSTRUCT\b([\s\S]*?)\bEND_STRUCT\b/i);
  const varM = raw.match(/\bVAR\b([\s\S]*?)\bEND_VAR\b/i);
  const body = structM ? structM[1] : varM ? varM[1] : '';
  if (!body.trim()) {
    return { ok: false, error: '未在 DB 文本中解析到 STRUCT / VAR 成员定义。' };
  }
  fields = parseStructFieldsFromSclText(body);
  return layoutFields(dbName, dbNumber, fields, args.udtContents);
}

function layoutFields(dbName, dbNum, fields, udtContents) {
  const udtMap = parseUdtCatalog(udtContents);
  const rows = [];
  const missingUdts = new Set();
  const unsupportedTypes = new Set();

  let byteCursor = 0;
  let bitCursor = 0;

  const flushBitsToByte = () => {
    if (bitCursor > 0) {
      byteCursor++;
      bitCursor = 0;
    }
  };
  const alignEven = () => {
    flushBitsToByte();
    if (byteCursor % 2 !== 0) byteCursor++;
  };

  function emitField(prefix, field) {
    const fullPath = prefix ? `${prefix}.${field.name}` : field.name;
    const rawType = String(field.type || '').trim();
    const cleanType = rawType.replace(/^"|"$/g, '');
    const lower = cleanType.toLowerCase();

    if (field.type === 'STRUCT' && Array.isArray(field.children)) {
      alignEven();
      const startByte = byteCursor;
      for (const ch of field.children) emitField(fullPath, ch);
      alignEven();
      rows.push({
        path: fullPath,
        dataType: 'STRUCT',
        byteOffset: startByte,
        bitOffset: 0,
        sizeBytes: byteCursor - startByte,
        address: formatDbAddress(dbNum, startByte, 0, byteCursor - startByte, false),
        isContainer: true,
      });
      return;
    }

    const strM = lower.match(/^(w?string)(?:\[(\d+)\])?$/);
    if (strM) {
      alignEven();
      const isWide = strM[1] === 'wstring';
      const maxChars = strM[2] ? Number(strM[2]) : 254;
      const sizeBytes = isWide ? 4 + maxChars * 2 : 2 + maxChars;
      rows.push({
        path: fullPath,
        dataType: rawType,
        byteOffset: byteCursor,
        bitOffset: 0,
        sizeBytes,
        address: formatDbAddress(dbNum, byteCursor, 0, sizeBytes, false),
      });
      byteCursor += sizeBytes;
      return;
    }

    const arrM = rawType.match(/^Array\s*\[\s*(-?\d+)\s*\.\.\s*(-?\d+)\s*\]\s*of\s+(.+)$/i);
    if (arrM) {
      const lo = Number(arrM[1]);
      const hi = Number(arrM[2]);
      const count = hi - lo + 1;
      const elemType = arrM[3].trim();
      const elemClean = elemType.replace(/^"|"$/g, '').toLowerCase();
      if (count <= 0) {
        unsupportedTypes.add(rawType);
        return;
      }
      alignEven();
      const startByte = byteCursor;
      if (elemClean === 'bool') {
        for (let idx = lo; idx <= hi; idx++) {
          rows.push({
            path: `${fullPath}[${idx}]`,
            dataType: 'Bool',
            byteOffset: byteCursor,
            bitOffset: bitCursor,
            sizeBytes: 0,
            address: formatDbAddress(dbNum, byteCursor, bitCursor, 0, true),
          });
          bitCursor++;
          if (bitCursor === 8) {
            bitCursor = 0;
            byteCursor++;
          }
        }
        alignEven();
      } else {
        for (let idx = lo; idx <= hi; idx++) {
          emitField('', { name: `${fullPath}[${idx}]`, type: elemType });
        }
        alignEven();
      }
      rows.push({
        path: fullPath,
        dataType: rawType,
        byteOffset: startByte,
        bitOffset: 0,
        sizeBytes: byteCursor - startByte,
        address: formatDbAddress(dbNum, startByte, 0, byteCursor - startByte, false),
        isContainer: true,
      });
      return;
    }

    const prim = PRIMITIVE_SIZES[lower];
    if (prim) {
      if (prim.isBool) {
        rows.push({
          path: fullPath,
          dataType: 'Bool',
          byteOffset: byteCursor,
          bitOffset: bitCursor,
          sizeBytes: 0,
          address: formatDbAddress(dbNum, byteCursor, bitCursor, 0, true),
        });
        bitCursor++;
        if (bitCursor === 8) {
          bitCursor = 0;
          byteCursor++;
        }
        return;
      }
      if (prim.align >= 2) alignEven();
      else flushBitsToByte();
      rows.push({
        path: fullPath,
        dataType: rawType,
        byteOffset: byteCursor,
        bitOffset: 0,
        sizeBytes: prim.size,
        address: formatDbAddress(dbNum, byteCursor, 0, prim.size, false),
      });
      byteCursor += prim.size;
      return;
    }

    if (udtMap.has(lower)) {
      alignEven();
      const startByte = byteCursor;
      for (const ch of udtMap.get(lower)) emitField(fullPath, ch);
      alignEven();
      rows.push({
        path: fullPath,
        dataType: rawType,
        byteOffset: startByte,
        bitOffset: 0,
        sizeBytes: byteCursor - startByte,
        address: formatDbAddress(dbNum, startByte, 0, byteCursor - startByte, false),
        isContainer: true,
      });
      return;
    }

    if (/^UDT_|^"/.test(rawType)) {
      missingUdts.add(cleanType);
    } else {
      unsupportedTypes.add(rawType);
    }
  }

  for (const f of fields) emitField('', f);
  alignEven();

  if (missingUdts.size > 0 || unsupportedTypes.size > 0) {
    return {
      ok: false,
      reason: 'incomplete_type_layout',
      dbName,
      dbNumber: dbNum,
      missingUdts: [...missingUdts],
      unsupportedTypes: [...unsupportedTypes],
      partialRows: rows,
    };
  }

  return {
    ok: true,
    action: 'db_layout',
    dbName,
    dbNumber: dbNum,
    totalBytes: byteCursor,
    rows,
  };
}

/* ------------------------------------------------------------------ */
/* 3. 离线跨文件引用与变更影响半径分析 (impact)                        */
/* ------------------------------------------------------------------ */

function analyzeReferencesAndImpact(args = {}) {
  const { items, skipped } = collectAnalyzeFiles(args);
  if (items.length === 0) {
    return { ok: false, error: '未提供可分析的导出文件或目录（请传 files / dir / file_path）。', skipped };
  }

  const blocks = {};
  const calls = [];
  const symbolSites = new Map();
  const callerToCallees = new Map();
  const calleeToCallers = new Map();

  const recordEdge = (caller, callee) => {
    if (!caller || !callee || caller.toLowerCase() === callee.toLowerCase()) return;
    if (!callerToCallees.has(caller)) callerToCallees.set(caller, new Set());
    if (!calleeToCallers.has(callee)) calleeToCallers.set(callee, new Set());
    callerToCallees.get(caller).add(callee);
    calleeToCallers.get(callee).add(caller);
  };

  const recordSymbol = (sym, access, block, file, line) => {
    const key = sym.trim();
    if (!key) return;
    if (!symbolSites.has(key)) symbolSites.set(key, []);
    symbolSites.get(key).push({ block, file, line, access });
  };

  for (const item of items) {
    const raw = String(item.content || '').replace(/^\uFEFF/, '');
    const fmt = detectFormat(item);
    const blockName = extractBlockHeaderName(raw, fmt, item.path);
    blocks[blockName] = { file: item.path, format: fmt };

    if (fmt === 'xml') {
      const callRe = /<CallInfo\b[^>]*Name="([^"]+)"/gi;
      let cm;
      while ((cm = callRe.exec(raw)) !== null) {
        const callee = cm[1].trim();
        const line = lineNumberAt(raw, cm.index);
        calls.push({ caller: blockName, callee, file: item.path, line });
        recordEdge(blockName, callee);
      }
      const decoded = decodeSimaticMl({ content: raw, file_path: item.path });
      const writtenGlobalSet = new Set();
      const readGlobalSet = new Set();
      if (decoded && decoded.ok) {
        for (const sym of decoded.symbolsWritten || []) {
          if (sym.startsWith('"')) {
            const clean = sym.replace(/"/g, '');
            writtenGlobalSet.add(clean);
            recordSymbol(clean, 'Write', blockName, item.path, 1);
          }
        }
        for (const sym of decoded.symbolsRead || []) {
          if (sym.startsWith('"')) {
            const clean = sym.replace(/"/g, '');
            readGlobalSet.add(clean);
            recordSymbol(clean, 'Read', blockName, item.path, 1);
          }
        }
      }
      const globalRe = /<Access\b[^>]*Scope="GlobalVariable"[^>]*>([\s\S]*?)<\/Access>/gi;
      let gm;
      while ((gm = globalRe.exec(raw)) !== null) {
        const comps = [...gm[1].matchAll(/<Component\s+Name="([^"]+)"/gi)].map((x) => x[1]);
        if (comps.length > 0) {
          const clean = comps.join('.');
          if (!writtenGlobalSet.has(clean) && !readGlobalSet.has(clean)) {
            recordSymbol(clean, 'Read', blockName, item.path, lineNumberAt(raw, gm.index));
          }
        }
      }
      continue;
    }

    const cleaned = stripSclCommentsPreserveLines(raw);
    const lines = cleaned.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      // Block call: "FB_Motor"(...) or FC_Calc(...)
      const callRe = /(?:"([^"]+)"|([A-Za-z_][\w]*))\s*\(/g;
      let cm;
      while ((cm = callRe.exec(ln)) !== null) {
        const callee = (cm[1] || cm[2] || '').trim();
        if (
          callee &&
          !/^(?:IF|ELSIF|CASE|FOR|WHILE|REPEAT|NOT|AND|OR|XOR|MOD|RETURN|EXIT|CONTINUE|REGION|TON|TOF|TP|TONR|CTU|CTD|ABS|MIN|MAX|LIMIT|SEL|MUX|TRUNC|ROUND|INT_TO_REAL|REAL_TO_INT|DINT_TO_REAL|WORD_TO_INT|INT_TO_WORD)$/i.test(
            callee
          )
        ) {
          // Avoid matching declaration line itself
          if (!/^\s*(?:ORGANIZATION_BLOCK|FUNCTION_BLOCK|FUNCTION|DATA_BLOCK|TYPE)\b/i.test(ln)) {
            calls.push({ caller: blockName, callee, file: item.path, line: i + 1 });
            recordEdge(blockName, callee);
          }
        }
      }

      // Global symbol writes: "DB_Foo".Bar := ... or "Tag" := ...
      const assignM = ln.match(/^\s*("[^"]+"(?:\.[A-Za-z_][\w]*)*)\s*:=\s*(.+)$/);
      if (assignM) {
        recordSymbol(assignM[1].replace(/"/g, ''), 'Write', blockName, item.path, i + 1);
        const rhsGlobals = assignM[2].matchAll(/"([^"]+)"(?:\.([A-Za-z_][\w]*))*/g);
        for (const rm of rhsGlobals) {
          const full = rm[0].replace(/"/g, '');
          recordSymbol(full, 'Read', blockName, item.path, i + 1);
        }
      } else {
        const refGlobals = ln.matchAll(/"([^"]+)"(?:\.([A-Za-z_][\w]*))+/g);
        for (const rm of refGlobals) {
          recordSymbol(rm[0].replace(/"/g, ''), 'Read', blockName, item.path, i + 1);
        }
      }
    }
  }

  const graph = {};
  for (const name of Object.keys(blocks)) {
    graph[name] = {
      calls: [...(callerToCallees.get(name) || [])],
      calledBy: [...(calleeToCallers.get(name) || [])],
    };
  }

  const writeOnlySymbols = [];
  const readWithoutWriteSymbols = [];
  for (const [sym, sites] of symbolSites.entries()) {
    const hasRead = sites.some((s) => s.access === 'Read' || s.access === 'ReadWrite');
    const hasWrite = sites.some((s) => s.access === 'Write' || s.access === 'ReadWrite');
    if (hasWrite && !hasRead) writeOnlySymbols.push({ symbol: sym, sites });
    if (hasRead && !hasWrite) readWithoutWriteSymbols.push({ symbol: sym, sites });
  }

  let targetImpact = null;
  if (typeof args.target === 'string' && args.target.trim()) {
    const target = args.target.trim().replace(/"/g, '');
    const directCallers = [...(calleeToCallers.get(target) || [])];
    const transitiveCallers = [];
    const seen = new Set([target]);
    const queue = [...directCallers];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (seen.has(cur)) continue;
      seen.add(cur);
      transitiveCallers.push(cur);
      for (const upCaller of calleeToCallers.get(cur) || []) {
        if (!seen.has(upCaller)) queue.push(upCaller);
      }
    }
    const matchingSites = {};
    for (const [sym, sites] of symbolSites.entries()) {
      if (sym === target || sym.startsWith(`${target}.`)) {
        matchingSites[sym] = sites;
      }
    }
    targetImpact = {
      target,
      directCallers,
      transitiveCallers,
      symbolReferences: matchingSites,
    };
  }

  return {
    ok: true,
    action: 'impact',
    blockCount: Object.keys(blocks).length,
    blocks,
    callGraph: graph,
    calls,
    writeOnlySymbols,
    readWithoutWriteSymbols,
    targetImpact,
    coverage: {
      filesRead: items.length,
      filesSkipped: skipped.length,
      skipped,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 4. SimaticML LAD/FBD FlgNet XML → 可读伪 SCL 解码 (decode_xml)      */
/* ------------------------------------------------------------------ */

function parseXmlAttrs(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(attrText || '')) !== null) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

function unescapeXmlEntities(str) {
  return String(str == null ? '' : str)
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractTopLevelXmlElements(region, tagNames) {
  const namesPattern = tagNames.join('|');
  const tagRe = new RegExp(`<(\\/)?(${namesPattern})(?:\\s([^>]*?))?(\\/)?>`, 'gi');
  const out = [];
  let depth = 0;
  let active = null;
  let m;
  while ((m = tagRe.exec(region)) !== null) {
    const isClose = Boolean(m[1]);
    const tagName = m[2];
    const attrText = m[3] || '';
    const isSelfClose = Boolean(m[4]);

    if (depth === 0) {
      if (isClose) continue;
      if (isSelfClose) {
        out.push({ tag: tagName, attrs: parseXmlAttrs(attrText), inner: '', full: m[0] });
        continue;
      }
      active = {
        tag: tagName,
        attrs: parseXmlAttrs(attrText),
        startIdx: m.index,
        innerStart: m.index + m[0].length,
      };
      depth = 1;
    } else if (active && tagName.toLowerCase() === active.tag.toLowerCase()) {
      if (isClose) {
        depth--;
        if (depth === 0) {
          out.push({
            tag: active.tag,
            attrs: active.attrs,
            inner: region.slice(active.innerStart, m.index),
            full: region.slice(active.startIdx, m.index + m[0].length),
          });
          active = null;
        }
      } else if (!isSelfClose) {
        depth++;
      }
    }
  }
  return out;
}

function extractMultilingualTextValue(unitXml, compName) {
  const blockRe = new RegExp(`<MultilingualText\\b[^>]*CompositionName="${compName}"[^>]*>([\\s\\S]*?)<\\/MultilingualText>`, 'i');
  const m = unitXml.match(blockRe);
  if (m) {
    const items = [...m[1].matchAll(/<MultilingualTextItem\b[\s\S]*?<Culture>([^<]*)<\/Culture>[\s\S]*?<Text[^>]*>([\s\S]*?)<\/Text>[\s\S]*?<\/MultilingualTextItem>/gi)];
    const zh = items.find((x) => /zh/i.test(x[1]) && x[2].trim());
    const en = items.find((x) => /en/i.test(x[1]) && x[2].trim());
    const first = items.find((x) => x[2].trim());
    const picked = zh || en || first;
    if (picked) return unescapeXmlEntities(picked[2].trim());
  }
  if (compName === 'Title') {
    const legacyM = unitXml.match(/<AttributeList>[\s\S]*?<Title>[\s\S]*?<Text[^>]*>([^<]*)<\/Text>/i);
    if (legacyM && legacyM[1].trim()) return unescapeXmlEntities(legacyM[1].trim());
  }
  return '';
}

function decodeSymbolComponents(xmlFragment, scope) {
  const comps = [...xmlFragment.matchAll(/<Component\b([^>]*)/gi)]
    .map((m) => unescapeXmlEntities(parseXmlAttrs(m[1]).Name || ''))
    .filter(Boolean);
  if (comps.length === 0) return null;
  if (scope === 'LocalVariable') return `#${comps.join('.')}`;
  if (comps.length === 1) return `"${comps[0]}"`;
  return `"${comps[0]}".${comps.slice(1).join('.')}`;
}

function decodeAccessNode(accessXml) {
  const scopeM = accessXml.match(/\bScope="([^"]+)"/i);
  const scope = scopeM ? scopeM[1] : '';

  if (scope === 'Address') {
    const addrM = accessXml.match(/<Address\b([^>]*)/i);
    if (addrM) {
      const a = parseXmlAttrs(addrM[1]);
      const areaChar =
        /^Input$/i.test(a.Area) ? 'I' : /^Output$/i.test(a.Area) ? 'Q' : /^Memory$/i.test(a.Area) ? 'M' : a.Area || '';
      const bitOff = Number(a.BitOffset);
      if (areaChar && Number.isFinite(bitOff)) {
        if (/^Bool$/i.test(a.Type || '')) {
          return `%${areaChar}${Math.floor(bitOff / 8)}.${bitOff % 8}`;
        }
        const byteOff = Math.floor(bitOff / 8);
        const wCode = /^(?:Byte|SInt|USInt|Char)$/i.test(a.Type || '')
          ? 'B'
          : /^(?:DWord|DInt|UDInt|Real|Time)$/i.test(a.Type || '')
            ? 'D'
            : 'W';
        return `%${areaChar}${wCode}${byteOff}`;
      }
    }
  }

  if (scope === 'LiteralConstant' || scope === 'TypedConstant' || scope === 'GlobalConstant') {
    const constNameM = accessXml.match(/<ConstantName>([^<]+)<\/ConstantName>/i);
    const constValM = accessXml.match(/<ConstantValue>([^<]+)<\/ConstantValue>/i);
    const constTypeM = accessXml.match(/<ConstantType>([^<]+)<\/ConstantType>/i);
    if (constNameM) return `"${unescapeXmlEntities(constNameM[1].trim())}"`;
    if (constValM) {
      const val = unescapeXmlEntities(constValM[1].trim());
      const cType = constTypeM ? constTypeM[1].trim() : '';
      if (cType && /^(?:Time|S5Time|Date|Word|DWord|Byte)$/i.test(cType) && !val.includes('#')) {
        return `${cType}#${val}`;
      }
      return val;
    }
  }

  const symStr = decodeSymbolComponents(accessXml, scope);
  if (symStr) return symStr;

  const constM = accessXml.match(/<ConstantValue>([^<]+)<\/ConstantValue>/i);
  if (constM) return unescapeXmlEntities(constM[1].trim());
  return '<expr>';
}

function formatNetworkHeader(unitIdx, netTitle) {
  const num = unitIdx + 1;
  const trimmed = String(netTitle || '').trim();
  if (!trimmed) return `// Network ${num}`;
  if (/^Network\s+\d+(?:\s*[:：\-]|\s*$)/i.test(trimmed)) {
    return `// ${trimmed}`;
  }
  return `// Network ${num}: ${trimmed}`;
}

function decodeFlgNetUnit(unitXml, unitIdx) {
  const netTitle = extractMultilingualTextValue(unitXml, 'Title') || `Network ${unitIdx + 1}`;
  const netComment = extractMultilingualTextValue(unitXml, 'Comment');
  const netHeader = formatNetworkHeader(unitIdx, netTitle);

  const sclM = unitXml.match(/<StructuredText\b[\s\S]*?<\/StructuredText>/i);
  if (sclM) {
    const tokens = [...sclM[0].matchAll(/<(?:Token|Access|Component|Text)[^>]*Text="([^"]*)"|<Component\s+Name="([^"]+)"/gi)]
      .map((m) => m[1] || m[2] || '')
      .join(' ');
    return {
      network: unitIdx + 1,
      title: netTitle,
      ...(netComment ? { comment: netComment } : {}),
      kind: 'SCL',
      pseudoScl: `${netHeader}\n${tokens.trim() || '(StructuredText)'}`,
      unfoldedParts: [],
      symbolsRead: [],
      symbolsWritten: [],
      calls: [],
    };
  }

  const flgM = unitXml.match(/<FlgNet\b[\s\S]*?<\/FlgNet>/i);
  if (!flgM) {
    return {
      network: unitIdx + 1,
      title: netTitle,
      ...(netComment ? { comment: netComment } : {}),
      kind: 'empty',
      pseudoScl: `${netHeader} (empty)`,
      unfoldedParts: [],
      symbolsRead: [],
      symbolsWritten: [],
      calls: [],
    };
  }

  const flg = flgM[0];
  const partsSectionM = flg.match(/<Parts\b[^>]*>([\s\S]*?)<\/Parts>/i);
  const wiresSectionM = flg.match(/<Wires\b[^>]*>([\s\S]*?)<\/Wires>/i);
  const partsInner = partsSectionM ? partsSectionM[1] : flg;
  const wiresInner = wiresSectionM ? wiresSectionM[1] : flg;

  const partsByUid = new Map();
  const accessesByUid = new Map();
  const partOrder = [];

  const topNodes = extractTopLevelXmlElements(partsInner, ['Access', 'Part', 'Call']);
  for (const node of topNodes) {
    const tagLower = node.tag.toLowerCase();
    const attrs = node.attrs;
    if (!attrs.UId) continue;

    if (tagLower === 'access') {
      accessesByUid.set(attrs.UId, decodeAccessNode(node.full));
    } else if (tagLower === 'part') {
      const inner = node.inner;
      const negatedPins = new Set(
        [...inner.matchAll(/<Negated\b([^>]*)/gi)]
          .map((x) => (parseXmlAttrs(x[1]).Name || '').toLowerCase())
          .filter(Boolean)
      );
      const templates = new Map();
      for (const tm of inner.matchAll(/<TemplateValue\b([^>]*)>([^<]*)<\/TemplateValue>/gi)) {
        const tAttr = parseXmlAttrs(tm[1]);
        if (tAttr.Name) templates.set(tAttr.Name.toLowerCase(), tm[2].trim());
      }
      let instance = null;
      const instM = inner.match(/<Instance\b([^>]*)>([\s\S]*?)<\/Instance>/i);
      if (instM) {
        const iAttrs = parseXmlAttrs(instM[1]);
        instance = decodeSymbolComponents(instM[2], iAttrs.Scope || '');
      }
      const p = {
        uid: attrs.UId,
        kind: 'Part',
        name: attrs.Name || 'Unknown',
        negatedPins,
        templates,
        srcType: templates.get('srctype') || null,
        destType: templates.get('desttype') || null,
        instance,
        inputs: new Map(), // lowerPin -> [{ uid, pin, isAccess }]
        outputs: new Map(), // lowerPin -> [{ uid, isAccess: true }]
        downstream: new Map(), // lowerPin -> [{ uid, pin }]
        powerrailInputs: new Set(), // lowerPin
      };
      partsByUid.set(attrs.UId, p);
      partOrder.push(p);
    } else if (tagLower === 'call') {
      const inner = node.inner;
      const ciM = inner.match(/<CallInfo\b([^>]*)>([\s\S]*?)<\/CallInfo>/i);
      const ciAttrs = ciM ? parseXmlAttrs(ciM[1]) : {};
      const ciInner = ciM ? ciM[2] : inner;
      let instance = null;
      const instM = ciInner.match(/<Instance\b([^>]*)>([\s\S]*?)<\/Instance>/i);
      if (instM) {
        const iAttrs = parseXmlAttrs(instM[1]);
        instance = decodeSymbolComponents(instM[2], iAttrs.Scope || 'GlobalVariable');
      }
      const parameters = [...ciInner.matchAll(/<Parameter\b([^>]*)/gi)].map((pm) => {
        const pa = parseXmlAttrs(pm[1]);
        return {
          name: pa.Name || '',
          section: (pa.Section || 'Input').toLowerCase(),
          type: pa.Type || '',
        };
      });
      const p = {
        uid: attrs.UId,
        kind: 'Call',
        name: ciAttrs.Name || 'Call',
        blockType: ciAttrs.BlockType || (instance ? 'FB' : 'FC'),
        instance,
        parameters,
        negatedPins: new Set(),
        templates: new Map(),
        inputs: new Map(),
        outputs: new Map(),
        downstream: new Map(),
        powerrailInputs: new Set(),
      };
      partsByUid.set(attrs.UId, p);
      partOrder.push(p);
    }
  }

  // Parse <Wire ...>...</Wire>
  const wireRe = /<Wire\b([^>]*)>([\s\S]*?)<\/Wire>/gi;
  let wm;
  while ((wm = wireRe.exec(wiresInner)) !== null) {
    const wInner = wm[2];
    if (/<OpenCon\b/i.test(wInner)) continue;
    const hasPowerrail = /<Powerrail\s*\/>/i.test(wInner);
    const idents = [...wInner.matchAll(/<IdentCon\b([^>]*)/gi)].map((x) => parseXmlAttrs(x[1]));
    const nameCons = [...wInner.matchAll(/<NameCon\b([^>]*)/gi)].map((x) => parseXmlAttrs(x[1]));
    const firstIdentIdx = wInner.search(/<IdentCon\b/i);
    const firstNameConIdx = wInner.search(/<NameCon\b/i);

    if (idents.length > 0 && nameCons.length > 0) {
      const isNameConToIdent = firstNameConIdx >= 0 && firstIdentIdx > firstNameConIdx;
      if (isNameConToIdent) {
        const src = nameCons[0];
        const part = partsByUid.get(src.UId);
        if (part && src.Name) {
          const pinKey = src.Name.toLowerCase();
          const list = part.outputs.get(pinKey) || [];
          for (const ic of idents) list.push({ uid: ic.UId, isAccess: true });
          part.outputs.set(pinKey, list);
        }
      } else {
        for (const nc of nameCons) {
          const part = partsByUid.get(nc.UId);
          if (part && nc.Name) {
            const pinKey = nc.Name.toLowerCase();
            const list = part.inputs.get(pinKey) || [];
            for (const ic of idents) list.push({ uid: ic.UId, isAccess: true });
            part.inputs.set(pinKey, list);
          }
        }
      }
      continue;
    }

    if (hasPowerrail) {
      for (const nc of nameCons) {
        const part = partsByUid.get(nc.UId);
        if (part && nc.Name) part.powerrailInputs.add(nc.Name.toLowerCase());
      }
      continue;
    }

    // NameCon[0] (source out) -> NameCon[1..n] (target in)
    if (nameCons.length >= 2) {
      const src = nameCons[0];
      const srcPart = partsByUid.get(src.UId);
      for (let i = 1; i < nameCons.length; i++) {
        const dst = nameCons[i];
        const dstPart = partsByUid.get(dst.UId);
        if (dstPart && dst.Name) {
          const dstKey = dst.Name.toLowerCase();
          const list = dstPart.inputs.get(dstKey) || [];
          list.push({ uid: src.UId, pin: (src.Name || '').toLowerCase(), isAccess: false });
          dstPart.inputs.set(dstKey, list);
        }
        if (srcPart && src.Name && dst.UId) {
          const srcKey = src.Name.toLowerCase();
          const dList = srcPart.downstream.get(srcKey) || [];
          dList.push({ uid: dst.UId, pin: (dst.Name || '').toLowerCase() });
          srcPart.downstream.set(srcKey, dList);
        }
      }
    }
  }

  const getPinLinks = (part, ...names) => {
    for (const n of names) {
      const res = part.inputs.get(String(n).toLowerCase());
      if (res && res.length > 0) return res;
    }
    return [];
  };
  const getOutLinks = (part, ...names) => {
    for (const n of names) {
      const res = part.outputs.get(String(n).toLowerCase());
      if (res && res.length > 0) return res;
    }
    return [];
  };
  const hasPr = (part, ...names) => names.some((n) => part.powerrailInputs.has(String(n).toLowerCase()));

  const symbolsRead = new Set();
  const symbolsWritten = new Set();
  const unfoldedParts = [];
  const foldedUids = new Set();
  const emittedUids = new Set();
  const statements = [];
  const calls = [];
  const coilWrites = [];

  const TIMER_OPS = new Set(['TON', 'TOF', 'TP', 'TONR']);
  const COUNTER_OPS = new Set(['CTU', 'CTD', 'CTUD']);
  const MATH_MAP = { Add: '+', Sub: '-', Mul: '*', Div: '/', Mod: 'MOD' };
  const CMP_MAP = {
    Eq: '=',
    Ne: '<>',
    Gt: '>',
    Ge: '>=',
    Lt: '<',
    Le: '<=',
    EQ_Contact: '=',
    NE_Contact: '<>',
    GT_Contact: '>',
    GE_Contact: '>=',
    LT_Contact: '<',
    LE_Contact: '<=',
  };

  const resolveOutAccess = (part, ...pinNames) => {
    const outLinks = getOutLinks(part, ...pinNames);
    const inFallback = outLinks.length ? outLinks : getPinLinks(part, ...pinNames);
    const first = inFallback[0];
    if (!first || !first.isAccess) return null;
    const sym = accessesByUid.get(first.uid) || `#uid_${first.uid}`;
    symbolsWritten.add(sym);
    return sym;
  };

  const renderBoolLink = (l) => {
    if (l.isAccess) {
      const sym = accessesByUid.get(l.uid) || `#uid_${l.uid}`;
      symbolsRead.add(sym);
      return sym;
    }
    return foldBoolExpr(l.uid, l.pin, new Set());
  };

  const resolveEnable = (part, ...pinNames) => {
    if (hasPr(part, ...pinNames)) return null;
    const links = getPinLinks(part, ...pinNames);
    if (links.length === 0) return null;
    if (links.length === 1) return renderBoolLink(links[0]);
    return `(${links.map(renderBoolLink).join(' OR ')})`;
  };

  const resolveBoolPin = (part, ...pinNames) => {
    if (hasPr(part, ...pinNames)) return 'TRUE';
    const links = getPinLinks(part, ...pinNames);
    if (links.length === 0) return null;
    if (links.length === 1) return renderBoolLink(links[0]);
    return `(${links.map(renderBoolLink).join(' OR ')})`;
  };

  const resolveDataOperand = (part, ...pinNames) => {
    const links = getPinLinks(part, ...pinNames);
    if (links.length === 0) return '?';
    const first = links[0];
    if (first.isAccess) {
      const sym = accessesByUid.get(first.uid) || `#uid_${first.uid}`;
      symbolsRead.add(sym);
      return sym;
    }
    return foldDataExpr(first.uid, first.pin, new Set());
  };

  function emitTimerBox(part) {
    foldedUids.add(part.uid);
    if (emittedUids.has(part.uid)) return;
    emittedUids.add(part.uid);
    const op = part.name.toUpperCase();
    const inst = part.instance || `${op}_UId${part.uid}`;
    if (part.instance) symbolsWritten.add(part.instance);
    const inCond = resolveBoolPin(part, 'in') || 'FALSE';
    const args = [`IN := ${inCond}`];
    if (op === 'TONR') {
      const rstCond = resolveBoolPin(part, 'r');
      if (rstCond) args.push(`R := ${rstCond}`);
    }
    if (getPinLinks(part, 'pt').length) {
      args.push(`PT := ${resolveDataOperand(part, 'pt')}`);
    }
    const etOut = resolveOutAccess(part, 'et');
    if (etOut) args.push(`ET => ${etOut}`);
    const tType = part.templates.get('time_type');
    const tagNote = tType ? `${op}[${tType}]` : op;
    statements.push(`${inst}(${args.join(', ')}); (* ${tagNote} UId=${part.uid} *)`);
  }

  function emitCounterBox(part) {
    foldedUids.add(part.uid);
    if (emittedUids.has(part.uid)) return;
    emittedUids.add(part.uid);
    const op = part.name.toUpperCase();
    const inst = part.instance || `${op}_UId${part.uid}`;
    if (part.instance) symbolsWritten.add(part.instance);
    const args = [];
    if (op === 'CTU') {
      args.push(`CU := ${resolveBoolPin(part, 'cu') || 'FALSE'}`);
      const rCond = resolveBoolPin(part, 'r');
      if (rCond) args.push(`R := ${rCond}`);
    } else if (op === 'CTD') {
      args.push(`CD := ${resolveBoolPin(part, 'cd') || 'FALSE'}`);
      const ldCond = resolveBoolPin(part, 'ld');
      if (ldCond) args.push(`LD := ${ldCond}`);
    } else if (op === 'CTUD') {
      const cuCond = resolveBoolPin(part, 'cu');
      if (cuCond) args.push(`CU := ${cuCond}`);
      const cdCond = resolveBoolPin(part, 'cd');
      if (cdCond) args.push(`CD := ${cdCond}`);
      const rCond = resolveBoolPin(part, 'r');
      if (rCond) args.push(`R := ${rCond}`);
      const ldCond = resolveBoolPin(part, 'ld');
      if (ldCond) args.push(`LD := ${ldCond}`);
    }
    if (getPinLinks(part, 'pv').length) {
      args.push(`PV := ${resolveDataOperand(part, 'pv')}`);
    }
    const cvOut = resolveOutAccess(part, 'cv');
    if (cvOut) args.push(`CV => ${cvOut}`);
    if (op === 'CTUD') {
      const qdOut = resolveOutAccess(part, 'qd');
      if (qdOut) args.push(`QD => ${qdOut}`);
    }
    const vType = part.templates.get('value_type');
    const tagNote = vType ? `${op}[${vType}]` : op;
    statements.push(`${inst}(${args.join(', ')}); (* ${tagNote} UId=${part.uid} *)`);
  }

  function emitBoxStatement(part) {
    if (emittedUids.has(part.uid)) return;
    foldedUids.add(part.uid);

    if (part.kind === 'Call') {
      emittedUids.add(part.uid);
      const enCond = resolveEnable(part, 'en');
      const callArgs = [];
      let retTarget = null;
      for (const prm of part.parameters) {
        if (!prm.name) continue;
        if (prm.section === 'input') {
          if (hasPr(part, prm.name)) {
            callArgs.push(`${prm.name} := TRUE`);
          } else if (getPinLinks(part, prm.name).length > 0) {
            const val = resolveDataOperand(part, prm.name);
            callArgs.push(`${prm.name} := ${val}`);
          }
        } else if (prm.section === 'inout') {
          if (getPinLinks(part, prm.name).length > 0) {
            const val = resolveDataOperand(part, prm.name);
            symbolsWritten.add(val);
            callArgs.push(`${prm.name} := ${val}`);
          }
        } else if (prm.section === 'output') {
          const outSym = resolveOutAccess(part, prm.name);
          if (outSym) callArgs.push(`${prm.name} => ${outSym}`);
        } else if (prm.section === 'return') {
          retTarget = resolveOutAccess(part, prm.name);
        }
      }
      const targetExpr = part.instance || `"${part.name}"`;
      const callExpr = `${retTarget ? `${retTarget} := ` : ''}${targetExpr}(${callArgs.join(', ')})`;
      const note = `Call ${part.blockType} "${part.name}" UId=${part.uid}`;
      if (enCond) {
        statements.push(`IF ${enCond} THEN ${callExpr}; END_IF; (* ${note} *)`);
      } else {
        statements.push(`${callExpr}; (* ${note} *)`);
      }
      calls.push({
        uid: part.uid,
        blockType: part.blockType,
        name: part.name,
        instance: part.instance || null,
        argumentCount: callArgs.length,
      });
      return;
    }

    const op = part.name;
    if (TIMER_OPS.has(op)) {
      emitTimerBox(part);
      return;
    }
    if (COUNTER_OPS.has(op)) {
      emitCounterBox(part);
      return;
    }
    if (op === 'Move') {
      emittedUids.add(part.uid);
      const enCond = resolveEnable(part, 'en');
      const inVal = resolveDataOperand(part, 'in');
      const outPins = [...new Set([...part.outputs.keys(), ...part.inputs.keys()])]
        .filter((k) => /^out\d*$/i.test(k))
        .sort((a, b) => Number(a.replace(/\D/g, '') || 1) - Number(b.replace(/\D/g, '') || 1));
      const targets = [];
      for (const pk of outPins.length ? outPins : ['out1']) {
        const sym = resolveOutAccess(part, pk);
        if (sym) targets.push(sym);
      }
      const assignText = targets.length
        ? targets.map((t) => `${t} := ${inVal};`).join(' ')
        : `? := ${inVal};`;
      if (enCond) {
        statements.push(`IF ${enCond} THEN ${assignText} END_IF; (* Move UId=${part.uid} *)`);
      } else {
        statements.push(`${assignText} (* Move UId=${part.uid} *)`);
      }
      return;
    }
    if (MATH_MAP[op]) {
      emittedUids.add(part.uid);
      const enCond = resolveEnable(part, 'en');
      const inPins = [...part.inputs.keys()]
        .filter((k) => /^in\d+$/i.test(k))
        .sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
      const operands = (inPins.length ? inPins : ['in1', 'in2']).map((p) => resolveDataOperand(part, p));
      const outSym = resolveOutAccess(part, 'out') || '?';
      const expr = operands.length >= 2 ? `(${operands.join(` ${MATH_MAP[op]} `)})` : operands[0] || '?';
      const note = part.srcType ? `${op}[${part.srcType}] UId=${part.uid}` : `${op} UId=${part.uid}`;
      if (enCond) {
        statements.push(`IF ${enCond} THEN ${outSym} := ${expr}; END_IF; (* ${note} *)`);
      } else {
        statements.push(`${outSym} := ${expr}; (* ${note} *)`);
      }
      return;
    }
    if (op === 'Convert') {
      emittedUids.add(part.uid);
      const enCond = resolveEnable(part, 'en');
      const inVal = resolveDataOperand(part, 'in');
      const outSym = resolveOutAccess(part, 'out') || '?';
      const typeTag = part.srcType && part.destType ? `[${part.srcType}->${part.destType}]` : '';
      const note = `Convert${typeTag} UId=${part.uid}`;
      if (enCond) {
        statements.push(`IF ${enCond} THEN ${outSym} := CONVERT(IN := ${inVal}); END_IF; (* ${note} *)`);
      } else {
        statements.push(`${outSym} := CONVERT(IN := ${inVal}); (* ${note} *)`);
      }
      return;
    }
    if (/^(?:Normalize|Norm_X|Scale_X)$/i.test(op)) {
      emittedUids.add(part.uid);
      const enCond = resolveEnable(part, 'en');
      const minV = resolveDataOperand(part, 'min');
      const valV = resolveDataOperand(part, 'value');
      const maxV = resolveDataOperand(part, 'max');
      const outSym = resolveOutAccess(part, 'out') || '?';
      const fnName = /^scale_x$/i.test(op) ? 'SCALE_X' : 'NORM_X';
      const typeTag = part.srcType && part.destType ? `[${part.srcType}->${part.destType}]` : '';
      const note = `${op}${typeTag} UId=${part.uid}`;
      const expr = `${fnName}(MIN := ${minV}, VALUE := ${valV}, MAX := ${maxV})`;
      if (enCond) {
        statements.push(`IF ${enCond} THEN ${outSym} := ${expr}; END_IF; (* ${note} *)`);
      } else {
        statements.push(`${outSym} := ${expr}; (* ${note} *)`);
      }
    }
  }

  function foldDataExpr(uid, pin, visiting) {
    if (visiting.has(uid)) return `/* cycle UId=${uid} */`;
    const part = partsByUid.get(uid);
    if (!part) return '?';
    visiting.add(uid);
    foldedUids.add(uid);

    if (TIMER_OPS.has(part.name) || COUNTER_OPS.has(part.name)) {
      emitBoxStatement(part);
      const inst = part.instance || `${part.name}_UId${part.uid}`;
      return `${inst}.${String(pin || 'out').toUpperCase()}`;
    }
    if (MATH_MAP[part.name]) {
      const boundOut = resolveOutAccess(part, 'out');
      if (boundOut) {
        emitBoxStatement(part);
        return boundOut;
      }
      const inPins = [...part.inputs.keys()]
        .filter((k) => /^in\d+$/i.test(k))
        .sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
      const operands = (inPins.length ? inPins : ['in1', 'in2']).map((p) => resolveDataOperand(part, p));
      emittedUids.add(part.uid);
      return `(${operands.join(` ${MATH_MAP[part.name]} `)})`;
    }
    if (/^(?:Normalize|Norm_X|Scale_X)$/i.test(part.name)) {
      const boundOut = resolveOutAccess(part, 'out');
      if (boundOut) {
        emitBoxStatement(part);
        return boundOut;
      }
      emittedUids.add(part.uid);
      const fnName = /^scale_x$/i.test(part.name) ? 'SCALE_X' : 'NORM_X';
      return `${fnName}(MIN := ${resolveDataOperand(part, 'min')}, VALUE := ${resolveDataOperand(part, 'value')}, MAX := ${resolveDataOperand(part, 'max')})`;
    }
    if (part.name === 'Convert') {
      const boundOut = resolveOutAccess(part, 'out');
      if (boundOut) {
        emitBoxStatement(part);
        return boundOut;
      }
      emittedUids.add(part.uid);
      return `CONVERT(IN := ${resolveDataOperand(part, 'in')})`;
    }
    return foldBoolExpr(uid, pin, visiting);
  }

  function foldBoolExpr(uid, pin, visiting) {
    if (visiting.has(uid)) return `/* cycle UId=${uid} */`;
    const part = partsByUid.get(uid);
    if (!part) return '?';
    visiting.add(uid);
    foldedUids.add(uid);

    const buildInChain = (inCond, pinNames = ['in']) => {
      if (hasPr(part, ...pinNames)) return inCond;
      const inLinks = getPinLinks(part, ...pinNames);
      if (inLinks.length === 0) return inCond;
      const upstream = inLinks
        .filter((l) => !l.isAccess)
        .map((l) => foldBoolExpr(l.uid, l.pin, new Set(visiting)));
      if (upstream.length === 0) return inCond;
      const prefix = upstream.length === 1 ? upstream[0] : `(${upstream.join(' OR ')})`;
      return inCond ? `(${prefix} AND ${inCond})` : prefix;
    };

    const op = part.name;
    if (op === 'Contact') {
      const operand = resolveDataOperand(part, 'operand');
      const cond = part.negatedPins.has('operand') ? `NOT ${operand}` : operand;
      return buildInChain(cond);
    }
    if (op === 'PContact' || op === 'NContact') {
      const operand = resolveDataOperand(part, 'operand');
      const edge = op === 'PContact' ? 'R_EDGE' : 'F_EDGE';
      return buildInChain(`${edge}(${operand})`);
    }
    if (op === 'PBox' || op === 'NBox' || op === 'PTrig' || op === 'NTrig' || op === 'P_Trig' || op === 'N_Trig') {
      const mem = resolveDataOperand(part, 'bit', 'operand');
      if (mem !== '?') symbolsWritten.add(mem);
      const edge = op.startsWith('P') ? 'R_EDGE' : 'F_EDGE';
      return buildInChain(`${edge}(mem := ${mem})`);
    }
    if (op === 'O') {
      const terms = [];
      for (const [pinName, links] of part.inputs.entries()) {
        if (/^in\d+$/i.test(pinName)) {
          for (const l of links) {
            if (!l.isAccess) terms.push(foldBoolExpr(l.uid, l.pin, new Set(visiting)));
          }
        }
      }
      return terms.length ? `(${terms.join(' OR ')})` : 'FALSE';
    }
    if (op === 'A' || op === 'X') {
      const terms = [];
      for (const [pinName, links] of part.inputs.entries()) {
        if (/^in\d+$/i.test(pinName)) {
          for (const l of links) {
            if (!l.isAccess) terms.push(foldBoolExpr(l.uid, l.pin, new Set(visiting)));
          }
        }
      }
      const joinOp = op === 'X' ? ' XOR ' : ' AND ';
      return terms.length ? `(${terms.join(joinOp)})` : 'TRUE';
    }
    if (op === 'Not') {
      const inner = resolveDataOperand(part, 'in');
      return `NOT (${inner})`;
    }
    if (CMP_MAP[op]) {
      const in1 = resolveDataOperand(part, 'in1');
      const in2 = resolveDataOperand(part, 'in2');
      return buildInChain(`(${in1} ${CMP_MAP[op]} ${in2})`, ['pre', 'in']);
    }
    if (TIMER_OPS.has(op)) {
      emitTimerBox(part);
      const inst = part.instance || `${op}_UId${part.uid}`;
      return `${inst}.${String(pin || 'q').toUpperCase()}`;
    }
    if (COUNTER_OPS.has(op)) {
      emitCounterBox(part);
      const inst = part.instance || `${op}_UId${part.uid}`;
      const pName = String(pin || 'q').toUpperCase();
      return `${inst}.${pName === 'OUT' ? 'Q' : pName}`;
    }
    if (part.kind === 'Call' || op === 'Move' || MATH_MAP[op] || op === 'Convert' || /^(?:Normalize|Norm_X|Scale_X)$/i.test(op)) {
      emitBoxStatement(part);
      return buildInChain('', ['en']);
    }
    if (op.toUpperCase() === 'SR' || op.toUpperCase() === 'RS') {
      return emitFlipFlopStatement(part);
    }

    unfoldedParts.push({ uid: part.uid, name: part.name, reason: `unsupported_expr_part:${part.name}` });
    return `${op}(/* UId=${part.uid} */)`;
  }

  function emitFlipFlopStatement(part) {
    const opUpper = String(part.name || '').toUpperCase();
    const opLinks = getPinLinks(part, 'operand');
    const target = opLinks[0] ? accessesByUid.get(opLinks[0].uid) || '?' : '?';
    if (emittedUids.has(part.uid)) return target;
    foldedUids.add(part.uid);
    emittedUids.add(part.uid);
    if (target !== '?') symbolsWritten.add(target);
    if (opUpper === 'SR') {
      const sCond = resolveBoolPin(part, 's') || 'FALSE';
      const r1Cond = resolveBoolPin(part, 'r1') || 'FALSE';
      statements.push(`IF ${sCond} THEN ${target} := TRUE; END_IF; IF ${r1Cond} THEN ${target} := FALSE; END_IF; (* SR UId=${part.uid} *)`);
    } else {
      const rCond = resolveBoolPin(part, 'r') || 'FALSE';
      const s1Cond = resolveBoolPin(part, 's1') || 'FALSE';
      statements.push(`IF ${rCond} THEN ${target} := FALSE; END_IF; IF ${s1Cond} THEN ${target} := TRUE; END_IF; (* RS UId=${part.uid} *)`);
    }
    coilWrites.push({ target, kind: opUpper, uid: part.uid, network: unitIdx + 1 });
    return target;
  }

  for (const part of partOrder) {
    if (part.kind === 'Call') {
      emitBoxStatement(part);
      continue;
    }
    const op = part.name;
    if (op === 'Coil' || op === 'ICoil' || op === 'SCoil' || op === 'RCoil') {
      foldedUids.add(part.uid);
      emittedUids.add(part.uid);
      const opLinks = getPinLinks(part, 'operand');
      const target = opLinks[0] ? accessesByUid.get(opLinks[0].uid) || '?' : '?';
      if (target !== '?') symbolsWritten.add(target);
      const inLinks = getPinLinks(part, 'in');
      let rhs = hasPr(part, 'in')
        ? 'TRUE'
        : inLinks.length === 1
          ? foldBoolExpr(inLinks[0].uid, inLinks[0].pin, new Set())
          : inLinks.length > 1
            ? `(${inLinks.map((l) => foldBoolExpr(l.uid, l.pin, new Set())).join(' OR ')})`
            : 'FALSE';
      if (part.negatedPins.has('operand') || op === 'ICoil') rhs = `NOT (${rhs})`;
      coilWrites.push({ target, kind: op, uid: part.uid, network: unitIdx + 1 });
      if (op === 'Coil' || op === 'ICoil') {
        statements.push(`${target} := ${rhs}; (* UId=${part.uid} *)`);
      } else if (op === 'SCoil') {
        statements.push(`IF ${rhs} THEN ${target} := TRUE; END_IF; (* S UId=${part.uid} *)`);
      } else {
        statements.push(`IF ${rhs} THEN ${target} := FALSE; END_IF; (* R UId=${part.uid} *)`);
      }
    } else if (op.toUpperCase() === 'SR' || op.toUpperCase() === 'RS') {
      emitFlipFlopStatement(part);
    } else if (
      op === 'Move' ||
      MATH_MAP[op] ||
      op === 'Convert' ||
      /^(?:Normalize|Norm_X|Scale_X)$/i.test(op) ||
      TIMER_OPS.has(op) ||
      COUNTER_OPS.has(op)
    ) {
      // Only emit at top-level if NOT solely chained as an intermediate data expression
      const hasIdentOutput = [...part.outputs.values()].some((arr) => arr && arr.length > 0);
      const isPureDataChain =
        (MATH_MAP[op] || op === 'Convert' || /^(?:Normalize|Norm_X|Scale_X)$/i.test(op)) &&
        !hasIdentOutput &&
        part.downstream.has('out');
      if (!isPureDataChain) {
        emitBoxStatement(part);
      }
    }
  }

  for (const part of partOrder) {
    if (!foldedUids.has(part.uid)) {
      unfoldedParts.push({ uid: part.uid, name: part.name, reason: `unfolded_part:${part.name}` });
    }
  }

  const lines = [netHeader];
  if (netComment) lines.push(`// ${netComment}`);
  if (statements.length) lines.push(...statements);
  if (unfoldedParts.length) {
    lines.push(`(* WARNING: 未完全折叠元件: ${unfoldedParts.map((u) => `${u.name}#${u.uid}`).join(', ')} *)`);
  }

  return {
    network: unitIdx + 1,
    title: netTitle,
    ...(netComment ? { comment: netComment } : {}),
    kind: 'FlgNet',
    pseudoScl: lines.join('\n'),
    unfoldedParts,
    symbolsRead: [...symbolsRead],
    symbolsWritten: [...symbolsWritten],
    calls,
    coilWrites,
  };
}

function decodeSimaticMl(args = {}) {
  let raw = args.content;
  if (!raw && typeof args.file_path === 'string' && args.file_path.trim()) {
    raw = fs.readFileSync(args.file_path, 'utf8');
  }
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'decode_xml 需要传入 SimaticML XML content 或 file_path。' };
  }
  const xml = raw.replace(/^\uFEFF/, '');
  const blockTypeM = xml.match(/<SW\.Blocks\.(FB|FC|OB|GlobalDB|InstanceDB)\b/i);
  const nameM = xml.match(/<AttributeList>[\s\S]*?<Name>([^<]+)<\/Name>/i);
  const langM = xml.match(/<ProgrammingLanguage>([^<]+)<\/ProgrammingLanguage>/i);
  const layoutM = xml.match(/<MemoryLayout>([^<]+)<\/MemoryLayout>/i);
  const blockTitle = extractMultilingualTextValue(xml, 'Title');
  const blockComment = extractMultilingualTextValue(xml, 'Comment');

  const units = [...xml.matchAll(/<SW\.Blocks\.CompileUnit\b[\s\S]*?<\/SW\.Blocks\.CompileUnit>/gi)];
  const networks = units.map((m, idx) => decodeFlgNetUnit(m[0], idx));
  const unfoldedParts = [];
  const allRead = new Set();
  const allWritten = new Set();
  const allCalls = [];
  for (const n of networks) {
    for (const u of n.unfoldedParts) unfoldedParts.push({ network: n.network, ...u });
    for (const s of n.symbolsRead) allRead.add(s);
    for (const s of n.symbolsWritten) allWritten.add(s);
    for (const c of n.calls || []) allCalls.push({ network: n.network, ...c });
  }

  return {
    ok: true,
    action: 'decode_xml',
    blockName: nameM ? nameM[1].trim() : 'Unknown',
    blockKind: blockTypeM ? blockTypeM[1] : 'Unknown',
    programmingLanguage: langM ? langM[1].trim() : 'Unknown',
    memoryLayout: layoutM ? layoutM[1].trim() : 'Unknown',
    ...(blockTitle ? { blockTitle } : {}),
    ...(blockComment ? { blockComment } : {}),
    networkCount: networks.length,
    pseudoScl: networks.map((n) => n.pseudoScl).join('\n\n'),
    networks,
    symbolsRead: [...allRead],
    symbolsWritten: [...allWritten],
    calls: allCalls,
    unfoldedParts,
    warnings: unfoldedParts.length
      ? [`存在 ${unfoldedParts.length} 个未完全折叠的 FlgNet 元件，请人工核对原 XML（不静默丢弃）。`]
      : [],
  };
}

/* ------------------------------------------------------------------ */
/* 5. S7-1200 / S7-1500 离线 CPU 选型 (cpu_select)                     */
/* ------------------------------------------------------------------ */

const CPU_CATALOG = [
  {
    model: 'CPU 1211C DC/DC/DC',
    family: 'S7-1200',
    mlfb: '6ES7 211-1AE40-0XB0',
    fw: '4.6',
    workMemKb: 75,
    pnPorts: 1,
    safety: false,
    motionAxes: 0,
    redundancy: 'none',
    compact: true,
    webApi: false,
    maxIo: 60,
  },
  {
    model: 'CPU 1214C DC/DC/DC',
    family: 'S7-1200',
    mlfb: '6ES7 214-1AG40-0XB0',
    fw: '4.6',
    workMemKb: 150,
    pnPorts: 1,
    safety: false,
    motionAxes: 4,
    redundancy: 'none',
    compact: true,
    webApi: false,
    maxIo: 280,
  },
  {
    model: 'CPU 1214FC DC/DC/DC',
    family: 'S7-1200',
    mlfb: '6ES7 214-1AF40-0XB0',
    fw: '4.6',
    workMemKb: 175,
    pnPorts: 1,
    safety: true,
    motionAxes: 4,
    redundancy: 'none',
    compact: true,
    webApi: false,
    maxIo: 280,
  },
  {
    model: 'CPU 1215C DC/DC/DC',
    family: 'S7-1200',
    mlfb: '6ES7 215-1AG40-0XB0',
    fw: '4.6',
    workMemKb: 200,
    pnPorts: 2,
    safety: false,
    motionAxes: 4,
    redundancy: 'none',
    compact: true,
    webApi: false,
    maxIo: 400,
  },
  {
    model: 'CPU 1511-1 PN',
    family: 'S7-1500',
    mlfb: '6ES7 511-1AL03-0AB0',
    fw: '3.1',
    workMemKb: 300,
    pnPorts: 1,
    safety: false,
    motionAxes: 6,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 1024,
  },
  {
    model: 'CPU 1511F-1 PN',
    family: 'S7-1500',
    mlfb: '6ES7 511-1FL03-0AB0',
    fw: '3.1',
    workMemKb: 450,
    pnPorts: 1,
    safety: true,
    motionAxes: 6,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 1024,
  },
  {
    model: 'CPU 1511T-1 PN',
    family: 'S7-1500',
    mlfb: '6ES7 511-1TL03-0AB0',
    fw: '3.1',
    workMemKb: 450,
    pnPorts: 1,
    safety: false,
    motionAxes: 12,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 1024,
  },
  {
    model: 'CPU 1513-1 PN',
    family: 'S7-1500',
    mlfb: '6ES7 513-1AM03-0AB0',
    fw: '3.1',
    workMemKb: 600,
    pnPorts: 1,
    safety: false,
    motionAxes: 12,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 2048,
  },
  {
    model: 'CPU 1513F-1 PN',
    family: 'S7-1500',
    mlfb: '6ES7 513-1FM03-0AB0',
    fw: '3.1',
    workMemKb: 900,
    pnPorts: 1,
    safety: true,
    motionAxes: 12,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 2048,
  },
  {
    model: 'CPU 1515-2 PN',
    family: 'S7-1500',
    mlfb: '6ES7 515-2AN03-0AB0',
    fw: '3.1',
    workMemKb: 1000,
    pnPorts: 2,
    safety: false,
    motionAxes: 20,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 4096,
  },
  {
    model: 'CPU 1515F-2 PN',
    family: 'S7-1500',
    mlfb: '6ES7 515-2FN03-0AB0',
    fw: '3.1',
    workMemKb: 1500,
    pnPorts: 2,
    safety: true,
    motionAxes: 20,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 4096,
  },
  {
    model: 'CPU 1515T-2 PN',
    family: 'S7-1500',
    mlfb: '6ES7 515-2TN03-0AB0',
    fw: '3.1',
    workMemKb: 1500,
    pnPorts: 2,
    safety: false,
    motionAxes: 40,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 4096,
  },
  {
    model: 'CPU 1516-3 PN/DP',
    family: 'S7-1500',
    mlfb: '6ES7 516-3AP03-0AB0',
    fw: '3.1',
    workMemKb: 2000,
    pnPorts: 2,
    safety: false,
    motionAxes: 32,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 8192,
  },
  {
    model: 'CPU 1517TF-3 PN/DP',
    family: 'S7-1500',
    mlfb: '6ES7 517-3UP00-0AB0',
    fw: '3.1',
    workMemKb: 3000,
    pnPorts: 2,
    safety: true,
    motionAxes: 96,
    redundancy: 'none',
    compact: false,
    webApi: true,
    maxIo: 16384,
  },
  {
    model: 'CPU 1515R-2 PN',
    family: 'S7-1500R/H',
    mlfb: '6ES7 515-2RM00-0AB0',
    fw: '3.1',
    workMemKb: 1000,
    pnPorts: 2,
    safety: false,
    motionAxes: 0,
    redundancy: 'R',
    compact: false,
    webApi: false,
    maxIo: 4096,
  },
  {
    model: 'CPU 1517H-3 PN',
    family: 'S7-1500R/H',
    mlfb: '6ES7 517-3HP00-0AB0',
    fw: '3.1',
    workMemKb: 2000,
    pnPorts: 2,
    safety: false,
    motionAxes: 0,
    redundancy: 'H',
    compact: false,
    webApi: false,
    maxIo: 8192,
  },
];

function selectSiemensCpu(args = {}) {
  const ioCount = Number.isFinite(Number(args.io_count)) ? Number(args.io_count) : 64;
  const needSafety = args.safety === true;
  const motionAxes = Number.isFinite(Number(args.motion_axes)) ? Number(args.motion_axes) : 0;
  const redundancy = String(args.redundancy || 'none').toUpperCase();
  const minPnPorts = Number.isFinite(Number(args.pn_ports)) ? Number(args.pn_ports) : 1;
  const minMemKb = Number.isFinite(Number(args.memory_kb)) ? Number(args.memory_kb) : 0;
  const needWebApi = args.web_api === true;
  const preferCompact = args.compact === true;

  let candidates = CPU_CATALOG.filter((c) => {
    if (redundancy === 'R' || redundancy === 'H') return c.redundancy === redundancy;
    if (c.redundancy !== 'none') return false;
    if (needSafety && !c.safety) return false;
    if (c.maxIo < ioCount) return false;
    if (c.motionAxes < motionAxes) return false;
    if (c.pnPorts < minPnPorts) return false;
    if (c.workMemKb < minMemKb) return false;
    if (needWebApi && !c.webApi) return false;
    return true;
  });

  if (candidates.length === 0) {
    return {
      ok: false,
      action: 'cpu_select',
      error: '无完全满足全部约束的预设 CPU（例如同时要求 R/H 冗余与 F-Safety/高轴运动控制），请放宽或拆分需求。',
    };
  }

  candidates.sort((a, b) => {
    if (preferCompact && a.compact !== b.compact) return a.compact ? -1 : 1;
    if (a.safety !== b.safety) return a.safety === needSafety ? -1 : 1;
    if (a.workMemKb !== b.workMemKb) return a.workMemKb - b.workMemKb;
    return a.maxIo - b.maxIo;
  });

  const enrich = (c) => ({
    ...c,
    typeIdentifier: `OrderNumber:${c.mlfb}/V${c.fw}`,
  });

  const primary = enrich(candidates[0]);
  return {
    ok: true,
    action: 'cpu_select',
    recommended: primary,
    alternatives: candidates.slice(1, 4).map(enrich),
    rationale: `基于 I/O=${ioCount}, 安全=${needSafety}, 运动轴=${motionAxes}, 冗余=${redundancy}, 网口>=${minPnPorts}, WebAPI=${needWebApi} 匹配。`,
    verification_required:
      '此表为离线参考目录；调用 AddDeviceWithFallback 建站前，务必通过 SearchHardwareCatalog 在本机 TIA 目录确认确切 MLFB 与固件版本（例如 V20 CPU 常见 V3.1/V4.0）。',
  };
}

/* ------------------------------------------------------------------ */
/* 6. 工程 Spec 离线确定性校验 (validate_spec)                          */
/* ------------------------------------------------------------------ */

const ORDER_NUMBER_RE = /^OrderNumber:[0-9A-Za-z -]+\/V\d+(?:\.\d+)*$/;
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function validateProjectSpec(args = {}) {
  let spec = args.spec;
  if (!spec && typeof args.spec_path === 'string' && args.spec_path.trim()) {
    spec = JSON.parse(fs.readFileSync(args.spec_path, 'utf8').replace(/^\uFEFF/, ''));
  }
  if (!spec && typeof args.content === 'string' && args.content.trim()) {
    spec = JSON.parse(args.content.replace(/^\uFEFF/, ''));
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return { ok: false, action: 'validate_spec', valid: false, error: 'validate_spec 需要传入对象格式的 spec / spec_path / content。' };
  }

  const violations = [];
  const addViolation = (rule, severity, pathKey, message) => {
    violations.push({ rule, severity, path: pathKey, message });
  };

  if (!spec.projectName || typeof spec.projectName !== 'string' || !spec.projectName.trim()) {
    addViolation('PROJECT_NAME_REQUIRED', 'error', 'projectName', '缺少非空 projectName。');
  }

  const devices = Array.isArray(spec.devices) ? spec.devices : spec.plc ? [spec.plc] : [];
  if (devices.length === 0) {
    addViolation('DEVICES_REQUIRED', 'error', 'devices', '至少需要定义一个设备或 PLC。');
  }

  const seenDeviceNames = new Set();
  const seenIps = new Map();
  const subnets = new Set();
  let hasSafetyDevice = false;
  let has1200Family = false;

  devices.forEach((dev, i) => {
    if (!dev || typeof dev !== 'object') {
      addViolation('INVALID_DEVICE', 'error', `devices[${i}]`, '设备条目必须是对象。');
      return;
    }
    const name = String(dev.name || dev.deviceName || '').trim();
    if (!name) {
      addViolation('UNIQUE_NAMES', 'error', `devices[${i}].name`, '设备缺少 name。');
    } else if (seenDeviceNames.has(name.toLowerCase())) {
      addViolation('UNIQUE_NAMES', 'error', `devices[${i}].name`, `设备名 "${name}" 重复。`);
    } else {
      seenDeviceNames.add(name.toLowerCase());
    }

    const typeId = dev.typeIdentifier || dev.mlfb;
    if (!typeId || !ORDER_NUMBER_RE.test(String(typeId))) {
      addViolation(
        'ORDER_NUMBER_FORMAT',
        'error',
        `devices[${i}].typeIdentifier`,
        `typeIdentifier "${typeId || ''}" 不符合 OrderNumber:<MLFB>/V<fw> 格式。`
      );
    } else if (/6ES7\s*21\d|\b12\d\d[FC]?C\b/i.test(String(typeId)) || /1200/i.test(String(dev.family || ''))) {
      has1200Family = true;
    }

    if (/1[25]\d\d[F]|F-CPU|TF-/i.test(String(typeId || '') + ' ' + String(dev.model || ''))) {
      hasSafetyDevice = true;
    }

    if (dev.ipAddress) {
      const ip = String(dev.ipAddress).trim();
      if (!IPV4_RE.test(ip)) {
        addViolation('IPV4_FORMAT', 'error', `devices[${i}].ipAddress`, `非法 IPv4 地址 "${ip}"。`);
      } else {
        if (seenIps.has(ip)) {
          addViolation('UNIQUE_IPS', 'error', `devices[${i}].ipAddress`, `IP 地址 ${ip} 与设备 ${seenIps.get(ip)} 冲突。`);
        } else {
          seenIps.set(ip, name || `devices[${i}]`);
        }
        subnets.add(ip.split('.').slice(0, 3).join('.'));
      }
    }
  });

  if (subnets.size > 1 && !spec.allowMultiSubnet) {
    addViolation(
      'SUBNET_CONSISTENCY',
      'warning',
      'devices[*].ipAddress',
      `检测到跨子网 IP（${[...subnets].join(', ')}），若需同一 PROFINET 子网请统一前 24 位网段（或显式设 allowMultiSubnet: true）。`
    );
  }

  const blocks = Array.isArray(spec.blocks) ? spec.blocks : [];
  const seenBlocks = new Set();
  blocks.forEach((b, i) => {
    if (!b || typeof b !== 'object') return;
    const bName = String(b.name || '').trim();
    if (!bName) {
      addViolation('BLOCK_NAME_FORMAT', 'error', `blocks[${i}].name`, '块缺少 name。');
    } else if (seenBlocks.has(bName.toLowerCase())) {
      addViolation('UNIQUE_NAMES', 'error', `blocks[${i}].name`, `块名 "${bName}" 重复。`);
    } else {
      seenBlocks.add(bName.toLowerCase());
    }

    const lang = String(b.language || '').trim().toUpperCase();
    if (has1200Family && lang === 'STL') {
      addViolation('LANGUAGE_BY_FAMILY', 'error', `blocks[${i}].language`, `S7-1200 不支持 STL 语言（块 "${bName}"）。`);
    }
    if (/^F_(?:LAD|FBD|DB)$/.test(lang)) {
      hasSafetyDevice = true;
    }
  });

  if (hasSafetyDevice) {
    addViolation(
      'G5_SAFETY_HUMAN_GATE',
      'info',
      'safety',
      'G5 功能安全门控：检测到 F-CPU 或 F-Safety 块，禁止 AI 自主生成/下载安全程序，必须由持证安全工程师人工审查与确认。'
    );
  }

  const errorCount = violations.filter((v) => v.severity === 'error').length;
  return {
    ok: true,
    action: 'validate_spec',
    valid: errorCount === 0,
    errorCount,
    warningCount: violations.filter((v) => v.severity === 'warning').length,
    violations,
  };
}

function previewLadCode(args = {}) {
  let input = args.spec !== undefined ? args.spec : args.content;
  if (!input && args.file_path) {
    input = fs.readFileSync(args.file_path, 'utf8').replace(/^\uFEFF/, '');
  }
  if (!input) {
    return { ok: false, error: 'preview_lad 需要提供 content（.s7dcl 或 lad-spec JSON）、file_path 或 spec。' };
  }
  const preview = renderLadAsciiPreview(input);
  return { ok: true, action: 'preview_lad', ...preview };
}

function planStationFromIo(args = {}) {
  let processSpec = args.process_spec;
  if (typeof processSpec === 'string' && processSpec.trim()) {
    processSpec = JSON.parse(processSpec.replace(/^\uFEFF/, ''));
  }
  if (!processSpec && typeof args.process_path === 'string' && args.process_path.trim()) {
    processSpec = JSON.parse(fs.readFileSync(args.process_path, 'utf8').replace(/^\uFEFF/, ''));
  }

  if (typeof args.out_dir === 'string' && args.out_dir.trim()) {
    const pathCheck = validateSafeOutputPath(args.out_dir);
    if (!pathCheck.ok) {
      return {
        ok: false,
        unsafe_path: true,
        error: `out_dir 不安全：${pathCheck.reason || pathCheck.error || '系统敏感目录禁止写入'}`,
      };
    }
  }

  const blueprint = generateStationPlan(args, processSpec || {}, {
    strictSafetyPolarity: args.strict_safety_polarity !== false,
    maxIoByte: args.max_io_byte,
    maxMemoryByte: args.max_memory_byte,
  });
  if (!blueprint.ok) {
    return blueprint;
  }

  const dbAlarmsObj = blueprint.globalDbs.find((d) => d.name === 'DB_HMI_Alarms');
  const dbLayoutRes = dbAlarmsObj ? computeDbLayout({ content: dbAlarmsObj.scl, dbNumber: 100 }) : null;
  blueprint.hmiAlarms = buildHmiAlarmTable(blueprint.equipment, dbLayoutRes);
  blueprint.dbHmiAlarmsLayout = dbLayoutRes;

  const auditFiles = [
    ...blueprint.globalDbs.map((d) => ({ path: `${d.name}.scl`, content: d.scl })),
    ...blueprint.goldenScls.map((b) => ({ path: `${b.name}.scl`, content: b.scl })),
    ...blueprint.instanceDbs.map((b) => ({ path: `${b.name}.scl`, content: b.scl })),
    ...blueprint.stationFcs.map((b) => ({ path: `${b.name}.scl`, content: b.scl })),
    ...blueprint.ladBlocks.map((b) => ({ path: `${b.name}.s7dcl`, content: b.s7dcl })),
  ];
  const staticAudit = auditPlcCode({ files: auditFiles });
  const specValidation = validateProjectSpec({ spec: blueprint.projectSpec });
  const cpuRecommendation = selectSiemensCpu({
    io_count: Math.max(32, blueprint.validation.summary.total || 48),
    web_api: true,
  });

  if (!staticAudit.ok || !staticAudit.qualityPassed || !specValidation.valid) {
    return {
      ok: false,
      action: 'plan_station',
      error: '生成的整站工程未通过离线静态审计或规格校验，已拦截输出。',
      staticAudit,
      specValidation,
    };
  }

  let writtenArtifacts = null;
  if (typeof args.out_dir === 'string' && args.out_dir.trim()) {
    writtenArtifacts = writeStationArtifacts(blueprint, args.out_dir);
  }

  const out = {
    ok: true,
    action: 'plan_station',
    stationName: blueprint.process.stationName,
    validation: blueprint.validation,
    cpuRecommendation: cpuRecommendation.ok ? cpuRecommendation.recommended : null,
    specValidation,
    staticAudit: staticAudit.summary,
    hmiAlarms: blueprint.hmiAlarms,
    dbHmiAlarmsLayout: dbLayoutRes,
    writtenArtifacts,
    artifactsSummary: {
      hardwareModules: (blueprint.hardwareModules || []).length,
      tagTables: blueprint.tagTables.map((t) => ({ tableName: t.tableName, count: t.tags.length })),
      udts: blueprint.goldenUdts.map((u) => u.name),
      globalDbs: blueprint.globalDbs.map((d) => d.name),
      goldenBlocks: blueprint.goldenScls.map((b) => b.name),
      ladBlocks: blueprint.ladBlocks.map((b) => ({ name: b.name, kind: b.kind, networks: b.spec.networks.length })),
      instanceDbs: blueprint.instanceDbs.map((d) => d.name),
      stationFcs: blueprint.stationFcs.map((f) => f.name),
      verifyCases: blueprint.verifyHarness.totalCases,
    },
  };
  if (args.compact !== true) {
    out.blueprint = blueprint;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* MCP 工具处理器：d_analyze                                           */
/* ------------------------------------------------------------------ */

function redteamAuditProject(args = {}) {
  const { items, skipped } = collectAnalyzeFiles(args);
  if (items.length === 0) {
    return {
      ok: false,
      action: 'redteam_audit',
      error: 'redteam_audit 未找到可体检的文件或目录（请传 dir / file_path / files / content）。',
      skipped,
    };
  }

  const auditRes = auditPlcCode({ items, files: items, rules: args.rules });
  const impactRes = analyzeReferencesAndImpact({ files: items, target: args.target });

  const findings = [...((auditRes && auditRes.findings) || [])];
  const blockCatalog = [];
  const decodedBlocks = [];

  for (const item of items) {
    const raw = String(item.content || '').replace(/^\uFEFF/, '');
    const fmt = detectFormat(item);
    const blockName = extractBlockHeaderName(raw, fmt, item.path);

    if (fmt === 'xml') {
      const dec = decodeSimaticMl({ content: raw, file_path: item.path });
      const isKnowHow = /<IsKnowHowProtected>\s*true\s*<\/IsKnowHowProtected>/i.test(raw);
      const isStdDb =
        /GlobalDB/i.test(dec.blockKind || '') && /<MemoryLayout>\s*Standard\s*<\/MemoryLayout>/i.test(raw);

      if (isKnowHow) {
        findings.push({
          rule: 'know-how-protected',
          severity: 'info',
          file: item.path,
          block: blockName,
          line: 1,
          symbol: blockName,
          message: `块 "${blockName}" 启用了 Know-How 专有技术保护，无法直接在线重构或无密码覆写。`,
        });
      }
      if (isStdDb) {
        findings.push({
          rule: 'standard-access-db',
          severity: 'info',
          file: item.path,
          block: blockName,
          line: 1,
          symbol: blockName,
          message: `全局数据块 "${blockName}" 采用非优化标准访问（Standard），改成员顺序将影响绝对偏移（建议配合 db_layout 核对 HMI/通信绑定）。`,
        });
      }
      if (dec.ok && dec.unfoldedParts && dec.unfoldedParts.length > 0) {
        findings.push({
          rule: 'xml-unfolded-parts',
          severity: 'warning',
          file: item.path,
          block: blockName,
          line: 1,
          symbol: dec.unfoldedParts.map((u) => `${u.name}#${u.uid}`).join(', '),
          message: `块 "${blockName}" 存在 ${dec.unfoldedParts.length} 个未完全折叠的 FlgNet 元件，须人工核对原 XML。`,
        });
      }

      // Check double-coil or Coil + SCoil/RCoil conflict inside XML networks
      if (dec.ok && Array.isArray(dec.networks)) {
        const writeMap = new Map();
        for (const net of dec.networks) {
          for (const cw of net.coilWrites || []) {
            if (!cw.target || cw.target === '?') continue;
            if (!writeMap.has(cw.target)) writeMap.set(cw.target, []);
            writeMap.get(cw.target).push(cw);
          }
        }
        for (const [sym, hits] of writeMap.entries()) {
          const plainCoils = hits.filter((h) => h.kind === 'Coil' || h.kind === 'ICoil');
          const srCoils = hits.filter((h) => h.kind === 'SCoil' || h.kind === 'RCoil');
          if (plainCoils.length > 1 || (plainCoils.length >= 1 && srCoils.length >= 1)) {
            findings.push({
              rule: 'xml-double-coil',
              severity: 'warning',
              file: item.path,
              block: blockName,
              line: 1,
              symbol: sym,
              message: `LAD 块 "${blockName}" 中符号 ${sym} 存在双线圈/混用 Coil 与 S/R 线圈覆盖风险（网络 ${hits.map((h) => `NW${h.network}:${h.kind}#${h.uid}`).join(', ')}）。`,
            });
          }
        }
      }

      const graphNode = (impactRes.callGraph && impactRes.callGraph[blockName]) || { calls: [], calledBy: [] };
      blockCatalog.push({
        block: blockName,
        format: 'xml',
        kind: dec.blockKind || 'Unknown',
        language: dec.programmingLanguage || 'Unknown',
        memoryLayout: dec.memoryLayout || 'Unknown',
        networkCount: dec.networkCount || 0,
        calls: graphNode.calls,
        calledBy: graphNode.calledBy,
        file: item.path,
      });
      if (args.include_decoded !== false) {
        decodedBlocks.push({
          blockName,
          file: item.path,
          kind: dec.blockKind,
          programmingLanguage: dec.programmingLanguage,
          networkCount: dec.networkCount,
          pseudoScl: dec.pseudoScl,
          unfoldedParts: dec.unfoldedParts,
        });
      }
    } else {
      const kindM = raw.match(/^\s*(ORGANIZATION_BLOCK|FUNCTION_BLOCK|FUNCTION|DATA_BLOCK|TYPE)\b/im);
      const kind = kindM ? kindM[1].toUpperCase() : fmt.toUpperCase();
      if (kind === 'DATA_BLOCK' && /S7_Optimized_Access\s*:=\s*'FALSE'/i.test(raw)) {
        findings.push({
          rule: 'standard-access-db',
          severity: 'info',
          file: item.path,
          block: blockName,
          line: 1,
          symbol: blockName,
          message: `全局 DB "${blockName}" 关闭了优化块访问，改动结构需同步核对绝对偏移。`,
        });
      }
      const graphNode = (impactRes.callGraph && impactRes.callGraph[blockName]) || { calls: [], calledBy: [] };
      blockCatalog.push({
        block: blockName,
        format: fmt,
        kind,
        language: fmt === 's7dcl' ? 'LAD' : 'SCL',
        memoryLayout: /S7_Optimized_Access\s*:=\s*'FALSE'/i.test(raw) ? 'Standard' : 'Optimized',
        networkCount: null,
        calls: graphNode.calls,
        calledBy: graphNode.calledBy,
        file: item.path,
      });
    }
  }

  // Detect orphan FB/FC blocks (only when multi-block directory/set is scanned)
  if (blockCatalog.length > 1) {
    for (const blk of blockCatalog) {
      const isCallableLogic = /^(?:FB|FC|FUNCTION_BLOCK|FUNCTION)$/i.test(blk.kind || '');
      if (isCallableLogic && (!blk.calledBy || blk.calledBy.length === 0)) {
        findings.push({
          rule: 'orphan-block',
          severity: 'info',
          file: blk.file,
          block: blk.block,
          line: 1,
          symbol: blk.block,
          message: `逻辑块 "${blk.block}" (${blk.kind}) 在扫描目录内未被任何 OB/FB/FC 调用，疑似死代码或未接入主循环。`,
        });
      }
    }
  }

  const sevRank = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9));

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;
  const infoCount = findings.filter((f) => f.severity === 'info').length;
  const riskLevel = errorCount >= 3 ? 'CRITICAL' : errorCount > 0 ? 'HIGH' : warningCount > 0 ? 'MEDIUM' : 'LOW';

  const mdLines = [
    '# 存量 PLC 工程离线红队体检报告',
    '',
    `- **扫描文件数**: ${items.length}（跳过 ${skipped.length}）`,
    `- **识别程序块**: ${blockCatalog.length} 个`,
    `- **综合风险等级**: **${riskLevel}**（Error=${errorCount}, Warning=${warningCount}, Info=${infoCount}）`,
    '',
    '## 1. 程序块结构与调用摘要',
    '',
    '| 块名 | 类型 | 语言 | 内存布局 | 网络数 | 调用下游 | 被调用方 |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const b of blockCatalog) {
    mdLines.push(
      `| ${b.block} | ${b.kind} | ${b.language} | ${b.memoryLayout} | ${b.networkCount ?? '-'} | ${b.calls.join(', ') || '-'} | ${b.calledBy.join(', ') || '-'} |`
    );
  }
  mdLines.push('', '## 2. 符号读写交叉核查', '');
  mdLines.push(`- **只写未读符号**: ${impactRes.writeOnlySymbols.length} 个${impactRes.writeOnlySymbols.length ? `（${impactRes.writeOnlySymbols.slice(0, 8).map((s) => s.symbol).join(', ')}）` : ''}`);
  mdLines.push(`- **只读未写符号**: ${impactRes.readWithoutWriteSymbols.length} 个${impactRes.readWithoutWriteSymbols.length ? `（${impactRes.readWithoutWriteSymbols.slice(0, 8).map((s) => s.symbol).join(', ')}）` : ''}`);
  mdLines.push('', '## 3. 分级隐患与红队审查发现', '');
  if (findings.length === 0) {
    mdLines.push('- 未检出静态安全或结构性隐患。');
  } else {
    for (const f of findings) {
      mdLines.push(`- **[${f.severity.toUpperCase()}] \`${f.rule}\`**（块 \`${f.block}\` 第 ${f.line} 行，符号 \`${f.symbol}\`）：${f.message}`);
    }
  }
  mdLines.push('');

  return {
    ok: true,
    action: 'redteam_audit',
    riskLevel,
    overview: {
      filesScanned: items.length,
      filesSkipped: skipped.length,
      blockCount: blockCatalog.length,
      errors: errorCount,
      warnings: warningCount,
      infos: infoCount,
      writeOnlyCount: impactRes.writeOnlySymbols.length,
      readWithoutWriteCount: impactRes.readWithoutWriteSymbols.length,
    },
    blockCatalog,
    callGraph: impactRes.callGraph,
    writeOnlySymbols: impactRes.writeOnlySymbols,
    readWithoutWriteSymbols: impactRes.readWithoutWriteSymbols,
    targetImpact: impactRes.targetImpact,
    findings,
    decodedBlocks,
    summaryMarkdown: mdLines.join('\n'),
    skipped,
  };
}

async function handleAnalyze(args = {}) {
  const action = String(args.action || '').trim().toLowerCase();
  try {
    let res;
    if (action === 'audit') res = auditPlcCode(args);
    else if (action === 'db_layout') res = computeDbLayout(args);
    else if (action === 'impact') res = analyzeReferencesAndImpact(args);
    else if (action === 'decode_xml') res = decodeSimaticMl(args);
    else if (action === 'redteam_audit') res = redteamAuditProject(args);
    else if (action === 'cpu_select') res = selectSiemensCpu(args);
    else if (action === 'validate_spec') res = validateProjectSpec(args);
    else if (action === 'preview_lad') res = previewLadCode(args);
    else if (action === 'validate_io_excel') res = validateIoExcel(args);
    else if (action === 'plan_station') res = planStationFromIo(args);
    else {
      return fail(
        `d_analyze 不支持的 action "${args.action}"。可选：audit | db_layout | impact | decode_xml | redteam_audit | cpu_select | validate_spec | preview_lad | validate_io_excel | plan_station`
      );
    }
    if (res && res.ok === false) {
      return fail(res.error || `d_analyze(${action}) 未通过`, res);
    }
    return ok(res);
  } catch (e) {
    return fail(`d_analyze(${action || 'unknown'}) 异常：${e.message}`);
  }
}

module.exports = {
  auditPlcCode,
  computeDbLayout,
  analyzeReferencesAndImpact,
  decodeSimaticMl,
  redteamAuditProject,
  selectSiemensCpu,
  validateProjectSpec,
  previewLadCode,
  validateIoExcel,
  planStationFromIo,
  handleAnalyze,
};
