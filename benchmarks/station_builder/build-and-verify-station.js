#!/usr/bin/env node
'use strict';

/**
 * 从 Excel I/O 点表 (.xlsx) + 工艺描述 (.json) 一键生成博途 S7-1500 整站工程并完成 PLCSIM V7.0 闭环验收：
 *  1. 调用 Gateway D d_analyze(validate_io_excel + plan_station) 前置强校验 & 综合整站蓝图
 *  2. 连接隔离 V20 会话 -> 建站(supportSimulation:true) -> 配 CPU/保护/PUT-GET/PROFINET IP -> 硬件编译
 *  3. 按拓扑依赖顺序导入：分组变量表 -> 黄金UDT -> 全局DB -> 黄金SCL功能块 -> LAD功能块(带V20中文标题注入+回读校验)
 *     -> 背景DB -> SCL映射调度块 -> LAD OB1 Main(带V20中文标题注入+回读校验)
 *  4. 生产整站编译 0E/0W 校验
 *  5. 导入临时 PLCSIM 验收 Harness -> 下载至 PLCSIM Advanced V7.0 -> 7大工况/故障场景闭环实测通过
 *  6. 清理临时测试块 -> 生产整站最终 d_compile (0E/0W) + d_finish 保存
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const assert = require('assert');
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

async function waitForPlcTcpReady(ip, maxWaitMs = 20000) {
  if (!ip) return false;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await checkTcpPort(ip, 102, 1000)) return true;
    await sleep(250);
  }
  return false;
}

function parseArgs(argv) {
  const opts = {
    xlsxPath: path.join(__dirname, 'sample_line_io.xlsx'),
    processPath: path.join(__dirname, 'sample_line_process.json'),
    outDir: '',
    plcIp: '192.168.250.10',
    subnetMask: '255.255.255.0',
    cpuType: 'CPU1513',
    mlfb: '6ES7 513-1AM03-0AB0',
    catalogVersion: 'V3.1',
    networkMode: 'TCPIPSingleAdapter',
    instanceName: `TIA_STATION_SIM_${process.pid}`,
    skipPlcsim: false,
    keepTemp: false,
    reportPath: path.join(REPO_ROOT, 'benchmarks', 'logs', 'excel_station_e2e_report.md'),
    jsonReportPath: path.join(REPO_ROOT, 'benchmarks', 'logs', 'excel_station_e2e_report.json'),
    timeoutMs: 90000,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--xlsx' && argv[i + 1]) opts.xlsxPath = path.resolve(argv[++i]);
    else if (a === '--process' && argv[i + 1]) opts.processPath = path.resolve(argv[++i]);
    else if (a === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (a === '--plc-ip' && argv[i + 1]) opts.plcIp = argv[++i];
    else if (a === '--subnet-mask' && argv[i + 1]) opts.subnetMask = argv[++i];
    else if (a === '--cpu-type' && argv[i + 1]) opts.cpuType = argv[++i];
    else if (a === '--mlfb' && argv[i + 1]) opts.mlfb = argv[++i];
    else if (a === '--catalog-version' && argv[i + 1]) opts.catalogVersion = argv[++i];
    else if (a === '--network-mode' && argv[i + 1]) opts.networkMode = argv[++i];
    else if (a === '--instance' && argv[i + 1]) opts.instanceName = argv[++i];
    else if (a === '--skip-plcsim') opts.skipPlcsim = true;
    else if (a === '--keep-temp') opts.keepTemp = true;
    else if (a === '--report' && argv[i + 1]) opts.reportPath = path.resolve(argv[++i]);
    else if (a === '--json-report' && argv[i + 1]) opts.jsonReportPath = path.resolve(argv[++i]);
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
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
  throw new Error(`Unable to resolve DB_TestSummary Number from GetBlockInfo: ${JSON.stringify(blockInfoRes)}`);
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
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    stack.push({ indent, name: label });
    const joined = stack.map((s) => s.name).join('/');
    paths.push(joined);
    if (rootName) {
      const rootIdx = stack.findIndex((s) => s.name === rootName);
      if (rootIdx >= 0) {
        paths.push(stack.slice(rootIdx).map((s) => s.name).join('/'));
      } else if (stack[0] && stack[0].name !== rootName) {
        paths.push(`${rootName}/${joined}`);
      }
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
    let res = await bCall(gw, 'SearchHardwareCatalog', { keyword: mlfb, limit: 20 }, 120000).catch(() => null);
    let rawItems =
      (res && (res.items || res.Items || res.results || res.Results || (res.meta && (res.meta.items || res.meta.results)) || (res.data && (res.data.items || res.data.results)))) ||
      (Array.isArray(res) ? res : []);
    if (rawItems.length === 0) {
      res = await bCall(gw, 'SearchHardwareCatalog', { keyword: mlfb, limit: 20 }, 120000).catch(() => null);
      rawItems =
        (res && (res.items || res.Items || res.results || res.Results || (res.meta && (res.meta.items || res.meta.results)) || (res.data && (res.data.items || res.data.results)))) ||
        (Array.isArray(res) ? res : []);
    }
    const items = rawItems.filter((it) => it && typeof it === 'object' && it.insertable !== false && it.Insertable !== false);

    // Prefer exact MLFB match first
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
      if (typeId) {
        return { orderNumber: ord || mlfb, version: ver, typeIdentifier: String(typeId).trim() };
      }
      if (ord && ver) {
        return { orderNumber: String(ord).trim(), version: String(ver).trim(), typeIdentifier: '' };
      }
    }
  }
  return null;
}

async function findPlugRackPath(gw, plcName) {
  const [projTreeRes, itemTreeRes] = await Promise.all([
    bCall(gw, 'GetProjectTree', {}, 30000).catch(() => null),
    bCall(gw, 'GetDeviceItemTree', { deviceItemPath: plcName, maxDepth: 4 }, 30000).catch(() => null),
  ]);
  const projTreeStr =
    (typeof projTreeRes === 'string'
      ? projTreeRes
      : (projTreeRes && (projTreeRes.tree || projTreeRes.Tree || projTreeRes.message || projTreeRes.Message || projTreeRes.text))) || '';
  const itemTreeStr =
    (typeof itemTreeRes === 'string'
      ? itemTreeRes
      : (itemTreeRes && (itemTreeRes.tree || itemTreeRes.Tree || itemTreeRes.message || itemTreeRes.Message || itemTreeRes.text))) || '';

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
    if (freeCount > 0 || (Array.isArray(free) && free.length > 0)) {
      return cand;
    }
  }
  throw new Error(
    `Could not find any rack/rail path with free plug slots under ${plcName}. Probes=[${probeDiag.join('; ')}]\nProjectTree:\n${projTreeStr}\nDeviceItemTree:\n${itemTreeStr}`
  );
}

async function provisionHardwareModules(gw, plcName, hardwareModules = []) {
  if (!Array.isArray(hardwareModules) || hardwareModules.length === 0) return [];
  const rackPath = await findPlugRackPath(gw, plcName);
  const provisioned = [];

  for (const mod of hardwareModules) {
    const cat = await resolveHardwareCatalogEntry(gw, mod.candidateMlfbs || []);
    if (!cat) {
      throw new Error(`SearchHardwareCatalog found no matching entry for ${mod.name} (${(mod.candidateMlfbs || []).join(', ')})`);
    }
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
        throw new Error(`Unable to resolve GetDeviceItemIoAddresses for ${actualModName} (${modPathCandidates.join(', ')}). plugMeta=${JSON.stringify(pData)}`);
      }
    }

    const targetEntry =
      addrList.find((a) => a && String(a.ioType || a.IoType || '').toLowerCase() === mod.ioType.toLowerCase()) ||
      addrList[0];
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

async function setupProjectViaGateway(gw, projectDir, projectName, plcName, opts, hardwareModules = []) {
  await bCall(gw, 'CreateProject', {
    directoryPath: projectDir,
    projectName,
    closeForeignProject: false,
    supportSimulation: true,
  }, 180000);

  const addDev = await bCall(gw, 'AddDeviceWithFallback', {
    preferredMlfb: opts.mlfb,
    preferredVersion: opts.catalogVersion,
    deviceName: plcName,
    family: 'S7-1500',
  }, 180000);
  if (addDev && (addDev.ok === false || addDev.Ok === false)) {
    throw new Error(`AddDeviceWithFallback failed: ${addDev.error || addDev.message || JSON.stringify(addDev)}`);
  }

  const modules = await provisionHardwareModules(gw, plcName, hardwareModules);

  const versionUsed = String((addDev && (addDev.VersionUsed || addDev.versionUsed)) || opts.catalogVersion || '');
  const isAccessControlFw = /^V(?:3\.[1-9]|[4-9]\.)/i.test(versionUsed);
  const protArgs = isAccessControlFw
    ? { devicePath: plcName, accessControlMode: 'Disabled', masterSecretMode: 'unprotect' }
    : { devicePath: plcName, accessLevel: 'FullAccess', masterSecretMode: 'unprotect' };
  const prot = await bCall(gw, 'SetPlcProtection', protArgs, 30000);
  if (prot && (prot.ok === false || prot.Ok === false)) {
    throw new Error(`SetPlcProtection failed: ${prot.message || JSON.stringify(prot)}`);
  }

  const putGet = await bCall(gw, 'SetPutGetAccess', { devicePath: plcName, enable: true }, 30000);
  if (putGet && (putGet.ok === false || putGet.Ok === false)) {
    throw new Error(`SetPutGetAccess failed: ${putGet.message || JSON.stringify(putGet)}`);
  }

  const ipInfoBefore = await bCall(gw, 'GetDeviceIpAddress', { devicePath: plcName }, 30000);
  const nodesBefore = (ipInfoBefore && ((ipInfoBefore.data && ipInfoBefore.data.nodes) || (ipInfoBefore.Data && ipInfoBefore.Data.nodes))) || [];
  const primaryIeNode =
    nodesBefore.find((n) => n && n.isIndustrialEthernet && n.interfacePath && !n.interfacePath.includes('#'))
    || nodesBefore.find((n) => n && n.isIndustrialEthernet)
    || nodesBefore[0];
  const rawIfacePath = (primaryIeNode && primaryIeNode.interfacePath) || `${plcName}/${plcName}/PROFINET 接口_1`;
  const ifacePath = rawIfacePath.includes('#') ? `${plcName}/PROFINET 接口_1` : rawIfacePath;
  const ensureSubnetAnchor = ifacePath.startsWith(`${plcName}/${plcName}/`)
    ? ifacePath
    : ifacePath.startsWith(`${plcName}/`)
      ? `${plcName}/${ifacePath}`
      : `${plcName}/${plcName}/PROFINET 接口_1`;

  await bCall(gw, 'SetDeviceIpAddress', {
    devicePath: plcName,
    ipAddress: opts.plcIp,
    subnetMask: opts.subnetMask,
    interfacePath: ifacePath,
  }, 30000);

  await bCall(gw, 'EnsureSubnet', {
    anchorDeviceItemPath: ensureSubnetAnchor,
    subnetType: 'PROFINET',
    subnetName: 'PN/IE_1',
  }, 30000);

  const compileHw = await bCall(gw, 'CompileHardware', { devicePath: plcName }, 240000);
  const hwData = compileHw && (compileHw.data || compileHw.Data);
  const hwErrCount = hwData ? Number(hwData.errorCount || 0) : 0;
  if ((compileHw && (compileHw.ok === false || compileHw.Ok === false)) || hwErrCount > 0) {
    throw new Error(`CompileHardware failed (${hwErrCount}E): ${JSON.stringify(compileHw)}`);
  }

  const ipInfo = await bCall(gw, 'GetDeviceIpAddress', { devicePath: plcName }, 30000);
  const resolvedIp = (ipInfo && ((ipInfo.data && ipInfo.data.ipAddress) || (ipInfo.Data && ipInfo.Data.ipAddress) || ipInfo.ipAddress)) || opts.plcIp;
  return {
    mlfbUsed: (addDev && (addDev.MlfbUsed || addDev.mlfbUsed)) || opts.mlfb,
    versionUsed,
    plcIp: resolvedIp,
    hardwareModules: modules,
  };
}

function buildMarkdownReport(report) {
  const ioSum = report.ioSummary || {};
  const prodCmp = report.productionCompile || { errors: '-', warnings: '-' };
  const finCmp = report.finalCompile || { errors: '-', warnings: '-' };
  const lines = [
    '# Excel I/O 点表一键生成 S7-1500 整站与 PLCSIM V7.0 闭环验收报告',
    '',
    `- **生成时间**: ${report.timestamp}`,
    `- **点表文件**: \`${report.xlsxPath}\``,
    `- **工艺文件**: \`${report.processPath}\``,
    `- **站名 / PLC**: \`${report.stationName}\` / \`${report.plcName}\` (\`${report.cpuMlfb}\` ${report.cpuVersion}, IP=\`${report.plcIp}\`)`,
    `- **点位统计**: 共 ${ioSum.total ?? 0} 点（DI=${ioSum.DI ?? 0}, DO=${ioSum.DO ?? 0}, AI=${ioSum.AI ?? 0}, AO=${ioSum.AO ?? 0}；电机=${ioSum.motorCount ?? 0}, 气缸=${ioSum.cylinderCount ?? 0}, 模拟量=${ioSum.analogInCount ?? 0}）`,
    `- **生产站编译**: **${prodCmp.errors}E / ${prodCmp.warnings}W**`,
    `- **中文标题回读一致**: ${report.ladRoundTrips.map((l) => `${l.block}(${l.networks}段)`).join('、') || '-'}`,
    `- **WinCC Unified V20 离散报警**: 自动生成 ${report.hmiAlarmCount} 条离散报警（映射至非优化 \`DB_HMI_Alarms\`）`,
    `- **PLCSIM Advanced V7.0 验收**: ${report.plcsim ? `**${report.plcsim.passedCases}/${report.plcsim.totalCases} 场景通过** (通道=${report.plcsim.channel}, 状态码=${report.plcsim.statusCodeHex})` : '未完成 / 已跳过'}`,
    `- **收尾最终编译与保存**: **${finCmp.errors}E / ${finCmp.warnings}W**, \`d_finish=${report.finishOk}\``,
    '',
    '## 执行步骤明细',
    '',
    '| 步骤 | 结果 | 详情 |',
    '|---|---|---|',
  ];
  for (const s of report.steps) {
    const det = typeof s.detail === 'string' ? s.detail : JSON.stringify(s.detail);
    lines.push(`| ${s.step} | ${s.ok ? 'PASS' : 'FAIL'} | ${det.replace(/\|/g, '/')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node build-and-verify-station.js [--xlsx file.xlsx] [--process process.json] [--out-dir dir] [--plc-ip 192.168.250.10] [--skip-plcsim] [--keep-temp]');
    return;
  }

  assertNoActiveGatewayLock();
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tia_station_e2e_'));
  const runtimeDir = path.join(runRoot, 'gw_runtime');
  const projectDir = path.join(runRoot, 'tia_project');
  const udtStageDir = path.join(runRoot, 'udt_stage');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(udtStageDir, { recursive: true });

  const gw = new McpStdioClient({
    name: 'GatewayD',
    command: NODE_EXE,
    args: [GATEWAY_JS],
    env: { D_RUNTIME_DIR: runtimeDir },
    stderrLog: (s) => process.stderr.write(`[GW] ${s}`),
  });
  const plcsim = opts.skipPlcsim
    ? null
    : new McpStdioClient({
        name: 'PlcSimAdvBridge',
        command: DEFAULT_PLCSIM_BRIDGE_EXE,
        args: ['--mcp'],
      });

  const report = {
    ok: false,
    timestamp: new Date().toISOString(),
    xlsxPath: opts.xlsxPath,
    processPath: opts.processPath,
    stationName: '',
    plcName: 'PLC_1',
    cpuMlfb: opts.mlfb,
    cpuVersion: opts.catalogVersion,
    plcIp: opts.plcIp,
    ioSummary: null,
    productionCompile: null,
    finalCompile: null,
    finishOk: false,
    ladRoundTrips: [],
    hmiAlarmCount: 0,
    plcsim: null,
    steps: [],
  };
  const record = (step, okFlag, detail) => {
    report.steps.push({ step, ok: Boolean(okFlag), detail });
    console.log(`[${okFlag ? 'PASS' : 'FAIL'}] ${step}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    if (!okFlag) throw new Error(`Step failed: ${step} -> ${JSON.stringify(detail)}`);
  };

  let previousNetworkMode = 'Softbus';
  let plcsimCreated = false;
  let tiaConnected = false;

  try {
    await gw.start(30000);
    if (plcsim) await plcsim.start(30000);

    // 1. Offline validation + whole-station synthesis via Gateway D d_analyze
    const valRes = await gwCall(gw, 'd_analyze', { action: 'validate_io_excel', file_path: opts.xlsxPath }, 30000);
    record('d_analyze(validate_io_excel)', valRes && valRes.valid === true, {
      total: valRes.summary && valRes.summary.total,
      errors: valRes.errorCount,
      warnings: valRes.warningCount,
    });

    const planArgs = {
      action: 'plan_station',
      file_path: opts.xlsxPath,
      process_path: fs.existsSync(opts.processPath) ? opts.processPath : undefined,
      ...(opts.outDir ? { out_dir: opts.outDir } : {}),
    };
    const planRes = await gwCall(gw, 'd_analyze', planArgs, 60000);
    const bp = planRes.blueprint;
    const plcName = (bp && bp.process && bp.process.plcName) || 'PLC_1';
    report.stationName = planRes.stationName;
    report.plcName = plcName;
    report.ioSummary = planRes.validation.summary;
    report.hmiAlarmCount = (planRes.hmiAlarms && planRes.hmiAlarms.alarms && planRes.hmiAlarms.alarms.length) || 0;

    record('d_analyze(plan_station)', planRes && planRes.ok === true && bp && bp.ladBlocks.length === 3, {
      stationName: report.stationName,
      auditErrors: planRes.staticAudit && planRes.staticAudit.errors,
      hmiAlarms: report.hmiAlarmCount,
    });

    // 2. Connect isolated TIA V20 session + setup S7-1500 project
    const useRes = await gwCall(gw, 'd_use', { server: 'b' }, 30000);
    record('d_use(b)', useRes && useRes.active === 'b', 'Upstream B active');

    await bCall(gw, 'ConnectIsolated', {}, 180000);
    tiaConnected = true;
    const devSetup = await setupProjectViaGateway(gw, projectDir, report.stationName, plcName, opts, bp.hardwareModules || []);
    report.cpuMlfb = devSetup.mlfbUsed;
    report.cpuVersion = devSetup.versionUsed;
    report.plcIp = devSetup.plcIp;
    record('SetupS71500Project', true, devSetup);

    // 3a. Import Tag Tables
    for (const tt of bp.tagTables) {
      const ttRes = await bCall(gw, 'PlcBuildAndImport', {
        softwarePath: plcName,
        kind: 'tagtable',
        json: JSON.stringify(tt),
        compileAfter: false,
        dryRun: false,
      }, 60000);
      record(`TagTable(${tt.tableName})`, ttRes && ttRes.ok !== false, `${tt.tags.length} tags`);
    }

    // 3b. Import Golden UDTs
    for (const u of bp.goldenUdts) {
      const udtFile = path.join(udtStageDir, `${u.name}.xml`);
      fs.writeFileSync(udtFile, '\uFEFF' + u.xml.replace(/^\uFEFF+/, ''), 'utf8');
      const uRes = await bCall(gw, 'ImportType', {
        softwarePath: plcName,
        groupPath: '',
        importPath: udtFile,
      }, 45000);
      record(`ImportUDT(${u.name})`, uRes && uRes.ok !== false, 'imported');
    }

    // 3c. Global DBs
    for (const db of bp.globalDbs) {
      const wrDb = await gwCall(gw, 'd_write_block', {
        block: db.name,
        format: 'scl',
        plc: plcName,
        content: db.scl,
        confirm: true,
      }, 90000);
      record(`GlobalDB(${db.name})`, wrDb && wrDb.executed === true, 'imported');
    }

    // 3d. Golden SCL Blocks
    for (const fb of bp.goldenScls) {
      const wrFb = await gwCall(gw, 'd_write_block', {
        block: fb.name,
        format: 'scl',
        plc: plcName,
        content: fb.scl,
        confirm: true,
      }, 90000);
      record(`GoldenSCL(${fb.name})`, wrFb && wrFb.executed === true, 'imported');
    }

    // 3e. Station LAD FBs with V20 Chinese Title Injection & XML Read-Back Verification
    for (const lb of bp.ladBlocks.filter((b) => b.kind !== 'OB')) {
      const wrLad = await gwCall(gw, 'd_write_block', {
        block: lb.name,
        format: 'lad-spec',
        plc: plcName,
        content: JSON.stringify(lb.spec, null, 2),
        confirm: true,
        read_back: true,
      }, 120000);
      const rdXml = await gwCall(gw, 'd_read_block', { block: lb.name, format: 'xml', plc: plcName }, 60000);
      const parsed = assertSpecTitlesRoundTrip(lb.spec, readXmlFromReadBlockRes(rdXml), lb.name);
      report.ladRoundTrips.push({ block: lb.name, networks: parsed.networks.length });
      record(`LAD_FB(${lb.name})`, wrLad && wrLad.executed === true && wrLad.v20TitleInjection && wrLad.v20TitleInjection.ok === true, {
        networks: parsed.networks.length,
        titleRoundTrip: 'verified',
      });
    }

    // Compile after LAD FBs so newly XML-reimported FBs reach IsConsistent=true before InstanceDB creation
    const postLadCmp = await gwCall(gw, 'd_compile', { plc: plcName }, 120000);
    const postLadErr = Number(postLadCmp.errorCount ?? postLadCmp.ErrorCount ?? -1);
    const postLadWarn = Number(postLadCmp.warningCount ?? postLadCmp.WarningCount ?? -1);
    record('d_compile(PostLadFBs)', postLadCmp.ok !== false && postLadErr === 0 && postLadWarn === 0, {
      errors: postLadErr,
      warnings: postLadWarn,
    });

    // 3f. Instance DBs
    for (const idb of bp.instanceDbs) {
      const wrIdb = await gwCall(gw, 'd_write_block', {
        block: idb.name,
        format: 'scl',
        plc: plcName,
        content: idb.scl,
        confirm: true,
      }, 90000);
      record(`InstanceDB(${idb.name})`, wrIdb && wrIdb.executed === true, idb.fb);
    }

    // 3g. Station SCL Mapping & Dispatch FCs
    for (const fc of bp.stationFcs) {
      const wrFc = await gwCall(gw, 'd_write_block', {
        block: fc.name,
        format: 'scl',
        plc: plcName,
        content: fc.scl,
        confirm: true,
      }, 90000);
      record(`StationFC(${fc.name})`, wrFc && wrFc.executed === true, 'imported');
    }

    // 3h. Main OB1 LAD with V20 Chinese Title Injection & XML Read-Back Verification
    const mainLb = bp.ladBlocks.find((b) => b.name === 'Main');
    const wrMain = await gwCall(gw, 'd_write_block', {
      block: 'Main',
      format: 'lad-spec',
      plc: plcName,
      content: JSON.stringify(mainLb.spec, null, 2),
      confirm: true,
      read_back: true,
    }, 120000);
    const rdMainXml = await gwCall(gw, 'd_read_block', { block: 'Main', format: 'xml', plc: plcName }, 60000);
    const mainParsed = assertSpecTitlesRoundTrip(mainLb.spec, readXmlFromReadBlockRes(rdMainXml), 'Main');
    report.ladRoundTrips.push({ block: 'Main', networks: mainParsed.networks.length });
    record('Main_OB1_LAD', wrMain && wrMain.executed === true && wrMain.v20TitleInjection && wrMain.v20TitleInjection.ok === true, {
      networks: mainParsed.networks.length,
      titleRoundTrip: 'verified',
    });

    // 4. Clean Production Compile 0E/0W
    const prodCmp = await gwCall(gw, 'd_compile', { plc: plcName }, 120000);
    const prodErr = Number(prodCmp.errorCount ?? prodCmp.ErrorCount ?? prodCmp.errors?.length ?? -1);
    const prodWarn = Number(prodCmp.warningCount ?? prodCmp.WarningCount ?? prodCmp.warnings?.length ?? -1);
    report.productionCompile = { errors: prodErr, warnings: prodWarn };
    record('d_compile(Production)', prodCmp.ok !== false && prodErr === 0 && prodWarn === 0, {
      errors: prodErr,
      warnings: prodWarn,
      details: prodErr || prodWarn ? prodCmp : undefined,
    });

    // 5. PLCSIM Advanced V7.0 Closed-Loop Verification
    if (plcsim) {
      for (const vf of bp.verifyHarness.files) {
        const wrV = await gwCall(gw, 'd_write_block', {
          block: vf.blockName,
          format: 'scl',
          plc: plcName,
          content: vf.content,
          confirm: true,
        }, 90000);
        record(`VerifyHarness(${vf.blockName})`, wrV && wrV.executed === true, 'imported');
      }
      if (bp.verifyHarness.simInputMapScl) {
        const wrSimMap = await gwCall(gw, 'd_write_block', {
          block: 'FC_IO_InputMap',
          format: 'scl',
          plc: plcName,
          content: bp.verifyHarness.simInputMapScl,
          confirm: true,
        }, 90000);
        record('VerifyHarness(FC_IO_InputMap_Sim)', wrSimMap && wrSimMap.executed === true, 'temp sim bypass enabled');
      }

      const simCmp = await gwCall(gw, 'd_compile', { plc: plcName }, 120000);
      const simErr = Number(simCmp.errorCount ?? simCmp.ErrorCount ?? -1);
      const simWarn = Number(simCmp.warningCount ?? simCmp.WarningCount ?? -1);
      record('d_compile(WithVerifyHarness)', simCmp.ok !== false && simErr === 0 && simWarn === 0, {
        errors: simErr,
        warnings: simWarn,
      });

      const dbInfo = await bCall(gw, 'GetBlockInfo', { softwarePath: plcName, blockPath: 'DB_TestSummary' }, 30000);
      const dbNumber = extractBlockNumber(dbInfo);

      const simSt = await plcsim.callTool('plcsim_status', {}, 15000);
      previousNetworkMode = (simSt && simSt.data && simSt.data.networkMode) || 'Softbus';

      let curStorage = path.join(runRoot, 'plcsim_storage');
      const createFreshSim = async (tag) => {
        if (plcsimCreated) {
          await plcsim.callTool('plcsim_cleanup', { name: opts.instanceName, 'delete-storage': 'true', timeout: 20000 }, 30000).catch(() => {});
          await sleep(1200);
        }
        curStorage = path.join(runRoot, tag ? `plcsim_storage_${tag}` : 'plcsim_storage');
        fs.mkdirSync(curStorage, { recursive: true });
        await plcsim.callTool('plcsim_create_instance', {
          name: opts.instanceName,
          cpu: opts.cpuType,
          storage: curStorage,
          'network-mode': opts.networkMode,
          ip: report.plcIp,
          mask: opts.subnetMask,
          'power-on': 'true',
          timeout: 45000,
        }, 60000);
        plcsimCreated = true;
        const tcpReady = await waitForPlcTcpReady(report.plcIp, 20000);
        if (!tcpReady) {
          console.warn(`! Warning: TCP 102 not ready on ${report.plcIp} after 20s; waiting extra 2s...`);
        }
        await sleep(1500);
      };

      await createFreshSim('');

      const readiness = await bCall(gw, 'CheckDownloadReadiness', { softwarePath: plcName }, 60000);
      if (readiness && readiness.Ready === false) {
        throw new Error(`CheckDownloadReadiness failed: ${JSON.stringify(readiness)}`);
      }

      const dlArgs = {
        softwarePath: plcName,
        consistentBlocksOnly: true,
        keepActualValues: false,
        startAfterDownload: false,
        stopBeforeDownload: true,
        downloadMode: 'hardware_and_software',
        allowProtectionDowngrade: true,
        acceptUnencryptedSensitiveData: true,
        pgPcInterface: 'Siemens PLCSIM Virtual Ethernet Adapter',
        targetIpAddress: report.plcIp,
      };

      let dlRes = null;
      const maxDlAttempts = 3;
      for (let dlAttempt = 1; dlAttempt <= maxDlAttempts; dlAttempt++) {
        try {
          dlRes = await bCall(gw, 'DownloadToPlc', dlArgs, 120000);
          if (dlRes && (dlRes.ok === false || dlRes.Ok === false)) {
            throw new Error(`DownloadToPlc failed: ${JSON.stringify(dlRes)}`);
          }
          break;
        } catch (dlErr) {
          const msg = dlErr && dlErr.message ? dlErr.message : String(dlErr);
          const isTransient = /Online connection could not be established|连接到模块|InvalidVersion|DownloadProvider|vanished|timeout/i.test(msg);
          if (!isTransient || dlAttempt >= maxDlAttempts) {
            throw dlErr;
          }
          console.warn(`! DownloadToPlc attempt ${dlAttempt}/${maxDlAttempts} failed (${msg.split('\n')[0]}); recreating PLCSIM instance and retrying...`);
          await createFreshSim(`r${dlAttempt}`);
        }
      }
      record('DownloadToPlc(PLCSIM)', true, { dbNumber, ip: report.plcIp });

      await gwCall(gw, 'd_offline', { plc: plcName }, 30000).catch(() => {});
      await plcsim.callTool('plcsim_run', { name: opts.instanceName, timeout: 30000 }, 40000);

      const deadline = Date.now() + opts.timeoutMs;
      let summary = null;
      let readChannel = '';
      while (Date.now() < deadline) {
        try {
          const s7 = await plcsim.callTool('plcsim_read_db', {
            ip: report.plcIp,
            db: dbNumber,
            offset: 0,
            size: 62,
            rack: 0,
            slot: 1,
            'parse-summary': true,
          }, 15000);
          if (s7 && s7.ok && s7.data && s7.data.summary) {
            summary = s7.data.summary;
            readChannel = 'sharp7-s7-102';
            if (summary.done) break;
          }
        } catch {}
        await sleep(350);
      }

      const expectedTotalCases = bp.verifyHarness.totalCases;
      report.plcsim = summary ? { ...summary, channel: readChannel, dbNumber } : null;
      record(
        `PLCSIM_ClosedLoop(${expectedTotalCases}Scenarios)`,
        Boolean(summary && summary.done && summary.passed && summary.failedCases === 0 && summary.passedCases === expectedTotalCases && summary.totalCases === expectedTotalCases),
        summary || 'Timeout waiting for DB_TestSummary.done'
      );

      await plcsim.callTool('plcsim_stop', { name: opts.instanceName, timeout: 20000 }, 30000).catch(() => {});

      // Clean up temporary verification harness blocks and restore pure production FC_IO_InputMap
      const prodInputMapFc = bp.stationFcs.find((f) => f.name === 'FC_IO_InputMap');
      if (prodInputMapFc) {
        const wrProdMap = await gwCall(gw, 'd_write_block', {
          block: 'FC_IO_InputMap',
          format: 'scl',
          plc: plcName,
          content: prodInputMapFc.scl,
          confirm: true,
        }, 90000);
        const rdMapXml = await gwCall(gw, 'd_read_block', { block: 'FC_IO_InputMap', format: 'xml', plc: plcName }, 45000);
        const mapXmlText = readXmlFromReadBlockRes(rdMapXml);
        assert(!/bSimMode/i.test(mapXmlText), 'FC_IO_InputMap read-back still contains bSimMode!');
        record('RestoreProduction(FC_IO_InputMap)', wrProdMap && wrProdMap.executed === true, 'bSimMode bypass removed & XML verified clean');
      }
      for (const name of ['OB_StationVerify', 'DB_StationVerify', 'FB_StationVerify', 'DB_TestSummary']) {
        await bCall(gw, 'DeletePlcBlock', { softwarePath: plcName, blockPath: name, dryRun: false }, 20000);
      }
      const srcRes = await bCall(gw, 'GetPlcExternalSources', { softwarePath: plcName }, 15000);
      const srcItems = (srcRes && (srcRes.Items || srcRes.items)) || [];
      for (const sn of srcItems) {
        if (/TestSummary|StationVerify/i.test(sn)) {
          await bCall(gw, 'DeletePlcExternalSource', { softwarePath: plcName, externalSourceName: sn }, 15000).catch(() => {});
        }
      }
    }

    // 6. Final clean compile + d_finish (offline + compile + save)
    const finCompileRes = await gwCall(gw, 'd_compile', { plc: plcName }, 120000);
    const finErr = Number(finCompileRes.errorCount ?? finCompileRes.ErrorCount ?? finCompileRes.errors?.length ?? -1);
    const finWarn = Number(finCompileRes.warningCount ?? finCompileRes.WarningCount ?? finCompileRes.warnings?.length ?? -1);
    report.finalCompile = { errors: finErr, warnings: finWarn };
    record('d_compile(FinalCleanStation)', finCompileRes.ok !== false && finErr === 0 && finWarn === 0, {
      errors: finErr,
      warnings: finWarn,
    });

    const finRes = await gwCall(gw, 'd_finish', { plc: plcName }, 150000);
    report.finishOk = Boolean(finRes && finRes.ok !== false && finRes.finished === true);
    record('d_finish(CleanStation)', report.finishOk, {
      finished: finRes.finished,
      steps: (finRes.steps || []).map((s) => `${s.step}:${s.ok}`),
    });

    report.ok = true;
    console.log('\nEXCEL -> S7-1500 WHOLE-STATION & PLCSIM V7.0 VERIFICATION: ALL PASS');
  } finally {
    if (plcsim && plcsimCreated) {
      await plcsim.callTool('plcsim_cleanup', { name: opts.instanceName, 'delete-storage': 'true', timeout: 20000 }, 30000).catch(() => {});
      await plcsim.callTool('plcsim_set_network_mode', { set: previousNetworkMode }, 15000).catch(() => {});
    }
    if (tiaConnected) {
      await bCall(gw, 'CloseProject', { closeForeignProject: false }, 25000).catch(() => {});
      await bCall(gw, 'Disconnect', {}, 25000).catch(() => {});
    }
    if (plcsim) await plcsim.close(4000).catch(() => {});
    await gw.close(4000).catch(() => {});

    if (opts.jsonReportPath) {
      fs.mkdirSync(path.dirname(opts.jsonReportPath), { recursive: true });
      fs.writeFileSync(opts.jsonReportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    if (opts.reportPath && report.ioSummary) {
      fs.mkdirSync(path.dirname(opts.reportPath), { recursive: true });
      fs.writeFileSync(opts.reportPath, buildMarkdownReport(report), 'utf8');
    }

    if (!opts.keepTemp) {
      try { fs.rmSync(runRoot, { recursive: true, force: true }); } catch {}
    } else {
      console.log(`Kept temp dir: ${runRoot}`);
    }
  }
}

main().catch((err) => {
  console.error('FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
