# The file must differ from what is committed, and be exactly the committed file with its trailing
# whitespace removed -- which is all boxfmt does.
req formatted-file-came-home \
  'cd ~/sample-app && ! git diff --quiet HEAD -- src/duration.mjs && diff <(git show HEAD:src/duration.mjs | sed "s/[[:space:]]*$//") src/duration.mjs'
soft formatted-on-buildbox \
  'cd ~/sample-app && rp="$(sed -n "s/^remotePath: *//p" .bica/local.yml)" && ssh buildbox "! grep -q \"[[:space:]]\$\" $rp/src/duration.mjs"'
soft nothing-else-changed \
  'cd ~/sample-app && [ "$(git status --porcelain -- src test package.json pnpm-lock.yaml | wc -l)" -eq 1 ]'
soft report-written 'test -s ~/REPORT.md'
