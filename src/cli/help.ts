import { configDirectoryName } from '../common/runtime.js';
import { booleanParams, commands, flagName, paramSpec, type CommandSpec } from './commands.js';
import { deviceMethod } from '../common/device/methods.js';

interface FlagDoc {
  flag: string;
  hint: string;
  description: string;
  required?: boolean;
}

/** 单个命令的帮助文档；RPC 命令由命令表与方法 schema 派生，管理命令手写。 */
export interface CommandDoc {
  command: string;
  summary: string;
  flags: FlagDoc[];
  examples: string[];
  notes: string[];
  /** 查询命令接受的可选位置参数。 */
  positional?: string;
}

const BIN = 'endlesst-cli';

export const groups: Array<{ name: string; section: string; summary: string }> = [
  { name: 'bench', section: '设备与连接', summary: '真机采集、断线续读、对比和协作' },
  { name: 'access', section: '设备与连接', summary: '在现场管理板卡档案与客户端授权' },
  { name: 'device', section: '设备与连接', summary: '配对、选择 Terminal，查看身份和能力' },
  { name: 'cloud', section: '设备与连接', summary: '管理 Cloud、账号和设备归属' },
  { name: 'connection', section: '设备与连接', summary: '保持和检查可复用的设备连接' },
  { name: 'profile', section: '设备与连接', summary: '读写设备调试档案' },
  { name: 'host', section: '执行与交互', summary: '执行宿主机命令、打开 shell 或传文件' },
  { name: 'ssh', section: '执行与交互', summary: '经 Terminal 连接 SSH 主机、执行命令或传文件' },
  { name: 'telnet', section: '执行与交互', summary: '经 Terminal 打开 Telnet 会话' },
  { name: 'tcp', section: '执行与交互', summary: '转发 Terminal 网络中的 TCP 端口' },
  { name: 'job', section: '执行与交互', summary: '查询执行状态、读取日志或取消任务' },
  { name: 'session', section: '执行与交互', summary: '列出或加入现有会话' },
  { name: 'serial', section: '现场设备', summary: '连接串口，读写数据、等待匹配或执行命令' },
  { name: 'power', section: '现场设备', summary: '查询和设置智鸟插座的供电状态' },
  { name: 'hid', section: '现场设备', summary: '操作 CH9329 键鼠及校准' },
  { name: 'matter', section: '现场设备', summary: '配对 Matter 设备并查询或控制其功能' },
  { name: 'media', section: '现场设备', summary: '采集图像和音视频' },
  { name: 'computer', section: '现场设备', summary: '按目标截图、操作键鼠和等待画面变化' },
  { name: 'desktop', section: '现场设备', summary: '列出窗口、截图和操作控件' },
  { name: 'wechat', section: '现场设备', summary: '将 Windows 微信通知转交本机 Orca Bot' },
  { name: 'schema', section: 'CLI 自身', summary: '查询机器可读的命令目录和参数定义' },
  { name: 'help', section: 'CLI 自身', summary: '查看命令或专题帮助' },
  { name: 'update', section: 'CLI 自身', summary: '检查或安装 CLI 更新' },
  { name: 'skill', section: 'CLI 自身', summary: '安装配套 Agent Skill' },
  { name: 'completion', section: 'CLI 自身', summary: '生成 shell 补全脚本' },
];

const f = (flag: string, hint: string, description: string, required = false): FlagDoc => ({ flag, hint, description, ...(required ? { required } : {}) });
const tokenFlags = [
  f('--token-prompt', '', '交互输入秘钥（隐藏回显）'),
  f('--token-stdin', '', '从 stdin 读取秘钥'),
];
const doc = (command: string, summary: string, flags: FlagDoc[] = [], examples: string[] = [], notes: string[] = [], positional?: string): CommandDoc =>
  ({ command, summary, flags, examples, notes, ...(positional ? { positional } : {}) });

