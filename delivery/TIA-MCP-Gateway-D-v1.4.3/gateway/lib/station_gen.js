'use strict';
/*
 * gateway/lib/station_gen.js — 零第三方依赖 S7-1500 整站工程自动综合器与 PLCSIM 验收脚本生成器。
 *
 * 复用现有资产：
 *  - gateway/lib/xlsx_io.js         : Excel (.xlsx/.csv) 解析与前置防呆强校验
 *  - gateway/lib/lad_builder.js     : V20 LAD JSON -> .s7dcl 编译与防崩静态守卫
 *  - gateway/templates/golden/      : 0E/0W 验证通过的 tia-golden-blocks (UDT + SCL)
 *
 * 生成内容（严格遵循拓扑依赖顺序）：
 *  1. 分组 PLC 变量表 JSON (PlcBuildAndImport kind=tagtable)
 *  2. 黄金 UDT XML (UDT_HMI_DualEStop / MotorRevCtrl / CylinderCtrl / AnalogScale)
 *  3. 全局 DB (.scl): DB_StationIO / DB_StationHMI / DB_StationCtrl / DB_HMI_Alarms(非优化)
 *  4. 黄金 SCL 功能块 (.scl): FB_DualEStopInterlock / FB_MotorRevCtrl / FB_CylinderCtrl / FC_AnalogScaleAlarm
 *  5. 整站 LAD 功能块 (lad-spec JSON, dialect=v20, 带完整中文标题/注释): FB_StationInterlock_LAD / FB_StationSeq_LAD
 *  6. 背景 DB (.scl): IDB_EStop / IDB_Mxx / IDB_CYLxx / IDB_StationInterlock / IDB_StationSeq
 *  7. 整站 SCL 映射与调度块 (.scl): FC_IO_InputMap / FC_EquipmentCall / FC_IO_OutputMap
 *  8. 主循环 OB1 (lad-spec JSON, dialect=v20, 6段清晰中文标题调用链)
 *  9. WinCC Unified V20 离散报警与 HMI 变量表 (基于非优化 DB_HMI_Alarms 偏移自动生成)
 * 10. PLCSIM Advanced V7.0 整站闭环验收 Harness (7 大真实工况与故障场景，输出 62 字节 DB_TestSummary)
 */

const fs = require('fs');
const path = require('path');
const { parseAndValidateIo } = require('./xlsx_io');
const { renderLadBlock, validateS7dclSource } = require('./lad_builder');

const TEMPLATES_DIR = path.resolve(__dirname, '..', 'templates', 'golden');

function stripLeadingSclComments(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF+/, '');
  let idx = 0;
  while (idx < text.length) {
    const slice = text.slice(idx);
    const ws = /^\s+/.exec(slice);
    if (ws) {
      idx += ws[0].length;
      continue;
    }
    const ln = /^\/\/[^\r\n]*/.exec(slice);
    if (ln) {
      idx += ln[0].length;
      continue;
    }
    const blk = /^\(\*[\s\S]*?\*\)/.exec(slice);
    if (blk) {
      idx += blk[0].length;
      continue;
    }
    break;
  }
  const rest = text.slice(idx);
  if (/^(?:DATA_BLOCK|FUNCTION_BLOCK|FUNCTION|ORGANIZATION_BLOCK|TYPE)\b/i.test(rest)) {
    return rest;
  }
  return text;
}

function loadGoldenTemplate(kind, fileName) {
  const full = path.join(TEMPLATES_DIR, kind, fileName);
  if (!fs.existsSync(full)) {
    throw new Error(`缺少内置黄金模板文件：${full}`);
  }
  const raw = fs.readFileSync(full, 'utf8').replace(/^\uFEFF+/, '');
  return kind === 'scl' ? stripLeadingSclComments(raw) : raw;
}

function toSafeAsciiId(raw, prefix = 'EQ') {
  const s = String(raw || '').trim();
  const ascii = s.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (ascii && /^[A-Za-z]/.test(ascii)) return ascii.slice(0, 24);
  if (ascii) return `${prefix}_${ascii}`.slice(0, 24);
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  return `${prefix}_${hash.toString(16).toUpperCase().slice(0, 6)}`;
}

function fmtReal(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0.0';
  const s = Number.isInteger(n) ? `${n}.0` : String(Number(n.toFixed(4)));
  return s.includes('.') ? s : `${s}.0`;
}

function quotePlcTag(name) {
  return `"${String(name).replace(/"/g, '')}"`;
}

function normalizeProcessSpec(rawSpec, equipment) {
  const spec = rawSpec && typeof rawSpec === 'object' ? rawSpec : {};
  const motors = equipment.motors;
  const cylinders = equipment.cylinders;

  const defaultFeedMotor = motors[0] ? motors[0].safeId : '';
  const defaultProcessMotor = motors[1] ? motors[1].safeId : defaultFeedMotor;
  const defaultClampCyl = cylinders[0] ? cylinders[0].safeId : '';
  const defaultSortCyl = cylinders[1] ? cylinders[1].safeId : defaultClampCyl;

  const findSafeId = (candidate, list, fallback) => {
    if (!candidate) return fallback;
    const hit = list.find(
      (x) => x.id.toLowerCase() === String(candidate).toLowerCase() || x.safeId.toLowerCase() === String(candidate).toLowerCase()
    );
    return hit ? hit.safeId : fallback;
  };

  const steps = spec.steps && typeof spec.steps === 'object' ? spec.steps : {};
  return {
    stationName: String(spec.stationName || spec.projectName || 'AutoLine_S7_1500').trim(),
    plcName: String(spec.plcName || 'PLC_1').trim(),
    cpuMlfb: String(spec.cpuMlfb || '6ES7 513-1AM03-0AB0').trim(),
    cpuVersion: String(spec.cpuVersion || 'V3.1').trim(),
    plcIp: String(spec.plcIp || '192.168.250.10').trim(),
    feedTimeMs: Number.isFinite(Number(steps.feedTimeMs)) ? Number(steps.feedTimeMs) : 300,
    processTimeMs: Number.isFinite(Number(steps.processTimeMs)) ? Number(steps.processTimeMs) : 400,
    sortTimeMs: Number.isFinite(Number(steps.sortTimeMs)) ? Number(steps.sortTimeMs) : 300,
    feedMotorId: findSafeId(steps.feedMotor, motors, defaultFeedMotor),
    processMotorId: findSafeId(steps.processMotor, motors, defaultProcessMotor),
    clampCylinderId: findSafeId(steps.clampCylinder, cylinders, defaultClampCyl),
    sortCylinderId: findSafeId(steps.sortCylinder, cylinders, defaultSortCyl),
    processDescription: String(spec.description || spec.processDescription || '标准产线自动上料、加工夹紧、分拣与批次计数工艺').trim(),
  };
}

function assignSafeEquipmentIds(equipment) {
  const used = new Set();
  const alloc = (raw, prefix, idx) => {
    let base = toSafeAsciiId(raw, `${prefix}${idx + 1}`);
    if (!used.has(base.toLowerCase())) {
      used.add(base.toLowerCase());
      return base;
    }
    const uniq = `${base}_${idx + 1}`;
    used.add(uniq.toLowerCase());
    return uniq;
  };
  equipment.motors.forEach((m, i) => {
    m.safeId = alloc(m.id, 'M', i);
  });
  equipment.cylinders.forEach((c, i) => {
    c.safeId = alloc(c.id, 'CYL', i);
  });
  equipment.analogs.forEach((a, i) => {
    a.safeId = alloc(a.id, 'AI', i);
  });
  equipment.analogOutputs.forEach((a, i) => {
    a.safeId = alloc(a.id, 'AO', i);
  });
}

function buildDbStationIoScl(equipment) {
  const lines = [
    'DATA_BLOCK "DB_StationIO"',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    'NON_RETAIN',
    '   VAR',
    '      di_EStopCh1 : Bool := FALSE;',
    '      di_EStopCh2 : Bool := FALSE;',
    '      di_SafetyGateOk : Bool := TRUE;',
    '      di_EdmFeedbackOk : Bool := TRUE;',
    '      di_SafetyReset : Bool := FALSE;',
    '      di_StartBtn : Bool := FALSE;',
    '      di_StopBtnNC : Bool := TRUE;',
    '      di_FaultResetBtn : Bool := FALSE;',
    '      di_AutoModeSw : Bool := TRUE;',
    '      di_AirPressureOk : Bool := TRUE;',
    '      do_LampRun : Bool := FALSE;',
    '      do_LampFault : Bool := FALSE;',
    '      do_LampReady : Bool := FALSE;',
  ];

  for (const m of equipment.motors) {
    lines.push(`      di_${m.safeId}_OverloadNC : Bool := TRUE;`);
    lines.push(`      di_${m.safeId}_FbkFwd : Bool := FALSE;`);
    lines.push(`      di_${m.safeId}_FbkRev : Bool := FALSE;`);
    lines.push(`      do_${m.safeId}_Fwd : Bool := FALSE;`);
    lines.push(`      do_${m.safeId}_Rev : Bool := FALSE;`);
  }
  for (const c of equipment.cylinders) {
    lines.push(`      di_${c.safeId}_ExtLim : Bool := FALSE;`);
    lines.push(`      di_${c.safeId}_RetLim : Bool := TRUE;`);
    lines.push(`      do_${c.safeId}_Ext : Bool := FALSE;`);
    lines.push(`      do_${c.safeId}_Ret : Bool := FALSE;`);
  }
  for (const a of equipment.analogs) {
    lines.push(`      ai_${a.safeId}_Raw : Int := 0;`);
  }
  for (const ao of equipment.analogOutputs) {
    lines.push(`      ao_${ao.safeId}_Raw : Int := 0;`);
  }
  equipment.processSensors.forEach((s, idx) => {
    lines.push(`      di_Proc_${toSafeAsciiId(s.tagName, `S${idx + 1}`)} : Bool := FALSE;`);
  });
  equipment.auxOutputs.forEach((o, idx) => {
    lines.push(`      do_Aux_${toSafeAsciiId(o.tagName, `Q${idx + 1}`)} : Bool := FALSE;`);
  });

  lines.push('   END_VAR', 'BEGIN', 'END_DATA_BLOCK', '');
  return lines.join('\r\n');
}

function buildDbStationHmiScl(equipment) {
  const decls = ['      hmiEStop : "UDT_HMI_DualEStop";'];
  const inits = ['   hmiEStop.tDiscrepancyTime := T#200ms;'];

  for (const m of equipment.motors) {
    decls.push(`      hmi_${m.safeId} : "UDT_HMI_MotorRevCtrl";`);
    inits.push(`   hmi_${m.safeId}.tFeedbackTimeout := T#2s;`);
    inits.push(`   hmi_${m.safeId}.tReverseDeadband := T#1s;`);
  }
  for (const c of equipment.cylinders) {
    decls.push(`      hmi_${c.safeId} : "UDT_HMI_CylinderCtrl";`);
    inits.push(`   hmi_${c.safeId}.tTimeoutSV := T#3s;`);
  }
  for (const a of equipment.analogs) {
    decls.push(`      hmi_${a.safeId} : "UDT_HMI_AnalogScale";`);
    inits.push(`   hmi_${a.safeId}.rRawMin := ${fmtReal(a.rawMin)};`);
    inits.push(`   hmi_${a.safeId}.rRawMax := ${fmtReal(a.rawMax)};`);
    inits.push(`   hmi_${a.safeId}.rEngMin := ${fmtReal(a.engMin)};`);
    inits.push(`   hmi_${a.safeId}.rEngMax := ${fmtReal(a.engMax)};`);
    inits.push(`   hmi_${a.safeId}.rLimitLL := ${fmtReal(a.alarmLL)};`);
    inits.push(`   hmi_${a.safeId}.rLimitL := ${fmtReal(a.alarmL)};`);
    inits.push(`   hmi_${a.safeId}.rLimitH := ${fmtReal(a.alarmH)};`);
    inits.push(`   hmi_${a.safeId}.rLimitHH := ${fmtReal(a.alarmHH)};`);
  }

  return [
    'DATA_BLOCK "DB_StationHMI"',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    'NON_RETAIN',
    '   VAR',
    ...decls,
    '   END_VAR',
    'BEGIN',
    ...inits,
    'END_DATA_BLOCK',
    '',
  ].join('\r\n');
}

