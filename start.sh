#!/usr/bin/env bash
# YouTube 原生客户端启动脚本
# 作用：清除可能干扰 Electron 的环境变量，并确保找到 node

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 清除沙箱/IDE 环境可能注入的干扰变量（正常桌面环境不存在，安全）
unset ELECTRON_RUN_AS_NODE 2>/dev/null
unset NODE_OPTIONS 2>/dev/null

# 确保能找到 node（优先系统 node，其次 WorkBuddy 自带）
if ! command -v node >/dev/null 2>&1; then
  if [ -x /usr/bin/node ]; then
    export PATH="/usr/bin:$PATH"
  elif [ -x "$HOME/.workbuddy/binaries/node/versions/22.22.2/bin/node" ]; then
    export PATH="$HOME/.workbuddy/binaries/node/versions/22.22.2/bin:$PATH"
  fi
fi

# 启动 Electron（直接用二进制，绕过 node 启动器的依赖）
# Deepin 上 GPU 进程反复崩溃（error_code=1002），这里彻底禁用 GPU/硬件加速，
# 用软件渲染兜底，避免 "GPU process isn't usable. Goodbye." 致命错误
ELECTRON_BIN="$DIR/node_modules/electron/dist/electron"
GPU_FLAGS="--disable-gpu --disable-gpu-compositing --disable-gpu-sandbox --use-gl=swiftshader --use-angle=swiftshader"
if [ -x "$ELECTRON_BIN" ]; then
  exec "$ELECTRON_BIN" "$DIR" --no-sandbox $GPU_FLAGS "$@"
else
  exec "$DIR/node_modules/.bin/electron" "$DIR" --no-sandbox $GPU_FLAGS "$@"
fi
