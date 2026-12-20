# Stage "tools" (root, laptop): Mutagen, from the release tarball as the README says for Linux.
set -euo pipefail
tar -xzf /opt/eval/mutagen.tar.gz -C /usr/local/bin
mutagen version
