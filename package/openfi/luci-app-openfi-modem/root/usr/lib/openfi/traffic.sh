#!/bin/sh
#
# OpenFi 5G 流量统计 —— 路由器侧定时采样,按天/按月累计
#
# 【为什么在路由器侧记,而不是模组侧】
#   · 模组根文件系统只读,加不了自启动项,也没 crond
#   · 模组的 AT+QGDCNT 是【本次会话】的计数,模组一重启就归零
#   · 路由器有 flash、有 procd,记在这里断电也不丢
#
# 【模组重启怎么处理】
#   下次读到的值比上次小,说明模组重启过(或 PDN 重连),
#   这时不能用 "新 - 旧"(会得到负数),而应把新值全部当作增量。
#
# 存储:
#   /etc/openfi-traffic/state      上次的原始计数 + 累计 + 速率
#   /etc/openfi-traffic/YYYY-MM    当月每天一行:  日期 RX TX
#
# 用法:  traffic.sh read|show|reset
#   read   采样一次(由 /etc/init.d/openfi-traffic 每 60 秒调一次)
#   show   输出 JSON(给 LuCI 页面用)
#   reset  把"累计"清零(每天的记录保留)

DIR=/etc/openfi-traffic
# ★ 状态(上次计数/累计)和 24h 曲线放内存:
#   曲线每分钟要重写一次(~65KB),写 flash 一年能写掉 30 多 GB,会磨坏 NAND。
#   month 文件(每天一行)才放 flash —— 那才是需要跨重启保留的历史。
STATE=/tmp/openfi-traffic-state
SERIES=/tmp/openfi-traffic-series
AT_BIN=/usr/sbin/openfi-modem
mkdir -p "$DIR"

now_date() { date +%Y-%m-%d; }
now_month() { date +%Y-%m; }
now_epoch() { date +%s; }

load_state() {
	TX_LAST=0; RX_LAST=0; TOTAL_TX=0; TOTAL_RX=0; UPDATED=0
	RATE_TX=0; RATE_RX=0; RATE_TS=0
	if [ -f "$STATE" ]; then
		. "$STATE" 2>/dev/null || true
		return 0
	fi
	# 状态在内存里,重启就没了:用每月文件把所有历史加起来重建"累计",
	# 免得重启后页面上的"累计"突然归零。
	TOTAL_RX=0; TOTAL_TX=0
	for f in "$DIR"/[0-9][0-9][0-9][0-9]-[0-9][0-9]; do
		[ -f "$f" ] || continue
		set -- $(awk '{ rx += $2; tx += $3 } END { printf "%.0f %.0f\n", rx + 0, tx + 0 }' "$f" 2>/dev/null)
		TOTAL_RX=$((TOTAL_RX + ${1:-0}))
		TOTAL_TX=$((TOTAL_TX + ${2:-0}))
	done
}

save_state() {
	cat > "$STATE.tmp" <<EOF
TX_LAST=$TX_LAST
RX_LAST=$RX_LAST
TOTAL_TX=$TOTAL_TX
TOTAL_RX=$TOTAL_RX
UPDATED=$UPDATED
RATE_TX=$RATE_TX
RATE_RX=$RATE_RX
RATE_TS=$RATE_TS
EOF
	mv "$STATE.tmp" "$STATE"
}

# 模组侧计数: AT+QGDCNT? 输出 "TX RX"(字节)
read_counter_at() {
	"$AT_BIN" at 'AT+QGDCNT?' 2>/dev/null \
		| awk '/^\+QGDCNT:/ {
			sub(/^\+QGDCNT: */, "");
			split($0, a, ",");
			gsub(/[^0-9]/, "", a[1]);
			gsub(/[^0-9]/, "", a[2]);
			if (a[1] != "" && a[2] != "")
				print a[1], a[2];
			exit;
		}'
}

# 兜底: 路由器 usb0 网卡计数(AT 读不到时用,至少不会完全没数据)
read_counter_netdev() {
	awk -F'[: ]+' '$1 == "usb0" { print $10, $2 }' /proc/net/dev 2>/dev/null
}

day_get() {
	[ -f "$1" ] || return 0
	# 注意用 %.0f 而不是 %d: busybox awk 的 %d 是 32 位,单月超过 2GB 会被截成 2147483647
	awk -v d="$2" '$1 == d { printf "%.0f %.0f\n", $2, $3; exit }' "$1" 2>/dev/null
}

record_day() {
	d=$(now_date); m=$(now_month)
	f="$DIR/$m"
	: >> "$f"
	set -- $(day_get "$f" "$d")
	cur_rx=${1:-0}; cur_tx=${2:-0}
	grep -v "^$d " "$f" > "$f.tmp" 2>/dev/null
	mv "$f.tmp" "$f" 2>/dev/null
	echo "$d $((cur_rx + DRX)) $((cur_tx + DTX))" >> "$f"
}

