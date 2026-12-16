import { z } from 'zod';
import { deviceMethod } from '../common/device/methods.js';
import { commands, flagName, paramSpec, type ParamSpec } from './commands.js';
import { commandDocs, commandOptions, groups, negativeOption, outputMode, type CommandDoc } from './help.js';

/** CLI 独有字段（如文件路径）没有对应 RPC 字段，按 CLI 参数表构造输入类型。 */
function localField(info: ParamSpec) {
  if (info.choices) return z.enum(info.choices);
  switch (info.type) {
    case 'string': return z.string();
    case 'number': return z.number();
    case 'boolean': return z.boolean();
    case 'list': return z.array(z.string());
    case 'json': return z.unknown();
  }
}

export function payloadSchema(item: CommandDoc) {
  if (item.command === 'access invite') return deviceMethod('access.invite.create')!.params;
  if (item.command === 'access configure') return deviceMethod('config.targets.save')!.params;
  const spec = commands.find(entry => entry.command === item.command);
  const fields = spec?.params ?? (item.command === 'serial watch' ? ['port'] : undefined);
  if (!fields) return;
  const rpc = spec && deviceMethod(spec.method)?.params;
  const shape: Record<string, z.ZodType> = {};
  for (const field of fields) {
    const flag = item.flags.find(option => option.flag === '--' + flagName(field))!;
    const source = rpc instanceof z.ZodObject ? rpc.shape[field] as z.ZodType | undefined : undefined;
    const type = source ?? localField(paramSpec(item.command, field));
    shape[field] = (flag.required ? type : type.optional()).describe(flag.description);
  }
  return z.strictObject(shape);
}

/** 只展开查询到的层级，避免一次把全部命令和嵌套参数塞进 Agent 上下文。 */
export function describePath(path: string) {
  if (!path) return { commands: groups.map(({ name: command, summary }) => ({ command, summary })) };
  const docs = commandDocs();
  const item = docs.find(doc => doc.command === path);
  if (item) {
    const schema = payloadSchema(item);
    return {
      command: path, summary: item.summary, output: outputMode(path),
      ...(['host exec', 'ssh exec'].includes(path) ? { outputOverrides: { '--raw': 'bytes' } } : {}),
      ...(item.positional ? { positional: item.positional } : {}),
      options: commandOptions(item).map(({ flag, hint, description, required }) => ({
        flag, negativeFlag: negativeOption(flag), takesValue: Boolean(hint), ...(hint ? { value: hint } : {}), ...(required ? { required: true } : {}), description,
      })),
      ...(schema ? { inputSchema: z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) } : {}),
      examples: item.examples, notes: item.notes,
    };
  }
  const children = docs.filter(doc => doc.command.startsWith(path + ' '));
  if (!children.length) return;
  const depth = path.split(' ').length + 1;
  const names = [...new Set(children.map(doc => doc.command.split(' ').slice(0, depth).join(' ')))].sort();
  return { command: path, commands: names.map(command => ({ command, summary: docs.find(doc => doc.command === command)?.summary ?? command.split(' ').at(-1) })) };
}
