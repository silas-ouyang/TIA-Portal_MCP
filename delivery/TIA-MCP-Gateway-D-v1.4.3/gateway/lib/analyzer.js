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
      const callRe = /<CallInfo\s+Name="([^"]+)"/gi;
      let cm;
      while ((cm = callRe.exec(raw)) !== null) {
        const callee = cm[1].trim();
        const line = lineNumberAt(raw, cm.index);
        calls.push({ caller: blockName, callee, file: item.path, line });
        recordEdge(blockName, callee);
      }
      const globalRe = /<Access\b[^>]*Scope="GlobalVariable"[^>]*>([\s\S]*?)<\/Access>/gi;
      let gm;
      while ((gm = globalRe.exec(raw)) !== null) {
        const comps = [...gm[1].matchAll(/<Component\s+Name="([^"]+)"/gi)].map((x) => x[1]);
        if (comps.length > 0) {
          recordSymbol(comps.join('.'), 'Read', blockName, item.path, lineNumberAt(raw, gm.index));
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

function decodeAccessNode(accessXml) {
  const scopeM = accessXml.match(/\bScope="([^"]+)"/i);
  const scope = scopeM ? scopeM[1] : '';
  const comps = [...accessXml.matchAll(/<Component\b([^>]*)/gi)].map((m) => parseXmlAttrs(m[1]).Name).filter(Boolean);
  if (comps.length > 0) {
    const joined = comps.join('.');
    return scope === 'LocalVariable' ? `#${joined}` : `"${joined}"`;
  }
  const constM = accessXml.match(/<ConstantValue>([^<]+)<\/ConstantValue>/i);
  if (constM) return constM[1].trim();
  const symM = accessXml.match(/<Symbol>[\s\S]*?<\/Symbol>/i);
  if (symM) {
    const innerComps = [...symM[0].matchAll(/<Component\b([^>]*)/gi)].map((m) => parseXmlAttrs(m[1]).Name).filter(Boolean);
    if (innerComps.length > 0) return innerComps.join('.');
  }
  return '<expr>';
}

function decodeFlgNetUnit(unitXml, unitIdx) {
  const titleM =
    unitXml.match(/<AttributeList>[\s\S]*?<Title>[\s\S]*?<Text[^>]*>([^<]*)<\/Text>/i) ||
    unitXml.match(/<MultiLingualText[^>]*CompositionName="Title"[\s\S]*?<Text[^>]*>([^<]*)<\/Text>/i);
  const netTitle = titleM ? titleM[1].trim() : `Network ${unitIdx + 1}`;

  const sclM = unitXml.match(/<StructuredText\b[\s\S]*?<\/StructuredText>/i);
  if (sclM) {
    const tokens = [...sclM[0].matchAll(/<(?:Token|Access|Component|Text)[^>]*Text="([^"]*)"|<Component\s+Name="([^"]+)"/gi)]
      .map((m) => m[1] || m[2] || '')
      .join(' ');
    return {
      network: unitIdx + 1,
      title: netTitle,
      kind: 'SCL',
      pseudoScl: `// Network ${unitIdx + 1}: ${netTitle}\n${tokens.trim() || '(StructuredText)'}`,
      unfoldedParts: [],
      symbolsRead: [],
      symbolsWritten: [],
    };
  }

  const flgM = unitXml.match(/<FlgNet\b[\s\S]*?<\/FlgNet>/i);
  if (!flgM) {
    return {
      network: unitIdx + 1,
      title: netTitle,
      kind: 'empty',
      pseudoScl: `// Network ${unitIdx + 1}: ${netTitle} (empty)`,
      unfoldedParts: [],
      symbolsRead: [],
      symbolsWritten: [],
    };
  }

  const flg = flgM[0];
  const partsByUid = new Map();
  const accessesByUid = new Map();
  const partOrder = [];

  // Parse <Access ...>...</Access>
  const accessRe = /<Access\b([^>]*)>([\s\S]*?)<\/Access>/gi;
  let am;
  while ((am = accessRe.exec(flg)) !== null) {
    const attrs = parseXmlAttrs(am[1]);
    if (attrs.UId) accessesByUid.set(attrs.UId, decodeAccessNode(am[0]));
  }

  // Parse <Part .../> or <Part ...>...</Part>
  const partRe = /<Part\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Part>)/gi;
  let pm;
  while ((pm = partRe.exec(flg)) !== null) {
    const attrs = parseXmlAttrs(pm[1]);
    const inner = pm[2] || '';
    if (!attrs.UId) continue;
    const negatedPins = new Set([...inner.matchAll(/<Negated\b([^>]*)/gi)].map((x) => parseXmlAttrs(x[1]).Name).filter(Boolean));
    const tplTypeM = inner.match(/<TemplateValue\b[^>]*Name="SrcType"[^>]*>([^<]+)<\/TemplateValue>/i);
    const p = {
      uid: attrs.UId,
      name: attrs.Name || 'Unknown',
      negatedPins,
      srcType: tplTypeM ? tplTypeM[1].trim() : null,
      inputs: new Map(), // pinName -> [{ uid, pin }]
      powerrailInputs: new Set(),
    };
    partsByUid.set(attrs.UId, p);
    partOrder.push(p);
  }

  // Parse <Wire ...>...</Wire>
  const wireRe = /<Wire\b([^>]*)>([\s\S]*?)<\/Wire>/gi;
  let wm;
  while ((wm = wireRe.exec(flg)) !== null) {
    const wInner = wm[2];
    const hasPowerrail = /<Powerrail\s*\/>/i.test(wInner);
    const idents = [...wInner.matchAll(/<IdentCon\b([^>]*)/gi)].map((x) => parseXmlAttrs(x[1]));
    const nameCons = [...wInner.matchAll(/<NameCon\b([^>]*)/gi)].map((x) => parseXmlAttrs(x[1]));

    // IdentCon -> NameCon (operand into Part pin)
    if (idents.length > 0 && nameCons.length > 0) {
      for (const nc of nameCons) {
        const part = partsByUid.get(nc.UId);
        if (part && nc.Name) {
          const list = part.inputs.get(nc.Name) || [];
          for (const ic of idents) list.push({ uid: ic.UId, isAccess: true });
          part.inputs.set(nc.Name, list);
        }
      }
      continue;
    }

    if (hasPowerrail) {
      for (const nc of nameCons) {
        const part = partsByUid.get(nc.UId);
        if (part && nc.Name) part.powerrailInputs.add(nc.Name);
      }
      continue;
    }

    // NameCon[0] (source out) -> NameCon[1..n] (target in)
    if (nameCons.length >= 2) {
      const src = nameCons[0];
      for (let i = 1; i < nameCons.length; i++) {
        const dst = nameCons[i];
        const dstPart = partsByUid.get(dst.UId);
        if (dstPart && dst.Name) {
          const list = dstPart.inputs.get(dst.Name) || [];
          list.push({ uid: src.UId, pin: src.Name, isAccess: false });
          dstPart.inputs.set(dst.Name, list);
        }
      }
    }
  }

  const symbolsRead = new Set();
  const symbolsWritten = new Set();
  const unfoldedParts = [];
  const foldedUids = new Set();

  const resolveOperand = (pinList) => {
    if (!pinList || !pinList.length) return '?';
    const first = pinList[0];
    if (first.isAccess) {
      const sym = accessesByUid.get(first.uid) || `#uid_${first.uid}`;
      symbolsRead.add(sym);
      return sym;
    }
    return foldBoolExpr(first.uid, first.pin, new Set());
  };

  function foldBoolExpr(uid, pin, visiting) {
    if (visiting.has(uid)) return `/* cycle UId=${uid} */`;
    const part = partsByUid.get(uid);
    if (!part) return '?';
    visiting.add(uid);
    foldedUids.add(uid);

    const buildInChain = (inCond) => {
      if (part.powerrailInputs.has('in')) return inCond;
      const inLinks = part.inputs.get('in') || [];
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
      const operand = resolveOperand(part.inputs.get('operand'));
      const cond = part.negatedPins.has('operand') ? `NOT ${operand}` : operand;
      return buildInChain(cond);
    }
    if (op === 'PContact' || op === 'NContact') {
      const operand = resolveOperand(part.inputs.get('operand'));
      const edge = op === 'PContact' ? 'R_EDGE' : 'F_EDGE';
      return buildInChain(`${edge}(${operand})`);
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
    if (op === 'Not') {
      const inner = resolveOperand(part.inputs.get('in'));
      return `NOT (${inner})`;
    }
    const cmpMap = { Eq: '=', Ne: '<>', Gt: '>', Ge: '>=', Lt: '<', Le: '<=' };
    if (cmpMap[op]) {
      const in1 = resolveOperand(part.inputs.get('in1'));
      const in2 = resolveOperand(part.inputs.get('in2'));
      return buildInChain(`(${in1} ${cmpMap[op]} ${in2})`);
    }
    if (op === 'TON' || op === 'TOF' || op === 'TP' || op === 'TONR') {
      const pt = resolveOperand(part.inputs.get('PT'));
      const cond = buildInChain('');
      return `${op}(IN := ${cond || 'TRUE'}, PT := ${pt}).Q`;
    }

    unfoldedParts.push({ uid: part.uid, name: part.name, reason: `unsupported_expr_part:${part.name}` });
    return `${op}(/* UId=${part.uid} */)`;
  }

  const statements = [];
  for (const part of partOrder) {
    const op = part.name;
    if (op === 'Coil' || op === 'SCoil' || op === 'RCoil') {
      foldedUids.add(part.uid);
      const target = accessesByUid.get((part.inputs.get('operand') || [{}])[0].uid) || '?';
      if (target !== '?') symbolsWritten.add(target);
      const inLinks = part.inputs.get('in') || [];
      let rhs = part.powerrailInputs.has('in')
        ? 'TRUE'
        : inLinks.length === 1
          ? foldBoolExpr(inLinks[0].uid, inLinks[0].pin, new Set())
          : inLinks.length > 1
            ? `(${inLinks.map((l) => foldBoolExpr(l.uid, l.pin, new Set())).join(' OR ')})`
            : 'FALSE';
      if (part.negatedPins.has('operand')) rhs = `NOT (${rhs})`;
      if (op === 'Coil') {
        statements.push(`${target} := ${rhs}; (* UId=${part.uid} *)`);
      } else if (op === 'SCoil') {
        statements.push(`IF ${rhs} THEN ${target} := TRUE; END_IF; (* S UId=${part.uid} *)`);
      } else {
        statements.push(`IF ${rhs} THEN ${target} := FALSE; END_IF; (* R UId=${part.uid} *)`);
      }
    } else if (op === 'Move') {
      foldedUids.add(part.uid);
      const enLinks = part.inputs.get('en') || [];
      const enCond = part.powerrailInputs.has('en')
        ? null
        : enLinks.length
          ? foldBoolExpr(enLinks[0].uid, enLinks[0].pin, new Set())
          : null;
      const inVal = resolveOperand(part.inputs.get('in'));
      const outSym = accessesByUid.get((part.inputs.get('out1') || [{}])[0].uid) || '?';
      if (outSym !== '?') symbolsWritten.add(outSym);
      if (enCond) {
        statements.push(`IF ${enCond} THEN ${outSym} := ${inVal}; END_IF; (* Move UId=${part.uid} *)`);
      } else {
        statements.push(`${outSym} := ${inVal}; (* Move UId=${part.uid} *)`);
      }
    }
  }

  for (const part of partOrder) {
    if (!foldedUids.has(part.uid)) {
      unfoldedParts.push({ uid: part.uid, name: part.name, reason: `unfolded_part:${part.name}` });
    }
  }

  const lines = [`// Network ${unitIdx + 1}: ${netTitle}`];
  if (statements.length) lines.push(...statements);
  if (unfoldedParts.length) {
    lines.push(`(* WARNING: 未完全折叠元件: ${unfoldedParts.map((u) => `${u.name}#${u.uid}`).join(', ')} *)`);
  }

  return {
    network: unitIdx + 1,
    title: netTitle,
    kind: 'FlgNet',
    pseudoScl: lines.join('\n'),
    unfoldedParts,
    symbolsRead: [...symbolsRead],
    symbolsWritten: [...symbolsWritten],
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

  const units = [...xml.matchAll(/<SW\.Blocks\.CompileUnit\b[\s\S]*?<\/SW\.Blocks\.CompileUnit>/gi)];
  const networks = units.map((m, idx) => decodeFlgNetUnit(m[0], idx));
  const unfoldedParts = [];
  const allRead = new Set();
  const allWritten = new Set();
  for (const n of networks) {
    for (const u of n.unfoldedParts) unfoldedParts.push({ network: n.network, ...u });
    for (const s of n.symbolsRead) allRead.add(s);
    for (const s of n.symbolsWritten) allWritten.add(s);
  }

  return {
    ok: true,
    action: 'decode_xml',
    blockName: nameM ? nameM[1].trim() : 'Unknown',
    blockKind: blockTypeM ? blockTypeM[1] : 'Unknown',
    programmingLanguage: langM ? langM[1].trim() : 'Unknown',
    memoryLayout: layoutM ? layoutM[1].trim() : 'Unknown',
    networkCount: networks.length,
    pseudoScl: networks.map((n) => n.pseudoScl).join('\n\n'),
    networks,
    symbolsRead: [...allRead],
    symbolsWritten: [...allWritten],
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

async function handleAnalyze(args = {}) {
  const action = String(args.action || '').trim().toLowerCase();
  try {
    let res;
    if (action === 'audit') res = auditPlcCode(args);
    else if (action === 'db_layout') res = computeDbLayout(args);
    else if (action === 'impact') res = analyzeReferencesAndImpact(args);
    else if (action === 'decode_xml') res = decodeSimaticMl(args);
    else if (action === 'cpu_select') res = selectSiemensCpu(args);
    else if (action === 'validate_spec') res = validateProjectSpec(args);
    else if (action === 'preview_lad') res = previewLadCode(args);
    else if (action === 'validate_io_excel') res = validateIoExcel(args);
    else if (action === 'plan_station') res = planStationFromIo(args);
    else {
      return fail(
        `d_analyze 不支持的 action "${args.action}"。可选：audit | db_layout | impact | decode_xml | cpu_select | validate_spec | preview_lad | validate_io_excel | plan_station`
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
  selectSiemensCpu,
  validateProjectSpec,
  previewLadCode,
  validateIoExcel,
  planStationFromIo,
  handleAnalyze,
};
