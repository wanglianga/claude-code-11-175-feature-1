#!/usr/bin/env bash
# 一键运行全部浏览器验证：
#   [1/2] 主任务多账号工作台套件 tests/run-checks.mjs（7 场景 45 断言）
#   [2/2] 共享服务交接 S41 套件 tests/handover-checks.mjs（权限状态机 + 双视口布局度量）
# 优先使用项目 node_modules；容器内无本地依赖时回退到全局预装 Playwright。
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -d node_modules/playwright ]; then
  export NODE_PATH="$PWD/node_modules${NODE_PATH:+:$NODE_PATH}"
else
  export NODE_PATH="/opt/node-22/lib/node_modules${NODE_PATH:+:$NODE_PATH}"
fi

# Playwright 定位预装 Chromium（chromium-1255）。
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"

mkdir -p records
LOG="records/check-run.log"
{
  echo "===== [1/2] 主任务套件 tests/run-checks.mjs ====="
  /opt/node-22/bin/node tests/run-checks.mjs
  echo "===== [2/2] S41 共享服务交接套件 tests/handover-checks.mjs ====="
  /opt/node-22/bin/node tests/handover-checks.mjs
} 2>&1 | tee "$LOG"
