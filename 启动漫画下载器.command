#!/bin/bash
# 双击启动漫画下载器。已在运行则直接打开页面，不会重复启动。
cd "$(dirname "$0")" || exit 1
URL="http://localhost:8765"
# 探活必须确认是漫画服务本身：别的程序占了 8765 时，任何 HTTP 响应（哪怕 404）都不能算在线
alive() { curl -s --max-time 1 "$URL/api/defaults" 2>/dev/null | grep -q '"outDir"'; }

if alive; then
  echo "服务已在运行，打开页面：$URL"
  open "$URL"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node，请先安装 Node.js 后再双击本脚本。"
  read -r -p "按回车关闭…" _
  exit 1
fi
if ! node -e 'const v=process.versions.node.split(".").map(Number);process.exit(v[0]>20||(v[0]===20&&v[1]>=3)||(v[0]===18&&v[1]>=17)?0:1)' 2>/dev/null; then
  echo "Node.js 版本过低（$(node -v)），需要 18.17+（解析 JS 渲染站点还需 22+）。请升级后再试。"
  read -r -p "按回车关闭…" _
  exit 1
fi

nohup node server.js >> server.log 2>&1 &
for i in $(seq 1 20); do
  if alive; then break; fi
  sleep 0.5
done

if alive; then
  echo "已启动：$URL"
  open "$URL"
else
  echo "启动失败（端口 8765 可能被其他程序占用），查看 server.log："
  tail -20 server.log
  read -r -p "按回车关闭…" _
  exit 1
fi