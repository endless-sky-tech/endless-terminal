import { computerParams, type ComputerOperation } from '../common/device/computer.js';
export interface CommandSpec {
  command: string;
  /** canonical RPC 方法名；CLI 不再维护旧 action 别名。 */
  method: string;
  description: string;
  params: string[];
  /** 需要 sessionId：CLI 按 --port 解析；写入会加入共享会话。 */
  session?: 'writer' | 'observer' | 'member';
}

const point = ['x', 'y', 'width', 'height', 'sourceX', 'sourceY', 'sourceWidth', 'sourceHeight', 'absoluteWidth', 'absoluteHeight', 'tolerance'];

const computerDescriptions: Record<ComputerOperation, string> = {
  list: '列出获准操作的宿主机和被测设备、接口状态及控制权',
  capture: '截取 Windows 窗口或指定档案的 HDMI 画面',
  snapshot: '提取窗口控件或 HDMI 文字、模板，返回短期引用',
  batch: '按顺序等待或点击指定文字，未匹配时停止',
  wait: '等待文字、模板或被测设备画面变化，返回 matched',
  click: '按最新截图坐标、快照引用或唯一文字点击', move: '移动到截图中的位置', drag: '在截图中拖动',
  scroll: '在截图中的指定位置滚动', key: '发送按键或组合键', type: '输入文本，被测设备使用美式键盘 ASCII',
};

