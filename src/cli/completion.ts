import { paramSpecs, flagName } from './commands.js';
import { commandDocs, helpTopics, optionNames } from './help.js';
import { CliError } from './client.js';

/** 取值有限的选项：来自命令参数表，加上管理命令中的枚举。 */
function flagChoices(): Record<string, readonly string[]> {
  const choices: Record<string, readonly string[]> = {
    '--client': ['codex', 'claude', 'all'],
    '--transport': ['auto', 'relay', 'p2p', 'turn'],
  };
  for (const [name, spec] of Object.entries(paramSpecs)) if (spec.choices) choices[`--${flagName(name)}`] = spec.choices;
  return choices;
}

/** 命令树：每个节点（分组或命令）的下一层词，根节点为空串。 */
function commandTree(): Map<string, Set<string>> {
  const tree = new Map<string, Set<string>>([['', new Set()]]);
  for (const { command } of commandDocs()) {
    const words = command.split(' ');
    for (let index = 0; index < words.length; index++) {
      const parent = words.slice(0, index).join(' ');
      const node = words.slice(0, index + 1).join(' ');
      if (!tree.has(parent)) tree.set(parent, new Set());
      tree.get(parent)!.add(words[index]);
      if (!tree.has(node)) tree.set(node, new Set());
    }
  }
  const paths = [...tree.entries()];
  for (const lookup of ['help', 'schema']) {
    for (const [path, children] of paths) {
      tree.set([lookup, path].filter(Boolean).join(' '), new Set(children));
    }
  }
  for (const topic of helpTopics()) tree.get('help')!.add(topic);
  return tree;
}

const quote = (value: string): string => `"${value.replace(/["\\$`]/g, '\\$&')}"`;

function bashScript(): string {
  const tree = commandTree();
  const flagsByCommand = new Map(commandDocs().map(item => [item.command, [...optionNames(item), '--help']]));
  const nodes = [...tree.keys()].filter(Boolean);
  const choices = flagChoices();
  return [
    '# endlesst-cli bash 补全：由 `endlesst-cli completion bash` 生成，请勿手改。',
    '# 启用：source <(endlesst-cli completion bash)',
    '_endlesst_cli_known() {',
    '  case "$1" in',
    `    ${nodes.map(quote).join('|')}) return 0 ;;`,
    '  esac',
    '  return 1',
    '}',
    '_endlesst_cli_children() {',
    '  case "$1" in',
    ...[...tree.entries()].filter(([, children]) => children.size).map(([node, children]) => `    ${quote(node)}) echo ${quote([...children].join(' '))} ;;`),
    '  esac',
    '}',
    '_endlesst_cli_flags() {',
    '  case "$1" in',
    ...[...flagsByCommand.entries()].map(([node, flags]) => `    ${quote(node)}) echo ${quote(flags.join(' '))} ;;`),
    '    *) echo "--help --version" ;;',
    '  esac',
    '}',
    '_endlesst_cli() {',
    '  local cur prev path word next i',
    '  cur="${COMP_WORDS[COMP_CWORD]}"',
    '  prev="${COMP_WORDS[COMP_CWORD-1]}"',
    '  COMPREPLY=()',
    '  case "$prev" in',
    ...Object.entries(choices).map(([flag, values]) => `    ${flag}) COMPREPLY=( $(compgen -W ${quote(values.join(' '))} -- "$cur") ); return 0 ;;`),
    '  esac',
    '  path=""',
    '  for (( i = 1; i < COMP_CWORD; i++ )); do',
    '    word="${COMP_WORDS[i]}"',
    '    case "$word" in -*) continue ;; esac',
    '    next="${path:+$path }$word"',
    '    if _endlesst_cli_known "$next"; then path="$next"; fi',
    '  done',
    '  if [[ "$cur" == -* ]]; then',
    '    COMPREPLY=( $(compgen -W "$(_endlesst_cli_flags "$path")" -- "$cur") )',
    '  else',
    '    COMPREPLY=( $(compgen -W "$(_endlesst_cli_children "$path")" -- "$cur") )',
    '  fi',
    '  return 0',
    '}',
    'complete -F _endlesst_cli endlesst-cli',
    '',
  ].join('\n');
}

const shells: Record<string, () => string> = { bash: bashScript };

export function completionScript(shell: string | undefined): string {
  const render = shell ? shells[shell] : undefined;
  if (!render) throw new CliError('INVALID_ARGUMENT', `completion 需要指定 shell：${Object.keys(shells).join('、')}（如 endlesst-cli completion bash）。`, 2);
  return render();
}