function buildDbStationCtrlScl(equipment) {
  const vars = [
    '      bScanAlwaysOn : Bool := TRUE;',
    '      bSafetyEnable : Bool := FALSE;',
    '      bWaitReset : Bool := FALSE;',
    '      bEStopDiscrepancy : Bool := FALSE;',
    '      bEStopError : Bool := FALSE;',
    '      wEStopStatus : Word := 16#0000;',
    '      bProcessInterlockOk : Bool := FALSE;',
    '      bSystemReady : Bool := FALSE;',
    '      bSystemRunning : Bool := FALSE;',
    '      bSystemFault : Bool := FALSE;',
    '      bAnyMotorFault : Bool := FALSE;',
    '      bAnyCylFault : Bool := FALSE;',
    '      bAnyAnalogHH : Bool := FALSE;',
    '      bAnyAnalogWireFault : Bool := FALSE;',
    '      iSeqStep : Int := 0;',
    '      iBatchCount : Int := 0;',
    '      bClearCount : Bool := FALSE;',
  ];

  for (const m of equipment.motors) {
    vars.push(`      bAutoFwd_${m.safeId} : Bool := FALSE;`);
    vars.push(`      bAutoRev_${m.safeId} : Bool := FALSE;`);
    vars.push(`      bRunning_${m.safeId} : Bool := FALSE;`);
    vars.push(`      bFault_${m.safeId} : Bool := FALSE;`);
    vars.push(`      wStatus_${m.safeId} : Word := 16#0000;`);
  }
  for (const c of equipment.cylinders) {
    vars.push(`      bAutoExt_${c.safeId} : Bool := FALSE;`);
    vars.push(`      bAutoRet_${c.safeId} : Bool := FALSE;`);
    vars.push(`      bExtPos_${c.safeId} : Bool := FALSE;`);
    vars.push(`      bRetPos_${c.safeId} : Bool := FALSE;`);
    vars.push(`      bFault_${c.safeId} : Bool := FALSE;`);
    vars.push(`      wStatus_${c.safeId} : Word := 16#0000;`);
  }
  for (const a of equipment.analogs) {
    vars.push(`      rScaled_${a.safeId} : Real := 0.0;`);
    vars.push(`      bAlarmHH_${a.safeId} : Bool := FALSE;`);
    vars.push(`      bAlarmH_${a.safeId} : Bool := FALSE;`);
    vars.push(`      bAlarmL_${a.safeId} : Bool := FALSE;`);
    vars.push(`      bAlarmLL_${a.safeId} : Bool := FALSE;`);
    vars.push(`      bFault_${a.safeId} : Bool := FALSE;`);
    vars.push(`      wStatus_${a.safeId} : Word := 16#0000;`);
  }

  return [
    'DATA_BLOCK "DB_StationCtrl"',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    'NON_RETAIN',
    '   VAR',
    ...vars,
    '   END_VAR',
    'BEGIN',
    'END_DATA_BLOCK',
    '',
  ].join('\r\n');
}

function buildDbHmiAlarmsScl(equipment) {
  const vars = [
    '      wAlarmWord0 : Word := 16#0000;',
    '      wAlarmWord1 : Word := 16#0000;',
    '      bAnyFault : Bool := FALSE;',
    '      bEStopTripped : Bool := FALSE;',
    '      bSafetyDiscrepancy : Bool := FALSE;',
  ];
  for (const m of equipment.motors) {
    vars.push(`      bFault_${m.safeId} : Bool := FALSE;`);
  }
  for (const c of equipment.cylinders) {
    vars.push(`      bFault_${c.safeId} : Bool := FALSE;`);
  }
  for (const a of equipment.analogs) {
    vars.push(`      bAlarmHH_${a.safeId} : Bool := FALSE;`);
    vars.push(`      bWireFault_${a.safeId} : Bool := FALSE;`);
  }

  return [
    'DATA_BLOCK "DB_HMI_Alarms"',
    "{ S7_Optimized_Access := 'FALSE' }",
    'VERSION : 0.1',
    'NON_RETAIN',
    '   VAR',
    ...vars,
    '   END_VAR',
    'BEGIN',
    'END_DATA_BLOCK',
    '',
  ].join('\r\n');
}

function buildFcIoInputMapScl(equipment, opts = {}) {
  const allowSimBypass = Boolean(opts && opts.allowSimBypass);
  const body = [
    'FUNCTION "FC_IO_InputMap" : Void',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      i_bEnable : Bool;',
    '   END_VAR',
    'BEGIN',
    allowSimBypass
      ? '    // 仅 PLCSIM 验证阶段使用的仿真输入映像开关（验证完后由正式生产版覆盖移除）'
      : '    // 生产安全版：无条件将 PLC 物理输入点表映像采集至 DB_StationIO（无仿真旁路开关）',
    allowSimBypass
      ? '    IF #i_bEnable AND (NOT "DB_StationVerify".bSimMode) THEN'
      : '    IF #i_bEnable THEN',
  ];

  const assignBool = (field, tag, fallback) => {
    body.push(`        "DB_StationIO".${field} := ${tag ? quotePlcTag(tag.tagName) : fallback};`);
  };

  assignBool('di_EStopCh1', equipment.safety.estopCh1, 'FALSE');
  assignBool('di_EStopCh2', equipment.safety.estopCh2, equipment.safety.estopCh1 ? quotePlcTag(equipment.safety.estopCh1.tagName) : 'FALSE');
  assignBool('di_SafetyGateOk', equipment.safety.safetyGate, 'TRUE');
  assignBool('di_EdmFeedbackOk', equipment.safety.edmFeedback, 'TRUE');
  assignBool('di_SafetyReset', equipment.safety.safetyReset || equipment.panel.faultResetBtn, 'FALSE');
  assignBool('di_StartBtn', equipment.panel.startBtn, 'FALSE');
  assignBool('di_StopBtnNC', equipment.panel.stopBtn, 'TRUE');
  assignBool('di_FaultResetBtn', equipment.panel.faultResetBtn || equipment.safety.safetyReset, 'FALSE');
  assignBool('di_AutoModeSw', equipment.panel.autoModeSw, 'TRUE');
  assignBool('di_AirPressureOk', equipment.panel.airPressureOk, 'TRUE');

  for (const m of equipment.motors) {
    assignBool(`di_${m.safeId}_OverloadNC`, m.overloadIn, 'TRUE');
    assignBool(`di_${m.safeId}_FbkFwd`, m.fbkFwdIn, 'FALSE');
    assignBool(`di_${m.safeId}_FbkRev`, m.fbkRevIn, 'FALSE');
  }
  for (const c of equipment.cylinders) {
    assignBool(`di_${c.safeId}_ExtLim`, c.extLimIn, 'FALSE');
    assignBool(`di_${c.safeId}_RetLim`, c.retLimIn, 'TRUE');
  }
  for (const a of equipment.analogs) {
    body.push(`        "DB_StationIO".ai_${a.safeId}_Raw := ${quotePlcTag(a.tag.tagName)};`);
  }
  equipment.processSensors.forEach((s, idx) => {
    body.push(`        "DB_StationIO".di_Proc_${toSafeAsciiId(s.tagName, `S${idx + 1}`)} := ${quotePlcTag(s.tagName)};`);
  });

  body.push('    END_IF;', 'END_FUNCTION', '');
  return body.join('\r\n');
}