const entries: Array<[string, string, string, string[], CommandSpec['session']]> = [
  ...(['host', 'ssh'] as const).flatMap(kind => (['put', 'get'] as const).map(mode => [
    `${kind} ${mode === "put" ? "upload" : "download"}`, `${kind}.file.open`, mode === 'put' ? '上传文件并校验 SHA256' : '下载文件并校验 SHA256',
    ['source', 'destination', 'resume', 'overwrite', 'maxRelayBytes', ...(kind === 'ssh' ? ['host', 'port', 'username', 'hostKeySha256', 'auth'] : [])], undefined,
  ] as [string, string, string, string[], undefined])),
  ['tcp forward', 'network.tcp.open', '将 Terminal 网络中的 TCP 端口映射到本机', ['local', 'target', 'listenHost', 'maxConnections', 'maxRelayBytes'], undefined],
  ['power status', 'power.status', '查询智鸟插座继电器状态和用电数据', ['host', 'port'], undefined],
  ['power set', 'power.set', '设置插座通断电并回读实际状态', ['host', 'port', 'state'], undefined],
  ['matter pair', 'matter.device.pair', '添加手机已入网的 Matter 设备（建议 --input - 输入共享码）', ['pairingCode', 'name'], undefined],
  ['matter list', 'matter.device.list', '列出已配对的 Matter 设备和实际能力', [], undefined],
  ['matter inspect', 'matter.device.inspect', '读取 Matter 设备端点与功能', ['nodeId'], undefined],
  ['matter rename', 'matter.device.rename', '修改 Matter 设备名称', ['nodeId', 'name'], undefined],
  ['matter remove', 'matter.device.remove', '撤销设备上的 Terminal 控制身份', ['nodeId'], undefined],
  ['matter watch', 'matter.device.watch', '等待 Matter 状态变化，返回新的 revision', ['revision', 'timeoutMs'], undefined],
  ['matter read', 'matter.attribute.read', '读取 Matter 属性', ['nodeId', 'endpointId', 'clusterId', 'attributeId'], undefined],
  ['matter write', 'matter.attribute.write', '写入 Matter 可写属性', ['nodeId', 'endpointId', 'clusterId', 'attributeId', 'value'], undefined],
  ['matter invoke', 'matter.command.invoke', '调用 Matter 功能命令', ['nodeId', 'endpointId', 'clusterId', 'commandId', 'payload', 'timedRequestTimeoutMs'], undefined],
  ['profile list', 'config.targets.list', '列出 Terminal 保存的调试档案', [], undefined],
  ['profile save', 'config.targets.save', '保存调试档案（--input JSON 文件）', ['target'], undefined],
  ['profile remove', 'config.targets.delete', '删除调试档案，保留设备与常用操作', ['id'], undefined],
  ['host exec', 'host.exec.start', '在 Terminal 宿主机执行系统命令', ['command', 'cwd', 'env', 'shell', 'program', 'args', 'stdinFile', 'background', 'operationId', 'runTimeoutMs', 'maxOutputBytes', 'outputEncoding', 'raw'], undefined],
  ['job status', 'operation.get', '查询持久任务的状态与结果', ['operationId'], undefined],
  ['job logs', 'operation.logs', '按字节偏移读取原始日志（base64）', ['operationId', 'stdoutOffset', 'stderrOffset'], undefined],
  ['job cancel', 'operation.cancel', '取消持久任务', ['operationId'], undefined],
  ['host shell', 'host.shell.open', '打开 Terminal 宿主机交互式 shell', ['cwd', 'rows', 'cols'], undefined],
  ['serial list', 'port.list', '列出串口', [], undefined],
  ['session attach', 'session.join', '加入现有 SSH、Telnet 或本机 Shell 会话', ['sessionId'], undefined],
  ['session list', 'session.list', '列出当前客户端的会话', [], undefined],
  ['serial status', 'session.inspect', '读取会话状态', ['port'], 'observer'],
  ['serial connect', 'session.open', '连接并保留串口会话', ['port', 'baudRate', 'dataBits', 'stopBits', 'parity', 'answerCursorQuery'], undefined],
  ['serial disconnect', 'session.close', '退出指定共享会话', ['port'], 'member'],
  ['serial write', 'serial.write', '发送文本或二进制，默认不追加换行（--line-ending 可选 none|lf|cr|crlf）', ['port', 'data', 'encoding', 'lineEnding'], 'writer'],
  ['serial read', 'serial.read', '读取缓冲区或最后 N 行', ['port', 'lines', 'cursor', 'source'], 'observer'],
  ['serial wait', 'serial.wait', '等待正则表达式匹配（省略 cursor 只匹配新数据）', ['port', 'pattern', 'cursor', 'source', 'timeoutMs'], 'observer'],
  ['serial exec', 'terminal.exec', '发送命令并等待提示符（空命令 + --line-ending 可单发回车）', ['port', 'command', 'encoding', 'expect', 'timeoutMs', 'lineEnding', 'cleanOutput', 'answerCursorQuery'], 'writer'],
  ['ssh host-key', 'ssh.hostkey.scan', '读取 Terminal 所见的 SSH 主机密钥指纹', ['host', 'port'], undefined],
  ['ssh exec', 'ssh.exec.start', '通过 Terminal 执行 SSH 命令', ['host', 'port', 'username', 'hostKeySha256', 'auth', 'command', 'stdinFile', 'background', 'operationId', 'runTimeoutMs', 'maxOutputBytes', 'outputEncoding', 'raw'], undefined],
  ['ssh shell', 'ssh.shell.open', '通过 Terminal 打开交互式 SSH shell', ['host', 'port', 'username', 'hostKeySha256', 'auth', 'rows', 'cols'], undefined],
  ['telnet shell', 'telnet.shell.open', '通过 Terminal 内置 Telnet 连接目标设备', ['host', 'port', 'rows', 'cols'], undefined],
  ['serial profile get', 'config.serialProfile.get', '读取串口命令默认值', ['port'], undefined],
  ['serial profile set', 'config.serialProfile.set', '设置串口命令默认值', ['port', 'defaultLineEnding', 'defaultPromptPattern', 'cleanOutput'], undefined],
  ['hid config get', 'hid.config.get', '读取服务端 HID 配置', [], undefined],
  ['hid config set', 'hid.config.set', '保存完整 HID 配置（--input JSON 文件）', ['hid'], undefined],
  ['hid keyboard press', 'hid.keyboard.press', '按下并释放一个按键', ['key', 'modifiers', 'holdMs'], undefined],
  ['hid keyboard combo', 'hid.keyboard.combo', '发送组合键（--keys ctrl,c）', ['keys', 'holdMs'], undefined],
  ['hid keyboard type', 'hid.keyboard.type', '输入 ASCII 文本', ['text', 'intervalMs'], undefined],
  ['hid mouse move', 'hid.mouse.move', '相对移动或滚动', ['dx', 'dy', 'wheel'], undefined],
  ['hid mouse click', 'hid.mouse.click', '在当前位置点击', ['button', 'clicks', 'delayMs'], undefined],
  ['hid mouse move-to', 'hid.mouse.moveTo', '移动到绝对坐标', point, undefined],
  ['hid mouse click-at', 'hid.mouse.clickAt', '移动到绝对坐标再点击', [...point, 'button', 'clicks', 'moveSettleMs', 'clickDelayMs'], undefined],
  ['hid calibration status', 'hid.calibration.get', '读取 HID 鼠标校准状态', [], undefined],
  ['hid calibration run', 'hid.calibration.run', '运行 HID 鼠标绝对坐标校准', ['videoDeviceId', 'width', 'height', 'settleMs'], undefined],
  ...(Object.keys(computerParams) as ComputerOperation[]).map(op => [
    `computer ${op}`, `computer.${op}`, computerDescriptions[op], Object.keys(computerParams[op].shape), undefined,
  ] as [string, string, string, string[], undefined]),
  ['desktop windows', 'desktop.windows', '列出 Windows 顶层窗口，可按进程过滤', ['process', 'limit'], undefined],
  ['desktop capture', 'desktop.capture', '按句柄截取 Windows 窗口', ['windowId', 'scope', 'region', 'maxEdge', 'format', 'quality'], undefined],
  ['desktop inspect', 'desktop.inspect', '读取 Windows 窗口及其控件', ['windowId', 'limit'], undefined],
  ['desktop input', 'desktop.input', '向 Windows 窗口输入，默认只走后台，可回读结果', ['windowId', 'delivery', 'captureId', 'x', 'y', 'button', 'ticks', 'action', 'waitFor', 'timeoutMs', 'afterCapture'], undefined],
  ['media devices', 'video.list', '列出视频设备', [], undefined],
  ['media sources', 'media.source.list', '列出配置的音视频源', [], undefined],
  ['media play', 'media.session.open', '打开浏览器接收 Terminal 的 WebRTC 音视频（Ctrl+C 停止）', ['sourceId', 'tracks', 'transportPolicy'], undefined],
  ['media capture', 'video.capture', '抓帧并下载图片到本机', ['deviceId', 'width', 'height', 'region', 'resizeWidth', 'resizeHeight', 'format', 'quality', 'timeoutMs'], undefined],
  ['media stream start', 'video.stream.start', '启动持续采集', ['deviceId', 'fps', 'quality', 'width', 'height'], undefined],
  ['media stream status', 'video.stream.status', '读取采集及重连状态', ['deviceId'], undefined],
  ['media stream stop', 'video.stream.stop', '停止指定设备采集', ['deviceId'], undefined],
];

