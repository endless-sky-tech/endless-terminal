export type SerialSource = 'all' | 'rx';

export interface SerialConfig {
  port: string;
  baudRate: number;
  dataBits?: 8 | 7 | 6 | 5;
  stopBits?: 1 | 2;
  parity?: 'none' | 'even' | 'odd';
  /** 收到 ESC[6n 时自动应答；行为开关，不参与串口参数一致性比较。 */
  answerCursorQuery?: boolean;
}

export interface SerialPortInfo {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  pnpId?: string;
  vendorId?: string;
  productId?: string;
}

export interface SerialWaitResult {
  source: SerialSource;
  matched: boolean;
  pattern: string;
  data: string;
  cursor: number;
  overflow: boolean;
  elapsedMs: number;
  /** operation.cancel 触发的提前返回。 */
  cancelled?: boolean;
}
