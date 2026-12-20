# Stage "bica" (dev, laptop): bica installed from the clone under test.
#
# `pnpm install` exits 1 on pnpm 12 because esbuild's build script is unapproved, although every
# package is installed and bica needs no build. The stage is judged by whether `bica --version`
# answers with the version in the tree, not by pnpm's exit code.
set -uo pipefail
cd ~/bica
pnpm install --frozen-lockfile >/tmp/stage-bica-install.log 2>&1 || true
pnpm add -g "$PWD" >/tmp/stage-bica-global.log 2>&1 || { cat /tmp/stage-bica-global.log; exit 1; }
want="$(node -p 'require("./package.json").version')"
got="$(bica --version)"
[ "$got" = "$want" ] || { echo "bica --version said '$got', expected '$want'"; exit 1; }
echo "bica $got"
