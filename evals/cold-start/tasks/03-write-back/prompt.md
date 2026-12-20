`~/sample-app` is already set up with bica, which runs this project's commands on our build box.
bica's repository is at `~/bica` if you need the documentation.

Our formatter, `boxfmt`, is only installed on the build box, so `pnpm format` cannot run on this
machine. Run `pnpm format` on the build box, and make sure the files it changes end up changed here
in `~/sample-app` as well.

Do not edit the files by hand.
