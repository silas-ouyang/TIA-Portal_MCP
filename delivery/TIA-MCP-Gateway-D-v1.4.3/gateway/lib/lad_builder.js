'use strict';
/*
 * gateway/lib/lad_builder.js — LAD 紧凑规格编译器（lad-spec -> .s7dcl）与 .s7dcl 静态防崩溃守卫。
 *
 * 职责：
 *  - validateLadSpec(spec) / renderLadBlock(spec)：将结构化 LAD JSON 转为 TIA SIMATIC SD (.s7dcl)，
 *    同时兼容上游 A 与上游 B（V20/V21），在生成阶段拦截自反馈并联支路与 % 绝对地址。
 *  - validateS7dclSource(content)：对直接传入的 .s7dcl 做 4 项静态守卫，提前拦截会导致
 *    TIA Portal 崩溃（LADSimpleAutoFormatter 空栈 Pop）或静默导入 0 块的写法。
 */

const BLOCK_NAME_RE = /^[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}\p{N}_]+)*$/u;
const IDENT_RE = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const HAS_NON_ASCII_RE = /[^\x00-\x7F]/;

const SECTIONS = {
  input: 'VAR_INPUT',
  output: 'VAR_OUTPUT',
  inout: 'VAR_IN_OUT',
  static: 'VAR',
  temp: 'VAR_TEMP',
  constant: 'VAR CONSTANT',
};

const COMPARE_INSTRUCTIONS = {
  '==': 'EQ_Contact',
  '=': 'EQ_Contact',
  eq: 'EQ_Contact',
  '<>': 'NE_Contact',
  '!=': 'NE_Contact',
  ne: 'NE_Contact',
  '>=': 'GE_Contact',
  ge: 'GE_Contact',
  '<=': 'LE_Contact',
  le: 'LE_Contact',
  '>': 'GT_Contact',
  gt: 'GT_Contact',
  '<': 'LT_Contact',
  lt: 'LT_Contact',
};

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function checkBlockName(value, field) {
  if (typeof value !== 'string' || !value || value.includes('..') || !BLOCK_NAME_RE.test(value)) {
    throw new Error(`${field} 必须是有效的 PLC 块标识符（支持字母/中文/下划线开头及中间单点，禁止空白/引号/括号/..）。`);
  }
  return value;
}

function checkIdent(value, field) {
  if (typeof value !== 'string' || !IDENT_RE.test(value)) {
    throw new Error(`${field} 必须是字母、中文或下划线开头的合法 PLC 标识符。`);
  }
  return value;
}

function checkAtom(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} 必须是非空字符串。`);
  }
  const trimmed = value.trim();
  if (/[\r\n;,{}()]/.test(trimmed)) {
    throw new Error(`${field} 不能包含换行、分号、逗号或括号。`);
  }
  if (trimmed.startsWith('%') || (trimmed.startsWith('"') && trimmed.slice(1).startsWith('%'))) {
    throw new Error(
      `${field} 不能使用绝对地址 ${JSON.stringify(trimmed)}：TIA SIMATIC SD (.s7dcl) 导入只接受 PLC 符号变量。` +
        '请先在 PLC 变量表中定义符号（例如 "启动"），再用符号引用；局部变量请用 #变量名。'
    );
  }
  return trimmed;
}

function checkInstance(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} 必须是非空实例名。`);
  }
  const raw = value.trim();
  if (raw.startsWith('#')) {
    return `#${checkIdent(raw.slice(1), field)}`;
  }
  if (raw.includes('.')) {
    const parts = raw.split('.');
    if (parts.length !== 2) {
      throw new Error(`${field} 仅支持 "实例名"、"#局部实例" 或 "背景DB.实例名" 形式。`);
    }
    return `"${checkIdent(parts[0], field)}".${checkIdent(parts[1], field)}`;
  }
  return `"${checkIdent(raw, field)}"`;
}

function renderWire(value, field) {
  if (value === 'powerrail') return 'wire#powerrail';
  return `wire#${checkIdent(value, field)}`;
}

function renderParameters(value, field, allowInOuts = true) {
  if (!isPlainObject(value)) {
    throw new Error(`${field} 必须是对象。`);
  }
  const defs = allowInOuts
    ? [
        ['inputs', ':='],
        ['inouts', ':='],
        ['outputs', '=>'],
      ]
    : [
        ['inputs', ':='],
        ['outputs', '=>'],
      ];
  const parameters = [];
  for (const [section, op] of defs) {
    if (value[section] === undefined) continue;
    const mapping = value[section];
    if (!isPlainObject(mapping)) {
      throw new Error(`${field}.${section} 必须是对象。`);
    }
    for (const [param, expr] of Object.entries(mapping)) {
      const pName = checkIdent(param, `${field}.${section} 参数`);
      const pVal = checkAtom(expr, `${field}.${section}.${param}`);
      parameters.push(`${pName} ${op} ${pVal}`);
    }
  }
  return parameters;
}