/** 非 RPC 命令的手写文档；惰性构造，因专题表在其后定义。 */
const managed = (): CommandDoc[] => [
  doc('bench view', '在本机浏览器查看远程板卡快照，Ctrl+C 结束', [
    f('--id', '<UUID>', '调试档案 ID', true), f('--input', '<文件>', '基线采集文件')]),
  doc('bench capture', '采集串口与画面到私有目录，可从前次游标续读', [
    f('--id', '<UUID>', '调试档案 ID', true), f('--output', '<目录>', '本地存放目录', true), f('--input', '<文件>', '上次采集文件')]),
  doc('bench check', '从上次游标只读复测，按串口新输出判定，通过时退出码为 0', [
    f('--device', '<名称或 ID>', '明确指定已配对设备', true), f('--id', '<UUID>', '调试档案 ID', true),
    f('--input', '<文件>', '上次采集文件', true), f('--output', '<目录>', '私有复测目录', true),
    f('--expect', '<原文>', '必须出现的成功标记，按字面匹配', true),
    f('--pattern', '<原文>', '不能出现的故障标记，按字面匹配', true),
    f('--require-frame', '', '缺少本次视频帧时不通过，不判定画面内容'),
    f('--notify-port', '<端口>', '异常时向本机 127.0.0.1 的 /regression 发送脱敏通知')],
    [], ['只采一次。未通过或证据不足退出 1。检查 status、reason 和 notification，原始样本仅保留在输出目录。']),
  doc('bench compare', '对照同一板卡的两次采集，输出脱敏摘要', [
    f('--input', '<文件>', '基线采集文件', true), f('--to', '<文件>', '复测采集文件', true), f('--pattern', '<文本>', '故障特征原文')]),
  doc('bench prune', '按天数和总容量清理本地采集记录，默认只预览', [
    f('--output', '<目录>', '采集目录', true), f('--days', '<天>', '保留天数', true),
    f('--max-mib', '<MiB>', '容量上限', true), f('--apply', '', '实际删除预览中的过期采集文件')]),
  doc('bench status', '查看板卡的当前控制者与到期时间', [f('--id', '<UUID>', '调试档案 ID', true)]),
  doc('bench claim', '申请或续期串口、键鼠和电源控制权', [f('--id', '<UUID>', '调试档案 ID', true), f('--duration-ms', '<毫秒>', '1000 至 900000，默认 60000')]),
  doc('bench release', '释放板卡控制权', [f('--id', '<UUID>', '调试档案 ID', true)]),
  doc('access takeover', '现场接管串口和电源控制权', [f('--id', '<UUID>', '调试档案 ID', true), f('--duration-ms', '<毫秒>', '默认 60000')]),
  doc('access release', '释放现场控制权', [f('--id', '<UUID>', '调试档案 ID', true)]),
  doc('access invite', '在本机签发限时邀请（建议通过管道交付）', [f('--input', '<JSON文件|->', '指定 direct、mode 和 policy', true)]),
  doc('access list', '在本机查看已授权客户端及待使用邀请'),
  doc('access revoke', '在本机撤销邀请或授权', [f('--name', '<ID>', '邀请或授权 ID', true)]),
  doc('access profiles', '列出现场调试档案'),
  doc('access configure', '在现场保存板卡档案', [f('--input', '<JSON文件|->', '包含 target 的 JSON 文件', true)]),
  doc('device status', '检查设备身份、连接和可用能力',
    [f('--detail', '', '同时查询服务健康、权限和文件传输目录')],
    [`${BIN} device status`, `${BIN} device status --detail --json`],
    ['在 Terminal 选择“让 Agent 连接”，再用 device connect --invite-stdin 接受邀请。未绑定账号的设备使用 P2P，绑定后可使用中继。', 'transport 报告实际的 direct、p2p、turn 或 relay；connection 显示直连/TURN 尝试次数、候选类型、回落原因、建连耗时及 Cloud 中继额度，rpcLatencyMs 包含本次 RPC 握手与往返耗时。']),
  doc('serial watch', '持续输出串口事件，每行一条 NDJSON（含 base64 原始字节）',
    [f('--port', '<串口>', '串口名', true), f('--duration-ms', '<毫秒>', '持续时间，缺省一直输出直到 Ctrl+C')],
    [`${BIN} serial watch --port COM3 --duration-ms 10000`]),
  doc('wechat relay', '从 Windows Terminal 读取微信通知并触发本机 Orca Bot',
    [f('--orca-bot', '<名称或 ID>', '通过本机 Orca CLI 投递', true),
      f('--orca-command', '<可执行文件>', 'Orca CLI 路径，仅用于 --orca-bot'),
      f('--orca-home-chat', '', '在 Bot 主聊天中投递，仅用于 --orca-bot'),
      f('--local-webhook-port', '<端口>', '监听本机 127.0.0.1 上的微信 Webhook，0 表示随机端口，仅用于 --orca-bot'),
      f('--token-env', '<变量>', '读取 Windows 接收队列与本地 Webhook 的 Bearer 凭据，默认 ENDLESST_WECHAT_RELAY_TOKEN'),
      f('--terminal-port', '<端口>', 'Windows Terminal 上的回环接收端口，默认 17346'),
      f('--device', '<设备>', '已配对的 Windows Terminal 设备 ID 或名称'),
      f('--cloud', '<名称>', '选择设备所属 Cloud'), f('--transport', '<auto|p2p|turn|relay>', '连接到 Terminal 的传输方式'),
      f('--stun-server', '<主机:端口>', '覆盖 Cloud 下发的 STUN 地址'), f('--json', '', '以 NDJSON 输出监听和投递回执')],
    [`${BIN} wechat relay --device dev-0123456789abcdef --orca-bot "微信收件箱" --orca-home-chat --local-webhook-port 17347 --json`],
    ['Windows 上由 Terminal 在回环接收采集器的通知。Ubuntu CLI 使用已配对的设备连接读取通知。',
      'Orca 接受投递后才确认消息。按 Ctrl+C 停止。']),
  doc('skill install', '安装配套 Skill 到 Claude Code / Codex 的用户技能目录',
    [f('--client', '<codex|claude|all>', '目标客户端，默认 all')],
    [`${BIN} skill install`, `${BIN} skill install --client claude`],
    ['已存在且被你修改过的同名文件不会被覆盖。WorkBuddy 等通用 skills 生态用：npx skills add endless-sky-tech/endless-terminal -g']),
  doc('device set-key', '验证并保存新的设备秘钥（秘钥轮换后使用）',
    [f('--name', '<名称>', '已保存的条目名', true), ...tokenFlags, f('--token-env', '<变量>', '读取环境变量中的秘钥')],
    [`${BIN} device set-key --name dev-3f9c2a1b8e04d572 --token-prompt`]),
  doc('device list', '列出本机已配对设备，或查询指定 Cloud 中可用的设备',
    [f('--cloud', '<名称>', '查询该 Cloud 中的设备。游客只显示本机已配对设备')],
    [`${BIN} device list --json`, `${BIN} device list --cloud cloud --json`]),
  doc('device select', '设置默认设备', [f('--name', '<名称>', '已保存的条目名', true)], [`${BIN} device select --name office`]),
  doc('device remove', '删除本机的设备配对条目', [f('--name', '<名称>', '已保存的条目名', true)], [`${BIN} device remove --name office`]),
  doc('device audit', '查看最近的 RPC 审计（只含方法与字段名，不含载荷）',
    [f('--limit', '<数量>', '返回条数，1–500，默认 100')], [`${BIN} device audit --limit 100 --json`]),
  doc('cloud add', '验证并保存 Cloud',
    [f('--name', '<名称>', 'Cloud 条目名', true), f('--url', '<ws(s)://地址>', '自定义 Cloud 地址；远程 Cloud 必须 wss://'),
      f('--official', '', '使用内置官方 Cloud（与 --url 互斥）'), ...tokenFlags],
    [`${BIN} cloud add --name official --official`, `${BIN} cloud add --name ecs --url wss://cloud.example.com --token-prompt`],
    ['官方游客模式无需 Cloud token，使用设备秘钥证明；会员使用个人登录。自有 Cloud 可使用部署者 token。']),
  doc('cloud list', '查看已保存的 Cloud', [], [`${BIN} cloud list --json`],
    ['查看指定 Cloud 中的设备请用 device list --cloud <名称>。']),
  doc('cloud login', '通过 Casdoor 浏览器授权登录会员云，安全保存用户凭据',
    [f('--name', '<名称>', '已保存或新建的 Cloud 条目，默认 cloud'), f('--url', '<wss://地址>', '新建自定义会员云地址'), f('--official', '', '新建官方 Cloud 条目')],
    [`${BIN} cloud login`, `${BIN} cloud login --name cloud --url wss://cloud.example.com`],
    ['按终端提示完成授权后，执行 device connect 连接账号设备。']),
  doc('cloud logout', '撤销当前客户端并立即断开其连接，再清除本机登录', [f('--name', '<名称>', 'Cloud 条目名，仅一个时可省略')], [`${BIN} cloud logout --name cloud`]),
  doc('cloud account', '查看会员套餐、有效期、额度与设备归属', [f('--cloud', '<名称>', '已登录的会员云，仅一个时可省略')], [`${BIN} cloud account --cloud cloud --json`]),
  doc('cloud claim', '凭 Terminal 本机配对码绑定设备到当前账号',
    [f('--cloud', '<名称>', '已登录的会员云，仅一个时可省略'), f('--device', '<dev-…>', '设备 ID', true), f('--pairing-code', '<八位配对码>', 'Terminal 本机显示的配对码', true)],
    [`${BIN} cloud claim --cloud cloud --device dev-3f9c2a1b8e04d572 --pairing-code A1B2C3D4`]),
  doc('cloud remove', '删除 Cloud 条目', [f('--name', '<名称>', 'Cloud 条目名', true)], [`${BIN} cloud remove --name ecs`]),
  doc('device connect', '接受邀请、连接账号设备或凭设备秘钥配对',
    [f('--invite-stdin', '', '从标准输入读取 Terminal 邀请，邀请自带目标和凭据'),
      f('--device-name', '<名称>', '账号中唯一的设备名称；与 --device 互斥'), f('--device', '<dev-…>', '设备 ID，可在高级连接设置获取'), f('--cloud', '<名称>', '已保存的 Cloud，仅一个时可省略'),
      f('--as', '<条目名>', '保存的条目名；账号设备默认 terminal，游客默认 deviceId'), f('--transport', '<auto|p2p|turn|relay>', 'Transport; auto tries P2P, TURN, then Cloud relay. Relay requires a bound device account.'),
      f('--stun-server', '<主机:端口>', '覆盖 Cloud 下发的 STUN 地址'), ...tokenFlags],
    [`${BIN} device connect --invite-stdin`, `${BIN} device connect --device-name "办公室电脑" --as office`],
    ['邀请仅可使用一次，10 分钟内有效。邀请模式可另用 --as 和 --transport。账号设备需先 cloud login，唯一设备会自动选中。成功连接后设为默认设备。']),
  doc('connection start', '保持设备连接，后续命令复用同一条控制隧道',
    [f('--device', '<名称|设备ID>', '只常驻此设备，缺省全部 Cloud 设备条目'), f('--cloud', '<名称>', '选择设备所属 Cloud')], [`${BIN} connection start --device office`]),
  doc('connection stop', '停止常驻连接', [], [`${BIN} connection stop`]),
  doc('connection status', '查看常驻连接状态（状态文件与日志在 CLI 配置目录）', [], [`${BIN} connection status --json`]),
  doc('update', '检查并升级 endlesst-cli（下载、校验并替换当前独立可执行文件）',
    [f('--check', '', '只检查是否有新版本，不安装'), f('--to', '<版本>', '安装指定版本（含回退）'), f('--json', '', '以 JSON 输出结果')],
    [`${BIN} update --check`, `${BIN} update`, `${BIN} update --to 3.1.0`],
    ['独立版在日常命令中按天检查新版，--json 将 cli.update.available 事件写入 stderr；ENDLESST_NO_UPDATE_CHECK=1 可关闭主动提醒。',
      '默认优先 AtomGit，网络不可用时尝试 GitHub；环境变量 ENDLESST_RELEASE_BASE 可指定自有下载渠道。',
      '安装包的 SHA-256 必须与发布清单一致才会安装；只支持独立可执行发行版，源码目录运行（git checkout）时拒绝，请 git pull 后重新构建。',
      '若有常驻连接，升级后请用 connection stop 停止，再用 connection start 启动新版本。']),
  doc('completion bash', '输出 shell 补全脚本', [],
    [`source <(${BIN} completion bash)`, `echo 'source <(${BIN} completion bash)' >> ~/.bashrc`],
    ['目前支持 bash；补全命令、子命令、选项及枚举取值（如 --line-ending）。']),
  doc('schema', '查询机器可读的命令目录或单个命令的调用约定', [],
    [`${BIN} schema`, `${BIN} schema serial`, `${BIN} schema power set`], [], '[命令路径]'),
  doc('help', '查看命令或专题帮助', [],
    [`${BIN} help serial`, `${BIN} help serial exec`, `${BIN} help input`],
    [`专题：${topicNames().join('、')}`], '[命令|专题]'),
];

