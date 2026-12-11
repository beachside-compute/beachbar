import type { CommandSpec, FlagSpec } from "./commands";
import { type Environment, loadConfig } from "./config";
import { INTEGRATIONS } from "./integrations";
import { BUILT_IN_THEMES } from "./watch/theme";

/** Bit flags on the last output line, read by the shell scripts below. */
const FILES = 2;

interface Candidate {
  value: string;
  description?: string;
}

export interface Completion {
  candidates: Candidate[];
  directive: number;
}

const fileFlags = new Set(["file", "config", "output"]);

/** Commands whose first argument is a saved board's name. */
const boardArguments = new Set(["board show", "board use", "board archive", "board rm"]);

/** Saved boards come from the config file only: pressing tab never calls a server. */
function boardNames(env: Environment): Candidate[] {
  try {
    return Object.keys(loadConfig(env).boards).map((value) => ({ value }));
  } catch {
    return [];
  }
}

export const HARNESSES = ["claude-code", "codex", "pi"] as const;

function values(list: readonly string[]): Completion {
  return { candidates: list.map((value) => ({ value })), directive: 0 };
}

/**
 * Candidates for the last of `words` (the word being typed, maybe empty), given the words before
 * it. Errors yield no candidates, so a broken config never breaks the shell.
 */
export function complete(
  words: readonly string[],
  commands: readonly CommandSpec[],
  globals: Readonly<Record<string, FlagSpec>>,
  env: Environment,
): Completion {
  const current = words.at(-1) ?? "";
  const before = words.slice(0, -1);
  const allFlags = (spec: CommandSpec | undefined) => ({ ...globals, ...spec?.flags });

  const stringFlags = new Set(
    [globals, ...commands.map((spec) => spec.flags)].flatMap((flags) =>
      Object.entries(flags).flatMap(([name, spec]) => (spec.type === "string" ? [name] : [])),
    ),
  );

  const plain: string[] = [];

  for (let index = 0; index < before.length; index += 1) {
    const word = before[index] ?? "";

    if (word.startsWith("-")) {
      if (stringFlags.has(word.slice(2)) && !word.includes("=")) index += 1;

      continue;
    }

    plain.push(word);
  }

  let command: CommandSpec | undefined;

  for (const spec of commands) {
    const matches = spec.path.every((part, index) => plain[index] === part);

    if (matches && (command === undefined || spec.path.length > command.path.length))
      command = spec;
  }

  const previous = before.at(-1);
  const flagName = previous?.startsWith("--") ? previous.slice(2) : null;

  if (flagName !== null && allFlags(command)[flagName]?.type === "string") {
    if (fileFlags.has(flagName)) return { candidates: [], directive: FILES };

    if (flagName === "board") return { candidates: boardNames(env), directive: 0 };

    if (flagName === "theme") return values(BUILT_IN_THEMES);

    if (flagName === "agent") return values(["claude", "codex", "opencode", "pi"]);

    return { candidates: [], directive: 0 };
  }

  if (current.startsWith("-")) {
    return {
      candidates: Object.entries(allFlags(command))
        .filter(([name]) => name !== "help")
        .map(([name, spec]) => ({ value: `--${name}`, description: spec.description })),
      directive: 0,
    };
  }

  if (command !== undefined) {
    const positionals = plain.slice(command.path.length);
    const name = command.path.join(" ");

    if (positionals.length > 0) return { candidates: [], directive: 0 };

    if (name === "integrations add" || name === "integrations rm")
      return {
        candidates: INTEGRATIONS.map((entry) => ({
          value: entry.name,
          description: entry.summary,
        })),
        directive: 0,
      };

    if (name === "completion") return values(SHELLS);

    if (name === "guide") return values(HARNESSES);

    if (boardArguments.has(name)) return { candidates: boardNames(env), directive: 0 };
  }

  // The next word of every command that starts with what was typed so far.
  const next = new Map<string, string | undefined>();

  for (const spec of commands) {
    if (spec.path.length <= plain.length) continue;

    if (!plain.every((word, index) => spec.path[index] === word)) continue;

    const word = spec.path[plain.length] ?? "";
    const last = spec.path.length === plain.length + 1;

    if (!next.has(word) || last) next.set(word, last ? spec.summary : next.get(word));
  }

  if (plain.length === 0) {
    next.set("help", "Show every command.");
    next.set("schema", "Print the commands as JSON.");
  }

  return {
    candidates: [...next].map(([value, description]) =>
      description === undefined ? { value } : { value, description },
    ),
    directive: 0,
  };
}

export function formatCompletion(completion: Completion): string {
  const lines = completion.candidates.map((candidate) =>
    candidate.description === undefined
      ? candidate.value
      : `${candidate.value}\t${candidate.description.replaceAll(/\s+/g, " ")}`,
  );

  return [...lines, `:${completion.directive}`].join("\n");
}

const zsh = `#compdef beachbar
# beachbar completion for zsh. Enable with: source <(beachbar completion zsh)

_beachbar() {
  local -a lines described plain
  local line value description directive
  lines=("\${(@f)$(command beachbar __complete -- "\${(@)words[2,CURRENT]}" 2>/dev/null)}")
  directive=\${lines[-1]#:}
  lines=("\${(@)lines[1,-2]}")

  for line in "\${lines[@]}"; do
    [[ -z $line ]] && continue
    value=\${line%%$'\\t'*}
    if [[ $line == *$'\\t'* ]]; then
      description=\${line#*$'\\t'}
      described+=("\${value//:/\\\\:}:$description")
    else
      plain+=("$value")
    fi
  done

  (( \${#described} )) && _describe -t beachbar beachbar described
  (( \${#plain} )) && compadd -a plain
  (( directive & 2 )) && _files
  return 0
}

if [[ $zsh_eval_context[-1] == loadautofunc ]]; then
  _beachbar "$@"
else
  compdef _beachbar beachbar
fi
`;

const bash = `# beachbar completion for bash. Enable with: source <(beachbar completion bash)

_beachbar() {
  local current output directive
  local -a candidates
  current=\${COMP_WORDS[COMP_CWORD]}
  output=$(command beachbar __complete -- "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null) || return 0
  directive=\${output##*:}
  output=\${output%:*}

  while IFS= read -r candidate; do
    [[ -z $candidate ]] && continue
    candidate=\${candidate%%$'\\t'*}
    [[ $candidate == "$current"* ]] && candidates+=("$candidate")
  done <<< "$output"

  if (( directive & 2 )); then
    local file
    while IFS= read -r file; do candidates+=("$file"); done < <(compgen -f -- "$current")
  fi

  COMPREPLY=("\${candidates[@]}")
  return 0
}

complete -F _beachbar beachbar
`;

const fish = `# beachbar completion for fish. Enable with: beachbar completion fish | source

function __beachbar_complete
    set -l words (commandline -opc)[2..-1] (commandline -ct)
    set -l output (command beachbar __complete -- $words 2>/dev/null)
    set -l directive (string replace ':' '' -- $output[-1])
    string join \\n -- $output[1..-2]
    if test (math "bitand($directive, 2)") -ne 0
        __fish_complete_path (commandline -ct)
    end
end

complete -c beachbar -f -a '(__beachbar_complete)'
`;

export const COMPLETION_SCRIPTS = { zsh, bash, fish } as const;

export const SHELLS = Object.keys(COMPLETION_SCRIPTS);
