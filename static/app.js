/* ==========================================================================
   FunPay Analytics — фронтенд (vanilla JS + Chart.js + Telegram Mini App)
   ========================================================================== */
(() => {
  "use strict";

  // ------------------------------------------------------------------------ //
  //  Константы и утилиты
  // ------------------------------------------------------------------------ //
  const TG = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  // Признак запуска внутри Telegram: SDK выставляет platform (не "unknown") и/или непустой initData/hash.
  // В обычном браузере telegram-web-app.js создаёт объект WebApp, но platform === "unknown" и initData === "".
  const IS_TG = !!(TG && (
    (TG.platform && TG.platform !== "unknown") ||
    (typeof TG.initData === "string" && TG.initData.length > 0) ||
    (TG.initDataUnsafe && TG.initDataUnsafe.hash)
  ));

  const PERIODS = {
    "30d": { label: "30 дней", days: 30 },
    "90d": { label: "90 дней", days: 90 },
    "365d": { label: "Год", days: 365 },
    "all": { label: "Всё время", days: null },
  };

  const MONTHS_SHORT = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
  const MONTHS_FULL = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
  const PALETTE = ["#3B82F6", "#2B7DE9", "#8B5CF6", "#14B8A6", "#F59E0B", "#EC4899", "#10B981", "#F97316", "#6366F1", "#0EA5E9"];
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const nfInt = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });
  const nf2 = new Intl.NumberFormat("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  /** Форматирование рублей: компактно для больших сумм, но точно для небольших */
  function fmtMoney(value, { compact = false } = {}) {
    const n = Number(value) || 0;
    if (compact && Math.abs(n) >= 1_000_000) return nf2.format(n / 1_000_000) + " млн ₽";
    if (compact && Math.abs(n) >= 100_000) return nfInt.format(Math.round(n / 1000)) + " тыс ₽";
    return nf2.format(n) + " ₽";
  }
  const fmtInt = (n) => nfInt.format(Number(n) || 0);
  const fmtNum = (n) => nf2.format(Number(n) || 0);

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function colorFor(str, index = 0) {
    let h = 0;
    for (let i = 0; i < String(str).length; i++) h = (h * 31 + String(str).charCodeAt(i)) >>> 0;
    // Палитра подобрана в сине-фиолетово-бирюзовой гамме
    return PALETTE[(h + index) % PALETTE.length];
  }

  function monthLabel(ym, { full = false } = {}) {
    const [y, m] = String(ym).split("-");
    const idx = Math.max(0, Math.min(11, parseInt(m, 10) - 1));
    if (full) return `${MONTHS_FULL[idx]} ${y}`;
    return y === String(new Date().getFullYear()) ? `${MONTHS_SHORT[idx]} ${y.slice(2)}` : `${MONTHS_SHORT[idx]} ${y}`;
  }

  function parseLocalDate(iso) {
    if (!iso) return null;
    // "YYYY-MM-DD HH:MM:SS" -> локальная дата
    const [d, t = "00:00:00"] = String(iso).split(/[ T]/);
    const [y, mo, da] = d.split("-").map(Number);
    const [h, mi, s] = t.split(":").map(Number);
    return new Date(y, (mo || 1) - 1, da || 1, h || 0, mi || 0, s || 0);
  }

  // ------------------------------------------------------------------------ //
  //  Состояние
  // ------------------------------------------------------------------------ //
  const state = {
    demo: false,
    period: "all",
    tab: "dashboard",
    data: null,           // ответ /api/analytics
    years: [],            // доступные годы
    year: null,           // выбранный год для Wrapped
    lotsSearch: "",
    lotsSort: { key: "revenue", dir: "desc" },
    hideSums: false,
    syncing: false,
    syncTimer: null,
    syncStartedAt: 0,
    loading: false,
  };

  const charts = { monthly: null, games: null };

  // ------------------------------------------------------------------------ //
  //  Telegram Mini App
  // ------------------------------------------------------------------------ //
  function initTelegram() {
    if (!IS_TG) return;
    document.body.classList.add("tg");
    try {
      TG.ready();
      TG.expand();
      TG.setHeaderColor && TG.setHeaderColor("#13151A");
      TG.setBackgroundColor && TG.setBackgroundColor("#13151A");
      const root = document.documentElement;
      root.style.setProperty("--tg-safe-top", `${TG.safeAreaInset && TG.safeAreaInset.top || 0}px`);
      root.style.setProperty("--tg-safe-bottom", `${TG.safeAreaInset && TG.safeAreaInset.bottom || 0}px`);
      if (TG.BackButton) {
        TG.BackButton.onClick(() => {
          if (state.tab !== "dashboard") switchTab("dashboard");
        });
      }
    } catch (err) {
      console.warn("Telegram WebApp init warning:", err);
    }
  }

  function updateTelegramTab() {
    if (!IS_TG || !TG.BackButton) return;
    try {
      if (state.tab === "wrapped") TG.BackButton.show(); else TG.BackButton.hide();
    } catch (err) { /* ignore */ }
  }

  function haptic(kind = "light") {
    if (!IS_TG || !TG.HapticFeedback) return;
    try {
      const map = { light: "impactOccurred", success: "notificationOccurred", warning: "notificationOccurred", error: "notificationOccurred" };
      if (map[kind] === "impactOccurred") TG.HapticFeedback.impactOccurred("light");
      else TG.HapticFeedback.notificationOccurred(kind);
    } catch (err) { /* ignore */ }
  }

  // ------------------------------------------------------------------------ //
  //  Уведомления / лоадер
  // ------------------------------------------------------------------------ //
  const toastBox = $("#toasts");
  function toast(message, kind = "info", timeout = 4200) {
    const el = document.createElement("div");
    el.className = `toast toast--${kind}`;
    el.setAttribute("role", kind === "error" ? "alert" : "status");
    el.innerHTML = `<span>${escapeHtml(message)}</span>`;
    toastBox.appendChild(el);
    setTimeout(() => {
      el.classList.add("is-leaving");
      setTimeout(() => el.remove(), 220);
    }, timeout);
  }
  const loader = $("#global-loader");
  function setLoading(on) {
    state.loading = on;
    loader.classList.toggle("is-active", on);
    $("#app").setAttribute("aria-busy", on ? "true" : "false");
  }

  // ------------------------------------------------------------------------ //
  //  API
  // ------------------------------------------------------------------------ //
  function getInitDataHeaders() {
    const headers = { Accept: "application/json" };
    try {
      if (window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData) {
        headers["X-Tg-Init-Data"] = window.Telegram.WebApp.initData;
      }
    } catch (err) { /* ignore */ }
    return headers;
  }

  async function apiGet(url) {
    const res = await fetch(url, { headers: getInitDataHeaders() });
    let body = null;
    try { body = await res.json(); } catch (err) { /* ignore */ }
    if (!res.ok) {
      if (res.status === 403 && !state.demo) {
        setDemo(true);
        toast("Доступ ограничен (ошибка 403). Автоматически включен демо-режим.", "warn", 5000);
      }
      const detail = body && (body.detail || body.message);
      throw new Error(typeof detail === "string" ? detail : `HTTP ${res.status}`);
    }
    return body;
  }

  async function apiPost(url) {
    const res = await fetch(url, { method: "POST", headers: getInitDataHeaders() });
    let body = null;
    try { body = await res.json(); } catch (err) { /* ignore */ }
    if (!res.ok) {
      if (res.status === 403 && !state.demo) {
        setDemo(true);
        toast("Доступ ограничен (ошибка 403). Автоматически включен демо-режим.", "warn", 5000);
      }
      const detail = body && (body.detail || body.message);
      throw new Error(typeof detail === "string" ? detail : `HTTP ${res.status}`);
    }
    return body;
  }

  async function loadAnalytics({ silent = false } = {}) {
    if (!silent) setLoading(true);
    const params = new URLSearchParams({ demo: String(state.demo), period: state.period });
    try {
      const data = await apiGet(`/api/analytics?${params.toString()}`);
      state.data = data;
      state.lotsSort = { key: "revenue", dir: "desc" };
      renderAllSafe();
      const isEmpty = !data.summary || (!data.summary.total_orders && !state.demo);
      $("#empty-overlay").hidden = !isEmpty;
      if (!isEmpty) history.replaceState(null, "", buildUrl());
    } catch (err) {
      console.error(err);
      toast(`Не удалось загрузить аналитику: ${err.message}`, "error", 6000);
    } finally {
      setLoading(false);
    }
  }

  function renderAllSafe() {
    try { renderAll(); } catch (err) {
      console.error("render error:", err);
      toast(`Ошибка отрисовки интерфейса: ${err.message}`, "error", 6000);
    }
  }

  /** Вкладки для узких экранов вне Telegram (там сайдбар скрыт, а навигация нужна) */
  function ensureMobileTabs() {
    if ($("#tg-tabs-bar")) return;
    const bar = document.createElement("nav");
    bar.id = "tg-tabs-bar";
    bar.className = "tg-tabs";
    bar.setAttribute("aria-label", "Разделы");
    bar.innerHTML = `
      <button type="button" class="tg-tabs__btn is-active" role="tab" aria-selected="true" data-tab="dashboard">Дашборд</button>
      <button type="button" class="tg-tabs__btn" role="tab" aria-selected="false" data-tab="wrapped">Итоги года</button>`;
    const panel = $("#panel-wrapped");
    panel.parentNode.insertBefore(bar, panel);
    bindTabButtons(bar);
  }

  function resizeCharts() {
    ["monthly", "games"].forEach((k) => {
      const ch = charts[k];
      if (ch && typeof ch.resize === "function") { try { ch.resize(); } catch (err) { /* ignore */ } }
    });
  }

  function buildUrl() {
    const url = new URL(window.location.href);
    if (state.demo) url.searchParams.set("demo", "true"); else url.searchParams.delete("demo");
    if (state.period !== "all") url.searchParams.set("period", state.period); else url.searchParams.delete("period");
    if (state.demo) url.hash = ""; else if (state.tab === "wrapped") url.hash = "#wrapped";
    return url.pathname + url.search + url.hash;
  }

  // ------------------------------------------------------------------------ //
  //  Верхняя панель: режим и период
  // ------------------------------------------------------------------------ //
  function syncModeButtons() {
    $$("#mode-switch .segmented__btn").forEach((btn) => {
      const active = (btn.dataset.demo === "true") === state.demo;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    $("#app").dataset.mode = state.demo ? "demo" : "real";
    $("#sidebar-mode").textContent = state.demo ? "демо" : "реальные";
  }

  function syncPeriodButtons() {
    $$("#period-switch .segmented__btn").forEach((btn) => {
      const active = btn.dataset.period === state.period;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  }

  function setDemo(demo) {
    if (state.demo === demo) return;
    state.demo = demo;
    syncModeButtons();
    haptic("light");
    toast(demo ? "Включён демо-режим (~500 обезличенных заказов)" : "Показаны реальные данные из базы", demo ? "warn" : "ok", 2600);
    loadAnalytics();
  }

  function setPeriod(period) {
    if (!PERIODS[period] || state.period === period) return;
    state.period = period;
    syncPeriodButtons();
    haptic("light");
    loadAnalytics();
  }

  // ------------------------------------------------------------------------ //
  //  Вкладки
  // ------------------------------------------------------------------------ //
  function switchTab(tab) {
    if (tab !== "dashboard" && tab !== "wrapped") return;
    state.tab = tab;
    $$(".nav__item, .tg-tabs__btn").forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    $("#panel-dashboard").hidden = tab !== "dashboard";
    $("#panel-wrapped").hidden = tab !== "wrapped";
    $("#page-title").textContent = tab === "wrapped" ? "Итоги года" : "Дашборд";
    $("#page-subtitle").textContent = tab === "wrapped"
      ? "Персональная сводка Wrapped — можно безопасно делиться скриншотом"
      : "Аналитика продаж за выбранный период";
    if (tab === "wrapped") {
      renderWrapped();
      history.replaceState(null, "", `${location.pathname}${location.search}#wrapped`);
    } else if (location.hash === "#wrapped") {
      history.replaceState(null, "", `${location.pathname}${location.search}`);
    }
    updateTelegramTab();
    window.scrollTo({ top: 0, behavior: "smooth" });
    // Контейнеры диаграмм были скрыты, пока открыта другая вкладка -- пересчитываем размеры после показа
    requestAnimationFrame(() => {
      resizeCharts();
      if (tab === "wrapped") renderWrapped();
    });
  }

  function bindTabButtons(root = document) {
    $$(".nav__item, .tg-tabs__btn", root).forEach((btn) => {
      if (btn.dataset.tabBound === "1") return;
      btn.dataset.tabBound = "1";
      btn.addEventListener("click", () => { haptic("light"); switchTab(btn.dataset.tab); });
    });
  }

  // ------------------------------------------------------------------------ //
  //  Рендер: Дашборд
  // ------------------------------------------------------------------------ //
  function renderAll() {
    if (!state.data) return;
    renderDashboard();
    renderWrapped();
    updateFooter();
  }

  function renderDashboard() {
    const d = state.data;
    const s = d.summary || {};
    const set = (key, val) => $$(`[data-kpi="${key}"]`).forEach((el) => { el.textContent = val; });

    set("total_revenue", fmtMoney(s.total_revenue, { compact: s.total_revenue >= 100_000_000 }));
    $$('[data-kpi="total_revenue"]').forEach((el) => { el.title = fmtMoney(s.total_revenue); });
    set("completed_orders", fmtInt(s.completed_orders));
    set("total_orders", fmtInt(s.total_orders));
    set("active_orders", fmtInt(s.active_orders));
    set("avg_check", fmtMoney(s.avg_check));

    // Возвраты: процент + количество
    $$('[data-kpi="refund_combo"]').forEach((el) => {
      el.innerHTML = `${fmtNum(s.refund_rate)}%<small>${fmtInt(s.refunded_orders)} шт.</small>`;
    });
    $$('[data-kpi="refund_bar"]').forEach((el) => {
      el.style.width = `${Math.max(0, Math.min(100, Number(s.refund_rate) || 0))}%`;
    });

    renderMonthlyChart(d.by_month || []);
    renderGamesChart(d.by_game || []);
    renderTopLots();
  }

  function renderMonthlyChart(byMonth) {
    const canvas = $("#chart-monthly");
    const empty = $("#chart-monthly-empty");
    if (typeof Chart === "undefined") {
      empty.textContent = "Chart.js недоступен (нет доступа к CDN)";
      empty.hidden = false;
      return;
    }

    // Заполняем «дырки» в месяцах нулями, чтобы ось была ровной
    let rows = byMonth.slice().sort((a, b) => a.month.localeCompare(b.month));
    if (rows.length > 1) {
      const filled = [];
      const [sy, sm] = rows[0].month.split("-").map(Number);
      const [ey, em] = rows[rows.length - 1].month.split("-").map(Number);
      const map = new Map(rows.map((r) => [r.month, r]));
      let y = sy, m = sm, guard = 0;
      while ((y < ey || (y === ey && m <= em)) && guard < 600) {
        const key = `${y}-${String(m).padStart(2, "0")}`;
        filled.push(map.get(key) || { month: key, revenue: 0, orders: 0 });
        m++; if (m > 12) { m = 1; y++; }
        guard++;
      }
      rows = filled;
    }
    const hasData = rows.some((r) => r.revenue > 0 || r.orders > 0);
    empty.hidden = hasData;

    const labels = rows.map((r) => monthLabel(r.month));
    const revenue = rows.map((r) => Number(r.revenue) || 0);
    const orders = rows.map((r) => Number(r.orders) || 0);

    if (charts.monthly) charts.monthly.destroy();
    charts.monthly = new Chart(canvas, {
      data: {
        labels,
        datasets: [
          {
            type: "bar",
            label: "Выручка",
            data: revenue,
            yAxisID: "y",
            order: 2,
            backgroundColor: (ctx) => {
              const { chart } = ctx;
              const { ctx: c, chartArea } = chart;
              if (!chartArea) return "rgba(59,130,246,.7)";
              const g = c.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
              g.addColorStop(0, "#60A5FA");
              g.addColorStop(1, "rgba(43,125,233,.25)");
              return g;
            },
            hoverBackgroundColor: "#7FB6FF",
            borderRadius: 7,
            borderSkipped: false,
            maxBarThickness: 34,
            categoryPercentage: 0.72,
            barPercentage: 0.82,
          },
          {
            type: "line",
            label: "Заказы",
            data: orders,
            yAxisID: "y1",
            order: 1,
            borderColor: "#A78BFA",
            backgroundColor: "rgba(139,92,246,.12)",
            borderWidth: 2.5,
            pointRadius: 0,
            pointHoverRadius: 5,
            pointHoverBackgroundColor: "#A78BFA",
            pointHoverBorderColor: "#fff",
            pointHoverBorderWidth: 2,
            tension: 0.38,
            cubicInterpolationMode: "monotone",
            fill: true,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 650, easing: "easeOutQuart" },
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "rgba(17, 20, 28, .96)",
            borderColor: "rgba(255,255,255,.12)",
            borderWidth: 1,
            titleColor: "#fff",
            bodyColor: "#D6DCEA",
            titleFont: { weight: "700", size: 13 },
            bodyFont: { size: 12.5 },
            padding: 12,
            cornerRadius: 12,
            boxPadding: 5,
            usePointStyle: true,
            displayColors: true,
            callbacks: {
              title: (items) => {
                const r = rows[items[0].dataIndex];
                return r ? monthLabel(r.month, { full: true }) : "";
              },
              label: (ctx) => ctx.dataset.label === "Выручка"
                ? `  Выручка: ${fmtMoney(revenue[ctx.dataIndex])}`
                : `  Заказов: ${fmtInt(orders[ctx.dataIndex])}`,
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            border: { display: false },
            ticks: { color: "#8E98AD", font: { size: 11.5, weight: "600" }, maxRotation: 0, autoSkipPadding: 12 },
          },
          y: {
            position: "left",
            beginAtZero: true,
            grid: { color: "rgba(42,47,61,.55)", drawTicks: false },
            border: { display: false, dash: [4, 4] },
            ticks: {
              color: "#8E98AD", font: { size: 11.5 }, padding: 8, maxTicksLimit: 6,
              callback: (v) => Number(v) >= 1000 ? `${nfInt.format(v / 1000)}к` : nfInt.format(v),
            },
          },
          y1: {
            position: "right",
            beginAtZero: true,
            grid: { display: false },
            border: { display: false },
            ticks: { color: "#A78BFA", font: { size: 11.5, weight: "600" }, padding: 6, precision: 0, maxTicksLimit: 6 },
          },
        },
      },
    });
  }

  function renderGamesChart(byGame) {
    const canvas = $("#chart-games");
    const empty = $("#chart-games-empty");
    const ranking = $("#game-ranking");
    const games = (byGame || []).filter((g) => g.revenue > 0 || g.share > 0);
    const total = games.reduce((sum, g) => sum + (Number(g.revenue) || 0), 0);
    $("#donut-total").textContent = total ? fmtMoney(total, { compact: true }) : "0 ₽";

    if (typeof Chart === "undefined") {
      empty.textContent = "Chart.js недоступен";
      empty.hidden = false;
    } else {
      const top = games.slice(0, 7);
      const rest = games.slice(7);
      const labels = top.map((g) => g.game);
      const values = top.map((g) => Number(g.revenue) || 0);
      const colors = top.map((g, i) => colorFor(g.game, i));
      if (rest.length) {
        labels.push("Другие");
        values.push(rest.reduce((sum, g) => sum + (Number(g.revenue) || 0), 0));
        colors.push("#4B5567");
      }
      empty.hidden = values.length > 0;
      if (charts.games) charts.games.destroy();
      charts.games = new Chart(canvas, {
        type: "doughnut",
        data: {
          labels,
          datasets: [{
            data: values,
            backgroundColor: colors,
            hoverBackgroundColor: colors.map((c) => c + "CC"),
            borderColor: "#1A1D25",
            borderWidth: 3,
            hoverOffset: 6,
            borderRadius: 5,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: "70%",
          animation: { animateRotate: true, duration: 750, easing: "easeOutQuart" },
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: "rgba(17, 20, 28, .96)",
              borderColor: "rgba(255,255,255,.12)",
              borderWidth: 1,
              titleColor: "#fff",
              bodyColor: "#D6DCEA",
              padding: 11, cornerRadius: 11, usePointStyle: true,
              callbacks: {
                label: (ctx) => {
                  const v = ctx.parsed || 0;
                  const share = total ? (v / total * 100).toFixed(1) : "0";
                  return ` ${fmtMoney(v, { compact: v >= 1e6 })} · ${share}%`;
                },
              },
            },
          },
        },
      });
    }

    // Таблица-рейтинг игр с прогресс-барами
    if (!games.length) {
      ranking.innerHTML = `<li class="ranking__item"><span class="muted">Нет данных за период</span></li>`;
      return;
    }
    const maxRev = Math.max(...games.map((g) => Number(g.revenue) || 0), 1);
    ranking.innerHTML = games.slice(0, 8).map((g, i) => {
      const sw = colorFor(g.game, i);
      const width = Math.max(2, (Number(g.revenue) || 0) / maxRev * 100);
      return `
        <li class="ranking__item" style="--sw:${sw}" title="${escapeHtml(g.game)}: ${escapeHtml(fmtMoney(g.revenue))} · ${g.sales} продаж">
          <span class="ranking__pos">${i + 1}</span>
          <span class="ranking__name">${escapeHtml(g.game)}</span>
          <span class="ranking__val">${escapeHtml(fmtMoney(g.revenue, { compact: g.revenue >= 100000 }))}<span class="ranking__share">${fmtNum(g.share)}%</span></span>
          <span class="ranking__bar"><i style="width:${width.toFixed(1)}%"></i></span>
        </li>`;
    }).join("");
  }

  function renderTopLots() {
    const d = state.data;
    const body = $("#top-lots-body");
    const q = state.lotsSearch.trim().toLowerCase();
    const { key, dir } = state.lotsSort;
    let lots = (d.top_lots || []).slice();
    $("#top-lots-count").textContent = String(lots.length);

    if (q) {
      lots = lots.filter((l) =>
        [l.title, l.game, l.category].some((v) => String(v || "").toLowerCase().includes(q)));
    }
    const mul = dir === "asc" ? 1 : -1;
    lots.sort((a, b) => {
      let va = a[key], vb = b[key];
      if (key === "title" || key === "game") {
        // для игры сортируем по названию + выручке как вторичному ключу
        const r = String(va || "").localeCompare(String(vb || ""), "ru", { sensitivity: "base" });
        return r * mul || (Number(b.revenue) - Number(a.revenue));
      }
      return ((Number(va) || 0) - (Number(vb) || 0)) * mul || (Number(b.sales) - Number(a.sales));
    });

    // Индикаторы в шапке
    $$("#top-lots-table th[data-sortable]").forEach((th) => {
      const active = th.dataset.sortable === key;
      th.classList.toggle("is-sorted", active);
      if (active) th.dataset.dir = dir; else delete th.dataset.dir;
      th.setAttribute("aria-sort", active ? (dir === "asc" ? "ascending" : "descending") : "none");
    });

    if (!lots.length) {
      body.innerHTML = `<tr><td colspan="5" class="table-empty">${q ? "Ничего не найдено по запросу" : "Нет данных за выбранный период"}</td></tr>`;
      return;
    }
    body.innerHTML = lots.map((l, i) => {
      const sw = colorFor(l.game || l.title, i);
      return `
        <tr>
          <td class="td-idx">${i + 1}</td>
          <td>
            <div class="td-title" title="${escapeHtml(l.title)}">
              <span class="td-title__badge" style="--sw:${sw}">${escapeHtml(String(l.game || "?").trim().charAt(0).toUpperCase() || "?")}</span>
              <span class="td-title__text">${escapeHtml(l.title)}</span>
            </div>
          </td>
          <td class="td-game hide-sm">
            <div class="td-game__name">${escapeHtml(l.game)}</div>
            <div class="td-game__cat">${escapeHtml(l.category || "")}</div>
          </td>
          <td class="num td-num">${fmtInt(l.sales)}</td>
          <td class="num td-num td-revenue">${escapeHtml(fmtMoney(l.revenue))}</td>
        </tr>`;
    }).join("");
  }

  function updateFooter() {
    const now = new Date();
    $("#footer-updated").textContent = `обновлено ${now.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })} · ${state.demo ? "демо-данные" : "реальная база"}`;
  }

  // ------------------------------------------------------------------------ //
  //  Рендер: Итоги года (Wrapped)
  // ------------------------------------------------------------------------ //
  /** Годовая сводка берётся из backend-поля by_year (строится по тем же заказам, что и дашборд). */
  function computeYearStats(year) {
    const d = state.data || {};
    const yr = d.by_year && d.by_year[String(year)];
    if (!yr) {
      return {
        year: String(year), isCurrentYear: String(year) === String(new Date().getFullYear()),
        revenue: 0, completed: 0, refunded: 0, total: 0, avgCheck: 0,
        topGame: null, topMonths: [], topCategory: null, maxOrder: d.max_order || null,
        byMonth: [],
      };
    }
    const topMonths = (d.by_month || [])
      .filter((m) => String(m.month).startsWith(String(year)) && Number(m.revenue) > 0)
      .sort((a, b) => Number(b.revenue) - Number(a.revenue));
    // На случай рассинхрона помесячных данных с годовыми -- ставим годовой пик первым
    if (yr.top_month) {
      const idx = topMonths.findIndex((m) => m.month === yr.top_month.month);
      if (idx > 0) topMonths.unshift(topMonths.splice(idx, 1)[0]);
      else if (idx === -1) topMonths.unshift({ month: yr.top_month.month, revenue: yr.top_month.revenue, orders: yr.top_month.orders || 0, completed: yr.top_month.orders || 0 });
    }
    return {
      year: String(year),
      isCurrentYear: String(year) === String(new Date().getFullYear()),
      revenue: Number(yr.revenue) || 0,
      completed: Number(yr.completed_orders) || 0,
      refunded: Number(yr.refunded_orders) || 0,
      total: Number(yr.total_orders) || 0,
      active: Number(yr.active_orders) || 0,
      avgCheck: Number(yr.avg_check) || 0,
      successRate: Number(yr.success_rate) || 0,
      topGame: yr.top_game || null,
      topMonth: yr.top_month || null,
      topCategory: yr.top_category || null,
      maxOrder: yr.max_order || null,
      topMonths,
      byMonth: (d.by_month || []).filter((m) => String(m.month).startsWith(String(year))),
    };
  }

  function buildYears() {
    const d = state.data || {};
    let years = Array.isArray(d.years) ? d.years.slice() : Object.keys(d.by_year || {});
    if (!years.length) {
      const set = new Set();
      (d.by_month || []).forEach((m) => set.add(String(m.month).slice(0, 4)));
      years = Array.from(set);
    }
    if (!years.length) years = [String(new Date().getFullYear())];
    years = years.filter((y) => /^\d{4}$/.test(y)).sort((a, b) => Number(b) - Number(a));
    state.years = years;
    const select = $("#wrapped-year");
    const prev = state.year;
    select.innerHTML = years.map((y) => `<option value="${y}">${y}${Number(y) === new Date().getFullYear() ? " · текущий" : ""}</option>`).join("");
    if (!prev || !years.includes(prev)) {
      // По умолчанию -- год с наибольшей выручкой (active_year от бэкенда уже учитывает текущий год)
      const byRev = years.slice().sort((a, b) =>
        ((d.by_year && d.by_year[b] && d.by_year[b].revenue) || 0) - ((d.by_year && d.by_year[a] && d.by_year[a].revenue) || 0));
      state.year = (d.active_year && years.includes(String(d.active_year))) ? String(d.active_year) : byRev[0];
    }
    select.value = state.year;
    select.disabled = years.length <= 1;
  }

  function renderWrapped() {
    if (!state.data) return;
    buildYears();
    const st = computeYearStats(state.year);
    const formatSum = (v) => (state.hideSums ? "" : fmtMoney(v));

    $("#wrapped-badge").textContent = `FunPay Wrapped ${st.year}`;

    // Главный заработок
    const revEl = $('[data-wrap="revenue"]');
    revEl.textContent = formatSum(st.revenue);
    revEl.dataset.raw = fmtMoney(st.revenue);

    // Мета-пилюли героя
    const pills = [];
    if (st.total) pills.push(`<span class="pill">Сделок: <b>${fmtInt(st.total)}</b></span>`);
    if (st.completed) pills.push(`<span class="pill">Успешных: <b>${fmtNum(st.successRate)}%</b></span>`);
    if (state.demo) pills.push(`<span class="pill pill--demo">Демо-режим</span>`);
    if (st.isCurrentYear) pills.push(`<span class="pill">Год ещё идёт</span>`);
    $("#wrapped-hero-meta").innerHTML = pills.join("");

    // Игра года
    const topGame = st.topGame;
    setWrap("top_game", topGame ? topGame.game : "—");
    setWrapMoney("top_game_revenue", topGame ? topGame.revenue : 0);
    setWrap("top_game_sub", topGame
      ? `${fmtInt(topGame.sales)} успешных продаж · ${fmtNum(topGame.share)}% всей выручки`
      : "Недостаточно данных");

    // Самый прибыльный месяц
    const topMonth = st.topMonths[0];
    setWrap("top_month", topMonth ? monthLabel(topMonth.month, { full: true }) : "—");
    setWrapMoney("top_month_revenue", topMonth ? topMonth.revenue : 0);
    setWrap("top_month_sub", topMonth ? `${fmtInt(topMonth.orders)} заказов за месяц` : "Недостаточно данных");

    // Самый дорогой единичный заказ (год его заказов строится из заказов выбранного периода)
    const maxOrder = st.maxOrder || null;
    setWrap("max_order_title", maxOrder ? maxOrder.title : "—");
    setWrapMoney("max_order_price", maxOrder ? maxOrder.price : 0);
    setWrap("max_order_sub", maxOrder
      ? `${maxOrder.game}${maxOrder.created_at ? " · " + maxOrder.created_at.slice(0, 10) : ""}`
      : "Недостаточно данных");

    // Закрытые сделки и доля успешных
    setWrap("closed_deals", fmtInt(st.completed));
    setWrap("closed_days", st.total ? `${fmtNum(st.successRate)}% от всех сделок` : "—");
    setWrap("closed_sub", `Успешных ${fmtInt(st.completed)} из ${fmtInt(st.total)} · возвратов ${fmtInt(st.refunded)}`);

    const successRate = Math.max(0, Math.min(100, Number(st.successRate) || 0));
    const successLabel = `${fmtNum(successRate)}%`;
    setWrap("success_rate", successLabel);
    setWrap("success_sub", `Успешных ${fmtInt(st.completed)} из ${fmtInt(st.total)} · возвратов ${fmtInt(st.refunded)}`);
    const ring = $("#wrapped-ring");
    const cLen = 2 * Math.PI * 32;
    ring.style.strokeDasharray = cLen.toFixed(2);
    ring.style.strokeDashoffset = (cLen * (1 - successRate / 100)).toFixed(2);
    $("#wrapped-ring-text").textContent = successLabel;

    // Любимая категория года (считается на бэкенде по всем завершённым заказам года)
    const topCat = st.topCategory;
    setWrap("top_category", topCat ? topCat.category : "—");
    setWrap("top_category_share", topCat ? `${fmtNum(topCat.share)}% выручки` : "—");
    setWrap("top_category_sub", topCat ? `${fmtInt(topCat.sales)} продаж · ${topCat.category}` : "Недостаточно данных");

    // Футер
    $("#wrapped-generated").textContent = new Date().toLocaleString("ru-RU", { day: "2-digit", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });

    applyHideSums();
  }

  function setWrap(key, text) {
    $$(`[data-wrap="${key}"]`).forEach((el) => {
      // У .money-элементов старая «сырая» сумма из прошлого рендера не должна всплыть при показе сумм
      if (el.classList.contains("money")) delete el.dataset.raw;
      el.textContent = text;
    });
  }
  function setWrapMoney(key, value) {
    $$(`[data-wrap="${key}"]`).forEach((el) => {
      el.dataset.raw = fmtMoney(value);
      const hidden = state.hideSums;
      el.textContent = hidden ? "" : el.dataset.raw;
    });
  }

  /**
   * Режим стримера/скриншота: точные рубли заменяются на маски «••••» (в реальном DOM-тексте
   * остаются только звёздочки), а подписи -- на проценты/агрегаты. Класс is-hidden добавляет CSS-стиль.
   */
  function applyHideSums() {
    const wrapped = $("#wrapped");
    wrapped.classList.toggle("is-hidden", state.hideSums);
    const btn = $("#wrapped-hide-btn");
    btn.setAttribute("aria-pressed", String(state.hideSums));
    btn.classList.toggle("btn--primary", state.hideSums);
    $("#wrapped-hide-text").textContent = state.hideSums ? "Показать суммы" : "Скрыть суммы (режим стримера)";

    const stars = (raw) => "•".repeat(Math.max(3, Math.min(10, String(raw || "").replace(/[^\d]/g, "").length || 4)));
    const st = state.data ? computeYearStats(state.year) : null;

    // Герой
    const revEl = $('[data-wrap="revenue"]');
    if (revEl.dataset.raw) {
      revEl.textContent = state.hideSums ? `${stars(revEl.dataset.raw)} ₽` : revEl.dataset.raw;
    }

    // Денежные значения карточек (класс .money у них есть; число «Закрытых сделок» -- тоже money-класс,
    // но без валюты, поэтому маскируем только элементы, чей raw содержит ₽)
    $$(".wcard .money").forEach((el) => {
      if (!el.dataset.raw) return;
      const raw = el.dataset.raw;
      const isMoney = /₽/.test(raw);
      el.textContent = state.hideSums && isMoney ? `${stars(raw)} ₽` : raw;
    });

    // Подпись к главной сумме
    if (st) {
      const topShare = st.revenue && st.topMonths[0]
        ? `${fmtNum(Number(st.topMonths[0].revenue) / st.revenue * 100)}%` : "—";
      const subEl = $("#wrapped-revenue-sub");
      if (state.hideSums) {
        subEl.textContent = st.revenue > 0
          ? `Суммы скрыты · топ-месяц дал ${topShare} годовой выручки · доля успешных ${fmtNum(st.successRate)}%`
          : "Суммы скрыты для безопасного шаринга";
      } else {
        subEl.textContent = `≈ ${fmtMoney(st.avgCheck, { compact: true })} в среднем с каждого заказа`;
      }
    }
  }

  async function shareWrapped() {
    haptic("light");
    const text = buildShareText();
    // В Telegram WebApp на Windows navigator.share недоступен, поэтому сначала буфер
    // (внутри Telegram его можно вставить в чат), а в браузерах с Web Share API -- нативный шаринг.
    try {
      if (navigator.share && !IS_TG) {
        await navigator.share({ title: `FunPay Wrapped ${state.year}`, text });
        return;
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
    attemptCopy(text, IS_TG
      ? "Сводка скопирована — вставьте её в чат Telegram"
      : "Сводка скопирована в буфер обмена");
  }

  function buildShareText() {
    const st = computeYearStats(state.year);
    const hide = state.hideSums;
    const money = (v) => (hide ? "•••• ₽" : fmtMoney(v));
    const topMonth = st.topMonths[0];
    const maxOrder = st.maxOrder || null;
    const lines = [
      `✨ FunPay Wrapped ${st.year}`,
      `Главный заработок: ${money(st.revenue)}`,
    ];
    if (st.topGame) lines.push(`🏆 Игра года: ${st.topGame.game} (${fmtNum(st.topGame.share)}% выручки)`);
    if (topMonth) lines.push(`📈 Лучший месяц: ${monthLabel(topMonth.month, { full: true })} — ${money(topMonth.revenue)} (${fmtNum(topMonth.orders)} заказов)`);
    if (maxOrder) lines.push(`💎 Самый дорогой заказ: ${money(maxOrder.price)} — ${maxOrder.title}`);
    lines.push(`✅ Закрытых сделок: ${fmtInt(st.completed)} из ${fmtInt(st.total)} · доля успешных ${fmtNum(st.successRate)}%`);
    if (st.topCategory) lines.push(`🎮 Любимая категория: ${st.topCategory.category} (${fmtNum(st.topCategory.share)}% выручки)`);
    if (state.demo) lines.push("(демо-данные)");
    return lines.join("\n");
  }

  function attemptCopy(text, okMsg) {
    const done = () => toast(okMsg, "ok");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }
  function fallbackCopy(text, done) {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); done(); } catch (err) { toast("Не удалось скопировать", "error"); }
    ta.remove();
  }

  // ------------------------------------------------------------------------ //
  //  Синхронизация
  // ------------------------------------------------------------------------ //
  const syncUI = {
    panel: $("#sync-panel"), bar: $("#sync-bar"), title: $("#sync-title"), stats: $("#sync-stats"),
    log: $("#sync-log"), spinner: $("#sync-spinner"), mini: $("#sync-mini"), miniBar: $("#sync-mini-bar"),
    miniText: $("#sync-mini-text"), btn: $("#sync-btn"), btnText: $("#sync-btn-text"),
  };

  function setSyncBusy(busy) {
    state.syncing = busy;
    syncUI.btn.disabled = busy;
    syncUI.btnText.textContent = busy ? "Синхронизация…" : "Синхронизировать";
    syncUI.mini.hidden = !busy;
    if (busy) syncUI.miniBar.classList.add("progress__bar--indeterminate");
    else syncUI.miniBar.classList.remove("progress__bar--indeterminate");
  }

  function showSyncPanel(show) {
    syncUI.panel.hidden = !show;
  }

  async function startSync(mode = "quick") {
    closeMenu();
    if (state.syncing) return;
    haptic("light");
    if (state.demo) {
      toast("Синхронизация работает с реальной базой. Включите реальные данные, чтобы увидеть результат.", "warn", 4200);
    }
    showSyncPanel(true);
    syncUI.panel.classList.remove("is-done", "is-error");
    syncUI.bar.classList.remove("is-done", "is-error");
    syncUI.spinner.classList.remove("is-done", "is-error");
    syncUI.bar.classList.remove("progress__bar--indeterminate");
    syncUI.bar.style.width = "0%";
    syncUI.title.textContent = mode === "full" ? "Полная выгрузка истории…" : "Быстрая догрузка новых заказов…";
    syncUI.stats.innerHTML = `<span>0% · Сохранено: 0</span>`;
    syncUI.log.textContent = "";
    setSyncBusy(true);

    try {
      const res = await apiPost(`/api/sync?mode=${encodeURIComponent(mode)}`);
      if (res.status === "already_running") toast("Синхронизация уже выполняется", "warn", 2800);
      state.syncStartedAt = Date.now();
      startSyncPolling();
    } catch (err) {
      finishSync({ state: "error", error: err.message, log: [] });
    }
  }

  function progressPercent(st) {
    if (st.state === "done") return 100;
    const found = Number(st.orders_found) || 0;
    const total = Number(st.total_orders) || 0;
    if (total > 0) {
      return Math.min(99, Math.round((found / total) * 100));
    }
    const pages = Number(st.pages_done) || 0;
    return Math.min(95, Math.round(100 * (1 - Math.exp(-pages / 6))));
  }

  function paintSync(st) {
    const pct = progressPercent(st);
    syncUI.bar.classList.remove("progress__bar--indeterminate");
    syncUI.bar.style.width = `${pct}%`;
    const pages = Number(st.pages_done) || 0, found = Number(st.orders_found) || 0, saved = Number(st.orders_saved) || 0;
    const elapsed = state.syncStartedAt ? Math.round((Date.now() - state.syncStartedAt) / 1000) : 0;
    syncUI.stats.innerHTML = `
      <span><b>${pct}%</b></span>
      <span>Страниц: <b>${fmtInt(pages)}</b></span>
      <span>Найдено: <b>${fmtInt(found)}</b></span>
      <span>Сохранено: <b>${fmtInt(saved)}</b></span>
      <span>${elapsed} с</span>`;
    syncUI.miniText.textContent = st.mode === "full" ? `Выгрузка… стр. ${pages}` : `Догрузка… стр. ${pages}`;
    if (Array.isArray(st.log) && st.log.length) {
      const logEl = syncUI.log;
      const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 24;
      logEl.textContent = st.log.join("\n");
      if (atBottom) logEl.scrollTop = logEl.scrollHeight;
    }
  }

  function finishSync(st) {
    stopSyncPolling();
    setSyncBusy(false);
    syncUI.bar.classList.remove("progress__bar--indeterminate");
    const isErr = st.state === "error";
    syncUI.panel.classList.toggle("is-error", isErr);
    syncUI.panel.classList.toggle("is-done", !isErr);
    syncUI.bar.classList.add(isErr ? "is-error" : "is-done");
    syncUI.bar.style.width = "100%";
    syncUI.spinner.classList.remove("is-done", "is-error");
    syncUI.spinner.classList.add(isErr ? "is-error" : "is-done");
    syncUI.title.textContent = isErr
      ? "Ошибка синхронизации"
      : `Готово: сохранено ${fmtInt(st.orders_saved || 0)} заказов · страниц ${fmtInt(st.pages_done || 0)}`;
    if (Array.isArray(st.log) && st.log.length) syncUI.log.textContent = st.log.join("\n");
    if (isErr) {
      toast(`Ошибка синхронизации: ${st.error || "неизвестная ошибка"}`, "error", 7000);
    } else {
      haptic("success");
      toast(`Синхронизация завершена: сохранено ${fmtInt(st.orders_saved || 0)} заказов`, "ok", 3800);
      if (!state.demo) loadAnalytics({ silent: true });
    }
  }

  function stopSyncPolling() {
    if (state.syncTimer) { clearInterval(state.syncTimer); state.syncTimer = null; }
  }

  function startSyncPolling() {
    stopSyncPolling();
    const poll = async () => {
      try {
        const st = await apiGet("/api/sync/status");
        if (st.state === "running") { paintSync(st); return; }
        if (st.state === "done" || st.state === "error") { finishSync(st); return; }
        // idle -- если это ответ на «уже запущена», ничего не делаем
        if (st.state === "idle" && Date.now() - state.syncStartedAt > 8000) {
          finishSync({ ...st, state: "done" });
        }
      } catch (err) {
        console.warn("sync poll error", err);
      }
    };
    state.syncTimer = setInterval(poll, 700);
    poll();
  }

  // Меню выпадающего списка синхронизации
  const syncMenu = $("#sync-menu");
  const syncMenuBtn = $("#sync-menu-btn");
  function openMenu() { syncMenu.hidden = false; syncMenuBtn.setAttribute("aria-expanded", "true"); }
  function closeMenu() { syncMenu.hidden = true; syncMenuBtn.setAttribute("aria-expanded", "false"); }

  // ------------------------------------------------------------------------ //
  //  События
  // ------------------------------------------------------------------------ //
  function bindEvents() {
    // Режим / период
    $$("#mode-switch .segmented__btn").forEach((btn) => btn.addEventListener("click", () => setDemo(btn.dataset.demo === "true")));
    $$("#period-switch .segmented__btn").forEach((btn) => btn.addEventListener("click", () => setPeriod(btn.dataset.period)));

    // Вкладки (сайдбар + верхний таб-бар Telegram + мобильный таб-бар)
    bindTabButtons();

    // Синхронизация
    syncUI.btn.addEventListener("click", () => startSync("quick"));
    syncMenuBtn.addEventListener("click", (e) => { e.stopPropagation(); syncMenu.hidden ? openMenu() : closeMenu(); });
    $$(".menu__item", syncMenu).forEach((item) => item.addEventListener("click", () => startSync(item.dataset.mode)));
    document.addEventListener("click", (e) => { if (!syncMenu.hidden && !e.target.closest("#sync")) closeMenu(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });
    $("#sync-close").addEventListener("click", () => { if (!state.syncing) showSyncPanel(false); else showSyncPanel(false); });

    // Поиск и сортировка топ-лотов
    let searchTimer = null;
    $("#lots-search").addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      const v = e.target.value;
      searchTimer = setTimeout(() => { state.lotsSearch = v; renderTopLots(); }, 90);
    });
    $$("#top-lots-table th[data-sortable]").forEach((th) => th.addEventListener("click", () => {
      const key = th.dataset.sortable;
      if (state.lotsSort.key === key) state.lotsSort.dir = state.lotsSort.dir === "desc" ? "asc" : "desc";
      else state.lotsSort = { key, dir: key === "title" ? "asc" : "desc" };
      renderTopLots();
    }));
    $$(".sort__btn").forEach((btn) => btn.addEventListener("click", () => {
      const key = btn.dataset.sort;
      state.lotsSort = { key, dir: key === "title" ? "asc" : "desc" };
      $$(".sort__btn").forEach((b) => { b.classList.toggle("is-active", b === btn); b.setAttribute("aria-pressed", String(b === btn)); });
      renderTopLots();
    }));

    // Wrapped
    $("#wrapped-year").addEventListener("change", (e) => { state.year = e.target.value; renderWrapped(); });
    $("#wrapped-hide-btn").addEventListener("click", () => {
      state.hideSums = !state.hideSums;
      haptic("light");
      renderWrapped();
      toast(state.hideSums ? "Режим стримера включён: суммы скрыты" : "Суммы снова видны", state.hideSums ? "ok" : "info", 2200);
    });
    $("#wrapped-share-btn").addEventListener("click", shareWrapped);

    // Пустое состояние / обновление
    $("#empty-sync-btn").addEventListener("click", () => { $("#empty-overlay").hidden = true; switchTab("dashboard"); startSync("quick"); });
    $("#empty-demo-btn").addEventListener("click", () => { $("#empty-overlay").hidden = true; setDemo(true); });
    $("#refresh-btn").addEventListener("click", () => { loadAnalytics(); toast("Данные обновлены", "ok", 1800); });

    // Навигация назад/вперёд по hash
    window.addEventListener("hashchange", () => { switchTab(location.hash === "#wrapped" ? "wrapped" : "dashboard"); });

    // Ресайз: Chart.js responsive сам подстраивается; пересчитаем при resize/ориентации
    let resizeTimer = null;
    window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(resizeCharts, 120); });
    if (IS_TG && TG.onEvent) {
      try {
        TG.onEvent("viewportChanged", () => { setTimeout(resizeCharts, 60); });
        TG.onEvent("themeChanged", () => { /* тема фиксированно тёмная */ });
      } catch (err) { /* ignore */ }
    }
  }

  // ------------------------------------------------------------------------ //
  //  Инициализация
  // ------------------------------------------------------------------------ //
  function initFromUrl() {
    const params = new URLSearchParams(location.search);
    const demoParam = (params.get("demo") || "").toLowerCase();
    state.demo = demoParam === "true" || demoParam === "1" || demoParam === "yes";
    const periodParam = params.get("period");
    state.period = periodParam && PERIODS[periodParam] ? periodParam : "all";
    state.tab = location.hash === "#wrapped" ? "wrapped" : "dashboard";
  }

  function initChartDefaults() {
    if (typeof Chart === "undefined") return;
    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily || "Inter, sans-serif";
    Chart.defaults.font.size = 12;
    Chart.defaults.color = "#8E98AD";
  }

  async function boot() {
    initTelegram();
    initFromUrl();
    syncModeButtons();
    syncPeriodButtons();
    initChartDefaults();
    bindEvents();
    // Вне Telegram на узком экране сайдбар скрыт, поэтому добавляем компактные вкладки
    if (!IS_TG && window.matchMedia && window.matchMedia("(max-width: 900px)").matches) ensureMobileTabs();
    if (IS_TG && TG.initDataUnsafe && TG.initDataUnsafe.user) {
      const u = TG.initDataUnsafe.user;
      const nick = $("#wrapped-nick");
      if (nick) { nick.textContent = `@${u.username || [u.first_name, u.last_name].filter(Boolean).join(" ") || "Telegram"}`; nick.hidden = true; }
    }
    switchTab(state.tab);
    await loadAnalytics();
    // Если синхронизация уже идёт (например, после перезагрузки страницы) -- подхватим её прогресс
    try {
      const st = await apiGet("/api/sync/status");
      if (st && st.state === "running") {
        showSyncPanel(true);
        setSyncBusy(true);
        state.syncStartedAt = Date.now();
        syncUI.bar.classList.add("progress__bar--indeterminate");
        paintSync(st);
        startSyncPolling();
      } else if (st && (st.state === "done" || st.state === "error") && st.pages_done) {
        // Показываем результат последней синхронизации, если она была недавно
        const fin = st.finished_at ? new Date(st.finished_at).getTime() : 0;
        if (fin && Date.now() - fin < 10 * 60 * 1000) { showSyncPanel(true); finishSync({ ...st, state: st.state }); }
      }
    } catch (err) { /* статус синхронизации не критичен */ }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