case "$1" in
read)
	COUNTER=$(read_counter_at)
	[ -n "$COUNTER" ] || COUNTER=$(read_counter_netdev)
	[ -n "$COUNTER" ] || exit 1

	TX=$(echo "$COUNTER" | awk '{print $1}')
	RX=$(echo "$COUNTER" | awk '{print $2}')

	HAD_STATE=0
	[ -f "$STATE" ] && HAD_STATE=1
	load_state

	# 第一次采样:只记基线,不能把"模组本次会话已经跑了几个 G"全算成今天用的
	[ "$HAD_STATE" = 1 ] || { TX_LAST=$TX; RX_LAST=$RX; RATE_TS=$(now_epoch); UPDATED=$RATE_TS; save_state; exit 0; }

	# 模组重启/重连(计数变小)→ 当前值全部当作本次增量
	if [ "$TX" -lt "$TX_LAST" ] 2>/dev/null; then
		DTX=$TX; DRX=$RX
	else
		DTX=$((TX - TX_LAST)); DRX=$((RX - RX_LAST))
	fi
	[ "$DTX" -ge 0 ] 2>/dev/null || DTX=0
	[ "$DRX" -ge 0 ] 2>/dev/null || DRX=0

	TOTAL_TX=$((TOTAL_TX + DTX))
	TOTAL_RX=$((TOTAL_RX + DRX))
	TX_LAST=$TX; RX_LAST=$RX

	# 速率 = 本次增量 / 距上次采样的秒数
	TS=$(now_epoch)
	if [ "$RATE_TS" -gt 0 ] 2>/dev/null; then
		DT=$((TS - RATE_TS))
		[ "$DT" -gt 0 ] || DT=1
		RATE_RX=$((DRX / DT)); RATE_TX=$((DTX / DT))
	fi
	RATE_TS=$TS
	UPDATED=$TS

	record_day

	# 顺带记一条曲线样本(信号/温度/速率),给统计页画图;只留最近 1440 条(24 小时)
	RSRP=$("$AT_BIN" status 2>/dev/null | jsonfilter -e '@.rsrp' 2>/dev/null)
	SINR=$("$AT_BIN" status 2>/dev/null | jsonfilter -e '@.sinr' 2>/dev/null)
	TMP=$("$AT_BIN" status 2>/dev/null | jsonfilter -e '@.temp_soc' 2>/dev/null)
	case "$RSRP" in ''|*[!0-9-]*) RSRP='' ;; esac
	case "$SINR" in ''|*[!0-9-]*) SINR='' ;; esac
	case "$TMP"  in ''|*[!0-9-]*) TMP=''  ;; esac
	echo "$TS ${RSRP:--999} ${SINR:--999} ${TMP:--999} $RATE_RX $RATE_TX" >> "$SERIES"
	tail -n 1440 "$SERIES" > "$SERIES.tmp" 2>/dev/null
	mv "$SERIES.tmp" "$SERIES" 2>/dev/null

	save_state
	;;

history)
	# 每月总流量(把所有已存在的月份文件汇总),给页面列"每月流量"
	first=1
	printf '{"ok":true,"months":['
	for f in "$DIR"/[0-9][0-9][0-9][0-9]-[0-9][0-9]; do
		[ -f "$f" ] || continue
		[ "$first" = 1 ] || printf ','
		first=0
		awk -v m="$(basename "$f")" '{ rx += $2; tx += $3 } END { printf "{\"month\":\"%s\",\"rx\":%.0f,\"tx\":%.0f}", m, rx + 0, tx + 0 }' "$f"
	done
	printf ']}\n'
	;;

series)
	[ -f "$SERIES" ] || { echo '{"ok":true,"points":[]}'; exit 0; }
	awk '
		BEGIN { n = 0; printf "{\"ok\":true,\"points\":[" }
		{
			if (n++) printf ","
			# t rsrp sinr temp rx tx
			printf "{\"t\":%.0f,\"rsrp\":%.0f,\"sinr\":%.0f,\"temp\":%.0f,\"rx\":%.0f,\"tx\":%.0f}", $1, $2, $3, $4, $5, $6
		}
		END { printf "]}\n" }
	' "$SERIES"
	;;

show)
	load_state
	m=$(now_month)
	d=$(now_date)
	MON_RX=0; MON_TX=0
	[ -f "$DIR/$m" ] && set -- $(awk '{ rx += $2; tx += $3 } END { printf "%.0f %.0f\n", rx + 0, tx + 0 }' "$DIR/$m" 2>/dev/null)
	MON_RX=${1:-0}; MON_TX=${2:-0}

	set -- $(day_get "$DIR/$m" "$d")
	DAY_RX=${1:-0}; DAY_TX=${2:-0}

	# 本月每天的序列,给页面画柱状图: [["2026-12-01",rx,tx],...]
	SERIES=""
	today=$(date +%d)
	today=${today#0}
	i=1
	while [ "$i" -le "$today" ]; do
		dd=$(printf '%s-%02d' "$m" "$i")
		set -- $(day_get "$DIR/$m" "$dd")
		srx=${1:-0}; stx=${2:-0}
		[ -n "$SERIES" ] && SERIES="$SERIES,"
		SERIES="$SERIES[\"$dd\",$srx,$stx]"
		i=$((i + 1))
	done

	QUOTA=$(uci -q get openfi_modem.traffic.quota_mb 2>/dev/null)
	case "$QUOTA" in ''|*[!0-9]*) QUOTA=0 ;; esac

	printf '{"ok":true,"day":"%s","day_rx":%d,"day_tx":%d,"month":"%s","month_rx":%d,"month_tx":%d,"total_rx":%d,"total_tx":%d,"rate_rx":%d,"rate_tx":%d,"updated":%d,"quota_mb":%d,"series":[%s]}\n' \
		"$d" "$DAY_RX" "$DAY_TX" "$m" "$MON_RX" "$MON_TX" \
		"$TOTAL_RX" "$TOTAL_TX" "$RATE_RX" "$RATE_TX" "$UPDATED" "$QUOTA" "$SERIES"
	;;

reset)
	load_state
	TOTAL_RX=0; TOTAL_TX=0
	RATE_RX=0; RATE_TX=0
	UPDATED=$(now_epoch)
	save_state
	echo '{"ok":true,"note":"累计已清零，每天/每月记录保留"}'
	;;

*)
	echo "用法: $0 {read|show|reset}" >&2
	exit 1
	;;
esac