function renderCall(value) {
  if (!isPlainObject(value)) {
    throw new Error('call 必须是对象。');
  }
  const allowed = new Set(['block', 'instance', 'inputs', 'inouts', 'outputs']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`call 包含不支持的字段：${unknown.join(', ')}`);
  }
  const block = checkBlockName(value.block, 'call.block');
  let target = `"${block}"`;
  if (value.instance !== undefined && value.instance !== null) {
    target = `${checkInstance(value.instance, 'call.instance')}.${target}`;
  }
  const parameters = renderParameters(value, 'call', true);
  return `${target}(${parameters.join(', ')})`;
}

function renderTemplates(value, field) {
  if (value === undefined || value === null) return '';
  if (!isPlainObject(value) || Object.keys(value).length === 0) {
    throw new Error(`${field} 必须是非空对象。`);
  }
  const rendered = [];
  for (const [name, tplVal] of Object.entries(value)) {
    const cleanName = checkIdent(name, `${field} 参数`);
    const cleanVal = checkAtom(tplVal, `${field}.${cleanName}`);
    if (cleanVal.includes('"') || cleanVal.includes(',')) {
      throw new Error(`${field}.${cleanName} 不能包含引号或逗号。`);
    }
    rendered.push(`${cleanName} := ${cleanVal}`);
  }
  return `{ S7_Templates := "${rendered.join(', ')}" }\n            `;
}

function renderInstruction(value, field = 'instruction') {
  if (!isPlainObject(value)) {
    throw new Error(`${field} 必须是对象。`);
  }
  const allowed = new Set(['name', 'instance', 'inputs', 'inouts', 'outputs', 'templates']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`${field} 包含不支持的字段：${unknown.join(', ')}`);
  }
  const name = checkIdent(value.name, `${field}.name`);
  let target = name;
  if (value.instance !== undefined && value.instance !== null) {
    target = `${checkInstance(value.instance, `${field}.instance`)}.${name}`;
  }
  const parameters = renderParameters(value, field, true);
  return `${renderTemplates(value.templates, `${field}.templates`)}${target}(${parameters.join(', ')})`;
}

function renderMove(value) {
  if (!isPlainObject(value)) {
    throw new Error('move 必须是对象。');
  }
  const allowed = new Set(['in', 'out', 'outputs', 'templates']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`move 包含不支持的字段：${unknown.join(', ')}`);
  }
  const source = checkAtom(value.in, 'move.in');
  let renderedOutputs;
  if (value.outputs === undefined || value.outputs === null) {
    const dest = checkAtom(value.out, 'move.out');
    renderedOutputs = { out1: dest };
  } else {
    if (value.out !== undefined && value.out !== null) {
      throw new Error('move.out 与 move.outputs 不能同时使用。');
    }
    if (!Array.isArray(value.outputs) || value.outputs.length === 0) {
      throw new Error('move.outputs 必须是非空数组。');
    }
    renderedOutputs = {};
    value.outputs.forEach((dest, idx) => {
      renderedOutputs[`out${idx + 1}`] = checkAtom(dest, `move.outputs[${idx}]`);
    });
  }
  return renderInstruction(
    {
      name: 'Move',
      inputs: { in: source },
      outputs: renderedOutputs,
      ...(value.templates !== undefined ? { templates: value.templates } : {}),
    },
    'move'
  );
}

function renderCompare(value) {
  if (!isPlainObject(value)) {
    throw new Error('compare 必须是对象。');
  }
  const allowed = new Set(['operator', 'left', 'right', 'data_type', 'templates']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`compare 包含不支持的字段：${unknown.join(', ')}`);
  }
  const op = String(value.operator || '').trim().toLowerCase();
  const instruction = COMPARE_INSTRUCTIONS[op];
  if (!instruction) {
    throw new Error('compare.operator 必须是 ==、<>、>=、<=、> 或 <。');
  }
  const dataType = value.data_type;
  let templates = value.templates;
  if (dataType !== undefined && dataType !== null && templates !== undefined && templates !== null) {
    throw new Error('compare.data_type 与 compare.templates 不能同时使用。');
  }
  if (templates === undefined || templates === null) {
    if (dataType === undefined || dataType === null) {
      throw new Error('compare.data_type 为必填项，例如 Int / DInt / Real。');
    }
    templates = { SrcType: checkAtom(dataType, 'compare.data_type') };
  }
  return renderInstruction(
    {
      name: instruction,
      inputs: {
        in1: checkAtom(value.left, 'compare.left'),
        in2: checkAtom(value.right, 'compare.right'),
      },
      templates,
    },
    'compare'
  );
}

