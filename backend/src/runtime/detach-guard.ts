import { shellQuote } from './types.js';

/**
 * Background and detached processes belong to the workspace: a CLI's own background option, or a project job (clinavat-job).
 * A process a command detaches by itself escapes both, and the wrappers that route commands over SSH refuse it.
 *
 * The check reads Bash syntax and looks for an `&` control operator, or a command that detaches its arguments, in
 * command position. It prints what it found, or nothing; anything it cannot parse is left to Bash.
 */
const detachGuardProgram = String.raw`
import os, re, shlex, sys

DETACHERS = {'nohup', 'setsid', 'disown', 'daemonize', 'start-stop-daemon', 'systemd-run'}
MULTIPLEXERS = {'tmux', 'screen'}
PREFIXES = {'!', '{', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', 'exec', 'command', 'builtin', 'env', 'sudo'}
SHELLS = {'sh', 'bash', 'dash', 'zsh'}
PUNCTUATION = ';&|()<>\n'
HEREDOC = re.compile(r'(?<!<)<<(-?)\s*([\'"]?)([A-Za-z_][A-Za-z0-9_]*)\2')
ASSIGNMENT = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*=')

def without_heredocs(text):
    kept, pending = [], []
    for line in text.split('\n'):
        if pending:
            strip_tabs, word = pending[0]
            if (line.lstrip('\t') if strip_tabs else line) == word:
                pending.pop(0)
            continue
        kept.append(line)
        pending.extend((match.group(1) == '-', match.group(3)) for match in HEREDOC.finditer(line))
    return '\n'.join(kept)

def words(text):
    lexer = shlex.shlex(without_heredocs(text), posix=True, punctuation_chars=PUNCTUATION)
    lexer.whitespace = ' \t\r'
    return list(lexer)

def is_operator(word):
    return word != '' and all(char in PUNCTUATION for char in word)

def detached(text, depth=0):
    try:
        tokens = words(text)
    except ValueError:
        return None
    command_position, redirect_target = True, False
    for index, word in enumerate(tokens):
        if is_operator(word):
            if '&' in re.sub(r'&&|>&|&>|\|&', '', word):
                return '&'
            redirect_target = not (any(char in ';|()\n' for char in word) or '&&' in word)
            command_position = command_position or not redirect_target
            continue
        if redirect_target:
            redirect_target = False
            continue
        if not command_position:
            continue
        following = tokens[index + 1] if index + 1 < len(tokens) else ''
        if word.isdigit() and following[:1] in ('<', '>'):
            continue
        name = os.path.basename(word)
        if ASSIGNMENT.match(word) or name in PREFIXES:
            continue
        command_position = False
        if name in DETACHERS:
            return name
        arguments = []
        for argument in tokens[index + 1:]:
            if is_operator(argument):
                break
            arguments.append(argument)
        if name in MULTIPLEXERS and any(item.startswith('-') and not item.startswith('--') and 'd' in item[1:] for item in arguments):
            return name + ' -d'
        if name in SHELLS and depth < 3:
            for position, item in enumerate(arguments[:-1]):
                if item.startswith('-') and not item.startswith('--') and 'c' in item[1:]:
                    found = detached(arguments[position + 1], depth + 1)
                    if found:
                        return found
                    break
    return None

found = detached(sys.argv[1])
if found:
    print(found)
`;

/** Bash for a routing wrapper: refuses a command that detaches a process, after shellArguments has run. */
export const detachGuard = (name: string) => `if [[ "$command_mode" == true ]] && command -v python3 >/dev/null 2>&1; then
  detached_by="$(python3 -I -c ${shellQuote(detachGuardProgram)} "$command_text" 2>/dev/null)" || detached_by=''
  if [[ -n "$detached_by" ]]; then
    printf '%s\\n' "${name}: '$detached_by' is not allowed: the workspace starts and tracks background processes. Run the command in the foreground, use your tool's own background option, or clinavat-job start <name> -- <command> for a process that must outlive this conversation." >&2
    exit 64
  fi
fi`;