function buildFcEquipmentCallScl(equipment) {
  const body = [
    'FUNCTION "FC_EquipmentCall" : Void',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      i_bEnable : Bool;',
    '   END_VAR',
    '   VAR_TEMP',
    '      tempAnyMotorFault : Bool;',
    '      tempAnyCylFault : Bool;',
    '      tempAnyAnalogHH : Bool;',
    '      tempAnyAnalogWire : Bool;',
    '      tempAlarmWord0 : Word;',
    '      tempAlarmWord1 : Word;',
    '      tempMaskBit : Word;',
    '   END_VAR',
    'BEGIN',
    '    // 初始化临时变量 (SE002)',
    '    #tempAnyMotorFault := FALSE;',
    '    #tempAnyCylFault := FALSE;',
    '    #tempAnyAnalogHH := FALSE;',
    '    #tempAnyAnalogWire := FALSE;',
    '    #tempAlarmWord0 := 16#0000;',
    '    #tempAlarmWord1 := 16#0000;',
    '    #tempMaskBit := 16#0001;',
    '',
    '    IF NOT #i_bEnable THEN',
    '        RETURN;',
    '    END_IF;',
    '',
    '    // 1. 急停与安全回路报警同步',
    '    "DB_HMI_Alarms".bEStopTripped := NOT "DB_StationCtrl".bSafetyEnable;',
    '    "DB_HMI_Alarms".bSafetyDiscrepancy := "DB_StationCtrl".bEStopDiscrepancy;',
    '    IF NOT "DB_StationCtrl".bSafetyEnable THEN',
    '        #tempAlarmWord0 := #tempAlarmWord0 OR WORD#16#0001;',
    '    END_IF;',
    '    IF "DB_StationCtrl".bEStopDiscrepancy THEN',
    '        #tempAlarmWord0 := #tempAlarmWord0 OR WORD#16#0002;',
    '    END_IF;',
    '',
  ];

  // Motors
  equipment.motors.forEach((m, idx) => {
    const bitVal = idx < 12 ? `16#${(1 << (idx + 2)).toString(16).toUpperCase().padStart(4, '0')}` : '16#0000';
    body.push(`    // 电机控制: ${m.id}`);
    body.push(`    "IDB_${m.safeId}"(`);
    body.push(`        eStopOk := "DB_StationCtrl".bSafetyEnable,`);
    body.push(`        thermalOk := "DB_StationIO".di_${m.safeId}_OverloadNC,`);
    body.push(`        interlockOk := "DB_StationCtrl".bProcessInterlockOk,`);
    body.push(`        autoMode := "DB_StationIO".di_AutoModeSw AND "DB_StationCtrl".bSystemRunning,`);
    body.push(`        autoFwdCmd := "DB_StationCtrl".bAutoFwd_${m.safeId},`);
    body.push(`        autoRevCmd := "DB_StationCtrl".bAutoRev_${m.safeId},`);
    body.push(`        fbkFwd := "DB_StationIO".di_${m.safeId}_FbkFwd,`);
    body.push(`        fbkRev := "DB_StationIO".di_${m.safeId}_FbkRev,`);
    body.push(`        useFeedback := ${m.useFeedback ? 'TRUE' : 'FALSE'},`);
    body.push(`        reset := "DB_StationIO".di_FaultResetBtn,`);
    body.push(`        contactorFwd => "DB_StationIO".do_${m.safeId}_Fwd,`);
    body.push(`        contactorRev => "DB_StationIO".do_${m.safeId}_Rev,`);
    body.push(`        running => "DB_StationCtrl".bRunning_${m.safeId},`);
    body.push(`        error => "DB_StationCtrl".bFault_${m.safeId},`);
    body.push(`        status => "DB_StationCtrl".wStatus_${m.safeId},`);
    body.push(`        ioHmi := "DB_StationHMI".hmi_${m.safeId}`);
    body.push(`    );`);
    body.push(`    "DB_HMI_Alarms".bFault_${m.safeId} := "DB_StationCtrl".bFault_${m.safeId};`);
    body.push(`    IF "DB_StationCtrl".bFault_${m.safeId} THEN`);
    body.push(`        #tempAnyMotorFault := TRUE;`);
    if (idx < 12) {
      body.push(`        #tempMaskBit := ${bitVal};`);
      body.push(`        #tempAlarmWord0 := #tempAlarmWord0 OR #tempMaskBit;`);
    }
    body.push(`    END_IF;`, '');
  });

  // Cylinders
  equipment.cylinders.forEach((c, idx) => {
    const bitVal = idx < 14 ? `16#${(1 << idx).toString(16).toUpperCase().padStart(4, '0')}` : '16#0000';
    body.push(`    // 气缸控制: ${c.id}`);
    body.push(`    "IDB_${c.safeId}"(`);
    body.push(`        eStopOk := "DB_StationCtrl".bSafetyEnable,`);
    body.push(`        autoMode := "DB_StationIO".di_AutoModeSw AND "DB_StationCtrl".bSystemRunning,`);
    body.push(`        autoExtendCmd := "DB_StationCtrl".bAutoExt_${c.safeId},`);
    body.push(`        autoRetractCmd := "DB_StationCtrl".bAutoRet_${c.safeId},`);
    body.push(`        interlockOk := "DB_StationCtrl".bProcessInterlockOk,`);
    body.push(`        sensorExtended := "DB_StationIO".di_${c.safeId}_ExtLim,`);
    body.push(`        sensorRetracted := "DB_StationIO".di_${c.safeId}_RetLim,`);
    body.push(`        doubleSolenoid := ${c.doubleSolenoid ? 'TRUE' : 'FALSE'},`);
    body.push(`        timeout := T#3s,`);
    body.push(`        reset := "DB_StationIO".di_FaultResetBtn,`);
    body.push(`        coilExtend => "DB_StationIO".do_${c.safeId}_Ext,`);
    body.push(`        coilRetract => "DB_StationIO".do_${c.safeId}_Ret,`);
    body.push(`        inExtendedPos => "DB_StationCtrl".bExtPos_${c.safeId},`);
    body.push(`        inRetractedPos => "DB_StationCtrl".bRetPos_${c.safeId},`);
    body.push(`        error => "DB_StationCtrl".bFault_${c.safeId},`);
    body.push(`        status => "DB_StationCtrl".wStatus_${c.safeId},`);
    body.push(`        ioHmi := "DB_StationHMI".hmi_${c.safeId}`);
    body.push(`    );`);
    body.push(`    "DB_HMI_Alarms".bFault_${c.safeId} := "DB_StationCtrl".bFault_${c.safeId};`);
    body.push(`    IF "DB_StationCtrl".bFault_${c.safeId} THEN`);
    body.push(`        #tempAnyCylFault := TRUE;`);
    if (idx < 14) {
      body.push(`        #tempMaskBit := ${bitVal};`);
      body.push(`        #tempAlarmWord1 := #tempAlarmWord1 OR #tempMaskBit;`);
    }
    body.push(`    END_IF;`, '');
  });

  // Analogs
  equipment.analogs.forEach((a) => {
    body.push(`    // 模拟量标定与报警: ${a.id}`);
    body.push(`    "FC_AnalogScaleAlarm"(`);
    body.push(`        rawInput := "DB_StationIO".ai_${a.safeId}_Raw,`);
    body.push(`        bipolar := ${a.bipolar ? 'TRUE' : 'FALSE'},`);
    body.push(`        reset := "DB_StationIO".di_FaultResetBtn,`);
    body.push(`        scaledValue => "DB_StationCtrl".rScaled_${a.safeId},`);
    body.push(`        alarmHH => "DB_StationCtrl".bAlarmHH_${a.safeId},`);
    body.push(`        alarmH => "DB_StationCtrl".bAlarmH_${a.safeId},`);
    body.push(`        alarmL => "DB_StationCtrl".bAlarmL_${a.safeId},`);
    body.push(`        alarmLL => "DB_StationCtrl".bAlarmLL_${a.safeId},`);
    body.push(`        error => "DB_StationCtrl".bFault_${a.safeId},`);
    body.push(`        status => "DB_StationCtrl".wStatus_${a.safeId},`);
    body.push(`        ioHmi := "DB_StationHMI".hmi_${a.safeId}`);
    body.push(`    );`);
    body.push(`    "DB_HMI_Alarms".bAlarmHH_${a.safeId} := "DB_StationCtrl".bAlarmHH_${a.safeId};`);
    body.push(`    "DB_HMI_Alarms".bWireFault_${a.safeId} := "DB_StationCtrl".bFault_${a.safeId};`);
    body.push(`    IF "DB_StationCtrl".bAlarmHH_${a.safeId} THEN`);
    body.push(`        #tempAnyAnalogHH := TRUE;`);
    body.push(`    END_IF;`);
    body.push(`    IF "DB_StationCtrl".bFault_${a.safeId} THEN`);
    body.push(`        #tempAnyAnalogWire := TRUE;`);
    body.push(`    END_IF;`, '');
  });

  body.push(
    '    "DB_StationCtrl".bAnyMotorFault := #tempAnyMotorFault;',
    '    "DB_StationCtrl".bAnyCylFault := #tempAnyCylFault;',
    '    "DB_StationCtrl".bAnyAnalogHH := #tempAnyAnalogHH;',
    '    "DB_StationCtrl".bAnyAnalogWireFault := #tempAnyAnalogWire;',
    '    "DB_HMI_Alarms".wAlarmWord0 := #tempAlarmWord0;',
    '    "DB_HMI_Alarms".wAlarmWord1 := #tempAlarmWord1;',
    '    "DB_HMI_Alarms".bAnyFault := (NOT "DB_StationCtrl".bSafetyEnable) OR #tempAnyMotorFault OR #tempAnyCylFault OR #tempAnyAnalogHH OR #tempAnyAnalogWire;',
    'END_FUNCTION',
    ''
  );
  return body.join('\r\n');
}

function buildFcIoOutputMapScl(equipment) {
  const body = [
    'FUNCTION "FC_IO_OutputMap" : Void',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      i_bEnable : Bool;',
    '   END_VAR',
    '   VAR_TEMP',
    '      tempAllowActuator : Bool;',
    '   END_VAR',
    'BEGIN',
    '    #tempAllowActuator := FALSE;',
    '    IF NOT #i_bEnable THEN',
    '        RETURN;',
    '    END_IF;',
    '    #tempAllowActuator := "DB_StationCtrl".bSafetyEnable;',
    '',
  ];

  for (const m of equipment.motors) {
    if (m.fwdOut) {
      body.push(`    ${quotePlcTag(m.fwdOut.tagName)} := #tempAllowActuator AND "DB_StationIO".do_${m.safeId}_Fwd;`);
    }
    if (m.revOut) {
      body.push(`    ${quotePlcTag(m.revOut.tagName)} := #tempAllowActuator AND "DB_StationIO".do_${m.safeId}_Rev;`);
    }
  }
  for (const c of equipment.cylinders) {
    if (c.extOut) {
      body.push(`    ${quotePlcTag(c.extOut.tagName)} := #tempAllowActuator AND "DB_StationIO".do_${c.safeId}_Ext;`);
    }
    if (c.retOut) {
      body.push(`    ${quotePlcTag(c.retOut.tagName)} := #tempAllowActuator AND "DB_StationIO".do_${c.safeId}_Ret;`);
    }
  }
  for (const ao of equipment.analogOutputs) {
    body.push(`    IF #tempAllowActuator THEN`);
    body.push(`        ${quotePlcTag(ao.tag.tagName)} := "DB_StationIO".ao_${ao.safeId}_Raw;`);
    body.push(`    ELSE`);
    body.push(`        ${quotePlcTag(ao.tag.tagName)} := 0;`);
    body.push(`    END_IF;`);
  }
  equipment.auxOutputs.forEach((o, idx) => {
    body.push(`    ${quotePlcTag(o.tagName)} := #tempAllowActuator AND "DB_StationIO".do_Aux_${toSafeAsciiId(o.tagName, `Q${idx + 1}`)};`);
  });

  if (equipment.panel.lampRun) {
    body.push(`    ${quotePlcTag(equipment.panel.lampRun.tagName)} := "DB_StationIO".do_LampRun;`);
  }
  if (equipment.panel.lampFault) {
    body.push(`    ${quotePlcTag(equipment.panel.lampFault.tagName)} := "DB_StationIO".do_LampFault;`);
  }
  if (equipment.panel.lampReady) {
    body.push(`    ${quotePlcTag(equipment.panel.lampReady.tagName)} := "DB_StationIO".do_LampReady;`);
  }

  body.push('END_FUNCTION', '');
  return body.join('\r\n');
}

function buildStationInterlockLadSpec() {
  return {
    name: 'FB_StationInterlock_LAD',
    kind: 'FB',
    dialect: 'v20',
    title: '整站安全联锁、启保停与状态指示功能块（LAD）',
    comment: '汇总急停、气源、模拟量断线/HH报警及设备故障，执行PBox上升沿防粘连启保停控制',
    interface: {
      input: {
        i_bSafetyEnable: 'Bool',
        i_bEStopDiscrepancy: 'Bool',
        i_bStartBtn: 'Bool',
        i_bStopBtnNC: 'Bool',
        i_bAirPressureOk: 'Bool',
        i_bAnyMotorFault: 'Bool',
        i_bAnyCylFault: 'Bool',
        i_bAnyAnalogHH: 'Bool',
        i_bAnyAnalogWireFault: 'Bool',
      },
      output: {
        o_bProcessInterlockOk: 'Bool',
        o_bSystemReady: 'Bool',
        o_bSystemRunning: 'Bool',
        o_bSystemFault: 'Bool',
        o_bLampRun: 'Bool',
        o_bLampFault: 'Bool',
        o_bLampReady: 'Bool',
      },
      static: {
        statStartEdge: { type: 'Bool', default: 'FALSE' },
        statRunLatch: { type: 'Bool', default: 'FALSE' },
      },
    },
    networks: [
      {
        title: 'Network 1: 工艺运行允许联锁判断',
        comment: '气源压力正常且所有关键模拟量无高高限报警、无断线故障时置位工艺联锁允许',
        rungs: [
          {
            steps: [
              { contact: '#i_bAirPressureOk' },
              { nc_contact: '#i_bAnyAnalogHH' },
              { nc_contact: '#i_bAnyAnalogWireFault' },
              { coil: '#o_bProcessInterlockOk' },
            ],
          },
        ],
      },
      {
        title: 'Network 2: 整站综合故障汇集与指示灯映射',
        comment: '安全未就绪、通道不同步、电机故障、气缸故障、模拟量HH或断线任一成立即点亮故障灯',
        rungs: [
          {
            start: 'powerrail',
            end: null,
            steps: [
              { nc_contact: '#i_bSafetyEnable' },
              { wire: 'wFaultSum' },
              { coil: '#o_bSystemFault' },
            ],
          },
          { start: 'powerrail', end: 'wFaultSum', steps: [{ contact: '#i_bEStopDiscrepancy' }] },
          { start: 'powerrail', end: 'wFaultSum', steps: [{ contact: '#i_bAnyMotorFault' }] },
          { start: 'powerrail', end: 'wFaultSum', steps: [{ contact: '#i_bAnyCylFault' }] },
          { start: 'powerrail', end: 'wFaultSum', steps: [{ contact: '#i_bAnyAnalogHH' }] },
          { start: 'powerrail', end: 'wFaultSum', steps: [{ contact: '#i_bAnyAnalogWireFault' }] },
          { start: 'wFaultSum', end: null, steps: [{ coil: '#o_bLampFault' }] },
        ],
      },
      {
        title: 'Network 3: 系统运行就绪与待机指示控制',
        comment: '全部安全与工艺条件正常时置位系统就绪，未运行期间点亮待机准备指示灯',
        rungs: [
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#i_bSafetyEnable' },
              { contact: '#i_bStopBtnNC' },
              { contact: '#i_bAirPressureOk' },
              { nc_contact: '#i_bAnyMotorFault' },
              { nc_contact: '#i_bAnyCylFault' },
              { nc_contact: '#i_bAnyAnalogHH' },
              { nc_contact: '#i_bAnyAnalogWireFault' },
              { wire: 'wReadyOut' },
              { coil: '#o_bSystemReady' },
            ],
          },
          {
            start: 'wReadyOut',
            end: null,
            steps: [
              { nc_contact: '#statRunLatch' },
              { coil: '#o_bLampReady' },
            ],
          },
        ],
      },
      {
        title: 'Network 4: 自动运行启保停控制（PBox 上升沿防粘连）',
        comment: '启动按钮经 PBox 取沿置位自保持，急停、停止NC或任一设备故障无条件切断',
        rungs: [
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#i_bStartBtn' },
              { p_box: '#statStartEdge' },
              { wire: 'wStartOrHold' },
              { contact: '#i_bSafetyEnable' },
              { contact: '#i_bStopBtnNC' },
              { contact: '#i_bAirPressureOk' },
              { nc_contact: '#i_bAnyMotorFault' },
              { nc_contact: '#i_bAnyCylFault' },
              { nc_contact: '#i_bAnyAnalogHH' },
              { nc_contact: '#i_bAnyAnalogWireFault' },
              { wire: 'wRunOut' },
              { coil: '#statRunLatch' },
            ],
          },
          {
            start: 'powerrail',
            end: 'wStartOrHold',
            steps: [{ contact: '#statRunLatch' }],
          },
          {
            start: 'wRunOut',
            end: null,
            steps: [{ coil: '#o_bSystemRunning' }],
          },
          {
            start: 'wRunOut',
            end: null,
            steps: [{ coil: '#o_bLampRun' }],
          },
        ],
      },
    ],
  };
}

