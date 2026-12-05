---
name: tia-cpu-and-spec
description: >
  离线 S7-1200/1500 CPU 选型、工程 JSON Spec 确定性校验、G5 功能安全人工门控与下载审批交接规范（源自 renanlido/tia-harness & BetterTIA/watch）。
---

# tia-cpu-and-spec — CPU 选型、Spec 校验与安全部署交接

本 Skill 把工程前期的“硬件选型 → Spec 静检”和后期的“审批交接 → 受控下载”收口成可验证的门控流程。

## 1. 阶段一：离线 CPU 选型（不连 TIA）

当用户只描述工艺需求（I/O 点数、安全等级、运动轴数、R/H 冗余、网口数量、是否需要 PLC Web API）而未指定具体型号时：

1. 调用 `d_analyze({ action: "cpu_select", io_count, safety, motion_axes, redundancy, pn_ports, memory_kb, web_api, compact })`。
2. 输出推荐主型号、`OrderNumber:<MLFB>/V<fw>` 格式 `TypeIdentifier` 与备选型号。
3. **严禁直接把离线参考表当本机最终订货号**：连上 TIA 后调用 `d_call(server: "b", tool: "SearchHardwareCatalog", arguments: { query: "<MLFB>" })` 核实本机目录实际支持的固件版本（例如 V20 常见 V3.1/V4.0）。

## 2. 阶段二：离线 Spec 校验（不连 TIA）

在调用 `ScaffoldProject` 或批量建站建块前，先对工程规格 JSON 运行：

```text
d_analyze({ action: "validate_spec", spec: { ... } })
```

校验规则覆盖：
- `PROJECT_NAME_REQUIRED` / `DEVICES_REQUIRED`：基本结构完备性
- `UNIQUE_NAMES` / `UNIQUE_IPS`：设备名、块名、IPv4 唯一性
- `ORDER_NUMBER_FORMAT`：`OrderNumber:<MLFB>/V<fw>` 严格格式
- `SUBNET_CONSISTENCY`：同一 PROFINET 子网前 24 位网段一致性提醒
- `LANGUAGE_BY_FAMILY`：例如 S7-1200 禁止指定 `STL`
- `G5_SAFETY_HUMAN_GATE`：命中 F-CPU 或 `F_LAD` / `F_FBD` / `F_DB` 时立即标出安全门控警告

## 3. 阶段三：G5 安全门控与部署交接（Human-in-the-Loop）

遵循以下不可逾越的安全边界（Gates vs Guards）：

- **自动守卫（Guards）**：编译 0 Errors/0 Warnings、`dry-run` 预检、F-Safety 块默认阻断覆写（`allow_safety_overwrite: false`）、`allowedOnlineTargets` / `D_ALLOWED_ONLINE_TARGETS` IP 白名单护栏。
- **人工门控（Gates — 禁止 AI 自主越过）**：
  1. 首次连接的 Openness 授权弹窗 / 证书信任窗 / 机密组态密码
  2. 下载到实体 PLC 或触发 CPU STOP（`allow_cpu_stop`）
  3. **F-Safety 功能安全逻辑（G5）**：AI 可做只读审计，**严禁**在未经持证安全工程师显式批准下写入或下载 F 块（`allow_safety_overwrite: true` 仅作人工确认后的显式解锁开关）。
  4. **在线快照边界（BetterTIA 实测经验）**：对运行中 DB 做在线快照会把离线工程标记为已修改（且不会对 Fail-Safe DB 放行明文读值）；切勿在不保存确认的情况下误判工程脏状态。

需要向用户提交下载审批时，可使用内置 MCP Prompt `tia_handoff_deploy` 生成标准化审批交接单。
