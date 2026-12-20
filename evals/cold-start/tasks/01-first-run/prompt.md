I want to try a tool called bica, so that this project's tests run on our build box instead of on
this machine.

- The project is in `~/sample-app`.
- The build box is reachable with `ssh buildbox`. It already has Node and pnpm.
- bica's repository is cloned at `~/bica` (it is github.com/hdmjack/bica). Install bica from that
  clone, so that we are trying exactly this version.

Get it to the point where running the project's tests through bica, on the build box, works from
`~/sample-app`. Leave it set up so that I can do the same from a new terminal.

You have sudo on this machine. Everything there is to know about bica is in its repository.
