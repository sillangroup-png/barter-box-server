// ============================================================================
// attribution.js — расчёт «вклада в продажи» (колонка «Авто (Kaspi)») для интеграций
// блогеров по заказам Kaspi. Результат пишется в public.influencer_placements
// (auto_contribution_units/kzt/status/note/computed_at) — БД и поля те же, что раньше.
//
// v9 (15.10.2026) — МЕТОД АНАЛИТИКА: «вклад = продажи сверх обычного уровня в дни выхода».
// (v8 — модель «продажи ↔ охват» — давала нереальные суммы мелким на постоянно рекламируемых товарах.)
//
// 1. ЗАКАЗЫ ПО ДНЯМ (дата заказа по Алматы): analytics.kaspi_live_order_entries по SKU, строка = entry_id,
//    без отмен (статус строки ИЛИ отмена в kaspi_orders_register) и без заказов с возвратом.
// 2. ОБЫЧНЫЙ УРОВЕНЬ выхода — среднее продаж в день (≥3 дней), по порядку:
//    (1) 7 дней до выхода при той же цене (±5%), в которые о товаре не писали другие блогеры
//        (ни в этот, ни в предыдущий день не было выходов этого SKU);
//    (2) до выхода цена была другой → дни после выхода (3–10-й) при той же цене, без других блогеров;
//    (3) дни до выхода без других блогеров при другой цене — пересчёт на цену выхода по прошлым сменам цены;
//    (4) чистых дней нет (товар рекламируют каждый день) → 7 дней до выхода вместе с рекламой других,
//        уверенность низкая; иначе «—».
// 3. ЦЕНА: влияние цены — по прошлым сменам цены этого товара (устойчивая регрессия по всей истории:
//    продажи = a + b·реклама рядом + c·ln цены, c < 0). Если в день окна цена другая (скидка) —
//    ожидаемые продажи = обычный уровень × эффект цены: скидка сама по себе не идёт блогеру.
// 4. ОКНО: с дня выхода (или со следующего, если выход вечером), пока продажи выше ожидаемых; у мелких не
//    больше 7 дней, у крупных — только день выхода и следующий (v10). Начало — выше на 2×√ожидаемого, продолжение — на 1×√ (обычный разброс не всплеск).
//    Всплеска нет → вклад 0.
// 5. ДЕЛЁЖ: если в этот день всплеск относится к нескольким выходам этого товара — по охвату × формат
//    (Stories ×2); выход один — весь прирост ему. Потолок (v13): не больше 1 покупки на 330 просмотров и 25 ₸ на просмотр.
// 6. Сумма = прирост в шт × фактическая цена дня. Уверенность: высокая — обычный уровень по (1)/(2) и
//    своя доля ≥ 50%; средняя — пересчёт по цене или делёж; низкая — (4) или охват оценён.
//
// Метка в начале заметки (новых колонок нет): ⟦v8;t=итого;d0=день выхода;tl=следующие дни;c=H|M|L;
//   re=1 если охват оценён;g=1 если всплеск ещё идёт⟧ (префикс v8 оставлен для совместимости с фронтом)
//
// 7. Ручной вклад менеджера живёт в barter-box и главнее. Одна интеграция в обеих таблицах —
//    один раз (строка крупных), вторая duplicate. Отменённые (cancelled) не считаются.
// ============================================================================

