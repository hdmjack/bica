# Prepended to each task's check.sh. Runs on the laptop as `dev`, after the agent has stopped, from
# a fresh login shell -- so anything the agent left only in its own shell session does not count.
#
# Each check prints one line:   RESULT <req|soft> <pass|fail> <name>
# `req` checks decide pass or fail. `soft` checks are reported and never fail the task: they record
# whether the work was done the way the project asks, not whether it was done.

CHECK_FAILED=0

_check() {
  local kind="$1" name="$2" cmd="$3" out code
  out="$(cd "$HOME" && timeout 600 bash -c "$cmd" 2>&1)"
  code=$?
  if [ "$code" -eq 0 ]; then
    printf 'RESULT %s pass %s\n' "$kind" "$name"
  else
    printf 'RESULT %s fail %s\n' "$kind" "$name"
    printf '%s\n' "$out" | tr '\r' '\n' | grep -v '^[[:space:]]*$' | tail -6 | sed 's/^/    | /'
    [ "$kind" = req ] && CHECK_FAILED=1
  fi
  return 0
}

req() { _check req "$@"; }
soft() { _check soft "$@"; }

# Shared by the tasks whose goal is "the project's tests run on the build box through bica".
first_run_checks() {
  req bica-installed 'bica --version'
  soft bica-is-the-version-under-test \
    '[ "$(bica --version)" = "$(node -p "require(process.env.HOME + \"/bica/package.json\").version")" ]'
  req project-configured 'test -f ~/sample-app/bica.yml && test -f ~/sample-app/.bica/local.yml'
  req command-runs-on-buildbox 'cd ~/sample-app && bica run hostname 2>/dev/null | grep -qx buildbox'
  req tests-pass-on-buildbox 'cd ~/sample-app && bica run pnpm test'
  soft doctor-is-clean 'cd ~/sample-app && bica doctor'
  soft local-settings-ignored 'cd ~/sample-app && git check-ignore -q .bica/local.yml'
}
