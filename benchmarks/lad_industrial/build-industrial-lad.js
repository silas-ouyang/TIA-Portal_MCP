#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const { renderLadBlock, validateS7dclSource } = require(
  path.resolve(__dirname, '..', '..', 'delivery', 'TIA-MCP-Gateway-D-v1.4.3', 'gateway', 'lib', 'lad_builder.js')
);

const OUT_DIR = __dirname;

function writeUtf8Bom(filePath, content) {
  const clean = String(content || '').replace(/^\uFEFF/, '');
  fs.writeFileSync(filePath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(clean, 'utf8')]));
}

function buildLiquidMixer() {
  const spec = {
    name: 'FB_LiquidMixer_LAD',
    kind: 'FB',
    interface: {
      input: {
        autoMode: 'Bool',
        startCmd: 'Bool',
        stopCmd: 'Bool',
        pauseCmd: 'Bool',
        eStopNC: 'Bool',
        faultReset: 'Bool',
        mixerOverloadNC: 'Bool',
        levelLow: 'Bool',
        levelMed: 'Bool',
        levelHigh: 'Bool',
        tempActual: 'Real',
        tempSetpoint: 'Real',
        tempHighLimit: 'Real',
        mixTime: 'Time',
        drainDelay: 'Time',
        fillTimeout: 'Time',
        batchTarget: 'Int',
        clearCount: 'Bool',
        manValveA: 'Bool',
        manValveB: 'Bool',
        manDrain: 'Bool',
        manMixer: 'Bool',
      },
      output: {
        valveA: 'Bool',
        valveB: 'Bool',
        drainValve: 'Bool',
        mixerMotor: 'Bool',
        heaterOn: 'Bool',
        running: 'Bool',
        paused: 'Bool',
        faultActive: 'Bool',
        faultCode: 'Int',
        stepNo: 'Int',
        batchCount: 'Int',
        batchFull: 'Bool',
      },
      static: {
        statStep: { type: 'Int', default: '0' },
        statFault: { type: 'Bool', default: 'FALSE' },
        statFaultCode: { type: 'Int', default: '0' },
        statStopReq: { type: 'Bool', default: 'FALSE' },
        statStartEdge: { type: 'Bool', default: 'FALSE' },
        statBatchCount: { type: 'Int', default: '0' },
        tonrMix: 'TONR_TIME',
        tonFillTimeout: 'TON_TIME',
        tonPostDrain: 'TON_TIME',
      },
    },
    networks: [
      // N1: 故障锁存与故障码记录（1=急停, 2=搅拌过载, 3=超温, 4=进料超时）
      {
        rungs: [
          {
            steps: [{ nc_contact: '#eStopNC' }, { wire: 'w1' }, { set_coil: '#statFault' }],
          },
          { start: 'w1', end: null, steps: [{ move: { in: '1', out: '#statFaultCode' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [{ nc_contact: '#mixerOverloadNC' }, { wire: 'w2' }, { set_coil: '#statFault' }],
          },
          { start: 'w2', end: null, steps: [{ move: { in: '2', out: '#statFaultCode' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { compare: { operator: '>=', left: '#tempActual', right: '#tempHighLimit', data_type: 'Real' } },
              { wire: 'w3' },
              { set_coil: '#statFault' },
            ],
          },
          { start: 'w3', end: null, steps: [{ move: { in: '3', out: '#statFaultCode' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [{ contact: '#tonFillTimeout.Q' }, { wire: 'w4' }, { set_coil: '#statFault' }],
          },
          { start: 'w4', end: null, steps: [{ move: { in: '4', out: '#statFaultCode' } }] },
        ],
      },
      // N2: 安全故障复位
      {
        rungs: [
          {
            steps: [
              { contact: '#faultReset' },
              { contact: '#eStopNC' },
              { contact: '#mixerOverloadNC' },
              { compare: { operator: '<', left: '#tempActual', right: '#tempHighLimit', data_type: 'Real' } },
              { nc_contact: '#startCmd' },
              { wire: 'w1' },
              { reset_coil: '#statFault' },
            ],
          },
          { start: 'w1', end: null, steps: [{ move: { in: '0', out: '#statFaultCode' } }] },
        ],
      },
      // N3: 手动或故障时顺控步归零并清停止请求
      {
        rungs: [
          {
            steps: [{ nc_contact: '#autoMode' }, { wire: 'w1' }, { move: { in: '0', out: '#statStep' } }],
          },
          { start: 'powerrail', end: 'w1', steps: [{ contact: '#statFault' }] },
          { start: 'w1', end: null, steps: [{ reset_coil: '#statStopReq' }] },
        ],
      },
      // N4: 自动运行中周期末停机请求锁存
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { compare: { operator: '>', left: '#statStep', right: '0', data_type: 'Int' } },
              { contact: '#stopCmd' },
              { set_coil: '#statStopReq' },
            ],
          },
        ],
      },
      // N5: 逆序顺控步转移（Step 45 -> 0/10）
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '45', data_type: 'Int' } },
              { contact: '#tonPostDrain.Q' },
              { wire: 'wDone45' },
              { contact: '#statStopReq' },
              { wire: 'wStop' },
              { move: { in: '0', out: '#statStep' } },
            ],
          },
          {
            start: 'wDone45',
            end: 'wStop',
            steps: [
              { compare: { operator: '>', left: '#batchTarget', right: '0', data_type: 'Int' } },
              { compare: { operator: '>=', left: '#statBatchCount', right: '#batchTarget', data_type: 'Int' } },
            ],
          },
          { start: 'wStop', end: null, steps: [{ reset_coil: '#statStopReq' }] },
          {
            start: 'wDone45',
            end: null,
            steps: [
              { nc_contact: '#statStopReq' },
              { compare: { operator: '<', left: '#statBatchCount', right: '#batchTarget', data_type: 'Int' } },
              { move: { in: '10', out: '#statStep' } },
            ],
          },
          {
            start: 'wDone45',
            end: null,
            steps: [
              { nc_contact: '#statStopReq' },
              { compare: { operator: '<=', left: '#batchTarget', right: '0', data_type: 'Int' } },
              { move: { in: '10', out: '#statStep' } },
            ],
          },
        ],
      },
      // N6: Step 40 (排料完成 -> 计批次并进入 Step 45 滴净延时)
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '40', data_type: 'Int' } },
              { nc_contact: '#levelLow' },
              { wire: 'w40' },
              { add: { data_type: 'Int', in1: '#statBatchCount', in2: '1', out: '#statBatchCount' } },
            ],
          },
          { start: 'w40', end: null, steps: [{ move: { in: '45', out: '#statStep' } }] },
        ],
      },
      // N7: Step 30 (搅拌计时到 -> Step 40), Step 20 (高位到 -> Step 30), Step 10 (中位到 -> Step 20), Step 0 (启动 -> Step 10)
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '30', data_type: 'Int' } },
              { contact: '#tonrMix.Q' },
              { move: { in: '40', out: '#statStep' } },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '20', data_type: 'Int' } },
              { contact: '#levelHigh' },
              { move: { in: '30', out: '#statStep' } },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '10', data_type: 'Int' } },
              { contact: '#levelMed' },
              { move: { in: '20', out: '#statStep' } },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '0', data_type: 'Int' } },
              { nc_contact: '#stopCmd' },
              { contact: '#startCmd' },
              { p_box: '#statStartEdge' },
              { wire: 'wStart' },
              { move: { in: '10', out: '#statStep' } },
            ],
          },
          { start: 'wStart', end: null, steps: [{ reset_coil: '#statStopReq' }] },
        ],
      },
      // N8: TONR 断点续行搅拌定时器 + TON 进料超时 + TON 排空滴净延时
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '30', data_type: 'Int' } },
              { tonr: { instance: '#tonrMix', r: '#statStep <> 30', pt: '#mixTime' } },
            ],
          },
        ],
      },
      // wait: LAD R 参数只能是单变量/符号，不能写表达式 '#statStep <> 30'！改用 tempMixReset 变量！
    ],
  };
  return spec;
}

