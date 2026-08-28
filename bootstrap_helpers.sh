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

cap_jobs() {
  local jobs="$1"
  local num_cpus="$2"
  [ "$jobs" -le "$num_cpus" ] || jobs="$num_cpus"
  echo "$jobs"
}
