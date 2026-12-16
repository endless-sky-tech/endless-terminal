import { emitKeypressEvents } from 'node:readline';
import { CliError } from './client.js';
import { isValidAuthToken } from '../common/identity.js';

export function validateToken(token: string): string {
  if (!isValidAuthToken(token)) throw new CliError('INVALID_TOKEN', '秘钥不能为空，不能包含空白或控制字符，且最多 4096 字符。', 2);
  return token;
}

export async function readToken(stdin = false): Promise<string> {
  if (stdin) {
    let value = '';
    for await (const chunk of process.stdin) {
      value += chunk.toString();
      if (value.length > 4098) throw new CliError('INVALID_TOKEN', '秘钥输入过长。', 2);
    }
    return validateToken(value.replace(/\r?\n$/, ''));
  }
  if (!process.stdin.isTTY) throw new CliError('TOKEN_INPUT_REQUIRED', '请在交互终端使用 --token-prompt 输入秘钥，自动化可使用 --token-stdin。', 2);
  emitKeypressEvents(process.stdin);
  const wasRaw = process.stdin.isRaw;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error?: Error) => {
      process.stdin.removeListener('keypress', onKey);
      process.stdin.removeListener('end', onEnd);
      process.stdin.setRawMode(wasRaw);
      process.stdin.pause();
      process.stderr.write('\n');
      if (error) reject(error);
      else { try { resolve(validateToken(value)); } catch (err) { reject(err); } }
    };
    const onEnd = () => finish(new CliError('TOKEN_INPUT_REQUIRED', '秘钥输入已结束，配置未保存。', 2));
    const onKey = (text: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean }) => {
      if (key.ctrl && ['c', 'd'].includes(key.name ?? '')) { finish(new CliError('CANCELLED', '已取消，配置未保存。', 2)); return; }
      if (key.name === 'return' || key.name === 'enter') { finish(); return; }
      if (key.name === 'backspace') { value = value.slice(0, -1); return; }
      if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) {
        value += text;
        if (value.length > 4096) finish(new CliError('INVALID_TOKEN', '秘钥输入过长。', 2));
      }
    };
    process.stdin.on('keypress', onKey);
    process.stdin.once('end', onEnd);
    process.stderr.write('粘贴服务端秘钥（输入不显示，回车保存）：');
  });
}