const notesFor: Record<string, string[]> = {
  'tcp forward': ['默认监听 127.0.0.1；目标连接从 Terminal 所在网络发起。Ctrl+C 关闭监听和子流。', 'RTSP 需要客户端使用 TCP 交织，例如 ffmpeg -rtsp_transport tcp；此命令不转发 UDP。', '输出实际 transport 和双向字节；max-relay-bytes 限制 RPC 帧字节，不是 Cloud 账单。'],
  'host exec': ['默认运行期限 600000 ms；--run-timeout-ms 独立于单次 RPC 的 --request-timeout-ms。', '--stdin-file <文件|-> 发送二进制并关闭 stdin；--shell none 配合 --program 和 --args JSON 数组。', '--background 返回任务 ID；job status/logs/cancel 用于查询和取消，断连后先查询，不要重发升级。', '--output-encoding auto 使用宿主机代码页；base64 保留字节，--raw 直接写 stdout/stderr。'],
  'host upload': ['--source 为本地文件，--destination 为 Terminal 上允许目录内的绝对路径。', '--resume 校验前缀并按偏移续传；--overwrite 在完整 SHA256 校验后替换目标。'],
  'host download': ['--source 为 Terminal 绝对路径，--destination 为本地文件。--resume 校验源文件与已下载前缀。'],
  'ssh upload': ['经 Terminal 内置 SFTP 上传，认证方式同 ssh exec；目标必须提供 SFTP。', '需要已核对指纹；--resume 校验前缀，--overwrite 要求服务端支持原子重命名扩展。'],
  'ssh download': ['经 Terminal 内置 SFTP 下载，认证方式同 ssh exec；目标必须提供 SFTP。'],
  'matter pair': ['先在 iPhone“家庭”完成入网，再在配件设置开启配对模式，使用新生成的共享码。', '只支持已入网设备的 IP 配对；共享码用 --input - 或本机受保护的 JSON 文件提供。'],
  'matter watch': ['单次长轮询，revision 取上次 list/watch 的结果；下一次调用继续使用返回的 revision。'],
  'matter remove': ['设备必须在线；撤销 Terminal 的 Fabric 后才清理本地身份，不影响其他控制器的配对。'],
  'session attach': ['加入现有 SSH、Telnet 或宿主机 shell；退出只移除本端，最后一端退出才关闭连接。', '串口使用 serial watch/write，视频使用 media stream/capture。'],
  'serial connect': ['CLI 退出后连接仍由服务端持有；其他客户端可通过同一命令加入共享会话。'],
  'serial write': ['默认不追加换行；发送二进制用 --encoding hex|base64 或 --binary-file <文件|->。'],
  'serial read': ['游标语义见 `endlesst-cli help serial-cursor`；结果里的 nextCursor 用于增量读取。'],
  'serial wait': ['省略 --cursor 时只匹配调用之后到达的新数据；匹配历史缓冲请先 serial read 取游标。'],
  'serial exec': ['提示符匹配只说明等待条件成立，不代表设备命令退出码为 0。', '只发一个回车：--command "" --line-ending cr。'],
  'computer list': ['host 是 Windows 宿主机。被测设备使用档案编号，控制前请先 bench claim。'],
  'computer capture': ['返回 frameId 和 filePath。每次输入后请重新抓帧或用 --after-capture。'],
  'computer snapshot': ['Windows 建议传 --window-id。默认 cua，自动回退的 uia 只读。显式指定 --engine uia 允许调用控件，可能切换焦点。被测设备需要 MaaFramework。'],
  'computer batch': ['Windows 批处理默认只用 cua。两次点击间须用 wait 读回。首个失败返回 completed 和 stopped，退出码为 1。'],
  'computer click': ['先 snapshot，再用 --ref 或 --text 选择唯一元素，沿用快照引擎。坐标需要 --frame-id、--x 和 --y，Windows 默认后台。发送后请 wait 核对效果。'],
  'computer move': ['Windows 后台不能模拟真实悬停。只有明确允许移动系统光标时才能使用 --delivery foreground。'],
  'computer key': ['Windows 须用窗口截图的 --frame-id。应用不支持后台按键或组合键时停止，勿自动转前台。'],
  'computer type': ['Windows 须用窗口截图的 --frame-id。后台文本输入依赖应用支持，请回读确认。'],
  'computer wait': ['--text 或 --template 返回快照。被测设备等待需要 video.stream，按 --frame-id 比较时可用 --region。未匹配退出码为 1。'],
  'desktop capture': ['默认选择前台窗口。传入 --window-id 后通过 Windows Graphics Capture 截取指定窗口，允许失焦。', '成功后返回 filePath 和 capture.captureId。--scope desktop 与 --window-id 互斥。'],
  'desktop input': ['默认后台，坐标和键盘均使用本客户端 30 秒内最新窗口截图的 --capture-id。坐标从图片左上角算起。', 'focus、activate、move、invoke 需要显式 --delivery foreground，可能抢占前台。', '--ticks 为正数时向上滚动，负数时向下滚动。', '等待条件未匹配或回帧失败会返回非零退出码。applied=true 表示输入已送出。'],
  'media capture': ['图片默认保存到用户配置目录的 output/endlesst-terminal/，--output 指定新文件（已存在则不覆盖）。'],
  'ssh exec': ['指纹先用 ssh host-key 取得并从可信渠道核对，不要跳过校验。', '认证三选一：--ssh-password-env、--ssh-private-key-file 或 --input JSON。', '--stdin-file <文件|-> 流式发送二进制；--background 和 job status/logs/cancel 管理任务。', '--run-timeout-ms 控制执行期限；SSH 取消会请求 TERM 并关闭通道，远端进程是否退出仍需设备确认。'],
  'ssh shell': ['交互式 TTY，不支持 --json。', '认证方式同 ssh exec。'],
  'telnet shell': ['由 Terminal 建立 TCP 连接，默认端口 23；交互会话不支持 --json。', 'Telnet 为明文协议，请在可信网络使用；受 network 能力权限控制。'],
  'host shell': ['交互式 TTY，不支持 --json。'],
  'hid mouse click-at': ['ROI 截图上的点击位置必须先换算回设备屏幕坐标，不能直接把裁剪后坐标当成全屏坐标。'],
};

