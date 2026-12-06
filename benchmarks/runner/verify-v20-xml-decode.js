#!/usr/bin/env node
'use strict';

/**
 * 真机 TIA Portal V20 XML 逆向解码与红队体检实测脚本：
 *  1. 启动隔离 TIA V20 会话，建立 S7-1500 测试工程（0E/0W 编译）
 *  2. 写入包含 TON/TONR、CTU/CTD/CTUD、Add/Sub/Mul/Div/Move/Convert、Normalize/Scale_X、比较器、PBox、SR 与 FB/FC Call 的真实 V20 块
 *  3. 通过 d_read_block(format: "xml") 从真实 TIA V20 导出 SimaticML XML 至临时目录
 *  4. 对真实导出的 XML 运行 d_analyze(action: "decode_xml") 与 d_analyze(action: "redteam_audit")
 *  5. 断言 unfoldedParts === 0，全部指令与调用实参均清晰还原为带 UId 溯源的伪 SCL
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { REPO_ROOT, assertNoActiveGatewayLock, McpStdioClient } = require('./tia-mcp-client');

const GATEWAY_DIR = path.join(REPO_ROOT, 'delivery', 'TIA-MCP-Gateway-D-v1.4.3', 'gateway');
const NODE_EXE = path.join(GATEWAY_DIR, 'runtime', 'node.exe');
const GATEWAY_JS = path.join(GATEWAY_DIR, 'gateway.js');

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

function readXmlFromReadBlockRes(rd) {
  const files = (rd && rd.files) || [];
  const omitted = (rd && rd.omitted_files) || [];
  const target = files.find((f) => f && /\.xml$/i.test(f.name || '')) || files[0] || omitted[0];
  if (!target) throw new Error(`d_read_block(xml) returned no XML: ${JSON.stringify(rd)}`);
  if (typeof target.content === 'string') return target.content;
  if (target.path && fs.existsSync(target.path)) return fs.readFileSync(target.path, 'utf8');
  throw new Error(`XML content missing: ${JSON.stringify(target)}`);
}

async function main() {
  assertNoActiveGatewayLock();
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tia_xml_decode_'));
  const runtimeDir = path.join(runRoot, 'gw_runtime');
  const projectDir = path.join(runRoot, 'tia_project');
  const exportDir = path.join(runRoot, 'exported_xml');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(exportDir, { recursive: true });

  const gw = new McpStdioClient({
    name: 'GatewayD',
    command: NODE_EXE,
    args: [GATEWAY_JS],
    env: { D_RUNTIME_DIR: runtimeDir },
    stderrLog: (s) => process.stderr.write(`[GW] ${s}`),
  });

  const report = {
    ok: false,
    timestamp: new Date().toISOString(),
    compile: null,
    exportedBlocks: [],
    decodedChecks: {},
    redteamAudit: null,
  };
  let tiaConnected = false;

  try {
    await gw.start(30000);
    await gwCall(gw, 'd_use', { server: 'b' }, 30000);
    await bCall(gw, 'ConnectIsolated', {}, 180000);
    tiaConnected = true;

    await bCall(gw, 'CreateProject', {
      directoryPath: projectDir,
      projectName: 'V20_XmlDecode_Verify',
      closeForeignProject: false,
      supportSimulation: false,
    }, 180000);

    const addDev = await bCall(gw, 'AddDeviceWithFallback', {
      preferredMlfb: '6ES7 513-1AM03-0AB0',
      preferredVersion: 'V3.1',
      deviceName: 'PLC_1',
      family: 'S7-1500',
    }, 180000);
    if (addDev && (addDev.ok === false || addDev.Ok === false)) {
      throw new Error(`AddDeviceWithFallback failed: ${JSON.stringify(addDev)}`);
    }

    const dbGlobalScl = [
      'DATA_BLOCK "DB_ShowcaseIO"',
      "{ S7_Optimized_Access := 'TRUE' }",
      'VERSION : 0.1',
      'NON_RETAIN',
      '   VAR',
      '      bEn : Bool := TRUE;',
      '      bPulse : Bool := FALSE;',
      '      bDown : Bool := FALSE;',
      '      bRst : Bool := FALSE;',
      '      bLd : Bool := FALSE;',
      '      iRaw : Int := 13824;',
      '      iValA : Int := 10;',
      '      iValB : Int := 20;',
      '      tDelay : Time := T#500ms;',
      '      iCountIO : Int := 0;',
      '      iHelperOut : Int := 0;',
      '      bTonQ : Bool := FALSE;',
      '      bTonrQ : Bool := FALSE;',
      '      bCtuQ : Bool := FALSE;',
      '      bCtdQ : Bool := FALSE;',
      '      bCtudQu : Bool := FALSE;',
      '      bCtudQd : Bool := FALSE;',
      '      iCntCtu : Int := 0;',
      '      iCntCtd : Int := 0;',
      '      iCntCtud : Int := 0;',
      '      rScaled : Real := 0.0;',
      '      iMath : Int := 0;',
      '      bLatch : Bool := FALSE;',
      '   END_VAR',
      'BEGIN',
      'END_DATA_BLOCK',
      '',
    ].join('\r\n');

    const fcHelperScl = [
      'FUNCTION "FC_HelperCalc" : Void',
      "{ S7_Optimized_Access := 'TRUE' }",
      'VERSION : 0.1',
      '   VAR_INPUT',
      '      inA : Int;',
      '      inB : Int;',
      '   END_VAR',
      '   VAR_OUTPUT',
      '      outSum : Int;',
      '   END_VAR',
      'BEGIN',
      '    #outSum := #inA + #inB;',
      'END_FUNCTION',
      '',
    ].join('\r\n');

    const fbShowcaseSpec = {
      name: 'FB_DecodeShowcase_LAD',
      kind: 'FB',
      dialect: 'v20',
      title: 'SimaticML 全指令逆向解码展示块（LAD）',
      comment: '覆盖 TON/TONR、CTU/CTD/CTUD、四则算术、Move、Convert、Normalize/Scale_X、比较与 SR',
      interface: {
        input: {
          enCmd: 'Bool',
          pulseIn: 'Bool',
          downCmd: 'Bool',
          rstCmd: 'Bool',
          ldCmd: 'Bool',
          rawVal: 'Int',
          valA: 'Int',
          valB: 'Int',
          delayTime: 'Time',
        },
        output: {
          tonDone: 'Bool',
          tonrDone: 'Bool',
          ctuDone: 'Bool',
          ctdDone: 'Bool',
          ctudUp: 'Bool',
          ctudDown: 'Bool',
          cntCtu: 'Int',
          cntCtd: 'Int',
          cntCtud: 'Int',
          scaledOut: 'Real',
          mathOut: 'Int',
          latchOut: 'Bool',
        },
        inout: {
          ioCount: 'Int',
        },
        static: {
          statEdge: { type: 'Bool', default: 'FALSE' },
          statLatch: { type: 'Bool', default: 'FALSE' },
          tonDelay: 'TON_TIME',
          tonrHold: 'TONR_TIME',
          ctuInst: 'CTU_INT',
          ctdInst: 'CTD_INT',
          ctudInst: 'CTUD_INT',
        },
        temp: {
          tmpNorm: 'Real',
          tmpRealA: 'Real',
          tmpAdd: 'Int',
          tmpSub: 'Int',
          tmpMul: 'Int',
          tmpCmpOk: 'Bool',
        },
      },
      networks: [
        {
          title: 'Network 1: 定时器 TON 与保持定时器 TONR',
          rungs: [
            { steps: [{ contact: '#enCmd' }, { ton: { instance: '#tonDelay', pt: '#delayTime' } }, { coil: '#tonDone' }] },
            { steps: [{ contact: '#enCmd' }, { tonr: { instance: '#tonrHold', r: '#rstCmd', pt: '#delayTime' } }, { coil: '#tonrDone' }] },
          ],
        },
        {
          title: 'Network 2: 计数器 CTU / CTD / CTUD',
          rungs: [
            { steps: [{ contact: '#pulseIn' }, { p_box: '#statEdge' }, { ctu: { instance: '#ctuInst', r: '#rstCmd', pv: 'Int#10', cv: '#cntCtu' } }, { coil: '#ctuDone' }] },
            { steps: [{ contact: '#downCmd' }, { ctd: { instance: '#ctdInst', ld: '#ldCmd', pv: 'Int#5', cv: '#cntCtd' } }, { coil: '#ctdDone' }] },
            { steps: [{ contact: '#pulseIn' }, { ctud: { instance: '#ctudInst', cd: '#downCmd', r: '#rstCmd', ld: '#ldCmd', pv: 'Int#8', qd: '#ctudDown', cv: '#cntCtud' } }, { coil: '#ctudUp' }] },
          ],
        },
        {
          title: 'Network 3: 模拟量定标 Normalize + Scale_X 与 Convert',
          rungs: [
            {
              steps: [
                { norm_x: { src_type: 'Int', dest_type: 'Real', min: '0', value: '#rawVal', max: '27648', out: '#tmpNorm' } },
                { scale_x: { src_type: 'Real', dest_type: 'Real', min: '0.0', value: '#tmpNorm', max: '100.0', out: '#scaledOut' } },
              ],
            },
            {
              steps: [
                { contact: '#enCmd' },
                { convert: { src_type: 'Int', dest_type: 'Real', in: '#valA', out: '#tmpRealA' } },
              ],
            },
          ],
        },
        {
          title: 'Network 4: Add/Sub/Mul/Div、比较器、Move 与 SR',
          rungs: [
            { steps: [{ add: { data_type: 'Int', in1: '#valA', in2: '#valB', out: '#tmpAdd' } }] },
            { steps: [{ sub: { data_type: 'Int', in1: '#tmpAdd', in2: '1', out: '#tmpSub' } }] },
            { steps: [{ mul: { data_type: 'Int', in1: '#tmpSub', in2: '2', out: '#tmpMul' } }] },
            { steps: [{ div: { data_type: 'Int', in1: '#tmpMul', in2: '2', out: '#mathOut' } }] },
            { steps: [{ compare: { operator: '>=', left: '#valA', right: '0', data_type: 'Int' } }, { compare: { operator: '<=', left: '#valB', right: '100', data_type: 'Int' } }, { coil: '#tmpCmpOk' }] },
            { steps: [{ contact: '#enCmd' }, { sr: { operand: '#statLatch', r1: '#rstCmd' } }, { coil: '#latchOut' }] },
            { steps: [{ contact: '#enCmd' }, { move: { in: '#mathOut', out: '#ioCount' } }] },
          ],
        },
      ],
    };

    const idbShowcaseScl = [
      'DATA_BLOCK "IDB_DecodeShowcase"',
      "{ S7_Optimized_Access := 'TRUE' }",
      'VERSION : 0.1',
      'NON_RETAIN',
      '"FB_DecodeShowcase_LAD"',
      'BEGIN',
      'END_DATA_BLOCK',
      '',
    ].join('\r\n');

    const mainOb1Spec = {
      name: 'Main',
      kind: 'OB',
      dialect: 'v20',
      title: 'OB1 主循环：FB/FC 调用解码验证',
      interface: { temp: { tmpRun: 'Bool' } },
      networks: [
        {
          title: 'Network 1: 调用 FB_DecodeShowcase_LAD 实例',
          rungs: [
            {
              steps: [
                { contact: '"DB_ShowcaseIO".bEn' },
                {
                  call: {
                    instance: '"IDB_DecodeShowcase"',
                    inputs: {
                      enCmd: '"DB_ShowcaseIO".bEn',
                      pulseIn: '"DB_ShowcaseIO".bPulse',
                      downCmd: '"DB_ShowcaseIO".bDown',
                      rstCmd: '"DB_ShowcaseIO".bRst',
                      ldCmd: '"DB_ShowcaseIO".bLd',
                      rawVal: '"DB_ShowcaseIO".iRaw',
                      valA: '"DB_ShowcaseIO".iValA',
                      valB: '"DB_ShowcaseIO".iValB',
                      delayTime: '"DB_ShowcaseIO".tDelay',
                    },
                    inouts: { ioCount: '"DB_ShowcaseIO".iCountIO' },
                    outputs: {
                      tonDone: '"DB_ShowcaseIO".bTonQ',
                      tonrDone: '"DB_ShowcaseIO".bTonrQ',
                      ctuDone: '"DB_ShowcaseIO".bCtuQ',
                      ctdDone: '"DB_ShowcaseIO".bCtdQ',
                      ctudUp: '"DB_ShowcaseIO".bCtudQu',
                      ctudDown: '"DB_ShowcaseIO".bCtudQd',
                      cntCtu: '"DB_ShowcaseIO".iCntCtu',
                      cntCtd: '"DB_ShowcaseIO".iCntCtd',
                      cntCtud: '"DB_ShowcaseIO".iCntCtud',
                      scaledOut: '"DB_ShowcaseIO".rScaled',
                      mathOut: '"DB_ShowcaseIO".iMath',
                      latchOut: '"DB_ShowcaseIO".bLatch',
                    },
                  },
                },
              ],
            },
          ],
        },
        {
          title: 'Network 2: 调用 FC_HelperCalc 算术函数',
          rungs: [
            {
              steps: [
                { contact: '"DB_ShowcaseIO".bEn' },
                {
                  call: {
                    block: 'FC_HelperCalc',
                    inputs: { inA: '"DB_ShowcaseIO".iValA', inB: '"DB_ShowcaseIO".iValB' },
                    outputs: { outSum: '"DB_ShowcaseIO".iHelperOut' },
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    await gwCall(gw, 'd_write_block', { block: 'DB_ShowcaseIO', format: 'scl', plc: 'PLC_1', content: dbGlobalScl, confirm: true }, 90000);
    await gwCall(gw, 'd_write_block', { block: 'FC_HelperCalc', format: 'scl', plc: 'PLC_1', content: fcHelperScl, confirm: true }, 90000);
    await gwCall(gw, 'd_write_block', { block: 'FB_DecodeShowcase_LAD', format: 'lad-spec', plc: 'PLC_1', content: JSON.stringify(fbShowcaseSpec), confirm: true }, 120000);
    await gwCall(gw, 'd_compile', { plc: 'PLC_1' }, 120000);
    await gwCall(gw, 'd_write_block', { block: 'IDB_DecodeShowcase', format: 'scl', plc: 'PLC_1', content: idbShowcaseScl, confirm: true }, 90000);
    await gwCall(gw, 'd_write_block', { block: 'Main', format: 'lad-spec', plc: 'PLC_1', content: JSON.stringify(mainOb1Spec), confirm: true }, 120000);

    const cmp = await gwCall(gw, 'd_compile', { plc: 'PLC_1' }, 120000);
    const errCnt = Number(cmp.errorCount ?? cmp.ErrorCount ?? -1);
    const warnCnt = Number(cmp.warningCount ?? cmp.WarningCount ?? -1);
    report.compile = { errors: errCnt, warnings: warnCnt };
    assert.strictEqual(errCnt, 0, `Expected 0 compile errors, got ${errCnt}: ${JSON.stringify(cmp)}`);
    assert.strictEqual(warnCnt, 0, `Expected 0 compile warnings, got ${warnCnt}: ${JSON.stringify(cmp)}`);
    console.log(`[PASS] TIA V20 Compile: ${errCnt}E / ${warnCnt}W`);

    for (const blk of ['DB_ShowcaseIO', 'FC_HelperCalc', 'FB_DecodeShowcase_LAD', 'Main']) {
      const rd = await gwCall(gw, 'd_read_block', { block: blk, format: 'xml', plc: 'PLC_1' }, 60000);
      const xml = readXmlFromReadBlockRes(rd);
      const outPath = path.join(exportDir, `${blk}.xml`);
      fs.writeFileSync(outPath, xml, 'utf8');
      report.exportedBlocks.push(blk);
    }

    const decFb = await gwCall(gw, 'd_analyze', {
      action: 'decode_xml',
      file_path: path.join(exportDir, 'FB_DecodeShowcase_LAD.xml'),
    }, 30000);
    assert.strictEqual(decFb.ok, true);
    assert.strictEqual(decFb.unfoldedParts.length, 0, `FB unfoldedParts must be 0, got: ${JSON.stringify(decFb.unfoldedParts)}`);
    for (const expectedTok of [
      '#tonDelay(',
      '#tonrHold(',
      '#ctuInst(',
      '#ctdInst(',
      '#ctudInst(',
      'NORM_X(',
      'SCALE_X(',
      'CONVERT(',
      'R_EDGE(',
      '(#valA + #valB)',
      '(#tmpAdd - 1)',
      '(#tmpSub * 2)',
      '(#tmpMul / 2)',
      '#valA >= 0',
      '#valB <= 100',
      'SR UId=',
      'Move UId=',
      '#ioCount := #mathOut',
    ]) {
      assert(decFb.pseudoScl.includes(expectedTok), `FB_DecodeShowcase_LAD pseudoScl missing "${expectedTok}"\n${decFb.pseudoScl}`);
    }
    report.decodedChecks.FB_DecodeShowcase_LAD = {
      networkCount: decFb.networkCount,
      unfoldedParts: decFb.unfoldedParts.length,
      pseudoScl: decFb.pseudoScl,
    };
    console.log(`[PASS] decode_xml(FB_DecodeShowcase_LAD.xml): 0 unfoldedParts, ${decFb.networkCount} networks decoded`);

    const decMain = await gwCall(gw, 'd_analyze', {
      action: 'decode_xml',
      file_path: path.join(exportDir, 'Main.xml'),
    }, 30000);
    assert.strictEqual(decMain.ok, true);
    assert.strictEqual(decMain.unfoldedParts.length, 0, `Main unfoldedParts must be 0, got: ${JSON.stringify(decMain.unfoldedParts)}`);
    for (const expectedTok of [
      '"IDB_DecodeShowcase"(',
      'enCmd := "DB_ShowcaseIO".bEn',
      'ioCount := "DB_ShowcaseIO".iCountIO',
      'scaledOut => "DB_ShowcaseIO".rScaled',
      'Call FB "FB_DecodeShowcase_LAD"',
      '"FC_HelperCalc"(',
      'inA := "DB_ShowcaseIO".iValA',
      'outSum => "DB_ShowcaseIO".iHelperOut',
      'Call FC "FC_HelperCalc"',
    ]) {
      assert(decMain.pseudoScl.includes(expectedTok), `Main pseudoScl missing "${expectedTok}"\n${decMain.pseudoScl}`);
    }
    report.decodedChecks.Main = {
      networkCount: decMain.networkCount,
      unfoldedParts: decMain.unfoldedParts.length,
      calls: decMain.calls,
      pseudoScl: decMain.pseudoScl,
    };
    console.log(`[PASS] decode_xml(Main.xml): 0 unfoldedParts, FB+FC calls reconstructed`);

    const rtAudit = await gwCall(gw, 'd_analyze', {
      action: 'redteam_audit',
      dir: exportDir,
    }, 30000);
    assert.strictEqual(rtAudit.ok, true);
    assert.strictEqual(rtAudit.overview.blockCount, 4);
    assert(rtAudit.callGraph.Main.calls.includes('FB_DecodeShowcase_LAD'));
    assert(rtAudit.callGraph.Main.calls.includes('FC_HelperCalc'));
    assert(typeof rtAudit.summaryMarkdown === 'string' && rtAudit.summaryMarkdown.includes('存量 PLC 工程离线红队体检报告'));
    report.redteamAudit = {
      riskLevel: rtAudit.riskLevel,
      overview: rtAudit.overview,
      callGraph: rtAudit.callGraph,
      findingsCount: rtAudit.findings.length,
      summaryMarkdown: rtAudit.summaryMarkdown,
    };
    console.log(`[PASS] redteam_audit: risk=${rtAudit.riskLevel}, blocks=${rtAudit.overview.blockCount}, callGraph verified`);

    report.ok = true;
    console.log('\nREAL TIA V20 XML DECODE & REDTEAM AUDIT VERIFICATION: ALL PASS');
  } finally {
    if (tiaConnected) {
      await bCall(gw, 'CloseProject', { closeForeignProject: false }, 25000).catch(() => {});
      await bCall(gw, 'Disconnect', {}, 25000).catch(() => {});
    }
    await gw.close(4000).catch(() => {});

    const jsonReportPath = path.join(REPO_ROOT, 'benchmarks', 'logs', 'v20_xml_decode_report.json');
    const mdReportPath = path.join(REPO_ROOT, 'benchmarks', 'logs', 'v20_xml_decode_report.md');
    fs.mkdirSync(path.dirname(jsonReportPath), { recursive: true });
    fs.writeFileSync(jsonReportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    if (report.ok) {
      const md = [
        '# 真机 TIA Portal V20 XML 逆向解码与红队体检实测报告',
        '',
        `- **实测时间**: ${report.timestamp}`,
        `- **编译结果**: **${report.compile.errors}E / ${report.compile.warnings}W**`,
        `- **导出块**: ${report.exportedBlocks.join('、')}`,
        `- **FB_DecodeShowcase_LAD 解码**: ${report.decodedChecks.FB_DecodeShowcase_LAD.networkCount} 段，\`unfoldedParts=${report.decodedChecks.FB_DecodeShowcase_LAD.unfoldedParts}\``,
        `- **Main (OB1) 解码**: ${report.decodedChecks.Main.networkCount} 段，\`unfoldedParts=${report.decodedChecks.Main.unfoldedParts}\`（含 FB/FC Call 实参绑定）`,
        '',
        '## 解码伪 SCL 实测输出（FB_DecodeShowcase_LAD）',
        '',
        '```scl',
        report.decodedChecks.FB_DecodeShowcase_LAD.pseudoScl,
        '```',
        '',
        '## 解码伪 SCL 实测输出（Main）',
        '',
        '```scl',
        report.decodedChecks.Main.pseudoScl,
        '```',
        '',
        report.redteamAudit.summaryMarkdown,
      ].join('\n');
      fs.writeFileSync(mdReportPath, md, 'utf8');
    }

    try { fs.rmSync(runRoot, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
