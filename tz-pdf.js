/* 08.12.2026 (Нина): базовое ТЗ блогеру уходит PDF-файлом, а не ссылкой.
   PDF собирает браузер тимлида/менеджера (тот же вид, что «Скачать PDF»), сервер хранит его в bb.tz_pdfs
   вместе с хэшем текста: поменяли текст ТЗ — PDF соберётся заново при следующей отправке.
   Блогеру отдаём по подписанной ссылке /tz-pdf/<id>/TZ_MIXIT.pdf?k=… (без входа, как страница ТЗ). */
const crypto = require("crypto");
const express = require("express");
const { Pool } = require("pg");

module.exports = function mountTzPdf(app, { getState, requireAuth, tzSig }) {
  const URL = process.env.BB_DB_URL || "";
  const pool = URL ? new Pool({ connectionString: URL, ssl: { rejectUnauthorized: false }, max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 }) : null;
  const textHash = (x) => crypto.createHash("sha1").update("v4|" + String((x && x.text) || "") + "|" + String((x && x.product) || "")).digest("hex").slice(0, 16);
  const MIN_PDF = 90000; // настоящий ТЗ-PDF (картинки листов) — от ~250 КБ; пустой лист — ~35 КБ
  const tzOf = (id) => (getState().tzTexts || []).find((t) => t.id === String(id || ""));
  const staff = (req) => req.session && ["manager", "marketer"].includes(req.session.role);

  async function current(id) {
    const x = tzOf(id); if (!x || !pool) return null;
    const r = await pool.query("select hash, size from bb.tz_pdfs where id=$1", [x.id]);
    const h = textHash(x);
    // 10.12.2026: PDF меньше MIN_PDF — пустой лист (собран старой версией страницы) — считаем, что его нет, соберётся заново
    return { x, hash: h, has: !!(r.rows[0] && r.rows[0].hash === h && r.rows[0].size >= MIN_PDF), size: r.rows[0] ? r.rows[0].size : 0 };
  }
  // ссылка на файл для WhatsApp; null — PDF ещё не собран под текущий текст
  async function pdfUrl(base, id) {
    const c = await current(id).catch(() => null);
    if (!c || !c.has) return null;
    return `${base}/tz-pdf/${encodeURIComponent(c.x.id)}/TZ_MIXIT.pdf?k=${tzSig(c.x.id)}&h=${c.hash}`;
  }

  app.get("/api/tz-pdf/:id", requireAuth, async (req, res) => {
    if (!staff(req)) return res.status(403).json({ error: "Нет доступа" });
    try { const c = await current(req.params.id); if (!c) return res.status(pool ? 404 : 503).json({ error: pool ? "ТЗ не найдено" : "База PDF не настроена" }); res.json({ has: c.has, hash: c.hash, size: c.size }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post("/api/tz-pdf/:id", requireAuth, express.raw({ type: ["application/pdf", "application/octet-stream"], limit: "12mb" }), async (req, res) => {
    if (!staff(req)) return res.status(403).json({ error: "Нет доступа" });
    try {
      const c = await current(req.params.id); if (!c) return res.status(404).json({ error: "ТЗ не найдено" });
      const buf = req.body; if (!Buffer.isBuffer(buf) || buf.length < 500 || buf.slice(0, 5).toString("latin1") !== "%PDF-") return res.status(400).json({ error: "Это не PDF" });
      if (buf.length < MIN_PDF) return res.status(400).json({ error: "PDF получился пустым — обновите страницу (Ctrl+F5) и отправьте ещё раз" });
      await pool.query(`insert into bb.tz_pdfs(id,hash,pdf,size,made_by,made_at) values ($1,$2,$3,$4,$5,now())
        on conflict (id) do update set hash=excluded.hash, pdf=excluded.pdf, size=excluded.size, made_by=excluded.made_by, made_at=now()`, [c.x.id, c.hash, buf, buf.length, req.session.name || ""]);
      res.json({ ok: true, hash: c.hash, size: buf.length });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  // 10.12.2026 (Нина): при отклонении ТЗ можно приложить PDF с правильным ТЗ. Храним в той же таблице, id = rej-<uuid>.
  app.post("/api/brief-rej-file", requireAuth, express.raw({ type: ["application/pdf", "application/octet-stream"], limit: "15mb" }), async (req, res) => {
    if (!staff(req)) return res.status(403).json({ error: "Нет доступа" });
    if (!pool) return res.status(503).json({ error: "База файлов не настроена" });
    try {
      const buf = req.body; if (!Buffer.isBuffer(buf) || buf.length < 200 || buf.slice(0, 5).toString("latin1") !== "%PDF-") return res.status(400).json({ error: "Прикрепите PDF-файл" });
      const id = "rej-" + crypto.randomUUID();
      await pool.query("insert into bb.tz_pdfs(id,hash,pdf,size,made_by,made_at) values ($1,'rej',$2,$3,$4,now())", [id, buf, buf.length, req.session.name || ""]);
      res.json({ ok: true, id, size: buf.length });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get("/api/brief-rej-file/:id", requireAuth, async (req, res) => {
    if (!staff(req)) return res.status(403).json({ error: "Нет доступа" });
    if (!/^rej-[0-9a-f-]{36}$/.test(req.params.id) || !pool) return res.status(404).json({ error: "Файл не найден" });
    try {
      const r = await pool.query("select pdf from bb.tz_pdfs where id=$1", [req.params.id]);
      if (!r.rows[0]) return res.status(404).json({ error: "Файл не найден" });
      res.set("Content-Type", "application/pdf"); res.set("Content-Disposition", 'attachment; filename="TZ.pdf"'); res.set("Cache-Control", "no-store"); res.send(r.rows[0].pdf);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get("/tz-pdf/:id/:name", async (req, res) => {
    try {
      const x = tzOf(req.params.id);
      if (!x || req.query.k !== tzSig(x.id) || !pool) return res.status(404).send("Ссылка устарела — попросите менеджера отправить ТЗ ещё раз");
      const r = await pool.query("select pdf from bb.tz_pdfs where id=$1", [x.id]);
      if (!r.rows[0]) return res.status(404).send("Файл ТЗ ещё не готов");
      res.set("Content-Type", "application/pdf"); res.set("Content-Disposition", 'inline; filename="TZ_MIXIT.pdf"'); res.set("X-Robots-Tag", "noindex"); res.set("Cache-Control", "no-store");
      res.send(r.rows[0].pdf);
    } catch (e) { res.status(500).send("Ошибка: " + e.message); }
  });
  return { pdfUrl };
};