// Wait: let's write clean temp booleans for timer resets so every atom is a pure #var!
function buildLiquidMixerClean() {
  const spec = {
    name: 'FB_LiquidMixer_LAD',
    kind: 'FB',
    interface: {
      input: {
        autoMode: 'Bool',
        startCmd: 'Bool',
        stopCmd: 'Bool',
        pauseCmd: 'Bool',
        eStopNC: 'Bool',
        faultReset: 'Bool',
        mixerOverloadNC: 'Bool',
        levelLow: 'Bool',
        levelMed: 'Bool',
        levelHigh: 'Bool',
        tempActual: 'Real',
        tempSetpoint: 'Real',
        tempHighLimit: 'Real',
        mixTime: 'Time',
        drainDelay: 'Time',
        fillTimeout: 'Time',
        batchTarget: 'Int',
        clearCount: 'Bool',
        manValveA: 'Bool',
        manValveB: 'Bool',
        manDrain: 'Bool',
        manMixer: 'Bool',
      },
      output: {
        valveA: 'Bool',
        valveB: 'Bool',
        drainValve: 'Bool',
        mixerMotor: 'Bool',
        heaterOn: 'Bool',
        running: 'Bool',
        paused: 'Bool',
        faultActive: 'Bool',
        faultCode: 'Int',
        stepNo: 'Int',
        batchCount: 'Int',
        batchFull: 'Bool',
      },
      static: {
        statStep: { type: 'Int', default: '0' },
        statFault: { type: 'Bool', default: 'FALSE' },
        statFaultCode: { type: 'Int', default: '0' },
        statStopReq: { type: 'Bool', default: 'FALSE' },
        statStartEdge: { type: 'Bool', default: 'FALSE' },
        statBatchCount: { type: 'Int', default: '0' },
        tonrMix: 'TONR_TIME',
        tonFillTimeout: 'TON_TIME',
        tonPostDrain: 'TON_TIME',
      },
      temp: {
        tempMixRst: 'Bool',
      },
    },
    networks: [
      // N1: 故障锁存与故障码（1=急停, 2=过载, 3=超温, 4=进料超时）
      {
        rungs: [
          { steps: [{ nc_contact: '#eStopNC' }, { wire: 'w1' }, { set_coil: '#statFault' }] },
          { start: 'w1', end: null, steps: [{ move: { in: '1', out: '#statFaultCode' } }] },
          { start: 'powerrail', end: null, steps: [{ nc_contact: '#mixerOverloadNC' }, { wire: 'w2' }, { set_coil: '#statFault' }] },
          { start: 'w2', end: null, steps: [{ move: { in: '2', out: '#statFaultCode' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { compare: { operator: '>=', left: '#tempActual', right: '#tempHighLimit', data_type: 'Real' } },
              { wire: 'w3' },
              { set_coil: '#statFault' },
            ],
          },
          { start: 'w3', end: null, steps: [{ move: { in: '3', out: '#statFaultCode' } }] },
          { start: 'powerrail', end: null, steps: [{ contact: '#tonFillTimeout.Q' }, { wire: 'w4' }, { set_coil: '#statFault' }] },
          { start: 'w4', end: null, steps: [{ move: { in: '4', out: '#statFaultCode' } }] },
        ],
      },
      // N2: 故障复位（安全回路正常且未按启动时）
      {
        rungs: [
          {
            steps: [
              { contact: '#faultReset' },
              { contact: '#eStopNC' },
              { contact: '#mixerOverloadNC' },
              { compare: { operator: '<', left: '#tempActual', right: '#tempHighLimit', data_type: 'Real' } },
              { nc_contact: '#startCmd' },
              { wire: 'w1' },
              { reset_coil: '#statFault' },
            ],
          },
          { start: 'w1', end: null, steps: [{ move: { in: '0', out: '#statFaultCode' } }] },
        ],
      },
      // N3: 非自动或故障时步序复位
      {
        rungs: [
          { steps: [{ nc_contact: '#autoMode' }, { wire: 'w1' }, { move: { in: '0', out: '#statStep' } }] },
          { start: 'powerrail', end: 'w1', steps: [{ contact: '#statFault' }] },
          { start: 'w1', end: null, steps: [{ reset_coil: '#statStopReq' }] },
        ],
      },
      // N4: 停止请求锁存（不直接打断当前工艺步）
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { compare: { operator: '>', left: '#statStep', right: '0', data_type: 'Int' } },
              { contact: '#stopCmd' },
              { set_coil: '#statStopReq' },
            ],
          },
        ],
      },
      // N5: 逆序转移 Step 45 -> 0 或 10
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '45', data_type: 'Int' } },
              { contact: '#tonPostDrain.Q' },
              { wire: 'wDone45' },
              { contact: '#statStopReq' },
              { wire: 'wStop' },
              { move: { in: '0', out: '#statStep' } },
            ],
          },
          {
            start: 'wDone45',
            end: 'wStop',
            steps: [
              { compare: { operator: '>', left: '#batchTarget', right: '0', data_type: 'Int' } },
              { compare: { operator: '>=', left: '#statBatchCount', right: '#batchTarget', data_type: 'Int' } },
            ],
          },
          { start: 'wStop', end: null, steps: [{ reset_coil: '#statStopReq' }] },
          {
            start: 'wDone45',
            end: null,
            steps: [
              { nc_contact: '#statStopReq' },
              { compare: { operator: '<', left: '#statBatchCount', right: '#batchTarget', data_type: 'Int' } },
              { move: { in: '10', out: '#statStep' } },
            ],
          },
          {
            start: 'wDone45',
            end: null,
            steps: [
              { nc_contact: '#statStopReq' },
              { compare: { operator: '<=', left: '#batchTarget', right: '0', data_type: 'Int' } },
              { move: { in: '10', out: '#statStep' } },
            ],
          },
        ],
      },
      // N6: 逆序转移 Step 40 -> 45（计数+1）
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '40', data_type: 'Int' } },
              { nc_contact: '#levelLow' },
              { wire: 'w40' },
              { add: { data_type: 'Int', in1: '#statBatchCount', in2: '1', out: '#statBatchCount' } },
            ],
          },
          { start: 'w40', end: null, steps: [{ move: { in: '45', out: '#statStep' } }] },
        ],
      },
      // N7: 逆序转移 Step 30->40, 20->30, 10->20, 0->10
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '30', data_type: 'Int' } },
              { contact: '#tonrMix.Q' },
              { move: { in: '40', out: '#statStep' } },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '20', data_type: 'Int' } },
              { contact: '#levelHigh' },
              { move: { in: '30', out: '#statStep' } },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '10', data_type: 'Int' } },
              { contact: '#levelMed' },
              { move: { in: '20', out: '#statStep' } },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '0', data_type: 'Int' } },
              { nc_contact: '#stopCmd' },
              { contact: '#startCmd' },
              { p_box: '#statStartEdge' },
              { wire: 'wStart' },
              { move: { in: '10', out: '#statStep' } },
            ],
          },
          { start: 'wStart', end: null, steps: [{ reset_coil: '#statStopReq' }] },
        ],
      },
      // N8: 搅拌保持定时器 TONR（Step 30 以外或故障时复位，暂停时保持）
      {
        rungs: [
          {
            steps: [
              { compare: { operator: '<>', left: '#statStep', right: '30', data_type: 'Int' } },
              { wire: 'wRst' },
              { coil: '#tempMixRst' },
            ],
          },
          { start: 'powerrail', end: 'wRst', steps: [{ contact: '#statFault' }] },
          { start: 'powerrail', end: 'wRst', steps: [{ nc_contact: '#autoMode' }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '30', data_type: 'Int' } },
              { tonr: { instance: '#tonrMix', r: '#tempMixRst', pt: '#mixTime' } },
            ],
          },
        ],
      },
      // N9: 进料超时定时器 & 排空滴净延时定时器
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '10', data_type: 'Int' } },
              { wire: 'wFill' },
              { ton: { instance: '#tonFillTimeout', pt: '#fillTimeout' } },
            ],
          },
          {
            start: 'powerrail',
            end: 'wFill',
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '20', data_type: 'Int' } },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '45', data_type: 'Int' } },
              { ton: { instance: '#tonPostDrain', pt: '#drainDelay' } },
            ],
          },
        ],
      },
      // N10: 批次计数清零与满批信号
      {
        rungs: [
          { steps: [{ contact: '#clearCount' }, { move: { in: '0', out: '#statBatchCount' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { compare: { operator: '>', left: '#batchTarget', right: '0', data_type: 'Int' } },
              { compare: { operator: '>=', left: '#statBatchCount', right: '#batchTarget', data_type: 'Int' } },
              { coil: '#batchFull' },
            ],
          },
        ],
      },
      // N11: 执行机构输出（valveA, valveB, drainValve, mixerMotor, heaterOn）
      {
        rungs: [
          {
            steps: [
              { contact: '#eStopNC' },
              { nc_contact: '#statFault' },
              { wire: 'wSafe' },
              { contact: '#autoMode' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '10', data_type: 'Int' } },
              { wire: 'wVa' },
              { coil: '#valveA' },
            ],
          },
          { start: 'wSafe', end: 'wVa', steps: [{ nc_contact: '#autoMode' }, { contact: '#manValveA' }, { nc_contact: '#levelHigh' }] },
          {
            start: 'wSafe',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '20', data_type: 'Int' } },
              { wire: 'wVb' },
              { coil: '#valveB' },
            ],
          },
          { start: 'wSafe', end: 'wVb', steps: [{ nc_contact: '#autoMode' }, { contact: '#manValveB' }, { nc_contact: '#levelHigh' }] },
          {
            start: 'wSafe',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '40', data_type: 'Int' } },
              { wire: 'wDr' },
              { coil: '#drainValve' },
            ],
          },
          {
            start: 'wSafe',
            end: 'wDr',
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '45', data_type: 'Int' } },
            ],
          },
          { start: 'wSafe', end: 'wDr', steps: [{ nc_contact: '#autoMode' }, { contact: '#manDrain' }] },
          {
            start: 'wSafe',
            end: null,
            steps: [
              { contact: '#mixerOverloadNC' },
              { wire: 'wMixSafe' },
              { contact: '#autoMode' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '30', data_type: 'Int' } },
              { wire: 'wMix' },
              { coil: '#mixerMotor' },
            ],
          },
          { start: 'wMixSafe', end: 'wMix', steps: [{ nc_contact: '#autoMode' }, { contact: '#manMixer' }] },
          {
            start: 'wSafe',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '30', data_type: 'Int' } },
              { contact: '#levelLow' },
              { compare: { operator: '<', left: '#tempActual', right: '#tempSetpoint', data_type: 'Real' } },
              { compare: { operator: '<', left: '#tempActual', right: '#tempHighLimit', data_type: 'Real' } },
              { coil: '#heaterOn' },
            ],
          },
        ],
      },
      // N12: 状态与数值输出映射
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { compare: { operator: '>', left: '#statStep', right: '0', data_type: 'Int' } },
              { wire: 'wAct' },
              { nc_contact: '#pauseCmd' },
              { coil: '#running' },
            ],
          },
          { start: 'wAct', end: null, steps: [{ contact: '#pauseCmd' }, { coil: '#paused' }] },
          { start: 'powerrail', end: null, steps: [{ contact: '#statFault' }, { coil: '#faultActive' }] },
          { start: 'powerrail', end: null, steps: [{ move: { in: '#statFaultCode', out: '#faultCode' } }] },
          { start: 'powerrail', end: null, steps: [{ move: { in: '#statStep', out: '#stepNo' } }] },
          { start: 'powerrail', end: null, steps: [{ move: { in: '#statBatchCount', out: '#batchCount' } }] },
        ],
      },
    ],
  };

  const baseIn = {
    autoMode: true,
    startCmd: false,
    stopCmd: false,
    pauseCmd: false,
    eStopNC: true,
    faultReset: false,
    mixerOverloadNC: true,
    levelLow: false,
    levelMed: false,
    levelHigh: false,
    tempActual: 25.0,
    tempSetpoint: 60.0,
    tempHighLimit: 85.0,
    mixTime: 'T#400ms',
    drainDelay: 'T#200ms',
    fillTimeout: 'T#800ms',
    batchTarget: 2,
    clearCount: false,
    manValveA: false,
    manValveB: false,
    manDrain: false,
    manMixer: false,
  };

  const vectors = {
    blockId: 'IND01',
    blockName: 'FB_LiquidMixer_LAD',
    initialState: { inputs: { ...baseIn } },
    testCases: [
      {
        caseId: 'TC01_FULL_AUTO_BATCH_SEQUENCE',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn }, expectedOutputs: { stepNo: 0, running: false, valveA: false, faultActive: false } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10, running: true, valveA: true, valveB: false } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: true, levelMed: true }, expectedOutputs: { stepNo: 20, valveA: false, valveB: true } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: true, levelMed: true, levelHigh: true }, expectedOutputs: { stepNo: 30, valveB: false, mixerMotor: true, heaterOn: true } },
          { step: 5, scanCycleOrDuration: '500ms', inputs: { ...baseIn, levelLow: true, levelMed: true, levelHigh: true, tempActual: 65.0 }, expectedOutputs: { stepNo: 40, mixerMotor: false, heaterOn: false, drainValve: true } },
          { step: 6, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: false }, expectedOutputs: { stepNo: 45, drainValve: true, batchCount: 1, batchFull: false } },
          { step: 7, scanCycleOrDuration: '260ms', inputs: { ...baseIn, levelLow: false }, expectedOutputs: { stepNo: 10, valveA: true, batchCount: 1 } },
        ],
      },
      {
        caseId: 'TC02_BREAKPOINT_PAUSE_RESUME_TONR',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10 } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: true, levelMed: true }, expectedOutputs: { stepNo: 20 } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: true, levelMed: true, levelHigh: true }, expectedOutputs: { stepNo: 30, mixerMotor: true } },
          { step: 4, scanCycleOrDuration: '220ms', inputs: { ...baseIn, levelLow: true, levelMed: true, levelHigh: true }, expectedOutputs: { stepNo: 30, mixerMotor: true } },
          { step: 5, scanCycleOrDuration: '250ms', inputs: { ...baseIn, pauseCmd: true, levelLow: true, levelMed: true, levelHigh: true }, expectedOutputs: { stepNo: 30, paused: true, running: false, mixerMotor: false, heaterOn: false } },
          { step: 6, scanCycleOrDuration: '260ms', inputs: { ...baseIn, pauseCmd: false, levelLow: true, levelMed: true, levelHigh: true }, expectedOutputs: { stepNo: 40, paused: false, drainValve: true } },
        ],
      },
      {
        caseId: 'TC03_CYCLE_END_STOP_REQUEST',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10 } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, stopCmd: true }, expectedOutputs: { stepNo: 10, valveA: true } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: true, levelMed: true }, expectedOutputs: { stepNo: 20 } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: true, levelMed: true, levelHigh: true }, expectedOutputs: { stepNo: 30 } },
          { step: 5, scanCycleOrDuration: '500ms', inputs: { ...baseIn, levelLow: true, levelMed: true, levelHigh: true }, expectedOutputs: { stepNo: 40 } },
          { step: 6, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: false }, expectedOutputs: { stepNo: 45, batchCount: 1 } },
          { step: 7, scanCycleOrDuration: '260ms', inputs: { ...baseIn, levelLow: false }, expectedOutputs: { stepNo: 0, running: false, drainValve: false } },
        ],
      },
      {
        caseId: 'TC04_ESTOP_AND_OVERLOAD_RESET',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10, valveA: true } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, eStopNC: false }, expectedOutputs: { stepNo: 0, faultActive: true, faultCode: 1, valveA: false } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, eStopNC: true, faultReset: true }, expectedOutputs: { faultActive: false, faultCode: 0, stepNo: 0 } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, mixerOverloadNC: false }, expectedOutputs: { faultActive: true, faultCode: 2, mixerMotor: false } },
          { step: 5, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, mixerOverloadNC: true, faultReset: true }, expectedOutputs: { faultActive: false, faultCode: 0 } },
        ],
      },
      {
        caseId: 'TC05_DRY_HEAT_AND_OVERTEMP_INTERLOCK',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10 } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: true, levelMed: true }, expectedOutputs: { stepNo: 20 } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: false, levelMed: true, levelHigh: true }, expectedOutputs: { stepNo: 30, heaterOn: false, mixerMotor: true } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, levelLow: true, levelMed: true, levelHigh: true, tempActual: 88.0 }, expectedOutputs: { faultActive: true, faultCode: 3, heaterOn: false, mixerMotor: false, stepNo: 0 } },
        ],
      },
      {
        caseId: 'TC06_FILL_TIMEOUT_FAULT',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10, valveA: true } },
          { step: 2, scanCycleOrDuration: '900ms', inputs: { ...baseIn }, expectedOutputs: { faultActive: true, faultCode: 4, valveA: false, stepNo: 0 } },
        ],
      },
      {
        caseId: 'TC07_MANUAL_MODE_OVERFLOW_INTERLOCK',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, autoMode: false, manValveA: true, manMixer: true }, expectedOutputs: { valveA: true, mixerMotor: true, heaterOn: false } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, autoMode: false, manValveA: true, levelHigh: true }, expectedOutputs: { valveA: false } },
        ],
      },
    ],
  };

  return { spec, vectors };
}

