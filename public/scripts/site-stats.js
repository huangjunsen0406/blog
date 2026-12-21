(function () {
	var API_URL = '/api/stats';
	var CACHE_KEY = 'junsen_site_stats_v1';
	var IGNORE_KEY = 'junsen_stats_ignore';
	var TIMEOUT_MS = 4000;
	var inFlight = false;

	function isReadOnlyMode() {
		try {
			if (window.location.protocol === 'file:') return true;
			var host = (window.location.hostname || '').toLowerCase();
			if (
				!host ||
				host === 'localhost' ||
				host === '127.0.0.1' ||
				host === '0.0.0.0' ||
				host === '::1' ||
				host === '[::1]' ||
				/\.local$/i.test(host) ||
				/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
			) {
				return true;
			}
			if (navigator && navigator.webdriver) return true;
			if (localStorage.getItem(IGNORE_KEY) === '1') return true;
		} catch (_) {}
		return false;
	}

	function formatNum(value) {
		var num = Number(value);
		return Number.isFinite(num) && num >= 0 ? String(Math.floor(num)) : null;
	}

	function applyStats(data) {
		if (!data || typeof data !== 'object') return false;
		var uv = formatNum(data.site_uv);
		var pv = formatNum(data.site_pv);
		var pagePv = formatNum(data.page_pv);

		var uvEl = document.getElementById('site_stat_uv');
		var pvEl = document.getElementById('site_stat_pv');
		var pagePvEl = document.getElementById('page_stat_pv');
		var footerStats = document.getElementById('site_stats_container');
		var pageContainer = document.getElementById('page_stat_container');
		var pageSep = document.getElementById('page_stat_sep');

		if (uvEl && uv !== null) uvEl.textContent = uv;
		if (pvEl && pv !== null) pvEl.textContent = pv;
		if (footerStats && (uv !== null || pv !== null)) {
			footerStats.style.display = '';
		}
		if (pagePvEl && pagePv !== null) {
			pagePvEl.textContent = pagePv;
			if (pageContainer) pageContainer.style.display = '';
			if (pageSep) pageSep.style.display = '';
		}
		return uv !== null || pv !== null || pagePv !== null;
	}

	function hideMissingStats() {
		var uvEl = document.getElementById('site_stat_uv');
		var pvEl = document.getElementById('site_stat_pv');
		var pagePvEl = document.getElementById('page_stat_pv');
		var footerStats = document.getElementById('site_stats_container');
		var pageContainer = document.getElementById('page_stat_container');
		var pageSep = document.getElementById('page_stat_sep');

		if (footerStats && (!uvEl || uvEl.textContent === '-') && (!pvEl || pvEl.textContent === '-')) {
			footerStats.style.display = 'none';
		}
		if (pageContainer && (!pagePvEl || pagePvEl.textContent === '-')) {
			pageContainer.style.display = 'none';
			if (pageSep) pageSep.style.display = 'none';
		}
	}

	function paintFromCache() {
		try {
			var raw = sessionStorage.getItem(CACHE_KEY);
			if (!raw) return;
			var cached = JSON.parse(raw);
			applyStats({ site_uv: cached.site_uv, site_pv: cached.site_pv });
		} catch (_) {}
	}

	function saveToCache(data) {
		try {
			sessionStorage.setItem(
				CACHE_KEY,
				JSON.stringify({
					site_uv: data.site_uv,
					site_pv: data.site_pv,
					ts: Date.now(),
				})
			);
		} catch (_) {}
	}

	function reportAndRender() {
		if (inFlight) return;
		var hasTarget =
			document.getElementById('site_stat_uv') ||
			document.getElementById('site_stat_pv') ||
			document.getElementById('page_stat_pv');
		if (!hasTarget) return;

		paintFromCache();
		inFlight = true;

		var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
		var timer = controller ? setTimeout(function () { controller.abort(); }, TIMEOUT_MS) : null;

		var pagePath = window.location.pathname || '/';
		var readOnly = isReadOnlyMode();
		var requestUrl = readOnly ? API_URL + '?path=' + encodeURIComponent(pagePath) : API_URL;
		var requestInit = readOnly
			? {
					method: 'GET',
					credentials: 'same-origin',
					signal: controller ? controller.signal : undefined,
				}
			: {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					credentials: 'same-origin',
					body: JSON.stringify({ path: pagePath }),
					signal: controller ? controller.signal : undefined,
				};

		fetch(requestUrl, requestInit)
			.then(function (res) {
				if (!res.ok) throw new Error('HTTP ' + res.status);
				return res.json();
			})
			.then(function (data) {
				if (applyStats(data)) {
					saveToCache(data);
				} else {
					hideMissingStats();
				}
			})
			.catch(function () {
				hideMissingStats();
			})
			.finally(function () {
				if (timer) clearTimeout(timer);
				inFlight = false;
			});
	}

	document.addEventListener('astro:page-load', reportAndRender);

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', reportAndRender, { once: true });
	} else {
		reportAndRender();
	}
})();