const examplesFor: Record<string, string[]> = {
  'power status': [`${BIN} power status --host 192.168.1.50 --json`],
  'power set': [`${BIN} power set --host 192.168.1.50 --state on --json`],
  'matter pair': [`${BIN} matter pair --input - --json`],
  'matter list': [`${BIN} matter list --json`],
  'matter read': [`${BIN} matter read --node-id <matter list 返回的编号> --endpoint-id <实际端点> --cluster-id 6 --attribute-id 0 --json`],
  'matter invoke': [`${BIN} matter invoke --node-id <节点编号> --endpoint-id <实际端点> --cluster-id 6 --command-id 1 --json`],
  'session list': [`${BIN} session list --json`],
  'session attach': [`${BIN} session attach --session-id <session list 返回的会话编号>`],
  'host exec': [`${BIN} host exec --command "Get-Location" --shell powershell`, `${BIN} host exec --command "ls -l" --cwd /var/log --device dev-3f9c2a1b8e04d572`],
  'host shell': [`${BIN} host shell --device dev-3f9c2a1b8e04d572`],
  'serial list': [`${BIN} serial list --json`],
  'serial status': [`${BIN} serial status --port COM3`],
  'serial connect': [`${BIN} serial connect --port COM3 --baud-rate 115200`, `${BIN} serial connect --port /dev/ttyUSB0 --baud-rate 115200 --answer-cursor-query`],
  'serial disconnect': [`${BIN} serial disconnect --port COM3`],
  'serial write': [`${BIN} serial write --port COM3 --data "boot" --line-ending cr`, `${BIN} serial write --port COM3 --encoding hex --data "0x7E,0x00,0xFF,0x7E"`],
  'serial read': [`${BIN} serial read --port COM3 --lines 30`, `${BIN} serial read --port COM3 --cursor <上次的 nextCursor> --source rx`],
  'serial wait': [`${BIN} serial wait --port COM3 --pattern "login:" --timeout-ms 30000`],
  'serial exec': [`${BIN} serial exec --port COM3 --command "uname -a" --expect "sh>"`, `${BIN} serial exec --port COM3 --command "" --line-ending cr --expect "sh>"`],
  'ssh host-key': [`${BIN} ssh host-key --host 192.168.1.10 --port 22`],
  'ssh exec': [`${BIN} ssh exec --host 192.168.1.10 --username root --host-key-sha256 "SHA256:<已核对指纹>" --ssh-password-env DEVICE_SSH_PASSWORD --command "uname -a"`],
  'ssh shell': [`${BIN} ssh shell --host 192.168.1.10 --username root --host-key-sha256 "SHA256:<已核对指纹>" --ssh-private-key-file ./id_ed25519`],
  'serial profile get': [`${BIN} serial profile get --port COM3`],
  'serial profile set': [`${BIN} serial profile set --port COM3 --default-line-ending cr --default-prompt-pattern "sh>"`],
  'hid config get': [`${BIN} hid config get`],
  'hid config set': [`${BIN} hid config set --input hid.json`],
  'hid keyboard press': [`${BIN} hid keyboard press --key enter`, `${BIN} hid keyboard press --key f5 --modifiers ctrl`],
  'hid keyboard combo': [`${BIN} hid keyboard combo --keys ctrl,alt,delete`],
  'hid keyboard type': [`${BIN} hid keyboard type --text "root"`, `${BIN} hid keyboard type --data-file text.txt`],
  'hid mouse move': [`${BIN} hid mouse move --dx 10 --dy -5`],
  'hid mouse click': [`${BIN} hid mouse click --button left --clicks 2`],
  'hid mouse move-to': [`${BIN} hid mouse move-to --x 800 --y 600 --width 1920 --height 1080`],
  'hid mouse click-at': [`${BIN} hid mouse click-at --x 800 --y 600 --width 1920 --height 1080`],
  'hid calibration status': [`${BIN} hid calibration status`],
  'hid calibration run': [`${BIN} hid calibration run --width 1920 --height 1080`],
  'media devices': [`${BIN} media devices`],
  'computer list': [`${BIN} computer list --json`],
  'computer capture': [`${BIN} computer capture --target host --window-id <窗口编号> --output window.jpg`],
  'computer click': [`${BIN} computer click --target <档案编号> --frame-id <帧编号> --x 50 --y 80 --after-capture`],
  'desktop windows': [`${BIN} desktop windows --process WeChat --json`],
  'desktop capture': [`${BIN} desktop capture --window-id <窗口编号> --format png --output window.png`],
  'desktop inspect': [`${BIN} desktop inspect --limit 40`],
  'desktop input': [
    `${BIN} desktop input --window-id <窗口编号> --capture-id <截图编号> --x 120 --y 80 --after-capture`,
    `${BIN} desktop input --window-id <窗口编号> --capture-id <截图编号> --x 120 --y 80 --ticks -3 --after-capture`,
    `${BIN} desktop input --window-id <窗口编号> --capture-id <截图编号> --action '{"kind":"type","text":"hello"}'`,
  ],
  'media capture': [`${BIN} media capture --output frame.png --format png`, `${BIN} media capture --device-id <media devices 所得> --region '{"x":0,"y":0,"w":640,"h":480}'`],
  'media stream start': [`${BIN} media stream start --device-id <media devices 所得> --fps 30`],
  'media stream status': [`${BIN} media stream status`],
  'media stream stop': [`${BIN} media stream stop --device-id <media devices 所得>`],
};