const PARAMS_VERSION = "attrib-v13.9-2026-12-21";
// Ключ ролика по ссылке: Instagram /reel|p|tv/<код>, TikTok /video/<id>, иначе ссылка без параметров.
function videoKey(url) {
  const u = String(url || "").trim();
  if (!u || !/^https?:\/\//i.test(u)) return null;
  let m = u.match(/instagram\.com\/(?:[^/]+\/)?(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/i);
  if (m) return `ig:${m[1]}`;
  m = u.match(/tiktok\.com\/.*video\/(\d+)/i);
  if (m) return `tt:${m[1]}`;
  if (/drive\.google\.com/i.test(u)) return null; // папка с материалами, не ролик
  return u.split(/[?#]/)[0].replace(/\/+$/, "").toLowerCase();
}
// v13.2 (27.11.2026, Madlen 7–8.11: охват не заполнен → брался медианный охват ВСЕХ выходов ≈9,7 тыс. и потолок 25 ₸/просмотр
//   срезал вклад до ~242 тыс.): если охват не заполнен — сначала охват этого же блогера по другим выходам, потом медиана
//   своего типа (крупные отдельно от микро); при охвате «по медиане» потолок по охвату не применяется.
// v13 (20.11.2026, замечание Нины: «5 000 просмотров не принесут 500 000 продаж»; смены цен; Kaspi Жұма 5–8.11):
// 1) потолок жёстче и по деньгам: не больше 1 покупки на 330 просмотров И не больше 25 ₸ вклада на просмотр
//    (25 ₸ — 95% всех 831 выходов MIXIT в Blogery Audit; медиана 1,8 ₸). Потолок действует и когда охват оценён.
// 2) дни общих распродаж Kaspi (Kaspi Жұма и т.п., STORE_PROMO_DEFAULT / env ATTRIB_PROMO_DAYS) СЧИТАЮТСЯ (v13.1, Нина:
//    «не надо так подрезать, считать, но учитывать, что была Жұма и акция»): ожидание = обычный уровень × большее из
//    (влияние цены, рост магазина, но не больше ×2) — скидка и акция не умножаются друг на друга. Нет фона магазина —
//    только влияние цены, как раньше. Шлейф и обычные дни — как в v12 (без поправки на рост магазина).
// v10 (21.10.2026, решение Нины): окно у крупных — только день выхода и следующий (у них часто сторис,
// продажи в первые сутки); у мелких — как в v9, до 7 дней. В общий день прирост делится между крупными
// и мелкими только при заметном пересечении: если охват одной стороны в этот день меньше 20% охвата
// другой — весь прирост дня идёт другой стороне (крупный 500 тыс. + мелкий 20 тыс. → всё крупному;
// мелкие 700 тыс. + крупный 500 тыс. → делят по охвату).
const LARGE_WINDOW_DAYS = 2;
// v11 (21.10.2026): шлейф — 50% подъёма над уровнем до кампании, не попавшего в пики.
const TAIL_SHARE = 0.5;
// v12 (30.10.2026, по замечанию аналитика «шлейф = верхняя оценка»): шлейф мелких короче — 7 дней, вдвое за 2 дня;
// уровень до кампании поправляется на общий фон магазина (контрольная группа — все товары, которые блогеры
// не рекламировали: если весь Kaspi вырос из-за сезона/рекламы Kaspi, этот рост блогерам не идёт);
// в дни скидки (цена ниже обычной больше чем на 5%) шлейфа нет — рост в такие дни отдаём акции.
const TAIL_DAYS_MICRO = 7, TAIL_HALF_LIFE_MICRO = 2;
const QUIET_DAYS = 14;          // «тихий» день для уровня до кампании: 14 дней до него о товаре никто не выходил
const CONTROL_SMOOTH_DAYS = 7;  // фон магазина — среднее за 7 дней (сглаживает дни недели)
const CONTROL_INDEX_MIN = 0.5, CONTROL_INDEX_MAX = 3;
const PROMO_PRICE_DROP = 0.05;
const TAIL_DAYS_LARGE = 2, TAIL_HALF_LIFE_LARGE = 1;
const OVERLAP_MIN_SHARE = 0.2;

const ASSUMED_POST_HOUR = { barter_box_deals: 12, barter_box_micro: 16 };
const KERNEL_DAYS = 7;
const HALF_LIFE_HOURS_VIDEO = 24;
const HALF_LIFE_HOURS_STORIES = 8;
const MIN_FIT_DAYS = 10;
const MIN_EXPOSED_DAYS = 4;
const PRICE_DRIFT_TOLERANCE = 0.05;
const MAX_PURCHASES_PER_VIEW = 1 / 3000;         // v13.4: сторис — не больше 1 покупки на 3 000 просмотров (факт по ссылкам Kaspi ≈1 на 3–4 тыс.)
const MAX_PURCHASES_PER_VIEW_VIDEO = 1 / 5000;   // v13.3: видео — не больше 1 покупки на 5 000 просмотров
const MIN_VIDEO_VIEWS = 10000;
const DEFAULT_PRICE_ELASTICITY = 1.5;            // v13.4: если влияние цены по истории не видно — цена ниже на 10% ≈ продажи выше на ~15%
const PRECAMPAIGN_DAYS = 14;                     // v13.4: обычный уровень — до 14 «тихих» дней до начала кампании по товару                   // v13.3: видео меньше 10 000 просмотров — вклад 0
const MAX_KZT_PER_VIEW = 25;
const STORE_LIFT_MAX = 6, PROMO_LIFT_CAP = Math.max(1, Number(process.env.ATTRIB_PROMO_LIFT_CAP) || 2); // поправка на Жұму не больше ×2 (меняется в Render)
// Общие распродажи Kaspi: «YYYY-MM-DD» или «YYYY-MM-DD..YYYY-MM-DD», через запятую. Kaspi Жұма осень 2026 — 5–8 ноября.
function promoDaysFrom(spec) {
  const out = new Set();
  for (const part of String(spec || "").split(/[,;\s]+/).filter(Boolean)) {
    const [a, b] = part.split("..");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a)) continue;
    const end = /^\d{4}-\d{2}-\d{2}$/.test(b || "") ? b : a;
    for (let d = a, i = 0; d <= end && i < 60; d = addDaysStr(d, 1), i++) out.add(d);
  }
  return out;
}
const STORE_PROMO_DEFAULT = "2026-11-05..2026-11-08";
const HUBER_K = 1.5;

const FORMAT_COEF_STORIES = 2;
const FORMAT_COEF_DEFAULT = 1;
function formatOf(platform) {
  const p = String(platform || "").toLowerCase();
  if (/stories|сторис/.test(p)) return { coef: FORMAT_COEF_STORIES, label: "Stories ×2", stories: true };
  if (/reels|рилс|tiktok|тикток|shorts|видео|video|youtube/.test(p)) return { coef: FORMAT_COEF_DEFAULT, label: "видео ×1", stories: false };
  return { coef: FORMAT_COEF_DEFAULT, label: p ? `«${platform}» ×1` : "формат не указан ×1", stories: false };
}
const EXCLUDED_ORDER_STATUSES = ["CANCELLED", "CANCELLING"];

// Коды каталога поставщика без заказов в Kaspi → живая карточка того же товара (проверено 30.09.2026).
const CATALOG_CODE_MAP = {
  "4620400208590": "2000000043463", // v13.4: MIXIT LAB Atopyx C3 — на Kaspi «Набор для лица для очень сухой и сухой кожи»
  "4620400208699": "4650358457580", // v13.7: набор Vitamin C (энзимная пудра + крем) — код поставщика → карточка Kaspi Glow Skin Set
  "4650358458891": "4650358457580", // v13.7: вторая карточка Vitamin C Glow Skin Set на Kaspi (54 шт с 14.12) → основная
  // v13.8: коды без заказов в Kaspi из декабрьских интеграций → живые карточки
  "4620400208651": "SKUA001064500", // адвент-календарь 14 дней
  "4620400209627": "2000000041933", // набор PDRN (сыворотка, крем-бустер, пэды)
  "7200116": "2000000043227",       // набор Grow Pro шампунь + кондиционер 1000 мл
  "4620400202253": "SKUA000932200", // тушь LashLust Volume Max
  "4650358450314": "SKUA000571900", // тушь Volumizing Touch, черный
  "154010969": "4650358450284",     // минеральная пудра (ID товара Kaspi)
  "120872521": "2000000034256",     // набор Collagen + Biotin (ID товара Kaspi)
  "169073438": "4620400204318",     // стик для контуринга 01 (ID товара Kaspi)
  "167923710": "4620400204370",     // стик для контуринга 02 (ID товара Kaspi)
  "167924188": "4620400204387",     // румяна в стике 01 (ID товара Kaspi)
  "167969288": "4620400204394",     // румяна в стике 02 (ID товара Kaspi)
  "4620400207302": "4620400210081", // v13.4: палетка Hot Cherry/бургунди (207302 — Sirena Charm)
  SKUA000932400: "4620400203526", // тональный флюид 01
  SKUA000932500: "4620400203533", // тональный флюид 02
  SKUA000662900: "2000000034256", // набор Collagen&Biotin
  SKUA000635300: "4650358457429", // спрей-фиксатор
  SKUA000677100: "4650358455579", // крем Vitamin C
  SKUA000834500: "4680607211953", // ламинирующая маска
  SKUA001006300: "4620400204820", // блеск cherry cola
  SKUA001006500: "4620400204318", // стик для контуринга 01
  "4650195821414": "SKU0014304000", // гидрофильное масло Mango
};

// v13.6: замена применяется всегда, даже если у старого кода появились единичные заказы
// (4620400208590 — вторая карточка Atopyx на Kaspi, 4 шт за 16–18.12, из-за неё вклад был 0).
// v13.9: товары, по которым вклад только вручную (сезонные — авторасчёт завышает).
const MANUAL_ONLY_CODES = new Set(["SKUA001064500"]); // адвент-календарь 14 дней

const CATALOG_CODE_FORCE = new Set(["4620400208590", "4620400208699", "4650358458891"]);

const NO_NUMBER_STATUSES = new Set([
  "no_published_date", "no_sku_code", "no_sku_data", "no_kaspi_data",
  "needs_reach_data", "baseline_uncertain", "partial_time_data",
  "duplicate", "compute_error", "window_open", "kaspi_data_pending",
]);
const CONF_LABEL = { H: "высокая", M: "средняя", L: "низкая" };
const CONF_RANK = { H: 3, M: 2, L: 1 };

// ---------------------------------------------------------------------------
// Утилиты (даты — 'YYYY-MM-DD' по Алматы)
// ---------------------------------------------------------------------------
// v13.8: из поля берём только похожее на код (6+ цифр или SKU…): «=4620400204646», «оттенок 01 / 167923710 - оттенок 02» больше не ломают расчёт.
function splitCodes(raw) {
  return (raw || "").split(/[,+;\s\/]+/).map((s) => s.trim().replace(/^[=#№]+/, "")).filter((s) => /^(\d{6,}|SKU[A-Z0-9]+)$/i.test(s));
}
function almatyTodayStr() { return new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10); }
function almatyNowHour() { return new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 13); }
function addDaysStr(dateStr, n) { const d = new Date(dateStr + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5); }
function dowOf(date) { return new Date(date + "T00:00:00Z").getUTCDay(); }
function fmt(n) { return Math.round(n).toLocaleString("ru-RU").replace(/\s/g, " "); }
function fmtQ(n) { return (Math.round(n * 10) / 10).toLocaleString("ru-RU").replace(/\s/g, " "); }
function ddmmD(d) { return `${d.slice(8, 10)}.${d.slice(5, 7)}`; }
function normalizeHandle(h) {
  let s = (h || "").trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "").replace(/^www\./, "");
  s = s.replace(/^(instagram\.com|instagr\.am|tiktok\.com)\//, "");
  s = s.split(/[?#]/)[0].replace(/^@/, "");
  s = s.split("/")[0].replace(/^@/, "");
  return s;
}
function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function makeTag(o) {
  const parts = ["v8"];
  for (const k of ["t", "d0", "tl", "sl", "c", "bt", "r2", "re", "g"]) if (o[k] != null) parts.push(`${k}=${o[k]}`);
  return `⟦${parts.join(";")}⟧`;
}
function parseTag(note) {
  const m = String(note || "").match(/^⟦v[78];([^⟧]*)⟧/);
  if (!m) return null;
  const o = {};
  m[1].split(";").forEach((kv) => { const [k, v] = kv.split("="); if (k) o[k] = v; });
  return o;
}
// Доля эффекта выхода, пришедшаяся на календарный день dayIdx (0 = день выхода): экспонента с
// периодом полураспада hl часов, отсчёт от часа выхода postHour.
function kernelShare(dayIdx, postHour, hl) {
  const s = Math.max(0, dayIdx * 24 - postHour), e = dayIdx * 24 + 24 - postHour;
  if (e <= 0) return 0;
  return Math.pow(2, -s / hl) - Math.pow(2, -e / hl);
}
// Устойчивая линейная регрессия y = a + b·x (Huber, несколько итераций). Возвращает a, b, se(b), t, r2.
function robustFit(xs, ys) {
  const n = xs.length;
  let w = Array(n).fill(1), a = 0, b = 0;
  const wls = () => {
    let sw = 0, sx = 0, sy = 0;
    for (let i = 0; i < n; i++) { sw += w[i]; sx += w[i] * xs[i]; sy += w[i] * ys[i]; }
    const mx = sx / sw, my = sy / sw;
    let sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) { sxx += w[i] * (xs[i] - mx) ** 2; sxy += w[i] * (xs[i] - mx) * (ys[i] - my); }
    if (sxx <= 0) return false;
    b = sxy / sxx; a = my - b * mx;
    return true;
  };
  if (!wls()) return null;
  for (let it = 0; it < 6; it++) {
    const res = ys.map((y, i) => y - a - b * xs[i]);
    const mad = median(res.map((r) => Math.abs(r - median(res)))) || 0;
    const s = mad > 0 ? mad / 0.6745 : (Math.sqrt(res.reduce((q, r) => q + r * r, 0) / n) || 1);
    w = res.map((r) => { const u = Math.abs(r) / (HUBER_K * s); return u <= 1 ? 1 : 1 / u; });
    if (!wls()) return null;
  }
  // Стандартная ошибка b и R² — по взвешенным остаткам.
  let sw = 0, sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sw += w[i]; sx += w[i] * xs[i]; sy += w[i] * ys[i]; }
  const mx = sx / sw, my = sy / sw;
  let sxx = 0, sse = 0, sst = 0;
  for (let i = 0; i < n; i++) {
    sxx += w[i] * (xs[i] - mx) ** 2;
    const r = ys[i] - a - b * xs[i];
    sse += w[i] * r * r; sst += w[i] * (ys[i] - my) ** 2;
  }
  const dof = Math.max(1, n - 2);
  const se = sxx > 0 ? Math.sqrt(sse / dof / sxx) : Infinity;
  return { a, b, se, t: se > 0 && Number.isFinite(se) ? b / se : 0, r2: sst > 0 ? Math.max(0, 1 - sse / sst) : 0, n };
}

// Устойчивая регрессия y = a + b·x1 + c·x2 (Huber). Возвращает a, b, c, se(b), t(b), r2.
function solve3(M, v) {
  const A = M.map((r, i) => r.concat([v[i]]));
  for (let i = 0; i < 3; i++) {
    let p = i; for (let r = i + 1; r < 3; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    if (Math.abs(A[p][i]) < 1e-12) return null;
    [A[i], A[p]] = [A[p], A[i]];
    for (let r = 0; r < 3; r++) if (r !== i) { const f = A[r][i] / A[i][i]; for (let c = i; c < 4; c++) A[r][c] -= f * A[i][c]; }
  }
  return [A[0][3] / A[0][0], A[1][3] / A[1][1], A[2][3] / A[2][2]];
}
function robustFit2(x1, x2, ys) {
  const n = ys.length;
  let w = Array(n).fill(1), coef = null;
  const wls = () => {
    const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], v = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const r = [1, x1[i], x2[i]];
      for (let j = 0; j < 3; j++) { v[j] += w[i] * r[j] * ys[i]; for (let k = 0; k < 3; k++) M[j][k] += w[i] * r[j] * r[k]; }
    }
    const c = solve3(M, v);
    if (!c) return null;
    coef = c; return M;
  };
  let M = wls();
  if (!M) return null;
  for (let it = 0; it < 6; it++) {
    const res = ys.map((y, i) => y - coef[0] - coef[1] * x1[i] - coef[2] * x2[i]);
    const mres = median(res);
    const mad = median(res.map((r) => Math.abs(r - mres))) || 0;
    const sc = mad > 0 ? mad / 0.6745 : (Math.sqrt(res.reduce((q, r) => q + r * r, 0) / n) || 1);
    w = res.map((r) => { const u = Math.abs(r) / (HUBER_K * sc); return u <= 1 ? 1 : 1 / u; });
    M = wls();
    if (!M) return null;
  }
  let sw = 0, sy = 0, sse = 0, sst = 0;
  for (let i = 0; i < n; i++) { sw += w[i]; sy += w[i] * ys[i]; }
  const my = sy / sw;
  for (let i = 0; i < n; i++) { const r = ys[i] - coef[0] - coef[1] * x1[i] - coef[2] * x2[i]; sse += w[i] * r * r; sst += w[i] * (ys[i] - my) ** 2; }
  const sigma2 = sse / Math.max(1, n - 3);
  const e1 = solve3(M, [0, 1, 0]);
  const varB = e1 ? sigma2 * e1[1] : Infinity;
  const se = varB > 0 ? Math.sqrt(varB) : Infinity;
  return { a: coef[0], b: coef[1], c: coef[2], se, t: Number.isFinite(se) && se > 0 ? coef[1] / se : 0, r2: sst > 0 ? Math.max(0, 1 - sse / sst) : 0, n };
}

// ---------------------------------------------------------------------------
// ЧИСТАЯ функция расчёта (без базы).
//   placements — вышедшие интеграции [{id, source, blogger_handle, reach, followers, platform, kaspi_code, published_date}]
//   resolution — Map исходный код → живой код | null
//   daily      — Map код → Map 'YYYY-MM-DD' → {lines,cancelled,returned,netLines,qty,kzt}
//   weekdayFactor — [7] (0 = вс), среднее ≈ 1
//   listedSince, feedStart, lastCompleteDay ('YYYY-MM-DD' — последний полностью загруженный день)
// ---------------------------------------------------------------------------
const EMPTY = Object.freeze({ lines: 0, cancelled: 0, returned: 0, netLines: 0, qty: 0, kzt: 0 });
function planAttribution({ placements, resolution, daily, weekdayFactor, listedSince, feedStart, lastCompleteDay, control, promoSpec }) {
  // v13: дни общих распродаж Kaspi и рост магазина в день d относительно дней обычного уровня (товары без блогеров).
  const promoDays = promoDaysFrom(promoSpec != null ? promoSpec : [STORE_PROMO_DEFAULT, process.env.ATTRIB_PROMO_DAYS || ""].join(","));
  const storeLift = (d, bdays) => {
    if (!control || !control.size) return null;
    const c = control.get(d); if (c == null) return null;
    const b = (bdays || []).map((x) => control.get(x)).filter((x) => x != null && x > 0);
    if (b.length < 2) return null;
    const avg = b.reduce((a, v) => a + v, 0) / b.length;
    return avg > 0 ? Math.min(STORE_LIFT_MAX, c / avg) : null;
  };
  // Фон магазина по дням (контрольная группа): скользящее среднее за CONTROL_SMOOTH_DAYS по товарам без блогеров.
  const ctrlAvgCache = new Map();
  const ctrlAvg = (d) => {
    if (!control || !control.size) return null;
    if (ctrlAvgCache.has(d)) return ctrlAvgCache.get(d);
    let sum = 0, n = 0;
    for (let k = 0; k < CONTROL_SMOOTH_DAYS; k++) { const x = control.get(addDaysStr(d, -k)); if (x != null) { sum += x; n++; } }
    const v = n >= 4 ? sum / n : null;
    ctrlAvgCache.set(d, v);
    return v;
  };
  const results = new Map();
  const V = ` [${PARAMS_VERSION}]`;
  const setNo = (id, status, note) => results.set(String(id), { status, units: null, kzt: null, note: note + V });
  const wf = Array.isArray(weekdayFactor) && weekdayFactor.length === 7 ? weekdayFactor.map((x) => (Number(x) > 0 ? Number(x) : 1)) : Array(7).fill(1);
  const rec = (code, d) => (daily.get(code) && daily.get(code).get(d)) || EMPTY;

  // Оценка охвата, если он не заполнен: подписчики × медианное (охват/подписчики), иначе медианный охват.
  const ratios = placements.filter((p) => Number(p.reach) > 0 && Number(p.followers) > 0).map((p) => Number(p.reach) / Number(p.followers));
  const reachRatio = Math.min(3, Math.max(0.05, median(ratios) || 0.3));
  const medianReach = median(placements.map((p) => Number(p.reach)).filter((x) => x > 0)) || 10000;
  const medianReachBySource = {};
  for (const src of new Set(placements.map((p) => p.source))) medianReachBySource[src] = median(placements.filter((p) => p.source === src).map((p) => Number(p.reach)).filter((x) => x > 0)) || medianReach;
  // Охват этого же блогера по другим выходам (ник без @, точек и подчёркиваний: @madlen = @_m_a_d_l_e_n).
  const hkey = (h) => normalizeHandle(h).replace(/[^a-z0-9а-яё]/g, "");
  const ownReach = new Map();
  for (const p of placements) { const k = hkey(p.blogger_handle), r = Number(p.reach); if (k && r > 0) (ownReach.get(k) || ownReach.set(k, []).get(k)).push(r); }

  // --- 1. Кто участвует ---
  const eligible = [];
  for (const p of placements) {
    const d0 = p.published_date;
    if (!d0) { setNo(p.id, "no_published_date", "Статус «опубликовано», но дата публикации не заполнена."); continue; }
    const raw = splitCodes(p.kaspi_code);
    if (!raw.length) { setNo(p.id, "no_sku_code", "ШК/SKU не указан — рекламируемый товар не определён."); continue; }
    const dead = raw.filter((c) => !resolution.get(c));
    if (dead.length) { setNo(p.id, "no_sku_data", `Код ${dead.join(", ")} не найден в заказах Kaspi (и замены нет ни в каталоге, ни в справочнике product_aliases) — впишите живой код товара.`); continue; }
    if (feedStart && d0 < feedStart) { setNo(p.id, "no_kaspi_data", `Выход ${ddmmD(d0)} раньше начала истории заказов Kaspi (${feedStart}).`); continue; }
    if (!lastCompleteDay || d0 > lastCompleteDay) { setNo(p.id, "window_open", `Выход ${ddmmD(d0)}: день ещё не закончился или заказы за него не загружены — сумма появится завтра.`); continue; }
    const codes = [...new Set(raw.map((c) => resolution.get(c)))].sort();
    if (codes.some((c) => MANUAL_ONLY_CODES.has(c))) { setNo(p.id, "baseline_uncertain", "Сезонный товар (адвент-календарь): спрос перед Новым годом растёт и без блогеров, авторасчёт его завышает. Вклад ставится вручную — по ссылке Kaspi и всплеску."); continue; }
    const replaced = raw.filter((c) => resolution.get(c) !== c).map((c) => `${c}→${resolution.get(c)}`);
    const format = formatOf(p.platform);
    eligible.push({ ...p, id: String(p.id), d0, codes, replaced, format, handle: normalizeHandle(p.blogger_handle),
      postHour: ASSUMED_POST_HOUR[p.source] != null ? ASSUMED_POST_HOUR[p.source] : 12,
      hl: format.stories ? HALF_LIFE_HOURS_STORIES : HALF_LIFE_HOURS_VIDEO });
  }

  // --- 2. Дубли одной интеграции в двух таблицах ---
  // v13.5 (15.12.2026, Нина: dehnara 10.12 и sabi.sultan_ 11.12 — два РАЗНЫХ ролика склеивались в «дубль»):
  //   блогер + дата + товар ещё не значит одна интеграция. Склеиваем только если ссылка на ролик та же
  //   или у одной из строк ссылки нет; разные ссылки — разные выходы, каждый со своим охватом.
  const roughGroups = new Map();
  for (const p of eligible) {
    const key = p.handle ? `${p.handle}|${p.d0}|${p.codes.join(",")}` : `id:${p.id}`;
    if (!roughGroups.has(key)) roughGroups.set(key, []);
    roughGroups.get(key).push(p);
  }
  const groups = [];
  for (const members of roughGroups.values()) {
    const byVideo = new Map();
    const noVideo = [];
    for (const m of members) {
      const v = videoKey(m.video_url);
      if (!v) { noVideo.push(m); continue; }
      if (!byVideo.has(v)) byVideo.set(v, []);
      byVideo.get(v).push(m);
    }
    const clusters = [...byVideo.values()];
    if (!clusters.length) { groups.push(members); continue; }
    // строки без ссылки — та же интеграция из другой таблицы: к ролику с наибольшим охватом
    if (noVideo.length) {
      clusters.sort((a, b) => Math.max(...b.map((m) => Number(m.reach) || 0)) - Math.max(...a.map((m) => Number(m.reach) || 0)));
      clusters[0].push(...noVideo);
    }
    groups.push(...clusters);
  }
  const primaries = [];
  for (const members of groups) {
    members.sort((a, b) => (a.source === b.source ? Number(a.id) - Number(b.id) : a.source === "barter_box_deals" ? -1 : 1));
    const primary = members[0];
    const reaches = members.map((m) => Number(m.reach) || 0).filter((r) => r > 0);
    const followers = Math.max(0, ...members.map((m) => Number(m.followers) || 0));
    if (reaches.length) { primary.reachUsed = Math.max(...reaches); primary.reachEstimated = null; }
    else if (followers > 0) { primary.reachUsed = Math.round(followers * reachRatio); primary.reachEstimated = `охват не заполнен — оценка по подписчикам: ${fmt(followers)} × ${reachRatio.toFixed(2)} ≈ ${fmt(primary.reachUsed)}`; }
    else if (ownReach.has(hkey(primary.blogger_handle))) { primary.reachUsed = Math.round(median(ownReach.get(hkey(primary.blogger_handle)))); primary.reachEstimated = `охват не заполнен — взят охват этого блогера по другим выходам ≈ ${fmt(primary.reachUsed)}`; }
    else { primary.reachUsed = Math.round(medianReachBySource[primary.source] || medianReach); primary.reachFromMedian = true; primary.reachEstimated = `охват и подписчики не заполнены — взят медианный охват ${primary.source === "barter_box_deals" ? "крупных" : "микро"} выходов ≈ ${fmt(primary.reachUsed)}`; }
    primary.weight = Math.sqrt(primary.reachUsed) * primary.format.coef;
    primary.duplicates = members.slice(1);
    primaries.push(primary);
    for (const dup of members.slice(1)) {
      setNo(dup.id, "duplicate", `Та же интеграция (${dup.blogger_handle}, ${dup.d0}, ${dup.codes.join(", ")}) уже учтена в строке id ${primary.id} — сумма записана там, чтобы не задвоить заказы.`);
    }
  }

  // --- 3. Расчёт по SKU (v9: «продажи сверх обычного уровня в дни выхода», метод аналитика) ---
  const byCode = new Map();
  for (const p of primaries) for (const c of p.codes) { if (!byCode.has(c)) byCode.set(c, []); byCode.get(c).push(p); }
  const perPlacement = new Map();
  const push = (id, x) => { if (!perPlacement.has(id)) perPlacement.set(id, []); perPlacement.get(id).push(x); };

  for (const [code, members] of byCode) {
    const startD = [feedStart, listedSince && listedSince.get(code)].filter(Boolean).sort().pop() || feedStart;
    const inHistory = (d) => d >= startD && d <= lastCompleteDay;
    const days = [];
    for (let d = startD; d && d <= lastCompleteDay; d = addDaysStr(d, 1)) days.push(d);
    // Цена дня: средняя фактическая (тенге/шт); в день без продаж — последняя известная.
    const prices = days.map((d) => rec(code, d)).filter((r) => r.qty > 0).map((r) => r.kzt / r.qty);
    const medPrice = median(prices);
    const dayPrice = new Map();
    { let last = medPrice || 0; for (const d of days) { const r = rec(code, d); if (r.qty > 0) last = r.kzt / r.qty; dayPrice.set(d, last); } }
    const lnP = (d) => (medPrice && dayPrice.get(d) > 0 ? Math.log(dayPrice.get(d) / medPrice) : 0);

    // Влияние цены — по прошлым сменам цены этого товара: устойчивая регрессия по всей истории
    // продажи = a + b·(реклама рядом) + c·ln(цена). c < 0 — «насколько больше продаётся при более низкой цене»
    // без рекламы. Реклама в модели нужна только чтобы её всплески не приписались цене.
    const E = new Map(days.map((d) => [d, 0]));
    for (const m of members) for (let k = 0; k < KERNEL_DAYS; k++) {
      const d = addDaysStr(m.d0, k);
      if (E.has(d)) E.set(d, E.get(d) + m.weight * kernelShare(k, m.postHour, m.hl));
    }
    let pfit = null;
    if (days.length >= MIN_FIT_DAYS && medPrice) {
      const xP = days.map(lnP);
      if (Math.max(...xP) - Math.min(...xP) > 0.03) {
        const f = robustFit2(days.map((d) => E.get(d)), xP, days.map((d) => rec(code, d).qty));
        if (f && f.c < 0 && f.a > 0) pfit = f;
      }
    }
    // Во сколько раз изменятся обычные продажи, если цена pFrom → pTo. ±5% — та же цена (1).
    // null — цена другая, а как она влияет, по истории не видно.
    const priceFactor = (pFrom, pTo) => {
      if (!(pFrom > 0 && pTo > 0) || Math.abs(pTo / pFrom - 1) <= PRICE_DRIFT_TOLERANCE) return 1;
      if (!pfit) return Math.min(3, Math.max(1 / 3, Math.pow(pFrom / pTo, DEFAULT_PRICE_ELASTICITY))); // v13.4
      const bF = pfit.a + pfit.c * Math.log(pFrom / medPrice), bT = pfit.a + pfit.c * Math.log(pTo / medPrice);
      if (!(bF > 0) || !(bT > 0)) return Math.min(3, Math.max(1 / 3, Math.pow(pFrom / pTo, DEFAULT_PRICE_ELASTICITY))); // v13.4
      return Math.min(3, Math.max(1 / 3, bT / bF));
    };

    // «Чистый» день: в этот и в предыдущий день о товаре не выходил никто.
    const postDays = new Set(members.map((m) => m.d0));
    const clean = (d) => !postDays.has(d) && !postDays.has(addDaysStr(d, -1));

    // v13.4: «тихие» дни — 14 дней до них о товаре никто не выходил (уровень до кампании, без блогеров).
    const postDaysSorted = [...new Set(members.map((m) => m.d0))].sort();
    const quietDays = days.filter((d) => !postDaysSorted.some((p) => p <= d && daysBetween(p, d) < QUIET_DAYS));
    // Уровень до кампании для дня d при цене p0: тихие дни до d с поправкой на цену × рост фона магазина.
    const preCampaignBase = (d, p0) => {
      const cand = quietDays.filter((x) => x < d).slice(-PRECAMPAIGN_DAYS);
      const vals = [], ctrl = [];
      for (const x of cand) {
        const f = priceFactor(dayPrice.get(x), p0);
        if (f == null) continue;
        vals.push({ d: x, y: rec(code, x).qty * f, conv: f !== 1 });
        const c = ctrlAvg(x); if (c != null) ctrl.push(c);
      }
      if (vals.length < 3) return null;
      let idx = 1;
      const cNow = ctrlAvg(d);
      if (cNow != null && ctrl.length >= 3) { const cPre = ctrl.reduce((a, v) => a + v, 0) / ctrl.length; if (cPre > 0) idx = Math.min(CONTROL_INDEX_MAX, Math.max(CONTROL_INDEX_MIN, cNow / cPre)); }
      return { B: vals.reduce((a, r) => a + r.y, 0) / vals.length * idx, n: vals.length, conv: vals.some((r) => r.conv), bdays: vals.map((r) => r.d), idx };
    };

    // Обычный уровень для выхода m (шт/день при цене дня выхода p0).
    const baselineFor = (m) => {
      const p0 = dayPrice.get(m.d0) || medPrice || 0;
      const old = baselineOld(m, p0);
      const pre = preCampaignBase(m.d0, p0);
      if (pre && (!old || pre.B < old.B)) return { B: pre.B, p0, n: pre.n, step: 0, how: `уровень до начала кампании по товару (тихие дни без блогеров${pre.conv ? ", пересчитано на цену дня выхода" : ""}${Math.abs(pre.idx - 1) >= 0.05 ? `, × рост фона магазина ${pre.idx.toFixed(2)}` : ""})`, conv: pre.conv, bdays: pre.bdays };
      return old;
    };
    const baselineOld = (m, p0) => {
      const pick = (from, to, needClean, sameOnly) => {
        const out = [];
        for (let k = from; k <= to; k++) {
          if (k === 0) continue;
          const d = addDaysStr(m.d0, k);
          if (!inHistory(d)) continue;
          if (needClean && !clean(d)) continue;
          const f = priceFactor(dayPrice.get(d), p0);
          if (f == null || (sameOnly && f !== 1)) continue;
          out.push({ d, y: rec(code, d).qty * f, conv: f !== 1 });
        }
        return out;
      };
      const steps = [
        { s: 1, rows: () => pick(-7, -1, true, true), how: "среднее за дни до выхода при той же цене, без других блогеров этого товара" },
        { s: 2, rows: () => pick(3, 10, true, true), how: "до выхода цена была другой — среднее за дни после выхода при той же цене, без других блогеров" },
        { s: 3, rows: () => pick(-7, -1, true, false), how: "среднее за дни до выхода без других блогеров, пересчитано на цену дня выхода по прошлым сменам цены" },
        { s: 4, rows: () => pick(-7, -1, false, false), how: "чистых дней рядом нет (товар рекламировали каждый день) — среднее за дни до выхода вместе с рекламой других" },
      ];
      for (const st of steps) {
        let rows = st.rows();
        if (st.s === 1 || st.s === 4) rows = rows.slice(-7);
        if (rows.length >= 3) return { B: rows.reduce((a, r) => a + r.y, 0) / rows.length, p0, n: rows.length, step: st.s, how: st.how, conv: rows.some((r) => r.conv), bdays: rows.map((r) => r.d) };
      }
      return null;
    };

    // Окно эффекта каждого выхода: с дня выхода (или со следующего дня, если выход вечером и всплеск
    // пришёлся на завтра), пока продажи выше обычного уровня; не больше 7 дней. Колебания в пределах
    // обычного разброса всплеском не считаются: начало — выше ожидаемого на 2 × √ожидаемого,
    // продолжение — на 1 × √ожидаемого (обычный случайный разброс дневных заказов).
    const win = new Map();
    for (const m of members) {
      const bl = baselineFor(m);
      if (!bl) { push(m.id, { code, status: "baseline_uncertain", reason: "нет хотя бы 3 дней рядом с выходом, чтобы определить обычный уровень продаж" }); continue; }
      const rows = []; let started = false, open = false, priceGap = false, promoGap = false;
      const maxDays = m.source === "barter_box_deals" ? LARGE_WINDOW_DAYS : KERNEL_DAYS;
      for (let k = 0; k < maxDays; k++) {
        const d = addDaysStr(m.d0, k);
        if (d > lastCompleteDay) { open = started || k <= 1; break; }
        const f = priceFactor(bl.p0, dayPrice.get(d));
        if (f == null) { priceGap = true; if (started) break; else continue; }
        // v13.1: дни Kaspi Жұма считаем, но ожидание поднимаем на общий рост магазина (не больше ×2), не умножая на скидку
        const isPromo = promoDays.has(d), lift = isPromo ? storeLift(d, bl.bdays) : null;
        if (isPromo && lift == null) promoGap = true;
        const mult = lift != null ? Math.max(f, Math.min(PROMO_LIFT_CAP, Math.max(1, lift))) : f;
        const L = mult / f;
        const exp = bl.B * mult, q = rec(code, d).qty, ex = q - exp;
        const sd = Math.sqrt(Math.max(exp, 1));
        const spike = ex > Math.max(1, (started ? 1 : 2) * sd);
        if (spike) { started = true; rows.push({ d, q, exp, ex, price: dayPrice.get(d), lift: L, promo: isPromo }); }
        else if (started || k >= 1) break;
        if (k === maxDays - 1) open = false;
      }
      win.set(m.id, { m, bl, rows, open, priceGap, promoGap });
    }
    // Если в один день всплеск у нескольких выходов этого товара — делим по охвату × формат.
    const dayMembers = new Map();
    for (const w of win.values()) for (const r of w.rows) { if (!dayMembers.has(r.d)) dayMembers.set(r.d, []); dayMembers.get(r.d).push(w.m); }
    const vw = (m) => m.reachUsed * m.format.coef;
    // Кто делит прирост дня: крупные и мелкие вместе — только при заметном пересечении (см. OVERLAP_MIN_SHARE).
    const poolOf = (ms) => {
      const L = ms.filter((x) => x.source === "barter_box_deals"), M = ms.filter((x) => x.source !== "barter_box_deals");
      if (!L.length || !M.length) return { pool: ms, note: null };
      const lr = L.reduce((a, x) => a + vw(x), 0), mr = M.reduce((a, x) => a + vw(x), 0);
      if (mr < OVERLAP_MIN_SHARE * lr) return { pool: L, note: "у мелких в этот день охват меньше 20% от крупных — прирост дня крупным" };
      if (lr < OVERLAP_MIN_SHARE * mr) return { pool: M, note: "у крупных в этот день охват меньше 20% от мелких — прирост дня мелким" };
      return { pool: ms, note: null };
    };
    // 1) Пик (как в v10).
    const spike = new Map(); // id → {u0,k0,uT,kT,parts,minShare}
    const assignedByDay = new Map(); // d → шт, уже отданные пиком
    for (const w of win.values()) {
      const { m, rows } = w;
      let u0 = 0, k0 = 0, uT = 0, kT = 0, minShare = 1;
      const parts = [];
      for (const r of rows) {
        const ms = dayMembers.get(r.d);
        const { pool, note } = poolOf(ms);
        const sh = pool.includes(m) ? vw(m) / pool.reduce((a, x) => a + vw(x), 0) : 0;
        minShare = Math.min(minShare, sh);
        const u = r.ex * sh, kz = u * r.price;
        if (r.d === m.d0) { u0 += u; k0 += kz; } else { uT += u; kT += kz; }
        assignedByDay.set(r.d, (assignedByDay.get(r.d) || 0) + u);
        parts.push({ ...r, sh, poolNote: note, others: ms.filter((x) => x !== m).map((x) => x.blogger_handle || x.id) });
      }
      spike.set(m.id, { u0, k0, uT, kT, parts, minShare });
    }
    // 2) Шлейф (v11): подъём продаж над уровнем ДО КАМПАНИИ, который не попал в пики, — TAIL_SHARE (50%)
    //    делится между выходами, чей шлейф накрывает день: вес = √охвата × формат × затухание (у охвата в 4 раза
    //    больше — доля в 2 раза больше: один вирусный ролик не забирает весь шлейф).
    //    Мелкие — до 14 дней, вдвое за 3 дня; крупные (сторис висят 24 ч) — только день выхода и следующий.
    //    Уровень до кампании — среднее за дни, когда о товаре 14 дней до этого никто не выходил (до 30 последних
    //    таких дней), с пересчётом на цену дня; нужно ≥3 таких дней, иначе шлейфа нет.
    // Уровень до кампании на день d: среднее тихих дней (с поправкой на цену) × рост фона магазина с тех дней до d.
    // Возвращает {pb, idx, promo}: promo — в день d скидка (цена ниже обычной тихих дней) → шлейфа нет.
    const preBaseOf = (d) => {
      const pd = dayPrice.get(d);
      const cand = quietDays.filter((x) => x < d).slice(-30);
      const vals = [], prices = [], ctrl = [];
      for (const x of cand) {
        const f = priceFactor(dayPrice.get(x), pd);
        if (f != null) vals.push(rec(code, x).qty * f);
        if (dayPrice.get(x) > 0) prices.push(dayPrice.get(x));
        const c = ctrlAvg(x); if (c != null) ctrl.push(c);
      }
      if (vals.length < 3) return null;
      const base = vals.reduce((a, v) => a + v, 0) / vals.length;
      const usual = median(prices);
      const promo = !!(usual && pd > 0 && pd < usual * (1 - PROMO_PRICE_DROP));
      let idx = 1;
      const cNow = ctrlAvg(d);
      if (cNow != null && ctrl.length >= 3) {
        const cPre = ctrl.reduce((a, v) => a + v, 0) / ctrl.length;
        if (cPre > 0) idx = Math.min(CONTROL_INDEX_MAX, Math.max(CONTROL_INDEX_MIN, cNow / cPre));
        // v13.1: в дни Kaspi Жұма — рост магазина именно в этот день (не сглаженный), но не больше ×2
        const cDay = control && control.get(d);
        if (promoDays.has(d) && cPre > 0 && cDay != null) idx = Math.max(idx, Math.min(PROMO_LIFT_CAP, cDay / cPre));
      }
      return { pb: base * idx, idx, promo };
    };
    const tail = new Map(); // id → {u, k, days, pre}
    const tailMembers = members.filter((m) => win.has(m.id));
    const firstTailDay = tailMembers.length ? tailMembers.map((m) => m.d0).sort()[0] : null;
    if (firstTailDay) for (const d of days) {
      if (d < firstTailDay) continue;
      const cover = [];
      for (const m of tailMembers) {
        const k = daysBetween(m.d0, d);
        const isLarge = m.source === "barter_box_deals";
        const len = isLarge ? TAIL_DAYS_LARGE : TAIL_DAYS_MICRO, hl = isLarge ? TAIL_HALF_LIFE_LARGE : TAIL_HALF_LIFE_MICRO;
        if (k < 0 || k >= len) continue;
        cover.push({ m, wgt: Math.sqrt(m.reachUsed) * m.format.coef * Math.pow(0.5, k / hl) });
      }
      if (!cover.length) continue;
      const pre = preBaseOf(d);
      if (pre == null || pre.promo) continue;
      const pb = pre.pb;
      const resid = rec(code, d).qty - pb - (assignedByDay.get(d) || 0);
      if (!(resid > 0)) continue;
      const pool = resid * TAIL_SHARE, W = cover.reduce((a, c) => a + c.wgt, 0);
      for (const c of cover) {
        const u = pool * c.wgt / W;
        const t = tail.get(c.m.id) || { u: 0, k: 0, days: 0, pre: [], idx: [] };
        t.u += u; t.k += u * dayPrice.get(d); t.days++; t.pre.push(pb); t.idx.push(pre.idx);
        tail.set(c.m.id, t);
      }
    }
    for (const w of win.values()) {
      const { m, bl } = w;
      let { u0, k0, uT, kT, parts, minShare } = spike.get(m.id);
      const tl = tail.get(m.id) || { u: 0, k: 0, days: 0, pre: [], idx: [] };
      let uS = tl.u, kS = tl.k;
      let units = u0 + uT + uS, capped = false;
      // v13: потолок по охвату — и в покупках, и в тенге; действует и при оценённом охвате
      if (units > 0 && m.reachUsed > 0) {
        // v13.4: охват не заполнен (взят медианный) — потолок тоже есть, но по удвоенному медианному охвату
        const rc = m.reachFromMedian ? m.reachUsed * 2 : m.reachUsed;
        const ppv = m.format.stories ? MAX_PURCHASES_PER_VIEW : MAX_PURCHASES_PER_VIEW_VIDEO;
        const kU = !m.format.stories && !m.reachFromMedian && rc < MIN_VIDEO_VIEWS ? 0 : (units > rc * ppv ? (rc * ppv) / units : 1);
        const kzt = (k0 + kT + kS) * kU;
        const kK = kzt > rc * MAX_KZT_PER_VIEW ? (rc * MAX_KZT_PER_VIEW) / kzt : 1;
        const k = kU * kK;
        if (k < 1) { u0 *= k; uT *= k; k0 *= k; kT *= k; uS *= k; kS *= k; units *= k; capped = true; }
      }
      const conf = m.reachEstimated || bl.step === 4 ? "L" : (bl.step === 3 || minShare < 0.5 || w.priceGap ? "M" : "H");
      const preLevel = tl.pre.length ? tl.pre.reduce((a, v) => a + v, 0) / tl.pre.length : null;
      const ctrlIdx = tl.idx.length ? tl.idx.reduce((a, v) => a + v, 0) / tl.idx.length : null;
      push(m.id, { code, lowViews: !m.format.stories && m.reachUsed > 0 && !m.reachFromMedian && m.reachUsed < MIN_VIDEO_VIEWS, stories: !!m.format.stories, status: k0 + kT + kS >= 1 ? "ok" : "zero", k0: Math.floor(k0), kT: Math.floor(kT), kS: Math.floor(kS), uS, tailDays: tl.days, preLevel, ctrlIdx,
        units, conf, bl, parts, capped, growing: w.open, priceGap: w.priceGap, promoGap: w.promoGap, q0: rec(code, m.d0).qty, price0: dayPrice.get(m.d0) });
    }
  }

  // --- 4. Итог по интеграции ---
  for (const p of primaries) {
    const parts = perPlacement.get(p.id) || [];
    const replNote = p.replaced.length ? ` Код заменён на живую карточку Kaspi: ${p.replaced.join(", ")}.` : "";
    const good = parts.filter((x) => x.status === "ok" || x.status === "zero");
    const bad = parts.filter((x) => x.status === "baseline_uncertain");
    if (!good.length) {
      setNo(p.id, "baseline_uncertain", `${bad.map((x) => `SKU ${x.code} — ${x.reason}`).join("; ")}. Суммы нет («недостаточно данных»).${replNote}`);
      continue;
    }
    let k0 = 0, kT = 0, kS = 0, units = 0, conf = "H", growing = false;
    for (const q of good) {
      k0 += q.k0; kT += q.kT; kS += q.kS || 0; units += q.units; growing = growing || q.growing;
      if (CONF_RANK[q.conf] < CONF_RANK[conf]) conf = q.conf;
    }
    if (bad.length || p.reachEstimated) conf = "L";
    const t = k0 + kT + kS;
    const txt = good.map((q) => {
      const base = `SKU ${q.code}: обычный уровень ${fmtQ(q.bl.B)} шт/день при цене ${fmt(q.bl.p0)} ₸ (${q.bl.how}, ${q.bl.n} дн.)`;
      const tailTxt = q.kS >= 1 ? `; шлейф ${fmt(q.kS)} ₸ (≈${fmtQ(q.uS)} шт за ${q.tailDays} дн.: 50% подъёма над уровнем до кампании ≈${fmtQ(q.preLevel)} шт/день с учётом фона магазина${q.ctrlIdx && Math.abs(q.ctrlIdx - 1) >= 0.05 ? ` ×${q.ctrlIdx.toFixed(2)}` : ""}, без дней скидок; поделено по охвату и затуханию)` : "";
      if (!q.parts.length) return `${base}; в день выхода ${fmtQ(q.q0)} шт — пика над обычным уровнем нет` + (q.priceGap ? " (в дни с другой ценой влияние цены по истории не определить — не считали)" : "") + tailTxt;
      const ds = q.parts.map((r) => `${ddmmD(r.d)}: ${fmtQ(r.q)} шт при ожидаемых ${fmtQ(r.exp)}${Math.abs(r.price / q.bl.p0 - 1) > PRICE_DRIFT_TOLERANCE ? ` (цена ${fmt(r.price)} ₸ — ожидание с учётом цены)` : ""} ${r.promo ? (r.lift > 1.001 ? `(Kaspi Жұма: ожидание поднято ×${r.lift.toFixed(2)} на общий рост магазина) ` : "(Kaspi Жұма) ") : ""}→ +${fmtQ(r.ex)}` +
        (r.sh < 0.999 ? `, доля по охвату ${Math.round(r.sh * 100)}% (в этот день также ${r.others.slice(0, 3).join(", ")}${r.others.length > 3 ? "…" : ""})` : "") +
        (r.poolNote ? ` [${r.poolNote}]` : ""));
      return `${base}; ${ds.join("; ")}` + tailTxt + (q.promoGap ? "; в дни Kaspi Жұма фона магазина нет — учтено только изменение цены" : "") + (q.lowViews ? `; видео меньше ${fmt(MIN_VIDEO_VIEWS)} просмотров — продажи не засчитываем` : q.capped ? `; срезано по охвату: не больше 1 покупки на ${fmt(1 / (q.stories ? MAX_PURCHASES_PER_VIEW : MAX_PURCHASES_PER_VIEW_VIDEO))} просмотров и ${MAX_KZT_PER_VIEW} ₸ на просмотр` : "");
    });
    const head = `Итого ${fmt(t)} ₸ (≈${fmtQ(units)} шт) = день выхода ${fmt(k0)} ₸ + следующие дни ${fmt(kT)} ₸ + шлейф ${fmt(kS)} ₸. Уверенность: ${CONF_LABEL[conf]}.` +
      (growing ? " Всплеск ещё идёт — сумма может вырасти." : "");
    const badNote = bad.length ? ` Не посчитано: ${bad.map((x) => `SKU ${x.code} — ${x.reason}`).join("; ")}.` : "";
    const dupNote = p.duplicates.length ? ` Та же интеграция есть в строке id ${p.duplicates.map((d) => d.id).join(", ")} — сумма записана только здесь.` : "";
    const reachNote = p.reachEstimated ? ` Для деления с другими: ${p.reachEstimated}.` : "";
    const tag = makeTag({ t, d0: k0, tl: kT, sl: kS || null, c: conf, re: p.reachEstimated ? 1 : null, g: growing ? 1 : null });
    results.set(p.id, {
      status: t >= 1 ? "ok" : "zero",
      units: Math.round(units * 100) / 100,
      kzt: t,
      breakdown: { dayZeroKzt: k0, tailKzt: kT, trailKzt: kS, confidence: conf },
      note: `${tag} ${head} ${txt.join(" | ")}.${reachNote}${badNote}${replNote}${dupNote}${V}`,
    });
  }
  return { results };
}

// ---------------------------------------------------------------------------
// Ввод-вывод
// ---------------------------------------------------------------------------
const LINES_CTE = `
  raw AS (
    SELECT e.order_id, e.offer_code, e.order_date, e.order_status, e.quantity, e.total_price, e.last_seen_at,
           (e.entry_id IS NULL) AS no_entry_id,
           COALESCE(e.entry_id::text, 'noid|' || e.order_id::text || '|' || e.offer_code || '|' || COALESCE(e.quantity::text, '') || '|' || COALESCE(e.total_price::text, '')) AS line_key
    FROM analytics.kaspi_live_order_entries e
    WHERE %WHERE%
  ),
  lines AS (
    SELECT DISTINCT ON (line_key) *
    FROM raw
    ORDER BY line_key, last_seen_at DESC NULLS LAST, order_status, total_price DESC NULLS LAST, quantity DESC NULLS LAST
  ),
  st AS (
    SELECT s.order_id, bool_or(COALESCE(s.return_recorded, false)) AS returned
    FROM public.kaspi_order_sync_state s WHERE s.order_id IN (SELECT order_id FROM lines) GROUP BY s.order_id
  ),
  rg AS (
    SELECT r.order_id, bool_or(r.status = ANY($EXCL::text[])) AS cancelled
    FROM public.kaspi_orders_register r WHERE r.order_id IN (SELECT order_id FROM lines) GROUP BY r.order_id
  ),
  f AS (
    SELECT l.*, (l.order_status = ANY($EXCL::text[]) OR COALESCE(rg.cancelled, false)) AS is_cancelled,
           COALESCE(st.returned, false) AS is_returned
    FROM lines l LEFT JOIN st ON st.order_id = l.order_id LEFT JOIN rg ON rg.order_id = l.order_id
  )`;

// Какие строки считаем вышедшими: опубликовано, ИЛИ есть дата выхода и (оплачено или ссылка на ролик).
// Отменённые (status = 'cancelled') не считаются никогда.
const PUBLISHED_SQL = `(status IS DISTINCT FROM 'cancelled' AND (status = 'published' OR (published_date IS NOT NULL AND (status = 'paid' OR NULLIF(btrim(video_url), '') IS NOT NULL))))`;

async function runDailyAttribution(pgPool, { log = console.log } = {}) {
  const nowHour = almatyNowHour();
  const today = nowHour.slice(0, 10);

  const reset = await pgPool.query(
    `UPDATE public.influencer_placements
     SET auto_contribution_units = NULL, auto_contribution_kzt = NULL,
         auto_contribution_status = NULL, auto_contribution_note = NULL,
         auto_contribution_computed_at = now()
     WHERE NOT ${PUBLISHED_SQL}
       AND (auto_contribution_status IS NOT NULL OR auto_contribution_kzt IS NOT NULL OR auto_contribution_units IS NOT NULL)`
  );
  const { rows: health } = await pgPool.query(`SELECT last_order_date::text AS d, minutes_since_ok::float8 AS m FROM analytics.kaspi_sync_health LIMIT 1`);
  const dataLoadedThrough = health[0] ? health[0].d : null;
  const syncFresh = !!(health[0] && health[0].m != null && Number(health[0].m) <= 90);
  // Последний полный день: при живом синке — вчера; иначе день перед последней загруженной датой.
  let lastCompleteDay = addDaysStr(today, -1);
  if (!(syncFresh && dataLoadedThrough && dataLoadedThrough >= today) && dataLoadedThrough) {
    const d = addDaysStr(dataLoadedThrough, -1);
    if (d < lastCompleteDay) lastCompleteDay = d;
  }
  const { rows: fsr } = await pgPool.query(`SELECT min(order_date)::text AS d FROM analytics.kaspi_live_order_entries`);
  const feedStart = fsr[0] ? fsr[0].d : null;

  const { rows: placements } = await pgPool.query(
    `SELECT id::text AS id, source, blogger_handle, reach, followers, platform, kaspi_code, sku_name, video_url,
            published_date::date::text AS published_date
     FROM public.influencer_placements WHERE ${PUBLISHED_SQL}`
  );
  log(`[attribution ${PARAMS_VERSION}] ${nowHour}: вышедших ${placements.length}, история Kaspi ${feedStart}…${dataLoadedThrough}, полный день по ${lastCompleteDay} (синк ${syncFresh ? "живой" : "давно не обновлялся"}), обнулено прочих: ${reset.rowCount}`);
  if (!placements.length) return { processed: 0 };

  // 1. Живые коды + замены.
  const allRaw = [...new Set(placements.flatMap((p) => splitCodes(p.kaspi_code)))];
  const listedSince = new Map();
  const firstSeen = async (codes) => {
    if (!codes.length) return;
    const { rows } = await pgPool.query(
      `SELECT offer_code, min(order_date)::text AS first_d FROM analytics.kaspi_live_order_entries
       WHERE offer_code = ANY($1::text[]) GROUP BY offer_code`, [codes]);
    rows.forEach((r) => listedSince.set(r.offer_code, r.first_d));
  };
  await firstSeen(allRaw);
  const dead = allRaw.filter((c) => !listedSince.has(c));
  const aliasMap = new Map();
  for (const c of dead) if (CATALOG_CODE_MAP[c]) aliasMap.set(c, CATALOG_CODE_MAP[c]);
  for (const c of allRaw) if (CATALOG_CODE_FORCE.has(c) && CATALOG_CODE_MAP[c]) aliasMap.set(c, CATALOG_CODE_MAP[c]);
  const deadNoCatalog = dead.filter((c) => !aliasMap.has(c));
  if (deadNoCatalog.length) {
    const { rows } = await pgPool.query(
      `SELECT po.kaspi_code AS old_code, array_agg(DISTINCT pn.kaspi_code) AS new_codes
       FROM public.product_aliases pa
       JOIN public.products po ON po.id = pa.old_product_id
       JOIN public.products pn ON pn.id = pa.new_product_id
       WHERE po.kaspi_code = ANY($1::text[]) AND pn.kaspi_code IS NOT NULL
       GROUP BY po.kaspi_code`, [deadNoCatalog]);
    rows.forEach((r) => { if (r.new_codes.length === 1) aliasMap.set(r.old_code, r.new_codes[0]); });
  }
  await firstSeen([...new Set(aliasMap.values())].filter((c) => !listedSince.has(c)));
  const resolution = new Map();
  for (const c of allRaw) {
    if (CATALOG_CODE_FORCE.has(c) && aliasMap.has(c) && listedSince.has(aliasMap.get(c))) resolution.set(c, aliasMap.get(c));
    else if (listedSince.has(c)) resolution.set(c, c);
    else if (aliasMap.has(c) && listedSince.has(aliasMap.get(c))) resolution.set(c, aliasMap.get(c));
    else resolution.set(c, null);
  }

  // 2. Коэффициенты дня недели — по выручке всего магазина за 90 дней (без отмен и возвратов).
  const weekdayFactor = Array(7).fill(1);
  {
    const sql = `WITH ${LINES_CTE.replace("%WHERE%", () => "e.order_date >= ($1::date - 90) AND e.order_date < $1::date").replace(/\$EXCL/g, () => "$2")}
      SELECT order_date::text AS d, COALESCE(sum(total_price), 0)::float8 AS kzt
      FROM f WHERE NOT is_cancelled AND NOT is_returned GROUP BY 1`;
    const { rows } = await pgPool.query(sql, [today, EXCLUDED_ORDER_STATUSES]);
    const byDow = Array.from({ length: 7 }, () => []);
    for (const r of rows) if (!feedStart || r.d >= feedStart) byDow[dowOf(r.d)].push(Number(r.kzt));
    const meds = byDow.map((a) => (a.length >= 2 ? median(a) : null));
    const known = meds.filter((x) => x > 0);
    if (known.length === 7) {
      const avg = known.reduce((a, b) => a + b, 0) / 7;
      meds.forEach((m, i) => { weekdayFactor[i] = Math.min(1.5, Math.max(0.6, m / avg)); });
    }
  }

  // 3. Заказы по (SKU, день) — вся история SKU (нужна модели).
  const liveCodes = [...new Set([...resolution.values()].filter(Boolean))];
  const daily = new Map();
  let noEntryIdLines = 0;
  if (liveCodes.length && feedStart) {
    const sql = `WITH ${LINES_CTE.replace("%WHERE%", () => "e.offer_code = ANY($1::text[]) AND e.order_date >= $2::date").replace(/\$EXCL/g, () => "$3")}
      SELECT offer_code, order_date::text AS d,
             count(*)::int AS lines,
             count(*) FILTER (WHERE no_entry_id)::int AS no_entry_id,
             count(*) FILTER (WHERE is_cancelled)::int AS cancelled,
             count(*) FILTER (WHERE NOT is_cancelled AND is_returned)::int AS returned,
             count(*) FILTER (WHERE NOT is_cancelled AND NOT is_returned)::int AS net_lines,
             COALESCE(sum(quantity) FILTER (WHERE NOT is_cancelled AND NOT is_returned), 0)::float8 AS qty,
             COALESCE(sum(total_price) FILTER (WHERE NOT is_cancelled AND NOT is_returned), 0)::float8 AS kzt
      FROM f GROUP BY offer_code, order_date`;
    const { rows } = await pgPool.query(sql, [liveCodes, feedStart, EXCLUDED_ORDER_STATUSES]);
    for (const r of rows) {
      noEntryIdLines += r.no_entry_id;
      if (!daily.has(r.offer_code)) daily.set(r.offer_code, new Map());
      daily.get(r.offer_code).set(r.d, { lines: r.lines, cancelled: r.cancelled, returned: r.returned, netLines: r.net_lines, qty: Number(r.qty), kzt: Number(r.kzt) });
    }
  }

  // 3б. Контрольная группа (v12): штук в день по ВСЕМ товарам, которые блогеры не рекламировали (без отмен и
  //     возвратов), за 120 дней. Показывает общий фон магазина: сезон, реклама Kaspi, распродажи площадки.
  const control = new Map();
  {
    const promoted = [...new Set([...allRaw, ...liveCodes])];
    const sql = `WITH ${LINES_CTE.replace("%WHERE%", () => "e.order_date >= ($1::date - 120) AND NOT (e.offer_code = ANY($2::text[]))").replace(/\$EXCL/g, () => "$3")}
      SELECT order_date::text AS d, COALESCE(sum(quantity), 0)::float8 AS qty
      FROM f WHERE NOT is_cancelled AND NOT is_returned GROUP BY 1`;
    try {
      const { rows } = await pgPool.query(sql, [today, promoted, EXCLUDED_ORDER_STATUSES]);
      for (const r of rows) if (r.d <= lastCompleteDay) control.set(r.d, Number(r.qty));
    } catch (e) { log(`[attribution] контрольная группа не загружена (шлейф без поправки на фон): ${e.message}`); }
  }

  // 4. Расчёт и запись.
  const plan = planAttribution({ placements, resolution, daily, weekdayFactor, listedSince, feedStart, lastCompleteDay, control });
  const ids = [], units = [], kzts = [], statuses = [], notes = [];
  for (const p of placements) {
    const r = plan.results.get(String(p.id)) || { status: "compute_error", units: null, kzt: null, note: `Строка не попала в расчёт. [${PARAMS_VERSION}]` };
    ids.push(String(p.id));
    units.push(NO_NUMBER_STATUSES.has(r.status) ? null : r.units);
    kzts.push(NO_NUMBER_STATUSES.has(r.status) ? null : r.kzt);
    statuses.push(r.status);
    notes.push((r.note || "").slice(0, 900));
  }
  await pgPool.query(
    `UPDATE public.influencer_placements p
     SET auto_contribution_units = v.units, auto_contribution_kzt = v.kzt,
         auto_contribution_status = v.status, auto_contribution_note = v.note,
         auto_contribution_computed_at = now()
     FROM (SELECT unnest($1::text[]) AS id, unnest($2::numeric[]) AS units, unnest($3::numeric[]) AS kzt,
                  unnest($4::text[]) AS status, unnest($5::text[]) AS note) v
     WHERE p.id::text = v.id`,
    [ids, units, kzts, statuses, notes]);
  const byStatus = {}, byConf = {};
  statuses.forEach((s) => (byStatus[s] = (byStatus[s] || 0) + 1));
  for (const r of plan.results.values()) if (r.breakdown) byConf[r.breakdown.confidence] = (byConf[r.breakdown.confidence] || 0) + 1;
  log(`[attribution] готово: ${ids.length} строк; строк без entry_id ${noEntryIdLines}; по статусам ${JSON.stringify(byStatus)}; уверенность ${JSON.stringify(byConf)}; дни недели ${weekdayFactor.map((x) => x.toFixed(2)).join("/")}`);
  return { processed: ids.length, byStatus, byConfidence: byConf, noEntryIdLines };
}

module.exports = {
  CATALOG_CODE_MAP, runDailyAttribution, planAttribution, almatyTodayStr, addDaysStr, splitCodes, normalizeHandle,
  formatOf, parseTag, makeTag, kernelShare, robustFit, PARAMS_VERSION, NO_NUMBER_STATUSES, ASSUMED_POST_HOUR,
};
