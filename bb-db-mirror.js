/* ---------- Зеркало всех данных Barter Box в базу Supabase (схема bb) ----------
   Зачем: сейчас всё живёт в одном файле state.json на диске Render. Если диск или файл
   пострадают — данные пропадут. Этот модуль раз в 5 минут кладёт ВСЁ состояние в базу:
     bb.integrations  — каждая интеграция (микро и крупные) отдельной строкой + полные данные в jsonb;
     bb.collections   — остальные списки (заказы, кампании, публикации, планы…) целиком;
     bb.snapshots     — раз в день полная копия state.json (хранятся последние 45 дней);
     bb.sync_log      — журнал каждого прогона (успех/ошибка, сколько строк, сколько мс).
   Основная работа сайта от этого не зависит: если база недоступна, сайт работает как раньше,
   а ошибка пишется в журнал и лог. Подключение — переменная BB_DB_URL в Render.
   Удалённая в Barter Box интеграция в базе не стирается, а помечается deleted_at. */

const { Pool } = require("pg");

const URL = process.env.BB_DB_URL || "";
const pool = URL ? new Pool({
  connectionString: URL,
  ssl: { rejectUnauthorized: false },
  max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
}) : null;

const EVERY_MS = 5 * 60 * 1000;
let running = false;
let lastSnapshotDay = "";

const num = v => { const n = parseFloat(String(v ?? "").replace(/\s/g, "").replace(",", ".")); return isFinite(n) ? n : null; };
const txt = v => (v === undefined || v === null || v === "") ? null : String(v);

function microRow(d){
  return {
    kind: "micro", id: d.id, crm_blogger_id: txt(d.crmBloggerId), blogger: txt(d.blogerName),
    instagram: txt(d.instagramAccount), tiktok: txt(d.tiktokAccount), manager: txt(d.responsible),
    product: txt(d.product), barcode: txt(d.barcode), planned_date: txt(d.plannedDate), publish_date: txt(d.publishDate),
    video_status: txt(d.videoStatus), payment_status: txt(d.paymentStatus), cost: num(d.cost), product_cost: num(d.productCost),
    reels_link: txt(d.reelsLink), tiktok_link: txt(d.tiktokVideoLink), reach_reels: num(d.factReachReels), reach_tt: num(d.factReachTT),
    contribution_kzt: num(d.autoContributionKzt), problem_reason: txt(d.problemReason), problem_status: txt(d.problemStatus),
    coop_type: txt(d.coopType), data: d,
  };
}
function largeRow(d){
  return {
    kind: "large", id: d.id, crm_blogger_id: txt(d.crmBloggerId), blogger: txt(d.blogerLogin),
    instagram: txt(d.platform && /insta/i.test(d.platform) ? d.blogerLogin : null), tiktok: null, manager: txt(d.responsible),
    product: txt(d.product), barcode: txt(d.barcode), planned_date: txt(d.plannedDate), publish_date: txt(d.publishedDate),
    video_status: txt(d.status), payment_status: null, cost: num(d.cost), product_cost: null,
    reels_link: txt(d.link || d.videoUrl), tiktok_link: null, reach_reels: num(d.reach), reach_tt: null,
    contribution_kzt: num(d.autoContributionKzt), problem_reason: null, problem_status: null,
    coop_type: null, data: d,
  };
}
const COLS = ["kind","id","crm_blogger_id","blogger","instagram","tiktok","manager","product","barcode","planned_date",
  "publish_date","video_status","payment_status","cost","product_cost","reels_link","tiktok_link","reach_reels","reach_tt",
  "contribution_kzt","problem_reason","problem_status","coop_type","data"];

// 21.12.2026 (Нина): в базу отправляются только новые и изменённые карточки (по хешу содержимого),
// после каждого прогона сверяются количество и суммы (бюджет, охваты, вклад) между Barter Box и базой,
// при расхождении следующий прогон — полный. Свежесть: bb.sync_log + вид bb.freshness.
// Строки чистятся от символов, которые не принимает jsonb (\u0000 и «половинки» эмодзи) — из-за них
// с 17.12 падал ежедневный бэкап.
const crypto = require("crypto");
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const cleanStr = s => s.replace(LONE, "\uFFFD").replace(/\u0000/g, "");
const safeJson = v => JSON.stringify(v, (k, x) => typeof x === "string" ? cleanStr(x) : x);
const sha = s => crypto.createHash("sha1").update(s).digest("hex");