function buildStationSeqLadSpec(equipment, proc) {
  const iface = {
    input: {
      i_bSafetyEnable: 'Bool',
      i_bSystemRunning: 'Bool',
      i_bProcessInterlockOk: 'Bool',
      i_bClearCount: 'Bool',
      i_tFeedTime: 'Time',
      i_tProcessTime: 'Time',
      i_tSortTime: 'Time',
    },
    output: {},
    inout: {
      io_iSeqStep: 'Int',
      io_iBatchCount: 'Int',
    },
    static: {
      statStep40Edge: { type: 'Bool', default: 'FALSE' },
      tonStep10: 'TON_TIME',
      tonStep20: 'TON_TIME',
      tonStep30: 'TON_TIME',
    },
  };

  for (const m of equipment.motors) {
    iface.output[`o_bAutoFwd_${m.safeId}`] = 'Bool';
    iface.output[`o_bAutoRev_${m.safeId}`] = 'Bool';
  }
  for (const c of equipment.cylinders) {
    iface.output[`o_bAutoExt_${c.safeId}`] = 'Bool';
    iface.output[`o_bAutoRet_${c.safeId}`] = 'Bool';
  }

  // Note: Reverse step transition order (40 -> 30 -> 20 -> 10 -> 0 -> abort) prevents multi-step cascade in a single scan
  const networks = [
    {
      title: 'Network 1: 步 40 批次计数累加与循环复位',
      comment: '进入步40时经 PBox 单周期累加批次计数，随后自动返回步10继续下一件节拍',
      rungs: [
        {
          start: 'powerrail',
          end: null,
          steps: [
            { contact: '#i_bSafetyEnable' },
            { contact: '#i_bSystemRunning' },
            { compare: { operator: '==', left: '#io_iSeqStep', right: '40', data_type: 'Int' } },
            { wire: 'wS40Active' },
            { p_box: '#statStep40Edge' },
            { add: { data_type: 'Int', in1: '#io_iBatchCount', in2: '1', out: '#io_iBatchCount' } },
          ],
        },
        {
          start: 'wS40Active',
          end: null,
          steps: [{ move: { in: '10', out: '#io_iSeqStep' } }],
        },
      ],
    },
    {
      title: 'Network 2: 步 30 分拣出料定时与转移至步 40',
      comment: '分拣气缸动作并保持定时结束后转移至步40计数',
      rungs: [
        {
          steps: [
            { contact: '#i_bSafetyEnable' },
            { contact: '#i_bSystemRunning' },
            { compare: { operator: '==', left: '#io_iSeqStep', right: '30', data_type: 'Int' } },
            { ton: { instance: '#tonStep30', pt: '#i_tSortTime' } },
            { move: { in: '40', out: '#io_iSeqStep' } },
          ],
        },
      ],
    },
    {
      title: 'Network 3: 步 20 定位夹紧加工定时与转移至步 30',
      comment: '夹紧气缸伸出与加工电机运行定时完成后转移至步30出料分拣',
      rungs: [
        {
          steps: [
            { contact: '#i_bSafetyEnable' },
            { contact: '#i_bSystemRunning' },
            { compare: { operator: '==', left: '#io_iSeqStep', right: '20', data_type: 'Int' } },
            { ton: { instance: '#tonStep20', pt: '#i_tProcessTime' } },
            { move: { in: '30', out: '#io_iSeqStep' } },
          ],
        },
      ],
    },
    {
      title: 'Network 4: 步 10 上料输送定时与转移至步 20',
      comment: '进料输送电机启动上料定时完成后转移至步20定位加工',
      rungs: [
        {
          steps: [
            { contact: '#i_bSafetyEnable' },
            { contact: '#i_bSystemRunning' },
            { compare: { operator: '==', left: '#io_iSeqStep', right: '10', data_type: 'Int' } },
            { ton: { instance: '#tonStep10', pt: '#i_tFeedTime' } },
            { move: { in: '20', out: '#io_iSeqStep' } },
          ],
        },
      ],
    },
    {
      title: 'Network 5: 步 0 待机启动转移与安全急停归零',
      comment: '系统运行且工艺联锁正常时从步0启动至步10；停机或安全切断时强制清零至步0',
      rungs: [
        {
          start: 'powerrail',
          end: null,
          steps: [
            { contact: '#i_bSafetyEnable' },
            { contact: '#i_bSystemRunning' },
            { contact: '#i_bProcessInterlockOk' },
            { compare: { operator: '==', left: '#io_iSeqStep', right: '0', data_type: 'Int' } },
            { move: { in: '10', out: '#io_iSeqStep' } },
          ],
        },
        {
          start: 'powerrail',
          end: null,
          steps: [
            { nc_contact: '#i_bSafetyEnable' },
            { wire: 'wAbortSeq' },
            { move: { in: '0', out: '#io_iSeqStep' } },
          ],
        },
        {
          start: 'powerrail',
          end: 'wAbortSeq',
          steps: [{ nc_contact: '#i_bSystemRunning' }],
        },
        {
          start: 'powerrail',
          end: null,
          steps: [
            { contact: '#i_bClearCount' },
            { move: { in: '0', out: '#io_iBatchCount' } },
          ],
        },
      ],
    },
  ];

  // Single-coil per actuator output (zero double-coil conflicts)
  equipment.motors.forEach((m, idx) => {
    const isFeed = m.safeId === proc.feedMotorId;
    const isProc = m.safeId === proc.processMotorId;
    const activeSteps = [];
    if (isFeed) activeSteps.push(10);
    if (isProc && !isFeed) activeSteps.push(20);
    if (!isFeed && !isProc) activeSteps.push(idx % 2 === 0 ? 10 : 20);
    if (activeSteps.length === 0) activeSteps.push(10);

    const wName = `wM_${m.safeId}`;
    const rungs = [
      {
        start: 'powerrail',
        end: null,
        steps: [
          { contact: '#i_bSafetyEnable' },
          { contact: '#i_bSystemRunning' },
          { compare: { operator: '==', left: '#io_iSeqStep', right: String(activeSteps[0]), data_type: 'Int' } },
          ...(activeSteps.length > 1 ? [{ wire: wName }] : []),
          { coil: `#o_bAutoFwd_${m.safeId}` },
        ],
      },
    ];
    for (let s = 1; s < activeSteps.length; s++) {
      rungs.push({
        start: 'powerrail',
        end: wName,
        steps: [
          { contact: '#i_bSafetyEnable' },
          { contact: '#i_bSystemRunning' },
          { compare: { operator: '==', left: '#io_iSeqStep', right: String(activeSteps[s]), data_type: 'Int' } },
        ],
      });
    }
    rungs.push({
      start: 'powerrail',
      end: null,
      steps: [
        { contact: '#i_bSafetyEnable' },
        { nc_contact: '#i_bSafetyEnable' },
        { coil: `#o_bAutoRev_${m.safeId}` },
      ],
    });

    networks.push({
      title: `Network ${networks.length + 1}: 电机 ${m.id} 自动正反转顺控输出`,
      comment: `由顺控步 ${activeSteps.join('/')} 驱动 ${m.id} 自动运行输出，安全断开时立即失电`,
      rungs,
    });
  });

  equipment.cylinders.forEach((c, idx) => {
    const extStep = c.safeId === proc.sortCylinderId && proc.sortCylinderId !== proc.clampCylinderId ? 30 : idx % 2 === 0 ? 20 : 30;
    const retStep = extStep === 20 ? 30 : 10;
    networks.push({
      title: `Network ${networks.length + 1}: 气缸 ${c.id} 自动伸出与缩回顺控输出`,
      comment: `步 ${extStep} 驱动 ${c.id} 伸出，步 ${retStep} 驱动缩回`,
      rungs: [
        {
          start: 'powerrail',
          end: null,
          steps: [
            { contact: '#i_bSafetyEnable' },
            { contact: '#i_bSystemRunning' },
            { compare: { operator: '==', left: '#io_iSeqStep', right: String(extStep), data_type: 'Int' } },
            { coil: `#o_bAutoExt_${c.safeId}` },
          ],
        },
        {
          start: 'powerrail',
          end: null,
          steps: [
            { contact: '#i_bSafetyEnable' },
            { contact: '#i_bSystemRunning' },
            { compare: { operator: '==', left: '#io_iSeqStep', right: String(retStep), data_type: 'Int' } },
            { coil: `#o_bAutoRet_${c.safeId}` },
          ],
        },
      ],
    });
  });

  return {
    name: 'FB_StationSeq_LAD',
    kind: 'FB',
    dialect: 'v20',
    title: '整站自动工艺顺控状态机功能块（LAD）',
    comment: '执行步0待机→步10上料→步20加工→步30分拣→步40计数循环，异常与急停立即复位归零',
    interface: iface,
    networks,
  };
}

