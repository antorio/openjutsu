#!/usr/bin/env bash
# Starts ComfyUI (127.0.0.1:8188), comfy-api-proxy (127.0.0.1:8189) and the app (127.0.0.1:3000) in the background
# after scripts/linux/setup.sh, and waits until each one answers. Logs and process ids go to $OPENJUTSU_HOME/logs.
#
#   bash scripts/linux/start.sh          start whatever is not running yet
#   bash scripts/linux/start.sh stop     stop everything this script started
#
# Everything listens on loopback only. To reach the app:
#   - over SSH (RunPod, Vast.ai, a server): ssh -N -L 3000:127.0.0.1:3000 <host>, then open http://127.0.0.1:3000
#   - with TUNNEL=cloudflared (Colab): a Cloudflare quick tunnel gives the app a public https://….trycloudflare.com
#     address. Anyone with the address reaches the sign-in page, so OPENJUTSU_PASSWORD (12+ characters) is required.
#     A quick tunnel delivers a streamed response only when it ends, so the page polls the job instead, and the
#     app keeps each polled job's latest progress from the proxy's event stream (lib/live.ts).
#
# Settings (environment variables): OPENJUTSU_HOME, COMFYUI_DIR and PYTHON as for setup.sh; OPENJUTSU_PASSWORD;
# TUNNEL=cloudflared; COMFYUI_ARGS for extra ComfyUI flags (for example --lowvram); FAST_DISK=auto|1|0 and
# CACHE_RAM=auto|<GB> (see below).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OPENJUTSU_HOME="${OPENJUTSU_HOME:-$(dirname "$REPO_DIR")}"
COMFYUI_DIR="${COMFYUI_DIR:-$OPENJUTSU_HOME/ComfyUI}"
PYTHON="${PYTHON:-python3}"
TUNNEL="${TUNNEL:-}"
FAST_DISK="${FAST_DISK:-auto}"
CACHE_RAM="${CACHE_RAM:-auto}"
CLOUDFLARED_VERSION=2026.11.2
LOGS="$OPENJUTSU_HOME/logs"
mkdir -p "$LOGS"
# The Node.js setup.sh installed, when the machine had none recent enough.
[[ -x "$OPENJUTSU_HOME/node/bin/node" ]] && export PATH="$OPENJUTSU_HOME/node/bin:$PATH"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
running() { [[ -f "$LOGS/$1.pid" ]] && kill -0 "$(cat "$LOGS/$1.pid")" 2>/dev/null; }

# Each service gets its own process group, so stopping it also stops what it spawned (npm starts Next). A small bash
# wrapper writes how the service ended at the end of its log: its exit code, or the signal that ended it.
launch() {
  local name=$1
  shift
  if running "$name"; then
    echo "$name is already running"
    return
  fi
  # shellcheck disable=SC2016 # expanded by the wrapper, not here
  setsid nohup bash -c '"$@"; status=$?
    if ((status > 128)); then
      signal=$(kill -l $((status - 128)) 2>/dev/null || echo $((status - 128)))
      note=""
      [[ $signal == KILL ]] && note=" (usually the kernel ending the biggest process when RAM runs out)"
      echo "[start.sh] $0 was ended by signal SIG$signal$note"
    else
      echo "[start.sh] $0 exited with status $status"
    fi' "$name" "$@" >"$LOGS/$name.log" 2>&1 </dev/null &
  echo $! >"$LOGS/$name.pid"
}

# Any HTTP answer counts, including the app's 401 sign-in prompt.
wait_http() {
  local name=$1 url=$2 limit=$3 i
  for ((i = 0; i < limit; i += 2)); do
    curl -s -o /dev/null -m 5 "$url" && { echo "$name is up"; return; }
    running "$name" || { tail -40 "$LOGS/$name.log"; die "$name stopped (log: $LOGS/$name.log)."; }
    sleep 2
  done
  tail -40 "$LOGS/$name.log"
  die "$name did not answer at $url within $limit s (log: $LOGS/$name.log)."
}

if [[ ${1:-} == stop ]]; then
  stopped=0
  for name in tunnel app proxy comfyui memory; do
    if running "$name"; then
      pid=$(cat "$LOGS/$name.pid")
      kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
      echo "stopped $name"
      stopped=1
    fi
    rm -f "$LOGS/$name.pid"
  done
  ((stopped)) || echo "Nothing was running."
  exit 0
fi

