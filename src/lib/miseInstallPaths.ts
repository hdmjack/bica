/**
 * The shell lines that put mise-installed `pnpm` and `node` on PATH, for the script in front of
 * every remote command. One copy, used by the default preamble and by the mise plugin.
 *
 * They are two loops over a glob, and a glob that matches nothing is where shells part company. sh
 * and bash hand the loop the pattern itself, which the `[ -d ]` inside then rejects. **zsh stops
 * the whole script**: `zsh:2: no matches found:` followed by the pattern. The
 * commands run under a login zsh by default, so on a machine with zsh and without mise every
 * `bica run` exited 1 before reaching the command, `hostname` included, straight after `bica doctor`
 * had said "Ready". A machine with mise has the directories and never showed it.
 *
 * So the loops sit in a function that, under zsh only, lets an unmatched glob expand to nothing.
 * `local_options` puts the option back when the function returns: set outright it would still be
 * on for the user's command, where `ls *.log` with no logs would quietly become `ls`.
 */
export function miseInstallPathLines(): string[] {
  return [
    '_bica_mise_paths() {',
    '  [ -n "${ZSH_VERSION:-}" ] && setopt local_options null_glob',
    '  for _d in "$HOME/.local/share/mise/installs/pnpm"/*/; do [ -d "$_d" ] && PATH="${_d%/}:$PATH"; done',
    '  for _d in "$HOME/.local/share/mise/installs/node"/*/bin; do [ -d "$_d" ] && PATH="$_d:$PATH"; done',
    // The loops end on a failed `[ -d ]` whenever the last candidate is not a directory.
    '  return 0',
    '}',
    '_bica_mise_paths',
    'unset -f _bica_mise_paths',
    'export PATH="$PATH"',
  ];
}
