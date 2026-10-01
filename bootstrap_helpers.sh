get_num_cpus() {
  if [ -f /sys/fs/cgroup/cpu.max ]; then
    read -r cpu_quota cpu_period < /sys/fs/cgroup/cpu.max
    if [[ "$cpu_quota" == "max" ]]; then
      nproc
    else
      echo $((cpu_quota / cpu_period))
    fi
  elif [[ "$(uname)" == "Darwin" ]]; then
    sysctl -n hw.ncpu
  else
    nproc
  fi
}

get_num_cpus_max() {
  local jobs="$1"
  local num_cpus
  num_cpus="$(get_num_cpus)"
  if [[ ! "$num_cpus" =~ ^[1-9][0-9]*$ ]]; then
    num_cpus=1
  fi
  [ "$jobs" -le "$num_cpus" ] || jobs="$num_cpus"
  echo "$jobs"
}

# Confirms GNU Parallel is on PATH (not the unrelated `moreutils` `parallel`).
require_parallel() {
  if command -v parallel >/dev/null && [[ "$(parallel --version 2>/dev/null)" == "GNU parallel "* ]]; then
    return
  fi
  echo "GNU Parallel not found; install it with 'apt install parallel' or 'brew install parallel'." >&2
  return 1
}