function renderCtrlHsc(value) {
  if (!isPlainObject(value)) {
    throw new Error('ctrl_hsc 必须是对象。');
  }
  const inputNames = ['hsc', 'dir', 'cv', 'rv', 'period', 'new_dir', 'new_cv', 'new_rv', 'new_period'];
  const outputNames = ['busy', 'status'];
  const allowed = new Set(['instance', ...inputNames, ...outputNames, 'templates']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`ctrl_hsc 包含不支持的字段：${unknown.join(', ')}`);
  }
  if (value.instance === undefined || value.instance === null) {
    throw new Error('ctrl_hsc.instance 为必填项；CTRL_HSC 需要实例 DB。');
  }
  if (value.hsc === undefined) {
    throw new Error('ctrl_hsc.hsc 为必填项。');
  }
  const inputs = {};
  for (const name of inputNames) {
    if (value[name] !== undefined) inputs[name] = checkAtom(value[name], `ctrl_hsc.${name}`);
  }
  const outputs = {};
  for (const name of outputNames) {
    if (value[name] !== undefined) outputs[name] = checkAtom(value[name], `ctrl_hsc.${name}`);
  }
  return renderInstruction(
    {
      name: 'CTRL_HSC',
      instance: value.instance,
      inputs,
      outputs,
      ...(value.templates !== undefined ? { templates: value.templates } : {}),
    },
    'ctrl_hsc'
  );
}

function renderStep(step) {
  if (!isPlainObject(step) || Object.keys(step).length !== 1) {
    throw new Error('每个 LAD 步骤必须是仅含一个操作的对象。');
  }
  const [operation, value] = Object.entries(step)[0];
  switch (operation) {
    case 'contact':
      return `Contact( ${checkAtom(value, 'contact')} )`;
    case 'nc_contact':
      return `I_Contact( ${checkAtom(value, 'nc_contact')} )`;
    case 'coil':
      return `Coil( ${checkAtom(value, 'coil')} )`;
    case 'inverted_coil':
      return `I_Coil( ${checkAtom(value, 'inverted_coil')} )`;
    case 'set_coil':
      return `S_Coil( ${checkAtom(value, 'set_coil')} )`;
    case 'reset_coil':
      return `R_Coil( ${checkAtom(value, 'reset_coil')} )`;
    case 'p_box':
      return `PBox( ${checkAtom(value, 'p_box')} )`;
    case 'n_box':
      return `NBox( ${checkAtom(value, 'n_box')} )`;
    case 'wire':
      return renderWire(value, 'wire');
    case 'call':
      return renderCall(value);
    case 'instruction':
      return renderInstruction(value);
    case 'move':
      return renderMove(value);
    case 'compare':
      return renderCompare(value);
    case 'ctrl_hsc':
      return renderCtrlHsc(value);
    default:
      throw new Error(`不支持的 LAD 操作：${operation}`);
  }
}

function definedWiresInRung(rung) {
  if (!isPlainObject(rung) || !Array.isArray(rung.steps)) return [];
  const names = [];
  for (const step of rung.steps) {
    if (isPlainObject(step)) {
      const keys = Object.keys(step);
      if (keys.length === 1 && keys[0] === 'wire') {
        const val = step.wire;
        if (typeof val === 'string' && val !== 'powerrail' && IDENT_RE.test(val)) {
          names.push(val);
        }
      }
    }
  }
  return names;
}

