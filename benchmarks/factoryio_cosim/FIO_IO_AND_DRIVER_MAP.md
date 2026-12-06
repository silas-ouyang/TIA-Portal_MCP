# Factory I/O × TIA Portal V20 × PLCSIM Advanced V7.0 联合仿真点表与驱动映射说明

## 1. 架构与通信选型

- **3D 仿真场景**：`Sorting by Height (Basic)`（`D:\FactoryIO\Scenes\Sorting by Height (Basic).factoryio`）
- **控制平面（PLC ↔ 3D 物理引擎）**：
  - Factory I/O 原生 **`Siemens S7-PLCSIM`** 驱动（`Model = S7-1500 (S7-PLCSIM Advanced)`，默认实例名 `factoryio`，`UseWords = True`）
  - 与 PLCSIM Advanced V7.0 实例 `factoryio`（`CPU 1513-1 PN`, `6ES7 513-1AM03-0AB0` V3.1，`TCPIPSingleAdapter` IP `192.168.250.10/24`）直接同步过程映像 `%I` / `%Q` / `%QW`。
- **遥测与验收平面（独立只读观测）**：
  - `plcsim-adv-bridge.exe s7-read-db` 通过 Sharp7 S7-102 协议轮询非优化全局数据块 `DB_FIO_Telemetry`（32 字节固定布局）。
  - 可选：在 Factory I/O 控制台（按 `\`）启用 `app.web_server = True` 后，监控脚本同步读取 `http://127.0.0.1:7410/api/tags`。
- **生产代码规范**：零 `bSimMode` 旁路，严格按 `2e632a1` 规范直接读写物理过程映像 `%I` / `%Q` / `%QW`，含完整 V20 LAD 中文块标题与网络标题并经 XML 回读 100% 校验。

---

## 2. 硬件组态与驱动参数

| 项目 | 配置值 |
|---|---|
| 工程路径 | `D:\TIA_MCP\benchmarks\factoryio_cosim\tia_project_out\FIO_SortingByHeight_Station` |
| PLC 站点 / CPU | `PLC_1` / `CPU 1513-1 PN`（`6ES7 513-1AM03-0AB0` V3.1） |
| 仿真支持 | `supportSimulation = true`，AccessControl = `Disabled`，PUT/GET = `Enable` |
| PROFINET IP / 掩码 | `192.168.250.10` / `255.255.255.0`（绑定 `以太网 4` `192.168.250.1/24`） |
| DI 模块 | `SM_DI32_1`（`6ES7 521-1BL00-0AB0`），起始字节 `0`（`%I0.0..%I3.7`） |
| DQ 模块 | `SM_DQ32_1`（`6ES7 522-1BL10-0AA0`），起始字节 `0`（`%Q0.0..%Q3.7`） |
| AQ 模块 | `SM_AQ4_1`（`6ES7 532-5HD00-0AB0`），起始字节 `30`（`%QW30..%QW36`） |
| PLCSIM Adv 实例名 | `factoryio`（与 Factory I/O 默认 `InstanceName="factoryio"` 一致） |
| Factory I/O 驱动偏移 | `Bool Inputs Offset = 0 (Count=14)`，`Bool Outputs Offset = 0 (Count=10)`，`Word/Numeric Outputs Offset = 30 (Count=1)` |

---

## 3. 完整 I/O 点位映射表

### 3.1 数字量输入（`IO_FIO_Inputs`）

