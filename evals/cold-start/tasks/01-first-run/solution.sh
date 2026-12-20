# What the README describes, with nothing added. If this fails, the task cannot currently be done by
# following the documentation, and that is the result.
set -uo pipefail
sudo tar -xzf /opt/eval/mutagen.tar.gz -C /usr/local/bin
cd ~/bica && { pnpm install --frozen-lockfile || true; } && pnpm add -g "$PWD" || exit 1
cd ~/sample-app
(sleep 3; printf '\r'; sleep 2; printf '\r'; sleep 2; printf '\r'; sleep 5) | script -qec 'bica init' /dev/null
bica run pnpm install
bica run pnpm test