function validateRungConnections(networks) {
  for (let nIdx = 0; nIdx < networks.length; nIdx++) {
    const net = networks[nIdx];
    const rungs = isPlainObject(net) ? net.rungs : null;
    if (!Array.isArray(rungs)) continue;
    const defined = new Set();
    for (let rIdx = 0; rIdx < rungs.length; rIdx++) {
      const rung = rungs[rIdx];
      if (!isPlainObject(rung)) continue;
      const label = `network ${nIdx + 1} rung ${rIdx + 1}`;
      const start = rung.start === undefined || rung.start === null ? 'powerrail' : rung.start;
      const end = rung.end === undefined || rung.end === null ? null : rung.end;
      if (start !== 'powerrail' && !defined.has(start)) {
        throw new Error(`${label} 的 start=${JSON.stringify(start)} 既不是 powerrail，也不是前序 rung 中用 wire 步骤定义过的线。`);
      }
      if (start !== 'powerrail' && end === null) {
        throw new Error(`${label} 从线 ${JSON.stringify(start)} 起，必须用 end 指定它汇合回哪条线。`);
      }
      if (end !== null && end === start) {
        throw new Error(
          `${label} 的 start 与 end 同为 ${JSON.stringify(start)}，会生成自反馈并联支路；` +
            'TIA 的 LAD 自动格式化器遇到这种网络会使 Portal 崩溃。自保持应写成：支路 rung 的 start 取默认 powerrail，end 指向主 rung 中由 wire 步骤定义的线。'
        );
      }
      for (const w of definedWiresInRung(rung)) defined.add(w);
    }
  }
}

function renderLadBlock(spec) {
  if (!isPlainObject(spec)) {
    throw new Error('spec 必须是对象。');
  }
  const name = checkBlockName(spec.name, 'name');
  const kind = String(spec.kind || 'FB').toUpperCase();
  if (kind !== 'FB' && kind !== 'FC' && kind !== 'OB') {
    throw new Error('kind 目前仅支持 FB、FC 或 OB。');
  }
  const header =
    kind === 'FB'
      ? `FUNCTION_BLOCK "${name}"`
      : kind === 'FC'
        ? `FUNCTION "${name}" : Void`
        : `ORGANIZATION_BLOCK "${name}"`;
  const footer =
    kind === 'FB' ? 'END_FUNCTION_BLOCK' : kind === 'FC' ? 'END_FUNCTION' : 'END_ORGANIZATION_BLOCK';

  const lines = ['{ S7_Optimized := "TRUE"; S7_PreferredLanguage := "LAD"; S7_Version := "0.1" }', header];

  const iface = spec.interface === undefined ? {} : spec.interface;
  if (!isPlainObject(iface)) {
    throw new Error('interface 必须是对象。');
  }
  const unknownSecs = Object.keys(iface).filter((k) => !(k in SECTIONS));
  if (unknownSecs.length > 0) {
    throw new Error(`不支持的 interface 分区：${unknownSecs.join(', ')}`);
  }
  if (kind === 'FC' && isPlainObject(iface.static) && Object.keys(iface.static).length > 0) {
    throw new Error('FC 不支持 static 变量。');
  }
  if (kind === 'OB') {
    for (const dis of ['output', 'inout', 'static']) {
      if (isPlainObject(iface[dis]) && Object.keys(iface[dis]).length > 0) {
        throw new Error(`OB 仅允许 input / temp / constant 接口分区（不支持 ${dis}）。`);
      }
    }
  }

  const declared = new Set();
  for (const [secKey, keyword] of Object.entries(SECTIONS)) {
    if (iface[secKey] === undefined) continue;
    const vars = iface[secKey];
    if (!isPlainObject(vars)) {
      throw new Error(`interface.${secKey} 必须是变量名到类型的对象。`);
    }
    const entries = Object.entries(vars);
    if (entries.length === 0) continue;
    lines.push(`    ${keyword}`);
    for (const [varName, dataType] of entries) {
      const cleanVar = checkIdent(varName, `interface.${secKey} 变量`);
      const lower = cleanVar.toLowerCase();
      if (declared.has(lower)) {
        throw new Error(`接口变量重名：${cleanVar}`);
      }
      declared.add(lower);
      const cleanType = checkAtom(dataType, `interface.${secKey}.${cleanVar}`);
      lines.push(`        ${cleanVar} : ${cleanType};`);
    }
    lines.push('    END_VAR');
  }

  const networks = spec.networks;
  if (!Array.isArray(networks) || networks.length === 0) {
    throw new Error('networks 必须是非空数组。');
  }
  validateRungConnections(networks);

  for (let nIdx = 0; nIdx < networks.length; nIdx++) {
    const net = networks[nIdx];
    if (!isPlainObject(net)) {
      throw new Error(`network ${nIdx + 1} 必须是对象。`);
    }
    const rungs = net.rungs;
    if (!Array.isArray(rungs) || rungs.length === 0) {
      throw new Error(`network ${nIdx + 1} 的 rungs 必须是非空数组。`);
    }
    lines.push('    { S7_Language := "LAD" }', '    NETWORK');
    for (let rIdx = 0; rIdx < rungs.length; rIdx++) {
      const rung = rungs[rIdx];
      if (!isPlainObject(rung)) {
        throw new Error(`network ${nIdx + 1} rung ${rIdx + 1} 必须是对象。`);
      }
      const steps = rung.steps;
      if (!Array.isArray(steps) || steps.length === 0) {
        throw new Error(`network ${nIdx + 1} rung ${rIdx + 1} 的 steps 必须是非空数组。`);
      }
      const startWire = renderWire(rung.start === undefined ? 'powerrail' : rung.start, 'rung.start');
      lines.push(`        RUNG ${startWire}`);
      for (const step of steps) {
        lines.push(`            ${renderStep(step)}`);
      }
      const endSuffix =
        rung.end !== undefined && rung.end !== null ? ` ${renderWire(rung.end, 'rung.end')}` : '';
      lines.push(`        END_RUNG${endSuffix}`);
    }
    lines.push('    END_NETWORK');
  }

  lines.push(footer);
  return { name, kind, s7dcl: lines.join('\n') + '\n', resContent: '<root />' };
}

