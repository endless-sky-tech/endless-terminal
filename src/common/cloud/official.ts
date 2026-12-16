import { normalizeCloudUrl } from './protocol.js';

const OFFICIAL_CLOUD_URL = 'wss://terminal.endless-sky-tech.com';

/** 官方地址可覆盖为本机 fixture；游客认证使用设备秘钥证明，会员使用个人令牌。 */
export function officialCloudUrl(): string {
  const url = process.env.ENDLESST_OFFICIAL_CLOUD_URL ?? OFFICIAL_CLOUD_URL;
  normalizeCloudUrl(url);
  return url;
}
