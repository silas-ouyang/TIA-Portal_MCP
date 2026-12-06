#!/usr/bin/env node
'use strict';

/**
 * Factory I/O × TIA Portal V20 × PLCSIM Advanced V7.0 真实 3D 产线联合仿真与三类故障注入全自动验收脚本
 *
 * 依赖前置：
 *  - PLCSIM Advanced V7.0 实例 "factoryio" (192.168.250.10) 处于 Run 状态
 *  - Factory I/O 已加载 "Sorting by Height (Basic)"、启用 Web API (127.0.0.1:7410)、连接 Siemens S7-PLCSIM 并运行 (F5)
 *
 * 验收内容：
 *  - Stage 0: 实时双向通信与传感器极性验证
 *  - Stage 1: 安全继电器复位 + 真实 3D 高低件分拣 (>=2 高件, >=2 低件) + %QW30 Counter 一致性
 *  - Stage 2: 故障场景 1 — 运行中拍急停 (0x8402) + 停机锁存不自启 + 安全复位恢复
 *  - Stage 3: 故障场景 2 — 装载传感器断开/卡料超时保护 (0x8401, T#8s) + 清理复位恢复
 *  - Stage 4: 故障场景 3 — 高位光电常亮逻辑冲突 (0x8403, T#200ms) + 带病拒复位 + 排除后安全恢复
 *  - 生成验收报告：benchmarks/logs/fio_sorting_cosim_report.{json,md}
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { execFileSync } = require('child_process');
const { REPO_ROOT, DEFAULT_PLCSIM_BRIDGE_EXE } = require('../runner/tia-mcp-client');

const BASE_API = 'http://127.0.0.1:7410';
const INFO_PATH = path.join(__dirname, 'station_runtime_info.json');
const REPORT_JSON = path.join(REPO_ROOT, 'benchmarks', 'logs', 'fio_sorting_cosim_report.json');
const REPORT_MD = path.join(REPO_ROOT, 'benchmarks', 'logs', 'fio_sorting_cosim_report.md');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function httpJson(method, urlPath, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      `${BASE_API}${urlPath}`,
      {
        method,
        timeout: 4000,
        headers: payload
          ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`HTTP ${res.statusCode} on ${method} ${urlPath}: ${raw}`));
          }
          try {
            resolve(raw ? JSON.parse(raw) : null);
          } catch (e) {
            reject(new Error(`Invalid JSON on ${method} ${urlPath}: ${raw}`));
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); reject(new Error(`Timeout on ${method} ${urlPath}`)); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function decodeTelemetry32(b) {
  const bit = (byteIdx, bitIdx) => (b[byteIdx] & (1 << bitIdx)) !== 0;
  const statusWord = b.readUInt16BE(6);
  const lastFaultWord = b.readUInt16BE(28);
  return {
    bSafetyOk: bit(0, 0),
    bRunning: bit(0, 1),
    bFault: bit(0, 2),
    bEStopOk: bit(0, 3),
    bSensorConflict: bit(0, 4),
    bTimeoutFault: bit(0, 5),
    bAutoMode: bit(0, 6),
    bFioRunning: bit(0, 7),
    rawHigh: bit(1, 0),
    rawLow: bit(1, 1),
    rawPallet: bit(1, 2),
    rawLoaded: bit(1, 3),
    rawLeftEntry: bit(1, 4),
    rawLeftExit: bit(1, 5),
    rawRightEntry: bit(1, 6),
    rawRightExit: bit(1, 7),
    outConvEntry: bit(2, 0),
    outLoad: bit(2, 1),
    outTransfLeft: bit(2, 2),
    outTransfRight: bit(2, 3),
    outConvLeft: bit(2, 4),
    outConvRight: bit(2, 5),
    outStartLight: bit(2, 6),
    outResetLight: bit(2, 7),
    rawStartBtn: bit(3, 0),
    rawStopBtnNC: bit(3, 1),
    rawResetBtn: bit(3, 2),
    outStopLight: bit(3, 3),
    bWaitReset: bit(3, 4),
    bMotionPermissive: bit(3, 5),
    bLeftEntryDet: bit(3, 6),
    bRightEntryDet: bit(3, 7),
    iStep: b.readInt16BE(4),
    wStatus: statusWord,
    wStatusHex: '0x' + statusWord.toString(16).toUpperCase().padStart(4, '0'),
    diHighCount: b.readInt32BE(8),
    diLowCount: b.readInt32BE(12),
    diTotalCount: b.readInt32BE(16),
    diFaultCount: b.readInt32BE(20),
    diScanHeartbeat: b.readInt32BE(24),
    wLastFaultCode: lastFaultWord,
    wLastFaultCodeHex: '0x' + lastFaultWord.toString(16).toUpperCase().padStart(4, '0'),
    iLastPartType: b.readInt16BE(30),
  };
}

function allMotionStopped(t) {
  return !(t.outConvEntry || t.outLoad || t.outTransfLeft || t.outTransfRight || t.outConvLeft || t.outConvRight);
}

function readTelemetry(ip, dbNum) {
  const raw = execFileSync(
    DEFAULT_PLCSIM_BRIDGE_EXE,
    ['s7-read-db', '--ip', ip, '--db', String(dbNum), '--offset', '0', '--size', '32', '--retries', '3'],
    { encoding: 'utf8', timeout: 10000, windowsHide: true }
  );
  const parsed = JSON.parse(String(raw || '').trim());
  if (!parsed || !parsed.ok || !parsed.data || !parsed.data.base64) {
    throw new Error(`s7-read-db failed: ${raw}`);
  }
  return {
    cpuStatus: parsed.data.cpuStatus,
    t: decodeTelemetry32(Buffer.from(parsed.data.base64, 'base64')),
  };
}

async function fioGetTags() {
  return httpJson('GET', '/api/tags');
}
async function fioForce(items) {
  return httpJson('PUT', '/api/tag/values-force/by-name', items);
}
async function fioRelease(names) {
  return httpJson('PUT', '/api/tag/values-release/by-name', names);
}
async function fioAlwaysOff(name, enabled) {
  return httpJson('PUT', '/api/tag/values-alwaysoff/by-name', [{ name, value: Boolean(enabled) }]);
}
async function fioAlwaysOn(name, enabled) {
  return httpJson('PUT', '/api/tag/values-alwayson/by-name', [{ name, value: Boolean(enabled) }]);
}
async function pulseTag(name, holdMs = 450, settleMs = 350) {
  await fioForce([{ name, value: true }]);
  await sleep(holdMs);
  await fioRelease([name]);
  await sleep(settleMs);
}

async function waitForTelemetry(ip, dbNum, pred, timeoutMs, intervalMs = 250, traceArr = null, label = '') {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const snap = readTelemetry(ip, dbNum);
    last = snap.t;
    if (traceArr) {
      traceArr.push({ ts: new Date().toISOString(), stage: label, ...last });
    }
    if (pred(last)) return last;
    await sleep(intervalMs);
  }
  throw new Error(`Timeout (${timeoutMs}ms) waiting for [${label}]. Last state: ${JSON.stringify(last)}`);
}

async function resetSceneItems(fioResetOutId, ip, dbNum) {
  await httpJson('PUT', '/api/tag/values', [{ id: fioResetOutId, value: true }]);
  await sleep(300);
  await httpJson('PUT', '/api/tag/values', [{ id: fioResetOutId, value: false }]);
  await sleep(800);
  return waitForTelemetry(
    ip,
    dbNum,
    (t) => !t.rawLoaded && !t.rawPallet && !t.rawLow && !t.rawHigh,
    5000,
    200,
    null,
    'scene_clear'
  );
}

function buildMarkdownReport(rep) {
  const si = rep.stationInfo || {};
  const lines = [
    '# TIA Portal V20 × PLCSIM Advanced V7.0 × Factory I/O 3D 联合仿真验收报告',
    '',
    `- **生成时间**: ${rep.timestamp}`,
    `- **3D 仿真场景**: \`${si.scene || 'Sorting by Height (Basic)'}\``,
    `- **通信架构**: 控制面 \`Siemens S7-PLCSIM\` (PLCSIM Adv V7.0 实例 \`${si.instanceName}\`, IP \`${si.plcIp}\`) + 遥测面 \`Sharp7 S7-102 DB${si.telemetryDbNumber}\` + Factory I/O Web API (\`127.0.0.1:7410\`)`,
    `- **PLC 站点 / CPU**: \`${si.plcName}\` (\`${si.cpuMlfb}\` ${si.cpuVersion})，生产编译 **${si.productionCompile?.errors ?? 0}E / ${si.productionCompile?.warnings ?? 0}W**，\`d_finish=${si.finishOk}\``,
    `- **V20 中文 LAD 回读校验**: ${(si.ladRoundTrips || []).map((x) => `${x.block}(${x.networks}段)`).join('、')}`,
    `- **真实 3D 分拣统计**: 高件=${rep.finalCounts.diHighCount}，低件=${rep.finalCounts.diLowCount}，总计=${rep.finalCounts.diTotalCount}，3D 柜门 \`Counter (%QW30)\`=${rep.finalCounts.fioCounter}，累计故障=${rep.finalCounts.diFaultCount}`,
    `- **总体结论**: **${rep.ok ? 'ALL PASS（全流程与 3 类故障注入验收通过）' : 'FAIL'}**`,
    '',
    '## 分阶段实测结果明细',
    '',
    '| 阶段 | 验证项 | 结果 | 实测关键证据 |',
    '|---|---|---|---|',
  ];
  for (const s of rep.stages) {
    lines.push(`| ${s.stage} | ${s.name} | ${s.ok ? 'PASS' : 'FAIL'} | ${JSON.stringify(s.evidence).replace(/\|/g, '/')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const stationInfo = JSON.parse(fs.readFileSync(INFO_PATH, 'utf8'));
  const ip = stationInfo.plcIp;
  const dbNum = stationInfo.telemetryDbNumber;
  const trace = [];
  const report = {
    ok: false,
    timestamp: new Date().toISOString(),
    stationInfo,
    stages: [],
    finalCounts: null,
    sampleCount: 0,
  };

  const recordStage = (stage, name, okFlag, evidence) => {
    report.stages.push({ stage, name, ok: Boolean(okFlag), evidence });
    console.log(`[${okFlag ? 'PASS' : 'FAIL'}] ${stage} - ${name}: ${JSON.stringify(evidence)}`);
    if (!okFlag) throw new Error(`Stage failed: ${stage} (${name})`);
  };

  // Resolve Factory I/O special tags
  const tags = await fioGetTags();
  const fioResetOut = tags.find((t) => t && t.name === 'FACTORY I/O (Reset)' && t.kind === 'Output');
  assert(fioResetOut && fioResetOut.id, 'Missing FACTORY I/O (Reset) Output tag');

  try {
    // Clear any leftover fault injection & force Auto=TRUE, Manual=FALSE
    await fioAlwaysOff('Emergency stop', false);
    await fioAlwaysOff('Loaded', false);
    await fioAlwaysOn('High sensor', false);
    await fioRelease(['Reset', 'Start', 'Stop']);
    await fioForce([
      { name: 'Auto', value: true },
      { name: 'Manual', value: false },
    ]);
    await sleep(500);

    // Stage 0: Link & Polarity Check
    const s0a = readTelemetry(ip, dbNum);
    await sleep(400);
    const s0b = readTelemetry(ip, dbNum);
    assert(s0a.t.bFioRunning === true, 'Factory I/O must be running');
    assert(s0a.t.bEStopOk === true, 'Emergency stop NC must be TRUE');
    assert(s0a.t.rawStopBtnNC === true, 'Stop NC must be TRUE');
    assert(s0a.t.rawLeftEntry === true && s0a.t.rawRightEntry === true, 'NC retroreflective sensors must be TRUE when clear');
    assert(s0b.t.diScanHeartbeat > s0a.t.diScanHeartbeat, 'OB1 heartbeat must be ticking');
    recordStage('Stage 0', '3D 联调通信与常闭极性校验', true, {
      bFioRunning: s0b.t.bFioRunning,
      bEStopOk: s0b.t.bEStopOk,
      rawStopBtnNC: s0b.t.rawStopBtnNC,
      ncClearSensors: [s0b.t.rawLeftEntry, s0b.t.rawRightEntry],
      heartbeatDelta: s0b.t.diScanHeartbeat - s0a.t.diScanHeartbeat,
    });

    // Stage 1: Reset safety relay, Start, sort >= 2 High & >= 2 Low real 3D boxes
    await resetSceneItems(fioResetOut.id, ip, dbNum);
    await pulseTag('Reset', 450, 400);
    const afterReset0 = readTelemetry(ip, dbNum).t;
    assert(afterReset0.bSafetyOk === true && afterReset0.bFault === false && afterReset0.iStep === 0 && afterReset0.wStatusHex === '0x7000',
      `Unexpected post-reset state: ${JSON.stringify(afterReset0)}`);

    await pulseTag('Start', 450, 400);
    const afterStart0 = readTelemetry(ip, dbNum).t;
    assert(afterStart0.bRunning === true && afterStart0.iStep === 10 && afterStart0.wStatusHex === '0x0000' && afterStart0.outStartLight === true,
      `Unexpected post-start state: ${JSON.stringify(afterStart0)}`);

    console.log('Stage 1: Running real 3D Sorting by Height until High>=2 and Low>=2...');
    const sortedState = await waitForTelemetry(
      ip,
      dbNum,
      (t) => t.diHighCount >= 2 && t.diLowCount >= 2 && t.bRunning,
      90000,
      300,
      trace,
      'Stage1_Sorting'
    );
    await sleep(300);
    const counterTags = await httpJson('GET', '/api/tags/by-name/Counter');
    const fioCounterVal = counterTags && counterTags[0] ? Number(counterTags[0].value) : null;
    assert.strictEqual(fioCounterVal, sortedState.diTotalCount, `Counter (%QW30) mismatch: FIO=${fioCounterVal}, PLC=${sortedState.diTotalCount}`);
    recordStage('Stage 1', '真实 3D 高低件分拣与 %QW30 计数闭环', true, {
      diHighCount: sortedState.diHighCount,
      diLowCount: sortedState.diLowCount,
      diTotalCount: sortedState.diTotalCount,
      fioCounterQW30: fioCounterVal,
    });

    // Stage 2: Fault 1 — Emergency Stop (0x8402) + No Auto-Restart + Safe Reset Recovery
    const countBeforeF1 = sortedState.diTotalCount;
    await fioAlwaysOff('Emergency stop', true);
    const f1Trip = await waitForTelemetry(
      ip,
      dbNum,
      (t) => !t.bEStopOk && !t.bSafetyOk && !t.bRunning && t.bFault && t.iStep === 99 && t.wStatusHex === '0x8402' && allMotionStopped(t),
      3500,
      150,
      trace,
      'Stage2_EStopTrip'
    );
    await fioAlwaysOff('Emergency stop', false);
    await sleep(1500);
    const f1Hold = readTelemetry(ip, dbNum).t;
    assert(f1Hold.bEStopOk === true && f1Hold.bSafetyOk === false && f1Hold.bRunning === false && f1Hold.iStep === 99 && f1Hold.wStatusHex === '0x8402' && allMotionStopped(f1Hold),
      `E-Stop released should NOT auto-restart: ${JSON.stringify(f1Hold)}`);

    await resetSceneItems(fioResetOut.id, ip, dbNum);
    await pulseTag('Reset', 450, 400);
    const f1Cleared = readTelemetry(ip, dbNum).t;
    assert(f1Cleared.bSafetyOk === true && f1Cleared.bFault === false && f1Cleared.iStep === 0 && f1Cleared.wStatusHex === '0x7000');

    await pulseTag('Start', 450, 400);
    const f1Recovered = await waitForTelemetry(
      ip,
      dbNum,
      (t) => t.diTotalCount >= countBeforeF1 + 1 && t.bRunning,
      35000,
      300,
      trace,
      'Stage2_EStopRecover'
    );
    recordStage('Stage 2', '故障注入 1：运行中拍急停 (0x8402) 安全切断与复位恢复', true, {
      latchedCode: f1Trip.wStatusHex,
      allOutputsZeroOnTrip: allMotionStopped(f1Trip),
      noAutoRestartOnRelease: !f1Hold.bRunning && !f1Hold.bSafetyOk,
      countBefore: countBeforeF1,
      countAfterRecover: f1Recovered.diTotalCount,
    });

    // Stage 3: Fault 2 — Jam / Loaded Sensor Open-Circuit Timeout (0x8401, T#8s)
    const countBeforeF2 = f1Recovered.diTotalCount;
    await fioAlwaysOff('Loaded', true);
    console.log('Stage 3: Injected Loaded=AlwaysOff, waiting for T#8s timeout fault (0x8401)...');
    const f2Trip = await waitForTelemetry(
      ip,
      dbNum,
      (t) => t.bTimeoutFault && t.bFault && t.iStep === 99 && t.wStatusHex === '0x8401' && allMotionStopped(t),
      25000,
      300,
      trace,
      'Stage3_TimeoutTrip'
    );
    await fioAlwaysOff('Loaded', false);
    await resetSceneItems(fioResetOut.id, ip, dbNum);
    await pulseTag('Reset', 450, 400);
    const f2Cleared = readTelemetry(ip, dbNum).t;
    assert(!f2Cleared.bFault && !f2Cleared.bTimeoutFault && f2Cleared.iStep === 0 && f2Cleared.wStatusHex === '0x7000');

    await pulseTag('Start', 450, 400);
    const f2Recovered = await waitForTelemetry(
      ip,
      dbNum,
      (t) => t.diTotalCount >= countBeforeF2 + 1 && t.bRunning,
      35000,
      300,
      trace,
      'Stage3_TimeoutRecover'
    );
    recordStage('Stage 3', '故障注入 2：卡料/装载传感断线 8s 超时保护 (0x8401) 与复位恢复', true, {
      latchedCode: f2Trip.wStatusHex,
      bTimeoutFault: f2Trip.bTimeoutFault,
      allOutputsZeroOnTrip: allMotionStopped(f2Trip),
      countBefore: countBeforeF2,
      countAfterRecover: f2Recovered.diTotalCount,
    });

    // Stage 4: Fault 3 — High Sensor Short-Circuit Conflict (0x8403, T#200ms) + Refuse Unsafe Reset
    const countBeforeF3 = f2Recovered.diTotalCount;
    await fioAlwaysOn('High sensor', true);
    console.log('Stage 4: Injected High sensor=AlwaysOn, waiting for 0x8403 conflict fault...');
    const f3Trip = await waitForTelemetry(
      ip,
      dbNum,
      (t) => t.bSensorConflict && t.bFault && t.iStep === 99 && t.wStatusHex === '0x8403' && allMotionStopped(t),
      10000,
      200,
      trace,
      'Stage4_ConflictTrip'
    );

    // Verify unsafe reset while conflict is still active is refused
    await pulseTag('Reset', 450, 500);
    const f3Refused = readTelemetry(ip, dbNum).t;
    assert(f3Refused.bFault === true && f3Refused.iStep === 99 && f3Refused.wStatusHex === '0x8403',
      `Unsafe reset should be refused while High sensor conflict persists: ${JSON.stringify(f3Refused)}`);

    await fioAlwaysOn('High sensor', false);
    await sleep(400);
    await resetSceneItems(fioResetOut.id, ip, dbNum);
    await pulseTag('Reset', 450, 400);
    const f3Cleared = readTelemetry(ip, dbNum).t;
    assert(!f3Cleared.bFault && !f3Cleared.bSensorConflict && f3Cleared.iStep === 0 && f3Cleared.wStatusHex === '0x7000');

    await pulseTag('Start', 450, 400);
    const f3Recovered = await waitForTelemetry(
      ip,
      dbNum,
      (t) => t.diTotalCount >= countBeforeF3 + 1 && t.bRunning,
      35000,
      300,
      trace,
      'Stage4_ConflictRecover'
    );
    recordStage('Stage 4', '故障注入 3：传感器逻辑冲突 (0x8403) 带病拒复位与排除后恢复', true, {
      latchedCode: f3Trip.wStatusHex,
      bSensorConflict: f3Trip.bSensorConflict,
      unsafeResetRefused: f3Refused.iStep === 99 && f3Refused.wStatusHex === '0x8403',
      allOutputsZeroOnTrip: allMotionStopped(f3Trip),
      countBefore: countBeforeF3,
      countAfterRecover: f3Recovered.diTotalCount,
    });

    await sleep(300);
    const finalCounterTags = await httpJson('GET', '/api/tags/by-name/Counter');
    const finalFioCounter = finalCounterTags && finalCounterTags[0] ? Number(finalCounterTags[0].value) : null;
    assert.strictEqual(finalFioCounter, f3Recovered.diTotalCount, 'Final %QW30 Counter sync check');

    report.finalCounts = {
      diHighCount: f3Recovered.diHighCount,
      diLowCount: f3Recovered.diLowCount,
      diTotalCount: f3Recovered.diTotalCount,
      diFaultCount: f3Recovered.diFaultCount,
      fioCounter: finalFioCounter,
    };
    report.sampleCount = trace.length;
    report.ok = true;
    console.log('\nFACTORY I/O x PLCSIM ADV V7.0 x TIA V20 LIVE CO-SIM ACCEPTANCE: ALL PASS');
  } finally {
    await fioAlwaysOff('Emergency stop', false).catch(() => {});
    await fioAlwaysOff('Loaded', false).catch(() => {});
    await fioAlwaysOn('High sensor', false).catch(() => {});
    await fioRelease(['Reset', 'Start', 'Stop', 'Auto', 'Manual']).catch(() => {});

    fs.mkdirSync(path.dirname(REPORT_JSON), { recursive: true });
    fs.writeFileSync(REPORT_JSON, JSON.stringify({ ...report, trace }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(REPORT_MD, buildMarkdownReport(report), 'utf8');
  }
}

main().catch((err) => {
  console.error('FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
