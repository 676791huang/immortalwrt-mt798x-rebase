'use strict';
'require view';
'require fs';
'require dom';
'require poll';
'require ui';

/*
 * OpenFi 6C「流量统计」页
 *
 * 外观/图表引擎搬运自 luci-app-5gmodem 的统计页(modem.css + page-stats.css +
 * canvas 折线图),数据换成我们自己的:
 *   - /usr/lib/openfi/traffic.sh show     今日/本月/累计/速率
 *   - /usr/lib/openfi/traffic.sh series   最近 24h 信号采样(RSRP/SINR)
 *   - /usr/lib/openfi/traffic.sh history  每月流量汇总
 *   - /usr/sbin/openfi-modem status       运营商/信号/注网状态
 *
 * 只看两件事:流量 + 信号。
 */

var TR = '/usr/lib/openfi/traffic.sh';
var MD = '/usr/sbin/openfi-modem';
var POLL_SECS = 15;
var MAX_POINTS = 240;

(function () {
	[ 'view/openfi/pkg-base.css', 'view/openfi/stats.css' ].forEach(function (p) {
		var id = 'of-stats-' + p.replace(/[^a-z0-9]/gi, '-');

		if (document.getElementById(id))
			return;
		var l = document.createElement('link');

		l.id = id;
		l.rel = 'stylesheet';
		l.href = L.resource(p);
		document.head.appendChild(l);
	});
})();

var LINE_COLORS = [ '#1c7ed6', '#2b8a3e' ];
var ARR_DN = '\u2193', ARR_UP = '\u2191';

function jparse(s) {
	try { return JSON.parse(s || 'null'); } catch (e) { return null; }
}

function fmtBytes(v) {
	var n = parseInt(v, 10) || 0;

	if (n <= 0) return '0 B';
	if (n < 1024) return n + ' B';
	if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
	if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
	return (n / 1073741824).toFixed(2) + ' GB';
}

function fmtRate(v) {
	var n = parseInt(v, 10) || 0;

	return n <= 0 ? '0 B/s' : fmtBytes(n) + '/s';
}

function fmtMonth(m) {
	if (!m) return '';
	var p = m.split('-');

	return p.length === 2 ? p[0] + ' 年 ' + p[1] + ' 月' : m;
}