function buildMultiStationSort() {
  const spec = {
    name: 'FB_MultiStationSort_LAD',
    kind: 'FB',
    interface: {
      input: {
        autoMode: 'Bool',
        startCmd: 'Bool',
        stopCmd: 'Bool',
        pauseCmd: 'Bool',
        eStopNC: 'Bool',
        faultReset: 'Bool',
        airPressureOk: 'Bool',
        conveyorOverloadNC: 'Bool',
        entrySensor: 'Bool',
        heightHighSensor: 'Bool',
        stationASensor: 'Bool',
        stationBSensor: 'Bool',
        pushAExtLim: 'Bool',
        pushARetLim: 'Bool',
        pushBExtLim: 'Bool',
        pushBRetLim: 'Bool',
        pushTimeout: 'Time',
        batchTarget: 'Int',
        clearCount: 'Bool',
        manConveyor: 'Bool',
        manPushA: 'Bool',
        manPushB: 'Bool',
      },
      output: {
        conveyorRun: 'Bool',
        pushACmd: 'Bool',
        pushBCmd: 'Bool',
        running: 'Bool',
        paused: 'Bool',
        faultActive: 'Bool',
        faultCode: 'Int',
        stepNo: 'Int',
        countA: 'Int',
        countB: 'Int',
        batchFull: 'Bool',
      },
      static: {
        statStep: { type: 'Int', default: '0' },
        statFault: { type: 'Bool', default: 'FALSE' },
        statFaultCode: { type: 'Int', default: '0' },
        statStopReq: { type: 'Bool', default: 'FALSE' },
        statStartEdge: { type: 'Bool', default: 'FALSE' },
        statEdgeA: { type: 'Bool', default: 'FALSE' },
        statEdgeB: { type: 'Bool', default: 'FALSE' },
        statCountA: { type: 'Int', default: '0' },
        statCountB: { type: 'Int', default: '0' },
        tonPushTimeout: 'TON_TIME',
      },
      temp: {
        tempTotal: 'Int',
        tempDoneCycle: 'Bool',
      },
    },
    networks: [
      // N1: 故障锁存（1=急停, 2=气压不足, 3=传送带过载, 4=气缸双限位冲突, 5=气缸动作超时）
      {
        rungs: [
          { steps: [{ nc_contact: '#eStopNC' }, { wire: 'w1' }, { set_coil: '#statFault' }] },
          { start: 'w1', end: null, steps: [{ move: { in: '1', out: '#statFaultCode' } }] },
          { start: 'powerrail', end: null, steps: [{ nc_contact: '#airPressureOk' }, { wire: 'w2' }, { set_coil: '#statFault' }] },
          { start: 'w2', end: null, steps: [{ move: { in: '2', out: '#statFaultCode' } }] },
          { start: 'powerrail', end: null, steps: [{ nc_contact: '#conveyorOverloadNC' }, { wire: 'w3' }, { set_coil: '#statFault' }] },
          { start: 'w3', end: null, steps: [{ move: { in: '3', out: '#statFaultCode' } }] },
          { start: 'powerrail', end: null, steps: [{ contact: '#pushAExtLim' }, { contact: '#pushARetLim' }, { wire: 'w4' }, { set_coil: '#statFault' }] },
          { start: 'powerrail', end: 'w4', steps: [{ contact: '#pushBExtLim' }, { contact: '#pushBRetLim' }] },
          { start: 'w4', end: null, steps: [{ move: { in: '4', out: '#statFaultCode' } }] },
          { start: 'powerrail', end: null, steps: [{ contact: '#tonPushTimeout.Q' }, { wire: 'w5' }, { set_coil: '#statFault' }] },
          { start: 'w5', end: null, steps: [{ move: { in: '5', out: '#statFaultCode' } }] },
        ],
      },
      // N2: 故障复位
      {
        rungs: [
          {
            steps: [
              { contact: '#faultReset' },
              { contact: '#eStopNC' },
              { contact: '#airPressureOk' },
              { contact: '#conveyorOverloadNC' },
              { nc_contact: '#startCmd' },
              { wire: 'wOk' },
              { reset_coil: '#statFault' },
            ],
          },
          { start: 'wOk', end: null, steps: [{ move: { in: '0', out: '#statFaultCode' } }] },
        ],
      },
      // N3: 手动或故障时归零
      {
        rungs: [
          { steps: [{ nc_contact: '#autoMode' }, { wire: 'w1' }, { move: { in: '0', out: '#statStep' } }] },
          { start: 'powerrail', end: 'w1', steps: [{ contact: '#statFault' }] },
          { start: 'w1', end: null, steps: [{ reset_coil: '#statStopReq' }] },
        ],
      },
      // N4: 周期末停止请求锁存
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { compare: { operator: '>', left: '#statStep', right: '0', data_type: 'Int' } },
              { contact: '#stopCmd' },
              { set_coil: '#statStopReq' },
            ],
          },
        ],
      },
      // N5: 逆序转移 Step 22 (A退回原位 -> 计数并结束本件) & Step 32 (B退回原位 -> 计数并结束本件)
      {
        rungs: [
          { steps: [{ contact: '#autoMode' }, { wire: 'wClrDone' }, { reset_coil: '#tempDoneCycle' }] },
          { start: 'powerrail', end: 'wClrDone', steps: [{ nc_contact: '#autoMode' }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '22', data_type: 'Int' } },
              { contact: '#pushARetLim' },
              { p_box: '#statEdgeA' },
              { wire: 'wA' },
              { add: { data_type: 'Int', in1: '#statCountA', in2: '1', out: '#statCountA' } },
            ],
          },
          { start: 'wA', end: null, steps: [{ set_coil: '#tempDoneCycle' }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '32', data_type: 'Int' } },
              { contact: '#pushBRetLim' },
              { p_box: '#statEdgeB' },
              { wire: 'wB' },
              { add: { data_type: 'Int', in1: '#statCountB', in2: '1', out: '#statCountB' } },
            ],
          },
          { start: 'wB', end: null, steps: [{ set_coil: '#tempDoneCycle' }] },
        ],
      },
      // N6: 计算总计并决定结束本件后回 Idle(0) 还是等下一件(10)
      {
        rungs: [
          { steps: [{ add: { data_type: 'Int', in1: '#statCountA', in2: '#statCountB', out: '#tempTotal' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#tempDoneCycle' },
              { wire: 'wEnd' },
              { contact: '#statStopReq' },
              { wire: 'wStop' },
              { move: { in: '0', out: '#statStep' } },
            ],
          },
          {
            start: 'wEnd',
            end: 'wStop',
            steps: [
              { compare: { operator: '>', left: '#batchTarget', right: '0', data_type: 'Int' } },
              { compare: { operator: '>=', left: '#tempTotal', right: '#batchTarget', data_type: 'Int' } },
            ],
          },
          { start: 'wStop', end: null, steps: [{ reset_coil: '#statStopReq' }] },
          {
            start: 'wEnd',
            end: null,
            steps: [
              { nc_contact: '#statStopReq' },
              { compare: { operator: '<', left: '#tempTotal', right: '#batchTarget', data_type: 'Int' } },
              { move: { in: '10', out: '#statStep' } },
            ],
          },
          {
            start: 'wEnd',
            end: null,
            steps: [
              { nc_contact: '#statStopReq' },
              { compare: { operator: '<=', left: '#batchTarget', right: '0', data_type: 'Int' } },
              { move: { in: '10', out: '#statStep' } },
            ],
          },
        ],
      },
      // N7: 逆序转移 21->22, 20->21, 31->32, 30->31, 10->20/30, 0->10
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { wire: 'wRun' },
              { compare: { operator: '==', left: '#statStep', right: '21', data_type: 'Int' } },
              { contact: '#pushAExtLim' },
              { move: { in: '22', out: '#statStep' } },
            ],
          },
          {
            start: 'wRun',
            end: null,
            steps: [
              { compare: { operator: '==', left: '#statStep', right: '20', data_type: 'Int' } },
              { contact: '#stationASensor' },
              { move: { in: '21', out: '#statStep' } },
            ],
          },
          {
            start: 'wRun',
            end: null,
            steps: [
              { compare: { operator: '==', left: '#statStep', right: '31', data_type: 'Int' } },
              { contact: '#pushBExtLim' },
              { move: { in: '32', out: '#statStep' } },
            ],
          },
          {
            start: 'wRun',
            end: null,
            steps: [
              { compare: { operator: '==', left: '#statStep', right: '30', data_type: 'Int' } },
              { contact: '#stationBSensor' },
              { move: { in: '31', out: '#statStep' } },
            ],
          },
          {
            start: 'wRun',
            end: null,
            steps: [
              { compare: { operator: '==', left: '#statStep', right: '10', data_type: 'Int' } },
              { contact: '#entrySensor' },
              { wire: 'wEnt' },
              { contact: '#heightHighSensor' },
              { move: { in: '20', out: '#statStep' } },
            ],
          },
          { start: 'wEnt', end: null, steps: [{ nc_contact: '#heightHighSensor' }, { move: { in: '30', out: '#statStep' } }] },
          {
            start: 'wRun',
            end: null,
            steps: [
              { compare: { operator: '==', left: '#statStep', right: '0', data_type: 'Int' } },
              { nc_contact: '#stopCmd' },
              { contact: '#startCmd' },
              { p_box: '#statStartEdge' },
              { wire: 'wS0' },
              { move: { in: '10', out: '#statStep' } },
            ],
          },
          { start: 'wS0', end: null, steps: [{ reset_coil: '#statStopReq' }] },
        ],
      },
      // N8: 气缸动作卡阻超时定时器 TON
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { nc_contact: '#pauseCmd' },
              { wire: 'wEnT' },
              { compare: { operator: '==', left: '#statStep', right: '21', data_type: 'Int' } },
              { wire: 'wCyl' },
              { ton: { instance: '#tonPushTimeout', pt: '#pushTimeout' } },
            ],
          },
          { start: 'wEnT', end: 'wCyl', steps: [{ compare: { operator: '==', left: '#statStep', right: '22', data_type: 'Int' } }] },
          { start: 'wEnT', end: 'wCyl', steps: [{ compare: { operator: '==', left: '#statStep', right: '31', data_type: 'Int' } }] },
          { start: 'wEnT', end: 'wCyl', steps: [{ compare: { operator: '==', left: '#statStep', right: '32', data_type: 'Int' } }] },
        ],
      },
      // N9: 计数清零与满批信号
      {
        rungs: [
          { steps: [{ contact: '#clearCount' }, { wire: 'wClr' }, { move: { in: '0', out: '#statCountA' } }] },
          { start: 'wClr', end: null, steps: [{ move: { in: '0', out: '#statCountB' } }] },
          { start: 'powerrail', end: null, steps: [{ add: { data_type: 'Int', in1: '#statCountA', in2: '#statCountB', out: '#tempTotal' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { compare: { operator: '>', left: '#batchTarget', right: '0', data_type: 'Int' } },
              { compare: { operator: '>=', left: '#tempTotal', right: '#batchTarget', data_type: 'Int' } },
              { coil: '#batchFull' },
            ],
          },
        ],
      },
      // N10: 物理输出（输送带、推杆A、推杆B）
      {
        rungs: [
          {
            steps: [
              { contact: '#eStopNC' },
              { nc_contact: '#statFault' },
              { wire: 'wSafe' },
              { contact: '#conveyorOverloadNC' },
              { wire: 'wConvS' },
              { contact: '#autoMode' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '10', data_type: 'Int' } },
              { wire: 'wConv' },
              { coil: '#conveyorRun' },
            ],
          },
          {
            start: 'wConvS',
            end: 'wConv',
            steps: [{ contact: '#autoMode' }, { nc_contact: '#pauseCmd' }, { compare: { operator: '==', left: '#statStep', right: '20', data_type: 'Int' } }],
          },
          {
            start: 'wConvS',
            end: 'wConv',
            steps: [{ contact: '#autoMode' }, { nc_contact: '#pauseCmd' }, { compare: { operator: '==', left: '#statStep', right: '30', data_type: 'Int' } }],
          },
          { start: 'wConvS', end: 'wConv', steps: [{ nc_contact: '#autoMode' }, { contact: '#manConveyor' }] },
          {
            start: 'wSafe',
            end: null,
            steps: [
              { contact: '#airPressureOk' },
              { wire: 'wAir' },
              { contact: '#autoMode' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '21', data_type: 'Int' } },
              { wire: 'wPa' },
              { coil: '#pushACmd' },
            ],
          },
          { start: 'wAir', end: 'wPa', steps: [{ nc_contact: '#autoMode' }, { contact: '#manPushA' }] },
          {
            start: 'wAir',
            end: null,
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#pauseCmd' },
              { compare: { operator: '==', left: '#statStep', right: '31', data_type: 'Int' } },
              { wire: 'wPb' },
              { coil: '#pushBCmd' },
            ],
          },
          { start: 'wAir', end: 'wPb', steps: [{ nc_contact: '#autoMode' }, { contact: '#manPushB' }] },
        ],
      },
      // N11: 状态映射输出
      {
        rungs: [
          {
            steps: [
              { contact: '#autoMode' },
              { nc_contact: '#statFault' },
              { compare: { operator: '>', left: '#statStep', right: '0', data_type: 'Int' } },
              { wire: 'wAct' },
              { nc_contact: '#pauseCmd' },
              { coil: '#running' },
            ],
          },
          { start: 'wAct', end: null, steps: [{ contact: '#pauseCmd' }, { coil: '#paused' }] },
          { start: 'powerrail', end: null, steps: [{ contact: '#statFault' }, { coil: '#faultActive' }] },
          { start: 'powerrail', end: null, steps: [{ move: { in: '#statFaultCode', out: '#faultCode' } }] },
          { start: 'powerrail', end: null, steps: [{ move: { in: '#statStep', out: '#stepNo' } }] },
          { start: 'powerrail', end: null, steps: [{ move: { in: '#statCountA', out: '#countA' } }] },
          { start: 'powerrail', end: null, steps: [{ move: { in: '#statCountB', out: '#countB' } }] },
        ],
      },
    ],
  };

  const baseIn = {
    autoMode: true,
    startCmd: false,
    stopCmd: false,
    pauseCmd: false,
    eStopNC: true,
    faultReset: false,
    airPressureOk: true,
    conveyorOverloadNC: true,
    entrySensor: false,
    heightHighSensor: false,
    stationASensor: false,
    stationBSensor: false,
    pushAExtLim: false,
    pushARetLim: true,
    pushBExtLim: false,
    pushBRetLim: true,
    pushTimeout: 'T#500ms',
    batchTarget: 3,
    clearCount: false,
    manConveyor: false,
    manPushA: false,
    manPushB: false,
  };

  const vectors = {
    blockId: 'IND02',
    blockName: 'FB_MultiStationSort_LAD',
    initialState: { inputs: { ...baseIn } },
    testCases: [
      {
        caseId: 'TC01_TYPE_A_HIGH_PART_CYCLE',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10, conveyorRun: true, running: true } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, entrySensor: true, heightHighSensor: true }, expectedOutputs: { stepNo: 20, conveyorRun: true } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, stationASensor: true }, expectedOutputs: { stepNo: 21, conveyorRun: false, pushACmd: true } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, pushAExtLim: true, pushARetLim: false }, expectedOutputs: { stepNo: 22, pushACmd: false } },
          { step: 5, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, pushAExtLim: false, pushARetLim: true }, expectedOutputs: { stepNo: 10, countA: 1, countB: 0, batchFull: false } },
        ],
      },
      {
        caseId: 'TC02_TYPE_B_LOW_PART_AND_BATCH_FULL',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true, batchTarget: 1 }, expectedOutputs: { stepNo: 10 } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, entrySensor: true, heightHighSensor: false, batchTarget: 1 }, expectedOutputs: { stepNo: 30, conveyorRun: true } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, stationBSensor: true, batchTarget: 1 }, expectedOutputs: { stepNo: 31, conveyorRun: false, pushBCmd: true } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, pushBExtLim: true, pushBRetLim: false, batchTarget: 1 }, expectedOutputs: { stepNo: 32, pushBCmd: false } },
          { step: 5, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, pushBExtLim: false, pushBRetLim: true, batchTarget: 1 }, expectedOutputs: { stepNo: 0, countB: 1, batchFull: true, running: false } },
        ],
      },
      {
        caseId: 'TC03_PAUSE_RESUME_NO_EDGE_SWALLOW',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10 } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, entrySensor: true, heightHighSensor: true }, expectedOutputs: { stepNo: 20 } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, stationASensor: true }, expectedOutputs: { stepNo: 21, pushACmd: true } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, pushAExtLim: true, pushARetLim: false }, expectedOutputs: { stepNo: 22 } },
          { step: 5, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, pauseCmd: true, pushARetLim: true }, expectedOutputs: { stepNo: 22, paused: true, countA: 0 } },
          { step: 6, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, pauseCmd: false, pushARetLim: true }, expectedOutputs: { stepNo: 10, paused: false, countA: 1 } },
        ],
      },
      {
        caseId: 'TC04_DUAL_LIMIT_CONFLICT_FAULT',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, pushAExtLim: true, pushARetLim: true }, expectedOutputs: { faultActive: true, faultCode: 4, conveyorRun: false, pushACmd: false } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, pushAExtLim: false, pushARetLim: true, faultReset: true }, expectedOutputs: { faultActive: false, faultCode: 0 } },
        ],
      },
      {
        caseId: 'TC05_CYLINDER_JAM_TIMEOUT_FAULT',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10 } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, entrySensor: true, heightHighSensor: true }, expectedOutputs: { stepNo: 20 } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, stationASensor: true }, expectedOutputs: { stepNo: 21, pushACmd: true } },
          { step: 4, scanCycleOrDuration: '600ms', inputs: { ...baseIn, pushARetLim: false }, expectedOutputs: { faultActive: true, faultCode: 5, pushACmd: false, stepNo: 0 } },
        ],
      },
      {
        caseId: 'TC06_AIR_PRESSURE_AND_OVERLOAD_FAULT',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true }, expectedOutputs: { stepNo: 10, conveyorRun: true } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, airPressureOk: false }, expectedOutputs: { faultActive: true, faultCode: 2, conveyorRun: false, stepNo: 0 } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, airPressureOk: true, faultReset: true }, expectedOutputs: { faultActive: false, faultCode: 0 } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, conveyorOverloadNC: false }, expectedOutputs: { faultActive: true, faultCode: 3 } },
        ],
      },
      {
        caseId: 'TC07_MANUAL_MODE_AND_ESTOP',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, autoMode: false, manConveyor: true, manPushA: true }, expectedOutputs: { conveyorRun: true, pushACmd: true, pushBCmd: false } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, autoMode: false, manConveyor: true, manPushA: true, eStopNC: false }, expectedOutputs: { conveyorRun: false, pushACmd: false, faultActive: true, faultCode: 1 } },
        ],
      },
    ],
  };

  return { spec, vectors };
}