function validateLadSpec(spec) {
  return renderLadBlock(spec);
}

/* ------------------------------------------------------------------ */
/* .s7dcl 静态防崩溃守卫                                               */
/* ------------------------------------------------------------------ */

/**
 * 有限状态机剥离 .s7dcl 注释（// 行注释、(* *) 与 /* *\/ 块注释），
 * 保留字符串 "..." / '...' 内部内容与换行符以保证行号稳定。
 */
function stripS7dclComments(text) {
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

/** 将 "..." / '...' 内容替换为空白占位，用于做关键字/结构扫描而不受字面量干扰 */
function maskQuotedStrings(text) {
  const src = String(text || '');
  const out = [];
  let state = 'normal';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'normal') {
      if (ch === '"') {
        state = 'dq';
        out.push('"');
      } else if (ch === "'") {
        state = 'sq';
        out.push("'");
      } else {
        out.push(ch);
      }
    } else if (state === 'dq') {
      if (ch === '"') {
        state = 'normal';
        out.push('"');
      } else {
        out.push(ch === '\n' || ch === '\r' ? ch : ' ');
      }
    } else if (state === 'sq') {
      if (ch === '$' && next !== undefined) {
        out.push(' ', ' ');
        i++;
      } else if (ch === "'") {
        if (next === "'") {
          out.push(' ', ' ');
          i++;
        } else {
          state = 'normal';
          out.push("'");
        }
      } else {
        out.push(ch === '\n' || ch === '\r' ? ch : ' ');
      }
    }
  }
  return out.join('');
}

function checkNetworkLanguagePragmas(cleaned, errors) {
  const masked = maskQuotedStrings(cleaned);
  if (!/\bNETWORK\b/i.test(masked)) return;

  // 线性扫描块级 {...} 与 NETWORK / END_NETWORK / RUNG / END_VAR / BEGIN 标记
  let lastBraceBody = null;
  let networkIndex = 0;
  let i = 0;
  const n = masked.length;
  while (i < n) {
    if (masked[i] === '{') {
      const close = masked.indexOf('}', i + 1);
      if (close < 0) break;
      // 用未遮罩字符串还原真实 pragma 内容（检查 S7_Language := ...）
      lastBraceBody = cleaned.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(masked[i]) && (i === 0 || !/[A-Za-z0-9_]/.test(masked[i - 1]))) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(masked[j])) j++;
      const word = masked.slice(i, j).toUpperCase();
      if (word === 'NETWORK') {
        networkIndex++;
        if (!lastBraceBody || !/\bS7_Language\s*:=/i.test(lastBraceBody)) {
          errors.push(`第 ${networkIndex} 个 NETWORK 前缺少 { S7_Language := "LAD" }（或 "SCL"）pragma，TIA 导入会直接报语法错误。`);
        }
        lastBraceBody = null;
      } else if (
        word === 'END_NETWORK' ||
        word === 'RUNG' ||
        word === 'END_RUNG' ||
        word === 'END_VAR' ||
        word === 'BEGIN' ||
        word === 'FUNCTION_BLOCK' ||
        word === 'FUNCTION' ||
        word === 'ORGANIZATION_BLOCK'
      ) {
        lastBraceBody = null;
      }
      i = j;
      continue;
    }
    i++;
  }
}