| PLC 地址 | TIA 符号名 | 类型 | Factory I/O 标签 | 传感器类型 / 极性说明 |
|---|---|---|---|---|
| `%I0.0` | `I_高位高度光电` | `Bool` | `High sensor` | LightArray，常开（`TRUE`=高件遮挡） |
| `%I0.1` | `I_低位高度光电` | `Bool` | `Low sensor` | LightArray，常开（`TRUE`=高/低件遮挡） |
| `%I0.2` | `I_托盘到位光电` | `Bool` | `Pallet sensor` | LightArray，常开（`TRUE`=到位） |
| `%I0.3` | `I_移载机装载到位` | `Bool` | `Loaded` | Capacitive，常开（`TRUE`=已装载上链台） |
| `%I0.4` | `I_左出料入口光电` | `Bool` | `At left entry` | Retroreflective，**常闭**（`TRUE`=无遮挡，`FALSE`=遮挡） |
| `%I0.5` | `I_左出料出口光电` | `Bool` | `At left exit` | Retroreflective，**常闭**（`TRUE`=无遮挡，`FALSE`=遮挡） |
| `%I0.6` | `I_右出料入口光电` | `Bool` | `At right entry` | Retroreflective，**常闭**（`TRUE`=无遮挡，`FALSE`=遮挡） |
| `%I0.7` | `I_右出料出口光电` | `Bool` | `At right exit` | Retroreflective，**常闭**（`TRUE`=无遮挡，`FALSE`=遮挡） |
| `%I1.0` | `I_启动按钮` | `Bool` | `Start` | 常开按钮（按下为 `TRUE`） |
| `%I1.1` | `I_复位按钮` | `Bool` | `Reset` | 常开按钮（按下为 `TRUE`） |
| `%I1.2` | `I_停止按钮` | `Bool` | `Stop` | **常闭**按钮（未按 `TRUE`，按下 `FALSE`） |
| `%I1.3` | `I_急停按钮` | `Bool` | `Emergency stop` | **常闭**急停（释放 `TRUE`，拍下 `FALSE`） |
| `%I1.4` | `I_自动模式旋钮` | `Bool` | `Auto` | 选择开关（Auto 位为 `TRUE`） |
| `%I1.5` | `I_仿真运行中` | `Bool` | `FACTORY I/O (Running)` | 仿真运行态指示 |

### 3.2 数字量 / 字量输出（`IO_FIO_Outputs`）

| PLC 地址 | TIA 符号名 | 类型 | Factory I/O 标签 | 执行器功能 |
|---|---|---|---|---|
| `%Q0.0` | `Q_入口测高传送带` | `Bool` | `Conveyor entry` | 入口测高滚筒传送带 |
| `%Q0.1` | `Q_移载机进料滚筒` | `Bool` | `Load` | 链式移载机进料滚筒 |
| `%Q0.2` | `Q_移载机退料滚筒` | `Bool` | `Unload` | 链式移载机退料滚筒 |
| `%Q0.3` | `Q_移载机左横移` | `Bool` | `Transf. left` | 链式移载机左向链条（低件通道） |
| `%Q0.4` | `Q_移载机右横移` | `Bool` | `Transf. right` | 链式移载机右向链条（高件通道） |
| `%Q0.5` | `Q_左出料传送带` | `Bool` | `Conveyor left` | 左出料传送带（低件通道） |
| `%Q0.6` | `Q_右出料传送带` | `Bool` | `Conveyor right` | 右出料传送带（高件通道） |
| `%Q0.7` | `Q_启动指示灯` | `Bool` | `Start light` | 柜门启动灯 |
| `%Q1.0` | `Q_复位故障灯` | `Bool` | `Reset light` | 柜门复位/故障灯 |
| `%Q1.1` | `Q_停止指示灯` | `Bool` | `Stop light` | 柜门停止灯 |
| `%QW30` | `QW_分拣总计数` | `Int` | `Counter` | 柜门数字显示屏总分拣计数 |

---

## 4. `DB_FIO_Telemetry` 非优化遥测偏移表（32 字节）