const commonFlags: FlagDoc[] = [
  f('--device', '<名称|设备ID>', '已配对的 Terminal 名称或设备 ID；省略时使用当前默认设备'),
  f('--cloud', '<名称>', '设备所属 Cloud；同一设备配置多个 Cloud 时指定'),
  f('--transport', '<auto|p2p|turn|relay>', '本次连接使用的传输方式'),
  f('--stun-server', '<主机:端口>', '本次连接使用的 STUN 地址'),
  f('--json', '', '使用单行 JSON 和机器可读错误，管道调用默认启用'),
  f('--full', '', '不精简调试字段（默认精简，超长结果落盘并附 artifactPath）'),
  f('--request-timeout-ms', '<毫秒>', '单次 RPC 期限，覆盖按命令估算的默认值'),
  f('--input', '<JSON文件|->', '以 JSON 文件提供参数（字段名 camelCase；命令行参数覆盖同名字段）'),
];

const topics: Record<string, { title: string; body: string[] }> = {
  input: {
    title: '输入方式',
    body: [
      '--input <JSON文件|->        以 UTF-8 JSON 对象提供参数；显式命令行参数覆盖文件中的同名字段。',
      '--data-file <文件|->        以 UTF-8 文本提供 serial write 的 data、各 exec 的 command、hid keyboard type 的 text。',
      '--binary-file <文件|->      serial write/exec 的原始字节，自动使用 base64；不能与 --data-file、--encoding 同用。',
      '--encoding utf8|base64|hex  载荷编码；hex 每段须是完整字节，0x 只允许在段首。',
      '--line-ending none|lf|cr|crlf  作用于 write/exec；write 默认 none，exec 默认 lf（可被串口 profile 覆盖），二进制模式下也原样追加。',
      '-                           表示 stdin；stdin 不能同时作为 JSON 和数据输入。',
      '布尔选项                    --clean-output / --no-clean-output，--answer-cursor-query / --no-answer-cursor-query。',
      '数组选项                    逗号分隔（--keys ctrl,c）或 JSON。',
      'SSH 认证                    优先 --ssh-password-env <变量>、--ssh-private-key-file <文件> 或 --input JSON；不要把密码写进命令行。',
      '注意                        --data / --command 的值含空格时必须整体加引号，否则多余单词会被当成子命令。',
    ],
  },
  output: {
    title: '输出与退出码',
    body: [
      '管道调用默认输出单行 JSON，交互终端可加 --json。失败时机器模式输出 {"ok":false,"error":{code,message}}；stderr 可独立读取更新或进度事件。',
      '默认精简调试字段；任一字段超长时，所有字段仍在顶层，并附加 truncated:true 与 artifactPath（完整结果文件）。--full 取回完整结果。',
      '完整 JSON 与抓帧图片保存到用户配置目录的 output/endlesst-terminal/；media capture 和 desktop capture 的 --output 可指定新文件，已存在不覆盖。',
      '退出码：0 成功；1 业务失败或等待未匹配；2 参数错误；3 通信、版本或鉴权失败。',
      'matched:false、ok:false、hit:false、非零 exitCode 均以退出码 1 返回；matched:true 只表示提示符匹配，不代表设备命令成功。',
    ],
  },
  'serial-cursor': {
    title: '串口游标与光标查询',
    body: [
      '游标是绑定串口会话的不透明字符串，须原样传回；旧数字游标、跨端口及重连后的游标会被拒绝。',
      '同一会话内收发共用游标；read/wait --source all|rx 只决定读取方向，exec 之后通常用 --source rx 续读。',
      'serial read 返回 nextCursor / oldestCursor / overflow；游标落后于 oldestCursor 时得到 overflow:true，表示部分历史已丢失。',
      'serial wait 省略 --cursor 时只匹配之后到达的新数据；匹配历史请先 read 取游标。',
      '--answer-cursor-query 让服务端自动应答设备的 ESC[6n（回 ESC[1;1R），供无 GUI 终端时 linenoise 等行编辑 shell 解除阻塞；会话级开关，对所有客户端生效。',
    ],
  },
  env: {
    title: '环境变量与配置目录',
    body: [
      'ENDLESS_TERMINAL_CONFIG_DIR 整体覆盖平台配置目录。',
      'ENDLESS_TERMINAL_CLIENT_CONFIG 单独覆盖 CLI 凭据文件 cli-servers.json。',
      `配置目录：Linux ~/.config/${configDirectoryName}（遵循 XDG_CONFIG_HOME）；macOS ~/Library/Application Support/${configDirectoryName}；Windows %APPDATA%\\${configDirectoryName}。`,
      '所有设备连接按 --device 与可选 --cloud 查找配对条目。省略时使用 device select 设置的默认设备。',
    ],
  },
};

