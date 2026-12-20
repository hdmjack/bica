# The smallest change that satisfies the checks, to prove they can be satisfied.
set -euo pipefail
cd ~/bica
pnpm install --frozen-lockfile >/dev/null 2>&1 || true
git checkout -q -b feat/short-help-flag
sed -i "s/rest\[0\] === 'help' || rest\[0\] === '--help'/rest[0] === 'help' || rest[0] === '--help' || rest[0] === '-h'/" src/cli.ts
git diff --quiet && { echo "the help condition in src/cli.ts was not where this script expects it"; exit 1; }
git commit -qam 'feat: -h prints the help, as --help does

Somebody reaching for -h got "Unknown command" and a pointer to `bica help`, which is one more round
trip than the convention every other command-line tool follows.'
