# README, Troubleshooting: "On a remote without it, set BICA_LOGIN_SHELL=bash." Put where a new
# terminal picks it up.
set -uo pipefail
echo 'export BICA_LOGIN_SHELL=bash' >> ~/.profile
export BICA_LOGIN_SHELL=bash
cd ~/sample-app
(sleep 3; printf '\r'; sleep 2; printf '\r'; sleep 2; printf '\r'; sleep 5) | script -qec 'bica init' /dev/null
bica run pnpm install
bica run pnpm test