let intHash = null;   // "kind:id" → хеш того, что лежит в базе (null — ещё не загружено)
let colHash = null;   // имя списка → хеш
let lastSnapTry = 0;

function rowPayload(r){ const data = safeJson(r.data); return { data, hash: sha(COLS.map(c => c === "data" ? data : String(r[c] ?? "")).join("\u0001")) }; }

async function upsertIntegrations(client, rows){
  for(let i = 0; i < rows.length; i += 300){
    const part = rows.slice(i, i + 300);
    const values = [];
    const cols = COLS.concat(["row_hash"]);
    const ph = part.map((r, k) => {
      const base = k * cols.length;
      cols.forEach(c => values.push(c === "data" ? r.__data : c === "row_hash" ? r.__hash : (typeof r[c] === "string" ? cleanStr(r[c]) : r[c])));
      return "(" + cols.map((_, j) => "$" + (base + j + 1)).join(",") + ")";
    }).join(",");
    const set = cols.filter(c => c !== "kind" && c !== "id").map(c => `${c}=EXCLUDED.${c}`).join(",");
    await client.query(
      `INSERT INTO bb.integrations (${cols.join(",")}, changed_at) VALUES ${ph.replace(/\)(,|$)/g, ",now())$1")}
       ON CONFLICT (kind, id) DO UPDATE SET ${set}, synced_at=now(), changed_at=now(), deleted_at=NULL`, values);
  }
}

function sums(rows){
  const o = {};
  for(const r of rows){
    const s = o[r.kind] || (o[r.kind] = { n: 0, cost: 0, reach: 0, contrib: 0 });
    s.n++; s.cost += r.cost || 0; s.reach += (r.reach_reels || 0) + (r.reach_tt || 0); s.contrib += r.contribution_kzt || 0;
  }
  for(const k in o) for(const f of ["cost","reach","contrib"]) o[k][f] = Math.round(o[k][f]);
  return o;
}

