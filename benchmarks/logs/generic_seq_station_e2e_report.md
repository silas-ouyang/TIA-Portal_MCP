# Excel I/O 点表一键生成 S7-1500 整站与 PLCSIM V7.0 闭环验收报告

- **生成时间**: 2026-12-06T05:45:42.860Z
- **点表文件**: `D:\TIA_MCP\benchmarks\station_builder\sample_line_io.xlsx`
- **工艺文件**: `D:\TIA_MCP\benchmarks\station_builder\smart_sort_process.json`
- **站名 / PLC**: `SmartSort_Inspect_S7_1500` / `PLC_1` (`6ES7 513-1AM03-0AB0` V3.1, IP=`192.168.250.10`)
- **点位统计**: 共 48 点（DI=28, DO=16, AI=3, AO=1；电机=3, 气缸=3, 模拟量=3）
- **生产站编译**: **0E / 0W**
- **中文标题回读一致**: FB_StationInterlock_LAD(4段)、FB_StationSeq_LAD(20段)、Main(6段)
- **WinCC Unified V20 离散报警**: 自动生成 15 条离散报警（映射至非优化 `DB_HMI_Alarms`）
- **PLCSIM Advanced V7.0 验收**: **9/9 场景通过** (通道=sharp7-s7-102, 状态码=0x0002)
- **收尾最终编译与保存**: **0E / 0W**, `d_finish=true`

## 执行步骤明细

| 步骤 | 结果 | 详情 |
|---|---|---|
| d_analyze(validate_io_excel) | PASS | {"total":48,"errors":0,"warnings":0} |
| d_analyze(plan_station) | PASS | {"stationName":"SmartSort_Inspect_S7_1500","auditErrors":0,"hmiAlarms":15} |
| d_use(b) | PASS | Upstream B active |
| SetupS71500Project | PASS | {"mlfbUsed":"6ES7 513-1AM03-0AB0","versionUsed":"V3.1","plcIp":"192.168.250.10","hardwareModules":[{"name":"SM_DI32_1","orderNumber":"6ES7 521-1BL00-0AB0","version":"V2.1","deviceItemPath":"PLC_1/SM_DI32_1/SM_DI32_1","ioType":"Input","startAddress":0},{"name":"SM_DQ32_1","orderNumber":"6ES7 522-1BL10-0AA0","version":"V1.0","deviceItemPath":"PLC_1/SM_DQ32_1/SM_DQ32_1","ioType":"Output","startAddress":0},{"name":"SM_AI8_1","orderNumber":"6ES7 531-7KF00-0AB0","version":"V1.0","deviceItemPath":"PLC_1/SM_AI8_1/SM_AI8_1","ioType":"Input","startAddress":64},{"name":"SM_AQ4_1","orderNumber":"6ES7 532-5HD00-0AB0","version":"V1.0","deviceItemPath":"PLC_1/SM_AQ4_1/SM_AQ4_1","ioType":"Output","startAddress":64}]} |
| TagTable(IO_Safety_Panel) | PASS | 13 tags |
| TagTable(IO_Motors) | PASS | 10 tags |
| TagTable(IO_Cylinders) | PASS | 11 tags |
| TagTable(IO_Analogs) | PASS | 4 tags |
| TagTable(IO_Process) | PASS | 10 tags |
| ImportUDT(UDT_HMI_DualEStop) | PASS | imported |
| ImportUDT(UDT_HMI_MotorRevCtrl) | PASS | imported |
| ImportUDT(UDT_HMI_CylinderCtrl) | PASS | imported |
| ImportUDT(UDT_HMI_AnalogScale) | PASS | imported |
| GlobalDB(DB_StationIO) | PASS | imported |
| GlobalDB(DB_StationHMI) | PASS | imported |
| GlobalDB(DB_StationCtrl) | PASS | imported |
| GlobalDB(DB_HMI_Alarms) | PASS | imported |
| GoldenSCL(FB_DualEStopInterlock) | PASS | imported |
| GoldenSCL(FB_MotorRevCtrl) | PASS | imported |
| GoldenSCL(FB_CylinderCtrl) | PASS | imported |
| GoldenSCL(FC_AnalogScaleAlarm) | PASS | imported |
| LAD_FB(FB_StationInterlock_LAD) | PASS | {"networks":4,"titleRoundTrip":"verified"} |
| LAD_FB(FB_StationSeq_LAD) | PASS | {"networks":20,"titleRoundTrip":"verified"} |
| d_compile(PostLadFBs) | PASS | {"errors":0,"warnings":0} |
| InstanceDB(IDB_EStop) | PASS | FB_DualEStopInterlock |
| InstanceDB(IDB_M01) | PASS | FB_MotorRevCtrl |
| InstanceDB(IDB_M02) | PASS | FB_MotorRevCtrl |
| InstanceDB(IDB_M03) | PASS | FB_MotorRevCtrl |
| InstanceDB(IDB_CYL01) | PASS | FB_CylinderCtrl |
| InstanceDB(IDB_CYL02) | PASS | FB_CylinderCtrl |
| InstanceDB(IDB_CYL03) | PASS | FB_CylinderCtrl |
| InstanceDB(IDB_StationInterlock) | PASS | FB_StationInterlock_LAD |
| InstanceDB(IDB_StationSeq) | PASS | FB_StationSeq_LAD |
| StationFC(FC_IO_InputMap) | PASS | imported |
| StationFC(FC_EquipmentCall) | PASS | imported |
| StationFC(FC_IO_OutputMap) | PASS | imported |
| Main_OB1_LAD | PASS | {"networks":6,"titleRoundTrip":"verified"} |
| d_compile(Production) | PASS | {"errors":0,"warnings":0} |
| VerifyHarness(DB_TestSummary) | PASS | imported |
| VerifyHarness(FB_StationVerify) | PASS | imported |
| VerifyHarness(DB_StationVerify) | PASS | imported |
| VerifyHarness(OB_StationVerify) | PASS | imported |
| VerifyHarness(FC_IO_InputMap_Sim) | PASS | temp sim bypass enabled |
| d_compile(WithVerifyHarness) | PASS | {"errors":0,"warnings":0} |
| DownloadToPlc(PLCSIM) | PASS | {"dbNumber":14,"ip":"192.168.250.10"} |
| PLCSIM_ClosedLoop(9Scenarios) | PASS | {"done":true,"passed":true,"running":false,"hasError":false,"totalCases":9,"executedCases":9,"passedCases":9,"failedCases":0,"skippedCases":0,"currentCaseIndex":7,"currentStepIndex":3,"firstFailCase":0,"firstFailStep":0,"firstFailFieldIndex":0,"firstFailIsHmi":false,"firstFailMask":0,"statusCode":2,"statusCodeHex":"0x0002","totalStepsExecuted":13,"failedStepsCount":0,"firstFailActualReal":0,"firstFailExpectedReal":0,"firstFailActualDInt":0,"firstFailExpectedDInt":0,"firstFailActualWord":0,"firstFailExpectedWord":0,"firstFailActualBool":false,"firstFailExpectedBool":false} |
| RestoreProduction(FC_IO_InputMap) | PASS | bSimMode bypass removed & XML verified clean |
| d_compile(FinalCleanStation) | PASS | {"errors":0,"warnings":0} |
| d_finish(CleanStation) | PASS | {"finished":true,"steps":["offline:true","compile:true","save:true"]} |