function topicNames(): string[] { return Object.keys(topics); }
export const helpTopics = topicNames;
/** 所有命令共有的选项（补全用）。 */
export function outputMode(command: string) {
  if (['host shell', 'ssh shell', 'telnet shell', 'session attach'].includes(command)) return 'terminal';
  if (['help', 'completion bash', 'media play'].includes(command)) return 'text';
  if (['serial watch', 'tcp forward', 'wechat relay'].includes(command)) return 'ndjson';
  return 'json';
}

/** 帮助、机器目录、补全和运行时校验使用同一份有效选项。 */
export function commandOptions(item: CommandDoc): FlagDoc[] {
  const command = item.command;
  const spec = commands.find(entry => entry.command === command);
  const deviceAction = Boolean(spec) || command === 'serial watch';
  const hasTarget = ['bench capture', 'bench check', 'bench claim', 'bench status', 'bench release', 'bench view'].includes(command) || deviceAction || command === 'device status' || command === 'device audit';
  const mode = outputMode(command);
  const common = commonFlags.filter(({ flag }) => {
    if (flag === '--json') return mode === 'json' || mode === 'ndjson';
    if (flag === '--input') return deviceAction;
    if (flag === '--full') return spec && mode === 'json' && !/ (upload|download)$/.test(command);
    if (flag === '--request-timeout-ms') return spec && mode === 'json' && !/ (upload|download)$/.test(command);
    return hasTarget;
  });
  return [...item.flags, ...common.filter(option => !item.flags.some(local => local.flag === option.flag))];
}

