'use strict';
/*
 * gateway/lib/user_actions.js — 结构化「人工介入」错误分类器。
 *
 * Openness 是无界面的，证书信任、机密组态密码、Openness 安全授权窗、低完整性程序集加载失败等
 * 无法由 MCP 自动完成或重试解决。命中这些场景时在失败响应中附加：
 *   needs_user_action: true, user_action: { code, title, why_mcp_cannot_do_it, steps, retry, ai_instruction }, user_message
 * 未命中任何规则时保持原载荷原样返回，绝不污染其他错误结构。
 */

function makeGuide(code, title, why, steps, retry) {
  return {
    code,
    title,
    why_mcp_cannot_do_it: why,
    steps,
    retry,
    ai_instruction:
      '不要自动重试、猜测密码或尝试绕过 TIA 的安全机制；先向用户说明 user_action.steps，等用户确认完成后再重试一次。',
  };
}

const USER_ACTION_RULES = [
  {
    code: 'trust_plc_certificate',
    match: (lower) => lower.includes('not trusted') || (lower.includes('certificate') && lower.includes('trust')),
    guide: () =>
      makeGuide(
        'trust_plc_certificate',
        'TIA 需要人工信任 PLC 证书',
        'TIA 的「设备未受信任」对话框只能由用户在界面点击，Openness 没有提供信任证书的 API。',
        [
          '在 TIA 中打开当前工程（与 MCP 连接的必须是同一个工程）。',
          '菜单「在线」→「转到在线」。',
          'PG/PC 接口选择实际网卡（Windows 网卡描述如 Intel/Realtek/MediaTek 或 PLCSIM Virtual Ethernet Adapter，勿填 WLAN/以太网别名）。',
          '若出现「设备未受信任 / Certificate not trusted」，点击「信任 / Trust」；若同时提示机密 PLC 组态数据密码，一并输入。',
          '完成后保持在线或转离线，再通知助手重试。',
        ],
        '用户确认已信任证书后，重新调用在线或下载工具。'
      ),
  },
  {
    code: 'enter_plc_secret_password',
    match: (lower) =>
      lower.includes('confidential plc configuration data') ||
      lower.includes('password for confidential') ||
      (lower.includes('password') && lower.includes('plc configuration')),
    guide: () =>
      makeGuide(
        'enter_plc_secret_password',
        'PLC 需要机密组态数据密码',
        '机密 PLC 组态数据密码只能由用户在 TIA 的 CPU 属性中输入，或由用户显式提供给下载参数；MCP 绝不猜测密码。',
        [
          '在 TIA 设备视图中打开 CPU → 属性 →「防护与安全」→「保护 PLC 组态数据」，输入或设置密码并确认。',
          '如通过 d_download 下载，请用户明确提供 password / plc_master_secret_password（以及可选 module_read_password / module_write_password）。',
          '若刚在 TIA 界面修改密码或保护开关，请先执行硬件编译与下载。',
        ],
        '用户输入密码或确认提供下载密码参数后，重新调用编译或 d_download。'
      ),
  },
  {
    code: 'select_pc_interface',
    match: (lower) => lower.includes('pc interface') && lower.includes('not found') && !lower.includes('target interface'),
    guide: () =>
      makeGuide(
        'select_pc_interface',
        'TIA 不认识该 PG/PC 接口名',
        'TIA 的 PN/IE 接口名来自网卡硬件描述（InterfaceDescription），而非 Windows 连接别名；MCP 不会替用户猜测网卡。',
        [
          '在网关 A 上可用 d_call(server="a", tool="list_windows_network_adapters") 查看网卡 InterfaceDescription；或在 B 上查看 CheckDownloadReadiness 的 downloadRoutes。',
          '将完整网卡描述传给 d_download 的 pc_interface_name（例如 "Siemens PLCSIM Virtual Ethernet Adapter"），不要传 WLAN 或以太网别名。',
        ],
        '用户确认正确的 pc_interface_name 后重试。'
      ),
  },
  {
    code: 'select_target_interface',
    match: (lower) => lower.includes('target interface') && lower.includes('not found'),
    guide: () =>
      makeGuide(
        'select_target_interface',
        '目标接口 / 目标地址不正确',
        '目标接口语义随上游和 TIA 版本不同而异，且必须在用户确认后传入，MCP 不得替用户猜测目标设备。',
        [
          '上游 B（V20/V21）：d_download 的 target_interface 固定填 PLC 的 IP 地址（例如 "192.168.0.1"），不要填 "1 X1"。',
          '上游 A：V15–V20 填 PLC 的 IP 地址；V21 填 TIA「转至在线」窗口显示的目标接口名（例如 "1 X1" / "PN/IE_1"）。',
          '在 TIA「转至在线」对话框核对目标接口与 IP 后再传入。',
        ],
        '确认目标接口或 IP 参数后重试一次。'
      ),
  },
  {
    code: 'already_online',
    match: (lower) =>
      lower.includes('not permitted in online mode') ||
      (lower.includes('online mode') && lower.includes('not permitted')) ||
      lower.includes('请先调用 go_offline'),
    guide: () =>
      makeGuide(
        'already_online',
        'PLC 当前处于在线状态，禁止写入或改组态',
        '块写入、导入导出与硬件配置修改必须离线进行；网关不会在未告知的情况下隐式断开在线监控。',
        [
          '先调用 d_offline 转回离线状态。',
          '确认已离线后，再重新执行写入、删除或组态操作。',
        ],
        'd_offline 成功后重试原操作。'
      ),
  },
  {
    code: 'check_download_connection',
    match: (lower, raw) =>
      String(raw || '').includes('连接到模块') || lower.includes('connection to device cannot be established'),
    guide: () =>
      makeGuide(
        'check_download_connection',
        '无法连接到目标 PLC',
        'Openness 只能报告下载/连接失败，无法替用户排查物理网线、PLCSIM 状态、证书信任或宿主机网段路由冲突。',
        [
          '核对 pc_interface_name（网卡描述）与 target_interface（IP 或接口名）是否与实际网络匹配。',
          '确认 PLC/PLCSIM 已上电、IP 可达且端口 102 未被阻塞，没有其他在线监控/下载会话占用连接。',
          '若本机存在其他占据 192.168.0.0/24 的物理/虚拟网卡导致路由冲突，改用独立网段（如 192.168.250.0/24）。',
          '确认首次转在线证书已信任，并检查 TIA 对话框是否有密码或安全弹窗。',
        ],
        '排除上述连接项后，由用户确认再重新调用 d_download。'
      ),
  },
  {
    code: 'open_project',
    match: (lower, raw) =>
      String(raw || '').includes('没有打开工程') ||
      lower.includes('no opened project') ||
      lower.includes('no project is open'),
    guide: () =>
      makeGuide(
        'open_project',
        'TIA 当前没有打开工程',
        '连接或读写操作需要已打开或指定目标工程；网关不会擅自替用户切换或新建工程。',
        [
          '在 TIA Portal 中打开目标工程，或在调用 d_connect 时显式传入 project_file_path（.ap16/.ap20/.ap21 绝对路径）。',
          '确保 TIA 没有卡在欢迎页或未确认对话框中。',
        ],
        '打开工程或传入 project_file_path 后重试 d_connect。'
      ),
  },
  {
    code: 'confirm_openness_authorization',
    match: (lower) =>
      lower.includes('acknowledge the security dialog') ||
      (lower.includes('openness') && lower.includes('authorization')) ||
      (lower.includes('openness') && lower.includes('firewall')),
    guide: () =>
      makeGuide(
        'confirm_openness_authorization',
        '需要人工确认 Openness 安全授权',
        'TIA Portal 的 Openness 防火墙提示框与 Windows UAC 是 Siemens 安全机制，严禁由程序自动点击或绕过。',
        [
          '切换到桌面查看 TIA Portal 弹出的 Openness 访问授权窗口。',
          '核对请求程序路径无误后，人工点击「是，全部接受 / Yes to all」。',
          '如有 Windows UAC 提权弹窗，请人工点击「是」。',
        ],
        '用户人工完成授权后重试一次 d_connect。'
      ),
  },
  {
    code: 'tia_busy_retry',
    match: (lower) => lower.includes('targetinvocationexception'),
    guide: () =>
      makeGuide(
        'tia_busy_retry',
        'TIA Portal 瞬时忙或 COM 会话未释放',
        '当 TIA 正在编译、保存、弹着模态对话框，或上一条 Openness 会话刚被强制结束时，附加会抛出 TargetInvocationException。',
        [
          '查看 TIA Portal 窗口是否正在编译、保存或停在未关闭的弹窗（如证书/授权/登录框）。',
          '等待 10–30 秒让 TIA 恢复空闲后再操作。',
        ],
        '等待 TIA 空闲并关闭弹窗后重试一次 d_connect。'
      ),
  },
  {
    code: 'low_integrity_load_failed',
    match: (lower, raw) => {
      const s = String(raw || '');
      return (
        lower.includes('0x80131515') ||
        lower.includes('0xe0434352') ||
        lower.includes('low mandatory level') ||
        s.includes('低强制级别')
      );
    },
    guide: () =>
      makeGuide(
        'low_integrity_load_failed',
        '交付目录被标为 Low 完整性级别，.NET 拒绝加载 Openness 程序集',
        '.NET Framework 默认禁止从 Low Mandatory Level（不受信任/沙箱标记）目录加载程序集（错误 0x80131515 / 0xE0434352），需要用户执行提权命令恢复 Medium 完整性级别。',
        [
          '在普通 PowerShell 窗口对交付包目录执行以下两条命令：',
          'icacls "<交付包目录>" /grant "$env:USERNAME:(OI)(CI)F" /T /C',
          'icacls "<交付包目录>" /setintegritylevel "(OI)(CI)Medium" /T /C',
          '或重新从非受限目录解压，再运行 d_doctor 检查 integrity-level。',
        ],
        '完整性级别恢复为 Medium 后，重新运行 d_doctor 并重连。'
      ),
  },
  {
    code: 'ip_immutable_existing_device',
    match: (lower) =>
      (/rc\s*=?\s*20\b/.test(lower) && /\bip\b/.test(lower)) ||
      (lower.includes('ipaddress') && lower.includes('not supported')),
    guide: () =>
      makeGuide(
        'ip_immutable_existing_device',
        'Openness 不支持直接修改已存在设备的 IP 地址',
        'Siemens Openness API 对已存在设备修改 IPAddress 一律返回不支持（rc=20），这是底层边界限制，重试无效。',
        [
          '在 TIA Portal 设备视图/网络视图中手动修改已有设备的 PROFINET IP 地址。',
          '或者导出 CAx(AML) 文件改写 NetworkAddress / SubnetMask 后，通过 AML 导入新建设备。',
        ],
        '在 TIA 中修改 IP 或走 AML 新建设备后继续后续步骤。'
      ),
  },
];