export const commands: CommandSpec[] = entries.map(([command, method, description, params, session]) => ({
  command, method, description, params, ...(session ? { session } : {}),
}));
export type ParamType = 'string' | 'number' | 'boolean' | 'json' | 'list';
export interface ParamSpec {
  type: ParamType;
  /** 帮助中的取值占位，如 <串口>；布尔开关无占位。 */
  hint: string;
  description: string;
  /** 枚举取值：帮助与补全共用。 */
  choices?: readonly string[];
}

const text = (hint: string, description: string, choices?: readonly string[]): ParamSpec => ({ type: 'string', hint, description, ...(choices ? { choices } : {}) });
const num = (hint: string, description: string): ParamSpec => ({ type: 'number', hint, description });
const flag = (description: string): ParamSpec => ({ type: 'boolean', hint: '', description });
const json = (hint: string, description: string): ParamSpec => ({ type: 'json', hint, description });
const list = (hint: string, description: string): ParamSpec => ({ type: 'list', hint, description });
const lineEndings = ['none', 'lf', 'cr', 'crlf'] as const;
const buttons = ['left', 'right', 'middle'] as const;

/** 每个命令参数的类型与说明：解析、帮助、补全共用这一份，避免三处各写一套。 */
export const paramSpecs: Record<string, ParamSpec> = {
  shell: text('<cmd|powershell|sh|none>', '选择宿主机 shell；none 使用 program 与 args'),
  program: text('<程序>', 'shell=none 时执行的程序'),
  args: json('<JSON数组>', 'shell=none 的参数数组'),
  stdinFile: text('<文件|->', '流式输入文件；- 从本机 stdin 读取'),
  background: flag('提交后返回 operationId，后续查询状态和日志'),
  operationId: text('<UUID>', '任务 ID；执行时可预先指定，以便超时后查询'),
  runTimeoutMs: num('<毫秒>', '任务执行期限，默认 600000，最长一天'),
  maxOutputBytes: num('<字节>', '日志上限，默认 64 MiB，超限终止任务'),
  outputEncoding: text('<auto|base64|编码>', '文本输出解码，默认自动使用 Terminal 代码页'),
  raw: flag('原始 stdout/stderr 字节直接写到本机对应输出'),
  stdoutOffset: num('<字节>', 'stdout 已读取的字节偏移'),
  stderrOffset: num('<字节>', 'stderr 已读取的字节偏移'),
  destination: text('<文件>', '上传为远端路径，下载为本机路径'),
  resume: flag('校验已传前缀后续传'),
  overwrite: flag('校验成功后替换已有目标文件'),
  maxRelayBytes: num('<字节>', 'TURN/relay 的本次 RPC 双向字节预算，不含底层协议开销'),
  local: num('<端口>', '本机监听端口'),
  listenHost: text('<地址>', '本机监听地址，默认 127.0.0.1'),
  maxConnections: num('<数量>', '转发并发连接上限，默认 32'),
  target: json('<JSON>', '调试档案，包含 id、name 及可选连接参数；建议用 --input 文件'),
  id: text('<UUID>', '调试档案 ID（由 profile list 返回）'),
  command: text('<命令>', '要发送或执行的命令；也可用 --data-file 从文件或 stdin 读取'),
  cwd: text('<目录>', '工作目录（Terminal 宿主机上的路径）'),
  env: json('<JSON>', '附加环境变量，JSON 对象，如 \'{"KEY":"value"}\''),
  rows: num('<行数>', '终端行数，默认取当前终端'),
  cols: num('<列数>', '终端列数，默认取当前终端'),
  sourceId: text('<音视频源>', 'media sources 返回的源 ID'),
  tracks: list('<video,audio>', '要接收的媒体轨道'),
  transportPolicy: text('<all|relay>', '媒体 ICE 策略；relay 要求配置 TURN', ['all', 'relay']),
  name: text('<名称>', '名称'),
  state: text('<on|off>', '目标供电状态，on 通电、off 断电', ['on', 'off']),
  pairingCode: text('<共享配对码>', 'iPhone 家庭 App 生成的临时 Matter 配对码；建议 --input -'),
  nodeId: text('<Matter 节点编号>', 'matter list 返回的十进制字符串，不是 IP 地址'),
  endpointId: num('<端点编号>', '设备实际暴露的 Matter 端点编号'),
  clusterId: num('<功能簇编号>', 'Matter cluster ID，例如 OnOff 为 6'),
  attributeId: num('<属性编号>', 'Matter attribute ID，例如 OnOff 状态为 0'),
  commandId: num('<命令编号>', 'Matter command ID，例如 OnOff 的关为 0、开为 1'),
  value: json('<JSON>', 'Matter 属性值；64 位整数用 {"$bigint":"..."}，字节串用 {"$bytes":"base64"}'),
  payload: json('<JSON>', 'Matter 命令参数；无参数命令可省略'),
  revision: num('<状态版本>', '上次 matter list/watch 返回的 revision'),
  timedRequestTimeoutMs: num('<毫秒>', 'Matter timed request 超时，适用于需要限时交互的设备'),
  port: text('<串口>', '串口名，如 COM3、/dev/ttyUSB0（serial list 所得）'),
  baudRate: num('<波特率>', '波特率，如 115200'),
  dataBits: num('<位数>', '数据位，缺省沿用已有会话'),
  stopBits: num('<位数>', '停止位，缺省沿用已有会话'),
  parity: text('<校验>', '校验位，缺省沿用已有会话', ['none', 'even', 'odd']),
  answerCursorQuery: flag('自动应答设备的 ESC[6n 光标查询（会话级开关，--no-answer-cursor-query 关闭）'),
  data: text('<文本>', '要发送的内容；含空格须整体加引号，也可用 --data-file 或 --binary-file'),
  encoding: text('<编码>', '载荷编码，默认 utf8', ['utf8', 'base64', 'hex']),
  lineEnding: text('<行尾>', '发送后追加的行尾；write 默认 none，exec 默认 lf（可被串口 profile 覆盖）', lineEndings),
  lines: num('<行数>', '只返回最后 N 行'),
  cursor: text('<游标>', '上次返回的游标，须原样传回'),
  source: text('<方向>', '读取方向：all 收发混合，rx 仅设备响应', ['all', 'rx']),
  pattern: text('<正则>', '匹配模式（JavaScript 正则）'),
  timeoutMs: num('<毫秒>', '等待超时'),
  expect: text('<正则>', '命令结束的提示符（JavaScript 正则）'),
  cleanOutput: flag('清理回显与控制序列（缺省取串口 profile；--no-clean-output 关闭）'),
  host: text('<主机>', '目标主机名或 IP（从 Terminal 所在网络发起）'),
  username: text('<用户名>', 'SSH 用户名'),
  hostKeySha256: text('<SHA256:指纹>', '已核对的主机密钥指纹（先用 ssh host-key 获取）'),
  auth: json('<JSON>', 'SSH 认证 JSON；更推荐 --ssh-password-env 或 --ssh-private-key-file'),
  defaultLineEnding: text('<行尾>', '串口默认行尾', lineEndings),
  defaultPromptPattern: text('<正则>', '串口默认提示符（JavaScript 正则）'),
  hid: json('<JSON>', '完整 HID 配置；建议用 --input 文件'),
  key: text('<按键>', '按键名，如 enter、a、f5'),
  modifiers: list('<键,键>', '修饰键，逗号分隔：ctrl,shift,alt,meta,rightCtrl,rightShift,rightAlt,rightMeta'),
  holdMs: num('<毫秒>', '按键按住时长'),
  keys: list('<键,键>', '组合键，逗号分隔，如 ctrl,c'),
  text: text('<文本>', '要输入的文本（美式键盘 ASCII）；也可用 --data-file'),
  intervalMs: num('<毫秒>', '字符间隔'),
  dx: num('<像素>', '水平相对位移（int8 范围）'),
  dy: num('<像素>', '垂直相对位移（int8 范围）'),
  wheel: num('<格数>', '滚轮滚动量（int8 范围）'),
  button: text('<按键>', '鼠标按键，默认 left', buttons),
  clicks: num('<次数>', '点击次数（1–10）'),
  delayMs: num('<毫秒>', '两次点击的间隔'),
  x: num('<坐标>', '目标 X 坐标'),
  y: num('<坐标>', '目标 Y 坐标'),
  width: num('<像素>', '画面或屏幕宽度（1–8192）'),
  height: num('<像素>', '画面或屏幕高度（1–8192）'),
  sourceX: num('<坐标>', '输入坐标空间内有效画面区域的左上角 X'),
  sourceY: num('<坐标>', '输入坐标空间内有效画面区域的左上角 Y'),
  sourceWidth: num('<像素>', '输入坐标空间内有效画面区域的宽度'),
  sourceHeight: num('<像素>', '输入坐标空间内有效画面区域的高度'),
  absoluteWidth: num('<像素>', '覆盖已有 CH9329 校准的绝对坐标宽度'),
  absoluteHeight: num('<像素>', '覆盖已有 CH9329 校准的绝对坐标高度'),
  tolerance: num('<像素>', '命中容差（0–100）'),
  moveSettleMs: num('<毫秒>', '移动后等待稳定的时间'),
  clickDelayMs: num('<毫秒>', '点击按下与释放的间隔'),
  videoDeviceId: text('<设备编号>', '用于校准的视频采集设备编号（media devices 所得）'),
  settleMs: num('<毫秒>', '每个校准点的稳定等待（100–3000）'),
  sessionId: text('<会话编号>', 'session list 返回的会话编号'),
  deviceId: text('<设备编号>', '视频采集设备编号（media devices 所得；不是 Terminal 的 deviceId）'),
  region: json('<JSON>', '裁剪区域 \'{"x":0,"y":0,"w":640,"h":480}\'，整数，x/y 0–8192，w/h 1–8192'),
  resizeWidth: num('<像素>', '缩放后的宽度'),
  resizeHeight: num('<像素>', '缩放后的高度'),
  format: text('<格式>', '图片格式', ['jpg', 'png']),
  quality: num('<质量>', '图像质量'),
  steps: json('<JSON>', '按顺序执行 1 至 8 个 {op,text}，op 为 wait 或 click'),
  ref: text('<引用>', '最近一次快照中的可点击元素引用，30 秒内有效'),
  template: text('<名称.png>', 'Terminal 本地模板目录内的 PNG 文件名'),
  engine: text('<uia|cua|maa>', 'Windows 默认 cua，自动回退的 uia 只读。显式 uia 点击可能切换焦点，被测设备使用 maa', ['uia','cua','maa']),
  delivery: text('<background|foreground>', '仅 Windows 坐标和键盘输入，默认后台，失败不切换。foreground 会使用前台键鼠', ['background', 'foreground']),
  windowId: text('<窗口编号>', 'desktop windows 或截图返回的窗口编号'),
  process: text('<进程名>', '按进程名过滤，可带 .exe 后缀'),
  frameId: text('<帧编号>', '本客户端最近 30 秒内取得的 frameId，使用坐标或宿主机键盘时必填'),
  toX: num('<像素>', '拖动终点横坐标'), toY: num('<像素>', '拖动终点纵坐标'),
  captureId: text('<截图编号>', '本客户端最新截图的 captureId'),
  ticks: num('<格数>', '滚动格数（-20 至 20，不能为 0），负数向下'),
  afterCapture: flag('操作后截取同一目标窗口，并把图片保存到操作机'),
  scope: text('<window|desktop>', '截图范围，默认前台窗口', ['window', 'desktop']),
  maxEdge: num('<像素>', '截图最长边像素上限（64–3840），默认 1280'),
  limit: num('<个数>', '最多读取的控件数（1–150），默认 60'),
  action: json('<JSON>', 'focus、activate（点击标题栏）、move、drag、click、scroll、type、key 或 invoke 动作，也可用坐标选项点击和滚动'),
  waitFor: json('<JSON>', '按 automationId 等待 name、value 或 enabled 等于指定值'),
  fps: num('<帧率>', '采集帧率'),
};

