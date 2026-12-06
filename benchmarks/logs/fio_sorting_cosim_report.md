# TIA Portal V20 × PLCSIM Advanced V7.0 × Factory I/O 3D 联合仿真验收报告

- **生成时间**: 2026-12-06T04:34:15.339Z
- **3D 仿真场景**: `Sorting by Height (Basic)`
- **通信架构**: 控制面 `Siemens S7-PLCSIM` (PLCSIM Adv V7.0 实例 `factoryio`, IP `192.168.250.10`) + 遥测面 `Sharp7 S7-102 DB2` + Factory I/O Web API (`127.0.0.1:7410`)
- **PLC 站点 / CPU**: `PLC_1` (`6ES7 513-1AM03-0AB0` V3.1)，生产编译 **0E / 0W**，`d_finish=true`
- **V20 中文 LAD 回读校验**: FB_FIO_Interlock_LAD(4段)、Main(6段)
- **真实 3D 分拣统计**: 高件=5，低件=4，总计=9，3D 柜门 `Counter (%QW30)`=9，累计故障=4
- **总体结论**: **ALL PASS（全流程与 3 类故障注入验收通过）**

## 分阶段实测结果明细

| 阶段 | 验证项 | 结果 | 实测关键证据 |
|---|---|---|---|
| Stage 0 | 3D 联调通信与常闭极性校验 | PASS | {"bFioRunning":true,"bEStopOk":true,"rawStopBtnNC":true,"ncClearSensors":[true,true],"heartbeatDelta":544} |
| Stage 1 | 真实 3D 高低件分拣与 %QW30 计数闭环 | PASS | {"diHighCount":4,"diLowCount":2,"diTotalCount":6,"fioCounterQW30":6} |
| Stage 2 | 故障注入 1：运行中拍急停 (0x8402) 安全切断与复位恢复 | PASS | {"latchedCode":"0x8402","allOutputsZeroOnTrip":true,"noAutoRestartOnRelease":true,"countBefore":6,"countAfterRecover":7} |
| Stage 3 | 故障注入 2：卡料/装载传感断线 8s 超时保护 (0x8401) 与复位恢复 | PASS | {"latchedCode":"0x8401","bTimeoutFault":true,"allOutputsZeroOnTrip":true,"countBefore":7,"countAfterRecover":8} |
| Stage 4 | 故障注入 3：传感器逻辑冲突 (0x8403) 带病拒复位与排除后恢复 | PASS | {"latchedCode":"0x8403","bSensorConflict":true,"unsafeResetRefused":true,"allOutputsZeroOnTrip":true,"countBefore":8,"countAfterRecover":9} |
