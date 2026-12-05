'use strict';
/*
 * gateway/lib/prompts.js — 原生 MCP Workflow Prompts（源自 #4 / #8 思路）。
 *
 * 让不读取本地 Antigravity Skills 的外部宿主（Claude Desktop / Cursor / VS Code 等）
 * 也能通过标准 prompts/list 与 prompts/get 一键拉起规范化的只读审计、影响分析与安全写块流程。
 */

const PROMPTS = [
  {
    name: 'tia_audit_project',
    title: '只读工程巡检与体检',
    description: '不修改工程的只读全量审计流程：环境体检 → 连接探测 → 工程树 → 交叉引用与诊断。',
    arguments: [
      {
        name: 'project_file_path',
        description: '可选：目标 TIA 工程绝对路径（.ap16 / .ap20 / .ap21）',
        required: false,
      },
    ],
  },
  {
    name: 'tia_safe_edit_block',
    title: '安全写块事务闭环',
    description: '带乐观并发锁与编译回滚门的标准改块流程：读块取 hash → 影响面检查 → 离线 → dry-run → 实写 → d_finish。',
    arguments: [
      {
        name: 'block',
        description: '目标块名或 Group/Sub/Name（如 FB_Motor 或 Station1/FC_Logic）',
        required: true,
      },
      {
        name: 'format',
        description: '目标格式：scl / s7dcl / xml / lad-spec（默认 scl）',
        required: false,
      },
      {
        name: 'plc',
        description: '可选：PLC 软件路径（默认 PLC）',
        required: false,
      },
    ],
  },
  {
    name: 'tia_block_impact',
    title: '改删前影响面与调用链检查',
    description: '修改或删除块/UDT/变量前检查调用链与交叉引用，避免误删或破坏引用方。',
    arguments: [
      {
        name: 'target',
        description: '目标对象路径或块名（如 FB_Valve 或 UDT_HMI_Motor）',
        required: true,
      },
      {
        name: 'plc',
        description: '可选：PLC 软件路径（默认 PLC）',
        required: false,
      },
    ],
  },
  {
    name: 'tia_diagnose_plc',
    title: '在线与 PLC Web API 统一诊断',
    description: '聚合 TIA 在线状态、PLC Web API 诊断缓冲区/符号读值/报警、以及本地审计日志。',
    arguments: [
      {
        name: 'plc_ip',
        description: '可选：PLC IP 地址（S7-1500 / S7-1200 G2 支持 Web API /api/jsonrpc）',
        required: false,
      },
      {
        name: 'plc',
        description: '可选：PLC 软件路径（默认 PLC）',
        required: false,
      },
    ],
  },
  {
    name: 'tia_code_review',
    title: '离线 PLC 代码安全与质量审查',
    description: '基于证据的静态代码审查：若为 SimaticML XML 先用 decode_xml 折叠还原逻辑，再运行 d_analyze(audit) + impact 评估。',
    arguments: [
      {
        name: 'path_or_block',
        description: '导出目录/文件路径，或待从 TIA 导出的块名',
        required: true,
      },
      {
        name: 'plc',
        description: '可选：若需从在线/打开工程导出块，指定 PLC 软件路径（默认 PLC）',
        required: false,
      },
    ],
  },
  {
    name: 'tia_handoff_deploy',
    title: '下载与投运前人工审批交接包（G5 门控）',
    description: '生成包含编译 0E/0W 证据、变更影响、F-Safety 核查、停机/回滚方案的审批交接单，获人工确认后才调用 d_download。',
    arguments: [
      {
        name: 'target_ip',
        description: '目标 PLC IP 地址或接口名（如 192.168.250.10）',
        required: true,
      },
      {
        name: 'pc_interface_name',
        description: '宿主机 PG/PC 网卡描述（如 Siemens PLCSIM Virtual Ethernet Adapter）',
        required: false,
      },
      {
        name: 'plc',
        description: '可选：PLC 软件路径（默认 PLC）',
        required: false,
      },
    ],
  },
];

