# Shared by launch.sh, doctor.sh and cleanup.sh. Sourced, never run.
#
# instance.env is plain `key=value` lines, the value taken raw up to the end of the line (no
# quoting, no shell syntax), which is how the Node scripts read it too. Never source it: a
# checkout path with a space or a `$` would break or run as shell.
instance_value() { sed -n "s/^$1=//p" "$state/instance.env" | head -n 1; }

# A fingerprint of the source the server runs: HEAD, every tracked change under app/, and the
# content of every untracked file there (build output and node_modules are gitignored, so a
# rebuild does not move it). The server runs tsx with no watcher, so any change since launch
# means it is running code the checkout no longer holds.
source_fingerprint() {
  {
    git -C "$1" rev-parse HEAD
    git -C "$1" diff HEAD --binary -- app
    git -C "$1" ls-files -o --exclude-standard -z -- app | (cd "$1" && xargs -0 -r sha256sum)
  } 2>/dev/null | sha256sum | cut -d' ' -f1
}