if [[ -n $TUNNEL ]]; then
  [[ $TUNNEL == cloudflared ]] || die "TUNNEL can only be cloudflared."
  password=${OPENJUTSU_PASSWORD:-}
  ((${#password} >= 12)) || die "A tunnel makes the app public: set OPENJUTSU_PASSWORD to 12 or more characters."
fi
[[ -d "$COMFYUI_DIR" && -d "$REPO_DIR/.next" ]] || die "Run scripts/linux/setup.sh first."

read -ra comfyui_args <<<"${COMFYUI_ARGS:-}"
# Where the models do not fit in RAM, ComfyUI pins up to min(90%, RAM - 16 GB) of it for their weights on Linux without
# swap (MAX_PINNED_MEMORY in comfy/model_management.py): about 37 GB of Colab L4's 53 GB, which with the video's frames
# ran out of RAM and ended ComfyUI. --fast-disk reads the weights through the page cache instead of pinning them, and the
# kernel can always take page cache back. FAST_DISK=auto does that below 64 GB of RAM, the size Openjutsu was tested with.
ram_gb=$(awk '/MemTotal/ {printf "%d", $2 / 1048576}' /proc/meminfo)
if [[ $FAST_DISK == 1 || ($FAST_DISK == auto && $ram_gb -lt 64) ]] && [[ " ${COMFYUI_ARGS:-} " != *" --fast-disk "* && " ${COMFYUI_ARGS:-} " != *" --disable-fast-disk "* ]]; then
  echo "ComfyUI reads model weights from disk instead of pinning them in RAM (--fast-disk; ${ram_gb} GB of RAM)."
  comfyui_args+=(--fast-disk)
fi
# ComfyUI's RAM pressure cache keeps every node's output until available RAM falls under its headroom (10% of RAM, about
# 5 GB on Colab L4), then frees the biggest first (comfy_execution/caching.py). In a swap that is the whole part's frames,
# which the next clip loads again (several GB at once), and twice ComfyUI was ended at a clip's start. CACHE_RAM=auto keeps
# 16 GB free below 64 GB of RAM; a number sets the headroom in GB.
if [[ " ${COMFYUI_ARGS:-} " != *" --cache-"* ]]; then
  headroom=""
  if [[ $CACHE_RAM == auto ]]; then
    ((ram_gb < 64)) && headroom=16
  elif [[ $CACHE_RAM =~ ^[0-9]+$ ]]; then
    headroom=$CACHE_RAM
  fi
  if [[ -n $headroom ]]; then
    echo "ComfyUI frees its cache to keep ${headroom} GB of RAM available (--cache-ram ${headroom})."
    comfyui_args+=(--cache-ram "$headroom")
  fi
fi
# How much RAM is available and what holds it, every 10 s (scripts/linux/memory.sh), to read after a stop.
launch memory bash "$REPO_DIR/scripts/linux/memory.sh"
launch comfyui "$PYTHON" "$COMFYUI_DIR/main.py" --listen 127.0.0.1 --port 8188 --disable-auto-launch ${comfyui_args[@]+"${comfyui_args[@]}"}
# Loading the custom nodes takes a while on the first start.
wait_http comfyui http://127.0.0.1:8188/queue 600

launch proxy "$REPO_DIR/.venv-proxy/bin/comfy-api-proxy" run --max-upload-mb 500
wait_http proxy http://127.0.0.1:8189/ 60

[[ -n ${OPENJUTSU_PASSWORD:-} ]] && export OPENJUTSU_PASSWORD
(cd "$REPO_DIR" && launch app npm start)
wait_http app http://127.0.0.1:3000/ 120

address=http://127.0.0.1:3000
if [[ $TUNNEL == cloudflared ]]; then
  cloudflared="$OPENJUTSU_HOME/bin/cloudflared"
  if [[ ! -x $cloudflared ]]; then
    case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; *) die "No cloudflared build for $(uname -m)." ;; esac
    mkdir -p "$OPENJUTSU_HOME/bin"
    curl -fsSL -o "$cloudflared.part" "https://github.com/cloudflare/cloudflared/releases/download/$CLOUDFLARED_VERSION/cloudflared-linux-$arch"
    chmod +x "$cloudflared.part" && mv "$cloudflared.part" "$cloudflared"
  fi
  # Cloudflare sometimes refuses new quick tunnels for a while ("quick tunnel provisioning failed with status 429"), and
  # cloudflared then exits, so it gets three more tries, 20, 40 and 60 s later.
  # cloudflared prints the address before Cloudflare's DNS has it. A browser that asks too early is told the name does
  # not exist ("server not found"), and resolvers keep that answer for 60 s, trycloudflare.com's negative-caching time.
  # So the address is given out only once the app answers through it from here; one that does not within 2 minutes is
  # dropped for a new tunnel.
  address=""
  for attempt in 1 2 3 4; do
    launch tunnel "$cloudflared" tunnel --no-autoupdate --url http://127.0.0.1:3000
    for ((i = 0; i < 60; i++)); do
      address=$(grep -aoE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOGS/tunnel.log" | head -1 || true)
      if [[ -n $address ]] || ! running tunnel; then break; fi
      sleep 1
    done
    if [[ -n $address ]] && running tunnel; then
      echo "Waiting until $address answers…"
      for ((i = 0; i < 120; i += 5)); do
        # Any answer from the app counts, including its 401 sign-in prompt; Cloudflare's own errors are 5xx.
        code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$address/" || true)
        if [[ $code =~ ^[1-4][0-9][0-9]$ ]]; then break 2; fi
        running tunnel || break
        sleep 5
      done
      registered=$(grep -c 'Registered tunnel connection' "$LOGS/tunnel.log" || true)
      echo "$address did not answer within 2 minutes (last answer: ${code:-none}; Cloudflare connections registered: $registered)."
      # Its log is rewritten by the next tunnel, so let it end first.
      pid=$(cat "$LOGS/tunnel.pid")
      kill -- "-$pid" 2>/dev/null || true
      for ((i = 0; i < 20; i++)); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
      rm -f "$LOGS/tunnel.pid"
      address=""
      ((attempt == 4)) && break
      echo "Trying a new tunnel."
      continue
    fi
    if [[ -n $address ]] || running tunnel || ((attempt == 4)); then break; fi
    echo "cloudflared got no tunnel ($(grep -m1 -oE 'failed with status [0-9]+' "$LOGS/tunnel.log" || echo "see $LOGS/tunnel.log")); trying again in $((attempt * 20)) s."
    sleep $((attempt * 20))
  done
  [[ -n $address ]] || { tail -20 "$LOGS/tunnel.log"; die "cloudflared gave no address that answers (log: $LOGS/tunnel.log)."; }
  echo "$address answers."
  echo "$address" >"$LOGS/tunnel.url"
fi

echo
echo "Openjutsu is running at $address"
[[ -n ${OPENJUTSU_PASSWORD:-} ]] && echo "Sign in as openjutsu with OPENJUTSU_PASSWORD."
echo "Logs: $LOGS   Stop: bash scripts/linux/start.sh stop"
