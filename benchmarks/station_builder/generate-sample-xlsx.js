#!/usr/bin/env node
'use strict';

/**
 * 生成贴近现实产线规模的 48 点位 Excel (.xlsx) I/O 点表样例与工艺描述 JSON。
 * 包含：双通道急停+安全门+EDM+复位、操作面板、3台电机（含正反转与接触器反馈）、
 * 3个气缸（含双电控与单电控）、3路模拟量输入+1路模拟量输出、10个工艺光电与辅助输出。
 */

const fs = require('fs');
const path = require('path');
const {
  writeXlsxWorkbook,
  validateIoExcel,
} = require('../../delivery/TIA-MCP-Gateway-D-v1.4.3/gateway/lib/xlsx_io');

const OUT_DIR = __dirname;
const XLSX_PATH = path.join(OUT_DIR, 'sample_line_io.xlsx');
const PROCESS_PATH = path.join(OUT_DIR, 'sample_line_process.json');

function buildWorkbookSheets() {
  const legendSheet = {
    name: '说明与图例',
    rows: [
      ['产线电气 I/O 点表（示例工程：AutoLine_Assembly_S7_1500）'],
      ['本页为封面说明，自动化解析器应自动跳过无表头的说明页。'],
      ['安全规范：急停/安全门/EDM反馈/电机热继电器/硬停机按钮必须采用常闭(NC)故障安全触点。'],
    ],
  };

  const safetyPanelSheet = {
    name: '安全与面板IO',
    rows: [
      ['机柜：MCC-01 安全回路与本地操作面板 I/O 清单', '', '', '', '', '', '', '', ''],
      ['版本：V1.0', 'PLC：CPU 1513-1 PN', '', '', '', '', '', '', ''],
      ['变量名', '绝对地址', '数据类型', '信号类型', '所属设备', '功能角色', '极性', '变量表', '工艺说明'],
      ['急停通道1_NC', '%I0.0', 'Bool', 'DI', 'ESTOP', 'estop_ch1', 'NC', 'IO_Safety_Panel', '主控柜急停按钮通道1（常闭健康为TRUE）'],
      ['急停通道2_NC', '%I0.1', 'Bool', 'DI', 'ESTOP', 'estop_ch2', 'NC', 'IO_Safety_Panel', '主控柜急停按钮通道2（常闭健康为TRUE）'],
      ['安全防护门开关_NC', '%I0.2', 'Bool', 'DI', 'ESTOP', 'safety_gate', 'NC', 'IO_Safety_Panel', '主加工区安全门磁联锁开关（常闭）'],
      ['安全继电器EDM反馈_NC', '%I0.3', 'Bool', 'DI', 'ESTOP', 'edm_feedback', 'NC', 'IO_Safety_Panel', '安全继电器强制导向常闭EDM反馈'],
      ['安全复位按钮', '%I0.4', 'Bool', 'DI', 'ESTOP', 'safety_reset', 'NO', 'IO_Safety_Panel', '现场安全回路确认复位按钮'],
      ['启动按钮', '%I0.5', 'Bool', 'DI', 'PANEL', 'start_btn', 'NO', 'IO_Safety_Panel', '产线自动运行启动按钮（上升沿有效）'],
      ['停止按钮_NC', '%I0.6', 'Bool', 'DI', 'PANEL', 'stop_btn', 'NC', 'IO_Safety_Panel', '产线正常停止按钮（常闭故障安全）'],
      ['故障复位按钮', '%I0.7', 'Bool', 'DI', 'PANEL', 'fault_reset', 'NO', 'IO_Safety_Panel', '设备故障报警消音与复位按钮'],
      ['手自动选择开关', '%I1.0', 'Bool', 'DI', 'PANEL', 'auto_mode', 'NO', 'IO_Safety_Panel', '旋钮开关：TRUE=自动，FALSE=手动'],
      ['主气源压力正常开关', '%I1.1', 'Bool', 'DI', 'PANEL', 'air_pressure_ok', 'NO', 'IO_Safety_Panel', '总气源压力正常（>=0.5MPa为TRUE）'],
      ['运行状态绿灯', '%Q0.0', 'Bool', 'DO', 'PANEL', 'lamp_run', 'NO', 'IO_Safety_Panel', '产线自动运行绿色指示灯'],
      ['综合故障红灯', '%Q0.1', 'Bool', 'DO', 'PANEL', 'lamp_fault', 'NO', 'IO_Safety_Panel', '整站综合故障报警红色指示灯'],
      ['安全就绪黄灯', '%Q0.2', 'Bool', 'DO', 'PANEL', 'lamp_ready', 'NO', 'IO_Safety_Panel', '安全闭合待机准备指示灯'],
    ],
  };

  const motorCylSheet = {
    name: '电机与气缸IO',
    rows: [
      ['变量名', 'PLC地址', '数据类型', 'IO类型', '设备编号', '信号角色', '极性', '变量表', '启用反馈', '双电控', '描述'],
      ['M01_正转接触器KM1', '%Q0.3', 'Bool', 'DO', 'M01_上料输送', 'motor_fwd_cmd', 'NO', 'IO_Motors', 'TRUE', '', '上料输送带电机正转接触器KM1'],
      ['M01_反转接触器KM2', '%Q0.4', 'Bool', 'DO', 'M01_上料输送', 'motor_rev_cmd', 'NO', 'IO_Motors', 'TRUE', '', '上料输送带电机反转接触器KM2'],
      ['M01_热继电器过载_NC', '%I1.2', 'Bool', 'DI', 'M01_上料输送', 'motor_overload', 'NC', 'IO_Motors', '', '', '上料输送电机热过载保护（常闭）'],
      ['M01_正转接触器反馈', '%I1.3', 'Bool', 'DI', 'M01_上料输送', 'motor_fbk_fwd', 'NO', 'IO_Motors', '', '', 'KM1辅助常开吸合反馈'],
      ['M01_反转接触器反馈', '%I1.4', 'Bool', 'DI', 'M01_上料输送', 'motor_fbk_rev', 'NO', 'IO_Motors', '', '', 'KM2辅助常开吸合反馈'],
      ['M02_主轴电机启动KM3', '%Q0.5', 'Bool', 'DO', 'M02_主轴加工', 'motor_fwd_cmd', 'NO', 'IO_Motors', 'TRUE', '', '主轴加工电机接触器KM3'],
      ['M02_热继电器过载_NC', '%I1.5', 'Bool', 'DI', 'M02_主轴加工', 'motor_overload', 'NC', 'IO_Motors', '', '', '主轴加工电机热过载保护（常闭）'],
      ['M02_主轴运行反馈', '%I1.6', 'Bool', 'DI', 'M02_主轴加工', 'motor_fbk_fwd', 'NO', 'IO_Motors', '', '', 'KM3辅助常开吸合反馈'],
      ['M03_出料输送电机KM4', '%Q0.6', 'Bool', 'DO', 'M03_出料滚筒', 'motor_fwd_cmd', 'NO', 'IO_Motors', 'FALSE', '', '出料滚筒电机接触器KM4'],
      ['M03_热继电器过载_NC', '%I1.7', 'Bool', 'DI', 'M03_出料滚筒', 'motor_overload', 'NC', 'IO_Motors', '', '', '出料滚筒电机热过载保护（常闭）'],
      ['CYL01_夹紧伸出阀', '%Q0.7', 'Bool', 'DO', 'CYL01_定位夹紧', 'cyl_ext_cmd', 'NO', 'IO_Cylinders', '', 'TRUE', '双电控定位夹紧气缸伸出电磁阀'],
      ['CYL01_松开缩回阀', '%Q1.0', 'Bool', 'DO', 'CYL01_定位夹紧', 'cyl_ret_cmd', 'NO', 'IO_Cylinders', '', 'TRUE', '双电控定位夹紧气缸缩回电磁阀'],
      ['CYL01_伸出到位限位', '%I2.0', 'Bool', 'DI', 'CYL01_定位夹紧', 'cyl_ext_lim', 'NO', 'IO_Cylinders', '', '', '夹紧气缸伸出磁簧限位开关'],
      ['CYL01_缩回到位限位', '%I2.1', 'Bool', 'DI', 'CYL01_定位夹紧', 'cyl_ret_lim', 'NO', 'IO_Cylinders', '', '', '夹紧气缸缩回磁簧限位开关'],
      ['CYL02_分拣伸出阀', '%Q1.1', 'Bool', 'DO', 'CYL02_分拣推杆', 'cyl_ext_cmd', 'NO', 'IO_Cylinders', '', 'FALSE', '单电控分拣推杆气缸电磁阀'],
      ['CYL02_伸出到位限位', '%I2.2', 'Bool', 'DI', 'CYL02_分拣推杆', 'cyl_ext_lim', 'NO', 'IO_Cylinders', '', '', '分拣推杆伸出磁簧限位开关'],
      ['CYL02_缩回到位限位', '%I2.3', 'Bool', 'DI', 'CYL02_分拣推杆', 'cyl_ret_lim', 'NO', 'IO_Cylinders', '', '', '分拣推杆缩回磁簧限位开关'],
      ['CYL03_阻挡升起阀', '%Q1.2', 'Bool', 'DO', 'CYL03_挡料阻挡', 'cyl_ext_cmd', 'NO', 'IO_Cylinders', '', 'TRUE', '双电控挡料阻挡气缸升起阀'],
      ['CYL03_阻挡降下阀', '%Q1.3', 'Bool', 'DO', 'CYL03_挡料阻挡', 'cyl_ret_cmd', 'NO', 'IO_Cylinders', '', 'TRUE', '双电控挡料阻挡气缸降下阀'],
      ['CYL03_升起到位限位', '%I2.4', 'Bool', 'DI', 'CYL03_挡料阻挡', 'cyl_ext_lim', 'NO', 'IO_Cylinders', '', '', '阻挡气缸升起磁簧限位开关'],
      ['CYL03_降下到位限位', '%I2.5', 'Bool', 'DI', 'CYL03_挡料阻挡', 'cyl_ret_lim', 'NO', 'IO_Cylinders', '', '', '阻挡气缸降下磁簧限位开关'],
    ],
  };

  const analogProcessSheet = {
    name: '模拟量与工艺IO',
    rows: [
      ['符号名', '地址', '类型', '信号类型', '所属设备', '角色', '变量表', '原始下限', '原始上限', '工程下限', '工程上限', '单位', 'LL限', 'L限', 'H限', 'HH限', '注释'],
      ['AI01_主气源压力变送器', '%IW64', 'Int', 'AI', 'AI01_气压', 'analog_in', 'IO_Analogs', 0, 27648, 0.0, 1.0, 'MPa', 0.2, 0.4, 0.85, 0.95, '气源总管压力变送器 0..1.0MPa'],
      ['AI02_加工主轴温度PT100', '%IW66', 'Int', 'AI', 'AI02_温控', 'analog_in', 'IO_Analogs', 0, 27648, 0.0, 150.0, 'C', 5.0, 15.0, 110.0, 130.0, '加工主轴轴承温度 0..150C'],
      ['AI03_液压压装力传感器', '%IW68', 'Int', 'AI', 'AI03_压装力', 'analog_in', 'IO_Analogs', 0, 27648, 0.0, 50.0, 'kN', 1.0, 5.0, 40.0, 46.0, '压装液压压力传感器 0..50kN'],
      ['AO01_变频主轴速度给定', '%QW64', 'Int', 'AO', 'AO01_变频', 'analog_out', 'IO_Analogs', 0, 27648, 0.0, 50.0, 'Hz', '', '', '', '', '主轴变频器速度给定 0..50Hz'],
      ['上料入口光电传感器', '%I2.6', 'Bool', 'DI', 'STATION_01', 'process_di', 'IO_Process', '', '', '', '', '', '', '', '', '', '上料端工件到位检测光电'],
      ['加工工位到位光电', '%I2.7', 'Bool', 'DI', 'STATION_02', 'process_di', 'IO_Process', '', '', '', '', '', '', '', '', '', '主加工工位工件到位光电'],
      ['成品高度检测光电', '%I3.0', 'Bool', 'DI', 'STATION_02', 'process_di', 'IO_Process', '', '', '', '', '', '', '', '', '', '工件高度合格检测光电'],
      ['出料滑道满料检测', '%I3.1', 'Bool', 'DI', 'STATION_03', 'process_di', 'IO_Process', '', '', '', '', '', '', '', '', '', '出料滑道堆料报警光电'],
      ['合格品料框到位', '%I3.2', 'Bool', 'DI', 'STATION_03', 'process_di', 'IO_Process', '', '', '', '', '', '', '', '', '', '合格品料框到位接近开关'],
      ['不合格品料框到位', '%I3.3', 'Bool', 'DI', 'STATION_03', 'process_di', 'IO_Process', '', '', '', '', '', '', '', '', '', '不合格品料框到位接近开关'],
      ['蜂鸣器报警输出', '%Q1.4', 'Bool', 'DO', 'PANEL', 'process_do', 'IO_Process', '', '', '', '', '', '', '', '', '', '控制柜报警蜂鸣器输出'],
      ['润滑油泵控制', '%Q1.5', 'Bool', 'DO', 'STATION_02', 'process_do', 'IO_Process', '', '', '', '', '', '', '', '', '', '主轴导轨集中润滑油泵'],
      ['工位照明灯控制', '%Q1.6', 'Bool', 'DO', 'STATION_02', 'process_do', 'IO_Process', '', '', '', '', '', '', '', '', '', '加工区LED工作照明灯'],
      ['下游要料握手信号', '%Q1.7', 'Bool', 'DO', 'STATION_03', 'process_do', 'IO_Process', '', '', '', '', '', '', '', '', '', '与下游设备联机要料信号'],
    ],
  };

  return [legendSheet, safetyPanelSheet, motorCylSheet, analogProcessSheet];
}

