#!/usr/bin/env node
'use strict';

/**
 * Factory I/O × PLCSIM Advanced V7.0 实时物理联调遥测监控器
 * - 通过 plcsim-adv-bridge.exe s7-read-db 轮询非优化 DB_FIO_Telemetry (32 字节)
 * - 可选同步探测 Factory I/O Web API (http://127.0.0.1:7410/api/tags)
 * - 自动识别运行里程碑（正常分拣计数、急停 0x8402、超时 0x8401、传感器冲突 0x8403 及安全复位恢复）
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { DEFAULT_PLCSIM_BRIDGE_EXE } = require('../runner/tia-mcp-client');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseArgs(argv) {
  const opts = {
    infoPath: path.join(__dirname, 'station_runtime_info.json'),
    snapshot: false,
    watch: false,
    durationSec: 120,
    intervalMs: 300,
    outPath: path.join(__dirname, 'cosim_trace.json'),
    webApiUrl: 'http://127.0.0.1:7410/api/tags',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--snapshot') opts.snapshot = true;
    else if (a === '--watch') opts.watch = true;
    else if (a === '--info' && argv[i + 1]) opts.infoPath = path.resolve(argv[++i]);
    else if (a === '--duration' && argv[i + 1]) opts.durationSec = Number(argv[++i]);
    else if (a === '--interval' && argv[i + 1]) opts.intervalMs = Number(argv[++i]);
    else if (a === '--out' && argv[i + 1]) opts.outPath = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!opts.snapshot && !opts.watch) opts.snapshot = true;
  return opts;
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

function readTelemetry(ip, dbNum) {
  const raw = execFileSync(
    DEFAULT_PLCSIM_BRIDGE_EXE,
    ['s7-read-db', '--ip', ip, '--db', String(dbNum), '--offset', '0', '--size', '32', '--retries', '2'],
    { encoding: 'utf8', timeout: 10000, windowsHide: true }
  );
  const parsed = JSON.parse(String(raw || '').trim());
  if (!parsed || !parsed.ok || !parsed.data || !parsed.data.base64) {
    throw new Error(`s7-read-db failed: ${raw}`);
  }
  const buf = Buffer.from(parsed.data.base64, 'base64');
  return {
    cpuStatus: parsed.data.cpuStatus,
    telemetry: decodeTelemetry32(buf),
  };
}

function probeFactoryIoWebApi(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 700 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          const tags = JSON.parse(body);
          if (!Array.isArray(tags)) return resolve(null);
          const failures = tags.filter((t) => t && (t.openCircuit || t.shortCircuit || t.isForced)).map((t) => ({
            name: t.name,
            openCircuit: t.openCircuit,
            shortCircuit: t.shortCircuit,
            isForced: t.isForced,
            forcedValue: t.forcedValue,
          }));
          const counterTag = tags.find((t) => t && t.name === 'Counter');
          resolve({
            available: true,
            tagCount: tags.length,
            counter: counterTag ? counterTag.value : null,
            activeFailuresOrForces: failures,
          });
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function stateSignature(t) {
  return [
    t.iStep,
    t.wStatusHex,
    t.bSafetyOk,
    t.bRunning,
    t.bFault,
    t.bEStopOk,
    t.bSensorConflict,
    t.bTimeoutFault,
    t.bAutoMode,
    t.bFioRunning,
    t.diHighCount,
    t.diLowCount,
    t.diTotalCount,
    t.diFaultCount,
    t.outConvEntry,
    t.outLoad,
    t.outTransfLeft,
    t.outTransfRight,
  ].join('|');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node cosim-monitor.js [--snapshot | --watch --duration 120 --interval 300 --out cosim_trace.json]');
    return;
  }

  const info = JSON.parse(fs.readFileSync(opts.infoPath, 'utf8'));
  const ip = info.plcIp;
  const dbNum = info.telemetryDbNumber;

  if (opts.snapshot && !opts.watch) {
    const snap = readTelemetry(ip, dbNum);
    const web = await probeFactoryIoWebApi(opts.webApiUrl);
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), plcIp: ip, dbNumber: dbNum, ...snap, factoryIoWebApi: web }, null, 2));
    return;
  }

  const startMs = Date.now();
  const endMs = startMs + opts.durationSec * 1000;
  const samples = [];
  const events = [];
  let prevSig = '';
  let prevFaults = new Set();
  let lastFaultTripped = null;

  console.log(`Watching DB${dbNum} on ${ip} for ${opts.durationSec}s (interval=${opts.intervalMs}ms)...`);

  while (Date.now() < endMs) {
    const tNow = new Date();
    const elapsedSec = ((tNow.getTime() - startMs) / 1000).toFixed(1);
    try {
      const snap = readTelemetry(ip, dbNum);
      const t = snap.telemetry;
      const sig = stateSignature(t);
      const web = await probeFactoryIoWebApi(opts.webApiUrl);

      if (sig !== prevSig) {
        const record = {
          timestamp: tNow.toISOString(),
          elapsedSec: Number(elapsedSec),
          cpuStatus: snap.cpuStatus,
          ...t,
          webApiFailures: web ? web.activeFailuresOrForces : null,
        };
        samples.push(record);
        prevSig = sig;
        console.log(
          `[${elapsedSec.padStart(5)}s] step=${String(t.iStep).padStart(2)} status=${t.wStatusHex} ` +
          `safe=${t.bSafetyOk ? 1 : 0} run=${t.bRunning ? 1 : 0} fault=${t.bFault ? 1 : 0} estop=${t.bEStopOk ? 1 : 0} ` +
          `H=${t.diHighCount} L=${t.diLowCount} Tot=${t.diTotalCount} Fcnt=${t.diFaultCount} hb=${t.diScanHeartbeat}` +
          (web && web.activeFailuresOrForces.length ? ` webFail=${JSON.stringify(web.activeFailuresOrForces)}` : '')
        );

        if (t.bFault && ['0x8401', '0x8402', '0x8403'].includes(t.wStatusHex)) {
          lastFaultTripped = t.wStatusHex;
          if (!prevFaults.has(t.wStatusHex)) {
            prevFaults.add(t.wStatusHex);
            events.push({ type: 'FAULT_LATCHED', code: t.wStatusHex, elapsedSec: Number(elapsedSec), outputsAllZero: !(t.outConvEntry || t.outLoad || t.outTransfLeft || t.outTransfRight || t.outConvLeft || t.outConvRight) });
          }
        } else if (!t.bFault && t.bSafetyOk && lastFaultTripped) {
          events.push({ type: 'FAULT_RECOVERED', recoveredFrom: lastFaultTripped, elapsedSec: Number(elapsedSec) });
          lastFaultTripped = null;
        }
      }
    } catch (e) {
      console.error(`[${elapsedSec}s] poll error: ${e.message}`);
    }
    await sleep(opts.intervalMs);
  }

  const outObj = {
    generatedAt: new Date().toISOString(),
    plcIp: ip,
    telemetryDbNumber: dbNum,
    durationSec: opts.durationSec,
    events,
    samples,
  };
  fs.writeFileSync(opts.outPath, JSON.stringify(outObj, null, 2) + '\n', 'utf8');
  console.log(`Saved ${samples.length} state-change samples and ${events.length} fault events -> ${opts.outPath}`);
}

main().catch((err) => {
  console.error('FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
