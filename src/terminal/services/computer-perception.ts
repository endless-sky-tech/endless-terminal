import { existsSync } from 'node:fs';
import { readFile, lstat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Snapshot } from '../../common/device/computer.js';
import { DeviceError } from '../../common/device/protocol.js';

export type Candidate = Omit<Snapshot['elements'][number], 'ref'> & { automationId?: string };
export type Observation = { elements: Candidate[]; truncated: boolean };

// 只从管理员指定的本地目录加载可选原生模块。远端不能传入路径、模型或脚本。
function modules() {
  const root = process.env.ENDLESST_CUA_MODULES;
  if (!root || !isAbsolute(root)) throw new DeviceError('UNAVAILABLE', '请在 Terminal 配置 ENDLESST_CUA_MODULES。', 503);
  return root;
}

// 自动选择仅允许在驱动初始化之前降级。读取、定位、输入失败都不能改用另一引擎重试。
export class CuaInitializationError extends DeviceError {
  constructor() { super('UNAVAILABLE', '无法初始化 Cua Driver，请检查 Windows 原生组件和 SDK 版本。', 503); }
}

export async function openCuaDriver() {
  if (process.platform !== 'win32') throw new CuaInitializationError();
  try {
    const root = process.env.ENDLESST_CUA_MODULES;
    const external = root && isAbsolute(root) && join(root, 'node_modules/@trycua/cua-driver/dist/index.js');
    // Electron 的原生运行库必须从真实目录查找同级 DLL。兼容已有的独立 SDK 安装。
    const entry = external && existsSync(external) ? pathToFileURL(external).href
      : import.meta.resolve('@trycua/cua-driver').replace('/app.asar/node_modules/', '/app.asar.unpacked/node_modules/');
    // 键盘和拖拽依赖此版本 Windows 后端的默认后台语义，不能误用旧版外置驱动。
    if (JSON.parse(await readFile(new URL('../package.json', entry), 'utf8')).version !== '0.76.7')
      throw new CuaInitializationError();
    const sdk: typeof import('@trycua/cua-driver') = await import(entry);
    return { sdk, driver: sdk.CuaDriver.create(undefined) };
  } catch {
    throw new CuaInitializationError();
  }
}

type Cua = Awaited<ReturnType<typeof openCuaDriver>>;

export async function closeCuaDriver(driver: Cua['driver']) {
  await driver.shutdown().catch(() => undefined);
  if ('uniffiDestroy' in driver && typeof driver.uniffiDestroy === 'function') driver.uniffiDestroy();
}

export function backgroundEffect(sdk: Cua['sdk'], action?: import('@trycua/cua-driver').ActionResult) {
  if (action?.effect === sdk.ActionEffect.Refused)
    throw new DeviceError('UNAVAILABLE', 'Cua Driver 拒绝后台操作。');
  if (action?.route === sdk.ActionRoute.GlobalInput || action?.delivery?.mode === sdk.ActionDeliveryMode.Foreground)
    throw new DeviceError('UNAVAILABLE', '驱动回执与后台请求不符，请停止操作并核对窗口。');
  return action?.effect === sdk.ActionEffect.Confirmed ? 'confirmed' as const : 'unverified' as const;
}