function main() {
  const sheets = buildWorkbookSheets();
  const wr = writeXlsxWorkbook(XLSX_PATH, sheets);
  const processSpec = {
    stationName: 'AutoLine_Assembly_S7_1500',
    plcName: 'PLC_1',
    cpuMlfb: '6ES7 513-1AM03-0AB0',
    cpuVersion: 'V3.1',
    plcIp: '192.168.250.10',
    description: '自动化装配与分拣产线：步10上料输送(M01) -> 步20定位夹紧加工(CYL01/M02) -> 步30推杆分拣与阻挡复位(CYL02/CYL03/M03) -> 步40批次计数循环',
    steps: {
      feedMotor: 'M01_上料输送',
      processMotor: 'M02_主轴加工',
      clampCylinder: 'CYL01_定位夹紧',
      sortCylinder: 'CYL02_分拣推杆',
      feedTimeMs: 300,
      processTimeMs: 400,
      sortTimeMs: 300,
    },
  };
  fs.writeFileSync(PROCESS_PATH, JSON.stringify(processSpec, null, 2) + '\n', 'utf8');

  const check = validateIoExcel({ file_path: XLSX_PATH });
  console.log('Generated:', wr);
  console.log('Validation:', JSON.stringify({
    valid: check.valid,
    errorCount: check.errorCount,
    warningCount: check.warningCount,
    skippedSheets: check.skippedSheets,
    summary: check.summary,
    tagTables: check.tagTables,
  }, null, 2));
  if (!check.valid) {
    console.error('Violations:', check.violations);
    process.exit(1);
  }
}

main();
