#!/usr/bin/env node
'use strict';

/**
 * 实机集成验证：通过 Fresh Gateway D (stdio) + Upstream B (V20 TiaMcpServer v2.7.11)
 * 完成整站梯形图工程：建站 -> 中文符号表 + 全局 DB -> 3 个工业 LAD FB ->
 * transactional:true 正常提交 + 故障自动回滚 -> Instance DB + LAD OB1 Main ->
 * d_compile (0E/0W) -> d_analyze (audit + preview_lad) -> d_finish。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { McpStdioClient, assertNoActiveGatewayLock } = require('./tia-mcp-client');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const NODE_EXE = path.join(REPO_ROOT, 'delivery', 'TIA-MCP-Gateway-D-v1.4.3', 'gateway', 'runtime', 'node.exe');
const GATEWAY_JS = path.join(REPO_ROOT, 'delivery', 'TIA-MCP-Gateway-D-v1.4.3', 'gateway', 'gateway.js');
const LAD_DIR = path.join(REPO_ROOT, 'benchmarks', 'lad_industrial');
const { extractSimaticMlMultilingualTexts } = require(
  path.join(REPO_ROOT, 'delivery', 'TIA-MCP-Gateway-D-v1.4.3', 'gateway', 'lib', 'lad_builder.js')
);

function pickFirstText(mapObj) {
  if (!mapObj || typeof mapObj !== 'object') return '';
  if (mapObj['zh-CN']) return mapObj['zh-CN'];
  if (mapObj['en-US']) return mapObj['en-US'];
  const vals = Object.values(mapObj).filter((v) => typeof v === 'string' && v.length > 0);
  return vals[0] || '';
}

function readXmlFromReadBlockRes(rd) {
  const files = (rd && rd.files) || [];
  const omitted = (rd && rd.omitted_files) || [];
  const target = files.find((f) => f && /\.xml$/i.test(f.name || '')) || files[0] || omitted[0];
  if (!target) throw new Error(`d_read_block(xml) returned no XML file: ${JSON.stringify(rd)}`);
  if (typeof target.content === 'string') return target.content;
  if (target.path && fs.existsSync(target.path)) return fs.readFileSync(target.path, 'utf8');
  throw new Error(`d_read_block(xml) XML content unavailable: ${JSON.stringify(target)}`);
}

function assertSpecTitlesRoundTrip(specObj, xmlText, label) {
  const parsed = extractSimaticMlMultilingualTexts(xmlText);
  if (specObj.title) {
    const expected = typeof specObj.title === 'string' ? specObj.title : specObj.title.zh || specObj.title.en;
    assert.strictEqual(pickFirstText(parsed.title), expected, `${label} block title mismatch`);
  }
  if (specObj.comment) {
    const expected = typeof specObj.comment === 'string' ? specObj.comment : specObj.comment.zh || specObj.comment.en;
    assert.strictEqual(pickFirstText(parsed.comment), expected, `${label} block comment mismatch`);
  }
  assert.strictEqual(parsed.networks.length, specObj.networks.length, `${label} network count mismatch`);
  for (let i = 0; i < specObj.networks.length; i++) {
    const net = specObj.networks[i];
    if (net.title) {
      const expected = typeof net.title === 'string' ? net.title : net.title.zh || net.title.en;
      assert.strictEqual(pickFirstText(parsed.networks[i].title), expected, `${label} network ${i + 1} title mismatch`);
    }
    if (net.comment) {
      const expected = typeof net.comment === 'string' ? net.comment : net.comment.zh || net.comment.en;
      assert.strictEqual(pickFirstText(parsed.networks[i].comment), expected, `${label} network ${i + 1} comment mismatch`);
    }
  }
  return parsed;
}

function parseGatewayJson(res) {
  const txt = res && res.text ? res.text : typeof res === 'string' ? res : JSON.stringify(res || {});
  try {
    return JSON.parse(txt);
  } catch {
    return { rawText: txt };
  }
}

async function gwCall(gw, name, args, timeoutMs = 120000) {
  const res = await gw.callTool(name, args, timeoutMs);
  if (res && res._rawResult && res._rawResult.isError) {
    throw new Error(`${name} isError=true: ${res.text || JSON.stringify(res)}`);
  }
  return res;
}

function buildMainOb1Spec() {
  return {
    name: 'Main',
    kind: 'OB',
    dialect: 'v20',
    title: 'OB1 主循环：配料釜 + 多工位分拣 + 双泵恒压梯形图联动',
    interface: {
      temp: {
        tmpCyclePulse: 'Bool',
      },
    },
    networks: [
      {
        title: 'Network 1: 配料釜顺控梯形图 FB 调用',
        rungs: [
          {
            steps: [
              { contact: '"系统使能总开关"' },
              {
                call: {
                  instance: '"DB_MixerInst"',
                  inputs: {
                    autoMode: '"DB_PlantIO".mixAutoMode',
                    startCmd: '"启动配料按钮"',
                    stopCmd: '"停止按钮NC"',
                    pauseCmd: '"DB_PlantIO".mixPauseCmd',
                    eStopNC: '"急停按钮NC"',
                    faultReset: '"故障复位按钮"',
                    mixerOverloadNC: '"搅拌过载保护NC"',
                    levelLow: '"低液位传感器"',
                    levelMed: '"中液位传感器"',
                    levelHigh: '"高液位传感器"',
                    tempActual: '"DB_PlantIO".mixTempActual',
                    tempSetpoint: 'Real#65.0',
                    tempHighLimit: 'Real#90.0',
                    mixTime: 'T#5S',
                    drainDelay: 'T#3S',
                    fillTimeout: 'T#10S',
                    batchTarget: 'Int#10',
                    clearCount: '"DB_PlantIO".mixClearCount',
                    manValveA: 'FALSE',
                    manValveB: 'FALSE',
                    manDrain: 'FALSE',
                    manMixer: 'FALSE',
                  },
                  outputs: {
                    valveA: '"进料阀A"',
                    valveB: '"进料阀B"',
                    drainValve: '"排料阀"',
                    mixerMotor: '"搅拌电机"',
                    heaterOn: '"加热接触器"',
                    running: '"DB_PlantIO".mixRunning',
                    paused: '"DB_PlantIO".mixPaused',
                    faultActive: '"DB_PlantIO".mixFault',
                    faultCode: '"DB_PlantIO".mixFaultCode',
                    stepNo: '"DB_PlantIO".mixStep',
                    batchCount: '"DB_PlantIO".mixBatchCount',
                    batchFull: '"DB_PlantIO".mixDone',
                  },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 2: 多工位物料分拣梯形图 FB 调用',
        rungs: [
          {
            steps: [
              { contact: '"系统使能总开关"' },
              {
                call: {
                  instance: '"DB_SortInst"',
                  inputs: {
                    autoMode: '"DB_PlantIO".sortAutoMode',
                    startCmd: '"启动分拣按钮"',
                    stopCmd: '"停止按钮NC"',
                    pauseCmd: '"DB_PlantIO".sortPauseCmd',
                    eStopNC: '"急停按钮NC"',
                    faultReset: '"故障复位按钮"',
                    airPressureOk: '"气源压力正常"',
                    conveyorOverloadNC: '"输送带过载NC"',
                    entrySensor: '"入口光电传感器"',
                    heightHighSensor: '"超高光电传感器"',
                    stationASensor: '"A区到位传感器"',
                    stationBSensor: '"B区到位传感器"',
                    pushAExtLim: '"A推杆伸出限位"',
                    pushARetLim: '"A推杆缩回限位"',
                    pushBExtLim: '"B推杆伸出限位"',
                    pushBRetLim: '"B推杆缩回限位"',
                    pushTimeout: 'T#3S',
                    batchTarget: 'Int#20',
                    clearCount: '"DB_PlantIO".sortClearCount',
                    manConveyor: 'FALSE',
                    manPushA: 'FALSE',
                    manPushB: 'FALSE',
                  },
                  outputs: {
                    conveyorRun: '"分拣输送带"',
                    pushACmd: '"A道推杆"',
                    pushBCmd: '"B道推杆"',
                    running: '"DB_PlantIO".sortRunning',
                    paused: '"DB_PlantIO".sortPaused',
                    faultActive: '"DB_PlantIO".sortFault',
                    faultCode: '"DB_PlantIO".sortFaultCode',
                    stepNo: '"DB_PlantIO".sortStep',
                    countA: '"DB_PlantIO".sortCountA',
                    countB: '"DB_PlantIO".sortCountB',
                    batchFull: '"DB_PlantIO".sortDone',
                  },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 3: 双泵恒压轮换梯形图 FB 调用',
        rungs: [
          {
            steps: [
              { contact: '"系统使能总开关"' },
              {
                call: {
                  instance: '"DB_PumpInst"',
                  inputs: {
                    autoMode: '"DB_PlantIO".pumpAutoMode',
                    startCmd: '"启动供水按钮"',
                    stopCmd: '"停止按钮NC"',
                    eStopNC: '"急停按钮NC"',
                    faultReset: '"故障复位按钮"',
                    waterLevelOk: '"水箱液位正常"',
                    pump1OverloadNC: '"1号泵热继电器NC"',
                    pump2OverloadNC: '"2号泵热继电器NC"',
                    rawPressure: '"管网压力AI"',
                    lowPressBar: 'Real#2.5',
                    highPressBar: 'Real#4.5',
                    switchDeadband: 'T#500MS',
                    dryRunDelay: 'T#2S',
                    manPump1: '"DB_PlantIO".manPump1',
                    manPump2: '"DB_PlantIO".manPump2',
                  },
                  outputs: {
                    pump1Run: '"1号主水泵"',
                    pump2Run: '"2号主水泵"',
                    pressureBar: '"DB_PlantIO".pumpPressBar',
                    activeDutyPump: '"DB_PlantIO".pumpActiveDuty',
                    systemRunning: '"DB_PlantIO".pumpSysRun',
                    faultActive: '"DB_PlantIO".pumpFault',
                    faultCode: '"DB_PlantIO".pumpFaultCode',
                    sensorFault: '"DB_PlantIO".pumpSensorFault',
                    dryRunFault: '"DB_PlantIO".pumpDryRunFault',
                  },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 4: 总故障汇集指示灯',
        rungs: [
          {
            branches: [
              [{ contact: '"DB_PlantIO".mixFault' }],
              [{ contact: '"DB_PlantIO".sortFault' }],
              [{ contact: '"DB_PlantIO".pumpFault' }],
            ],
            steps: [{ coil: '"系统总故障报警灯"' }],
          },
        ],
      },
    ],
  };
}

async function main() {
  assertNoActiveGatewayLock();
  const pid = process.pid;
  const runtimeDir = path.join(os.tmpdir(), `tia_gw_lad_e2e_${pid}`);
  const projectDir = path.join(os.tmpdir(), `tia_lad_full_proj_${pid}`);
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const gw = new McpStdioClient({
    name: 'GatewayD',
    command: NODE_EXE,
    args: [GATEWAY_JS],
    env: { D_RUNTIME_DIR: runtimeDir },
    stderrLog: (s) => process.stderr.write(`[GW] ${s}`),
  });

  const summary = {
    startedAt: new Date().toISOString(),
    steps: [],
    ok: false,
  };
  const record = (step, ok, detail) => {
    summary.steps.push({ step, ok, detail });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${step}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    if (!ok) throw new Error(`Step failed: ${step} -> ${JSON.stringify(detail)}`);
  };

  try {
    await gw.start(30000);

    // 1. Offline d_analyze check (audit + preview_lad) before connecting TIA
    const auditRes = await gwCall(gw, 'd_analyze', { action: 'audit', dir: LAD_DIR }, 30000);
    record('d_analyze(audit)', auditRes.ok !== false && Number(auditRes.criticalCount || 0) === 0, {
      filesScanned: auditRes.filesScanned,
      criticalCount: auditRes.criticalCount,
      warningCount: auditRes.warningCount,
    });

    const dualPumpSpecText = fs.readFileSync(path.join(LAD_DIR, 'FB_DualPumpControl_LAD.lad-spec.json'), 'utf8');
    const previewRes = await gwCall(gw, 'd_analyze', { action: 'preview_lad', content: dualPumpSpecText }, 30000);
    const ascii = previewRes.ascii || previewRes.preview || previewRes.text || '';
    record('d_analyze(preview_lad)', previewRes.ok !== false && ascii.includes('Network') && (ascii.includes('──') || ascii.includes('-[')), {
      length: ascii.length,
      networkCount: previewRes.networkCount,
    });

    // 2. Connect isolated V20 session via Upstream B
    const useRes = await gwCall(gw, 'd_use', { server: 'b' }, 30000);
    record('d_use(b)', useRes.ok !== false && useRes.active === 'b', { active: useRes.active });

    const connRes = await gwCall(gw, 'd_call', { server: 'b', tool: 'ConnectIsolated', arguments: {}, timeoutMs: 120000 }, 130000);
    record('ConnectIsolated', connRes && (connRes.ok !== false), connRes.message || 'connected');

    const createRes = await gwCall(
      gw,
      'd_call',
      {
        server: 'b',
        tool: 'CreateProject',
        arguments: { directoryPath: projectDir, projectName: 'LadPlantE2E', closeForeignProject: false },
        timeoutMs: 90000,
      },
      100000
    );
    record('CreateProject', createRes && createRes.ok !== false, projectDir);

    const addDev = await gwCall(
      gw,
      'd_call',
      {
        server: 'b',
        tool: 'AddDeviceWithFallback',
        arguments: {
          preferredMlfb: '6ES7 513-1AM03-0AB0',
          preferredVersion: 'V3.0',
          deviceName: 'PLC_1',
          family: 'S7-1500',
        },
        timeoutMs: 90000,
      },
      100000
    );
    record('AddDeviceWithFallback', addDev && addDev.ok !== false, { mlfbUsed: addDev.mlfbUsed, versionUsed: addDev.versionUsed });

    // 3. Import Chinese PLC tag table & Global DB via PlcBuildAndImport
    const tagSpec = {
      tableName: 'Plant_IO',
      tags: [
        { name: '系统使能总开关', dataTypeName: 'Bool', logicalAddress: '%M0.0' },
        { name: '启动配料按钮', dataTypeName: 'Bool', logicalAddress: '%M0.1' },
        { name: '启动分拣按钮', dataTypeName: 'Bool', logicalAddress: '%M0.2' },
        { name: '启动供水按钮', dataTypeName: 'Bool', logicalAddress: '%M0.3' },
        { name: '停止按钮NC', dataTypeName: 'Bool', logicalAddress: '%M0.4' },
        { name: '急停按钮NC', dataTypeName: 'Bool', logicalAddress: '%M0.5' },
        { name: '故障复位按钮', dataTypeName: 'Bool', logicalAddress: '%M0.6' },
        { name: '搅拌过载保护NC', dataTypeName: 'Bool', logicalAddress: '%M0.7' },
        { name: '低液位传感器', dataTypeName: 'Bool', logicalAddress: '%M1.0' },
        { name: '中液位传感器', dataTypeName: 'Bool', logicalAddress: '%M1.1' },
        { name: '高液位传感器', dataTypeName: 'Bool', logicalAddress: '%M1.2' },
        { name: '气源压力正常', dataTypeName: 'Bool', logicalAddress: '%M1.3' },
        { name: '输送带过载NC', dataTypeName: 'Bool', logicalAddress: '%M1.4' },
        { name: '入口光电传感器', dataTypeName: 'Bool', logicalAddress: '%M1.5' },
        { name: '超高光电传感器', dataTypeName: 'Bool', logicalAddress: '%M1.6' },
        { name: 'A区到位传感器', dataTypeName: 'Bool', logicalAddress: '%M1.7' },
        { name: 'B区到位传感器', dataTypeName: 'Bool', logicalAddress: '%M2.0' },
        { name: 'A推杆伸出限位', dataTypeName: 'Bool', logicalAddress: '%M2.1' },
        { name: 'A推杆缩回限位', dataTypeName: 'Bool', logicalAddress: '%M2.2' },
        { name: 'B推杆伸出限位', dataTypeName: 'Bool', logicalAddress: '%M2.3' },
        { name: 'B推杆缩回限位', dataTypeName: 'Bool', logicalAddress: '%M2.4' },
        { name: '水箱液位正常', dataTypeName: 'Bool', logicalAddress: '%M2.5' },
        { name: '1号泵热继电器NC', dataTypeName: 'Bool', logicalAddress: '%M2.6' },
        { name: '2号泵热继电器NC', dataTypeName: 'Bool', logicalAddress: '%M2.7' },
        { name: '管网压力AI', dataTypeName: 'Int', logicalAddress: '%MW10' },
        { name: '进料阀A', dataTypeName: 'Bool', logicalAddress: '%M4.0' },
        { name: '进料阀B', dataTypeName: 'Bool', logicalAddress: '%M4.1' },
        { name: '搅拌电机', dataTypeName: 'Bool', logicalAddress: '%M4.2' },
        { name: '加热接触器', dataTypeName: 'Bool', logicalAddress: '%M4.3' },
        { name: '排料阀', dataTypeName: 'Bool', logicalAddress: '%M4.4' },
        { name: '分拣输送带', dataTypeName: 'Bool', logicalAddress: '%M4.5' },
        { name: 'A道推杆', dataTypeName: 'Bool', logicalAddress: '%M4.6' },
        { name: 'B道推杆', dataTypeName: 'Bool', logicalAddress: '%M4.7' },
        { name: '1号主水泵', dataTypeName: 'Bool', logicalAddress: '%M5.0' },
        { name: '2号主水泵', dataTypeName: 'Bool', logicalAddress: '%M5.1' },
        { name: '系统总故障报警灯', dataTypeName: 'Bool', logicalAddress: '%M5.2' },
      ],
    };
    const tagImport = await gwCall(
      gw,
      'd_call',
      {
        server: 'b',
        tool: 'PlcBuildAndImport',
        arguments: { softwarePath: 'PLC_1', kind: 'tagtable', json: JSON.stringify(tagSpec), compileAfter: false, dryRun: false },
        timeoutMs: 60000,
      },
      70000
    );
    record('PlcBuildAndImport(tagtable Plant_IO)', tagImport && tagImport.ok !== false, tagImport.importedTagTables || 'imported');

    const dbSpec = {
      dbName: 'DB_PlantIO',
      dbNumber: 100,
      staticMembers: [
        { name: 'mixAutoMode', datatype: 'Bool', startValue: 'TRUE' },
        { name: 'mixPauseCmd', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'mixClearCount', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'mixTempActual', datatype: 'Real', startValue: '25.0' },
        { name: 'mixRunning', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'mixPaused', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'mixStep', datatype: 'Int', startValue: '0' },
        { name: 'mixDone', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'mixFault', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'mixFaultCode', datatype: 'Int', startValue: '0' },
        { name: 'mixBatchCount', datatype: 'Int', startValue: '0' },
        { name: 'sortAutoMode', datatype: 'Bool', startValue: 'TRUE' },
        { name: 'sortPauseCmd', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'sortClearCount', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'sortRunning', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'sortPaused', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'sortStep', datatype: 'Int', startValue: '0' },
        { name: 'sortCountA', datatype: 'Int', startValue: '0' },
        { name: 'sortCountB', datatype: 'Int', startValue: '0' },
        { name: 'sortDone', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'sortFault', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'sortFaultCode', datatype: 'Int', startValue: '0' },
        { name: 'pumpAutoMode', datatype: 'Bool', startValue: 'TRUE' },
        { name: 'manPump1', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'manPump2', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'pumpPressBar', datatype: 'Real', startValue: '0.0' },
        { name: 'pumpActiveDuty', datatype: 'Int', startValue: '1' },
        { name: 'pumpSysRun', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'pumpFault', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'pumpFaultCode', datatype: 'Int', startValue: '0' },
        { name: 'pumpSensorFault', datatype: 'Bool', startValue: 'FALSE' },
        { name: 'pumpDryRunFault', datatype: 'Bool', startValue: 'FALSE' },
      ],
    };
    const dbImport = await gwCall(
      gw,
      'd_call',
      {
        server: 'b',
        tool: 'PlcBuildAndImport',
        arguments: { softwarePath: 'PLC_1', kind: 'globaldb', json: JSON.stringify(dbSpec), compileAfter: false, dryRun: false },
        timeoutMs: 60000,
      },
      70000
    );
    record('PlcBuildAndImport(globaldb DB_PlantIO)', dbImport && dbImport.ok !== false, dbImport.importedBlocks || 'imported');

    // 4. Write the 3 industrial LAD FBs using d_write_block(format: 'lad-spec', confirm: true, read_back: true)
    //    and verify V20 Chinese block/network title & comment XML injection round-trip read-back!
    const fbNames = ['FB_LiquidMixer_LAD', 'FB_MultiStationSort_LAD', 'FB_DualPumpControl_LAD'];
    for (const fb of fbNames) {
      const specContent = fs.readFileSync(path.join(LAD_DIR, `${fb}.lad-spec.json`), 'utf8');
      const specObj = JSON.parse(specContent);
      const wr = await gwCall(
        gw,
        'd_write_block',
        {
          block: fb,
          format: 'lad-spec',
          plc: 'PLC_1',
          content: specContent,
          confirm: true,
          read_back: true,
        },
        120000
      );
      const rdXmlRes = await gwCall(gw, 'd_read_block', { block: fb, format: 'xml', plc: 'PLC_1' }, 60000);
      const xmlText = readXmlFromReadBlockRes(rdXmlRes);
      const parsedTitles = assertSpecTitlesRoundTrip(specObj, xmlText, fb);
      record(`d_write_block(${fb})`, wr && wr.ok !== false && wr.executed === true && wr.v20TitleInjection && wr.v20TitleInjection.ok === true, {
        executed: wr.executed,
        readBackOk: !!(wr.readBack && wr.readBack.ok !== false),
        v20TitleInjection: wr.v20TitleInjection,
        roundTripNetworks: parsedTitles.networks.length,
        warnings: wr.warnings ? wr.warnings.length : 0,
      });
    }

    // Compile before transactional overwrite so blocks reach IsConsistent=true (ExportBlock prerequisite)
    const preTxCmp = await gwCall(gw, 'd_compile', { plc: 'PLC_1' }, 120000);
    const preErr = Number(preTxCmp.errorCount ?? preTxCmp.ErrorCount ?? preTxCmp.errors?.length ?? -1);
    const preWarn = Number(preTxCmp.warningCount ?? preTxCmp.WarningCount ?? preTxCmp.warnings?.length ?? -1);
    record('d_compile(pre-tx FBs)', preTxCmp.ok !== false && preErr === 0 && preWarn === 0, {
      errorCount: preErr,
      warningCount: preWarn,
    });

    // 5. Verify transactional:true on FB_DualPumpControl_LAD:
    //    5a) Valid transactional update -> backup + compile gate pass + committed
    const dualSpecObj = JSON.parse(dualPumpSpecText);
    dualSpecObj.networks[0].title = `${dualSpecObj.networks[0].title} [TX-Verified]`;
    const txValidRes = await gwCall(
      gw,
      'd_write_block',
      {
        block: 'FB_DualPumpControl_LAD',
        format: 'lad-spec',
        plc: 'PLC_1',
        content: JSON.stringify(dualSpecObj, null, 2),
        transactional: true,
        confirm: true,
      },
      120000
    );
    record(
      'd_write_block(transactional valid)',
      txValidRes &&
        txValidRes.ok !== false &&
        txValidRes.executed === true &&
        txValidRes.transactional === true &&
        txValidRes.v20TitleInjection &&
        txValidRes.v20TitleInjection.ok === true,
      {
        executed: txValidRes.executed,
        backupState: txValidRes.backup && (txValidRes.backup.status || txValidRes.backup.state),
        backupPath: txValidRes.backup && txValidRes.backup.path ? path.basename(txValidRes.backup.path) : null,
        v20TitleInjection: txValidRes.v20TitleInjection,
      }
    );

    //    5b) Intentionally broken transactional update that imports cleanly (calling missing FC)
    //        and fails CompileAndDiagnosePlc -> triggers XML auto-rollback!
    const brokenSpecObj = JSON.parse(dualPumpSpecText);
    brokenSpecObj.networks.push({
      title: 'Broken network for rollback test',
      rungs: [
        {
          steps: [
            { contact: '#autoMode' },
            { call: { block: 'FC_NonExistent_RollbackGate', inputs: { inSig: '#autoMode' } } },
          ],
        },
      ],
    });
    let txBroken;
    try {
      txBroken = await gw.callTool(
        'd_write_block',
        {
          block: 'FB_DualPumpControl_LAD',
          format: 'lad-spec',
          plc: 'PLC_1',
          content: JSON.stringify(brokenSpecObj, null, 2),
          transactional: true,
          on_compile_error: 'rollback',
          confirm: true,
        },
        120000
      );
    } catch (txErr) {
      txBroken = txErr.toolResult || { ok: false, message: txErr.message };
    }
    const rb = txBroken.rollback || {};
    const rolledBack =
      txBroken.ok === false &&
      txBroken.executed === false &&
      (rb.succeeded === true || rb.restored === true || rb.ok === true || rb.attempted === true);
    record('d_write_block(transactional auto-rollback)', rolledBack, {
      ok: txBroken.ok,
      executed: txBroken.executed,
      failedStep: txBroken.failedStep,
      error: (txBroken.error || txBroken.message || '').slice(0, 200),
      compileDiagnostics: txBroken.compileDiagnostics || null,
      rollback: rb,
    });

    // 6. Create Instance DBs for the 3 FBs via d_write_block(format: 'scl')
    const idbDefs = [
      ['DB_MixerInst', 'FB_LiquidMixer_LAD'],
      ['DB_SortInst', 'FB_MultiStationSort_LAD'],
      ['DB_PumpInst', 'FB_DualPumpControl_LAD'],
    ];
    for (const [dbName, fbName] of idbDefs) {
      const idbSrc = `DATA_BLOCK "${dbName}"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\n"${fbName}"\nBEGIN\nEND_DATA_BLOCK\n`;
      const wrIdb = await gwCall(
        gw,
        'd_write_block',
        { block: dbName, format: 'scl', plc: 'PLC_1', content: idbSrc, confirm: true },
        90000
      );
      record(`d_write_block(${dbName} IDB)`, wrIdb && wrIdb.ok !== false && wrIdb.executed === true, {
        executed: wrIdb.executed,
      });
    }

    // 7. Write OB1 Main in LAD via d_write_block(format: 'lad-spec') calling all 3 FBs + verify Chinese title round-trip
    const mainSpec = buildMainOb1Spec();
    const wrMain = await gwCall(
      gw,
      'd_write_block',
      { block: 'Main', format: 'lad-spec', plc: 'PLC_1', content: JSON.stringify(mainSpec, null, 2), confirm: true, read_back: true },
      120000
    );
    const rdMainXml = await gwCall(gw, 'd_read_block', { block: 'Main', format: 'xml', plc: 'PLC_1' }, 60000);
    const mainParsedTitles = assertSpecTitlesRoundTrip(mainSpec, readXmlFromReadBlockRes(rdMainXml), 'Main');
    record(
      'd_write_block(Main OB1 LAD)',
      wrMain && wrMain.ok !== false && wrMain.executed === true && wrMain.v20TitleInjection && wrMain.v20TitleInjection.ok === true,
      {
        executed: wrMain.executed,
        readBackOk: !!(wrMain.readBack && wrMain.readBack.ok !== false),
        v20TitleInjection: wrMain.v20TitleInjection,
        roundTripNetworks: mainParsedTitles.networks.length,
      }
    );

    // 8. d_compile -> assert 0 errors, 0 warnings
    const cmp = await gwCall(gw, 'd_compile', { plc: 'PLC_1' }, 120000);
    const errCount = Number(cmp.errorCount ?? cmp.ErrorCount ?? cmp.errors?.length ?? -1);
    const warnCount = Number(cmp.warningCount ?? cmp.WarningCount ?? cmp.warnings?.length ?? -1);
    record('d_compile(PLC_1)', cmp.ok !== false && errCount === 0 && warnCount === 0, {
      errorCount: errCount,
      warningCount: warnCount,
      errors: cmp.errors || cmp.Errors || [],
      warnings: cmp.warnings || cmp.Warnings || [],
    });

    // 9. d_finish -> offline + compile + save
    const fin = await gwCall(gw, 'd_finish', { plc: 'PLC_1' }, 150000);
    record('d_finish(PLC_1)', fin && fin.ok !== false && fin.finished === true, {
      finished: fin.finished,
      steps: (fin.steps || []).map((s) => `${s.step}:${s.ok}`),
    });

    summary.ok = true;
    console.log('\nGATEWAY D FULL-PROJECT LAD INTEGRATION: ALL PASS');
  } finally {
    await gwCall(gw, 'd_call', { server: 'b', tool: 'CloseProject', arguments: { closeForeignProject: false }, timeoutMs: 20000 }, 25000).catch(() => {});
    await gwCall(gw, 'd_call', { server: 'b', tool: 'Disconnect', arguments: {}, timeoutMs: 20000 }, 25000).catch(() => {});
    await gw.close(4000).catch(() => {});
    try { fs.rmSync(projectDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(runtimeDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