| 字节偏移 | 变量名 | 类型 | 说明 |
|---|---|---|---|
| `0.0..0.7` | `bSafetyOk`, `bRunning`, `bFault`, `bEStopOk`, `bSensorConflict`, `bTimeoutFault`, `bAutoMode`, `bFioRunning` | `Bool`×8 | 安全与故障标志位 |
| `1.0..1.7` | `rawHigh`, `rawLow`, `rawPallet`, `rawLoaded`, `rawLeftEntry`, `rawLeftExit`, `rawRightEntry`, `rawRightExit` | `Bool`×8 | 物理输入传感器原始状态 |
| `2.0..2.7` | `outConvEntry`, `outLoad`, `outTransfLeft`, `outTransfRight`, `outConvLeft`, `outConvRight`, `outStartLight`, `outResetLight` | `Bool`×8 | 物理输出执行器命令 |
| `3.0..3.7` | `rawStartBtn`, `rawStopBtnNC`, `rawResetBtn`, `outStopLight`, `bWaitReset`, `bMotionPermissive`, `bLeftEntryDet`, `bRightEntryDet` | `Bool`×8 | 按钮/联锁/极性归一化检测态 |
| `4` | `iStep` | `Int` | `0=IDLE, 10=FEED_MEASURE, 30=SORT_LEFT, 40=SORT_RIGHT, 99=FAULT` |
| `6` | `wStatus` | `Word` | `16#0000` 正常 / `16#7000` 待机 / `16#8401` 超时 / `16#8402` 急停 / `16#8403` 传感器冲突 |
| `8` | `diHighCount` | `DInt` | 高件分拣累计（右通道） |
| `12` | `diLowCount` | `DInt` | 低件分拣累计（左通道） |
| `16` | `diTotalCount` | `DInt` | 分拣总计数（与 `%QW30` 同步） |
| `20` | `diFaultCount` | `DInt` | 累计进入故障态次数 |
| `24` | `diScanHeartbeat` | `DInt` | OB1 扫描周期心跳计数 |
| `28` | `wLastFaultCode` | `Word` | 最近一次锁存故障码 |
| `30` | `iLastPartType` | `Int` | 最近检测工件类型（`0=未检, 1=低件, 2=高件`） |

---

## 5. 三类现场故障注入与验收操作规程

1. **故障场景 1：运行中拍急停（`0x8402`）**
   - 动作：分拣运行中点击 3D 电柜红色急停按钮 `Emergency stop`（`%I1.3` 变 `FALSE`）。
   - 预期：`FB_DualEStopInterlock` 与 `FC_FIO_OutputMap` 立即切断全部 7 路运动执行器（`%Q0.0..%Q0.6 = FALSE`），`iStep = 99`，`wStatus = 16#8402`，`Reset light` 亮。
   - 恢复：旋出急停按钮（`%I1.3 = TRUE`），若链式移载台上残留半途工件先清理，再按柜门 `Reset` 复位安全继电器与顺控故障码，随后按 `Start` 恢复连续分拣。
2. **故障场景 2：传送/移载卡料超时保护（`0x8401`）**
   - 动作：在工件进入测高或横移阶段时，在 Factory I/O 中对 `Loaded`（或 `At left entry` / `At right entry`）右键注入 `Always Off`（断开故障）或手动按住工件阻挡超过 `8s`。
   - 预期：8s 超时定时器到期后锁存 `wStatus = 16#8401`，`bTimeoutFault = TRUE`，`iStep = 99`，所有传送带与移载机安全停机。
   - 恢复：取消传感器故障注入（恢复正常）并清理滞留工件，按 `Reset` 清故障锁存，再按 `Start` 恢复运行。
3. **故障场景 3：传感器逻辑矛盾 / 断线冲突（`0x8403`）**
   - 动作：在 Factory I/O 中对 `High sensor` 左键注入 `Always On`（高位遮挡而低位 `Low sensor` 未遮挡，持续 `>= 200ms`）。
   - 预期：立即判定传感器信号矛盾/断线，锁存 `wStatus = 16#8403`，`bSensorConflict = TRUE`，`iStep = 99`，安全停机且带故障条件时拒绝带病复位。
   - 恢复：取消 `High sensor` 的 `Always On` 注入（故障排除），按 `Reset` 成功复位回 `iStep = 0`，按 `Start` 恢复分拣。
