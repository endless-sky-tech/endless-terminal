# Windows 控件与 KVM 图像识别

[命令示例](../../skills/endlesst-cli/references/commands.md) · [验证记录](../测试/Windows与KVM局域网验证.md) · [功能待办](../todo.md)

## 如何选择执行方式

| 目标 | 读取 | 点击 | 验证 |
| --- | --- | --- | --- |
| Windows 优先 `cua` | [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) 的窗口控件和只读观察项 | 用进程和窗口编号重新获取元素令牌，指定 Background。驱动拒绝就停止 | 驱动可能返回 unverified，单独等待预期结果。只在实测窗口验证过保持前台 |
| Windows 后台键鼠 | 指定窗口截图 | 默认 `background`，Cua Driver 只向该窗口发送坐标点击、滚动、拖动、按键、组合键和文本 | 拒绝或结果未知时停止，回读目标窗口验证 |
| Windows 备用 `uia` | 内置 Windows UI Automation 控件树 | 只有显式选用 UIA 的快照才可按唯一 AutomationId 调用 InvokePattern | 等待控件文字，核对回帧。某些应用处理调用时可能改变焦点 |
| Windows 前台 | 先用 capture 截图 | 仅显式 `--delivery foreground` 允许使用系统光标与键盘。保留原有前台与命中校验 | 用 afterCapture 检查新画面 |
| 被测设备 `maa` | [MaaFramework](https://github.com/MaaXYZ/MaaFramework) 在 Terminal 本地读取 HDMI 帧，使用中英文 OCR 或本地模板 | 比对最新 PNG 摘要，按命中框中心发送 CH9329 绝对坐标 | 等待指定文字或模板，再按需核对串口 |

快照引用和批处理参考 [Microsoft Hybrid Computer Use](https://github.com/microsoft/Hybrid-Computer-Use) 的控件身份复核、有限步骤和操作结果回读思路。当前产品实现使用上表列出的后端。没有加入远程桌面播放器或第三方常驻控制服务。

## Windows 引擎选择

`computer snapshot` 和文字等待省略 `--engine` 时，先用窗口句柄和进程身份限定目标，再用 Cua Driver 读取控件。只有首次加载 SDK 或创建驱动失败时才会自动选择 UIA，并重新核对窗口身份。自动选择的 UIA 快照只读，所有元素的 `actionable` 均为假。Windows 批处理默认只用 Cua。查看结果中的 `engine` 可确认实际引擎。

- 必须使用后台驱动时传 `--engine cua`。无法初始化则返回 `UNAVAILABLE`。显式指定 `--engine uia` 可跳过 Cua Driver。
- 按引用或文字点击沿用快照的引擎。一次 wait 的轮询和一次 batch 的所有步骤都保持首轮选择。读取失败、控件不匹配、拒绝执行或效果未知时不会切换引擎重发。
- `--engine` 用于控件快照、等待和批处理。宿主机坐标与键盘输入用 `--delivery`。被测设备仍只通过档案绑定的 HID 发送，不接受该参数。

Windows x64 桌面构建随 Terminal 引入 Cua Driver 0.76.7。构建前检查目标平台的原生包，运行时从 app.asar.unpacked 加载 SDK 与 DLL。独立 Node.js 服务由工作区依赖提供驱动。若已在 `ENDLESST_CUA_MODULES` 下单独安装该 SDK，优先使用该目录。为避免旧版键鼠投递语义不同，外置版本也须为 0.76.7。

## 后台坐标和键盘的边界

从 0.2.15 起， `computer` 和 `desktop input` 默认仅通过 Cua 的窗口目标发送键鼠操作。新 CLI 会在请求里明确发送 `delivery: "background"`，旧版 Terminal 会拒绝未知字段。请同时更新两端。旧版 0.2.14 的坐标与键盘路径仍使用前台。

1. 使用最近 30 秒内本客户端的窗口截图。整屏帧不能用于后台输入。驱动在同一实例内按进程和 64 位窗口句柄重读状态。坐标以截图左上角为原点，按裁剪、缩放和驱动原图的窗口边框换算。投递前复核授权、进程、线程、显示器、DPI、边界和帧有效性。
2. 点击和滚动显式指定 Background。0.76.7 的 TypeScript SDK 对文本、单键、快捷键和拖动采用 [Windows 窗口默认后台行为](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.7/libs/cua-driver/rust/crates/platform-windows/src/input/delivery.rs)。后台 `move` 无法提供真实悬停，直接拒绝。不会调用前台 worker 补发，也不会把组合键拆成单键重试。
3. [上游应用兼容性记录](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.7/libs/cua-driver/docs/action-support.md)中，Windows Electron 测试窗口可以后台左击，输入文本、按键、快捷键和滚动会被拒绝。遮挡、应用输入机制和权限也可能影响投递。目标程序自身仍可能弹窗或主动激活，需逐应用验收。
4. 发送前消费帧。驱动拒绝、超时或返回 `effect: "unverified"` 时，先用独立快照或新图核对，禁止按失败自动转到前台。需要持续隔离用户输入的回归，优先用无头浏览器或专用测试会话。前台模式、显式 UIA 和宿主机命令仍应单独管理。

## 配置可选的图像识别模块

仅操作 Windows 宿主机时无需配置以下模块。下列做法用于基于 Node.js 的 Terminal 服务。验证环境为 Node.js 24、Windows x64 和 Linux x64。使用与运行环境相符的原生包。目录、模型和模板只允许受信任的管理者写入。命令在本机执行，环境变量传给要启动的 Terminal 进程。

Windows PowerShell 示例

```powershell
$root = Join-Path $env:LOCALAPPDATA 'EndlessTerminal-CUA'
New-Item -ItemType Directory -Force -Path $root | Out-Null
npm install --prefix "$root" --ignore-scripts --no-audit --no-fund @maaxyz/maa-node@6.0.0
$env:ENDLESST_CUA_MODULES = $root
$env:ENDLESST_MAA_OCR = Join-Path $root 'ocr'
$env:ENDLESST_MAA_TEMPLATES = Join-Path $root 'templates'
New-Item -ItemType Directory -Force -Path $env:ENDLESST_MAA_OCR,$env:ENDLESST_MAA_TEMPLATES | Out-Null
```

OCR 使用 [MaaCommonAssets 的 PP-OCR v4 中文模型](https://github.com/MaaXYZ/MaaCommonAssets/tree/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn)，三个文件直接放在 OCR 目录。本次实测文件 SHA-256 如下。

```text
767e663dded50813dca0abc9a49859e345e0f74a48b387661188f096a9211d74  det.onnx
da4815ea386ee8083be319da8d20e70f4fdb0b6404ba0d2da7f675831e1b37fa  rec.onnx
28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7  keys.txt
```

在对应的 PowerShell 会话可以用以下命令下载模型并检查文件摘要。使用前逐项与上表核对。

```powershell
$base = 'https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn'
foreach ($name in @('det.onnx','rec.onnx','keys.txt')) {
  $file = Join-Path $env:ENDLESST_MAA_OCR $name
  Invoke-WebRequest -UseBasicParsing -Uri "$base/$name" -OutFile $file
  Get-FileHash -LiteralPath $file -Algorithm SHA256
}
```

模板目录放本地 PNG，小于等于 4 MiB。文件名主干只接受 1 到 64 个英文字母、数字、下划线或短横线，例如 `settings.png`。匹配阈值为 0.94，OCR 阈值为 0.8。组件和模型按需加载，缺失时明确报错。MaaFramework 和 OCR 模型仍需另行安装。

## 状态及中断规则

1. Windows 读取需要 desktop.read 或 desktop，点击或批处理需要 desktop。优先绑定明确的 windowId。板卡读取需要 video.capture，持续等待另需 video.stream。点击需要 hid.control 及有效控制权，批处理需要以上三项。
2. 每次 snapshot 或文字、模板 wait 返回新的临时引用。使用最近一次同客户端、同目标的结果。每次最多返回 150 项，截断时禁止点击。仅可选择 actionable 为真的元素。宿主机返回的控件框如存在，来自驱动，勿当成截屏局部坐标。
3. 引用最多 30 秒，操作前消费。文字按 Unicode NFKC、忽略大小写和空白做完整匹配。多项同名可查看快照后按可区分的 ref 选择。完全相同且无法区分时停止。目标发生变化时重新观察，禁止盲目重发。
4. 板卡输入前再取一帧，要求尺寸和 PNG 摘要与识别帧相同。动态画面、闪烁光标或视频噪声可能导致拒绝。以实物标定有效区域，黑边、无效控制权及不唯一端口均会阻止输入。
5. batch 接受 1 至 8 个 wait 或 click 文字步骤，限定同一目标。两次点击之间需要等待。首个失败停止，检查 completed、stopped 和 reason。已发送的输入不会回滚。未确认时核对当前页面。

## 复测视觉功能

Linux 测试机需要中英文字体、Chromium、可用的用户与网络命名空间。在仓库根目录构建 CLI，按前文安装相同版本的 Linux Maa 包和模型后执行。默认回归不需要原生模块。

```bash
npm run build
export ENDLESST_CUA_MODULES="$HOME/.local/share/endlesst-cua"
export ENDLESST_MAA_OCR="$ENDLESST_CUA_MODULES/ocr"
ENDLESST_TEST_MAA=1 bash scripts/test_kvm_lan.sh
```

测试自行生成模板。检查 `output/regression/kvm/` 中三轮截图与匹配框 JSON。模板使用同一模拟页面裁剪，验证精确匹配和点击行为，缩放及跨设备兼容性仍需独立评估。