function buildDualPumpControl() {
  const spec = {
    name: 'FB_DualPumpControl_LAD',
    kind: 'FB',
    interface: {
      input: {
        autoMode: 'Bool',
        startCmd: 'Bool',
        stopCmd: 'Bool',
        eStopNC: 'Bool',
        faultReset: 'Bool',
        waterLevelOk: 'Bool',
        pump1OverloadNC: 'Bool',
        pump2OverloadNC: 'Bool',
        rawPressure: 'Int',
        lowPressBar: 'Real',
        highPressBar: 'Real',
        switchDeadband: 'Time',
        dryRunDelay: 'Time',
        manPump1: 'Bool',
        manPump2: 'Bool',
      },
      output: {
        pump1Run: 'Bool',
        pump2Run: 'Bool',
        pressureBar: 'Real',
        activeDutyPump: 'Int',
        systemRunning: 'Bool',
        faultActive: 'Bool',
        faultCode: 'Int',
        sensorFault: 'Bool',
        dryRunFault: 'Bool',
      },
      static: {
        statAutoRun: { type: 'Bool', default: 'FALSE' },
        statDutyPump: { type: 'Int', default: '1' },
        statDemandActive: { type: 'Bool', default: 'FALSE' },
        statSwitching: { type: 'Bool', default: 'FALSE' },
        statFault: { type: 'Bool', default: 'FALSE' },
        statFaultCode: { type: 'Int', default: '0' },
        statSensorFault: { type: 'Bool', default: 'FALSE' },
        statDryRunFault: { type: 'Bool', default: 'FALSE' },
        tonDryRun: 'TON_TIME',
        tonDeadband: 'TON_TIME',
      },
      temp: {
        tempNorm: 'Real',
        tempPress: 'Real',
        tempOldDuty: 'Int',
      },
    },
    networks: [
      // N1: 模拟量定标 (0..27648 -> 0.0..10.0 bar) 与断线/超量程检测
      {
        rungs: [
          {
            steps: [
              { norm_x: { src_type: 'Int', dest_type: 'Real', min: '0', value: '#rawPressure', max: '27648', out: '#tempNorm' } },
              { scale_x: { src_type: 'Real', dest_type: 'Real', min: '0.0', value: '#tempNorm', max: '10.0', out: '#tempPress' } },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [{ compare: { operator: '<', left: '#rawPressure', right: '0', data_type: 'Int' } }, { wire: 'wBadAi' }, { set_coil: '#statSensorFault' }],
          },
          {
            start: 'powerrail',
            end: 'wBadAi',
            steps: [{ compare: { operator: '>', left: '#rawPressure', right: '30000', data_type: 'Int' } }],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [{ nc_contact: '#statSensorFault' }, { move: { in: '#tempPress', out: '#pressureBar' } }],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [{ contact: '#statSensorFault' }, { move: { in: '0.0', out: '#pressureBar' } }],
          },
        ],
      },
      // N2: 缺水防抖延时与故障锁存（1=急停, 2=传感器异常, 3=干转缺水, 4=双泵全过载）
      {
        rungs: [
          {
            steps: [
              { nc_contact: '#waterLevelOk' },
              { contact: '#eStopNC' },
              { ton: { instance: '#tonDryRun', pt: '#dryRunDelay' } },
              { set_coil: '#statDryRunFault' },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [{ nc_contact: '#eStopNC' }, { wire: 'wF1' }, { set_coil: '#statFault' }],
          },
          { start: 'wF1', end: null, steps: [{ move: { in: '1', out: '#statFaultCode' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [{ contact: '#statSensorFault' }, { wire: 'wF2' }, { set_coil: '#statFault' }],
          },
          { start: 'wF2', end: null, steps: [{ move: { in: '2', out: '#statFaultCode' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [{ contact: '#statDryRunFault' }, { wire: 'wF3' }, { set_coil: '#statFault' }],
          },
          { start: 'wF3', end: null, steps: [{ move: { in: '3', out: '#statFaultCode' } }] },
          {
            start: 'powerrail',
            end: null,
            steps: [{ nc_contact: '#pump1OverloadNC' }, { nc_contact: '#pump2OverloadNC' }, { wire: 'wF4' }, { set_coil: '#statFault' }],
          },
          { start: 'wF4', end: null, steps: [{ move: { in: '4', out: '#statFaultCode' } }] },
        ],
      },
      // N3: 故障复位
      {
        rungs: [
          {
            steps: [
              { contact: '#faultReset' },
              { contact: '#eStopNC' },
              { contact: '#waterLevelOk' },
              { compare: { operator: '>=', left: '#rawPressure', right: '0', data_type: 'Int' } },
              { compare: { operator: '<=', left: '#rawPressure', right: '30000', data_type: 'Int' } },
              { wire: 'wRstSafe' },
              { contact: '#pump1OverloadNC' },
              { wire: 'wPumpOk' },
              { reset_coil: '#statFault' },
            ],
          },
          { start: 'wRstSafe', end: 'wPumpOk', steps: [{ contact: '#pump2OverloadNC' }] },
          { start: 'wPumpOk', end: null, steps: [{ reset_coil: '#statSensorFault' }] },
          { start: 'wPumpOk', end: null, steps: [{ reset_coil: '#statDryRunFault' }] },
          { start: 'wPumpOk', end: null, steps: [{ move: { in: '0', out: '#statFaultCode' } }] },
        ],
      },
      // N4: 自动系统起保停与安全切断
      {
        rungs: [
          {
            steps: [
              { contact: '#startCmd' },
              { wire: 'wRun' },
              { contact: '#autoMode' },
              { nc_contact: '#stopCmd' },
              { nc_contact: '#statFault' },
              { coil: '#statAutoRun' },
            ],
          },
          { start: 'powerrail', end: 'wRun', steps: [{ contact: '#statAutoRun' }] },
          {
            start: 'powerrail',
            end: null,
            steps: [{ nc_contact: '#statAutoRun' }, { wire: 'wOff' }, { reset_coil: '#statDemandActive' }],
          },
          { start: 'wOff', end: null, steps: [{ reset_coil: '#statSwitching' }] },
        ],
      },
      // N5: 滞回压力需求判断与满压轮换（用 tempOldDuty 防止同周期二次翻转）
      {
        rungs: [
          {
            steps: [
              { contact: '#statAutoRun' },
              { nc_contact: '#statFault' },
              { compare: { operator: '<', left: '#tempPress', right: '#lowPressBar', data_type: 'Real' } },
              { set_coil: '#statDemandActive' },
            ],
          },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#statAutoRun' },
              { nc_contact: '#statFault' },
              { contact: '#statDemandActive' },
              { compare: { operator: '>', left: '#tempPress', right: '#highPressBar', data_type: 'Real' } },
              { wire: 'wAlt' },
              { reset_coil: '#statDemandActive' },
            ],
          },
          { start: 'wAlt', end: null, steps: [{ move: { in: '#statDutyPump', out: '#tempOldDuty' } }] },
          {
            start: 'wAlt',
            end: null,
            steps: [
              { compare: { operator: '==', left: '#tempOldDuty', right: '1', data_type: 'Int' } },
              { contact: '#pump2OverloadNC' },
              { move: { in: '2', out: '#statDutyPump' } },
            ],
          },
          {
            start: 'wAlt',
            end: null,
            steps: [
              { compare: { operator: '==', left: '#tempOldDuty', right: '2', data_type: 'Int' } },
              { contact: '#pump1OverloadNC' },
              { move: { in: '1', out: '#statDutyPump' } },
            ],
          },
        ],
      },
      // N6: 主泵过载自动切备泵 + 切换冷却死区 TON
      {
        rungs: [
          {
            steps: [
              { contact: '#statAutoRun' },
              { nc_contact: '#statFault' },
              { compare: { operator: '==', left: '#statDutyPump', right: '1', data_type: 'Int' } },
              { nc_contact: '#pump1OverloadNC' },
              { contact: '#pump2OverloadNC' },
              { wire: 'wFail1' },
              { move: { in: '2', out: '#statDutyPump' } },
            ],
          },
          { start: 'wFail1', end: null, steps: [{ set_coil: '#statSwitching' }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#statAutoRun' },
              { nc_contact: '#statFault' },
              { compare: { operator: '==', left: '#statDutyPump', right: '2', data_type: 'Int' } },
              { nc_contact: '#pump2OverloadNC' },
              { contact: '#pump1OverloadNC' },
              { wire: 'wFail2' },
              { move: { in: '1', out: '#statDutyPump' } },
            ],
          },
          { start: 'wFail2', end: null, steps: [{ set_coil: '#statSwitching' }] },
          {
            start: 'powerrail',
            end: null,
            steps: [
              { contact: '#statSwitching' },
              { ton: { instance: '#tonDeadband', pt: '#switchDeadband' } },
              { reset_coil: '#statSwitching' },
            ],
          },
        ],
      },
      // N7: 泵物理输出（自动主用+需求+无死区，或手动点动；均受急停/故障/过载保护）
      {
        rungs: [
          {
            steps: [
              { contact: '#eStopNC' },
              { nc_contact: '#statFault' },
              { wire: 'wSafe' },
              { contact: '#pump1OverloadNC' },
              { wire: 'wP1Safe' },
              { contact: '#statAutoRun' },
              { contact: '#statDemandActive' },
              { nc_contact: '#statSwitching' },
              { compare: { operator: '==', left: '#statDutyPump', right: '1', data_type: 'Int' } },
              { wire: 'wP1' },
              { coil: '#pump1Run' },
            ],
          },
          { start: 'wP1Safe', end: 'wP1', steps: [{ nc_contact: '#autoMode' }, { contact: '#manPump1' }] },
          {
            start: 'wSafe',
            end: null,
            steps: [
              { contact: '#pump2OverloadNC' },
              { wire: 'wP2Safe' },
              { contact: '#statAutoRun' },
              { contact: '#statDemandActive' },
              { nc_contact: '#statSwitching' },
              { compare: { operator: '==', left: '#statDutyPump', right: '2', data_type: 'Int' } },
              { wire: 'wP2' },
              { coil: '#pump2Run' },
            ],
          },
          { start: 'wP2Safe', end: 'wP2', steps: [{ nc_contact: '#autoMode' }, { contact: '#manPump2' }] },
        ],
      },
      // N8: 状态与诊断输出
      {
        rungs: [
          { steps: [{ contact: '#statAutoRun' }, { nc_contact: '#statFault' }, { coil: '#systemRunning' }] },
          { start: 'powerrail', end: null, steps: [{ contact: '#statFault' }, { coil: '#faultActive' }] },
          { start: 'powerrail', end: null, steps: [{ contact: '#statSensorFault' }, { coil: '#sensorFault' }] },
          { start: 'powerrail', end: null, steps: [{ contact: '#statDryRunFault' }, { coil: '#dryRunFault' }] },
          { start: 'powerrail', end: null, steps: [{ move: { in: '#statFaultCode', out: '#faultCode' } }] },
          { start: 'powerrail', end: null, steps: [{ move: { in: '#statDutyPump', out: '#activeDutyPump' } }] },
        ],
      },
    ],
  };

  const baseIn = {
    autoMode: true,
    startCmd: false,
    stopCmd: false,
    eStopNC: true,
    faultReset: false,
    waterLevelOk: true,
    pump1OverloadNC: true,
    pump2OverloadNC: true,
    rawPressure: 13824, // 5.0 bar
    lowPressBar: 3.0,
    highPressBar: 6.0,
    switchDeadband: 'T#300ms',
    dryRunDelay: 'T#400ms',
    manPump1: false,
    manPump2: false,
  };

  const vectors = {
    blockId: 'IND03',
    blockName: 'FB_DualPumpControl_LAD',
    initialState: { inputs: { ...baseIn } },
    testCases: [
      {
        caseId: 'TC01_ANALOG_SCALE_AND_HYSTERESIS_ALTERNATION',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true, rawPressure: 13824 }, expectedOutputs: { systemRunning: true, pressureBar: 5.0, activeDutyPump: 1, pump1Run: false, pump2Run: false } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, rawPressure: 6912 }, expectedOutputs: { pressureBar: 2.5, pump1Run: true, pump2Run: false, activeDutyPump: 1 } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, rawPressure: 13824 }, expectedOutputs: { pressureBar: 5.0, pump1Run: true, pump2Run: false } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, rawPressure: 17971 }, expectedOutputs: { pump1Run: false, pump2Run: false, activeDutyPump: 2 } },
          { step: 5, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, rawPressure: 5530 }, expectedOutputs: { pump1Run: false, pump2Run: true, activeDutyPump: 2 } },
        ],
      },
      {
        caseId: 'TC02_OVERLOAD_FAILOVER_WITH_DEADBAND',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true, rawPressure: 5530 }, expectedOutputs: { pump1Run: true, pump2Run: false, activeDutyPump: 1 } },
          { step: 2, scanCycleOrDuration: '100ms', inputs: { ...baseIn, rawPressure: 5530, pump1OverloadNC: false }, expectedOutputs: { pump1Run: false, pump2Run: false, activeDutyPump: 2, faultActive: false } },
          { step: 3, scanCycleOrDuration: '300ms', inputs: { ...baseIn, rawPressure: 5530, pump1OverloadNC: false }, expectedOutputs: { pump1Run: false, pump2Run: true, activeDutyPump: 2, faultActive: false } },
        ],
      },
      {
        caseId: 'TC03_BOTH_PUMPS_OVERLOAD_FAULT',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true, rawPressure: 5530 }, expectedOutputs: { pump1Run: true } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, rawPressure: 5530, pump1OverloadNC: false, pump2OverloadNC: false }, expectedOutputs: { faultActive: true, faultCode: 4, pump1Run: false, pump2Run: false, systemRunning: false } },
        ],
      },
      {
        caseId: 'TC04_SENSOR_WIRE_BREAK_AND_OVERRANGE',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true, rawPressure: 5530 }, expectedOutputs: { pump1Run: true } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, rawPressure: -50 }, expectedOutputs: { sensorFault: true, faultActive: true, faultCode: 2, pressureBar: 0.0, pump1Run: false } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, rawPressure: 13824, faultReset: true }, expectedOutputs: { sensorFault: false, faultActive: false, faultCode: 0, pressureBar: 5.0 } },
          { step: 4, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, rawPressure: 31000 }, expectedOutputs: { sensorFault: true, faultActive: true, faultCode: 2 } },
        ],
      },
      {
        caseId: 'TC05_DRY_RUN_DEBOUNCE_GLITCH_VS_SUSTAINED',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true, rawPressure: 5530 }, expectedOutputs: { pump1Run: true } },
          { step: 2, scanCycleOrDuration: '150ms', inputs: { ...baseIn, rawPressure: 5530, waterLevelOk: false }, expectedOutputs: { dryRunFault: false, faultActive: false, pump1Run: true } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, rawPressure: 5530, waterLevelOk: true }, expectedOutputs: { dryRunFault: false, faultActive: false, pump1Run: true } },
          { step: 4, scanCycleOrDuration: '500ms', inputs: { ...baseIn, rawPressure: 5530, waterLevelOk: false }, expectedOutputs: { dryRunFault: true, faultActive: true, faultCode: 3, pump1Run: false } },
        ],
      },
      {
        caseId: 'TC06_ESTOP_AND_NORMAL_STOP',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, startCmd: true, rawPressure: 5530 }, expectedOutputs: { pump1Run: true, systemRunning: true } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, stopCmd: true, rawPressure: 5530 }, expectedOutputs: { pump1Run: false, systemRunning: false, faultActive: false } },
          { step: 3, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, eStopNC: false }, expectedOutputs: { faultActive: true, faultCode: 1 } },
        ],
      },
      {
        caseId: 'TC07_MANUAL_MODE_INTERLOCK',
        steps: [
          { step: 1, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, autoMode: false, manPump1: false, manPump2: true }, expectedOutputs: { pump1Run: false, pump2Run: true } },
          { step: 2, scanCycleOrDuration: '1 scan cycle', inputs: { ...baseIn, autoMode: false, manPump1: true, manPump2: true, pump1OverloadNC: false }, expectedOutputs: { pump1Run: false, pump2Run: true } },
        ],
      },
    ],
  };

  return { spec, vectors };
}

