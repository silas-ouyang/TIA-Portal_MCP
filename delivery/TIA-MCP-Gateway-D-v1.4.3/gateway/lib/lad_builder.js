'use strict';
/*
 * gateway/lib/lad_builder.js — LAD 紧凑规格编译器（lad-spec -> .s7dcl）、.s7dcl 静态防崩溃守卫与 ASCII 梯形图预览。
 *
 * 职责：
 *  - validateLadSpec(spec, opts) / renderLadBlock(spec, opts)：将结构化 LAD JSON 转为 TIA SIMATIC SD (.s7dcl)，
 *    支持 V20（默认，经真机 0E/0W 实测验证）与 V21 方言，在生成阶段拦截自反馈并联支路、% 绝对地址、
 *    EN/ENO 保留字冲突与 Norm_X 崩溃指令。
 *  - validateS7dclSource(content, opts)：静态防崩溃守卫 + 工业反模式警告（Temp 边沿位 / 双线圈混用 / MLC 缺失）。
 *  - renderLadAsciiPreview(input)：将 .s7dcl 或 lad-spec 渲染为可读 ASCII 梯形图预览。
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

const COMPARE_INSTRUCTIONS_V21 = {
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

const COMPARE_INSTRUCTIONS_V20 = {
  '==': 'Eq',
  '=': 'Eq',
  eq: 'Eq',
  '<>': 'Ne',
  '!=': 'Ne',
  ne: 'Ne',
  '>=': 'Ge',
  ge: 'Ge',
  '<=': 'Le',
  le: 'Le',
  '>': 'Gt',
  gt: 'Gt',
  '<': 'Lt',
  lt: 'Lt',
};

const RESERVED_VAR_NAMES = new Set(['en', 'eno']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function resolveDialect(spec, opts = {}) {
  const raw = opts.dialect !== undefined ? opts.dialect : spec && spec.dialect;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const s = String(raw).trim().toLowerCase();
    if (/^v?21/.test(s)) return 'v21';
    if (/^v?20/.test(s)) return 'v20';
    throw new Error(`不支持的 LAD 方言 dialect=${JSON.stringify(raw)}（可选 v20 或 v21）。`);
  }
  return 'v20';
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

function checkAtom(value, field, opts = {}) {
  const allowEmpty = opts.allowEmpty === true;
  if (value === undefined || value === null) {
    if (allowEmpty) return '';
    throw new Error(`${field} 必须是非空字符串。`);
  }
  if (typeof value !== 'string') {
    if (typeof value === 'number' || typeof value === 'boolean') {
      return typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : String(value);
    }
    throw new Error(`${field} 必须是非空字符串。`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    throw new Error(`${field} 必须是非空字符串。`);
  }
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

function checkTypeExpr(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} 必须是非空类型字符串。`);
  }
  const trimmed = value.trim();
  if (/[\r\n;{}]/.test(trimmed)) {
    throw new Error(`${field} 不能包含换行、分号或大括号。`);
  }
  return trimmed;
}

function checkInstance(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} 必须是非空实例名。`);
  }
  const raw = value.trim();
  if (/[\r\n;,{}()]/.test(raw)) {
    throw new Error(`${field} 不能包含换行、分号、逗号或括号。`);
  }
  const stripQ = (s) => (s.startsWith('"') && s.endsWith('"') && s.length >= 2 ? s.slice(1, -1) : s);
  if (raw.startsWith('#')) {
    const parts = raw.slice(1).split('.');
    return '#' + parts.map((p) => checkIdent(stripQ(p), field)).join('.');
  }
  if (raw.includes('.')) {
    const parts = raw.split('.');
    if (parts.length < 2) {
      throw new Error(`${field} 实例路径格式无效：${JSON.stringify(raw)}`);
    }
    const head = `"${checkIdent(stripQ(parts[0]), field)}"`;
    const tail = parts.slice(1).map((p) => checkIdent(stripQ(p), field));
    return [head, ...tail].join('.');
  }
  return `"${checkIdent(stripQ(raw), field)}"`;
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
      const pVal = checkAtom(expr, `${field}.${section}.${param}`, { allowEmpty: section === 'outputs' });
      parameters.push(pVal === '' ? `${pName} ${op} ` : `${pName} ${op} ${pVal}`);
    }
  }
  return parameters;
}

function renderTemplatesBlock(templates, field, dialect) {
  if (templates === undefined || templates === null) {
    return { prefix: '', inline: '' };
  }
  if (!isPlainObject(templates) || Object.keys(templates).length === 0) {
    throw new Error(`${field} 必须是非空对象。`);
  }
  const entries = [];
  for (const [name, tplVal] of Object.entries(templates)) {
    const cleanName = checkIdent(name, `${field} 参数`);
    const cleanVal = checkAtom(tplVal, `${field}.${cleanName}`);
    if (cleanVal.includes('"') || cleanVal.includes(',')) {
      throw new Error(`${field}.${cleanName} 不能包含引号或逗号。`);
    }
    entries.push(`${cleanName} := ${cleanVal}`);
  }
  if (dialect === 'v20') {
    return { prefix: '', inline: `{ ${entries.join('; ')} }` };
  }
  return { prefix: `{ S7_Templates := "${entries.join(', ')}" }\n            `, inline: '' };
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
  let target;
  if (value.block !== undefined && value.block !== null && String(value.block).trim() !== '') {
    const block = checkBlockName(value.block, 'call.block');
    target = `"${block}"`;
    if (value.instance !== undefined && value.instance !== null) {
      target = `${checkInstance(value.instance, 'call.instance')}.${target}`;
    }
  } else if (value.instance !== undefined && value.instance !== null) {
    target = checkInstance(value.instance, 'call.instance');
  } else {
    throw new Error('call 至少需要提供 block 或 instance。');
  }
  const parameters = renderParameters(value, 'call', true);
  return `${target}(${parameters.join(', ')})`;
}

function renderInstruction(value, field = 'instruction', dialect = 'v20') {
  if (!isPlainObject(value)) {
    throw new Error(`${field} 必须是对象。`);
  }
  const allowed = new Set(['name', 'instance', 'inputs', 'inouts', 'outputs', 'templates']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`${field} 包含不支持的字段：${unknown.join(', ')}`);
  }
  let name = checkIdent(value.name, `${field}.name`);
  if (dialect === 'v20' && name.toLowerCase() === 'norm_x') {
    name = 'Normalize';
  }
  let target = name;
  if (value.instance !== undefined && value.instance !== null) {
    target = `${checkInstance(value.instance, `${field}.instance`)}.${name}`;
  }
  const tpl = renderTemplatesBlock(value.templates, `${field}.templates`, dialect);
  const parameters = renderParameters(value, field, true);
  return `${tpl.prefix}${target}${tpl.inline}(${parameters.join(', ')})`;
}

function renderMove(value, dialect) {
  if (!isPlainObject(value)) {
    throw new Error('move 必须是对象。');
  }
  const allowed = new Set(['in', 'out', 'outputs', 'templates', 'disable_eno']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`move 包含不支持的字段：${unknown.join(', ')}`);
  }
  const source = checkAtom(value.in, 'move.in');
  let renderedOutputs;
  let card = 1;
  if (value.outputs === undefined || value.outputs === null) {
    const dest = checkAtom(value.out, 'move.out');
    renderedOutputs = dialect === 'v20' ? { OUT1: dest } : { out1: dest };
  } else {
    if (value.out !== undefined && value.out !== null) {
      throw new Error('move.out 与 move.outputs 不能同时使用。');
    }
    if (!Array.isArray(value.outputs) || value.outputs.length === 0) {
      throw new Error('move.outputs 必须是非空数组。');
    }
    card = value.outputs.length;
    renderedOutputs = {};
    value.outputs.forEach((dest, idx) => {
      const k = dialect === 'v20' ? `OUT${idx + 1}` : `out${idx + 1}`;
      renderedOutputs[k] = checkAtom(dest, `move.outputs[${idx}]`);
    });
  }
  let templates = value.templates;
  if (dialect === 'v20' && templates === undefined) {
    templates = {
      Card: String(card),
      ...(value.disable_eno !== false ? { DisableENO: 'TRUE' } : {}),
    };
  }
  return renderInstruction(
    {
      name: 'Move',
      inputs: dialect === 'v20' ? { IN: source } : { in: source },
      outputs: renderedOutputs,
      ...(templates !== undefined ? { templates } : {}),
    },
    'move',
    dialect
  );
}

function renderCompare(value, dialect) {
  if (!isPlainObject(value)) {
    throw new Error('compare 必须是对象。');
  }
  const allowed = new Set(['operator', 'left', 'right', 'data_type', 'templates']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`compare 包含不支持的字段：${unknown.join(', ')}`);
  }
  const op = String(value.operator || '').trim().toLowerCase();
  const table = dialect === 'v20' ? COMPARE_INSTRUCTIONS_V20 : COMPARE_INSTRUCTIONS_V21;
  const instruction = table[op];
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
      inputs:
        dialect === 'v20'
          ? {
              IN1: checkAtom(value.left, 'compare.left'),
              IN2: checkAtom(value.right, 'compare.right'),
            }
          : {
              in1: checkAtom(value.left, 'compare.left'),
              in2: checkAtom(value.right, 'compare.right'),
            },
      templates,
    },
    'compare',
    dialect
  );
}

function renderTimer(opName, value, dialect) {
  if (!isPlainObject(value)) {
    throw new Error(`${opName} 必须是对象。`);
  }
  const needsReset = opName === 'TONR';
  const allowed = new Set(needsReset ? ['instance', 'r', 'pt', 'et', 'time_type'] : ['instance', 'pt', 'et', 'time_type']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`${opName.toLowerCase()} 包含不支持的字段：${unknown.join(', ')}`);
  }
  if (!value.instance) throw new Error(`${opName.toLowerCase()}.instance 为必填项（如 #ton1）。`);
  if (value.pt === undefined) throw new Error(`${opName.toLowerCase()}.pt 为必填项（如 T#2s 或 #presetTime）。`);
  const inputs = {};
  if (needsReset) {
    if (value.r === undefined) throw new Error('tonr.r（复位信号）为必填项。');
    inputs[dialect === 'v20' ? 'R' : 'r'] = checkAtom(value.r, 'tonr.r');
  }
  inputs[dialect === 'v20' ? 'PT' : 'pt'] = checkAtom(value.pt, `${opName.toLowerCase()}.pt`);
  const outputs = {};
  outputs[dialect === 'v20' ? 'ET' : 'et'] =
    value.et === undefined || value.et === null ? '' : checkAtom(value.et, `${opName.toLowerCase()}.et`, { allowEmpty: true });
  return renderInstruction(
    {
      name: opName,
      instance: value.instance,
      templates: { time_type: checkAtom(value.time_type || 'Time', `${opName.toLowerCase()}.time_type`) },
      inputs,
      outputs,
    },
    opName.toLowerCase(),
    dialect
  );
}

function renderCounter(opName, value, dialect) {
  if (!isPlainObject(value)) {
    throw new Error(`${opName} 必须是对象。`);
  }
  const allowedByOp = {
    CTU: ['instance', 'r', 'pv', 'cv', 'value_type'],
    CTD: ['instance', 'ld', 'pv', 'cv', 'value_type'],
    CTUD: ['instance', 'cd', 'r', 'ld', 'pv', 'qd', 'cv', 'value_type'],
  };
  const allowed = new Set(allowedByOp[opName]);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`${opName.toLowerCase()} 包含不支持的字段：${unknown.join(', ')}`);
  }
  if (!value.instance) throw new Error(`${opName.toLowerCase()}.instance 为必填项（如 #ctr1）。`);
  if (value.pv === undefined) throw new Error(`${opName.toLowerCase()}.pv 为必填项。`);

  const inputs = {};
  const outputs = {};
  if (opName === 'CTU') {
    if (value.r === undefined) throw new Error('ctu.r 为必填项。');
    inputs[dialect === 'v20' ? 'R' : 'r'] = checkAtom(value.r, 'ctu.r');
  } else if (opName === 'CTD') {
    if (value.ld === undefined) throw new Error('ctd.ld 为必填项。');
    inputs[dialect === 'v20' ? 'LD' : 'ld'] = checkAtom(value.ld, 'ctd.ld');
  } else if (opName === 'CTUD') {
    if (value.cd === undefined) throw new Error('ctud.cd 为必填项。');
    if (value.r === undefined) throw new Error('ctud.r 为必填项。');
    if (value.ld === undefined) throw new Error('ctud.ld 为必填项。');
    inputs[dialect === 'v20' ? 'CD' : 'cd'] = checkAtom(value.cd, 'ctud.cd');
    inputs[dialect === 'v20' ? 'R' : 'r'] = checkAtom(value.r, 'ctud.r');
    inputs[dialect === 'v20' ? 'LD' : 'ld'] = checkAtom(value.ld, 'ctud.ld');
    if (value.qd !== undefined) {
      outputs[dialect === 'v20' ? 'QD' : 'qd'] = checkAtom(value.qd, 'ctud.qd', { allowEmpty: true });
    }
  }
  inputs[dialect === 'v20' ? 'PV' : 'pv'] = checkAtom(value.pv, `${opName.toLowerCase()}.pv`);
  outputs[dialect === 'v20' ? 'CV' : 'cv'] =
    value.cv === undefined || value.cv === null ? '' : checkAtom(value.cv, `${opName.toLowerCase()}.cv`, { allowEmpty: true });

  return renderInstruction(
    {
      name: opName,
      instance: value.instance,
      templates: { value_type: checkAtom(value.value_type || 'Int', `${opName.toLowerCase()}.value_type`) },
      inputs,
      outputs,
    },
    opName.toLowerCase(),
    dialect
  );
}

function renderFlipFlop(opName, value, dialect) {
  if (!isPlainObject(value)) {
    throw new Error(`${opName.toLowerCase()} 必须是对象。`);
  }
  const secondPin = opName === 'SR' ? 'r1' : 's1';
  const allowed = new Set(['operand', secondPin]);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`${opName.toLowerCase()} 包含不支持的字段：${unknown.join(', ')}`);
  }
  if (!value.operand) throw new Error(`${opName.toLowerCase()}.operand 为必填项。`);
  if (value[secondPin] === undefined) throw new Error(`${opName.toLowerCase()}.${secondPin} 为必填项。`);
  return renderInstruction(
    {
      name: opName,
      inputs: {
        operand: checkAtom(value.operand, `${opName.toLowerCase()}.operand`),
        [dialect === 'v20' ? secondPin.toUpperCase() : secondPin]: checkAtom(value[secondPin], `${opName.toLowerCase()}.${secondPin}`),
      },
    },
    opName.toLowerCase(),
    dialect
  );
}

function renderMathOp(opName, value, dialect) {
  if (!isPlainObject(value)) {
    throw new Error(`${opName.toLowerCase()} 必须是对象。`);
  }
  const hasCard = opName === 'Add' || opName === 'Mul';
  const allowed = new Set(['data_type', 'in1', 'in2', 'inputs', 'out', 'disable_eno']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`${opName.toLowerCase()} 包含不支持的字段：${unknown.join(', ')}`);
  }
  const dataType = checkAtom(value.data_type || 'Int', `${opName.toLowerCase()}.data_type`);
  const inputs = {};
  let card = 2;
  if (Array.isArray(value.inputs)) {
    if (value.inputs.length < 2) throw new Error(`${opName.toLowerCase()}.inputs 至少需要 2 个输入。`);
    if (!hasCard && value.inputs.length !== 2) throw new Error(`${opName.toLowerCase()} 仅支持 2 个输入。`);
    card = value.inputs.length;
    value.inputs.forEach((v, idx) => {
      inputs[dialect === 'v20' ? `IN${idx + 1}` : `in${idx + 1}`] = checkAtom(v, `${opName.toLowerCase()}.inputs[${idx}]`);
    });
  } else {
    if (value.in1 === undefined || value.in2 === undefined) {
      throw new Error(`${opName.toLowerCase()} 需要提供 in1 与 in2（或 inputs 数组）。`);
    }
    inputs[dialect === 'v20' ? 'IN1' : 'in1'] = checkAtom(value.in1, `${opName.toLowerCase()}.in1`);
    inputs[dialect === 'v20' ? 'IN2' : 'in2'] = checkAtom(value.in2, `${opName.toLowerCase()}.in2`);
  }
  if (value.out === undefined) throw new Error(`${opName.toLowerCase()}.out 为必填项。`);
  const outputs = { [dialect === 'v20' ? 'OUT' : 'out']: checkAtom(value.out, `${opName.toLowerCase()}.out`) };
  const templates =
    dialect === 'v20'
      ? {
          ...(hasCard ? { Card: String(card) } : {}),
          SrcType: dataType,
          ...(value.disable_eno !== false ? { DisableENO: 'TRUE' } : {}),
        }
      : { SrcType: dataType };
  return renderInstruction({ name: opName, templates, inputs, outputs }, opName.toLowerCase(), dialect);
}

function renderScaleOp(opName, value, dialect) {
  if (!isPlainObject(value)) {
    throw new Error(`${opName.toLowerCase()} 必须是对象。`);
  }
  const allowed = new Set(['src_type', 'dest_type', 'min', 'value', 'max', 'out', 'disable_eno']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`${opName.toLowerCase()} 包含不支持的字段：${unknown.join(', ')}`);
  }
  const srcType = checkAtom(value.src_type || (opName === 'Normalize' ? 'Int' : 'Real'), `${opName.toLowerCase()}.src_type`);
  const destType = checkAtom(value.dest_type || 'Real', `${opName.toLowerCase()}.dest_type`);
  if (value.min === undefined || value.value === undefined || value.max === undefined || value.out === undefined) {
    throw new Error(`${opName.toLowerCase()} 需要 min、value、max 与 out。`);
  }
  const templates =
    dialect === 'v20'
      ? {
          SrcType: srcType,
          DestType: destType,
          ...(value.disable_eno !== false ? { DisableENO: 'TRUE' } : {}),
        }
      : { SrcType: srcType, DestType: destType };
  return renderInstruction(
    {
      name: opName,
      templates,
      inputs: {
        [dialect === 'v20' ? 'MIN' : 'min']: checkAtom(value.min, `${opName.toLowerCase()}.min`),
        [dialect === 'v20' ? 'VALUE' : 'value']: checkAtom(value.value, `${opName.toLowerCase()}.value`),
        [dialect === 'v20' ? 'MAX' : 'max']: checkAtom(value.max, `${opName.toLowerCase()}.max`),
      },
      outputs: { [dialect === 'v20' ? 'OUT' : 'out']: checkAtom(value.out, `${opName.toLowerCase()}.out`) },
    },
    opName.toLowerCase(),
    dialect
  );
}

function renderConvertOp(value, dialect) {
  if (!isPlainObject(value)) {
    throw new Error('convert 必须是对象。');
  }
  const allowed = new Set(['src_type', 'dest_type', 'in', 'out', 'disable_eno']);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`convert 包含不支持的字段：${unknown.join(', ')}`);
  }
  if (!value.src_type || !value.dest_type || value.in === undefined || value.out === undefined) {
    throw new Error('convert 需要 src_type、dest_type、in 与 out。');
  }
  const templates =
    dialect === 'v20'
      ? {
          SrcType: checkAtom(value.src_type, 'convert.src_type'),
          DestType: checkAtom(value.dest_type, 'convert.dest_type'),
          ...(value.disable_eno !== false ? { DisableENO: 'TRUE' } : {}),
        }
      : {
          SrcType: checkAtom(value.src_type, 'convert.src_type'),
          DestType: checkAtom(value.dest_type, 'convert.dest_type'),
        };
  return renderInstruction(
    {
      name: 'Convert',
      templates,
      inputs: { [dialect === 'v20' ? 'IN' : 'in']: checkAtom(value.in, 'convert.in') },
      outputs: { [dialect === 'v20' ? 'OUT' : 'out']: checkAtom(value.out, 'convert.out') },
    },
    'convert',
    dialect
  );
}

function renderCtrlHsc(value, dialect) {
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
    'ctrl_hsc',
    dialect
  );
}

function renderStep(step, dialect) {
  if (!isPlainObject(step) || Object.keys(step).length !== 1) {
    throw new Error('每个 LAD 步骤必须是仅含一个操作的对象。');
  }
  const [operation, value] = Object.entries(step)[0];
  switch (operation) {
    case 'contact':
      return `Contact( ${checkAtom(value, 'contact')} )`;
    case 'nc_contact':
      return `I_Contact( ${checkAtom(value, 'nc_contact')} )`;
    case 'not':
      return 'Not()';
    case 'coil':
      return `Coil( ${checkAtom(value, 'coil')} )`;
    case 'inverted_coil':
      return `I_Coil( ${checkAtom(value, 'inverted_coil')} )`;
    case 'set_coil':
      return `S_Coil( ${checkAtom(value, 'set_coil')} )`;
    case 'reset_coil':
      return `R_Coil( ${checkAtom(value, 'reset_coil')} )`;
    case 'p_box':
    case 'p_trig':
      return `${dialect === 'v20' ? 'PBox' : 'P_Trig'}( ${checkAtom(value, operation)} )`;
    case 'n_box':
    case 'n_trig':
      return `${dialect === 'v20' ? 'NBox' : 'N_Trig'}( ${checkAtom(value, operation)} )`;
    case 'wire':
      return renderWire(value, 'wire');
    case 'sr':
      return renderFlipFlop('SR', value, dialect);
    case 'rs':
      return renderFlipFlop('RS', value, dialect);
    case 'ton':
      return renderTimer('TON', value, dialect);
    case 'tof':
      return renderTimer('TOF', value, dialect);
    case 'tp':
      return renderTimer('TP', value, dialect);
    case 'tonr':
      return renderTimer('TONR', value, dialect);
    case 'ctu':
      return renderCounter('CTU', value, dialect);
    case 'ctd':
      return renderCounter('CTD', value, dialect);
    case 'ctud':
      return renderCounter('CTUD', value, dialect);
    case 'add':
      return renderMathOp('Add', value, dialect);
    case 'sub':
      return renderMathOp('Sub', value, dialect);
    case 'mul':
      return renderMathOp('Mul', value, dialect);
    case 'div':
      return renderMathOp('Div', value, dialect);
    case 'norm_x':
    case 'normalize':
      return renderScaleOp('Normalize', value, dialect);
    case 'scale_x':
      return renderScaleOp('Scale_X', value, dialect);
    case 'convert':
      return renderConvertOp(value, dialect);
    case 'call':
      return renderCall(value);
    case 'instruction':
      return renderInstruction(value, 'instruction', dialect);
    case 'move':
      return renderMove(value, dialect);
    case 'compare':
      return renderCompare(value, dialect);
    case 'ctrl_hsc':
      return renderCtrlHsc(value, dialect);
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

function escapeXmlText(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeXmlText(str) {
  return String(str == null ? '' : str)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractMultilingualMeta(spec) {
  if (!isPlainObject(spec)) {
    return { hasAny: false, blockTitle: null, blockComment: null, networks: [] };
  }
  const blockTitle = normalizeMultiText(spec.title);
  const blockComment = normalizeMultiText(spec.comment);
  const rawNets = Array.isArray(spec.networks) ? spec.networks : [];
  const networks = rawNets.map((net, idx) => ({
    index: idx,
    title: isPlainObject(net) ? normalizeMultiText(net.title) : null,
    comment: isPlainObject(net) ? normalizeMultiText(net.comment) : null,
  }));
  const hasAny =
    Boolean(blockTitle || blockComment) ||
    networks.some((n) => Boolean(n.title || n.comment));
  return { hasAny, blockTitle, blockComment, networks };
}

function findTopLevelObjectListSpan(region, searchFrom = 0) {
  const tagRe = /<(\/)?ObjectList(?:\s[^>]*)?(\/)?>/g;
  tagRe.lastIndex = searchFrom;
  let depth = 0;
  let openStart = -1;
  let innerStart = -1;
  let m;
  while ((m = tagRe.exec(region)) !== null) {
    const isClose = Boolean(m[1]);
    const isSelfClose = Boolean(m[2]);
    if (depth === 0) {
      if (isClose) continue;
      if (isSelfClose) {
        return {
          fullStart: m.index,
          fullEnd: m.index + m[0].length,
          innerStart: null,
          innerEnd: null,
          selfClosing: true,
        };
      }
      openStart = m.index;
      innerStart = m.index + m[0].length;
      depth = 1;
    } else {
      if (isClose) {
        depth--;
        if (depth === 0) {
          return {
            fullStart: openStart,
            fullEnd: m.index + m[0].length,
            innerStart,
            innerEnd: m.index,
            selfClosing: false,
          };
        }
      } else if (!isSelfClose) {
        depth++;
      }
    }
  }
  return null;
}

function pickTextForCulture(multi, culture) {
  if (!multi) return '';
  return /^zh/i.test(String(culture || '').trim()) ? multi.zh : multi.en;
}

function buildMultilingualTextElement(compositionName, multi, cultures, nextHexId, indent = '      ') {
  const lines = [
    `${indent}<MultilingualText ID="${nextHexId()}" CompositionName="${compositionName}">`,
    `${indent}  <ObjectList>`,
  ];
  for (const culture of cultures) {
    const textVal = escapeXmlText(pickTextForCulture(multi, culture));
    lines.push(
      `${indent}    <MultilingualTextItem ID="${nextHexId()}" CompositionName="Items">`,
      `${indent}      <AttributeList>`,
      `${indent}        <Culture>${escapeXmlText(culture)}</Culture>`,
      `${indent}        <Text>${textVal}</Text>`,
      `${indent}      </AttributeList>`,
      `${indent}    </MultilingualTextItem>`
    );
  }
  lines.push(`${indent}  </ObjectList>`, `${indent}</MultilingualText>`);
  return lines.join('\n');
}

function buildMultilingualItemElement(culture, textVal, nextHexId, indent = '          ') {
  return [
    `${indent}<MultilingualTextItem ID="${nextHexId()}" CompositionName="Items">`,
    `${indent}  <AttributeList>`,
    `${indent}    <Culture>${escapeXmlText(culture)}</Culture>`,
    `${indent}    <Text>${escapeXmlText(textVal)}</Text>`,
    `${indent}  </AttributeList>`,
    `${indent}</MultilingualTextItem>`,
  ].join('\n');
}

function upsertMultilingualTextInObjectListBody(body, compositionName, multi, cultures, nextHexId, indent = '      ') {
  if (!multi) return { body, updated: false };
  const mlRe = new RegExp(
    `(<MultilingualText\\b[^>]*CompositionName="${compositionName}"[^>]*>)([\\s\\S]*?)(<\\/MultilingualText>)`,
    'i'
  );
  const match = mlRe.exec(body);
  if (!match) {
    const el = buildMultilingualTextElement(compositionName, multi, cultures, nextHexId, indent);
    const trimmedEnd = body.replace(/\s+$/, '');
    const sep = trimmedEnd ? '\n' : '';
    const updatedBody = `${trimmedEnd}${sep}${el}\n${indent.slice(0, Math.max(0, indent.length - 2))}`;
    return { body: updatedBody, updated: true };
  }

  let mlInner = match[2];
  const seenCultures = new Set();
  const itemRe = /(<MultilingualTextItem\b[^>]*>)([\s\S]*?)(<\/MultilingualTextItem>)/gi;
  mlInner = mlInner.replace(itemRe, (fullItem, openTag, itemBody, closeTag) => {
    const cMatch = /<Culture>([^<]*)<\/Culture>/i.exec(itemBody);
    const culture = cMatch ? unescapeXmlText(cMatch[1]).trim() : '';
    if (culture) seenCultures.add(culture);
    const textVal = escapeXmlText(pickTextForCulture(multi, culture || cultures[0] || 'zh-CN'));
    let replacedItemBody;
    if (/<Text\s*\/>/i.test(itemBody)) {
      replacedItemBody = itemBody.replace(/<Text\s*\/>/i, `<Text>${textVal}</Text>`);
    } else if (/<Text>[\s\S]*?<\/Text>/i.test(itemBody)) {
      replacedItemBody = itemBody.replace(/<Text>[\s\S]*?<\/Text>/i, `<Text>${textVal}</Text>`);
    } else {
      replacedItemBody = itemBody.replace(/<\/AttributeList>/i, `  <Text>${textVal}</Text>\n        </AttributeList>`);
    }
    return `${openTag}${replacedItemBody}${closeTag}`;
  });

  const missingCultures = cultures.filter((c) => !seenCultures.has(c));
  if (missingCultures.length > 0) {
    const extraItems = missingCultures
      .map((c) => buildMultilingualItemElement(c, pickTextForCulture(multi, c), nextHexId, `${indent}    `))
      .join('\n');
    if (/<\/ObjectList>/i.test(mlInner)) {
      mlInner = mlInner.replace(/<\/ObjectList>/i, `${extraItems}\n${indent}  </ObjectList>`);
    } else {
      mlInner = `\n${indent}  <ObjectList>\n${extraItems}\n${indent}  </ObjectList>\n${indent}`;
    }
  }

  const replaced = `${body.slice(0, match.index)}${match[1]}${mlInner}${match[3]}${body.slice(match.index + match[0].length)}`;
  return { body: replaced, updated: true };
}

function injectSimaticMlMultilingualTexts(xmlText, specOrMeta, opts = {}) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    return { ok: false, error: 'SimaticML XML 不能为空。' };
  }
  const hasBom = xmlText.charCodeAt(0) === 0xfeff;
  const src = hasBom ? xmlText.slice(1) : xmlText;

  const meta =
    isPlainObject(specOrMeta) && Array.isArray(specOrMeta.networks) && ('blockTitle' in specOrMeta || 'hasAny' in specOrMeta)
      ? specOrMeta
      : extractMultilingualMeta(specOrMeta);

  if (!meta.hasAny) {
    return {
      ok: true,
      xml: xmlText,
      cultures: [],
      blockTitleInjected: false,
      blockCommentInjected: false,
      networksInjected: 0,
    };
  }

  let maxId = 0;
  for (const m of src.matchAll(/\bID="([0-9A-Fa-f]+)"/g)) {
    const n = parseInt(m[1], 16);
    if (!Number.isNaN(n) && n > maxId) maxId = n;
  }
  const nextHexId = () => (++maxId).toString(16).toUpperCase();

  const detectedCultures = [];
  const seenC = new Set();
  for (const m of src.matchAll(/<Culture>([^<]+)<\/Culture>/gi)) {
    const c = unescapeXmlText(m[1]).trim();
    if (c && !seenC.has(c)) {
      seenC.add(c);
      detectedCultures.push(c);
    }
  }
  const fallbackCultures =
    Array.isArray(opts.defaultCultures) && opts.defaultCultures.length > 0 ? opts.defaultCultures : ['zh-CN'];
  const cultures = detectedCultures.length > 0 ? detectedCultures : fallbackCultures;

  const cuMatches = [...src.matchAll(/<SW\.Blocks\.CompileUnit\b[^>]*>[\s\S]*?<\/SW\.Blocks\.CompileUnit>/g)];
  if (meta.networks.length > 0 && cuMatches.length !== meta.networks.length) {
    return {
      ok: false,
      error: `SimaticML CompileUnit 数量 (${cuMatches.length}) 与 lad-spec 网络数量 (${meta.networks.length}) 不一致，已中止注入。`,
    };
  }

  let networksInjected = 0;
  const updatedCompileUnits = cuMatches.map((cuMatch, idx) => {
    const cuXml = cuMatch[0];
    const netMeta = meta.networks[idx];
    if (!netMeta || (!netMeta.title && !netMeta.comment)) {
      return cuXml;
    }

    const attrEnd = cuXml.indexOf('</AttributeList>');
    const searchFrom = attrEnd >= 0 ? attrEnd + '</AttributeList>'.length : 0;
    const objSpan = findTopLevelObjectListSpan(cuXml, searchFrom);

    let objBody;
    let beforeObj;
    let afterObj;
    if (!objSpan) {
      beforeObj = `${cuXml.slice(0, searchFrom)}\n        <ObjectList>`;
      objBody = '\n';
      afterObj = `</ObjectList>${cuXml.slice(searchFrom)}`;
    } else if (objSpan.selfClosing) {
      beforeObj = `${cuXml.slice(0, objSpan.fullStart)}<ObjectList>`;
      objBody = '\n';
      afterObj = `</ObjectList>${cuXml.slice(objSpan.fullEnd)}`;
    } else {
      beforeObj = cuXml.slice(0, objSpan.innerStart);
      objBody = cuXml.slice(objSpan.innerStart, objSpan.innerEnd);
      afterObj = cuXml.slice(objSpan.innerEnd);
    }

    let changed = false;
    if (netMeta.comment) {
      const r = upsertMultilingualTextInObjectListBody(objBody, 'Comment', netMeta.comment, cultures, nextHexId, '          ');
      objBody = r.body;
      if (r.updated) changed = true;
    }
    if (netMeta.title) {
      const r = upsertMultilingualTextInObjectListBody(objBody, 'Title', netMeta.title, cultures, nextHexId, '          ');
      objBody = r.body;
      if (r.updated) changed = true;
    }
    if (changed) networksInjected++;
    return `${beforeObj}${objBody}${afterObj}`;
  });

  // Replace CompileUnits with unique placeholders before updating block-level ObjectList
  const placeholders = [];
  let working = '';
  let lastPos = 0;
  for (let i = 0; i < cuMatches.length; i++) {
    const m = cuMatches[i];
    const ph = `__TIA_COMPILE_UNIT_${i}_${maxId}__`;
    placeholders.push({ ph, xml: updatedCompileUnits[i] });
    working += src.slice(lastPos, m.index) + ph;
    lastPos = m.index + m[0].length;
  }
  working += src.slice(lastPos);

  let blockTitleInjected = false;
  let blockCommentInjected = false;
  if (meta.blockTitle || meta.blockComment) {
    const blkMatch = /<SW\.Blocks\.(?:FB|FC|OB)\b[^>]*>/i.exec(working);
    if (!blkMatch) {
      return { ok: false, error: '未在 XML 中找到 <SW.Blocks.FB|FC|OB> 根节点。' };
    }
    const blkStart = blkMatch.index + blkMatch[0].length;
    const attrEnd = working.indexOf('</AttributeList>', blkStart);
    const searchFrom = attrEnd >= 0 ? attrEnd + '</AttributeList>'.length : blkStart;
    const objSpan = findTopLevelObjectListSpan(working, searchFrom);

    let objBody;
    let beforeObj;
    let afterObj;
    if (!objSpan) {
      beforeObj = `${working.slice(0, searchFrom)}\n    <ObjectList>`;
      objBody = '\n';
      afterObj = `</ObjectList>${working.slice(searchFrom)}`;
    } else if (objSpan.selfClosing) {
      beforeObj = `${working.slice(0, objSpan.fullStart)}<ObjectList>`;
      objBody = '\n';
      afterObj = `</ObjectList>${working.slice(objSpan.fullEnd)}`;
    } else {
      beforeObj = working.slice(0, objSpan.innerStart);
      objBody = working.slice(objSpan.innerStart, objSpan.innerEnd);
      afterObj = working.slice(objSpan.innerEnd);
    }

    if (meta.blockComment) {
      const r = upsertMultilingualTextInObjectListBody(objBody, 'Comment', meta.blockComment, cultures, nextHexId, '      ');
      objBody = r.body;
      blockCommentInjected = r.updated;
    }
    if (meta.blockTitle) {
      const r = upsertMultilingualTextInObjectListBody(objBody, 'Title', meta.blockTitle, cultures, nextHexId, '      ');
      objBody = r.body;
      blockTitleInjected = r.updated;
    }
    working = `${beforeObj}${objBody}${afterObj}`;
  }

  for (const { ph, xml } of placeholders) {
    working = working.split(ph).join(xml);
  }

  return {
    ok: true,
    xml: (hasBom ? '\uFEFF' : '') + working,
    cultures,
    blockTitleInjected,
    blockCommentInjected,
    networksInjected,
  };
}

function parseMultilingualTextsFromObjectListBody(body) {
  const result = { title: {}, comment: {} };
  if (!body) return result;
  const mlRe = /<MultilingualText\b[^>]*CompositionName="(Title|Comment)"[^>]*>([\s\S]*?)<\/MultilingualText>/gi;
  let m;
  while ((m = mlRe.exec(body)) !== null) {
    const kind = m[1].toLowerCase();
    const target = kind === 'title' ? result.title : result.comment;
    const itemRe = /<MultilingualTextItem\b[^>]*>([\s\S]*?)<\/MultilingualTextItem>/gi;
    let im;
    while ((im = itemRe.exec(m[2])) !== null) {
      const cm = /<Culture>([^<]*)<\/Culture>/i.exec(im[1]);
      const tm = /<Text>([\s\S]*?)<\/Text>/i.exec(im[1]);
      if (cm && tm) {
        const culture = unescapeXmlText(cm[1]).trim();
        const textVal = unescapeXmlText(tm[1]);
        if (culture && textVal) target[culture] = textVal;
      }
    }
  }
  return result;
}

function extractSimaticMlMultilingualTexts(xmlText) {
  const src = String(xmlText || '').replace(/^\uFEFF/, '');
  const cuMatches = [...src.matchAll(/<SW\.Blocks\.CompileUnit\b[^>]*>[\s\S]*?<\/SW\.Blocks\.CompileUnit>/g)];
  const networks = cuMatches.map((m, idx) => {
    const cuXml = m[0];
    const attrEnd = cuXml.indexOf('</AttributeList>');
    const span = findTopLevelObjectListSpan(cuXml, attrEnd >= 0 ? attrEnd + '</AttributeList>'.length : 0);
    const body = span && !span.selfClosing ? cuXml.slice(span.innerStart, span.innerEnd) : '';
    const parsed = parseMultilingualTextsFromObjectListBody(body);
    return { index: idx, title: parsed.title, comment: parsed.comment };
  });

  const withoutCus = src.replace(/<SW\.Blocks\.CompileUnit\b[^>]*>[\s\S]*?<\/SW\.Blocks\.CompileUnit>/g, '');
  const blkMatch = /<SW\.Blocks\.(?:FB|FC|OB)\b[^>]*>/i.exec(withoutCus);
  let blockParsed = { title: {}, comment: {} };
  if (blkMatch) {
    const blkStart = blkMatch.index + blkMatch[0].length;
    const attrEnd = withoutCus.indexOf('</AttributeList>', blkStart);
    const span = findTopLevelObjectListSpan(withoutCus, attrEnd >= 0 ? attrEnd + '</AttributeList>'.length : blkStart);
    if (span && !span.selfClosing) {
      blockParsed = parseMultilingualTextsFromObjectListBody(withoutCus.slice(span.innerStart, span.innerEnd));
    }
  }

  return {
    title: blockParsed.title,
    comment: blockParsed.comment,
    networks,
  };
}

function normalizeMultiText(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return null;
    return { zh: t, en: t };
  }
  if (isPlainObject(raw)) {
    const zh = raw.zh !== undefined ? String(raw.zh).trim() : raw['zh-CN'] !== undefined ? String(raw['zh-CN']).trim() : '';
    const en = raw.en !== undefined ? String(raw.en).trim() : raw['en-US'] !== undefined ? String(raw['en-US']).trim() : '';
    if (!zh && !en) return null;
    return { zh: zh || en, en: en || zh };
  }
  throw new Error('title / comment 必须是字符串或 { zh, en } 对象。');
}

function yamlQuote(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function buildS7ResYaml(entries) {
  if (!entries.length) return '<root />';
  const lines = ['MultiLingualTexts:'];
  for (const e of entries) {
    lines.push(`  - id: ${e.id}`);
    lines.push(`    zh-CN: ${yamlQuote(e.zh)}`);
    lines.push(`    en-US: ${yamlQuote(e.en)}`);
  }
  return lines.join('\n') + '\n';
}

function formatVarDecl(cleanVar, rawDecl) {
  if (typeof rawDecl === 'string') {
    const cleanType = checkTypeExpr(rawDecl, cleanVar);
    return `${cleanVar} : ${cleanType};`;
  }
  if (isPlainObject(rawDecl)) {
    const typeRaw = rawDecl.type !== undefined ? rawDecl.type : rawDecl.dataType;
    const cleanType = checkTypeExpr(typeRaw, `${cleanVar}.type`);
    const defVal = rawDecl.default !== undefined ? rawDecl.default : rawDecl.value;
    if (defVal !== undefined && defVal !== null && String(defVal).trim() !== '') {
      const cleanDef = checkAtom(defVal, `${cleanVar}.default`);
      return `${cleanVar} : ${cleanType} := ${cleanDef};`;
    }
    return `${cleanVar} : ${cleanType};`;
  }
  throw new Error(`变量 ${cleanVar} 的类型定义必须是字符串或 { type, default? } 对象。`);
}

function renderLadBlock(spec, opts = {}) {
  if (!isPlainObject(spec)) {
    throw new Error('spec 必须是对象。');
  }
  const dialect = resolveDialect(spec, opts);
  const name = checkBlockName(spec.name, 'name');
  const kind = String(spec.kind || 'FB').toUpperCase();
  if (kind !== 'FB' && kind !== 'FC' && kind !== 'OB') {
    throw new Error('kind 目前仅支持 FB、FC 或 OB。');
  }
  const returnType = kind === 'FC' ? checkTypeExpr(spec.return_type || 'Void', 'return_type') : null;
  const header =
    kind === 'FB'
      ? `FUNCTION_BLOCK "${name}"`
      : kind === 'FC'
        ? `FUNCTION "${name}" : ${returnType}`
        : `ORGANIZATION_BLOCK "${name}"`;
  const footer =
    kind === 'FB' ? 'END_FUNCTION_BLOCK' : kind === 'FC' ? 'END_FUNCTION' : 'END_ORGANIZATION_BLOCK';

  const mlcEntries = [];
  const warnings = [];
  const multilingualMeta = extractMultilingualMeta(spec);
  const blockTitle = multilingualMeta.blockTitle;
  const blockComment = multilingualMeta.blockComment;
  const hasAnyTitle = multilingualMeta.hasAny;

  if (dialect === 'v20' && hasAnyTitle) {
    warnings.push(
      'TIA V20 .s7dcl 不兼容 V21 YAML .s7res 多语言标题，.s7res 将使用 <root /> 占位；通过 Gateway D d_write_block 写入时将自动通过 SimaticML XML 注入中文标题与注释。'
    );
  }

  const headerProps = [];
  if (dialect === 'v21') {
    if (blockComment) {
      mlcEntries.push({ id: 'MLC_BLK_CMT', ...blockComment });
      headerProps.push('    S7_BlockComment := "MLC_BLK_CMT";');
    }
    if (blockTitle) {
      mlcEntries.push({ id: 'MLC_BLK_TITLE', ...blockTitle });
      headerProps.push('    S7_BlockTitle := "MLC_BLK_TITLE";');
    }
    headerProps.push('    S7_Optimized := "TRUE";', '    S7_PreferredLanguage := "LAD";', '    S7_Version := "0.1"');
  }

  const lines =
    dialect === 'v20'
      ? ['{ S7_Optimized := "TRUE"; S7_Language := "LAD" }', header]
      : ['{', ...headerProps, '}', header];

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
      if (RESERVED_VAR_NAMES.has(lower)) {
        throw new Error(`变量名 "${cleanVar}" 与 TIA LAD 使能端保留字（EN/ENO）冲突，请改用如 enableCmd / runEnable。`);
      }
      if (declared.has(lower)) {
        throw new Error(`接口变量重名：${cleanVar}`);
      }
      declared.add(lower);
      lines.push(`        ${formatVarDecl(cleanVar, dataType)}`);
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
    const netLang = String(net.language || 'LAD').toUpperCase();
    if (netLang !== 'LAD' && netLang !== 'SCL') {
      throw new Error(`network ${nIdx + 1} 不支持的语言 ${JSON.stringify(net.language)}（可选 LAD 或 SCL）。`);
    }
    if (netLang === 'SCL') {
      if (dialect === 'v20') {
        throw new Error(
          `network ${nIdx + 1} 使用了混合 SCL 网络，但 TIA V20 ImportFromDocuments 不支持 LAD/SCL 混合块；请改用纯 LAD 原语，或将复杂算法拆到独立 SCL FB/FC 后在 LAD 中调用。`
        );
      }
      if (typeof net.code !== 'string' || !net.code.trim()) {
        throw new Error(`network ${nIdx + 1}（SCL）必须提供非空 code 字符串。`);
      }
    }

    const netProps = [`        S7_Language := "${netLang}"`];
    if (dialect === 'v21') {
      const nt = normalizeMultiText(net.title);
      const nc = normalizeMultiText(net.comment);
      if (nc) {
        const cid = `MLC_NET${nIdx + 1}_CMT`;
        mlcEntries.push({ id: cid, ...nc });
        netProps[0] += ';';
        netProps.push(`        S7_NetworkComment := "${cid}"`);
      }
      if (nt) {
        const tid = `MLC_NET${nIdx + 1}_TITLE`;
        mlcEntries.push({ id: tid, ...nt });
        netProps[netProps.length - 1] += ';';
        netProps.push(`        S7_NetworkTitle := "${tid}"`);
      }
    }

    if (netProps.length === 1) {
      lines.push(`    { S7_Language := "${netLang}" }`, '    NETWORK');
    } else {
      lines.push('    {', ...netProps, '    }', '    NETWORK');
    }

    if (netLang === 'SCL') {
      for (const codeLine of net.code.replace(/\r\n/g, '\n').split('\n')) {
        lines.push(`        ${codeLine}`);
      }
      lines.push('    END_NETWORK');
      continue;
    }

    const rungs = net.rungs;
    if (!Array.isArray(rungs) || rungs.length === 0) {
      throw new Error(`network ${nIdx + 1} 的 rungs 必须是非空数组。`);
    }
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
        lines.push(`            ${renderStep(step, dialect)}`);
      }
      const endSuffix =
        rung.end !== undefined && rung.end !== null ? ` ${renderWire(rung.end, 'rung.end')}` : '';
      lines.push(`        END_RUNG${endSuffix}`);
    }
    lines.push('    END_NETWORK');
  }

  lines.push(footer);
  return {
    name,
    kind,
    dialect,
    hasMultilingualMeta: hasAnyTitle,
    multilingualMeta,
    s7dcl: lines.join('\n') + '\n',
    resContent: dialect === 'v21' ? buildS7ResYaml(mlcEntries) : '<root />',
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function validateLadSpec(spec, opts = {}) {
  return renderLadBlock(spec, opts);
}

/* ------------------------------------------------------------------ */
/* .s7dcl 静态防崩溃守卫与工业反模式检查                               */
/* ------------------------------------------------------------------ */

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

  let lastBraceBody = null;
  let networkIndex = 0;
  let i = 0;
  const n = masked.length;
  while (i < n) {
    if (masked[i] === '{') {
      const close = masked.indexOf('}', i + 1);
      if (close < 0) break;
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

function collectTempVarsFromS7dcl(cleaned) {
  const temps = new Set();
  const re = /\bVAR_TEMP\b([\s\S]*?)\bEND_VAR\b/gi;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    for (const ln of m[1].split(/\r?\n/)) {
      const dm = ln.match(/^\s*(?:"([^"]+)"|([A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*))\s*:/);
      if (dm) temps.add((dm[1] || dm[2]).trim().toLowerCase());
    }
  }
  return temps;
}

function validateS7dclSource(content, opts = {}) {
  const errors = [];
  const warnings = [];
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, errors: ['.s7dcl 内容不能为空。'], warnings };
  }

  const cleaned = stripS7dclComments(content);

  // 规则 1：S7_NetworkTitle / S7_BlockTitle 不允许直接内联非 ASCII 中文
  const titleRe = /\b(S7_NetworkTitle|S7_BlockTitle|S7_BlockComment|S7_NetworkComment)\s*:=\s*"([^"\r\n]*)"/gi;
  const mlcIds = new Set();
  let tm;
  while ((tm = titleRe.exec(cleaned)) !== null) {
    const prop = tm[1];
    const val = tm[2].trim();
    if (/^MLC_/i.test(val)) {
      mlcIds.add(val);
    } else if (HAS_NON_ASCII_RE.test(val)) {
      errors.push(
        `${prop} 不能直接内联中文/非 ASCII 文本（${JSON.stringify(val)}），TIA 会静默导入 0 个块；请改用 "MLC_*" 引用并配对 .s7res。`
      );
    }
  }

  if (mlcIds.size > 0 && opts && opts.resContent !== undefined) {
    const resTxt = String(opts.resContent || '').replace(/^\uFEFF/, '');
    for (const id of mlcIds) {
      const hasYaml = new RegExp(`id\\s*:\\s*['"]?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\b`).test(resTxt);
      const hasXml = new RegExp(`name\\s*=\\s*['"]${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(resTxt);
      if (!hasYaml && !hasXml) {
        errors.push(`.s7dcl 引用了 "${id}"，但配对的 .s7res 中未定义该 MLC ID。`);
      }
    }
  }

  // V20 块头语言提示
  if (opts && opts.dialect === 'v20') {
    const beforeBlock = cleaned.split(/\b(?:FUNCTION_BLOCK|FUNCTION|ORGANIZATION_BLOCK)\b/i)[0] || '';
    if (/\bS7_PreferredLanguage\b/i.test(beforeBlock) && !/\bS7_Language\b/i.test(beforeBlock)) {
      warnings.push('检测到块头使用 S7_PreferredLanguage 而缺少 S7_Language := "LAD"；TIA V20 会报 Block Language is not defined。');
    }
  }

  // 规则 2：若存在 NETWORK，每个 NETWORK 前必须紧跟 { S7_Language := ... }
  checkNetworkLanguagePragmas(cleaned, errors);

  // 规则 3 & 4：按 NETWORK 校验 RUNG 的 wire# 拓扑、% 绝对地址、Norm_X 崩溃指令与工业逻辑警告
  const masked = maskQuotedStrings(cleaned);
  const netRe = /\bNETWORK\b([\s\S]*?)\bEND_NETWORK\b/gi;
  const tempVars = collectTempVarsFromS7dcl(cleaned);
  const coilOps = new Set();
  const srOps = new Set();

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

      const bodyAbsStart = netBodyOffset + rm.index + 'RUNG'.length + startLine.length + newlineStr.length;
      const rungRawBody = cleaned.slice(bodyAbsStart, bodyAbsStart + rungMaskedBody.length);

      // 规则 4：禁止 % 绝对地址
      const absAddrRe = /"(%[^"\r\n]+)"|(?:^|[\s(,:=])(%[A-Za-z][A-Za-z0-9_.]*)/g;
      let am;
      while ((am = absAddrRe.exec(rungRawBody)) !== null) {
        const addr = am[1] || am[2];
        errors.push(
          `${label} 包含绝对地址 ${JSON.stringify(addr)}：SIMATIC SD (.s7dcl) 导入只接受 PLC 符号变量（如 "Tag"）或局部变量 #Var，请先在变量表定义符号。`
        );
      }

      // 崩溃拦截：Norm_X 在 TIA V20 会引起进程崩溃
      if (/\bNorm_X\s*(?:\{|\()/i.test(rungRawBody)) {
        errors.push(`${label} 包含 Norm_X，在 TIA V20 .s7dcl 中会导致 Portal 崩溃，请改用 Normalize。`);
      }

      // 工业警告：VAR_TEMP 边沿存储位
      const edgeRe = /\b(?:PBox|NBox|P_Trig|N_Trig)\s*\(\s*#([A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)\s*\)/gi;
      let em;
      while ((em = edgeRe.exec(rungRawBody)) !== null) {
        if (tempVars.has(em[1].toLowerCase())) {
          warnings.push(`${label}: 边沿存储位 #${em[1]} 声明在 VAR_TEMP（每周期清零导致边沿丢失），建议移至 Static (VAR)。`);
        }
      }

      // 工业警告：同一变量混用 Coil 与 S_Coil/R_Coil
      const coilRe = /\b(Coil|I_Coil|S_Coil|R_Coil)\s*\(\s*([^()\r\n]+?)\s*\)/gi;
      let cm;
      while ((cm = coilRe.exec(rungRawBody)) !== null) {
        const kind = cm[1].toLowerCase();
        const op = cm[2].trim();
        if (kind === 'coil' || kind === 'i_coil') coilOps.add(op);
        else srOps.add(op);
      }
    }
  }

  for (const op of coilOps) {
    if (srOps.has(op)) {
      warnings.push(`操作数 ${op} 同时被 Coil/I_Coil 与 S_Coil/R_Coil 驱动，后执行的普通线圈可能覆写置位/复位状态。`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

/* ------------------------------------------------------------------ */
/* 离线 ASCII 梯形图预览（供 d_analyze preview_lad 使用）              */
/* ------------------------------------------------------------------ */

function splitBalancedStatements(rungBody) {
  const tokens = [];
  let cur = '';
  let depthParen = 0;
  let depthBrace = 0;
  let quote = '';
  for (let i = 0; i < rungBody.length; i++) {
    const ch = rungBody[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')' && depthParen > 0) depthParen--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}' && depthBrace > 0) depthBrace--;

    if ((ch === '\n' || ch === '\r') && depthParen === 0 && depthBrace === 0) {
      if (cur.trim()) tokens.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) tokens.push(cur.trim());
  return tokens;
}

function formatLadderAtom(stmt) {
  const s = stmt.replace(/\s+/g, ' ').trim();
  let m;
  if ((m = s.match(/^Contact\(\s*(.+?)\s*\)$/i))) return `[ ${m[1]} ]`;
  if ((m = s.match(/^I_Contact\(\s*(.+?)\s*\)$/i))) return `[/ ${m[1]} ]`;
  if (/^Not\(\s*\)$/i.test(s)) return `[NOT]`;
  if ((m = s.match(/^(PBox|NBox|P_Trig|N_Trig)\(\s*(.+?)\s*\)$/i))) return `[${m[1]} ${m[2]}]`;
  if ((m = s.match(/^Coil\(\s*(.+?)\s*\)$/i))) return `( ${m[1]} )`;
  if ((m = s.match(/^I_Coil\(\s*(.+?)\s*\)$/i))) return `(/ ${m[1]} )`;
  if ((m = s.match(/^S_Coil\(\s*(.+?)\s*\)$/i))) return `(S ${m[1]} )`;
  if ((m = s.match(/^R_Coil\(\s*(.+?)\s*\)$/i))) return `(R ${m[1]} )`;
  if ((m = s.match(/^wire#(.+)$/i))) return `+-(${m[1]})`;
  const compact = s.replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim();
  return `[${compact}]`;
}

function renderLadAsciiPreview(input) {
  let s7dcl = '';
  let blockName = 'Unknown';
  let kind = 'FB';

  if (isPlainObject(input)) {
    const rendered = renderLadBlock(input, { dialect: input.dialect || 'v20' });
    s7dcl = rendered.s7dcl;
    blockName = rendered.name;
    kind = rendered.kind;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{') && /"networks"\s*:/.test(trimmed)) {
      const parsed = JSON.parse(trimmed);
      const rendered = renderLadBlock(parsed, { dialect: parsed.dialect || 'v20' });
      s7dcl = rendered.s7dcl;
      blockName = rendered.name;
      kind = rendered.kind;
    } else {
      s7dcl = trimmed;
      const hm = s7dcl.match(/^\s*(ORGANIZATION_BLOCK|FUNCTION_BLOCK|FUNCTION)\s+"([^"]+)"/im);
      if (hm) {
        kind = hm[1].toUpperCase() === 'FUNCTION_BLOCK' ? 'FB' : hm[1].toUpperCase() === 'FUNCTION' ? 'FC' : 'OB';
        blockName = hm[2];
      }
    }
  } else {
    throw new Error('renderLadAsciiPreview 需要 .s7dcl 文本或 lad-spec JSON 对象。');
  }

  const cleaned = stripS7dclComments(s7dcl);
  const netRe = /\bNETWORK\b([\s\S]*?)\bEND_NETWORK\b/gi;
  const networks = [];
  let nm;
  let netIdx = 0;

  while ((nm = netRe.exec(cleaned)) !== null) {
    netIdx++;
    const body = nm[1];
    const rungRe = /\bRUNG\b([^\r\n]*)\r?\n([\s\S]*?)\bEND_RUNG\b([^\r\n]*)/gi;
    const rungLines = [];
    let rm;
    while ((rm = rungRe.exec(body)) !== null) {
      const startMatch = (rm[1] || '').match(/\bwire#([^\s;,()]+)/i);
      const endMatch = (rm[4] || '').match(/\bwire#([^\s;,()]+)/i);
      const startW = startMatch ? startMatch[1] : 'powerrail';
      const endW = endMatch ? endMatch[1] : null;
      const stmts = splitBalancedStatements(rm[2] || '').filter((x) => !/^\{/.test(x));
      const chain = stmts.map(formatLadderAtom).join('---');
      const left = startW === 'powerrail' ? '|---' : `  (${startW})+---`;
      const right = endW ? `---+(${endW})` : '---|';
      rungLines.push(`${left}${chain}${right}`);
    }
    if (rungLines.length === 0) {
      networks.push({ network: netIdx, language: 'SCL', lines: body.trim().split(/\r?\n/) });
    } else {
      networks.push({ network: netIdx, language: 'LAD', lines: rungLines });
    }
  }

  const ascii = [
    `=== ${kind} "${blockName}" (${networks.length} networks) ===`,
    ...networks.flatMap((n) => [`--- Network ${n.network} [${n.language}] ---`, ...n.lines]),
  ].join('\n');

  return { blockName, kind, networkCount: networks.length, networks, ascii };
}

module.exports = {
  renderLadBlock,
  validateLadSpec,
  validateS7dclSource,
  stripS7dclComments,
  renderLadAsciiPreview,
  extractMultilingualMeta,
  injectSimaticMlMultilingualTexts,
  extractSimaticMlMultilingualTexts,
};