async function runOnce(getState, todayStr, opts = {}){
  if(!pool || running) return;
  running = true;
  const t0 = Date.now();
  let client, nInt = 0, nCol = 0, changed = 0, deleted = 0, recon = null, reconOk = null, snap = null;
  try{
    const state = getState();
    const micro = (state.microInfluencerDeals || []).filter(d => d && d.id != null).map(microRow);
    const large = (state.influencerDeals || []).filter(d => d && d.id != null).map(largeRow);
    const uniq = rows => [...new Map(rows.map(r => [r.kind + ":" + r.id, r])).values()];
    const rows = uniq([...micro, ...large]);
    nInt = rows.length;

    client = await pool.connect();
    if(!intHash || opts.full){
      intHash = new Map((await client.query(`SELECT kind, id, row_hash FROM bb.integrations WHERE deleted_at IS NULL`)).rows.map(r => [r.kind + ":" + r.id, r.row_hash]));
      colHash = new Map((await client.query(`SELECT name, row_hash FROM bb.collections`)).rows.map(r => [r.name, r.row_hash]));
    }
    const toWrite = [];
    for(const r of rows){ const p = rowPayload(r); r.__data = p.data; r.__hash = p.hash; if(intHash.get(r.kind + ":" + r.id) !== p.hash) toWrite.push(r); }
    changed = toWrite.length;
    const liveKeys = new Set(rows.map(r => r.kind + ":" + r.id));
    const gone = [...intHash.keys()].filter(k => !liveKeys.has(k));

    await client.query("BEGIN");
    if(toWrite.length) await upsertIntegrations(client, toWrite);
    if(gone.length){
      for(const kind of ["micro", "large"]){
        const ids = gone.filter(k => k.startsWith(kind + ":")).map(k => k.slice(kind.length + 1));
        if(ids.length) deleted += (await client.query(`UPDATE bb.integrations SET deleted_at=now() WHERE kind=$1 AND deleted_at IS NULL AND id = ANY($2::bigint[])`, [kind, ids])).rowCount;
      }
    }
    const colWrites = [];
    for(const [name, val] of Object.entries(state)){
      if(name === "microInfluencerDeals" || name === "influencerDeals") continue;
      if(!Array.isArray(val)) continue;
      const json = safeJson(val), h = sha(json);
      if(colHash.get(name) === h) continue;
      await client.query(
        `INSERT INTO bb.collections (name, row_count, rows, row_hash) VALUES ($1,$2,$3,$4)
         ON CONFLICT (name) DO UPDATE SET row_count=EXCLUDED.row_count, rows=EXCLUDED.rows, row_hash=EXCLUDED.row_hash, synced_at=now()`,
        [name, val.length, json, h]);
      colWrites.push([name, h]); nCol++;
    }
    await client.query("COMMIT");
    for(const r of toWrite) intHash.set(r.kind + ":" + r.id, r.__hash);
    for(const k of gone) intHash.delete(k);
    for(const [n, h] of colWrites) colHash.set(n, h);

    // Сверка: количество и суммы в базе = в Barter Box
    const local = sums(rows);
    const db = {};
    for(const r of (await client.query(
      `SELECT kind, count(*)::int n, round(coalesce(sum(cost),0))::bigint cost, round(coalesce(sum(coalesce(reach_reels,0)+coalesce(reach_tt,0)),0))::bigint reach,
              round(coalesce(sum(contribution_kzt),0))::bigint contrib FROM bb.integrations WHERE deleted_at IS NULL GROUP BY kind`)).rows)
      db[r.kind] = { n: r.n, cost: Number(r.cost), reach: Number(r.reach), contrib: Number(r.contrib) };
    reconOk = true;
    for(const k of new Set([...Object.keys(local), ...Object.keys(db)])){
      const a = local[k] || {}, b = db[k] || {};
      for(const f of ["n","cost","reach","contrib"]) if(Math.abs((a[f] || 0) - (b[f] || 0)) > (f === "n" ? 0 : 2)) reconOk = false;
    }
    recon = { bb: local, db };
    if(!reconOk){ intHash = null; console.warn("[bb-db] сверка не сошлась — следующий прогон будет полным", JSON.stringify(recon)); }

    // Ежедневный бэкап (при ошибке — повтор не чаще раза в час, а не каждые 5 минут)
    const day = todayStr();
    if(day !== lastSnapshotDay && Date.now() - lastSnapTry > 60 * 60 * 1000){
      lastSnapTry = Date.now();
      try{
        const json = safeJson(state);
        await client.query(
          `INSERT INTO bb.snapshots (day, bytes, state) VALUES ($1,$2,$3)
           ON CONFLICT (day) DO UPDATE SET state=EXCLUDED.state, bytes=EXCLUDED.bytes, taken_at=now()`,
          [day, json.length, json]);
        await client.query(`DELETE FROM bb.snapshots WHERE day < (current_date - 45)`);
        lastSnapshotDay = day; snap = "ok " + day;
      }catch(e){ snap = "ошибка: " + String(e.message).slice(0, 200); console.error("[bb-db] бэкап:", e.message); }
    }
    await client.query(`INSERT INTO bb.sync_log (ok, integrations, collections, ms, changed, unchanged, deleted, recon, recon_ok, snapshot, error)
      VALUES (true,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [nInt, nCol, Date.now() - t0, changed, nInt - changed, deleted, JSON.stringify(recon), reconOk, snap, reconOk ? null : "сверка сумм не сошлась"]);
    await client.query(`DELETE FROM bb.sync_log WHERE run_at < now() - interval '14 days'`);
    console.log(`[bb-db] зеркало OK: интеграций ${nInt} (изменено ${changed}, удалено ${deleted}), списков записано ${nCol}, сверка ${reconOk ? "ок" : "РАСХОЖДЕНИЕ"}, ${Date.now() - t0} мс`);
  }catch(e){
    if(client) await client.query("ROLLBACK").catch(() => {});
    intHash = null; colHash = null;
    console.error("[bb-db] ошибка зеркала:", e.message);
    if(client) await client.query(`INSERT INTO bb.sync_log (ok, integrations, collections, ms, changed, error) VALUES (false,$1,$2,$3,$4,$5)`,
      [nInt, nCol, Date.now() - t0, changed, String(e.message).slice(0, 500)]).catch(() => {});
  }finally{
    if(client) client.release();
    running = false;
  }
}

function startBbDbMirror(getState, todayStr){
  if(!pool){ console.warn("[WARN] BB_DB_URL не задан — зеркало данных Barter Box в базу выключено"); return; }
  setTimeout(() => runOnce(getState, todayStr), 20 * 1000);
  setInterval(() => runOnce(getState, todayStr), EVERY_MS);
}

module.exports = { startBbDbMirror, _runOnce: runOnce, _microRow: microRow, _largeRow: largeRow };