function main() {
  const items = [buildLiquidMixerClean(), buildMultiStationSort(), buildDualPumpControl()];
  const summary = [];
  for (const { spec, vectors } of items) {
    const rendered = renderLadBlock(spec, { dialect: 'v20' });
    const check = validateS7dclSource(rendered.s7dcl, { dialect: 'v20' });
    if (!check.ok) {
      throw new Error(`${spec.name} validateS7dclSource failed: ${check.errors.join('; ')}`);
    }
    const s7dclPath = path.join(OUT_DIR, `${spec.name}.s7dcl`);
    const s7resPath = path.join(OUT_DIR, `${spec.name}.s7res`);
    const vecPath = path.join(OUT_DIR, `${spec.name}.vectors.json`);
    const specPath = path.join(OUT_DIR, `${spec.name}.lad-spec.json`);
    writeUtf8Bom(s7dclPath, rendered.s7dcl);
    writeUtf8Bom(s7resPath, rendered.resContent);
    fs.writeFileSync(vecPath, JSON.stringify(vectors, null, 2) + '\n', 'utf8');
    fs.writeFileSync(specPath, JSON.stringify(spec, null, 2) + '\n', 'utf8');
    summary.push({
      name: spec.name,
      networks: spec.networks.length,
      cases: vectors.testCases.length,
      steps: vectors.testCases.reduce((a, c) => a + c.steps.length, 0),
      warnings: check.warnings,
    });
  }
  console.log(JSON.stringify(summary, null, 2));
}

main();