function isDarkUI() {
	var m = document.documentElement.getAttribute('data-argon-mode');

	if (m) return m === 'dark';
	return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

function hexToRgba(hex, a) {
	var h = hex.replace('#', '');

	return 'rgba(' + parseInt(h.substr(0, 2), 16) + ',' + parseInt(h.substr(2, 2), 16) + ','
		+ parseInt(h.substr(4, 2), 16) + ',' + a + ')';
}

function watchSize(c) {
	if (!window.ResizeObserver) return;
	var ro = new ResizeObserver(function () {
		if (c.__args) drawChart(c, c.__args[0], c.__args[1]);
	});

	ro.observe(c);
}

function drawChart(canvas, series, opts) {
	opts = opts || {};
	canvas.__args = [ series, opts ];
	var dpr = window.devicePixelRatio || 1;
	var rect = canvas.getBoundingClientRect();

	if (!(rect.width > 0) || !(rect.height > 0)) return;

	var W = rect.width, H = rect.height;

	canvas.width = Math.floor(W * dpr);
	canvas.height = Math.floor(H * dpr);
	var ctx = canvas.getContext('2d');

	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	var padL = 48, padR = 10, padT = 10, padB = 22;
	var dark = isDarkUI();
	var fg = dark ? '#c9ccd1' : '#444';
	var grid = dark ? 'rgba(255,255,255,.10)' : 'rgba(0,0,0,.08)';

	ctx.clearRect(0, 0, W, H);
	var all = [];
	series.forEach(function (s) { (s.points || []).forEach(function (p) { all.push(p[1]); }); });
	if (!all.length) {
		ctx.fillStyle = fg;
		ctx.font = '12px sans-serif';
		ctx.textAlign = 'center';
		ctx.fillText(_('采样刚开始，曲线会逐渐出现（每 60 秒一个点）'), W / 2, H / 2);
		return;
	}
	var vmax = Math.max.apply(null, all), vmin = Math.min.apply(null, all);

	if (vmax === vmin) vmax = vmin + 1;
	var pad = (vmax - vmin) * 0.15;

	vmax += pad;
	vmin -= pad;

	var tAll = [];
	series.forEach(function (s) { (s.points || []).forEach(function (p) { tAll.push(p[0]); }); });
	var tmin = Math.min.apply(null, tAll), tmax = Math.max.apply(null, tAll);

	if (tmax === tmin) tmax = tmin + 1;

	var innerW = W - padL - padR, innerH = H - padT - padB;
	var x = function (t) { return padL + (t - tmin) / (tmax - tmin) * innerW; };
	var y = function (v) { return padT + (1 - (v - vmin) / (vmax - vmin)) * innerH; };

	ctx.strokeStyle = grid;
	ctx.fillStyle = fg;
	ctx.lineWidth = 1;
	ctx.font = '10px sans-serif';
	ctx.textAlign = 'right';
	for (var i = 0; i <= 4; i++) {
		var v = vmin + (vmax - vmin) * i / 4, yy = Math.round(y(v)) + 0.5;

		ctx.beginPath();
		ctx.moveTo(padL, yy);
		ctx.lineTo(W - padR, yy);
		ctx.stroke();
		ctx.fillText(opts.fmt ? opts.fmt(v) : Math.round(v), padL - 5, yy + 3);
	}
	ctx.textAlign = 'left';
	ctx.fillText(_('%d 分钟前').format(Math.round((tmax - tmin) / 60)), padL, H - 6);
	ctx.textAlign = 'right';
	ctx.fillText(_('现在'), W - padR, H - 6);

	series.forEach(function (s, idx) {
		var pts = s.points || [];

		if (!pts.length) return;
		var col = LINE_COLORS[idx % LINE_COLORS.length];

		ctx.beginPath();
		pts.forEach(function (p, i) {
			var px = x(p[0]), py = y(p[1]);

			if (i === 0) ctx.moveTo(px, py);
			else ctx.lineTo(px, py);
		});
		ctx.lineTo(x(pts[pts.length - 1][0]), padT + innerH);
		ctx.lineTo(x(pts[0][0]), padT + innerH);
		ctx.closePath();
		var grad = ctx.createLinearGradient(0, padT, 0, padT + innerH);

		grad.addColorStop(0, hexToRgba(col, dark ? 0.32 : 0.22));
		grad.addColorStop(1, hexToRgba(col, 0));
		ctx.fillStyle = grad;
		ctx.fill();

		ctx.strokeStyle = col;
		ctx.lineWidth = 1.8;
		ctx.lineJoin = 'round';
		ctx.beginPath();
		pts.forEach(function (p, i) {
			var px = x(p[0]), py = y(p[1]);

			if (i === 0) ctx.moveTo(px, py);
			else ctx.lineTo(px, py);
		});
		ctx.stroke();
	});
}

function chartCard(title, id) {
	var c = E('canvas', { 'class': 'tg-stats-chart' });

	watchSize(c);
	return E('div', { 'class': 'cbi-section tg5g' }, [
		E('h3', {}, [ title ]),
		E('div', { 'id': id }, c)
	]);
}

function tile(name) {
	var t = { now: E('span', {}, '-'), unit: E('small', {}, ''), name: E('b', {}, name) };

	t.val = E('div', { 'class': 'tg-hist-now dash' }, [ t.now, ' ', t.unit ]);
	t.foot = E('span', {}, '');
	t.card = E('div', { 'class': 'tg-hist-card' }, [
		E('div', { 'class': 'tg-hist-h' }, E('span', { 'class': 'tg-hist-name' }, t.name)),
		t.val,
		E('div', { 'class': 'tg-hist-f' }, t.foot)
	]);
	t.set = function (v, u) { t.now.textContent = v; t.unit.textContent = u || ''; };
	return t;
}

function monthRow(m) {
	var rx = m.rx || 0, tx = m.tx || 0, tot = rx + tx;
	var s = fmtBytes(tot), sp = s.lastIndexOf(' ');
	var pRx = tot > 0 ? Math.round(100 * rx / tot) : 0;

	return E('div', { 'class': 'tg-hist-card' }, [
		E('div', { 'class': 'tg-hist-h' }, E('span', { 'class': 'tg-stats-trname' }, E('b', {}, fmtMonth(m.month)))),
		E('div', { 'class': 'tg-hist-now' }, [ s.slice(0, sp), ' ', E('small', {}, s.slice(sp + 1)) ]),
		E('div', { 'class': 'tg-stats-split' }, [
			E('span', { 'class': 'rx', 'style': 'width:' + pRx + '%' }),
			E('span', { 'class': 'tx', 'style': 'width:' + (tot > 0 ? 100 - pRx : 0) + '%' })
		]),
		E('div', { 'class': 'tg-hist-f' }, [
			E('span', {}, [ ARR_DN + ' ' + _('接收') + ' ' + fmtBytes(rx) ]),
			E('span', {}, [ ARR_UP + ' ' + _('发送') + ' ' + fmtBytes(tx) ])
		])
	]);
}

return view.extend({
	load: function () {
		return Promise.all([
			fs.exec(TR, [ 'show' ]).then(function (r) { return jparse(r.stdout); }).catch(function () { return null; }),
			fs.exec(TR, [ 'series' ]).then(function (r) { return jparse(r.stdout); }).catch(function () { return null; }),
			fs.exec(TR, [ 'history' ]).then(function (r) { return jparse(r.stdout); }).catch(function () { return null; }),
			fs.exec(MD, [ 'status' ]).then(function (r) { return jparse(r.stdout); }).catch(function () { return null; })
		]);
	},

	render: function (res) {
		var self = this;
		var traffic = res[0], series = res[1], history = res[2], modem = res[3];

		var hMonth = E('div', { 'class': 'tg-stats-main' }, '-');
		var hSplit = E('div', { 'class': 'tg-stats-trf' }, '');
		var hPill = E('span', { 'class': 'tg-stats-pill ok' }, [ E('i', {}), E('span', {}, _('在线')) ]);
		var head = E('div', { 'class': 'cbi-section tg5g tg-pg-head tg-stats-head' }, [
			E('h3', { 'class': 'tg-pg-title tg-stats-title' }, E('span', {}, _('流量统计'))),
			E('div', { 'class': 'tginfo-general' }, [
				E('div', { 'class': 'tginfo-signal tg-stats-ico ok' }),
				E('div', { 'class': 'tginfo-status' }, [ hMonth, hSplit ]),
				E('div', { 'class': 'tginfo-right' }, hPill)
			])
		]);

		var T = {
			day: tile(_('今日')),
			month: tile(_('本月')),
			total: tile(_('累计')),
			rate: tile(_('当前速率'))
		};
		var tiles = E('div', { 'class': 'tg-stats-tiles' },
			[ T.day.card, T.month.card, T.total.card, T.rate.card ]);

		var charts = E('div', { 'class': 'tg-stats-charts' }, [
			chartCard(_('信号 RSRP (dBm)'), 'of-ch-rsrp'),
			chartCard(_('信号 SINR (dB)'), 'of-ch-sinr')
		]);

		var monthsBox = E('div', { 'class': 'tg-stats-tr' }, []);
		var months = E('div', { 'class': 'cbi-section tg5g' }, [
			E('h3', {}, [ _('每月流量') ]),
			monthsBox
		]);

		var controls = E('div', { 'class': 'cbi-section tg5g' }, E('div', { 'class': 'tg-stats-ctl' }, [
			E('button', {
				'class': 'cbi-button cbi-button-action',
				'click': ui.createHandlerFn(this, function () { return self.refreshAll(); })
			}, _('刷新')),
			E('button', {
				'class': 'cbi-button tg-stats-reset',
				'title': _('把“累计”清零，每天/每月记录保留'),
				'click': ui.createHandlerFn(this, function () {
					if (!confirm(_('把“累计”清零？'))) return;
					return fs.exec(TR, [ 'reset' ]).then(function () { return self.refreshAll(); });
				})
			}, _('清零累计'))
		]));

		var cvRsrp = null, cvSinr = null;

		function apply(t, ser, hist, md) {
			var st = md || {};
			var on = st.ok !== false && st.reg === 1;

			hPill.className = 'tg-stats-pill ' + (on ? 'ok' : 'warn');
			hPill.lastChild.textContent = on ? _('在线') : _('离线');
			var mt = t ? (t.total_rx ? 0 : 0) : 0;

			hMonth.textContent = t ? fmtBytes((t.month_rx || 0) + (t.month_tx || 0)) : '-';
			hSplit.innerHTML = t
				? ARR_DN + '\u202f' + fmtBytes(t.month_rx) + ' &nbsp;' + ARR_UP + '\u202f' + fmtBytes(t.month_tx)
				: '';

			T.day.set(t ? fmtBytes((t.day_rx || 0) + (t.day_tx || 0)) : '-');
			T.month.set(t ? fmtBytes((t.month_rx || 0) + (t.month_tx || 0)) : '-');
			T.total.set(t ? fmtBytes((t.total_rx || 0) + (t.total_tx || 0)) : '-');
			T.rate.set(t ? fmtRate((t.rate_rx || 0) + (t.rate_tx || 0)) : '-');
			T.day.foot.textContent = t ? ARR_DN + ' ' + fmtBytes(t.day_rx) + '  ' + ARR_UP + ' ' + fmtBytes(t.day_tx) : '';
			T.month.foot.textContent = t ? ARR_DN + ' ' + fmtBytes(t.month_rx) + '  ' + ARR_UP + ' ' + fmtBytes(t.month_tx) : '';
			T.total.foot.textContent = t ? ARR_DN + ' ' + fmtBytes(t.total_rx) + '  ' + ARR_UP + ' ' + fmtBytes(t.total_tx) : '';
			T.rate.foot.textContent = t ? ARR_DN + ' ' + fmtRate(t.rate_rx) + '  ' + ARR_UP + ' ' + fmtRate(t.rate_tx) : '';

			/* 每月流量（本月在最上面） */
			var mrows = (hist && hist.months) ? hist.months.slice().reverse() : [];

			dom.content(monthsBox, mrows.length
				? mrows.map(function (m) { return monthRow(m); })
				: E('div', { 'class': 'cbi-section-descr' }, _('还没有数据')));

			/* 信号曲线 */
			if (!cvRsrp) {
				cvRsrp = document.querySelector('#of-ch-rsrp canvas');
				cvSinr = document.querySelector('#of-ch-sinr canvas');
			}
			var pts = (ser && ser.points) ? ser.points.slice(-MAX_POINTS) : [];
			var pick = function (field) {
				return [ { name: field, points: pts.filter(function (p) { return p[field] != null && p[field] > -999; })
					.map(function (p) { return [ p.t, p[field] ]; }) } ];
			};

			if (cvRsrp) drawChart(cvRsrp, pick('rsrp'), { fmt: function (v) { return Math.round(v) + ''; } });
			if (cvSinr) drawChart(cvSinr, pick('sinr'), { fmt: function (v) { return Math.round(v) + ''; } });
		}

		self.refreshAll = function () {
			return Promise.all([
				fs.exec(TR, [ 'show' ]).then(function (r) { return jparse(r.stdout); }).catch(function () { return null; }),
				fs.exec(TR, [ 'series' ]).then(function (r) { return jparse(r.stdout); }).catch(function () { return null; }),
				fs.exec(TR, [ 'history' ]).then(function (r) { return jparse(r.stdout); }).catch(function () { return null; }),
				fs.exec(MD, [ 'status' ]).then(function (r) { return jparse(r.stdout); }).catch(function () { return null; })
			]).then(function (r) { apply(r[0], r[1], r[2], r[3]); });
		};

		apply(traffic, series, history, modem);
		/* 首帧:render 返回后 DOM 才挂上,延后一点重画一次曲线(否则要等第一次 poll) */
		window.setTimeout(function () { self.refreshAll(); }, 300);
		poll.add(function () { return self.refreshAll(); }, POLL_SECS);

		return E('div', {}, [
			head, tiles, charts, months, controls
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});