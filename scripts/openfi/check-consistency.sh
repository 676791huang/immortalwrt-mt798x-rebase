#!/bin/sh
# 四个 openfi 包都在树内(package/openfi/)：
#   luci-app-openfi-fan / luci-app-openfi-modem / luci-app-openfi-sms / openfi-lib
# 这里检查三个应用包是否配套齐全(Makefile 能被 make 扫到、menu/acl/uci-defaults 都在)，
# 以及有没有又去拉外部 feed、有没有还引用旧的 5gmodem 面板。
set -u
fail=0

for p in luci-app-openfi-fan luci-app-openfi-modem luci-app-openfi-sms; do
	d="package/openfi/$p"
	[ -d "$d" ] || { echo "::error::缺少 $d"; fail=1; continue; }

	f="$d/Makefile"
	grep -q 'call BuildPackage' "$f" \
		|| { echo "::error::$f 里没有 call BuildPackage，扫描器看不见它"; fail=1; }
	grep -qE '^[[:space:]]*/\*|^[[:space:]]*\*/' "$f" \
		&& { echo "::error::$f 里有 C 风格注释，make 解析会失败"; fail=1; }

	menu=$(find "$d/root/usr/share/luci/menu.d" -name '*.json' 2>/dev/null | head -1)
	acl=$(find "$d/root/usr/share/rpcd/acl.d" -name '*.json' 2>/dev/null | head -1)
	[ -n "$menu" ] || { echo "::error::缺少 $d 的 menu.d"; fail=1; }
	[ -n "$acl" ]  || { echo "::error::缺少 $d 的 acl.d"; fail=1; }
	ls "$d/root/etc/uci-defaults/" >/dev/null 2>&1 \
		|| { echo "::error::缺少 $d 的 uci-defaults"; fail=1; }

	[ -n "$acl" ] && grep -q '"ubus"' "$acl" \
		|| { echo "::error::$d 的 acl 里缺 ubus 权限"; fail=1; }
	# 短信面板只调自己的二进制，不需要 uci 权限；风扇和模组面板要写配置
	if [ "$p" != luci-app-openfi-sms ] && [ -n "$acl" ]; then
		grep -q '"uci"' "$acl" \
			|| { echo "::error::$acl 里缺 uci 权限"; fail=1; }
	fi
done

[ -d package/openfi/openfi-lib ] || { echo "::error::缺少 package/openfi/openfi-lib"; fail=1; }

# 包已经搬回树里，feeds 里不能再拉这两个外部源
for src in 'src-git openfi ' 'src-git 5gmodem '; do
	grep -q "$src" feeds.conf.default 2>/dev/null \
		&& { echo "::error::feeds.conf.default 还在拉外部源: $src"; fail=1; }
done

# 旧的 5gmodem 面板不该再被引用(树里/脚本里都不该出现)
if grep -rn 'luci-app-5gmodem' files package --include='*.json' --include='*.conf' --include='*.list' 2>/dev/null; then
	echo "::error::还有对 luci-app-5gmodem 的引用"
	fail=1
fi

[ "$fail" = 0 ] && echo "OK: 一致性检查通过"
exit "$fail"