function explainMessage(message) {
  if (message === null || message === undefined) return null;
  const raw = String(message);
  if (!raw.trim()) return null;
  const lower = raw.toLowerCase();
  for (const rule of USER_ACTION_RULES) {
    if (rule.match(lower, raw)) {
      return rule.guide();
    }
  }
  return null;
}

function collectMessagesFromSource(source, out, seen) {
  if (source === null || source === undefined) return;
  if (typeof source === 'string') {
    if (source.trim()) out.push(source);
    return;
  }
  if (source instanceof Error) {
    if (source.message) out.push(source.message);
    return;
  }
  if (Array.isArray(source)) {
    for (const item of source) collectMessagesFromSource(item, out, seen);
    return;
  }
  if (typeof source === 'object') {
    if (seen.has(source)) return;
    seen.add(source);
    if (typeof source[Symbol.iterator] === 'function') {
      for (const item of source) collectMessagesFromSource(item, out, seen);
      return;
    }
    for (const key of ['error', 'errors', 'all_messages', 'upstream', 'download', 'readiness', 'detail', 'connect']) {
      if (source[key] !== undefined && source[key] !== null) {
        collectMessagesFromSource(source[key], out, seen);
      }
    }
    if (source.opened && typeof source.opened === 'object' && source.opened.detail !== undefined) {
      collectMessagesFromSource(source.opened.detail, out, seen);
    }
    if (source.result && typeof source.result === 'object' && source.result.detail !== undefined) {
      collectMessagesFromSource(source.result.detail, out, seen);
    }
    return;
  }
  out.push(String(source));
}