function buildMainOb1LadSpec(equipment, proc) {
  const interlockOutputs = {
    o_bProcessInterlockOk: '"DB_StationCtrl".bProcessInterlockOk',
    o_bSystemReady: '"DB_StationCtrl".bSystemReady',
    o_bSystemRunning: '"DB_StationCtrl".bSystemRunning',
    o_bSystemFault: '"DB_StationCtrl".bSystemFault',
    o_bLampRun: '"DB_StationIO".do_LampRun',
    o_bLampFault: '"DB_StationIO".do_LampFault',
    o_bLampReady: '"DB_StationIO".do_LampReady',
  };

  const seqOutputs = {};
  for (const m of equipment.motors) {
    seqOutputs[`o_bAutoFwd_${m.safeId}`] = `"DB_StationCtrl".bAutoFwd_${m.safeId}`;
    seqOutputs[`o_bAutoRev_${m.safeId}`] = `"DB_StationCtrl".bAutoRev_${m.safeId}`;
  }
  for (const c of equipment.cylinders) {
    seqOutputs[`o_bAutoExt_${c.safeId}`] = `"DB_StationCtrl".bAutoExt_${c.safeId}`;
    seqOutputs[`o_bAutoRet_${c.safeId}`] = `"DB_StationCtrl".bAutoRet_${c.safeId}`;
  }

  return {
    name: 'Main',
    kind: 'OB',
    dialect: 'v20',
    title: `OB1 主循环：${proc.stationName} 整站控制`,
    comment: proc.processDescription,
    interface: {
      temp: {
        tmpCycleFlag: 'Bool',
      },
    },
    networks: [
      {
        title: 'Network 1: 物理输入点表映像采集',
        comment: '将现场DI/AI物理通道读入DB_StationIO映像区',
        rungs: [
          {
            steps: [
              { contact: '"DB_StationCtrl".bScanAlwaysOn' },
              {
                call: {
                  block: 'FC_IO_InputMap',
                  inputs: { i_bEnable: '"DB_StationCtrl".bScanAlwaysOn' },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 2: 双通道急停与安全门联锁监控',
        comment: '执行双通道200ms同步监控、EDM前置粘连检查与安全复位锁存',
        rungs: [
          {
            steps: [
              { contact: '"DB_StationCtrl".bScanAlwaysOn' },
              {
                call: {
                  instance: '"IDB_EStop"',
                  inputs: {
                    eStopCh1: '"DB_StationIO".di_EStopCh1',
                    eStopCh2: '"DB_StationIO".di_EStopCh2',
                    safetyGateOk: '"DB_StationIO".di_SafetyGateOk',
                    feedbackLoopOk: '"DB_StationIO".di_EdmFeedbackOk',
                    resetButton: '"DB_StationIO".di_SafetyReset',
                  },
                  inouts: {
                    ioHmi: '"DB_StationHMI".hmiEStop',
                  },
                  outputs: {
                    safetyEnableOut: '"DB_StationCtrl".bSafetyEnable',
                    resetRequired: '"DB_StationCtrl".bWaitReset',
                    discrepancyError: '"DB_StationCtrl".bEStopDiscrepancy',
                    error: '"DB_StationCtrl".bEStopError',
                    status: '"DB_StationCtrl".wEStopStatus',
                  },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 3: 整站工艺联锁、启保停与状态灯控制',
        comment: '梯形图汇总设备故障与安全使能，执行启保停与现场指示灯输出',
        rungs: [
          {
            steps: [
              { contact: '"DB_StationCtrl".bScanAlwaysOn' },
              {
                call: {
                  instance: '"IDB_StationInterlock"',
                  inputs: {
                    i_bSafetyEnable: '"DB_StationCtrl".bSafetyEnable',
                    i_bEStopDiscrepancy: '"DB_StationCtrl".bEStopDiscrepancy',
                    i_bStartBtn: '"DB_StationIO".di_StartBtn',
                    i_bStopBtnNC: '"DB_StationIO".di_StopBtnNC',
                    i_bAirPressureOk: '"DB_StationIO".di_AirPressureOk',
                    i_bAnyMotorFault: '"DB_StationCtrl".bAnyMotorFault',
                    i_bAnyCylFault: '"DB_StationCtrl".bAnyCylFault',
                    i_bAnyAnalogHH: '"DB_StationCtrl".bAnyAnalogHH',
                    i_bAnyAnalogWireFault: '"DB_StationCtrl".bAnyAnalogWireFault',
                  },
                  outputs: interlockOutputs,
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 4: 自动工艺顺控状态机调度',
        comment: '梯形图执行上料、夹紧加工、分拣及批次计数循环节拍',
        rungs: [
          {
            steps: [
              { contact: '"DB_StationCtrl".bScanAlwaysOn' },
              {
                call: {
                  instance: '"IDB_StationSeq"',
                  inputs: {
                    i_bSafetyEnable: '"DB_StationCtrl".bSafetyEnable',
                    i_bSystemRunning: '"DB_StationCtrl".bSystemRunning',
                    i_bProcessInterlockOk: '"DB_StationCtrl".bProcessInterlockOk',
                    i_bClearCount: '"DB_StationCtrl".bClearCount',
                    i_tFeedTime: `T#${proc.feedTimeMs}ms`,
                    i_tProcessTime: `T#${proc.processTimeMs}ms`,
                    i_tSortTime: `T#${proc.sortTimeMs}ms`,
                  },
                  inouts: {
                    io_iSeqStep: '"DB_StationCtrl".iSeqStep',
                    io_iBatchCount: '"DB_StationCtrl".iBatchCount',
                  },
                  outputs: seqOutputs,
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 5: 电机/气缸/模拟量功能块调度与 HMI 报警打包',
        comment: '调用黄金标准块执行设备驱动保护并更新DB_HMI_Alarms非优化报警区',
        rungs: [
          {
            steps: [
              { contact: '"DB_StationCtrl".bScanAlwaysOn' },
              {
                call: {
                  block: 'FC_EquipmentCall',
                  inputs: { i_bEnable: '"DB_StationCtrl".bScanAlwaysOn' },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 6: 物理输出点表驱动与安全硬切断',
        comment: '在bSafetyEnable闭合条件下将执行器命令写入%Q/%QW物理输出',
        rungs: [
          {
            steps: [
              { contact: '"DB_StationCtrl".bScanAlwaysOn' },
              {
                call: {
                  block: 'FC_IO_OutputMap',
                  inputs: { i_bEnable: '"DB_StationCtrl".bScanAlwaysOn' },
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

function buildInstanceDbScl(dbName, fbName) {
  return [
    `DATA_BLOCK "${dbName}"`,
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    'NON_RETAIN',
    `"${fbName}"`,
    'BEGIN',
    'END_DATA_BLOCK',
    '',
  ].join('\r\n');
}

function buildHmiAlarmTable(equipment, dbLayoutRes) {
  const rows = (dbLayoutRes && dbLayoutRes.rows) || [];
  const addrByPath = new Map(rows.map((r) => [r.path, r.address]));
  const alarms = [];
  const hmiTags = [];

  for (const r of rows) {
    if (r.isContainer) continue;
    hmiTags.push({
      name: `HMI_${r.path}`,
      dataType: r.dataType,
      address: `%${r.address}`,
      acquisitionCycle: '1s',
    });
  }

  const pushAlarm = (pathName, text, severity = 'Alarm') => {
    const addr = addrByPath.get(pathName);
    if (!addr) return;
    alarms.push({
      id: alarms.length + 1,
      tag: `HMI_${pathName}`,
      address: `%${addr}`,
      severity,
      text,
    });
  };

  pushAlarm('bEStopTripped', '急停回路已触发或安全门未关闭，整站停机', 'Critical');
  pushAlarm('bSafetyDiscrepancy', '急停双通道输入不同步/触点粘连故障', 'Critical');
  for (const m of equipment.motors) {
    pushAlarm(`bFault_${m.safeId}`, `电机 ${m.id} 故障（热过载/反馈超时/急停）`, 'Alarm');
  }
  for (const c of equipment.cylinders) {
    pushAlarm(`bFault_${c.safeId}`, `气缸 ${c.id} 故障（限位磁簧冲突或动作超时）`, 'Alarm');
  }
  for (const a of equipment.analogs) {
    pushAlarm(`bAlarmHH_${a.safeId}`, `模拟量 ${a.id} (${a.tag.tagName}) 高高限越限报警`, 'Alarm');
    pushAlarm(`bWireFault_${a.safeId}`, `模拟量 ${a.id} (${a.tag.tagName}) 断线或超量程故障`, 'Alarm');
  }

  return { hmiTags, alarms };
}

function planHardwareModules(entries = []) {
  const diBytes = new Set();
  const dqBytes = new Set();
  const aiBytes = new Set();
  const aoBytes = new Set();

  for (const e of entries) {
    const p = e && e._addrParsed;
    if (!p || !p.ok) continue;
    const span = p.byteSpan > 0 ? p.byteSpan : 1;
    for (let b = p.byteOffset; b < p.byteOffset + span; b++) {
      if (p.area === 'I') {
        if (p.widthCode === 'X' || p.widthCode === 'B') diBytes.add(b);
        else aiBytes.add(b);
      } else if (p.area === 'Q') {
        if (p.widthCode === 'X' || p.widthCode === 'B') dqBytes.add(b);
        else aoBytes.add(b);
      }
    }
  }

  const coverRange = (byteSet, blockSpan, kind, ioType, candidateMlfbs) => {
    const sorted = [...byteSet].sort((a, b) => a - b);
    const modules = [];
    let coveredEnd = -1;
    let seq = 1;
    for (const b of sorted) {
      if (b <= coveredEnd) continue;
      const aligned = Math.floor(b / blockSpan) * blockSpan;
      const startAddr = aligned > coveredEnd ? aligned : coveredEnd + 1;
      modules.push({
        name: `SM_${kind}_${seq++}`,
        kind,
        ioType,
        startAddress: startAddr,
        byteSpan: blockSpan,
        candidateMlfbs,
      });
      coveredEnd = startAddr + blockSpan - 1;
    }
    return modules;
  };

  return [
    ...coverRange(diBytes, 4, 'DI32', 'Input', ['6ES7 521-1BL10-0AA0', '6ES7 521-1BL00-0AB0', '6ES7 521-1BH10-0AA0']),
    ...coverRange(dqBytes, 4, 'DQ32', 'Output', ['6ES7 522-1BL10-0AA0', '6ES7 522-1BL01-0AB0', '6ES7 522-1BL00-0AB0']),
    ...coverRange(aiBytes, 16, 'AI8', 'Input', ['6ES7 531-7KF00-0AB0', '6ES7 531-7QF00-0AB0', '6ES7 531-7NF00-0AB0']),
    ...coverRange(aoBytes, 8, 'AQ4', 'Output', ['6ES7 532-5HD00-0AB0', '6ES7 532-5NB00-0AB0', '6ES7 532-5HF00-0AB0']),
  ];
}

/* ------------------------------------------------------------------ */
/* PLCSIM Advanced V7.0 整站闭环验收 Harness 生成器                    */
/* ------------------------------------------------------------------ */

function buildDbTestSummaryScl() {
  return [
    'DATA_BLOCK "DB_TestSummary"',
    "{ S7_Optimized_Access := 'FALSE' }",
    'VERSION : 0.1',
    'NON_RETAIN',
    '   VAR',
    '      done : Bool := FALSE;',
    '      passed : Bool := FALSE;',
    '      running : Bool := FALSE;',
    '      hasError : Bool := FALSE;',
    '      totalCases : Int := 0;',
    '      executedCases : Int := 0;',
    '      passedCases : Int := 0;',
    '      failedCases : Int := 0;',
    '      skippedCases : Int := 0;',
    '      currentCaseIndex : Int := 0;',
    '      currentStepIndex : Int := 0;',
    '      firstFailCase : Int := 0;',
    '      firstFailStep : Int := 0;',
    '      firstFailFieldIndex : Int := 0;',
    '      firstFailIsHmi : Bool := FALSE;',
    '      padByte23 : Byte := 16#00;',
    '      firstFailMask : DWord := 16#00000000;',
    '      statusCode : Word := 16#0000;',
    '      padWord30 : Word := 16#0000;',
    '      totalStepsExecuted : DInt := 0;',
    '      failedStepsCount : DInt := 0;',
    '      firstFailActualReal : Real := 0.0;',
    '      firstFailExpectedReal : Real := 0.0;',
    '      firstFailActualDInt : DInt := 0;',
    '      firstFailExpectedDInt : DInt := 0;',
    '      firstFailActualWord : Word := 16#0000;',
    '      firstFailExpectedWord : Word := 16#0000;',
    '      firstFailActualBool : Bool := FALSE;',
    '      firstFailExpectedBool : Bool := FALSE;',
    '      padByte61 : Byte := 16#00;',
    '   END_VAR',
    'BEGIN',
    'END_DATA_BLOCK',
    '',
  ].join('\r\n');
}

function generateStationVerifyHarness(blueprint) {
  const { equipment, process: proc } = blueprint;
  const m0 = equipment.motors[0];
  const c0 = equipment.cylinders[0];
  const a0 = equipment.analogs[0];

  const allMotorOffExpr = equipment.motors
    .map((m) => {
      const parts = [];
      if (m.fwdOut) parts.push(`(NOT ${quotePlcTag(m.fwdOut.tagName)})`);
      if (m.revOut) parts.push(`(NOT ${quotePlcTag(m.revOut.tagName)})`);
      return parts.join(' AND ');
    })
    .filter(Boolean)
    .join(' AND ') || 'TRUE';

  const allCylOffExpr = equipment.cylinders
    .map((c) => {
      const parts = [];
      if (c.extOut) parts.push(`(NOT ${quotePlcTag(c.extOut.tagName)})`);
      if (c.retOut) parts.push(`(NOT ${quotePlcTag(c.retOut.tagName)})`);
      return parts.join(' AND ');
    })
    .filter(Boolean)
    .join(' AND ') || 'TRUE';

  const initNormalInputs = [
    '        #bSimMode := TRUE;',
    '        "DB_StationIO".di_EStopCh1 := TRUE;',
    '        "DB_StationIO".di_EStopCh2 := TRUE;',
    '        "DB_StationIO".di_SafetyGateOk := TRUE;',
    '        "DB_StationIO".di_EdmFeedbackOk := TRUE;',
    '        "DB_StationIO".di_SafetyReset := FALSE;',
    '        "DB_StationIO".di_StartBtn := FALSE;',
    '        "DB_StationIO".di_StopBtnNC := TRUE;',
    '        "DB_StationIO".di_FaultResetBtn := FALSE;',
    '        "DB_StationIO".di_AutoModeSw := TRUE;',
    '        "DB_StationIO".di_AirPressureOk := TRUE;',
  ];
  for (const m of equipment.motors) {
    initNormalInputs.push(`        "DB_StationIO".di_${m.safeId}_OverloadNC := TRUE;`);
    initNormalInputs.push(`        "DB_StationIO".di_${m.safeId}_FbkFwd := FALSE;`);
    initNormalInputs.push(`        "DB_StationIO".di_${m.safeId}_FbkRev := FALSE;`);
  }
  for (const c of equipment.cylinders) {
    initNormalInputs.push(`        "DB_StationIO".di_${c.safeId}_ExtLim := FALSE;`);
    initNormalInputs.push(`        "DB_StationIO".di_${c.safeId}_RetLim := TRUE;`);
  }
  for (const a of equipment.analogs) {
    const midRaw = Math.round((a.rawMin + a.rawMax) / 2);
    initNormalInputs.push(`        "DB_StationIO".ai_${a.safeId}_Raw := ${midRaw};`);
  }

  // Simulate physical feedback/limit tracking during Case 3 automatic run
  const simAutoFeedback = [];
  for (const m of equipment.motors) {
    simAutoFeedback.push(`            "DB_StationIO".di_${m.safeId}_FbkFwd := "DB_StationIO".do_${m.safeId}_Fwd;`);
    simAutoFeedback.push(`            "DB_StationIO".di_${m.safeId}_FbkRev := "DB_StationIO".do_${m.safeId}_Rev;`);
  }
  for (const c of equipment.cylinders) {
    simAutoFeedback.push(`            IF "DB_StationIO".do_${c.safeId}_Ext THEN`);
    simAutoFeedback.push(`                "DB_StationIO".di_${c.safeId}_ExtLim := TRUE;`);
    simAutoFeedback.push(`                "DB_StationIO".di_${c.safeId}_RetLim := FALSE;`);
    simAutoFeedback.push(`            ELSIF "DB_StationIO".do_${c.safeId}_Ret OR (NOT ${c.doubleSolenoid ? 'TRUE' : 'FALSE'}) THEN`);
    simAutoFeedback.push(`                "DB_StationIO".di_${c.safeId}_ExtLim := FALSE;`);
    simAutoFeedback.push(`                "DB_StationIO".di_${c.safeId}_RetLim := TRUE;`);
    simAutoFeedback.push(`            END_IF;`);
  }

  const m0FwdCheck = m0 && m0.fwdOut ? quotePlcTag(m0.fwdOut.tagName) : '"DB_StationCtrl".bSystemRunning';
  const c0ExtCheck = c0 && c0.extOut ? quotePlcTag(c0.extOut.tagName) : '"DB_StationCtrl".bSystemRunning';
  const faultLampExpr = equipment.panel.lampFault ? quotePlcTag(equipment.panel.lampFault.tagName) : '"DB_StationCtrl".bSystemFault';
  const runLampExpr = equipment.panel.lampRun ? quotePlcTag(equipment.panel.lampRun.tagName) : '"DB_StationCtrl".bSystemRunning';

  const a0MidRaw = a0 ? Math.round((a0.rawMin + a0.rawMax) / 2) : 13824;
  const a0MidExp = a0 ? (a0.engMin + a0.engMax) / 2 : 50.0;
  const a0HhRaw = a0 ? Math.round(a0.rawMax - (a0.rawMax - a0.rawMin) * 0.01) : 27300;
  const a0Tol = a0 ? Math.max(0.5, Math.abs(a0.engMax - a0.engMin) * 0.02) : 1.0;

  const fbVerify = [
    'FUNCTION_BLOCK "FB_StationVerify"',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      resetRun : Bool;',
    '   END_VAR',
    '   VAR',
    '      statState : Int := 0;',
    '      statCasePass : Bool := TRUE;',
    '      statWaitTmr : TON_TIME;',
    '      statWaitIn : Bool := FALSE;',
    '      statWaitPt : Time := T#100ms;',
    '      statResetOld : Bool := FALSE;',
    '      statSeenMotorRun : Bool := FALSE;',
    '      statSeenCylExt : Bool := FALSE;',
    '      bSimMode : Bool := FALSE;',
    '   END_VAR',
    '   VAR_TEMP',
    '      tempResetEdge : Bool;',
    '      tempDoneWait : Bool;',
    '   END_VAR',
    'BEGIN',
    '    #tempResetEdge := #resetRun AND (NOT #statResetOld);',
    '    #statResetOld := #resetRun;',
    '    #tempDoneWait := FALSE;',
    '',
    '    IF #tempResetEdge THEN',
    '        #statState := 0;',
    '        #statCasePass := TRUE;',
    '        #statWaitIn := FALSE;',
    '        "DB_TestSummary".done := FALSE;',
    '        "DB_TestSummary".passed := FALSE;',
    '        "DB_TestSummary".hasError := FALSE;',
    '        "DB_TestSummary".executedCases := 0;',
    '        "DB_TestSummary".passedCases := 0;',
    '        "DB_TestSummary".failedCases := 0;',
    '        "DB_TestSummary".firstFailCase := 0;',
    '        "DB_TestSummary".firstFailStep := 0;',
    '        "DB_TestSummary".totalStepsExecuted := 0;',
    '        "DB_TestSummary".failedStepsCount := 0;',
    '        "DB_TestSummary".statusCode := 16#0000;',
    '    END_IF;',
    '',
    '    #statWaitTmr(IN := #statWaitIn, PT := #statWaitPt);',
    '    #tempDoneWait := #statWaitTmr.Q;',
    '',
    '    CASE #statState OF',
    '        0:  // 初始化测试上下文与用例 1 前置条件（未复位急停）',
    '            "DB_TestSummary".running := TRUE;',
    '            "DB_TestSummary".done := FALSE;',
    '            "DB_TestSummary".totalCases := 7;',
    '            "DB_TestSummary".statusCode := 16#0001;',
    ...initNormalInputs,
    '            "DB_StationIO".di_StartBtn := TRUE;',
    '            #statWaitIn := TRUE;',
    '            #statWaitPt := T#60ms;',
    '            #statState := 10;',
    '',
    '        10: // Case 1: 初始未复位急停安全闭锁（禁止启动与物理输出）',
    '            "DB_TestSummary".currentCaseIndex := 1;',
    '            "DB_TestSummary".currentStepIndex := 1;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    '                "DB_TestSummary".executedCases := "DB_TestSummary".executedCases + 1;',
    `                IF (NOT "DB_StationCtrl".bSafetyEnable) AND (NOT "DB_StationCtrl".bSystemRunning) AND (${allMotorOffExpr}) AND (${allCylOffExpr}) THEN`,
    '                    "DB_TestSummary".passedCases := "DB_TestSummary".passedCases + 1;',
    '                ELSE',
    '                    "DB_TestSummary".failedCases := "DB_TestSummary".failedCases + 1;',
    '                    "DB_TestSummary".failedStepsCount := "DB_TestSummary".failedStepsCount + 1;',
    '                    IF "DB_TestSummary".firstFailCase = 0 THEN',
    '                        "DB_TestSummary".firstFailCase := 1;',
    '                        "DB_TestSummary".firstFailStep := 1;',
    '                        "DB_TestSummary".firstFailActualBool := "DB_StationCtrl".bSafetyEnable;',
    '                        "DB_TestSummary".firstFailExpectedBool := FALSE;',
    '                    END_IF;',
    '                END_IF;',
    '                "DB_StationIO".di_StartBtn := FALSE;',
    '                // 进入 Case 2: 制造急停双通道不同步故障',
    '                "DB_StationIO".di_EStopCh1 := FALSE;',
    '                "DB_StationIO".di_EStopCh2 := TRUE;',
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#300ms;',
    '                #statState := 20;',
    '            END_IF;',
    '',
    '        20: // Case 2a: 验证急停双通道不同步故障锁存',
    '            "DB_TestSummary".currentCaseIndex := 2;',
    '            "DB_TestSummary".currentStepIndex := 1;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    '                #statCasePass := "DB_StationCtrl".bEStopDiscrepancy AND "DB_HMI_Alarms".bSafetyDiscrepancy AND (NOT "DB_StationCtrl".bSafetyEnable);',
    '                // 恢复前必须双通道同时归零再同时恢复',
    '                "DB_StationIO".di_EStopCh1 := FALSE;',
    '                "DB_StationIO".di_EStopCh2 := FALSE;',
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 21;',
    '            END_IF;',
    '',
    '        21: // Case 2b: 双通道归零后恢复闭合，并同步复位因急停锁存的电机/气缸故障',
    '            "DB_TestSummary".currentStepIndex := 2;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_StationIO".di_EStopCh1 := TRUE;',
    '                "DB_StationIO".di_EStopCh2 := TRUE;',
    '                "DB_StationIO".di_SafetyReset := TRUE;',
    '                "DB_StationIO".di_FaultResetBtn := TRUE;',
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 22;',
    '            END_IF;',
    '',
    '        22: // Case 2c: 验证安全与执行器复位闭合成功',
    '            "DB_TestSummary".currentStepIndex := 3;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_StationIO".di_SafetyReset := FALSE;',
    '                "DB_StationIO".di_FaultResetBtn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    '                "DB_TestSummary".executedCases := "DB_TestSummary".executedCases + 1;',
    '                IF #statCasePass AND "DB_StationCtrl".bSafetyEnable AND (NOT "DB_StationCtrl".bEStopDiscrepancy) AND (NOT "DB_HMI_Alarms".bEStopTripped) AND (NOT "DB_StationCtrl".bAnyMotorFault) AND (NOT "DB_StationCtrl".bAnyCylFault) THEN',
    '                    "DB_TestSummary".passedCases := "DB_TestSummary".passedCases + 1;',
    '                ELSE',
    '                    "DB_TestSummary".failedCases := "DB_TestSummary".failedCases + 1;',
    '                    "DB_TestSummary".failedStepsCount := "DB_TestSummary".failedStepsCount + 1;',
    '                    IF "DB_TestSummary".firstFailCase = 0 THEN',
    '                        "DB_TestSummary".firstFailCase := 2;',
    '                        "DB_TestSummary".firstFailStep := 3;',
    '                        "DB_TestSummary".firstFailActualBool := "DB_StationCtrl".bSafetyEnable;',
    '                        "DB_TestSummary".firstFailExpectedBool := TRUE;',
    '                    END_IF;',
    '                END_IF;',
    '                // 进入 Case 3: 启动自动顺控全流程',
    '                "DB_StationCtrl".bClearCount := TRUE;',
    '                #statSeenMotorRun := FALSE;',
    '                #statSeenCylExt := FALSE;',
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 30;',
    '            END_IF;',
    '',
    '        30: // Case 3a: 清除批次计数并触发启动按钮上升沿',
    '            "DB_TestSummary".currentCaseIndex := 3;',
    '            "DB_TestSummary".currentStepIndex := 1;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_StationCtrl".bClearCount := FALSE;',
    '                "DB_StationIO".di_StartBtn := TRUE;',
    '                #statWaitIn := TRUE;',
    `                #statWaitPt := T#${proc.feedTimeMs + proc.processTimeMs + proc.sortTimeMs + 800}ms;`,
    '                #statState := 31;',
    '            END_IF;',
    '',
    '        31: // Case 3b: 自动顺控执行并跟踪物理反馈与限位',
    '            "DB_TestSummary".currentStepIndex := 2;',
    ...simAutoFeedback,
    `            IF ${m0FwdCheck} THEN`,
    '                #statSeenMotorRun := TRUE;',
    '            END_IF;',
    `            IF ${c0ExtCheck} THEN`,
    '                #statSeenCylExt := TRUE;',
    '            END_IF;',
    '            IF #tempDoneWait OR ("DB_StationCtrl".iBatchCount >= 1) THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_StationIO".di_StartBtn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    '                "DB_TestSummary".executedCases := "DB_TestSummary".executedCases + 1;',
    `                IF "DB_StationCtrl".bSystemRunning AND ${runLampExpr} AND #statSeenMotorRun AND #statSeenCylExt AND ("DB_StationCtrl".iBatchCount >= 1) THEN`,
    '                    "DB_TestSummary".passedCases := "DB_TestSummary".passedCases + 1;',
    '                ELSE',
    '                    "DB_TestSummary".failedCases := "DB_TestSummary".failedCases + 1;',
    '                    "DB_TestSummary".failedStepsCount := "DB_TestSummary".failedStepsCount + 1;',
    '                    IF "DB_TestSummary".firstFailCase = 0 THEN',
    '                        "DB_TestSummary".firstFailCase := 3;',
    '                        "DB_TestSummary".firstFailStep := 2;',
    '                        "DB_TestSummary".firstFailActualDInt := INT_TO_DINT("DB_StationCtrl".iBatchCount);',
    '                        "DB_TestSummary".firstFailExpectedDInt := 1;',
    '                    END_IF;',
    '                END_IF;',
    '                // 进入 Case 4: 电机热过载保护跳闸测试',
    ...(m0
      ? [`                "DB_StationIO".di_${m0.safeId}_OverloadNC := FALSE;`]
      : []),
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#80ms;',
    '                #statState := 40;',
    '            END_IF;',
    '',
    '        40: // Case 4: 验证电机热过载 NC 断开立即停机与报警同步',
    '            "DB_TestSummary".currentCaseIndex := 4;',
    '            "DB_TestSummary".currentStepIndex := 1;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    '                "DB_TestSummary".executedCases := "DB_TestSummary".executedCases + 1;',
    ...(m0
      ? [
          `                IF "DB_StationCtrl".bFault_${m0.safeId} AND ("DB_StationCtrl".wStatus_${m0.safeId} = 16#8401) AND "DB_HMI_Alarms".bFault_${m0.safeId} AND (${allMotorOffExpr}) AND ${faultLampExpr} THEN`,
        ]
      : ['                IF TRUE THEN']),
    '                    "DB_TestSummary".passedCases := "DB_TestSummary".passedCases + 1;',
    '                ELSE',
    '                    "DB_TestSummary".failedCases := "DB_TestSummary".failedCases + 1;',
    '                    "DB_TestSummary".failedStepsCount := "DB_TestSummary".failedStepsCount + 1;',
    '                    IF "DB_TestSummary".firstFailCase = 0 THEN',
    '                        "DB_TestSummary".firstFailCase := 4;',
    '                        "DB_TestSummary".firstFailStep := 1;',
    ...(m0
      ? [
          `                        "DB_TestSummary".firstFailActualWord := "DB_StationCtrl".wStatus_${m0.safeId};`,
          '                        "DB_TestSummary".firstFailExpectedWord := 16#8401;',
        ]
      : []),
    '                    END_IF;',
    '                END_IF;',
    ...(m0 ? [`                "DB_StationIO".di_${m0.safeId}_OverloadNC := TRUE;`] : []),
    '                "DB_StationIO".di_FaultResetBtn := TRUE;',
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 41;',
    '            END_IF;',
    '',
    '        41: // Case 4 复位后进入 Case 5: 气缸双限位冲突故障测试',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_StationIO".di_FaultResetBtn := FALSE;',
    ...(c0
      ? [
          `                "DB_StationIO".di_${c0.safeId}_ExtLim := TRUE;`,
          `                "DB_StationIO".di_${c0.safeId}_RetLim := TRUE;`,
        ]
      : []),
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#300ms;',
    '                #statState := 50;',
    '            END_IF;',
    '',
    '        50: // Case 5: 验证气缸双限位同时导通冲突锁存 16#8403',
    '            "DB_TestSummary".currentCaseIndex := 5;',
    '            "DB_TestSummary".currentStepIndex := 1;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    '                "DB_TestSummary".executedCases := "DB_TestSummary".executedCases + 1;',
    ...(c0
      ? [
          `                IF "DB_StationCtrl".bFault_${c0.safeId} AND ("DB_StationCtrl".wStatus_${c0.safeId} = 16#8403) AND "DB_HMI_Alarms".bFault_${c0.safeId} AND (${allCylOffExpr}) THEN`,
        ]
      : ['                IF TRUE THEN']),
    '                    "DB_TestSummary".passedCases := "DB_TestSummary".passedCases + 1;',
    '                ELSE',
    '                    "DB_TestSummary".failedCases := "DB_TestSummary".failedCases + 1;',
    '                    "DB_TestSummary".failedStepsCount := "DB_TestSummary".failedStepsCount + 1;',
    '                    IF "DB_TestSummary".firstFailCase = 0 THEN',
    '                        "DB_TestSummary".firstFailCase := 5;',
    '                        "DB_TestSummary".firstFailStep := 1;',
    ...(c0
      ? [
          `                        "DB_TestSummary".firstFailActualWord := "DB_StationCtrl".wStatus_${c0.safeId};`,
          '                        "DB_TestSummary".firstFailExpectedWord := 16#8403;',
        ]
      : []),
    '                    END_IF;',
    '                END_IF;',
    ...(c0
      ? [
          `                "DB_StationIO".di_${c0.safeId}_ExtLim := FALSE;`,
          `                "DB_StationIO".di_${c0.safeId}_RetLim := TRUE;`,
        ]
      : []),
    '                "DB_StationIO".di_FaultResetBtn := TRUE;',
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 51;',
    '            END_IF;',
    '',
    '        51: // Case 5 复位后进入 Case 6: 模拟量中值定标 + HH越限联锁 + 断线故障',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_StationIO".di_FaultResetBtn := FALSE;',
    ...(a0 ? [`                "DB_StationIO".ai_${a0.safeId}_Raw := ${a0MidRaw};`] : []),
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 60;',
    '            END_IF;',
    '',
    '        60: // Case 6a: 验证模拟量中值线性定标精度',
    '            "DB_TestSummary".currentCaseIndex := 6;',
    '            "DB_TestSummary".currentStepIndex := 1;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    ...(a0
      ? [
          `                #statCasePass := ABS("DB_StationCtrl".rScaled_${a0.safeId} - ${fmtReal(a0MidExp)}) <= ${fmtReal(a0Tol)};`,
          `                "DB_StationIO".ai_${a0.safeId}_Raw := ${a0HhRaw};`,
        ]
      : ['                #statCasePass := TRUE;']),
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 61;',
    '            END_IF;',
    '',
    '        61: // Case 6b: 验证 HH 高高限报警切断工艺联锁并置位 HMI 报警',
    '            "DB_TestSummary".currentStepIndex := 2;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    ...(a0
      ? [
          `                IF NOT ("DB_StationCtrl".bAlarmHH_${a0.safeId} AND "DB_HMI_Alarms".bAlarmHH_${a0.safeId} AND (NOT "DB_StationCtrl".bProcessInterlockOk)) THEN`,
          '                    #statCasePass := FALSE;',
          '                END_IF;',
          `                "DB_StationIO".ai_${a0.safeId}_Raw := 32767;`,
        ]
      : []),
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 62;',
    '            END_IF;',
    '',
    '        62: // Case 6c: 验证模拟量断线/上溢故障 16#8401',
    '            "DB_TestSummary".currentStepIndex := 3;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    '                "DB_TestSummary".executedCases := "DB_TestSummary".executedCases + 1;',
    ...(a0
      ? [
          `                IF #statCasePass AND "DB_StationCtrl".bFault_${a0.safeId} AND ("DB_StationCtrl".wStatus_${a0.safeId} = 16#8401) AND "DB_HMI_Alarms".bWireFault_${a0.safeId} THEN`,
        ]
      : ['                IF #statCasePass THEN']),
    '                    "DB_TestSummary".passedCases := "DB_TestSummary".passedCases + 1;',
    '                ELSE',
    '                    "DB_TestSummary".failedCases := "DB_TestSummary".failedCases + 1;',
    '                    "DB_TestSummary".failedStepsCount := "DB_TestSummary".failedStepsCount + 1;',
    '                    IF "DB_TestSummary".firstFailCase = 0 THEN',
    '                        "DB_TestSummary".firstFailCase := 6;',
    '                        "DB_TestSummary".firstFailStep := 3;',
    ...(a0
      ? [
          `                        "DB_TestSummary".firstFailActualReal := "DB_StationCtrl".rScaled_${a0.safeId};`,
          `                        "DB_TestSummary".firstFailExpectedReal := ${fmtReal(a0MidExp)};`,
        ]
      : []),
    '                    END_IF;',
    '                END_IF;',
    '                // 恢复模拟量正常，重启自动运行准备 Case 7 运行中急停测试',
    ...(a0 ? [`                "DB_StationIO".ai_${a0.safeId}_Raw := ${a0MidRaw};`] : []),
    '                "DB_StationIO".di_FaultResetBtn := TRUE;',
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 70;',
    '            END_IF;',
    '',
    '        70: // Case 7a: 恢复运行态',
    '            "DB_TestSummary".currentCaseIndex := 7;',
    '            "DB_TestSummary".currentStepIndex := 1;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_StationIO".di_FaultResetBtn := FALSE;',
    '                "DB_StationIO".di_StartBtn := TRUE;',
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#80ms;',
    '                #statState := 71;',
    '            END_IF;',
    '',
    '        71: // Case 7b: 在自动运行期间突然断开急停通道1',
    '            "DB_TestSummary".currentStepIndex := 2;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_StationIO".di_StartBtn := FALSE;',
    '                "DB_StationIO".di_EStopCh1 := FALSE;',
    '                #statWaitIn := TRUE;',
    '                #statWaitPt := T#60ms;',
    '                #statState := 72;',
    '            END_IF;',
    '',
    '        72: // Case 7c: 验证运行中急停立即切断所有物理输出与步序归零',
    '            "DB_TestSummary".currentStepIndex := 3;',
    '            IF #tempDoneWait THEN',
    '                #statWaitTmr(IN := FALSE, PT := T#1ms);',
    '                #statWaitIn := FALSE;',
    '                "DB_TestSummary".totalStepsExecuted := "DB_TestSummary".totalStepsExecuted + 1;',
    '                "DB_TestSummary".executedCases := "DB_TestSummary".executedCases + 1;',
    `                IF (NOT "DB_StationCtrl".bSafetyEnable) AND (NOT "DB_StationCtrl".bSystemRunning) AND ("DB_StationCtrl".iSeqStep = 0) AND (${allMotorOffExpr}) AND (${allCylOffExpr}) AND "DB_HMI_Alarms".bEStopTripped AND ${faultLampExpr} THEN`,
    '                    "DB_TestSummary".passedCases := "DB_TestSummary".passedCases + 1;',
    '                ELSE',
    '                    "DB_TestSummary".failedCases := "DB_TestSummary".failedCases + 1;',
    '                    "DB_TestSummary".failedStepsCount := "DB_TestSummary".failedStepsCount + 1;',
    '                    IF "DB_TestSummary".firstFailCase = 0 THEN',
    '                        "DB_TestSummary".firstFailCase := 7;',
    '                        "DB_TestSummary".firstFailStep := 3;',
    '                        "DB_TestSummary".firstFailActualBool := "DB_StationCtrl".bSystemRunning;',
    '                        "DB_TestSummary".firstFailExpectedBool := FALSE;',
    '                    END_IF;',
    '                END_IF;',
    '                #statState := 90;',
    '            END_IF;',
    '',
    '        90: // 测试完成锁定汇总结果',
    '            "DB_TestSummary".running := FALSE;',
    '            "DB_TestSummary".done := TRUE;',
    '            "DB_TestSummary".passed := ("DB_TestSummary".failedCases = 0) AND ("DB_TestSummary".passedCases = "DB_TestSummary".totalCases);',
    '            "DB_TestSummary".hasError := NOT "DB_TestSummary".passed;',
    '            IF "DB_TestSummary".passed THEN',
    '                "DB_TestSummary".statusCode := 16#0002;',
    '            ELSE',
    '                "DB_TestSummary".statusCode := 16#0003;',
    '            END_IF;',
    '',
    '        ELSE',
    '            #statState := 90;',
    '    END_CASE;',
    'END_FUNCTION_BLOCK',
    '',
  ].join('\r\n');

  const dbVerify = buildInstanceDbScl('DB_StationVerify', 'FB_StationVerify');
  const obVerify = [
    'ORGANIZATION_BLOCK "OB_StationVerify"',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_TEMP',
    '      tempCycle : Bool;',
    '   END_VAR',
    'BEGIN',
    '    #tempCycle := FALSE;',
    '    "DB_StationVerify"(resetRun := FALSE);',
    'END_ORGANIZATION_BLOCK',
    '',
  ].join('\r\n');

  return {
    files: [
      { name: '01_DB_TestSummary.scl', blockName: 'DB_TestSummary', content: buildDbTestSummaryScl() },
      { name: '02_FB_StationVerify.scl', blockName: 'FB_StationVerify', content: fbVerify },
      { name: '03_DB_StationVerify.scl', blockName: 'DB_StationVerify', content: dbVerify },
      { name: '04_OB_StationVerify.scl', blockName: 'OB_StationVerify', content: obVerify },
    ],
    simInputMapScl: buildFcIoInputMapScl(equipment, { allowSimBypass: true }),
    totalCases: 7,
  };
}

/* ------------------------------------------------------------------ */
/* 主综合入口：generateStationPlan / planStationFromIo                 */
/* ------------------------------------------------------------------ */

function generateStationPlan(ioSource, processSpec = {}, options = {}) {
  const parsed = parseAndValidateIo(ioSource, options);
  if (!parsed.valid) {
    return {
      ok: false,
      blocked: true,
      action: 'plan_station',
      error: `I/O 点表前置校验未通过（${parsed.errorCount} 个错误），已拦截整站生成。`,
      validation: {
        valid: false,
        errorCount: parsed.errorCount,
        warningCount: parsed.warningCount,
        violations: parsed.violations,
        summary: parsed.summary,
      },
    };
  }

  const equipment = parsed.equipment;
  assignSafeEquipmentIds(equipment);
  const proc = normalizeProcessSpec(processSpec, equipment);

  const goldenUdts = [
    { name: 'UDT_HMI_DualEStop', xml: loadGoldenTemplate('udt', 'UDT_HMI_DualEStop.xml') },
  ];
  const goldenScls = [
    { name: 'FB_DualEStopInterlock', scl: loadGoldenTemplate('scl', 'FB_DualEStopInterlock.scl') },
  ];

  if (equipment.motors.length > 0) {
    goldenUdts.push({ name: 'UDT_HMI_MotorRevCtrl', xml: loadGoldenTemplate('udt', 'UDT_HMI_MotorRevCtrl.xml') });
    goldenScls.push({ name: 'FB_MotorRevCtrl', scl: loadGoldenTemplate('scl', 'FB_MotorRevCtrl.scl') });
  }
  if (equipment.cylinders.length > 0) {
    goldenUdts.push({ name: 'UDT_HMI_CylinderCtrl', xml: loadGoldenTemplate('udt', 'UDT_HMI_CylinderCtrl.xml') });
    goldenScls.push({ name: 'FB_CylinderCtrl', scl: loadGoldenTemplate('scl', 'FB_CylinderCtrl.scl') });
  }
  if (equipment.analogs.length > 0) {
    goldenUdts.push({ name: 'UDT_HMI_AnalogScale', xml: loadGoldenTemplate('udt', 'UDT_HMI_AnalogScale.xml') });
    goldenScls.push({ name: 'FC_AnalogScaleAlarm', scl: loadGoldenTemplate('scl', 'FC_AnalogScaleAlarm.scl') });
  }

  const dbStationIo = buildDbStationIoScl(equipment);
  const dbStationHmi = buildDbStationHmiScl(equipment);
  const dbStationCtrl = buildDbStationCtrlScl(equipment);
  const dbHmiAlarms = buildDbHmiAlarmsScl(equipment);

  const ladInterlockSpec = buildStationInterlockLadSpec();
  const ladSeqSpec = buildStationSeqLadSpec(equipment, proc);
  const ladMainSpec = buildMainOb1LadSpec(equipment, proc);

  const ladBlocks = [ladInterlockSpec, ladSeqSpec, ladMainSpec].map((spec) => {
    const rendered = renderLadBlock(spec, { dialect: 'v20' });
    const s7Check = validateS7dclSource(rendered.s7dcl, { dialect: 'v20' });
    return {
      name: spec.name,
      kind: spec.kind,
      spec,
      s7dcl: rendered.s7dcl,
      resContent: rendered.resContent,
      s7dclValidation: s7Check,
    };
  });

  const instanceDbs = [
    { name: 'IDB_EStop', fb: 'FB_DualEStopInterlock', scl: buildInstanceDbScl('IDB_EStop', 'FB_DualEStopInterlock') },
    ...equipment.motors.map((m) => ({
      name: `IDB_${m.safeId}`,
      fb: 'FB_MotorRevCtrl',
      scl: buildInstanceDbScl(`IDB_${m.safeId}`, 'FB_MotorRevCtrl'),
    })),
    ...equipment.cylinders.map((c) => ({
      name: `IDB_${c.safeId}`,
      fb: 'FB_CylinderCtrl',
      scl: buildInstanceDbScl(`IDB_${c.safeId}`, 'FB_CylinderCtrl'),
    })),
    { name: 'IDB_StationInterlock', fb: 'FB_StationInterlock_LAD', scl: buildInstanceDbScl('IDB_StationInterlock', 'FB_StationInterlock_LAD') },
    { name: 'IDB_StationSeq', fb: 'FB_StationSeq_LAD', scl: buildInstanceDbScl('IDB_StationSeq', 'FB_StationSeq_LAD') },
  ];

  const stationFcs = [
    { name: 'FC_IO_InputMap', scl: buildFcIoInputMapScl(equipment) },
    { name: 'FC_EquipmentCall', scl: buildFcEquipmentCallScl(equipment) },
    { name: 'FC_IO_OutputMap', scl: buildFcIoOutputMapScl(equipment) },
  ];

  const globalDbs = [
    { name: 'DB_StationIO', scl: dbStationIo },
    { name: 'DB_StationHMI', scl: dbStationHmi },
    { name: 'DB_StationCtrl', scl: dbStationCtrl },
    { name: 'DB_HMI_Alarms', scl: dbHmiAlarms },
  ];

  const hardwareModules = planHardwareModules(parsed.entries);

  const blueprint = {
    ok: true,
    action: 'plan_station',
    process: proc,
    validation: {
      valid: true,
      errorCount: parsed.errorCount,
      warningCount: parsed.warningCount,
      violations: parsed.violations,
      summary: parsed.summary,
    },
    hardwareModules,
    projectSpec: {
      projectName: proc.stationName,
      devices: [
        {
          name: proc.plcName,
          family: 'S7-1500',
          typeIdentifier: `OrderNumber:${proc.cpuMlfb}/${proc.cpuVersion}`,
          ipAddress: proc.plcIp,
        },
      ],
      blocks: [
        ...globalDbs.map((b) => ({ name: b.name, language: 'DB' })),
        ...goldenScls.map((b) => ({ name: b.name, language: 'SCL' })),
        ...ladBlocks.map((b) => ({ name: b.name, language: 'LAD' })),
        ...instanceDbs.map((b) => ({ name: b.name, language: 'DB' })),
        ...stationFcs.map((b) => ({ name: b.name, language: 'SCL' })),
      ],
    },
    equipment,
    tagTables: equipment.tagTables,
    goldenUdts,
    globalDbs,
    goldenScls,
    ladBlocks,
    instanceDbs,
    stationFcs,
  };

  blueprint.verifyHarness = generateStationVerifyHarness(blueprint);
  return blueprint;
}

function writeStationArtifacts(blueprint, outDir) {
  const root = path.resolve(outDir);
  const writeBom = (relPath, content) => {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const clean = String(content || '').replace(/^\uFEFF+/, '');
    fs.writeFileSync(full, '\uFEFF' + clean, 'utf8');
    return full;
  };

  const written = [];
  for (const tt of blueprint.tagTables) {
    written.push(writeBom(path.join('01_tagtables', `${tt.tableName}.json`), JSON.stringify(tt, null, 2)));
  }
  for (const u of blueprint.goldenUdts) {
    written.push(writeBom(path.join('02_udts', `${u.name}.xml`), u.xml));
  }
  for (const db of blueprint.globalDbs) {
    written.push(writeBom(path.join('03_global_dbs', `${db.name}.scl`), db.scl));
  }
  for (const fb of blueprint.goldenScls) {
    written.push(writeBom(path.join('04_golden_blocks', `${fb.name}.scl`), fb.scl));
  }
  for (const lb of blueprint.ladBlocks) {
    written.push(writeBom(path.join('05_lad_blocks', `${lb.name}.lad-spec.json`), JSON.stringify(lb.spec, null, 2)));
    written.push(writeBom(path.join('05_lad_blocks', `${lb.name}.s7dcl`), lb.s7dcl));
  }
  for (const idb of blueprint.instanceDbs) {
    written.push(writeBom(path.join('06_instance_dbs', `${idb.name}.scl`), idb.scl));
  }
  for (const fc of blueprint.stationFcs) {
    written.push(writeBom(path.join('07_station_fcs', `${fc.name}.scl`), fc.scl));
  }
  if (blueprint.hmiAlarms) {
    written.push(writeBom(path.join('08_hmi_alarms', 'hmi_alarms_v20.json'), JSON.stringify(blueprint.hmiAlarms, null, 2)));
  }
  for (const vf of blueprint.verifyHarness.files) {
    written.push(writeBom(path.join('09_plcsim_verify', vf.name), vf.content));
  }
  return { outDir: root, fileCount: written.length, files: written };
}

module.exports = {
  generateStationPlan,
  generateStationVerifyHarness,
  buildHmiAlarmTable,
  writeStationArtifacts,
  stripLeadingSclComments,
};