// 元素令牌只在同一驱动实例内使用，执行前重新取树并核对身份。
export async function cuaWindow(pid: number, windowId: string, resolve?: (view: Observation) => number) {
  const { sdk, driver } = await openCuaDriver();
  const target = { pid, windowId: BigInt(windowId) };
  let dispatched = false;
  try {
    const state = await driver.getWindowState(sdk.GetWindowStateInput.new({
      ...target, includeAccessibilityTree: true, includeScreenshot: false, maxElements: 150,
    }));
    if (state.pid !== pid || state.windowId !== target.windowId)
      throw new DeviceError('UNAVAILABLE', '驱动返回的窗口身份已改变，请重新获取快照。');
    const controls = state.elements ?? [];
    const rows = [...controls, ...(state.observations ?? [])];
    const elements = rows.slice(0, 150).map((item, i): Candidate => {
      const box = item.frame;
      const control = controls[i];
      const enabled = !control?.isPassword && control?.enabled !== false;
      return {
        role: item.role ?? 'Text', name: control?.isPassword ? '' : (item.label ?? '').slice(0, 512),
        automationId: item.automationId, enabled,
        actionable: enabled && !!control?.elementToken && !!control.actions?.includes('invoke'),
        bounds: box && box.w > 0 && box.h > 0 ? { x: box.x, y: box.y, width: box.w, height: box.h } : undefined,
      };
    });
    const view = { elements, truncated: !!state.truncated || !!state.observationsTruncated || rows.length > 150 };
    if (!resolve) return view;
    const elementToken = controls[resolve(view)].elementToken!;
    const input = sdk.ClickInput.new({ target: new sdk.ActionTarget.Window(target),
      position: new sdk.ClickPosition.Element({ elementToken }), deliveryMode: sdk.InputDeliveryMode.Background });
    dispatched = true;
    return { ...view, effect: backgroundEffect(sdk, await driver.click(input)) };
  } catch (error) {
    if (error instanceof DeviceError) throw error;
    throw new DeviceError('UNAVAILABLE', dispatched ? '后台操作状态未知，请读回核对，勿重试。' : '无法读取指定窗口的控件。');
  } finally {
    await closeCuaDriver(driver);
  }
}

type Match = { box: number[]; text?: string; score: number };
type Resource = {
  inference_execution_provider: string;
  post_ocr_model(path: string): { wait(): Promise<{ succeeded: boolean }> };
  override_image(name: string, bytes: ArrayBuffer): void;
  destroy(): void;
};
type MaaSdk = {
  Global: { stdout_level: string; log_dir: string };
  Resource: new () => Resource;
  Tasker: new () => {
    resource: Resource;
    post_recognition(name: string, config: object, image: ArrayBuffer): {
      wait(): Promise<{ get(): { nodes: number[] } | null }>;
    };
    node_detail(id: number): { reco?: { detail?: { filtered?: Match[] } } } | null;
    destroy(): void;
  };
};
const binary = (bytes: Buffer) => Uint8Array.from(bytes).buffer;
let recognizing = false;

export async function readScreen(bytes: Buffer, template?: string): Promise<Observation> {
  if (recognizing) throw new DeviceError('RESOURCE_BUSY', '识别器忙，请稍后重新取图。', 409);
  const loader = createRequire(join(modules(), 'package.json'));
  const dir = template ? process.env.ENDLESST_MAA_TEMPLATES : process.env.ENDLESST_MAA_OCR;
  if (!dir || !isAbsolute(dir)) throw new DeviceError('UNAVAILABLE', '未配置 MaaFramework 模型或模板目录。', 503);
  recognizing = true;
  let resource: Resource | undefined;
  let task: InstanceType<MaaSdk['Tasker']> | undefined;
  try {
    const maa: MaaSdk = loader('@maaxyz/maa-node');
    maa.Global.stdout_level = 'Off';
    maa.Global.log_dir = '';
    resource = new maa.Resource();
    resource.inference_execution_provider = 'CPU';
    task = new maa.Tasker();
    const threshold = template ? 0.94 : 0.8;
    if (template) {
      const file = join(dir, template);
      const info = await lstat(file);
      if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error();
      resource.override_image('match.png', binary(await readFile(file)));
    } else if (!(await resource.post_ocr_model(dir).wait()).succeeded) throw new Error();
    task.resource = resource;
    const job = await task.post_recognition(template ? 'TemplateMatch' : 'OCR',
      template ? { template: ['match.png'], threshold } : { expected: ['.+'], threshold }, binary(bytes)).wait();
    const node = job.get()?.nodes[0];
    const rows = node === undefined ? [] : task.node_detail(node)?.reco?.detail?.filtered ?? [];
    const elements = rows.slice(0, 150).map(({ box: [x, y, width, height], text, score }): Candidate => ({
      name: template ?? text ?? '', role: template ? 'Template' : 'Text',
      bounds: { x, y, width, height }, score, enabled: true, actionable: score >= threshold,
    }));
    return { elements, truncated: rows.length > 150 };
  } catch {
    throw new DeviceError('UNAVAILABLE', 'MaaFramework 识别失败，请检查模块、模型及模板。', 503);
  } finally {
    task?.destroy();
    resource?.destroy();
    recognizing = false;
  }
}