/** 同名参数可按命令显示具体含义和取值范围。 */
export function paramSpec(command: string, name: string): ParamSpec {
  if (command.startsWith('computer ') && name === 'target') return text('<host|档案编号>', '必须显式选择宿主机或被测设备');
  if (command.startsWith('computer ') && name === 'afterCapture') return flag('输入后取得同一目标的新画面');
  if (['computer click', 'computer wait'].includes(command) && name === 'text')
    return text('<文字>', '匹配完整文字，忽略大小写及空白');
  if (command === 'desktop capture' && name === 'region') return json('<JSON>', '相对于截图范围左上角裁剪，例如 \'{"x":0,"y":0,"width":640,"height":480}\'');
  if (command === 'desktop capture' && name === 'quality') return num('<质量>', 'JPEG 质量（30–95），默认 82');
  if (command === 'desktop windows' && name === 'limit') return num('<个数>', '最多返回的窗口数（1–150），默认 60');
  if (command === 'desktop input' && ['x', 'y'].includes(name)) return num('<像素>', '截图内相对坐标，从左上角计算');
  if (command === 'desktop input' && name === 'timeoutMs') return num('<毫秒>', '等待 --wait-for 条件的时长（50–5000），默认 1000');
  if (/(?:upload|download)$/.test(command) && name === 'source') return text('<文件>', '上传为本机路径，下载为远端路径');
  if (command === 'tcp forward' && name === 'target') return text('<主机:端口>', 'Terminal 所在网络的目标地址');
  if (name === 'port' && command.startsWith('ssh ')) return num('<端口>', 'SSH 端口，默认 22');
  if (name === 'port' && command.startsWith('power ')) return num('<端口>', '插座 HTTP 端口，默认 80');
  if (name === 'port' && command === 'telnet shell') return num('<端口>', 'Telnet 端口，默认 23');
  return paramSpecs[name] ?? text('<值>', name);
}

const namesOfType = (type: ParamType): Set<string> => new Set(Object.entries(paramSpecs).filter(([, spec]) => spec.type === type).map(([name]) => name));
export const numericParams = namesOfType('number');
export const booleanParams = namesOfType('boolean');
export const flagName = (name: string): string => name.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`);
