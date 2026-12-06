#!/bin/sh
# 从同一 HTTPS 面板获取程序与校验值。一次性授权从标准输入读取。
set -eu
umask 077
abort() { echo "mfstatus 安装失败 $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || abort "请以 root 执行"
[ "$#" = 2 ] || abort "用法：sh install.sh 面板HTTPS地址 节点ID"
server=${1%/}; node=$2
case "$server" in https://*) ;; *) abort "需要 HTTPS" ;; esac
printf '%s\n' "$node" | grep -Eq '^[a-f0-9]{24}$' || abort "节点 ID 无效"
case "$(uname -m)" in x86_64|amd64) arch=amd64;; aarch64|arm64) arch=arm64;; *) abort "当前支持 amd64 和 arm64 Linux";; esac
[ "$(uname -s)" = Linux ] || abort "需要 Linux"
if [ -f /etc/rc.common ] && command -v ubus >/dev/null; then init=procd
elif [ -d /run/systemd/system ]; then init=systemd
elif command -v rc-service >/dev/null; then init=openrc
else abort "需要 systemd、OpenRC 或 procd"; fi
for c in curl sha256sum mktemp; do command -v "$c" >/dev/null || abort "缺少 $c"; done
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
fetch() { curl --proto '=https' --fail --silent --show-error --retry 2 --connect-timeout 10 --max-time 120 "$server/$1" -o "$2"; }
# 先完整下载并验证，下载失败不会改动在役程序。
file=mfstatus-agent-$arch
fetch "downloads/$file" "$tmp/$file"
fetch "downloads/$file.sha256" "$tmp/checksum"
expected=$(cat "$tmp/checksum")
printf '%s\n' "$expected" | grep -Eq '^[a-f0-9]{64}$' || abort "校验文件无效"
(cd "$tmp"; printf '%s  %s\n' "$expected" "$file" | sha256sum -c - >/dev/null) || abort "二进制校验失败"
chmod 0755 "$tmp/$file"
version=$("$tmp/$file" --version)
case "$init" in
 systemd) asset=mfstatus-agent.service; unit=/etc/systemd/system/mfstatus-agent.service;;
 openrc|procd) asset=mfstatus-agent.$init; unit=/etc/init.d/mfstatus-agent;;
esac
fetch "downloads/$asset" "$tmp/unit"
mkdir -p /etc/mfstatus
# 新建程序路径须允许服务账户穿过，不改变既有目录的权限。
(umask 022; mkdir -p /usr/local/bin)
if ! id mfstatus >/dev/null 2>&1; then
 case "$init" in
 procd)
   # OpenWrt 的用户管理函数允许环境变量未设置。
   (set +u; . /lib/functions.sh; gid=$(group_add_next mfstatus); user_add mfstatus "" "$gid" "mfstatus" /var/empty /bin/false);;
 openrc) grep -q '^mfstatus:' /etc/group || addgroup -S mfstatus
   adduser -S -D -H -s /bin/false -G mfstatus mfstatus;;
 systemd) getent group mfstatus >/dev/null || groupadd --system mfstatus
   useradd --system --gid mfstatus --no-create-home --shell /bin/false mfstatus;;
 esac
fi
chown root:mfstatus /etc/mfstatus; chmod 0750 /etc/mfstatus
# Agent 先安全保存独立密钥，再兑换短期授权。中断可用相同命令重试。
"$tmp/$file" enroll -server "$server" -node "$node" -config /etc/mfstatus/agent.json
chown mfstatus:mfstatus /etc/mfstatus/agent.json; chmod 0600 /etc/mfstatus/agent.json
move_file() { dest=$2; staged=$(mktemp "${dest}.XXXXXX"); cp "$1" "$staged" && chmod "$3" "$staged" && mv -f "$staged" "$dest" || { rm -f "$staged"; return 1; }; }
move_file "$tmp/$file" /usr/local/bin/mfstatus-agent 0755
case "$init" in
 systemd) move_file "$tmp/unit" "$unit" 0644; systemctl daemon-reload; systemctl enable mfstatus-agent.service; systemctl restart mfstatus-agent.service; systemctl is-active --quiet mfstatus-agent.service;;
 openrc) move_file "$tmp/unit" "$unit" 0755; rc-update add mfstatus-agent default; rc-service mfstatus-agent restart;;
 procd) move_file "$tmp/unit" "$unit" 0755; "$unit" enable
    if "$unit" running; then "$unit" restart; else "$unit" start; fi
    sleep 1
    "$unit" running || abort "procd 服务未运行，请检查程序目录权限与系统日志";;
esac
echo "mfstatus Agent $version 已安装，服务已启动。"
