#!/bin/bash
cd "$(dirname "$0")"
if ! python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))'; then
  echo '需要 Python 3.11 或更新版本，请参阅使用说明。'
  read -r -p '按回车退出' _
  exit 1
fi
python3 配置设备.py --init || exit 1
if curl -s --max-time 1 http://127.0.0.1:8766/api/dashboard >/dev/null; then
  open http://127.0.0.1:8766
  echo '8766 端口已有会记服务运行。'
  exit 0
fi
(sleep 2; open http://127.0.0.1:8766) &
python3 server.py
read -r -p '服务已停止，按回车退出' _