function explainAny(messages) {
  if (messages === null || messages === undefined) return null;
  if (typeof messages === 'string') return explainMessage(messages);
  const collected = [];
  collectMessagesFromSource(messages, collected, new WeakSet());
  for (const msg of collected) {
    const guide = explainMessage(msg);
    if (guide) return guide;
  }
  return null;
}

function formatUserMessage(guide) {
  if (!guide) return '';
  const steps = (guide.steps || [])
    .map((s, idx) => `${idx + 1}. ${String(s).trim().replace(/[。；;.]+$/, '')}`)
    .join('；');
  return `${guide.title}：${steps}。`;
}

function attachUserAction(extra, ...messageSources) {
  if (extra && typeof extra === 'object' && !Array.isArray(extra) && extra.needs_user_action !== undefined) {
    return extra;
  }
  const guide = explainAny(messageSources);
  if (!guide) return extra;
  const base = extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {};
  return {
    ...base,
    needs_user_action: true,
    user_action: guide,
    user_message: formatUserMessage(guide),
  };
}

function enrichFailureResult(res, helpers) {
  if (!res || !helpers) return res;
  const { textOf, isToolFailure, parseLoose } = helpers;
  if (typeof isToolFailure !== 'function' || !isToolFailure(res)) return res;
  const raw = typeof textOf === 'function' ? textOf(res) : '';
  if (!raw) return res;
  const parsed = typeof parseLoose === 'function' ? parseLoose(raw) : null;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.needs_user_action !== undefined) {
    return res;
  }
  const guide = explainMessage(raw);
  if (!guide) return res;
  const userMessage = formatUserMessage(guide);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const merged = {
      ...parsed,
      needs_user_action: true,
      user_action: guide,
      user_message: userMessage,
    };
    return {
      ...res,
      content: [{ type: 'text', text: JSON.stringify(merged, null, 1) }],
    };
  }
  const addon = JSON.stringify(
    {
      needs_user_action: true,
      user_action: guide,
      user_message: userMessage,
    },
    null,
    1
  );
  return {
    ...res,
    content: [{ type: 'text', text: `${raw}\n\n${addon}` }],
  };
}

module.exports = {
  USER_ACTION_RULES,
  explainMessage,
  explainAny,
  formatUserMessage,
  attachUserAction,
  enrichFailureResult,
};