function listPrompts() {
  return PROMPTS.map((p) => ({ ...p, arguments: (p.arguments || []).map((a) => ({ ...a })) }));
}

function getPrompt(name, rawArgs = {}) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const def = PROMPTS.find((p) => p.name === name);
  if (!def) {
    return { ok: false, code: -32602, message: `未知 prompt：${name}` };
  }

  for (const argSpec of def.arguments || []) {
    if (argSpec.required && (!args[argSpec.name] || !String(args[argSpec.name]).trim())) {
      return { ok: false, code: -32602, message: `Prompt "${name}" 缺少必填参数：${argSpec.name}` };
    }
  }

  let text = '';
  if (name === 'tia_audit_project') {
    const projHint = args.project_file_path
      ? `传入 project_file_path="${String(args.project_file_path).trim()}"`
      : '若 TIA 未打开工程，先询问或由用户提供 .apXX 路径';
    text = [
      '请严格按只读巡检流程审计当前 TIA Portal 工程（全程禁止写、编译、保存或下载）：',
      '1. 调用 `d_status` 与 `d_doctor` 检查独占锁、端口 8000、TIA 安装与 Openness 权限。',
      `2. 调用 \`d_connect\`（${projHint}）。`,
      '3. 调用 `d_tree` 获取完整设备与程序块结构。',
      '4. 如需排查具体块或交叉引用，优先使用 `d_read_block` 或 `d_call(GetBlocksWithHierarchy / GetCrossReferences / GetTypeInfo(includeMembers=true))`。',
      '5. 最后调用 `d_diag(mode:"audit")` 查看本地异常日志与 `chainIntegrity` 哈希链校验结果，并汇总发现与风险清单。',
    ].join('\n');
  } else if (name === 'tia_safe_edit_block') {
    const block = String(args.block).trim();
    const format = args.format ? String(args.format).trim() : 'scl';
    const plc = args.plc ? String(args.plc).trim() : 'PLC';
    text = [
      `请对块 "${block}"（plc="${plc}", format="${format}"）执行安全写块事务：`,
      '1. 先调用 `d_status` / `d_connect` 确认连接已建立。',
      `2. 调用 \`d_read_block({ block: "${block}", plc: "${plc}"${format === 'xml' || format === 's7dcl' ? `, format: "${format}"` : ', format: "xml"'} })\` 读取现状并记录返回的 \`content_hash\`（新建块则用 \`expected_hash: "absent"\`）。`,
      '3. 调用 `d_call` 查询交叉引用（如 B 的 `GetCrossReferences`）确认改动影响面。',
      '4. 调用 `d_offline` 确保处于离线状态。',
      '5. 先调用 `d_write_block`（不传 `confirm: true`）做 dry-run 预检；局部小改优先使用 `edits: [{ old_text, new_text }]` 补丁模式（dry-run 会返回 unified diff）。',
      `6. 传 \`confirm: true\`、\`expected_hash\` 与 \`read_back: true\` 执行实写（写后自动回读对比归一化改写；若块受 Know-How 保护或为库类型实例将被默认拦截）；若返回 \`needs_user_action=true\` 或 \`outcome_unknown=true\`，立即停止重试并按提示回读状态或请用户确认。`,
      `7. 检查 \`readBack\` 观察结果（必要时再 \`d_read_block\` 复核），最后调用 \`d_finish({ plc: "${plc}" })\` 完成离线→编译 0 错→保存。`,
    ].join('\n');
  } else if (name === 'tia_block_impact') {
    const target = String(args.target).trim();
    const plc = args.plc ? String(args.plc).trim() : 'PLC';
    text = [
      `请评估修改或删除 "${target}"（plc="${plc}"）前的爆炸半径：`,
      '1. 调用 `d_call` 执行 B 的 `GetBlocksWithHierarchy` 定位准确路径与软件单元归属。',
      '2. 调用 `d_call` 执行 B 的 `GetCrossReferences` 检查所有调用方与被引用 DB 成员（注意核查 `Complete` 字段是否为 true）。',
      '3. 若评估删除影响，仅允许调用 `DeletePlcBlock({ dryRun: true })` 做只读预览，严禁传 `dryRun: false`。',
      '4. 输出影响清单、风险点与建议改动顺序。',
    ].join('\n');
  } else if (name === 'tia_diagnose_plc') {
    const plc = args.plc ? String(args.plc).trim() : 'PLC';
    const ipPart = args.plc_ip
      ? `plc_ip: "${String(args.plc_ip).trim()}", include_alarms: true`
      : '如用户提供了 S7-1500/1200-G2 的 plc_ip，可加传 plc_ip、include_alarms 与 read_vars';
    text = [
      `请对 PLC（plc="${plc}"）执行统一故障诊断：`,
      `1. 调用 \`d_diag({ mode: "all", plc: "${plc}", ${args.plc_ip ? ipPart : ''} })\` 一次性获取 TIA 在线状态、PLC Web API 诊断缓冲区（若有 IP）与本地 \`d.log\` 审计尾部。`.replace(',  }', ' }'),
      `2. 若使用 PLC Web API：${ipPart}；如需读优化 DB 符号变量，通过 \`read_vars\` / \`browse_var\` 查询。`,
      '3. 若报错返回 `needs_user_action=true`（如证书未信任或需机密组态密码），立刻停下并把 `user_action.steps` 转告用户。',
    ].join('\n');
  } else if (name === 'tia_code_review') {
    const target = String(args.path_or_block).trim();
    const plc = args.plc ? String(args.plc).trim() : 'PLC';
    text = [
      `请对 "${target}" 执行基于证据的离线 PLC 代码安全与质量审查（严禁修改工程）：`,
      `1. 若 "${target}" 为本地文件或目录，直接调用 \`d_analyze({ action: "audit", file_path: "${target}" })\`；若为目录可同时调 \`d_analyze({ action: "impact", dir: "${target}" })\`。`,
      `2. 若 "${target}" 是 TIA 工程中的块名，先只读连接并调用 \`d_read_block({ block: "${target}", plc: "${plc}", format: "xml" })\`（或 s7dcl），再对导出文本调 \`d_analyze(action: "audit")\`。`,
      '3. 若是 SimaticML LAD/FBD XML，额外调用 `d_analyze({ action: "decode_xml", ... })` 折叠为带 `UId` 溯源的伪 SCL 并检查 `unfoldedParts` 告警。',
      '4. 若涉及标准访问全局 DB 绝对地址映射，可调用 `d_analyze({ action: "db_layout", ... })` 生成精确偏移表。',
      '5. 输出按严重性分级的审查报告（`error` / `warning` / `info`，含文件、块名、行号与修复建议）。',
    ].join('\n');
  } else if (name === 'tia_handoff_deploy') {
    const targetIp = String(args.target_ip).trim();
    const pcIf = args.pc_interface_name ? String(args.pc_interface_name).trim() : '<需向用户确认 PG/PC 网卡描述>';
    const plc = args.plc ? String(args.plc).trim() : 'PLC';
    text = [
      `请为目标 PLC（plc="${plc}", target_interface="${targetIp}"）准备人工审批部署交接包（G5 门控，严禁未经确认直接下载）：`,
      `1. 调用 \`d_compile({ plc: "${plc}" })\` 验证当前编译结果为 0 Errors / 0 Warnings，并检查不存在未解决的 \`pending_recovery.json\`。`,
      '2. 若涉及 F-Safety 安全块或 F-CPU，显式标出 G5 人工安全门控警告。',
      '3. 向用户展示完整审批摘要：目标 PLC/IP、PG/PC 网卡（`' + pcIf + '`）、是否允许停机（`allow_cpu_stop`）、下载后是否启动（`start_cpu_after_download`）、变更块清单与回滚方案。',
      '4. 在用户明确回复批准后，再调用 `d_download({ ..., confirm: true })` 执行下载，并记录 `d_diag` 审计结果。',
    ].join('\n');
  }

  return {
    ok: true,
    result: {
      description: def.description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text,
          },
        },
      ],
    },
  };
}

module.exports = {
  PROMPTS,
  listPrompts,
  getPrompt,
};
