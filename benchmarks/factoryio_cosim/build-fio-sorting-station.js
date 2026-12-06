#!/usr/bin/env node
'use strict';

/**
 * 生产级 S7-1500 整站构建、0E/0W 编译、V20 中文 LAD 回读校验并下载至 PLCSIM Advanced V7.0 ("factoryio")
 * 对应 Factory I/O 3D 场景：Sorting by Height (Basic)
 *
 * 严格遵守 2e632a1 生产规范：
 *  - 零 bSimMode 旁路：FC_FIO_InputMap / FC_FIO_OutputMap 直接读写物理 %I / %Q / %QW
 *  - 复用黄金块 FB_DualEStopInterlock + 适配 3D 链式移载顺控块 FB_FIO_SortingByHeight_Chain
 *  - V20 LAD 功能块 (FB_FIO_Interlock_LAD) 与 OB1 (Main) 带完整中文块/网络标题并做 XML 100% 回读校验
 *  - 使用 plcsim-adv-bridge.exe CLI（自带后台管道守护）持久化实例 "factoryio" 于 Run 状态
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const {
  REPO_ROOT,
  DEFAULT_PLCSIM_BRIDGE_EXE,
  assertNoActiveGatewayLock,
  McpStdioClient,
} = require('../runner/tia-mcp-client');

const GATEWAY_DIR = path.join(REPO_ROOT, 'delivery', 'TIA-MCP-Gateway-D-v1.4.3', 'gateway');
const NODE_EXE = path.join(GATEWAY_DIR, 'runtime', 'node.exe');
const GATEWAY_JS = path.join(GATEWAY_DIR, 'gateway.js');
const { extractSimaticMlMultilingualTexts } = require(path.join(GATEWAY_DIR, 'lib', 'lad_builder'));

const GOLDEN_UDT_DIR = path.join(REPO_ROOT, 'benchmarks', 'golden_library', 'udt');
const GOLDEN_SCL_DIR = path.join(REPO_ROOT, 'benchmarks', 'golden_library', 'scl');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function checkTcpPort(ip, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, ip);
  });
}

async function waitForPlcTcpReady(ip, maxWaitMs = 25000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await checkTcpPort(ip, 102, 1000)) return true;
    await sleep(250);
  }
  return false;
}

function runBridgeCli(args, timeoutMs = 60000) {
  const stdout = execFileSync(DEFAULT_PLCSIM_BRIDGE_EXE, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  const parsed = JSON.parse(String(stdout || '').trim());
  if (!parsed || parsed.ok === false) {
    throw new Error(`plcsim-adv-bridge ${args[0]} failed: ${stdout}`);
  }
  return parsed;
}

function parseArgs(argv) {
  const opts = {
    projectRoot: path.join(__dirname, 'tia_project_out'),
    stationName: 'FIO_SortingByHeight_Station',
    plcName: 'PLC_1',
    plcIp: '192.168.250.10',
    subnetMask: '255.255.255.0',
    cpuType: 'CPU1513',
    mlfb: '6ES7 513-1AM03-0AB0',
    catalogVersion: 'V3.1',
    networkMode: 'TCPIPSingleAdapter',
    instanceName: 'factoryio',
    skipDownload: false,
    runtimeInfoPath: path.join(__dirname, 'station_runtime_info.json'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project-root' && argv[i + 1]) opts.projectRoot = path.resolve(argv[++i]);
    else if (a === '--plc-ip' && argv[i + 1]) opts.plcIp = argv[++i];
    else if (a === '--instance' && argv[i + 1]) opts.instanceName = argv[++i];
    else if (a === '--skip-download') opts.skipDownload = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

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
    const netSpec = specObj.networks[i];
    if (netSpec.title) {
      const expected = typeof netSpec.title === 'string' ? netSpec.title : netSpec.title.zh || netSpec.title.en;
      assert.strictEqual(pickFirstText(parsed.networks[i].title), expected, `${label} network ${i + 1} title mismatch`);
    }
    if (netSpec.comment) {
      const expected = typeof netSpec.comment === 'string' ? netSpec.comment : netSpec.comment.zh || netSpec.comment.en;
      assert.strictEqual(pickFirstText(parsed.networks[i].comment), expected, `${label} network ${i + 1} comment mismatch`);
    }
  }
  return parsed;
}

function extractBlockNumber(blockInfoRes) {
  const candidates = [];
  if (blockInfoRes && blockInfoRes.Number !== undefined) candidates.push(blockInfoRes.Number);
  if (blockInfoRes && blockInfoRes.number !== undefined) candidates.push(blockInfoRes.number);
  const attrs = blockInfoRes && (blockInfoRes.Attributes || blockInfoRes.attributes);
  if (Array.isArray(attrs)) {
    for (const item of attrs) {
      if (item && String(item.Name || item.name).toLowerCase() === 'number') {
        candidates.push(item.Value !== undefined ? item.Value : item.value);
      }
    }
  } else if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (k.toLowerCase() === 'number') candidates.push(v);
    }
  }
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isInteger(n) && n > 0) return n;
  }
  throw new Error(`Unable to resolve DB Number from GetBlockInfo: ${JSON.stringify(blockInfoRes)}`);
}

async function gwCall(gw, name, args, timeoutMs = 120000) {
  const res = await gw.callTool(name, args, timeoutMs);
  if (res && res._rawResult && res._rawResult.isError) {
    throw new Error(`${name} isError=true: ${res.text || JSON.stringify(res)}`);
  }
  return res;
}

async function bCall(gw, tool, args, timeoutMs = 120000) {
  return gwCall(gw, 'd_call', { server: 'b', tool, arguments: args, timeoutMs }, timeoutMs + 10000);
}

function parseIndentedTreePaths(treeText, rootName) {
  const paths = [];
  if (typeof treeText !== 'string' || !treeText.trim()) return paths;
  const stack = [];
  for (const rawLine of treeText.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const prefixMatch = rawLine.match(/^([ \t│├└─|+\-*]*)/);
    const indent = prefixMatch ? prefixMatch[1].length : 0;
    let label = rawLine.slice(indent).trim();
    if (!label) continue;
    label = label.replace(/\s+(?:\(|\[|<).*$/, '').trim();
    if (!label) continue;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
    stack.push({ indent, name: label });
    const joined = stack.map((s) => s.name).join('/');
    paths.push(joined);
    if (rootName) {
      const rootIdx = stack.findIndex((s) => s.name === rootName);
      if (rootIdx >= 0) paths.push(stack.slice(rootIdx).map((s) => s.name).join('/'));
      else if (stack[0] && stack[0].name !== rootName) paths.push(`${rootName}/${joined}`);
    }
  }
  return paths.filter((v, i, arr) => v && arr.indexOf(v) === i);
}

function normalizeMlfbKey(s) {
  return String(s || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

async function resolveHardwareCatalogEntry(gw, candidateMlfbs) {
  for (const mlfb of candidateMlfbs) {
    const wantedKey = normalizeMlfbKey(mlfb);
    const res = await bCall(gw, 'SearchHardwareCatalog', { keyword: mlfb, limit: 20 }, 90000).catch((e) => {
      console.warn(`! SearchHardwareCatalog(${mlfb}) error: ${e && e.message ? e.message : e}`);
      return null;
    });
    if (res && (res.ok === false || res.Ok === false)) {
      console.warn(`! SearchHardwareCatalog(${mlfb}) returned ok=false: ${JSON.stringify(res).slice(0, 300)}`);
    }
    const rawItems =
      (res && (res.items || res.Items || res.results || res.Results || (res.meta && (res.meta.items || res.meta.results)) || (res.data && (res.data.items || res.data.results)))) ||
      (Array.isArray(res) ? res : []);
    const items = rawItems.filter((it) => it && typeof it === 'object' && it.insertable !== false && it.Insertable !== false);
    const ordered = [
      ...items.filter((it) => {
        const art = it.articleNumber || it.ArticleNumber || it.orderNumber || it.OrderNumber || it.mlfb || it.Mlfb || '';
        const tid = it.typeIdentifier || it.TypeIdentifier || '';
        return normalizeMlfbKey(art) === wantedKey || (wantedKey && normalizeMlfbKey(tid).includes(wantedKey));
      }),
      ...items,
    ];
    for (const it of ordered) {
      const ord = it.articleNumber || it.ArticleNumber || it.orderNumber || it.OrderNumber || it.mlfb || it.Mlfb || '';
      const ver = it.version || it.Version || '';
      const typeId = it.typeIdentifier || it.TypeIdentifier || '';
      if (typeId) return { orderNumber: ord || mlfb, version: ver, typeIdentifier: String(typeId).trim() };
      if (ord && ver) return { orderNumber: String(ord).trim(), version: String(ver).trim(), typeIdentifier: '' };
    }
  }
  return null;
}

async function findPlugRackPath(gw, plcName) {
  const [projTreeRes, itemTreeRes] = await Promise.all([
    bCall(gw, 'GetProjectTree', {}, 30000).catch(() => null),
    bCall(gw, 'GetDeviceItemTree', { deviceItemPath: plcName, maxDepth: 4 }, 30000).catch(() => null),
  ]);
  const projTreeStr = (typeof projTreeRes === 'string' ? projTreeRes : (projTreeRes && (projTreeRes.tree || projTreeRes.Tree || projTreeRes.message || projTreeRes.Message || projTreeRes.text))) || '';
  const itemTreeStr = (typeof itemTreeRes === 'string' ? itemTreeRes : (itemTreeRes && (itemTreeRes.tree || itemTreeRes.Tree || itemTreeRes.message || itemTreeRes.Message || itemTreeRes.text))) || '';

  const projPaths = parseIndentedTreePaths(projTreeStr, plcName).filter((p) => p === plcName || p.startsWith(`${plcName}/`));
  const itemPaths = parseIndentedTreePaths(itemTreeStr, plcName);
  const rackHintPaths = [...projPaths, ...itemPaths].filter((p) => p !== plcName && /(导轨|机架|Rail|Rack)/i.test(p));
  const otherProjPaths = projPaths.filter((p) => p !== plcName && !rackHintPaths.includes(p));

  const candidates = [
    ...rackHintPaths,
    `${plcName}/导轨_0`,
    `${plcName}/安装导轨_0`,
    `${plcName}/机架_0`,
    `${plcName}/Rail_0`,
    `${plcName}/Rack_0`,
    ...otherProjPaths,
    ...itemPaths.filter((p) => p !== plcName),
    plcName,
  ].filter((v, i, arr) => v && arr.indexOf(v) === i);

  const probeDiag = [];
  for (const cand of candidates) {
    const loc = await bCall(gw, 'GetDevicePlugLocations', { deviceItemPath: cand }, 20000).catch((e) => ({ _err: e.message }));
    if (!loc || loc._err || loc.ok === false || loc.Ok === false) {
      probeDiag.push(`${cand}: ${loc && loc._err ? loc._err : 'error'}`);
      continue;
    }
    const d = loc.meta || loc.Meta || loc.data || loc.Data || loc;
    const freeCount = Number(d.freeSlotCount ?? d.FreeSlotCount ?? 0);
    const free = d.freeSlots || d.FreeSlots || d.availableSlots || d.free || [];
    probeDiag.push(`${cand}: free=${freeCount}`);
    if (freeCount > 0 || (Array.isArray(free) && free.length > 0)) return cand;
  }
  throw new Error(`Could not find rack path under ${plcName}: ${probeDiag.join('; ')}`);
}

async function provisionHardwareModules(gw, plcName, hardwareModules) {
  const rackPath = await findPlugRackPath(gw, plcName);
  const provisioned = [];
  for (const mod of hardwareModules) {
    const cat = await resolveHardwareCatalogEntry(gw, mod.candidateMlfbs || []);
    if (!cat) throw new Error(`SearchHardwareCatalog found no entry for ${mod.name}`);
    const plugRes = await bCall(gw, 'PlugDeviceItem', {
      deviceItemPath: rackPath,
      orderNumber: cat.typeIdentifier || cat.orderNumber,
      version: cat.typeIdentifier ? '' : cat.version,
      positionNumber: -1,
      name: mod.name,
      dryRun: false,
    }, 60000);
    if (!plugRes || plugRes.ok === false || plugRes.Ok === false) {
      throw new Error(`PlugDeviceItem(${mod.name}) failed: ${JSON.stringify(plugRes)}`);
    }
    const pData = plugRes.meta || plugRes.Meta || plugRes.data || plugRes.Data || plugRes;
    const pluggedObj = pData.plugged || pData.Plugged || {};
    const actualModName = pluggedObj.name || pluggedObj.Name || mod.name;
    const modPathCandidates = [
      `${rackPath}/${actualModName}`,
      pData.deviceItemPath || pData.DeviceItemPath,
      `${plcName}/${actualModName}`,
      `${rackPath}/${mod.name}`,
      `${plcName}/${mod.name}`,
    ].filter((v, i, arr) => v && arr.indexOf(v) === i);

    let modPath = '';
    let addrList = [];
    for (const candPath of modPathCandidates) {
      const ioBefore = await bCall(gw, 'GetDeviceItemIoAddresses', { deviceItemPath: candPath }, 20000).catch(() => null);
      if (!ioBefore || ioBefore.ok === false || ioBefore.Ok === false) continue;
      const ioData = ioBefore.meta || ioBefore.Meta || ioBefore.data || ioBefore.Data || ioBefore;
      const list = (ioData && (ioData.addresses || ioData.Addresses || ioData.ioAddresses || ioData.items)) || [];
      if (Array.isArray(list) && list.length > 0) {
        modPath = candPath;
        addrList = list;
        break;
      }
      const childHints = (ioData && (ioData.childItemsWithAddresses || ioData.ChildItemsWithAddresses)) || [];
      for (const hint of childHints) {
        const childName = String(hint || '').split('→')[0].trim();
        if (!childName) continue;
        const childPath = `${candPath}/${childName}`;
        const childIo = await bCall(gw, 'GetDeviceItemIoAddresses', { deviceItemPath: childPath }, 20000).catch(() => null);
        if (!childIo) continue;
        const childData = childIo.meta || childIo.Meta || childIo.data || childIo.Data || childIo;
        const childList = (childData && (childData.addresses || childData.Addresses)) || [];
        if (Array.isArray(childList) && childList.length > 0) {
          modPath = childPath;
          addrList = childList;
          break;
        }
      }
      if (modPath) break;
    }
    if (!modPath) {
      const directAddrs = pData.addresses || pData.Addresses || [];
      if (Array.isArray(directAddrs) && directAddrs.length > 0) {
        modPath = `${rackPath}/${actualModName}`;
        addrList = directAddrs;
      } else {
        throw new Error(`Unable to resolve IO addresses for ${actualModName}`);
      }
    }
    const targetEntry = addrList.find((a) => a && String(a.ioType || a.IoType || '').toLowerCase() === mod.ioType.toLowerCase()) || addrList[0];
    const actualIoType = targetEntry.ioType || targetEntry.IoType || mod.ioType;
    const curStart = Number(targetEntry.startAddress ?? targetEntry.StartAddress);
    if (curStart !== mod.startAddress) {
      const setIo = await bCall(gw, 'SetDeviceItemIoAddress', {
        deviceItemPath: modPath,
        ioType: actualIoType,
        startAddress: mod.startAddress,
        dryRun: false,
      }, 30000);
      if (setIo && (setIo.ok === false || setIo.Ok === false)) {
        throw new Error(`SetDeviceItemIoAddress(${modPath}, ${actualIoType}@${mod.startAddress}) failed: ${JSON.stringify(setIo)}`);
      }
    }
    provisioned.push({
      name: actualModName,
      orderNumber: cat.orderNumber,
      version: cat.version,
      deviceItemPath: modPath,
      ioType: actualIoType,
      startAddress: mod.startAddress,
    });
  }
  return provisioned;
}

function buildTagTables() {
  return [
    {
      tableName: 'IO_FIO_Inputs',
      tags: [
        { name: 'I_高位高度光电', dataType: 'Bool', address: '%I0.0', comment: 'Factory I/O High sensor (LightArray NO: TRUE=遮挡)' },
        { name: 'I_低位高度光电', dataType: 'Bool', address: '%I0.1', comment: 'Factory I/O Low sensor (LightArray NO: TRUE=遮挡)' },
        { name: 'I_托盘到位光电', dataType: 'Bool', address: '%I0.2', comment: 'Factory I/O Pallet sensor (LightArray NO: TRUE=到位)' },
        { name: 'I_移载机装载到位', dataType: 'Bool', address: '%I0.3', comment: 'Factory I/O Loaded (Capacitive NO: TRUE=装载到位)' },
        { name: 'I_左出料入口光电', dataType: 'Bool', address: '%I0.4', comment: 'Factory I/O At left entry (Retroreflective NC: FALSE=遮挡)' },
        { name: 'I_左出料出口光电', dataType: 'Bool', address: '%I0.5', comment: 'Factory I/O At left exit (Retroreflective NC: FALSE=遮挡)' },
        { name: 'I_右出料入口光电', dataType: 'Bool', address: '%I0.6', comment: 'Factory I/O At right entry (Retroreflective NC: FALSE=遮挡)' },
        { name: 'I_右出料出口光电', dataType: 'Bool', address: '%I0.7', comment: 'Factory I/O At right exit (Retroreflective NC: FALSE=遮挡)' },
        { name: 'I_启动按钮', dataType: 'Bool', address: '%I1.0', comment: 'Factory I/O Start button (NO)' },
        { name: 'I_复位按钮', dataType: 'Bool', address: '%I1.1', comment: 'Factory I/O Reset button (NO)' },
        { name: 'I_停止按钮', dataType: 'Bool', address: '%I1.2', comment: 'Factory I/O Stop button (NC: TRUE=正常, FALSE=按下)' },
        { name: 'I_急停按钮', dataType: 'Bool', address: '%I1.3', comment: 'Factory I/O Emergency stop (NC: TRUE=正常, FALSE=拍下)' },
        { name: 'I_自动模式旋钮', dataType: 'Bool', address: '%I1.4', comment: 'Factory I/O Auto selector (NO: TRUE=自动)' },
        { name: 'I_仿真运行中', dataType: 'Bool', address: '%I1.5', comment: 'Factory I/O Running state input' },
      ],
    },
    {
      tableName: 'IO_FIO_Outputs',
      tags: [
        { name: 'Q_入口测高传送带', dataType: 'Bool', address: '%Q0.0', comment: 'Factory I/O Conveyor entry' },
        { name: 'Q_移载机进料滚筒', dataType: 'Bool', address: '%Q0.1', comment: 'Factory I/O ChainTransfer Load' },
        { name: 'Q_移载机退料滚筒', dataType: 'Bool', address: '%Q0.2', comment: 'Factory I/O ChainTransfer Unload' },
        { name: 'Q_移载机左横移', dataType: 'Bool', address: '%Q0.3', comment: 'Factory I/O ChainTransfer Transf. left' },
        { name: 'Q_移载机右横移', dataType: 'Bool', address: '%Q0.4', comment: 'Factory I/O ChainTransfer Transf. right' },
        { name: 'Q_左出料传送带', dataType: 'Bool', address: '%Q0.5', comment: 'Factory I/O Conveyor left' },
        { name: 'Q_右出料传送带', dataType: 'Bool', address: '%Q0.6', comment: 'Factory I/O Conveyor right' },
        { name: 'Q_启动指示灯', dataType: 'Bool', address: '%Q0.7', comment: 'Factory I/O Start light' },
        { name: 'Q_复位故障灯', dataType: 'Bool', address: '%Q1.0', comment: 'Factory I/O Reset light' },
        { name: 'Q_停止指示灯', dataType: 'Bool', address: '%Q1.1', comment: 'Factory I/O Stop light' },
        { name: 'QW_分拣总计数', dataType: 'Int', address: '%QW30', comment: 'Factory I/O DigitalDisplay Counter' },
      ],
    },
  ];
}

function buildDbFioStationScl() {
  return [
    'DATA_BLOCK "DB_FIO_Station"',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    'NON_RETAIN',
    '   VAR',
    '      bScanAlwaysOn : Bool := TRUE;',
    '      hmiEStop : "UDT_HMI_DualEStop";',
    '      hmiSorting : "UDT_HMI_FIO_SortingByHeight";',
    '      inHighSensor : Bool := FALSE;',
    '      inLowSensor : Bool := FALSE;',
    '      inPalletSensor : Bool := FALSE;',
    '      inLoaded : Bool := FALSE;',
    '      inLeftEntryDetected : Bool := FALSE;',
    '      inLeftExitDetected : Bool := FALSE;',
    '      inRightEntryDetected : Bool := FALSE;',
    '      inRightExitDetected : Bool := FALSE;',
    '      inStartBtn : Bool := FALSE;',
    '      inResetBtn : Bool := FALSE;',
    '      inStopBtnNC : Bool := TRUE;',
    '      inEStopNC : Bool := TRUE;',
    '      inAutoMode : Bool := FALSE;',
    '      inFioRunning : Bool := FALSE;',
    '      bSafetyEnable : Bool := FALSE;',
    '      bWaitReset : Bool := TRUE;',
    '      bEStopDiscrepancy : Bool := FALSE;',
    '      bEStopError : Bool := FALSE;',
    '      wEStopStatus : Word := 16#7001;',
    '      bAutoPermissive : Bool := FALSE;',
    '      bMotionPermissive : Bool := FALSE;',
    '      bAnyFault : Bool := FALSE;',
    '      bSortingFault : Bool := FALSE;',
    '      bSensorConflict : Bool := FALSE;',
    '      bTimeoutFault : Bool := FALSE;',
    '      bAutoRunning : Bool := FALSE;',
    '      cmdConvEntry : Bool := FALSE;',
    '      cmdLoad : Bool := FALSE;',
    '      cmdUnload : Bool := FALSE;',
    '      cmdTransfLeft : Bool := FALSE;',
    '      cmdTransfRight : Bool := FALSE;',
    '      cmdConvLeft : Bool := FALSE;',
    '      cmdConvRight : Bool := FALSE;',
    '      cmdStartLight : Bool := FALSE;',
    '      cmdResetLight : Bool := FALSE;',
    '      cmdStopLight : Bool := TRUE;',
    '      iDisplayCounter : Int := 0;',
    '      iStep : Int := 0;',
    '      wStatus : Word := 16#7000;',
    '      wLastFaultCode : Word := 16#0000;',
    '      iLastPartType : Int := 0;',
    '      diHighCount : DInt := 0;',
    '      diLowCount : DInt := 0;',
    '      diTotalCount : DInt := 0;',
    '      diFaultCount : DInt := 0;',
    '      diScanHeartbeat : DInt := 0;',
    '   END_VAR',
    'BEGIN',
    '   hmiEStop.tDiscrepancyTime := T#200ms;',
    '   hmiSorting.tTransferTimeout := T#8s;',
    '   hmiSorting.tPusherHoldTime := T#800ms;',
    'END_DATA_BLOCK',
    '',
  ].join('\r\n');
}

function buildDbFioTelemetryScl() {
  return [
    'DATA_BLOCK "DB_FIO_Telemetry"',
    "{ S7_Optimized_Access := 'FALSE' }",
    'VERSION : 0.1',
    'NON_RETAIN',
    '   VAR',
    '      bSafetyOk : Bool := FALSE;',
    '      bRunning : Bool := FALSE;',
    '      bFault : Bool := FALSE;',
    '      bEStopOk : Bool := FALSE;',
    '      bSensorConflict : Bool := FALSE;',
    '      bTimeoutFault : Bool := FALSE;',
    '      bAutoMode : Bool := FALSE;',
    '      bFioRunning : Bool := FALSE;',
    '      rawHigh : Bool := FALSE;',
    '      rawLow : Bool := FALSE;',
    '      rawPallet : Bool := FALSE;',
    '      rawLoaded : Bool := FALSE;',
    '      rawLeftEntry : Bool := FALSE;',
    '      rawLeftExit : Bool := FALSE;',
    '      rawRightEntry : Bool := FALSE;',
    '      rawRightExit : Bool := FALSE;',
    '      outConvEntry : Bool := FALSE;',
    '      outLoad : Bool := FALSE;',
    '      outTransfLeft : Bool := FALSE;',
    '      outTransfRight : Bool := FALSE;',
    '      outConvLeft : Bool := FALSE;',
    '      outConvRight : Bool := FALSE;',
    '      outStartLight : Bool := FALSE;',
    '      outResetLight : Bool := FALSE;',
    '      rawStartBtn : Bool := FALSE;',
    '      rawStopBtnNC : Bool := FALSE;',
    '      rawResetBtn : Bool := FALSE;',
    '      outStopLight : Bool := FALSE;',
    '      bWaitReset : Bool := FALSE;',
    '      bMotionPermissive : Bool := FALSE;',
    '      bLeftEntryDet : Bool := FALSE;',
    '      bRightEntryDet : Bool := FALSE;',
    '      iStep : Int := 0;',
    '      wStatus : Word := 16#0000;',
    '      diHighCount : DInt := 0;',
    '      diLowCount : DInt := 0;',
    '      diTotalCount : DInt := 0;',
    '      diFaultCount : DInt := 0;',
    '      diScanHeartbeat : DInt := 0;',
    '      wLastFaultCode : Word := 16#0000;',
    '      iLastPartType : Int := 0;',
    '   END_VAR',
    'BEGIN',
    'END_DATA_BLOCK',
    '',
  ].join('\r\n');
}

function buildFbFioSortingByHeightChainScl() {
  return [
    'FUNCTION_BLOCK "FB_FIO_SortingByHeight_Chain"',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      eStopOk : Bool;   // 急停正常（常闭，TRUE=正常）',
    '      safetyEnable : Bool;   // 安全继电器使能（FB_DualEStopInterlock输出）',
    '      autoMode : Bool;   // 自动模式开关',
    '      startBtn : Bool;   // 启动按钮（上升沿有效）',
    '      stopBtnNC : Bool;   // 停止按钮（常闭，FALSE=请求停止）',
    '      resetBtn : Bool;   // 复位按钮（上升沿有效）',
    '      highSensor : Bool;   // 高位高度光电（高件遮挡=TRUE）',
    '      lowSensor : Bool;   // 低位高度光电（高/低件均遮挡=TRUE）',
    '      palletSensor : Bool;   // 托盘到位光电',
    '      loadedSensor : Bool;   // 移载机装载到位传感（Loaded=TRUE）',
    '      leftEntryDet : Bool;   // 左出料入口检测到工件（已归一化，遮挡=TRUE）',
    '      rightEntryDet : Bool;   // 右出料入口检测到工件（已归一化，遮挡=TRUE）',
    '   END_VAR',
    '',
    '   VAR_OUTPUT',
    '      conveyorEntry : Bool;   // 入口测高传送带',
    '      loadRoller : Bool;   // 移载机进料滚筒',
    '      unloadRoller : Bool;   // 移载机退料滚筒',
    '      transfLeft : Bool;   // 移载机左横移（低件）',
    '      transfRight : Bool;   // 移载机右横移（高件）',
    '      conveyorLeft : Bool;   // 左出料传送带',
    '      conveyorRight : Bool;   // 右出料传送带',
    '      running : Bool;   // 自动运行中',
    '      fault : Bool;   // 故障状态',
    '      sensorConflict : Bool;   // 传感器冲突/断线故障',
    '      timeoutFault : Bool;   // 传送/横移超时卡料故障',
    '      currentStep : Int;   // 当前顺控步号',
    '      lastPartType : Int;   // 最近工件类型 1=低件 2=高件',
    '      status : Word;   // 状态码',
    '      lastFaultCode : Word;   // 最近一次故障码',
    '      faultCount : DInt;   // 故障累计次数',
    '   END_VAR',
    '',
    '   VAR_IN_OUT',
    '      ioHmi : "UDT_HMI_FIO_SortingByHeight";   // 复用黄金UDT交互结构体',
    '   END_VAR',
    '',
    '   VAR',
    '      statStep : Int := 0;   // 0:IDLE, 10:FEED_MEASURE, 30:SORT_LEFT, 40:SORT_RIGHT, 99:FAULT',
    '      statRunning : Bool := FALSE;',
    '      statStopReq : Bool := FALSE;',
    '      statPartType : Int := 0;   // 0:未检, 1:低件, 2:高件',
    '      statSeenExitEntry : Bool := FALSE;',
    '      statStartOld : Bool := FALSE;',
    '      statResetOld : Bool := FALSE;',
    '      statFaultOld : Bool := FALSE;',
    '      statSensorConflict : Bool := FALSE;',
    '      statTimeoutFault : Bool := FALSE;',
    '      statFaultCode : Word := 16#0000;',
    '      statLastFaultCode : Word := 16#0000;',
    '      statFaultCount : DInt := 0;',
    '      instStepTimer : TON_TIME;',
    '      instConflictTimer : TON_TIME;',
    '      instUnmeasuredTimer : TON_TIME;',
    '   END_VAR',
    '',
    '   VAR_TEMP',
    '      tempStartRise : Bool;',
    '      tempResetRise : Bool;',
    '      tempStopActive : Bool;',
    '      tempConflictRaw : Bool;',
    '      tempConvEntry : Bool;',
    '      tempLoadRoller : Bool;',
    '      tempUnloadRoller : Bool;',
    '      tempTransfLeft : Bool;',
    '      tempTransfRight : Bool;',
    '      tempConvLeft : Bool;',
    '      tempConvRight : Bool;',
    '      tempAllowRun : Bool;',
    '      tempInFault : Bool;',
    '      tempFaultRise : Bool;',
    '      tempTimeout : Time;',
    '      tempStatus : Word;',
    '   END_VAR',
    '',
    '   VAR CONSTANT',
    '      STEP_IDLE : Int := 0;',
    '      STEP_FEED_MEASURE : Int := 10;',
    '      STEP_SORT_LEFT : Int := 30;',
    '      STEP_SORT_RIGHT : Int := 40;',
    '      STEP_FAULT : Int := 99;',
    '      STATUS_OK : Word := 16#0000;',
    '      STATUS_IDLE : Word := 16#7000;',
    '      ERR_TIMEOUT : Word := 16#8401;',
    '      ERR_ESTOP : Word := 16#8402;',
    '      ERR_SENSOR_CONFLICT : Word := 16#8403;',
    '   END_VAR',
    '',
    'BEGIN',
    '    // SE002 临时变量全量初始化',
    '    #tempStartRise := FALSE;',
    '    #tempResetRise := FALSE;',
    '    #tempStopActive := FALSE;',
    '    #tempConflictRaw := FALSE;',
    '    #tempConvEntry := FALSE;',
    '    #tempLoadRoller := FALSE;',
    '    #tempUnloadRoller := FALSE;',
    '    #tempTransfLeft := FALSE;',
    '    #tempTransfRight := FALSE;',
    '    #tempConvLeft := FALSE;',
    '    #tempConvRight := FALSE;',
    '    #tempAllowRun := FALSE;',
    '    #tempInFault := FALSE;',
    '    #tempFaultRise := FALSE;',
    '    #tempTimeout := T#8s;',
    '    #tempStatus := #STATUS_IDLE;',
    '',
    '    IF #ioHmi.tTransferTimeout > T#0s THEN',
    '        #tempTimeout := #ioHmi.tTransferTimeout;',
    '    ELSE',
    '        #tempTimeout := T#8s;',
    '    END_IF;',
    '',
    '    // 按钮边沿提取',
    '    #tempStartRise := (#startBtn OR #ioHmi.bStartCmd) AND (NOT #statStartOld);',
    '    #statStartOld := #startBtn OR #ioHmi.bStartCmd;',
    '    IF #ioHmi.bStartCmd THEN #ioHmi.bStartCmd := FALSE; END_IF;',
    '',
    '    #tempResetRise := (#resetBtn OR #ioHmi.bResetCmd) AND (NOT #statResetOld);',
    '    #statResetOld := #resetBtn OR #ioHmi.bResetCmd;',
    '    IF #ioHmi.bResetCmd THEN #ioHmi.bResetCmd := FALSE; END_IF;',
    '',
    '    // 停止按钮（常闭，FALSE=按下停止）锁存循环尾停机请求',
    '    #tempStopActive := (NOT #stopBtnNC) OR #ioHmi.bStopCmd;',
    '    IF #ioHmi.bStopCmd THEN #ioHmi.bStopCmd := FALSE; END_IF;',
    '    IF #tempStopActive AND (#statStep <> #STEP_IDLE) THEN',
    '        #statStopReq := TRUE;',
    '    END_IF;',
    '',
    '    // 高位光电遮挡而低位光电未遮挡判定为传感器异常（>=200ms 防抖）',
    '    #tempConflictRaw := #highSensor AND (NOT #lowSensor);',
    '    #instConflictTimer(IN := #tempConflictRaw AND #eStopOk, PT := T#200ms);',
    '',
    '    // 未测得高度却到达移载机装载位判定为高度传感器断线（>=500ms）',
    '    #instUnmeasuredTimer(',
    '        IN := (#statStep = #STEP_FEED_MEASURE) AND #loadedSensor AND (#statPartType = 0) AND #eStopOk,',
    '        PT := T#500ms',
    '    );',
    '',
    '    // 1. 最高优先级：急停或安全使能丢失立即安全停机并锁存 16#8402',
    '    IF NOT #eStopOk THEN',
    '        #statStep := #STEP_FAULT;',
    '        #statRunning := FALSE;',
    '        #statFaultCode := #ERR_ESTOP;',
    '        #statLastFaultCode := #ERR_ESTOP;',
    '    ELSIF #instConflictTimer.Q OR #instUnmeasuredTimer.Q THEN',
    '        // 2. 传感器矛盾 / 断线故障锁存 16#8403',
    '        #statStep := #STEP_FAULT;',
    '        #statRunning := FALSE;',
    '        #statSensorConflict := TRUE;',
    '        #statFaultCode := #ERR_SENSOR_CONFLICT;',
    '        #statLastFaultCode := #ERR_SENSOR_CONFLICT;',
    '    END_IF;',
    '',
    '    // 3. 故障安全复位（必须急停释放且传感器无冲突）',
    '    IF #tempResetRise AND (#statStep = #STEP_FAULT) AND #eStopOk AND (NOT #tempConflictRaw) THEN',
    '        #statStep := #STEP_IDLE;',
    '        #statRunning := FALSE;',
    '        #statStopReq := FALSE;',
    '        #statPartType := 0;',
    '        #statSeenExitEntry := FALSE;',
    '        #statSensorConflict := FALSE;',
    '        #statTimeoutFault := FALSE;',
    '        #statFaultCode := 16#0000;',
    '        #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '        #instConflictTimer(IN := FALSE, PT := T#200ms);',
    '        #instUnmeasuredTimer(IN := FALSE, PT := T#500ms);',
    '    END_IF;',
    '',
    '    // 4. 顺控状态机',
    '    #tempAllowRun := #eStopOk AND #safetyEnable AND #autoMode;',
    '    IF #ioHmi.bManualMode THEN',
    '        #statRunning := FALSE;',
    '        #statStep := #STEP_IDLE;',
    '        #tempConvEntry := #ioHmi.bManualEntryConv;',
    '        #tempConvLeft := #ioHmi.bManualExitConv;',
    '        #tempConvRight := #ioHmi.bManualExitConv;',
    '    ELSE',
    '        CASE #statStep OF',
    '            #STEP_IDLE:',
    '                #statRunning := FALSE;',
    '                #statPartType := 0;',
    '                #statSeenExitEntry := FALSE;',
    '                #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '                IF #tempStartRise AND #tempAllowRun THEN',
    '                    #statRunning := TRUE;',
    '                    #statStopReq := FALSE;',
    '                    #statStep := #STEP_FEED_MEASURE;',
    '                END_IF;',
    '',
    '            #STEP_FEED_MEASURE:',
    '                IF NOT #tempAllowRun THEN',
    '                    IF NOT #eStopOk THEN',
    '                        #statStep := #STEP_FAULT;',
    '                        #statFaultCode := #ERR_ESTOP;',
    '                        #statLastFaultCode := #ERR_ESTOP;',
    '                    ELSE',
    '                        #statStep := #STEP_IDLE;',
    '                    END_IF;',
    '                    #statRunning := FALSE;',
    '                ELSE',
    '                    #statRunning := TRUE;',
    '                    #tempConvEntry := TRUE;',
    '                    #tempLoadRoller := TRUE;',
    '                    #tempConvLeft := TRUE;',
    '                    #tempConvRight := TRUE;',
    '',
    '                    // 实时测高锁存（允许低先高后沿偏斜时升级为高件）',
    '                    IF #highSensor AND #lowSensor THEN',
    '                        #statPartType := 2;',
    '                    ELSIF #lowSensor AND (#statPartType = 0) THEN',
    '                        #statPartType := 1;',
    '                    END_IF;',
    '',
    '                    // 循环尾优雅停机',
    '                    IF #statStopReq AND (NOT #palletSensor) AND (NOT #loadedSensor) AND (#statPartType = 0) THEN',
    '                        #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '                        #statRunning := FALSE;',
    '                        #statStopReq := FALSE;',
    '                        #statStep := #STEP_IDLE;',
    '                    ELSE',
    '                        // 检测到工件进入测量/装载区后启动超时保护',
    '                        #instStepTimer(IN := (#statPartType > 0) OR #palletSensor, PT := #tempTimeout);',
    '                        IF #instStepTimer.Q THEN',
    '                            #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '                            #statStep := #STEP_FAULT;',
    '                            #statRunning := FALSE;',
    '                            #statTimeoutFault := TRUE;',
    '                            #statFaultCode := #ERR_TIMEOUT;',
    '                            #statLastFaultCode := #ERR_TIMEOUT;',
    '                        ELSIF #loadedSensor AND (#statPartType = 1) THEN',
    '                            #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '                            #statSeenExitEntry := FALSE;',
    '                            #statStep := #STEP_SORT_LEFT;',
    '                        ELSIF #loadedSensor AND (#statPartType = 2) THEN',
    '                            #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '                            #statSeenExitEntry := FALSE;',
    '                            #statStep := #STEP_SORT_RIGHT;',
    '                        END_IF;',
    '                    END_IF;',
    '                END_IF;',
    '',
    '            #STEP_SORT_LEFT:',
    '                IF NOT #tempAllowRun THEN',
    '                    IF NOT #eStopOk THEN',
    '                        #statStep := #STEP_FAULT;',
    '                        #statFaultCode := #ERR_ESTOP;',
    '                        #statLastFaultCode := #ERR_ESTOP;',
    '                    ELSE',
    '                        #statStep := #STEP_IDLE;',
    '                    END_IF;',
    '                    #statRunning := FALSE;',
    '                ELSE',
    '                    #statRunning := TRUE;',
    '                    #tempConvEntry := FALSE;',
    '                    #tempLoadRoller := FALSE;',
    '                    #tempTransfLeft := TRUE;',
    '                    #tempConvLeft := TRUE;',
    '                    #tempConvRight := TRUE;',
    '',
    '                    IF #leftEntryDet THEN',
    '                        #statSeenExitEntry := TRUE;',
    '                    END_IF;',
    '',
    '                    #instStepTimer(IN := TRUE, PT := #tempTimeout);',
    '                    IF #instStepTimer.Q THEN',
    '                        #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '                        #statStep := #STEP_FAULT;',
    '                        #statRunning := FALSE;',
    '                        #statTimeoutFault := TRUE;',
    '                        #statFaultCode := #ERR_TIMEOUT;',
    '                        #statLastFaultCode := #ERR_TIMEOUT;',
    '                    ELSIF #statSeenExitEntry AND (NOT #loadedSensor) AND (NOT #leftEntryDet) THEN',
    '                        #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '                        #ioHmi.diLowSortedCount := #ioHmi.diLowSortedCount + 1;',
    '                        #statPartType := 0;',
    '                        #statSeenExitEntry := FALSE;',
    '                        IF #statStopReq THEN',
    '                            #statStep := #STEP_IDLE;',
    '                            #statRunning := FALSE;',
    '                            #statStopReq := FALSE;',
    '                        ELSE',
    '                            #statStep := #STEP_FEED_MEASURE;',
    '                        END_IF;',
    '                    END_IF;',
    '                END_IF;',
    '',
    '            #STEP_SORT_RIGHT:',
    '                IF NOT #tempAllowRun THEN',
    '                    IF NOT #eStopOk THEN',
    '                        #statStep := #STEP_FAULT;',
    '                        #statFaultCode := #ERR_ESTOP;',
    '                        #statLastFaultCode := #ERR_ESTOP;',
    '                    ELSE',
    '                        #statStep := #STEP_IDLE;',
    '                    END_IF;',
    '                    #statRunning := FALSE;',
    '                ELSE',
    '                    #statRunning := TRUE;',
    '                    #tempConvEntry := FALSE;',
    '                    #tempLoadRoller := FALSE;',
    '                    #tempTransfRight := TRUE;',
    '                    #tempConvLeft := TRUE;',
    '                    #tempConvRight := TRUE;',
    '',
    '                    IF #rightEntryDet THEN',
    '                        #statSeenExitEntry := TRUE;',
    '                    END_IF;',
    '',
    '                    #instStepTimer(IN := TRUE, PT := #tempTimeout);',
    '                    IF #instStepTimer.Q THEN',
    '                        #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '                        #statStep := #STEP_FAULT;',
    '                        #statRunning := FALSE;',
    '                        #statTimeoutFault := TRUE;',
    '                        #statFaultCode := #ERR_TIMEOUT;',
    '                        #statLastFaultCode := #ERR_TIMEOUT;',
    '                    ELSIF #statSeenExitEntry AND (NOT #loadedSensor) AND (NOT #rightEntryDet) THEN',
    '                        #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '                        #ioHmi.diHighSortedCount := #ioHmi.diHighSortedCount + 1;',
    '                        #statPartType := 0;',
    '                        #statSeenExitEntry := FALSE;',
    '                        IF #statStopReq THEN',
    '                            #statStep := #STEP_IDLE;',
    '                            #statRunning := FALSE;',
    '                            #statStopReq := FALSE;',
    '                        ELSE',
    '                            #statStep := #STEP_FEED_MEASURE;',
    '                        END_IF;',
    '                    END_IF;',
    '                END_IF;',
    '',
    '            #STEP_FAULT:',
    '                #statRunning := FALSE;',
    '                #instStepTimer(IN := FALSE, PT := #tempTimeout);',
    '',
    '            ELSE:',
    '                #statStep := #STEP_IDLE;',
    '                #statRunning := FALSE;',
    '        END_CASE;',
    '    END_IF;',
    '',
    '    // 故障次数上升沿统计',
    '    #tempInFault := (#statStep = #STEP_FAULT) OR (NOT #eStopOk);',
    '    #tempFaultRise := #tempInFault AND (NOT #statFaultOld);',
    '    #statFaultOld := #tempInFault;',
    '    IF #tempFaultRise THEN',
    '        #statFaultCount := #statFaultCount + 1;',
    '    END_IF;',
    '',
    '    // 状态码解算',
    '    IF NOT #eStopOk THEN',
    '        #tempStatus := #ERR_ESTOP;',
    '    ELSIF #statStep = #STEP_FAULT THEN',
    '        IF #statFaultCode <> 16#0000 THEN',
    '            #tempStatus := #statFaultCode;',
    '        ELSE',
    '            #tempStatus := #ERR_TIMEOUT;',
    '        END_IF;',
    '    ELSIF #statRunning THEN',
    '        #tempStatus := #STATUS_OK;',
    '    ELSE',
    '        #tempStatus := #STATUS_IDLE;',
    '    END_IF;',
    '',
    '    // 同步写回 ioHmi',
    '    #ioHmi.iCurrentStep := #statStep;',
    '    #ioHmi.bRunning := #statRunning;',
    '    #ioHmi.bFault := #tempInFault;',
    '    #ioHmi.wStatus := #tempStatus;',
    '',
    '    // 块尾集中写入输出（硬串联安全允许，绝不回读 VAR_OUTPUT）',
    '    #conveyorEntry := #tempConvEntry AND #eStopOk AND #safetyEnable;',
    '    #loadRoller := #tempLoadRoller AND #eStopOk AND #safetyEnable;',
    '    #unloadRoller := #tempUnloadRoller AND #eStopOk AND #safetyEnable;',
    '    #transfLeft := #tempTransfLeft AND #eStopOk AND #safetyEnable;',
    '    #transfRight := #tempTransfRight AND #eStopOk AND #safetyEnable;',
    '    #conveyorLeft := #tempConvLeft AND #eStopOk AND #safetyEnable;',
    '    #conveyorRight := #tempConvRight AND #eStopOk AND #safetyEnable;',
    '    #running := #statRunning AND #eStopOk AND #safetyEnable;',
    '    #fault := #tempInFault;',
    '    #sensorConflict := #statSensorConflict;',
    '    #timeoutFault := #statTimeoutFault;',
    '    #currentStep := #statStep;',
    '    #lastPartType := #statPartType;',
    '    #status := #tempStatus;',
    '    #lastFaultCode := #statLastFaultCode;',
    '    #faultCount := #statFaultCount;',
    'END_FUNCTION_BLOCK',
    '',
  ].join('\r\n');
}

function buildFbFioInterlockLadSpec() {
  return {
    name: 'FB_FIO_Interlock_LAD',
    kind: 'FB',
    dialect: 'v20',
    title: 'Factory I/O 分拣站安全许可与柜门指示灯主控块（LAD）',
    comment: '汇总双通道急停、自动模式旋钮、停止常闭与顺控故障，生成运动总许可与柜门三色指示灯',
    interface: {
      input: {
        i_bSafetyEnable: 'Bool',
        i_bEStopDiscrepancy: 'Bool',
        i_bAutoMode: 'Bool',
        i_bStopBtnNC: 'Bool',
        i_bWaitReset: 'Bool',
        i_bSortingRunning: 'Bool',
        i_bSortingFault: 'Bool',
      },
      output: {
        o_bAutoPermissive: 'Bool',
        o_bMotionPermissive: 'Bool',
        o_bAnyFault: 'Bool',
        o_bStartLight: 'Bool',
        o_bResetLight: 'Bool',
        o_bStopLight: 'Bool',
      },
    },
    networks: [
      {
        title: 'Network 1: 安全回路与自动运行许可联锁',
        comment: '安全继电器闭合、自动模式旋钮到位且停止常闭未断开时输出自动许可',
        rungs: [
          {
            steps: [
              { contact: '#i_bSafetyEnable' },
              { contact: '#i_bAutoMode' },
              { contact: '#i_bStopBtnNC' },
              { coil: '#o_bAutoPermissive' },
            ],
          },
        ],
      },
      {
        title: 'Network 2: 综合故障状态汇集与停机闭锁',
        comment: '安全回路断开、通道不同步或顺控报超时/传感器冲突时置位综合故障',
        rungs: [
          {
            start: 'powerrail',
            end: null,
            steps: [
              { nc_contact: '#i_bSafetyEnable' },
              { wire: 'wFaultOr' },
              { coil: '#o_bAnyFault' },
            ],
          },
          { start: 'powerrail', end: 'wFaultOr', steps: [{ contact: '#i_bEStopDiscrepancy' }] },
          { start: 'powerrail', end: 'wFaultOr', steps: [{ contact: '#i_bSortingFault' }] },
        ],
      },
      {
        title: 'Network 3: 柜门启动/复位/停止指示灯控制',
        comment: '运行点亮启动灯；待复位或任一故障点亮复位灯；非运行或按停止点亮停止灯',
        rungs: [
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#i_bSafetyEnable' },
              { contact: '#i_bSortingRunning' },
              { coil: '#o_bStartLight' },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#i_bWaitReset' },
              { wire: 'wResetOr' },
              { coil: '#o_bResetLight' },
            ],
          },
          { start: 'powerrail', end: 'wResetOr', steps: [{ nc_contact: '#i_bSafetyEnable' }] },
          { start: 'powerrail', end: 'wResetOr', steps: [{ contact: '#i_bEStopDiscrepancy' }] },
          { start: 'powerrail', end: 'wResetOr', steps: [{ contact: '#i_bSortingFault' }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { nc_contact: '#i_bSortingRunning' },
              { wire: 'wStopOr' },
              { coil: '#o_bStopLight' },
            ],
          },
          { start: 'powerrail', end: 'wStopOr', steps: [{ nc_contact: '#i_bStopBtnNC' }] },
        ],
      },
      {
        title: 'Network 4: 执行器运动总使能安全门控',
        comment: '仅当安全回路正常、自动模式、停止正常且无任何顺控或不同步故障时允许驱动执行器',
        rungs: [
          {
            steps: [
              { contact: '#i_bSafetyEnable' },
              { contact: '#i_bAutoMode' },
              { contact: '#i_bStopBtnNC' },
              { nc_contact: '#i_bSortingFault' },
              { nc_contact: '#i_bEStopDiscrepancy' },
              { coil: '#o_bMotionPermissive' },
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

function buildFcFioInputMapScl() {
  return [
    'FUNCTION "FC_FIO_InputMap" : Void',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      i_bEnable : Bool;',
    '   END_VAR',
    'BEGIN',
    '    IF NOT #i_bEnable THEN',
    '        RETURN;',
    '    END_IF;',
    '',
    '    // 物理过程映像直接采集（零 bSimMode 旁路）',
    '    "DB_FIO_Station".inHighSensor := "I_高位高度光电";',
    '    "DB_FIO_Station".inLowSensor := "I_低位高度光电";',
    '    "DB_FIO_Station".inPalletSensor := "I_托盘到位光电";',
    '    "DB_FIO_Station".inLoaded := "I_移载机装载到位";',
    '    // 对射/反射光电为常闭（FALSE=光束被遮挡=检测到工件）',
    '    "DB_FIO_Station".inLeftEntryDetected := NOT "I_左出料入口光电";',
    '    "DB_FIO_Station".inLeftExitDetected := NOT "I_左出料出口光电";',
    '    "DB_FIO_Station".inRightEntryDetected := NOT "I_右出料入口光电";',
    '    "DB_FIO_Station".inRightExitDetected := NOT "I_右出料出口光电";',
    '    "DB_FIO_Station".inStartBtn := "I_启动按钮";',
    '    "DB_FIO_Station".inResetBtn := "I_复位按钮";',
    '    "DB_FIO_Station".inStopBtnNC := "I_停止按钮";',
    '    "DB_FIO_Station".inEStopNC := "I_急停按钮";',
    '    "DB_FIO_Station".inAutoMode := "I_自动模式旋钮";',
    '    "DB_FIO_Station".inFioRunning := "I_仿真运行中";',
    'END_FUNCTION',
    '',
  ].join('\r\n');
}

function buildFcFioSafetyCallScl() {
  return [
    'FUNCTION "FC_FIO_SafetyCall" : Void',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      i_bEnable : Bool;',
    '   END_VAR',
    '   VAR_TEMP',
    '      tempEdmFeedbackOk : Bool;',
    '   END_VAR',
    'BEGIN',
    '    #tempEdmFeedbackOk := FALSE;',
    '    IF NOT #i_bEnable THEN',
    '        RETURN;',
    '    END_IF;',
    '',
    '    // EDM 接触器常闭释放反馈：所有驱动命令归零时允许安全回路上电复位',
    '    #tempEdmFeedbackOk := NOT (',
    '        "DB_FIO_Station".cmdConvEntry OR',
    '        "DB_FIO_Station".cmdLoad OR',
    '        "DB_FIO_Station".cmdTransfLeft OR',
    '        "DB_FIO_Station".cmdTransfRight',
    '    );',
    '',
    '    "IDB_EStop"(',
    '        eStopCh1 := "DB_FIO_Station".inEStopNC,',
    '        eStopCh2 := "DB_FIO_Station".inEStopNC,',
    '        safetyGateOk := TRUE,',
    '        feedbackLoopOk := #tempEdmFeedbackOk,',
    '        resetButton := "DB_FIO_Station".inResetBtn,',
    '        safetyEnableOut => "DB_FIO_Station".bSafetyEnable,',
    '        resetRequired => "DB_FIO_Station".bWaitReset,',
    '        discrepancyError => "DB_FIO_Station".bEStopDiscrepancy,',
    '        error => "DB_FIO_Station".bEStopError,',
    '        status => "DB_FIO_Station".wEStopStatus,',
    '        ioHmi := "DB_FIO_Station".hmiEStop',
    '    );',
    'END_FUNCTION',
    '',
  ].join('\r\n');
}

function buildFcFioProcessCallScl() {
  return [
    'FUNCTION "FC_FIO_ProcessCall" : Void',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      i_bEnable : Bool;',
    '   END_VAR',
    '   VAR_TEMP',
    '      tempTotal : DInt;',
    '   END_VAR',
    'BEGIN',
    '    #tempTotal := 0;',
    '    IF NOT #i_bEnable THEN',
    '        RETURN;',
    '    END_IF;',
    '',
    '    "IDB_FIO_Sorting"(',
    '        eStopOk := "DB_FIO_Station".inEStopNC,',
    '        safetyEnable := "DB_FIO_Station".bSafetyEnable,',
    '        autoMode := "DB_FIO_Station".inAutoMode,',
    '        startBtn := "DB_FIO_Station".inStartBtn,',
    '        stopBtnNC := "DB_FIO_Station".inStopBtnNC,',
    '        resetBtn := "DB_FIO_Station".inResetBtn,',
    '        highSensor := "DB_FIO_Station".inHighSensor,',
    '        lowSensor := "DB_FIO_Station".inLowSensor,',
    '        palletSensor := "DB_FIO_Station".inPalletSensor,',
    '        loadedSensor := "DB_FIO_Station".inLoaded,',
    '        leftEntryDet := "DB_FIO_Station".inLeftEntryDetected,',
    '        rightEntryDet := "DB_FIO_Station".inRightEntryDetected,',
    '        conveyorEntry => "DB_FIO_Station".cmdConvEntry,',
    '        loadRoller => "DB_FIO_Station".cmdLoad,',
    '        unloadRoller => "DB_FIO_Station".cmdUnload,',
    '        transfLeft => "DB_FIO_Station".cmdTransfLeft,',
    '        transfRight => "DB_FIO_Station".cmdTransfRight,',
    '        conveyorLeft => "DB_FIO_Station".cmdConvLeft,',
    '        conveyorRight => "DB_FIO_Station".cmdConvRight,',
    '        running => "DB_FIO_Station".bAutoRunning,',
    '        fault => "DB_FIO_Station".bSortingFault,',
    '        sensorConflict => "DB_FIO_Station".bSensorConflict,',
    '        timeoutFault => "DB_FIO_Station".bTimeoutFault,',
    '        currentStep => "DB_FIO_Station".iStep,',
    '        lastPartType => "DB_FIO_Station".iLastPartType,',
    '        status => "DB_FIO_Station".wStatus,',
    '        lastFaultCode => "DB_FIO_Station".wLastFaultCode,',
    '        faultCount => "DB_FIO_Station".diFaultCount,',
    '        ioHmi := "DB_FIO_Station".hmiSorting',
    '    );',
    '',
    '    "DB_FIO_Station".diHighCount := "DB_FIO_Station".hmiSorting.diHighSortedCount;',
    '    "DB_FIO_Station".diLowCount := "DB_FIO_Station".hmiSorting.diLowSortedCount;',
    '    #tempTotal := "DB_FIO_Station".diHighCount + "DB_FIO_Station".diLowCount;',
    '    "DB_FIO_Station".diTotalCount := #tempTotal;',
    '    "DB_FIO_Station".iDisplayCounter := DINT_TO_INT(#tempTotal);',
    'END_FUNCTION',
    '',
  ].join('\r\n');
}

function buildFcFioOutputMapScl() {
  return [
    'FUNCTION "FC_FIO_OutputMap" : Void',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      i_bEnable : Bool;',
    '   END_VAR',
    '   VAR_TEMP',
    '      tempPermit : Bool;',
    '   END_VAR',
    'BEGIN',
    '    #tempPermit := FALSE;',
    '    IF NOT #i_bEnable THEN',
    '        RETURN;',
    '    END_IF;',
    '',
    '    // 安全硬串联切断：任一安全条件失能时所有执行器物理输出强制归零',
    '    #tempPermit := "DB_FIO_Station".bMotionPermissive AND "DB_FIO_Station".inEStopNC AND "DB_FIO_Station".bSafetyEnable;',
    '    "Q_入口测高传送带" := #tempPermit AND "DB_FIO_Station".cmdConvEntry;',
    '    "Q_移载机进料滚筒" := #tempPermit AND "DB_FIO_Station".cmdLoad;',
    '    "Q_移载机退料滚筒" := #tempPermit AND "DB_FIO_Station".cmdUnload;',
    '    "Q_移载机左横移" := #tempPermit AND "DB_FIO_Station".cmdTransfLeft;',
    '    "Q_移载机右横移" := #tempPermit AND "DB_FIO_Station".cmdTransfRight;',
    '    "Q_左出料传送带" := #tempPermit AND "DB_FIO_Station".cmdConvLeft;',
    '    "Q_右出料传送带" := #tempPermit AND "DB_FIO_Station".cmdConvRight;',
    '',
    '    "Q_启动指示灯" := "DB_FIO_Station".cmdStartLight;',
    '    "Q_复位故障灯" := "DB_FIO_Station".cmdResetLight;',
    '    "Q_停止指示灯" := "DB_FIO_Station".cmdStopLight;',
    '    "QW_分拣总计数" := "DB_FIO_Station".iDisplayCounter;',
    'END_FUNCTION',
    '',
  ].join('\r\n');
}

function buildFcFioTelemetryMapScl() {
  return [
    'FUNCTION "FC_FIO_TelemetryMap" : Void',
    "{ S7_Optimized_Access := 'TRUE' }",
    'VERSION : 0.1',
    '   VAR_INPUT',
    '      i_bEnable : Bool;',
    '   END_VAR',
    'BEGIN',
    '    IF NOT #i_bEnable THEN',
    '        RETURN;',
    '    END_IF;',
    '',
    '    "DB_FIO_Station".diScanHeartbeat := "DB_FIO_Station".diScanHeartbeat + 1;',
    '',
    '    "DB_FIO_Telemetry".bSafetyOk := "DB_FIO_Station".bSafetyEnable;',
    '    "DB_FIO_Telemetry".bRunning := "DB_FIO_Station".bAutoRunning;',
    '    "DB_FIO_Telemetry".bFault := "DB_FIO_Station".bAnyFault;',
    '    "DB_FIO_Telemetry".bEStopOk := "DB_FIO_Station".inEStopNC;',
    '    "DB_FIO_Telemetry".bSensorConflict := "DB_FIO_Station".bSensorConflict;',
    '    "DB_FIO_Telemetry".bTimeoutFault := "DB_FIO_Station".bTimeoutFault;',
    '    "DB_FIO_Telemetry".bAutoMode := "DB_FIO_Station".inAutoMode;',
    '    "DB_FIO_Telemetry".bFioRunning := "DB_FIO_Station".inFioRunning;',
    '',
    '    "DB_FIO_Telemetry".rawHigh := "I_高位高度光电";',
    '    "DB_FIO_Telemetry".rawLow := "I_低位高度光电";',
    '    "DB_FIO_Telemetry".rawPallet := "I_托盘到位光电";',
    '    "DB_FIO_Telemetry".rawLoaded := "I_移载机装载到位";',
    '    "DB_FIO_Telemetry".rawLeftEntry := "I_左出料入口光电";',
    '    "DB_FIO_Telemetry".rawLeftExit := "I_左出料出口光电";',
    '    "DB_FIO_Telemetry".rawRightEntry := "I_右出料入口光电";',
    '    "DB_FIO_Telemetry".rawRightExit := "I_右出料出口光电";',
    '',
    '    "DB_FIO_Telemetry".outConvEntry := "Q_入口测高传送带";',
    '    "DB_FIO_Telemetry".outLoad := "Q_移载机进料滚筒";',
    '    "DB_FIO_Telemetry".outTransfLeft := "Q_移载机左横移";',
    '    "DB_FIO_Telemetry".outTransfRight := "Q_移载机右横移";',
    '    "DB_FIO_Telemetry".outConvLeft := "Q_左出料传送带";',
    '    "DB_FIO_Telemetry".outConvRight := "Q_右出料传送带";',
    '    "DB_FIO_Telemetry".outStartLight := "Q_启动指示灯";',
    '    "DB_FIO_Telemetry".outResetLight := "Q_复位故障灯";',
    '',
    '    "DB_FIO_Telemetry".rawStartBtn := "I_启动按钮";',
    '    "DB_FIO_Telemetry".rawStopBtnNC := "I_停止按钮";',
    '    "DB_FIO_Telemetry".rawResetBtn := "I_复位按钮";',
    '    "DB_FIO_Telemetry".outStopLight := "Q_停止指示灯";',
    '    "DB_FIO_Telemetry".bWaitReset := "DB_FIO_Station".bWaitReset;',
    '    "DB_FIO_Telemetry".bMotionPermissive := "DB_FIO_Station".bMotionPermissive;',
    '    "DB_FIO_Telemetry".bLeftEntryDet := "DB_FIO_Station".inLeftEntryDetected;',
    '    "DB_FIO_Telemetry".bRightEntryDet := "DB_FIO_Station".inRightEntryDetected;',
    '',
    '    "DB_FIO_Telemetry".iStep := "DB_FIO_Station".iStep;',
    '    "DB_FIO_Telemetry".wStatus := "DB_FIO_Station".wStatus;',
    '    "DB_FIO_Telemetry".diHighCount := "DB_FIO_Station".diHighCount;',
    '    "DB_FIO_Telemetry".diLowCount := "DB_FIO_Station".diLowCount;',
    '    "DB_FIO_Telemetry".diTotalCount := "DB_FIO_Station".diTotalCount;',
    '    "DB_FIO_Telemetry".diFaultCount := "DB_FIO_Station".diFaultCount;',
    '    "DB_FIO_Telemetry".diScanHeartbeat := "DB_FIO_Station".diScanHeartbeat;',
    '    "DB_FIO_Telemetry".wLastFaultCode := "DB_FIO_Station".wLastFaultCode;',
    '    "DB_FIO_Telemetry".iLastPartType := "DB_FIO_Station".iLastPartType;',
    'END_FUNCTION',
    '',
  ].join('\r\n');
}

function buildMainOb1LadSpec() {
  return {
    name: 'Main',
    kind: 'OB',
    dialect: 'v20',
    title: 'OB1 主循环：Factory I/O 按高度分拣链式移载整站控制',
    comment: '调用输入采集、双通道急停安全、LAD主控联锁、高度分拣顺控、安全输出及非优化遥测镜像',
    interface: {
      temp: {
        tmpCycleFlag: 'Bool',
      },
    },
    networks: [
      {
        title: 'Network 1: Factory I/O 现场输入映像与极性归一化',
        comment: '采集 %I0.0..%I1.5 物理通道并对常闭反射光电进行极性归一化',
        rungs: [
          {
            steps: [
              { contact: '"DB_FIO_Station".bScanAlwaysOn' },
              {
                call: {
                  block: 'FC_FIO_InputMap',
                  inputs: { i_bEnable: '"DB_FIO_Station".bScanAlwaysOn' },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 2: 双通道急停安全联锁检测',
        comment: '执行急停硬切断、EDM释放反馈前置检查与安全复位锁存',
        rungs: [
          {
            steps: [
              { contact: '"DB_FIO_Station".bScanAlwaysOn' },
              {
                call: {
                  block: 'FC_FIO_SafetyCall',
                  inputs: { i_bEnable: '"DB_FIO_Station".bScanAlwaysOn' },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 3: 产线安全许可与柜门指示灯LAD主控',
        comment: '梯形图汇总安全使能与故障状态，输出运动总许可与柜门启/停/复位指示灯',
        rungs: [
          {
            steps: [
              { contact: '"DB_FIO_Station".bScanAlwaysOn' },
              {
                call: {
                  instance: '"IDB_FIO_Interlock"',
                  inputs: {
                    i_bSafetyEnable: '"DB_FIO_Station".bSafetyEnable',
                    i_bEStopDiscrepancy: '"DB_FIO_Station".bEStopDiscrepancy',
                    i_bAutoMode: '"DB_FIO_Station".inAutoMode',
                    i_bStopBtnNC: '"DB_FIO_Station".inStopBtnNC',
                    i_bWaitReset: '"DB_FIO_Station".bWaitReset',
                    i_bSortingRunning: '"DB_FIO_Station".bAutoRunning',
                    i_bSortingFault: '"DB_FIO_Station".bSortingFault',
                  },
                  outputs: {
                    o_bAutoPermissive: '"DB_FIO_Station".bAutoPermissive',
                    o_bMotionPermissive: '"DB_FIO_Station".bMotionPermissive',
                    o_bAnyFault: '"DB_FIO_Station".bAnyFault',
                    o_bStartLight: '"DB_FIO_Station".cmdStartLight',
                    o_bResetLight: '"DB_FIO_Station".cmdResetLight',
                    o_bStopLight: '"DB_FIO_Station".cmdStopLight',
                  },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 4: 按高度分拣链式移载顺控与故障保护',
        comment: '执行高低工件测高分拣、8s卡料超时保护与传感器矛盾断线监控',
        rungs: [
          {
            steps: [
              { contact: '"DB_FIO_Station".bScanAlwaysOn' },
              {
                call: {
                  block: 'FC_FIO_ProcessCall',
                  inputs: { i_bEnable: '"DB_FIO_Station".bScanAlwaysOn' },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 5: 执行器输出映射与急停硬切断',
        comment: '安全门控下写入 %Q0.0..%Q1.1 及 %QW30 柜门数字计数显示器',
        rungs: [
          {
            steps: [
              { contact: '"DB_FIO_Station".bScanAlwaysOn' },
              {
                call: {
                  block: 'FC_FIO_OutputMap',
                  inputs: { i_bEnable: '"DB_FIO_Station".bScanAlwaysOn' },
                },
              },
            ],
          },
        ],
      },
      {
        title: 'Network 6: 非优化遥测DB实时镜像更新',
        comment: '刷新 OB1 扫描心跳并同步状态字、计数与 I/O 映像至 DB_FIO_Telemetry',
        rungs: [
          {
            steps: [
              { contact: '"DB_FIO_Station".bScanAlwaysOn' },
              {
                call: {
                  block: 'FC_FIO_TelemetryMap',
                  inputs: { i_bEnable: '"DB_FIO_Station".bScanAlwaysOn' },
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node build-fio-sorting-station.js [--plc-ip 192.168.250.10] [--instance factoryio] [--skip-download]');
    return;
  }

  assertNoActiveGatewayLock();
  if (fs.existsSync(opts.projectRoot)) {
    fs.rmSync(opts.projectRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(opts.projectRoot, { recursive: true });

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fio_stage_'));
  const gwRuntimeDir = path.join(stageRoot, 'gw_runtime');
  const udtStageDir = path.join(stageRoot, 'udt_stage');
  const plcsimStorageDir = path.join(__dirname, 'plcsim_storage_factoryio');
  fs.mkdirSync(gwRuntimeDir, { recursive: true });
  fs.mkdirSync(udtStageDir, { recursive: true });

  const gw = new McpStdioClient({
    name: 'GatewayD',
    command: NODE_EXE,
    args: [GATEWAY_JS],
    env: { D_RUNTIME_DIR: gwRuntimeDir },
    stderrLog: (s) => process.stderr.write(`[GW] ${s}`),
  });

  let tiaConnected = false;
  const info = {
    ok: false,
    timestamp: new Date().toISOString(),
    scene: 'Sorting by Height (Basic)',
    stationName: opts.stationName,
    projectDir: opts.projectRoot,
    projectFile: path.join(opts.projectRoot, opts.stationName, `${opts.stationName}.ap20`),
    plcName: opts.plcName,
    plcIp: opts.plcIp,
    subnetMask: opts.subnetMask,
    instanceName: opts.instanceName,
    cpuMlfb: opts.mlfb,
    cpuVersion: opts.catalogVersion,
    hardwareModules: [],
    ladRoundTrips: [],
    productionCompile: null,
    finalCompile: null,
    finishOk: false,
    telemetryDbNumber: null,
    downloadOk: false,
    heartbeatCheck: null,
  };

  try {
    await gw.start(30000);
    await gwCall(gw, 'd_use', { server: 'b' }, 30000);
    await bCall(gw, 'ConnectIsolated', {}, 180000);
    tiaConnected = true;

    // 1. Hardware Project
    await bCall(gw, 'CreateProject', {
      directoryPath: opts.projectRoot,
      projectName: opts.stationName,
      closeForeignProject: false,
      supportSimulation: true,
    }, 180000);

    const addDev = await bCall(gw, 'AddDeviceWithFallback', {
      preferredMlfb: opts.mlfb,
      preferredVersion: opts.catalogVersion,
      deviceName: opts.plcName,
      family: 'S7-1500',
    }, 180000);
    if (addDev && (addDev.ok === false || addDev.Ok === false)) {
      throw new Error(`AddDeviceWithFallback failed: ${JSON.stringify(addDev)}`);
    }
    const versionUsed = String((addDev && (addDev.VersionUsed || addDev.versionUsed)) || opts.catalogVersion);
    info.cpuMlfb = (addDev && (addDev.MlfbUsed || addDev.mlfbUsed)) || opts.mlfb;
    info.cpuVersion = versionUsed;

    info.hardwareModules = await provisionHardwareModules(gw, opts.plcName, [
      { name: 'SM_DI32_1', candidateMlfbs: ['6ES7 521-1BL10-0AA0', '6ES7 521-1BL00-0AB0', '6ES7 521-1BH10-0AA0'], ioType: 'Input', startAddress: 0 },
      { name: 'SM_DQ32_1', candidateMlfbs: ['6ES7 522-1BL10-0AA0', '6ES7 522-1BL01-0AB0', '6ES7 522-1BL00-0AB0'], ioType: 'Output', startAddress: 0 },
      { name: 'SM_AQ4_1', candidateMlfbs: ['6ES7 532-5HD00-0AB0', '6ES7 532-5NB00-0AB0', '6ES7 532-5HF00-0AB0'], ioType: 'Output', startAddress: 30 },
    ]);
    console.log('[PASS] Hardware modules provisioned:', JSON.stringify(info.hardwareModules.map((m) => `${m.name}@${m.startAddress}`)));

    const isAccessControlFw = /^V(?:3\.[1-9]|[4-9]\.)/i.test(versionUsed);
    const protArgs = isAccessControlFw
      ? { devicePath: opts.plcName, accessControlMode: 'Disabled', masterSecretMode: 'unprotect' }
      : { devicePath: opts.plcName, accessLevel: 'FullAccess', masterSecretMode: 'unprotect' };
    await bCall(gw, 'SetPlcProtection', protArgs, 30000);
    await bCall(gw, 'SetPutGetAccess', { devicePath: opts.plcName, enable: true }, 30000);

    const ipInfoBefore = await bCall(gw, 'GetDeviceIpAddress', { devicePath: opts.plcName }, 30000);
    const nodesBefore = (ipInfoBefore && ((ipInfoBefore.data && ipInfoBefore.data.nodes) || (ipInfoBefore.Data && ipInfoBefore.Data.nodes))) || [];
    const primaryIeNode =
      nodesBefore.find((n) => n && n.isIndustrialEthernet && n.interfacePath && !n.interfacePath.includes('#')) ||
      nodesBefore.find((n) => n && n.isIndustrialEthernet) ||
      nodesBefore[0];
    const rawIfacePath = (primaryIeNode && primaryIeNode.interfacePath) || `${opts.plcName}/${opts.plcName}/PROFINET 接口_1`;
    const ifacePath = rawIfacePath.includes('#') ? `${opts.plcName}/PROFINET 接口_1` : rawIfacePath;
    const ensureSubnetAnchor = ifacePath.startsWith(`${opts.plcName}/${opts.plcName}/`)
      ? ifacePath
      : ifacePath.startsWith(`${opts.plcName}/`)
        ? `${opts.plcName}/${ifacePath}`
        : `${opts.plcName}/${opts.plcName}/PROFINET 接口_1`;

    await bCall(gw, 'SetDeviceIpAddress', {
      devicePath: opts.plcName,
      ipAddress: opts.plcIp,
      subnetMask: opts.subnetMask,
      interfacePath: ifacePath,
    }, 30000);
    await bCall(gw, 'EnsureSubnet', {
      anchorDeviceItemPath: ensureSubnetAnchor,
      subnetType: 'PROFINET',
      subnetName: 'PN/IE_1',
    }, 30000);

    const hwCmp = await bCall(gw, 'CompileHardware', { devicePath: opts.plcName }, 240000);
    const hwErr = Number((hwCmp && (hwCmp.data || hwCmp.Data) && (hwCmp.data || hwCmp.Data).errorCount) || 0);
    if ((hwCmp && (hwCmp.ok === false || hwCmp.Ok === false)) || hwErr > 0) {
      throw new Error(`CompileHardware failed: ${JSON.stringify(hwCmp)}`);
    }
    console.log('[PASS] Hardware compiled 0E');

    // 2. Tag Tables
    for (const tt of buildTagTables()) {
      await bCall(gw, 'PlcBuildAndImport', {
        softwarePath: opts.plcName,
        kind: 'tagtable',
        json: JSON.stringify(tt),
        compileAfter: false,
        dryRun: false,
      }, 60000);
      console.log(`[PASS] TagTable(${tt.tableName}): ${tt.tags.length} tags`);
    }

    // 3. Golden UDTs
    for (const udtName of ['UDT_HMI_DualEStop', 'UDT_HMI_FIO_SortingByHeight']) {
      const xmlRaw = fs.readFileSync(path.join(GOLDEN_UDT_DIR, `${udtName}.xml`), 'utf8');
      const udtFile = path.join(udtStageDir, `${udtName}.xml`);
      fs.writeFileSync(udtFile, '\uFEFF' + xmlRaw.replace(/^\uFEFF+/, ''), 'utf8');
      await bCall(gw, 'ImportType', {
        softwarePath: opts.plcName,
        groupPath: '',
        importPath: udtFile,
      }, 45000);
      console.log(`[PASS] ImportUDT(${udtName})`);
    }

    // 4. Global DBs
    for (const [name, scl] of [
      ['DB_FIO_Station', buildDbFioStationScl()],
      ['DB_FIO_Telemetry', buildDbFioTelemetryScl()],
    ]) {
      const wr = await gwCall(gw, 'd_write_block', {
        block: name,
        format: 'scl',
        plc: opts.plcName,
        content: scl,
        confirm: true,
      }, 90000);
      assert(wr && wr.executed === true, `${name} write failed`);
      console.log(`[PASS] GlobalDB(${name})`);
    }

    // 5. Golden & Sorting SCL FBs
    const estopScl = fs.readFileSync(path.join(GOLDEN_SCL_DIR, 'FB_DualEStopInterlock.scl'), 'utf8');
    for (const [name, scl] of [
      ['FB_DualEStopInterlock', estopScl],
      ['FB_FIO_SortingByHeight_Chain', buildFbFioSortingByHeightChainScl()],
    ]) {
      const wr = await gwCall(gw, 'd_write_block', {
        block: name,
        format: 'scl',
        plc: opts.plcName,
        content: scl,
        confirm: true,
      }, 90000);
      assert(wr && wr.executed === true, `${name} write failed`);
      console.log(`[PASS] SCL_FB(${name})`);
    }

    // 6. V20 LAD Interlock FB + Chinese Title Round-Trip Check
    const interlockSpec = buildFbFioInterlockLadSpec();
    const wrInterlock = await gwCall(gw, 'd_write_block', {
      block: interlockSpec.name,
      format: 'lad-spec',
      plc: opts.plcName,
      content: JSON.stringify(interlockSpec, null, 2),
      confirm: true,
      read_back: true,
    }, 120000);
    assert(wrInterlock && wrInterlock.executed === true && wrInterlock.v20TitleInjection && wrInterlock.v20TitleInjection.ok === true, 'FB_FIO_Interlock_LAD failed');
    const rdInterlockXml = await gwCall(gw, 'd_read_block', { block: interlockSpec.name, format: 'xml', plc: opts.plcName }, 60000);
    const parsedInterlock = assertSpecTitlesRoundTrip(interlockSpec, readXmlFromReadBlockRes(rdInterlockXml), interlockSpec.name);
    info.ladRoundTrips.push({ block: interlockSpec.name, networks: parsedInterlock.networks.length });
    console.log(`[PASS] LAD_FB(${interlockSpec.name}): ${parsedInterlock.networks.length} networks, XML Chinese titles verified`);

    // Compile before Instance DBs
    const preIdbCmp = await gwCall(gw, 'd_compile', { plc: opts.plcName }, 120000);
    const preErr = Number(preIdbCmp.errorCount ?? preIdbCmp.ErrorCount ?? -1);
    const preWarn = Number(preIdbCmp.warningCount ?? preIdbCmp.WarningCount ?? -1);
    assert.strictEqual(preErr, 0, `Post-LAD FB compile errors: ${JSON.stringify(preIdbCmp)}`);
    assert.strictEqual(preWarn, 0, `Post-LAD FB compile warnings: ${JSON.stringify(preIdbCmp)}`);

    // 7. Instance DBs
    for (const [dbName, fbName] of [
      ['IDB_EStop', 'FB_DualEStopInterlock'],
      ['IDB_FIO_Interlock', 'FB_FIO_Interlock_LAD'],
      ['IDB_FIO_Sorting', 'FB_FIO_SortingByHeight_Chain'],
    ]) {
      const wr = await gwCall(gw, 'd_write_block', {
        block: dbName,
        format: 'scl',
        plc: opts.plcName,
        content: buildInstanceDbScl(dbName, fbName),
        confirm: true,
      }, 90000);
      assert(wr && wr.executed === true, `${dbName} write failed`);
      console.log(`[PASS] InstanceDB(${dbName} -> ${fbName})`);
    }

    // 8. Station FCs
    for (const [fcName, scl] of [
      ['FC_FIO_InputMap', buildFcFioInputMapScl()],
      ['FC_FIO_SafetyCall', buildFcFioSafetyCallScl()],
      ['FC_FIO_ProcessCall', buildFcFioProcessCallScl()],
      ['FC_FIO_OutputMap', buildFcFioOutputMapScl()],
      ['FC_FIO_TelemetryMap', buildFcFioTelemetryMapScl()],
    ]) {
      const wr = await gwCall(gw, 'd_write_block', {
        block: fcName,
        format: 'scl',
        plc: opts.plcName,
        content: scl,
        confirm: true,
      }, 90000);
      assert(wr && wr.executed === true, `${fcName} write failed`);
      console.log(`[PASS] StationFC(${fcName})`);
    }

    // 9. Main OB1 LAD + Chinese Title Round-Trip Check
    const mainSpec = buildMainOb1LadSpec();
    const wrMain = await gwCall(gw, 'd_write_block', {
      block: 'Main',
      format: 'lad-spec',
      plc: opts.plcName,
      content: JSON.stringify(mainSpec, null, 2),
      confirm: true,
      read_back: true,
    }, 120000);
    assert(wrMain && wrMain.executed === true && wrMain.v20TitleInjection && wrMain.v20TitleInjection.ok === true, 'Main OB1 LAD failed');
    const rdMainXml = await gwCall(gw, 'd_read_block', { block: 'Main', format: 'xml', plc: opts.plcName }, 60000);
    const parsedMain = assertSpecTitlesRoundTrip(mainSpec, readXmlFromReadBlockRes(rdMainXml), 'Main');
    info.ladRoundTrips.push({ block: 'Main', networks: parsedMain.networks.length });
    console.log(`[PASS] Main OB1 LAD: ${parsedMain.networks.length} networks, XML Chinese titles verified`);

    // 10. Clean Production Compile (0E/0W) + d_finish
    const prodCmp = await gwCall(gw, 'd_compile', { plc: opts.plcName }, 120000);
    const prodErr = Number(prodCmp.errorCount ?? prodCmp.ErrorCount ?? -1);
    const prodWarn = Number(prodCmp.warningCount ?? prodCmp.WarningCount ?? -1);
    info.productionCompile = { errors: prodErr, warnings: prodWarn };
    assert.strictEqual(prodErr, 0, `Production compile errors: ${JSON.stringify(prodCmp)}`);
    assert.strictEqual(prodWarn, 0, `Production compile warnings: ${JSON.stringify(prodCmp)}`);
    console.log('[PASS] d_compile(Production): 0 Errors, 0 Warnings');

    const finRes = await gwCall(gw, 'd_finish', { plc: opts.plcName }, 150000);
    info.finishOk = Boolean(finRes && finRes.ok !== false && finRes.finished === true);
    assert(info.finishOk, `d_finish failed: ${JSON.stringify(finRes)}`);
    info.finalCompile = info.productionCompile;
    console.log('[PASS] d_finish: saved cleanly');

    // Resolve DB_FIO_Telemetry block number
    const dbInfo = await bCall(gw, 'GetBlockInfo', { softwarePath: opts.plcName, blockPath: 'DB_FIO_Telemetry' }, 30000);
    info.telemetryDbNumber = extractBlockNumber(dbInfo);
    console.log(`[PASS] DB_FIO_Telemetry -> DB${info.telemetryDbNumber}`);

    if (!opts.skipDownload) {
      // 11. Provision persistent PLCSIM Advanced V7.0 instance "factoryio" via CLI daemon
      const createFreshPlcsim = async (suffix = '') => {
        try {
          runBridgeCli(['cleanup', '--name', opts.instanceName, '--delete-storage', 'true', '--timeout', '20000'], 30000);
        } catch {}
        await sleep(1000);
        if (fs.existsSync(plcsimStorageDir)) {
          try { fs.rmSync(plcsimStorageDir, { recursive: true, force: true }); } catch {}
        }
        const stor = suffix ? `${plcsimStorageDir}_${suffix}` : plcsimStorageDir;
        fs.mkdirSync(stor, { recursive: true });
        runBridgeCli([
          'create',
          '--name', opts.instanceName,
          '--cpu', opts.cpuType,
          '--storage', stor,
          '--network-mode', opts.networkMode,
          '--ip', opts.plcIp,
          '--mask', opts.subnetMask,
          '--power-on', 'true',
          '--timeout', '45000',
        ], 60000);
        await waitForPlcTcpReady(opts.plcIp, 25000);
        await sleep(1500);
      };

      await createFreshPlcsim('');

      const readiness = await bCall(gw, 'CheckDownloadReadiness', { softwarePath: opts.plcName }, 60000);
      if (readiness && readiness.Ready === false) {
        throw new Error(`CheckDownloadReadiness failed: ${JSON.stringify(readiness)}`);
      }

      const dlArgs = {
        softwarePath: opts.plcName,
        consistentBlocksOnly: true,
        keepActualValues: false,
        startAfterDownload: false,
        stopBeforeDownload: true,
        downloadMode: 'hardware_and_software',
        allowProtectionDowngrade: true,
        acceptUnencryptedSensitiveData: true,
        pgPcInterface: 'Siemens PLCSIM Virtual Ethernet Adapter',
        targetIpAddress: opts.plcIp,
      };

      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const dlRes = await bCall(gw, 'DownloadToPlc', dlArgs, 120000);
          if (dlRes && (dlRes.ok === false || dlRes.Ok === false)) {
            throw new Error(`DownloadToPlc failed: ${JSON.stringify(dlRes)}`);
          }
          info.downloadOk = true;
          break;
        } catch (dlErr) {
          const msg = dlErr && dlErr.message ? dlErr.message : String(dlErr);
          const transient = /Online connection could not be established|连接到模块|InvalidVersion|DownloadProvider|vanished|timeout/i.test(msg);
          if (!transient || attempt >= 3) throw dlErr;
          console.warn(`! Download attempt ${attempt}/3 transient error (${msg.split('\n')[0]}), recreating PLCSIM instance...`);
          await createFreshPlcsim(`r${attempt}`);
        }
      }
      console.log(`[PASS] DownloadToPlc(hardware_and_software) -> ${opts.plcIp}`);

      await gwCall(gw, 'd_offline', { plc: opts.plcName }, 30000).catch(() => {});
      runBridgeCli(['run', '--name', opts.instanceName, '--timeout', '30000'], 40000);
      await sleep(800);

      const s1 = runBridgeCli(['s7-read-db', '--ip', opts.plcIp, '--db', String(info.telemetryDbNumber), '--offset', '0', '--size', '32'], 15000);
      await sleep(500);
      const s2 = runBridgeCli(['s7-read-db', '--ip', opts.plcIp, '--db', String(info.telemetryDbNumber), '--offset', '0', '--size', '32'], 15000);
      const b1 = Buffer.from(s1.data.base64, 'base64');
      const b2 = Buffer.from(s2.data.base64, 'base64');
      const hb1 = b1.readInt32BE(24);
      const hb2 = b2.readInt32BE(24);
      assert(hb2 > hb1, `Expected diScanHeartbeat to tick in RUN (hb1=${hb1}, hb2=${hb2})`);
      info.heartbeatCheck = { hb1, hb2, cpuStatus: s2.data.cpuStatus };
      console.log(`[PASS] PLCSIM "${opts.instanceName}" live in RUN (heartbeat ${hb1} -> ${hb2})`);
    }

    info.ok = true;
    fs.writeFileSync(opts.runtimeInfoPath, JSON.stringify(info, null, 2) + '\n', 'utf8');
    console.log(`[PASS] Saved runtime info -> ${opts.runtimeInfoPath}`);
  } finally {
    if (tiaConnected) {
      await bCall(gw, 'CloseProject', { closeForeignProject: false }, 25000).catch(() => {});
      await bCall(gw, 'Disconnect', {}, 25000).catch(() => {});
    }
    await gw.close(4000).catch(() => {});
    try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
