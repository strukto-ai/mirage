#!/usr/bin/env bash
# Who holds each end of the stdin pipes and sockets a stuck machine write runs
# through, printed by a step's stuck report on every driver.
#
# A machine write streams its bytes to `cat` on the machine through an exec
# client on this host (`docker exec -i`, `kubectl exec -i`). When a step hangs
# with that `cat` still alive, its stdin never reached its end, and one of
# three places kept it open:
#   - the driver still holds its end of the client's stdin;
#   - the client's stdin has no other end left but the client still runs;
#   - the container's shim still holds the write end of `cat`'s stdin.
# A pipe's or socket's inode number is the same in every pid namespace, so
# this host's /proc names the holders of a pipe seen inside the box. Another
# user's fds
# (the shim runs as root) take root to read, hence sudo where it needs no
# password.
set -u

if [ ! -d /proc/self/fd ]; then
  echo "--- stdin holders: no /proc on this host"
  exit 0
fi
SUDO=""
if [ "$(id -u)" -ne 0 ] && sudo -n true 2>/dev/null; then SUDO="sudo -n"; fi

# The pipes and sockets whose holders are listed at the end.
ends=()
# Node gives a child its stdio as socket pairs on Linux (python gives
# pipes). Each end of a pair has an inode of its own, so the driver's end is
# found through ss, which names a socket's peer.
sockets=()

echo "--- exec clients on this host: pid, stdin, command"
while read -r pid args; do
  stdin=$($SUDO readlink "/proc/$pid/fd/0" 2>/dev/null)
  echo "$pid ${stdin:-?} $args"
  case "$stdin" in pipe:*) ends+=("$stdin") ;; socket:*) sockets+=("$stdin") ;; esac
done < <(ps -eo pid=,args= | awk '$2 ~ /(^|\/)(docker|kubectl)$/ && $3 == "exec"')

# Each process in the box with its stdin; the pid is the box's own. The
# client stays in this script's process group (--foreground), so the driver
# that ends the group ends it too; it is one process, which is all
# --foreground times out.
box_list='for p in /proc/[0-9]*; do printf "%s %s %s\n" "${p#/proc/}" "$(readlink "$p/fd/0")" "$(tr "\0" " " < "$p/cmdline")"; done'
box=""
if [ -n "${MIRAGE_INTEG_DOCKER_CONTAINER:-}" ]; then
  echo "--- the processes in $MIRAGE_INTEG_DOCKER_CONTAINER: pid, stdin, command"
  box=$(timeout --foreground 20 docker exec "$MIRAGE_INTEG_DOCKER_CONTAINER" sh -c "$box_list" 2>&1)
elif [ -n "${MIRAGE_INTEG_KUBERNETES_POD:-}" ]; then
  echo "--- the processes in pod $MIRAGE_INTEG_KUBERNETES_POD: pid, stdin, command"
  box=$(timeout --foreground 20 kubectl exec "$MIRAGE_INTEG_KUBERNETES_POD" -- sh -c "$box_list" 2>&1)
fi
if [ -n "$box" ]; then
  echo "$box"
  while read -r _ stdin _; do
    case "$stdin" in pipe:*) ends+=("$stdin") ;; socket:*) sockets+=("$stdin") ;; esac
  done <<<"$box"
fi

if [ "${#sockets[@]}" -gt 0 ]; then
  echo "--- those sockets as ss lists them: netid, state, recv-q, send-q, address, inode, peer address, peer inode, process"
  table=$($SUDO ss -xpn 2>&1)
  for socket in $(printf '%s\n' "${sockets[@]}" | sort -u); do
    inode=${socket#socket:[}
    inode=${inode%]}
    row=$(awk -v n="$inode" '$6 == n' <<<"$table")
    echo "${row:-$socket not listed}"
    peer=$(awk -v n="$inode" '$6 == n { print $8 }' <<<"$table")
    ends+=("$socket")
    case "$peer" in '' | 0 | '*') ;; *) ends+=("socket:[$peer]") ;; esac
  done
fi

[ "${#ends[@]}" -eq 0 ] && exit 0
echo "--- who holds those pipes and sockets on this host: inode, pid, name, fd, r/w"
# One find over every process's fds, matching the ends by name; the access
# mode is the low two bits of the fd's flags. It runs as root under sudo, which
# the driver that started this script may not signal, so it bounds itself,
# and all its output, errors too, comes back here first: once this script is
# gone, it has no one to print to.
holders=$($SUDO timeout 30 bash -c '
  want=" $1 "
  find /proc/[0-9]*/fd -mindepth 1 -maxdepth 1 -type l -printf "%p %l\n" 2>/dev/null |
  while read -r link target; do
    case "$want" in *" $target "*) ;; *) continue ;; esac
    rest=${link#/proc/}; pid=${rest%%/*}; fd=${link##*/}
    flags=$(sed -n "s/^flags:[[:space:]]*//p" "/proc/$pid/fdinfo/$fd" 2>/dev/null)
    case $(( 8#${flags:-0} & 3 )) in 0) mode=r ;; 1) mode=w ;; *) mode=rw ;; esac
    echo "$target $pid $(cat "/proc/$pid/comm" 2>/dev/null) $fd $mode"
  done | sort
' holders "$(printf '%s\n' "${ends[@]}" | sort -u | tr '\n' ' ')" 2>&1)
echo "$holders"