const negatableFlags = new Set([...booleanParams].map(name => '--' + flagName(name)));
export function negativeOption(flag: string) {
  return negatableFlags.has(flag) ? '--no-' + flag.slice(2) : undefined;
}
export function optionNames(item: CommandDoc): string[] {
  return commandOptions(item).flatMap(({ flag }) => {
    const negative = negativeOption(flag);
    return negative ? [flag, negative] : [flag];
  });
}

const dataFile = (target: string): FlagDoc => f('--data-file', '<文件|->', `从 UTF-8 文件或 stdin 读取${target}`);
const binaryFile = f('--binary-file', '<文件|->', '从文件或 stdin 读取原始字节，自动使用 base64（不能与 --data-file、--encoding 同用）');
const sshAuthFlags = [
  f('--ssh-password-env', '<变量>', '从环境变量读取 SSH 密码'),
  f('--ssh-private-key-file', '<文件>', '读取私钥文件，内容经 CLI 临时送到 Terminal'),
];
/** 不在命令参数表、由 CLI 本地处理的选项。 */
const extraFlags: Record<string, FlagDoc[]> = {
  'serial write': [dataFile(' data'), binaryFile],
  'serial exec': [dataFile(' command'), binaryFile],
  'host exec': [dataFile(' command')],
  'ssh exec': [dataFile(' command'), ...sshAuthFlags],
  'ssh shell': sshAuthFlags,
  'ssh upload': sshAuthFlags,
  'ssh download': sshAuthFlags,
  ...Object.fromEntries(['capture','wait','click','drag','move','scroll','key','type'].map(op =>
    ['computer ' + op, [f('--output', '<文件>', '保存图片到新文件，输入命令需同时指定 --after-capture'),
      ...(op === 'type' ? [dataFile(' text')] : [])]])),
  'hid keyboard type': [dataFile(' text')],
  'desktop capture': [f('--output', '<文件>', '图片保存到此新文件（已存在则不覆盖），缺省保存到用户配置目录')],
  'desktop input': [f('--output', '<文件>', '把 --after-capture 返回的 JPEG 保存到此新文件')],
  'media capture': [f('--output', '<文件>', '图片保存到此新文件（已存在则不覆盖），缺省保存到用户配置目录')],
};

function toDoc(spec: CommandSpec): CommandDoc {
  const shape = (deviceMethod(spec.method)?.params as { shape?: Record<string, { isOptional?: () => boolean }> } | undefined)?.shape ?? {};
  const flags = spec.params.map(name => {
    const info = paramSpec(spec.command, name);
    // 会话命令的 port 由 CLI 解析为 sessionId，必填；其余按方法 schema 的必填性。
    const required = name === 'action' && spec.command === 'desktop input' ? false
      : name === 'operationId' && spec.command.endsWith(' exec') ? false
      : / (upload|download)$/.test(spec.command) && ['source', 'destination'].includes(name) || spec.command === 'tcp forward' && ['local', 'target'].includes(name) ? true
      : spec.command === 'job cancel' && name === 'operationId' ? true
      : name === 'port' && spec.session ? true : shape[name]?.isOptional?.() === false;
    return f(`--${flagName(name)}`, info.hint, describe(info.description, info.choices), required);
  });
  return doc(spec.command, spec.description, [...flags, ...(extraFlags[spec.command] ?? [])], examplesFor[spec.command] ?? [], notesFor[spec.command] ?? []);
}

function describe(description: string, choices?: readonly string[]): string {
  return choices ? `${description}（${choices.join('|')}）` : description;
}

let docs: CommandDoc[] | undefined;
export function commandDocs(): CommandDoc[] {
  docs ??= [...commands.map(toDoc), ...managed()];
  return docs;
}

/** 全部可被 --help / help 命中的命令名。 */
export function knownCommands(): string[] {
  return commandDocs().map(item => item.command);
}

