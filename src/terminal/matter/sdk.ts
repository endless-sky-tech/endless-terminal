/** 延迟加载 SDK，避免它读取 Terminal 的 argv、接管进程信号或写入全局配置目录。 */
let loading: ReturnType<typeof initialize> | undefined;

async function initialize(directory: string) {
  const { config } = await import('@matter/nodejs/config');
  config.loadProcessArgv = false;
  config.loadProcessEnv = false;
  config.loadConfigFile = false;
  config.trapProcessSignals = false;
  config.trapUnhandledErrors = false;
  config.setProcessExitCodeOnError = false;
  config.defaultStoragePath = directory;
  const [main, types, nodejs, controller, device] = await Promise.all([
    import('@matter/main'), import('@matter/main/types'), import('@matter/nodejs'),
    import('@project-chip/matter.js'), import('@project-chip/matter.js/device'),
  ]);
  // SDK 调试日志可能包含配对参数；RPC 审计仍只记录字段名。
  main.Logger.defaultLogLevel = main.LogLevel.ERROR;
  return { main, types, nodejs, controller, device };
}

export function loadMatterSdk(directory: string) { return loading ??= initialize(directory); }
export type MatterSdk = Awaited<ReturnType<typeof loadMatterSdk>>;
