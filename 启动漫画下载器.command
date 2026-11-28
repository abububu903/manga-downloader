#!/bin/bash
# 双击启动漫画下载器。已在运行则直接打开页面，不会重复启动。
cd "$(dirname "$0")" || exit 1
URL="http://localhost:8765"

if curl -s --max-time 1 "$URL/" >/dev/null 2>&1; then
  echo "服务已在运行，打开页面：$URL"
  open "$URL"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node，请先安装 Node.js 后再双击本脚本。"
  read -r -p "按回车关闭…" _
  exit 1
fi

nohup node server.js > server.log 2>&1 &
for i in $(seq 1 20); do
  if curl -s --max-time 1 "$URL/" >/dev/null 2>&1; then break; fi
  sleep 0.5
done

if curl -s --max-time 1 "$URL/" >/dev/null 2>&1; then
  echo "已启动：$URL"
  open "$URL"
else
  echo "启动失败，查看 server.log："
  tail -20 server.log
  read -r -p "按回车关闭…" _
  exit 1
fi