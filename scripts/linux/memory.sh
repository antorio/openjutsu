#!/usr/bin/env bash
# Every 10 s, one line on how much RAM is available and what holds it. start.sh runs it as the "memory" service, so a
# stop for lack of memory can be read afterwards in $OPENJUTSU_HOME/logs/memory.log.
#   available      what the kernel can still hand out (MemAvailable)
#   process memory anonymous memory of all processes, mostly ComfyUI's tensors and cached node outputs (AnonPages)
#   page cache     file pages, including model weights read with --fast-disk; the kernel takes it back first (Cached)
#   pinned         memory that cannot be paged out, such as CUDA-pinned weights (Unevictable)
meminfo="${1:-/proc/meminfo}"
while :; do
  awk -v t="$(date +%H:%M:%S)" '/^(MemAvailable|AnonPages|Cached|Unevictable):/ {v[$1] = $2 / 1048576}
    END {printf "%s available %.1f GB, process memory %.1f GB, page cache %.1f GB, pinned %.1f GB\n", t, v["MemAvailable:"], v["AnonPages:"], v["Cached:"], v["Unevictable:"]}' "$meminfo"
  [[ ${2:-} == once ]] && break
  sleep 10
done
