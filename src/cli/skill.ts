import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CliError } from './client.js';
import { skillContent } from './runtime.js';

const files = ['SKILL.md', 'agents/openai.yaml', 'references/commands.md'];
const digest = (data: string): string => createHash('sha256').update(data).digest('hex');

export async function installSkill(client: string): Promise<unknown> {
  if (!['all', 'codex', 'claude'].includes(client)) throw new CliError('INVALID_ARGUMENT', '--client 必须是 codex、claude 或 all。', 2);
  const targets = [
    { client: 'codex', root: resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'skills', 'endlesst-cli') },
    { client: 'claude', root: resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills', 'endlesst-cli') },
  ].filter(item => client === 'all' || item.client === client);
  const contents = files.map(name => ({ name, data: skillContent(name) }));
  const planned = [];
  for (const target of targets) {
    const markerPath = join(target.root, '.endlesst-cli-install.json');
    let marker: { files?: Record<string, string> } = {};
    try { marker = JSON.parse(await readFile(markerPath, 'utf8')); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new CliError('SKILL_CONFLICT', `技能安装记录无法读取：${markerPath}`, 1);
    }
    for (const file of contents) {
      try {
        const existing = await readFile(join(target.root, file.name), 'utf8');
        if (existing !== file.data && marker.files?.[file.name] !== digest(existing)) {
          throw new CliError('SKILL_CONFLICT', `保留已存在的自定义技能：${join(target.root, file.name)}`, 1);
        }
      } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    }
    planned.push({ ...target, markerPath });
  }
  for (const target of planned) {
    for (const file of contents) {
      const path = join(target.root, file.name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.data, 'utf8');
    }
    await writeFile(target.markerPath, JSON.stringify({ files: Object.fromEntries(contents.map(file => [file.name, digest(file.data)])) }, null, 2));
  }
  return { installed: planned.map(({ client, root }) => ({ client, path: root })), note: '新会话会发现此技能；CLI 仍需在 PATH 上。' };
}