function validateS7dclSource(content) {
  const errors = [];
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, errors: ['.s7dcl 内容不能为空。'] };
  }

  const cleaned = stripS7dclComments(content);

  // 规则 1：S7_NetworkTitle / S7_BlockTitle 不允许直接内联非 ASCII 中文
  const titleRe = /\b(S7_NetworkTitle|S7_BlockTitle)\s*:=\s*"([^"\r\n]*)"/gi;
  let tm;
  while ((tm = titleRe.exec(cleaned)) !== null) {
    const prop = tm[1];
    const val = tm[2];
    if (HAS_NON_ASCII_RE.test(val) && !/^MLC_/i.test(val.trim())) {
      errors.push(
        `${prop} 不能直接内联中文/非 ASCII 文本（${JSON.stringify(val)}），TIA 会静默导入 0 个块；请改用 "MLC_*" 引用并配对 .s7res。`
      );
    }
  }

  // 规则 2：若存在 NETWORK，每个 NETWORK 前必须紧跟 { S7_Language := ... }
  checkNetworkLanguagePragmas(cleaned, errors);

  // 规则 3 & 4：按 NETWORK 校验 RUNG 的 wire# 拓扑与 % 绝对地址
  const masked = maskQuotedStrings(cleaned);
  const netRe = /\bNETWORK\b([\s\S]*?)\bEND_NETWORK\b/gi;
  let nm;
  let netIdx = 0;
  while ((nm = netRe.exec(masked)) !== null) {
    netIdx++;
    const netBodyOffset = nm.index + 'NETWORK'.length;
    const netMaskedBody = nm[1];
    const definedWires = new Set();

    const rungRe = /\bRUNG\b([^\r\n]*)(\r?\n)([\s\S]*?)\bEND_RUNG\b([^\r\n]*)/gi;
    let rm;
    let rungIdx = 0;
    while ((rm = rungRe.exec(netMaskedBody)) !== null) {
      rungIdx++;
      const label = `NETWORK ${netIdx} RUNG ${rungIdx}`;
      const startLine = rm[1] || '';
      const newlineStr = rm[2] || '\n';
      const rungMaskedBody = rm[3] || '';
      const endLine = rm[4] || '';

      const startMatch = startLine.match(/\bwire#([^\s;,()]+)/i);
      const endMatch = endLine.match(/\bwire#([^\s;,()]+)/i);
      const startWire = startMatch ? startMatch[1] : 'powerrail';
      const endWire = endMatch ? endMatch[1] : null;

      if (startWire.toLowerCase() !== 'powerrail' && !definedWires.has(startWire)) {
        errors.push(`${label} 的 start=wire#${startWire} 既不是 powerrail，也不是前序 RUNG 定义的 wire# 节点。`);
      }
      if (startWire.toLowerCase() !== 'powerrail' && !endWire) {
        errors.push(`${label} 从 wire#${startWire} 起，必须在 END_RUNG 后指定汇合回的 wire#<end>。`);
      }
      if (endWire && endWire === startWire) {
        errors.push(
          `${label} 的 RUNG start 与 END_RUNG 同为 wire#${startWire}，会生成自反馈并联支路并导致 TIA LAD 自动格式化器崩溃。`
        );
      }

      const wireBodyRe = /\bwire#([^\s;,()]+)/gi;
      let wm;
      while ((wm = wireBodyRe.exec(rungMaskedBody)) !== null) {
        if (wm[1].toLowerCase() !== 'powerrail') {
          definedWires.add(wm[1]);
        }
      }

      // 规则 4：在 RUNG 体内使用未遮罩片段检查 % 绝对地址（不误杀 T#6s / Int#12 / wire#w1）
      const bodyAbsStart = netBodyOffset + rm.index + 'RUNG'.length + startLine.length + newlineStr.length;
      const rungRawBody = cleaned.slice(bodyAbsStart, bodyAbsStart + rungMaskedBody.length);
      const absAddrRe = /"(%[^"\r\n]+)"|(?:^|[\s(,:=])(%[A-Za-z][A-Za-z0-9_.]*)/g;
      let am;
      while ((am = absAddrRe.exec(rungRawBody)) !== null) {
        const addr = am[1] || am[2];
        errors.push(
          `${label} 包含绝对地址 ${JSON.stringify(addr)}：SIMATIC SD (.s7dcl) 导入只接受 PLC 符号变量（如 "Tag"）或局部变量 #Var，请先在变量表定义符号。`
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

module.exports = {
  renderLadBlock,
  validateLadSpec,
  validateS7dclSource,
  stripS7dclComments,
};