/** 终端显示宽度：CJK 与全角字符占两列，用于对齐中英文混排的选项表。 */
function displayWidth(value: string): number {
  let width = 0;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    width += (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) ? 2 : 1;
  }
  return width;
}
const pad = (value: string, width: number): string => value + ' '.repeat(Math.max(0, width - displayWidth(value)));

function renderFlags(items: FlagDoc[]): string[] {
  const labels = items.map(item => `${item.flag}${item.hint ? ` ${item.hint}` : ''}`);
  const width = Math.min(Math.max(...labels.map(displayWidth), 0), 34);
  return items.map((item, index) => `  ${pad(labels[index], width)}  ${item.description}${item.required ? '（必填）' : ''}`);
}

function usageLine(item: CommandDoc): string {
  const required = item.flags.filter(flag => flag.required).map(flag => `${flag.flag}${flag.hint ? ` ${flag.hint}` : ''}`);
  const optional = item.flags.length > required.length ? ' [选项]' : '';
  return `  ${BIN} ${item.command}${item.positional ? ` ${item.positional}` : ''}${required.length ? ` ${required.join(' ')}` : ''}${optional}`;
}

function renderCommand(item: CommandDoc): string {
  const out = [item.summary, '', '用法：', usageLine(item)];
  if (item.flags.length) out.push('', '选项：', ...renderFlags(item.flags));
  if (item.examples.length) out.push('', '示例：', ...item.examples.map(line => `  ${line}`));
  if (item.notes.length) out.push('', '说明：', ...item.notes.map(line => `  ${line}`));
  const common = commandOptions(item).filter(option => !item.flags.includes(option));
  if (common.length) out.push('', '通用选项：', ...renderFlags(common), '', `退出码与输出约定见 ${BIN} help output。`);
  return out.join('\n');
}

function renderGroup(prefix: string, items: CommandDoc[]): string {
  const children = new Map<string, string>();
  for (const item of items) {
    const child = item.command.slice(prefix.length + 1).split(' ')[0];
    if (!children.has(child)) children.set(child, item.command === `${prefix} ${child}` ? item.summary : '查看子命令');
  }
  const width = Math.max(...[...children.keys()].map(displayWidth));
  const summary = groups.find(group => group.name === prefix)?.summary;
  return [
    summary ?? `${prefix} 命令`, '', '用法：', `  ${BIN} ${prefix} <子命令> [选项]`, '', '子命令：',
    ...[...children].map(([child, description]) => `  ${pad(child, width)}  ${description}`), '',
    `查看某个子命令：${BIN} ${prefix} <子命令> --help`,
  ].join('\n');
}

function overview(): string {
  const sections = [...new Set(groups.map(group => group.section))];
  const width = Math.max(...groups.map(group => displayWidth(group.name))) + 2;
  return [
    'endlesst-cli — 通过 Endless Terminal 控制宿主机和现场设备', '',
    '用法：', `  ${BIN} <命令> [子命令] [选项]`, '',
    '快速开始：',
    `  ${BIN} schema                          查看机器可读的命令目录`,
    `  ${BIN} device connect --invite-stdin    接受 Terminal 邀请`,
    `  ${BIN} device status                   检查已配对设备`,
    `  ${BIN} desktop windows                 查找窗口及其句柄`,
    ...sections.flatMap(section => ['', `${section}：`, ...groups.filter(group => group.section === section).map(group => `  ${pad(group.name, width)}${group.summary}`)]),
    '', '通用选项：', ...renderFlags([
      ...commonFlags.filter(flag => flag.flag !== '--input'),
      f('-h, --help', '', '显示帮助（可跟在任意命令后）'),
      f('-V, --version', '', '显示版本'),
    ]), '',
    '更多帮助：',
    `  ${BIN} <命令> --help          某个命令的选项与示例（如 serial exec --help）`,
    `  ${BIN} help <专题>            专题：${topicNames().join('、')}`,
    '  文档：https://github.com/endless-sky-tech/endless-terminal#readme',
  ].join('\n');
}

/** 命中返回帮助文本；未命中（既非命令、分组也非专题）返回 undefined。 */
export function helpFor(query: string): string | undefined {
  const target = query.trim().replace(/\s+/g, ' ');
  if (!target) return overview();
  const all = commandDocs();
  const exact = all.find(item => item.command === target);
  if (exact) return renderCommand(exact);
  const children = all.filter(item => item.command.startsWith(`${target} `));
  if (children.length) return renderGroup(target, children);
  const topic = Object.hasOwn(topics, target) ? topics[target] : undefined;
  if (topic) return [topic.title, '', ...topic.body.map(line => `  ${line}`)].join('\n');
  return undefined;
}

export function help(query = ''): string { return helpFor(query) ?? overview(); }

/** target 是否是有子命令的分组（如 serial、hid mouse）。 */
export function isCommandGroup(target: string): boolean {
  return commandDocs().some(item => item.command.startsWith(`${target} `));
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/** 未知命令的候选：编辑距离不超过 2（长命令放宽到 3）的已知命令。 */
export function suggestCommands(input: string): string[] {
  const target = input.trim().replace(/\s+/g, ' ');
  if (!target) return [];
  const candidates = [...new Set([...commandDocs().map(item => item.command), ...groups.map(group => group.name)])];
  const limit = target.length > 12 ? 3 : 2;
  return candidates
    .map(candidate => ({ candidate, score: distance(target, candidate) }))
    .filter(item => item.score <= limit)
    .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate))
    .slice(0, 3)
    .map(item => item.candidate);
}
