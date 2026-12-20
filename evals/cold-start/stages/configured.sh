# Stage "configured" (dev, laptop): ~/sample-app set up by `bica init`, with one run completed.
#
# `bica init` only works with a terminal, so it gets a pseudo-terminal and the Enter key three
# times: yes to bica.yml, the one ssh host in ~/.ssh/config, the default remote path. Nothing here
# repairs or routes around bica: if the first run fails, the stage fails and says why.
set -uo pipefail
cd ~/sample-app
(sleep 3; printf '\r'; sleep 2; printf '\r'; sleep 2; printf '\r'; sleep 5) \
  | script -qec 'bica init' /dev/null >/tmp/stage-init.log 2>&1
test -f bica.yml && test -f .bica/local.yml || { echo "bica init wrote no configuration"; tail -20 /tmp/stage-init.log; exit 1; }
bica run pnpm test >/tmp/stage-first-run.log 2>&1
code=$?
if [ "$code" -ne 0 ]; then
  echo "the first 'bica run pnpm test' exited $code:"
  tr '\r' '\n' </tmp/stage-first-run.log | grep -v '^[[:space:]]*$' | tail -12
  exit 1
fi
echo "configured: $(sed -n 's/^sshHost: *//p' .bica/local.yml):$(sed -n 's/^remotePath: *//p' .bica/local.yml)"
