// Barter Box — сервер (Express + JSON-хранилище на диске)
// Общая база для всех, кто открывает ссылку: менеджер, маркетолог и водители
// видят и меняют одни и те же данные одновременно.
//
// Хранилище — не SQLite: у SQLite есть нативный биндинг, который надо
// компилировать под конкретную ОС/архитектуру, а это часто рвётся при
// деплое на бесплатный хостинг без интернета к репозиториям сборки.
// Здесь вместо этого простой JSON-файл на диске + всё состояние в памяти
// процесса — для 5 000 записей и 20 одновременных пользователей этого
// с большим запасом достаточно, и работает гарантированно на любом хостинге.
"use strict";

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const express = require("express");
const multer = require("multer");
const { Pool } = require("pg");

// DATA_DIR/UPLOADS_DIR можно переопределить переменными окружения — это нужно,
// когда на хостинге (например, Render) подключён постоянный диск на отдельном
// пути: тогда оба указывают на подпапки внутри смонтированного диска, и данные
// переживают перезапуск/передеплой контейнера. Без переменных — как раньше,
// рядом с server.js (локальный запуск, Docker с volume).
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
// 27.11.2026 (Нина): личные учётки сотрудников — см. accounts.js
const accountsMod = require("./accounts");
let ACCOUNTS = null; try{ fs.mkdirSync(DATA_DIR, {recursive:true}); ACCOUNTS = accountsMod.createAccounts({dataDir: DATA_DIR}); }catch(e){ console.error("Учётки:", e.message); }
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, "uploads");
const STATE_PATH = path.join(DATA_DIR, "state.json");
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const PLATFORMS = ["Instagram Reels","Instagram Stories","TikTok","YouTube Shorts","Отзыв / пост"];
const BLOGGER_TIERS = ["Малый (эффект 1–7 дней)","Крупный (эффект 2–3 недели)"];
const CAMPAIGN_STAGES = [
  "Запланирован","Концепция","Товары выбраны","Упаковка заказана","Упаковка оплачена",
  "Упаковка на складе","Товары в офисе","Скомплектовано","В доставке","Учёт закрыт","Проект закрыт"
];
const RETURN_STATUSES = ["В офисе","Ожидает решения","Оформлен возврат","Принят на складе","Закрыт"];
const DEAL_STATUSES = ["Запланирована","Опубликована","Оплачена","Закрыта","Отменена"];
// Инфлюенс интеграции микро/средние — платные размещения у мелких и средних блогеров
// (обычно Instagram Reels + TikTok кросспостингом за одну сумму), ответственный — Нина.
// Отдельная модель от "крупных" интеграций: нет ROMI по продажам (слишком много мелких
// блогеров публикуется одновременно, атрибуция по товару была бы шумной) — вместо этого
// считаем CPV = сумма / факт.охват (Reels+TikTok).
const MICRO_PAYMENT_STATUSES = ["не оплачено","к оплате","оплачено"];
const MICRO_PRODUCT_STATUSES = ["товар заказан","товар доставлен"];
const MICRO_VIDEO_STATUSES = ["не опубликовано","опубликовано"];
// Стоимость логистики за одну доставку — пока фиксированная для всех, проставляется
// автоматически при создании заказа (вручную или через импорт CSV из UI).
const LOGISTICS_COST_DEFAULT = 1500;

// ---------- Авторизация менеджера/логиста и маркетолога ----------
// Пара логин/пароль — общая на роль (как код у водителей), задаётся переменными
// окружения на хостинге (Render → Environment), а НЕ хранится в коде: репозиторий
// публичный, поэтому реальные значения не должны попадать в git.
const AUTH = {
  manager:  {login: process.env.MANAGER_LOGIN  || null, password: process.env.MANAGER_PASSWORD  || null},
  marketer: {login: process.env.MARKETER_LOGIN || null, password: process.env.MARKETER_PASSWORD || null},
};
// Дополнительные логины маркетолога "только просмотр" — те же вкладки маркетолога, но
// requireAuth блокирует для такой сессии любые запросы, кроме GET (см. ниже). Задаются
// отдельными переменными окружения (та же логика, что и у основных ролей — реальные
// логин/пароль не должны попадать в публичный репозиторий).
const MARKETER_VIEWERS = [
  {name:"Анна", login: process.env.ANNA_LOGIN || null, password: process.env.ANNA_PASSWORD || null},
  // Служебная учётка для автоматической ежедневной синхронизации со вторым проектом
  // (аналитика маркетплейса Kaspi/MIXIT, marketplace-server) — читает /api/state по расписанию,
  // ничего не пишет. Отдельная от Анны учётка, чтобы не путать человека и синхронизацию в логах.
  {name:"Kaspi-sync", login: process.env.KASPI_SYNC_LOGIN || null, password: process.env.KASPI_SYNC_PASSWORD || null},
];
// Дополнительные логины маркетолога С ПРАВОМ РЕДАКТИРОВАНИЯ (обычные права маркетолога, не
// «только просмотр»). Логин можно держать в коде, пароль — только в Render → Environment
// (репозиторий публичный). Пока пароль не задан, вход по этому логину не работает.
const MARKETER_USERS = [
  {name:"Ольга", login: process.env.OLGA_LOGIN || "olga", password: process.env.OLGA_PASSWORD || null},
  {name:"Оксана", login: process.env.OXANA_LOGIN || "oxana", password: process.env.OXANA_PASSWORD || null},
  {name:"Зара", login: process.env.ZARA_LOGIN || "zara", password: process.env.ZARA_PASSWORD || null},
  {name:"Ажар", login: process.env.AJAR_LOGIN || "ajar", password: process.env.AJAR_PASSWORD || null},
];
// ---------- Сотрудники и личные учётки (22.11.2026) ----------
// Все входят по общему логину роли и выбирают СВОЁ ИМЯ из списка — имя теперь фиксируется в
// сессии на сервере (раньше жило только в браузере). Нина и Сая — отдельные учётки со своим
// паролем (переменные Render NINA_LOGIN/NINA_PASSWORD, SAYA_LOGIN/SAYA_PASSWORD): их имена через
// общий логин выбрать нельзя. Выгрузки (CSV/Excel) — только у Нины и Саи.
const STAFF_NAMES = ["Камила","Зарина","Марина","Сабрина","Надира","Мадина","Оксана","Анастасия","Ажар","Анеля","Сауле","Мария","Ольга","Зара","Анна"];
const PERSONAL_USERS = [
  {name:"Нина", login: process.env.NINA_LOGIN || null, password: process.env.NINA_PASSWORD || null},
  {name:"Сая",  login: process.env.SAYA_LOGIN || null, password: process.env.SAYA_PASSWORD || null},
];
const EXPORT_NAMES = new Set(["Нина","Сая","Аяужан"]); // 27.11.2026: Аяужан — выгрузки (сводный отчёт и др.)
function normName(n){ return String(n||"").trim().replace(/\s+/g," ").slice(0,40); }
// Простая защита от подбора пароля: 5 неверных попыток с одного IP — пауза 15 минут.
const loginFails = new Map();
function loginBlocked(ip){ const r = loginFails.get(ip); return r && r.n >= 5 && Date.now() - r.t < 15*60*1000; }
function loginFailed(ip){ const r = loginFails.get(ip) || {n:0, t:0}; if(Date.now() - r.t > 15*60*1000) r.n = 0; r.n++; r.t = Date.now(); loginFails.set(ip, r); }

// ---------- сессии (самодостаточный подписанный токен, БЕЗ хранения на сервере) ----------
// История вопроса: сначала токены жили в обычной `new Map()` в памяти процесса — любой перезапуск
// (передеплой; на Render ещё и автоусыпление сервиса при простое с холодным стартом) стирал их все
// и разом выбрасывал людей на экран логина. Потом я стал складывать их в файл на DATA_DIR — и это
// ТОЖЕ не помогло: сессии продолжали слетать после каждого деплоя, хотя state.json на том же диске
// переживает всё прекрасно. Разбираться, почему именно (не смонтирован диск? другой путь? гонка при
// остановке?), — долго и ненадёжно.
//
// Поэтому убираем зависимость от хранилища вообще. Токен теперь самодостаточный:
//   base64url(payload) + "." + HMAC-SHA256(payload, ключ)
// Сервер ничего не помнит — при каждом запросе он заново считает подпись и сравнивает. Подделать
// payload нельзя, не зная ключа. Такой токен переживает любой перезапуск по определению.
//
// Ключ берём из уже существующих секретов окружения (пароли ролей): он стабилен между перезапусками,
// не лежит в публичном репозитории и никуда не отдаётся. Если задать SESSION_SECRET в Render —
// возьмётся он (это чище, но не обязательно).
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 дней с момента входа
const SESSION_KEY = crypto.createHash("sha256").update(
  process.env.SESSION_SECRET
  || [process.env.MANAGER_PASSWORD, process.env.MARKETER_PASSWORD, process.env.ANNA_PASSWORD].filter(Boolean).join("|")
  || "barter-box-fallback-key"
).digest();
function b64u(buf){ return Buffer.from(buf).toString("base64").replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,""); }
function signSession(payload){
  const body = b64u(JSON.stringify({...payload, iat: Date.now()}));
  const sig = b64u(crypto.createHmac("sha256", SESSION_KEY).update(body).digest());
  return body + "." + sig;
}
function verifySession(token){
  if(!token || typeof token !== "string") return null;
  const dot = token.lastIndexOf(".");
  if(dot < 1) return null;
  const body = token.slice(0, dot), sig = token.slice(dot+1);
  const expected = b64u(crypto.createHmac("sha256", SESSION_KEY).update(body).digest());
  // timingSafeEqual требует одинаковой длины — иначе сразу отказ.
  if(sig.length !== expected.length) return null;
  if(!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  let payload;
  try{ payload = JSON.parse(Buffer.from(body.replace(/-/g,"+").replace(/_/g,"/"), "base64").toString("utf8")); }
  catch(e){ return null; }
  if(!payload || (Date.now() - (payload.iat || 0)) >= SESSION_TTL_MS) return null;
  return payload;
}
// Кнопка "Выйти" должна закрывать сессию немедленно. У самодостаточного токена нет серверной
// записи, которую можно удалить, поэтому держим небольшой список отозванных — только он и хранится
// на диске. Список крошечный и заполняется редко; если он всё же потеряется при перезапуске,
// худшее последствие — токен, по которому уже вышли, снова заработает до истечения 30 дней.
const REVOKED_PATH = path.join(DATA_DIR, "revoked-tokens.json");
let revokedTokens = new Set();
try{
  if(fs.existsSync(REVOKED_PATH)) revokedTokens = new Set(JSON.parse(fs.readFileSync(REVOKED_PATH, "utf8")) || []);
}catch(e){ console.error("Не удалось прочитать revoked-tokens.json:", e.message); }
function revokeToken(token){
  revokedTokens.add(token);
  try{ fs.writeFileSync(REVOKED_PATH, JSON.stringify([...revokedTokens].slice(-500))); }
  catch(e){ console.error("Ошибка сохранения revoked-tokens.json:", e.message); }
}
function persistSessions(){ /* хранить нечего — токен самодостаточный, оставлено для совместимости вызовов */ }

// ---------- проверка сессии на сервере (никогда не доверяем localStorage/фронтенду) ----------
// До этого места токен из /api/auth/login выдавался, но ни один маршрут его не
// проверял — значит, /api/state и все POST/PUT/DELETE были фактически публичными:
// кто угодно со ссылкой мог читать и менять всю базу напрямую через fetch, минуя
// экран логина (это чисто фронтенд-проверка, которую легко обойти). Ниже —
// обязательная серверная проверка Bearer-токена на каждом чувствительном маршруте.
function getToken(req){
  const header = req.headers.authorization || "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1] : null;
}
function requireAuth(req, res, next){
  const token = getToken(req);
  // Подпись проверяется на лету — серверу не нужно ничего помнить, поэтому перезапуск
  // (передеплой, автоусыпление Render) больше не разлогинивает людей.
  const session = (token && !revokedTokens.has(token)) ? verifySession(token) : null;
  if(!session) return res.status(401).json({error:"Требуется авторизация"});
  // 27.11.2026: сессии старого общего входа маркетолога больше не действуют (личные учётки несут lvl; Ольга по своему env-логину).
  if(session.role === "marketer" && !session.readOnly && !session.lvl && !MARKETER_USERS.some(u=> u.password && u.name === session.name)) return res.status(401).json({error:"Требуется авторизация"});
  // "Только просмотр" (см. MARKETER_VIEWERS) — читать (GET) можно всё как обычному
  // маркетологу, а любой другой метод (создание/правка/удаление/импорт) блокируется
  // здесь же, централизованно, чтобы не забыть проверку на каком-то одном из маршрутов.
  if(session.readOnly && req.method !== "GET"){
    return res.status(403).json({error:"Доступ только для просмотра — изменения недоступны для этого логина"});
  }
  req.session = session;
  next();
}
// Сверка телефона водителя: сравниваем только цифры (последние 10 — не зависим
// от +7/8/пробелов/скобок); код водителя оставлен как запасной вариант входа.
function findDriverByPhoneOrCode(input){
  const inputDigits = String(input || "").replace(/\D/g,"").slice(-10);
  const inputCode = String(input || "").trim().toUpperCase();
  return state.drivers.find(d=>{
    const phoneDigits = String(d.phone||"").replace(/\D/g,"").slice(-10);
    return (inputDigits && phoneDigits && inputDigits===phoneDigits) || d.code===inputCode;
  });
}

/* =========================================================================
   1. ХРАНИЛИЩЕ: всё состояние — один объект в памяти, зеркалится в JSON-файл
   ========================================================================= */
function emptyState(){ return {drivers:[], campaigns:[], orders:[], returns:[], publications:[], influencerDeals:[], salesByDay:[], microInfluencerDeals:[], productEvents:[], plans:[], productSkuOverrides:[]}; }

function seedState(){
  const drivers = [
    {code:"IVAN-77",    name:"Иван Петров",   phone:"+7 701 200 10 10", city:"Алматы", type:"внешний",  active:true},
    {code:"SERGEY-24",  name:"Сергей Ким",    phone:"+7 701 200 10 20", city:"Алматы", type:"внешний",  active:true},
    {code:"DANIYAR-31", name:"Данияр Абдиев", phone:"+7 701 200 10 30", city:"Астана", type:"внешний",  active:true},
    {code:"MARAT-08",   name:"Марат Оспанов", phone:"+7 701 200 10 40", city:"Алматы", type:"внутренний",active:true},
  ];
  const campaigns = [
    {id:1, name:"Barter-боксы / Июль / Топ-5 товаров", city:"Алматы + Астана", period:"Июль 2026",
     responsible:"Сауле", boxType:"Уход премиум", plannedCount:500, stage:"В доставке", budget:1200000, costPerBox:1000,
     realizationNumber:""},
  ];
  const now = new Date();
  const days = (n)=> new Date(now.getTime()+n*24*3600*1000);
  const fmt = (d)=> d.toLocaleString("ru-RU",{day:"2-digit",month:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit"});
  const fmtDate = (d)=> d.toISOString().slice(0,10);
  const seedOrders = [
    ["IVAN-77","@aizhan_beauty","+7 701 555 01 01","Алматы","ул. Абая 150, кв. 12","Уход премиум","delivered"],
    ["IVAN-77","@moldir_mua","+7 701 555 01 03","Алматы","мкр Самал-2, д. 33","Уход премиум","assigned"],
    ["IVAN-77","@dias_music","+7 701 555 01 13","Алматы","ул. Байтурсынова 12","Уход премиум","no_answer"],
    ["IVAN-77","@kuanysh_fit","+7 701 555 01 20","Алматы","ул. Тимирязева 42","Уход премиум","assigned"],
    ["SERGEY-24","@laura_fashion","+7 701 555 01 04","Алматы","ул. Жандосова 58, оф. 4","Уход премиум","delivered"],
    ["SERGEY-24","@sanzhar.vlog","+7 701 555 01 05","Алматы","ул. Толе би 200","Уход премиум","addr_bad"],
    ["SERGEY-24","@aida_skincare","+7 701 555 01 08","Алматы","ул. Гоголя 89","Уход премиум","assigned"],
    ["SERGEY-24","@alina_glow","+7 701 555 01 19","Алматы","ул. Шевченко 165","Бьюти-бокс","assigned"],
    ["DANIYAR-31","@dana.style","+7 701 555 01 02","Астана","пр. Кабанбай батыра 40","Уход премиум","delivered"],
    ["DANIYAR-31","@zhanna_cook","+7 701 555 01 07","Астана","ул. Сыганак 18, кв. 44","Уход премиум","absent"],
    ["DANIYAR-31","@erlan_review","+7 701 555 01 09","Астана","пр. Туран 22, оф. 7","Уход премиум","assigned"],
    ["DANIYAR-31","@madina.lux","+7 701 555 01 10","Астана","ул. Достык 5, кв. 90","Уход премиум","reschedule"],
    ["MARAT-08","@beka_tech","+7 701 555 01 11","Алматы","ул. Сатпаева 90/1","Гаджет-набор","created"],
    ["MARAT-08","@kamila_home","+7 701 555 01 12","Алматы","мкр Аксай-4, д. 22","Бьюти-бокс","created"],
    ["MARAT-08","@gulnara_mom","+7 701 555 01 18","Алматы","мкр Коктем-1, д. 3","Бьюти-бокс","returned"],
  ];
  const orders = seedOrders.map((r,i)=>{
    const [driverCode, blogger, phone, city, address, box, status] = r;
    const isTerminal = status!=="created" && status!=="assigned";
    return {
      id:i+1, campaignId:1, driverCode: status==="created" ? null : driverCode,
      blogger, phone, city, address, box, comment:"", logisticsCost: LOGISTICS_COST_DEFAULT,
      status, closureType: status==="delivered" ? (i%2===0?"writeoff":"sale") : null,
      photo: status==="delivered" ? "" : null,
      driverComment: status==="no_answer" ? "Звонил 2 раза, не ответили" :
                     status==="addr_bad" ? "Уехала в другой город, новый адрес уточняется" :
                     status==="absent" ? "Никого нет дома, домофон не отвечает" :
                     status==="reschedule" ? "Просила перенести на следующую неделю" :
                     status==="returned" ? "Не дозвонились 3 дня, возврат в офис" : "",
      assignedAt: status==="created" ? null : fmt(now),
      deliveredAt: isTerminal ? fmt(now) : null,
      bitrixSynced: status==="delivered" ? (i%3===0) : false,
    };
  });
  const returns = [
    {id:1, campaignId:1, item:"Уход премиум — набор (6 шт.)", qty:6, status:"В офисе"},
    {id:2, campaignId:1, item:"Бьюти-бокс — упаковка (3 шт.)", qty:3, status:"Ожидает решения"},
  ];
  const publications = [
    {
      id:1, orderId:1, platform:"Instagram Reels", link:"https://instagram.com/reel/demo-aizhan",
      publishedAt: fmtDate(days(-5)), tier: BLOGGER_TIERS[0], promoCode:"AIZHAN15",
      measurements:[
        {id:1, date:fmtDate(days(-3)), views:8200, likes:410, comments:38, saves:52, salesCount:6, salesRevenue:54000, note:"Через 2 дня после публикации"},
        {id:2, date:fmtDate(now),      views:15400, likes:780, comments:71, saves:120, salesCount:14, salesRevenue:126000, note:"Через 5 дней"},
      ],
    },
    {
      id:2, orderId:9, platform:"Instagram Reels", link:"https://instagram.com/reel/demo-dana",
      publishedAt: fmtDate(days(-21)), tier: BLOGGER_TIERS[1], promoCode:"DANA20",
      measurements:[
        {id:3, date:fmtDate(days(-14)), views:98000,  likes:5200,  comments:340, saves:610,  salesCount:52,  salesRevenue:468000,  note:"Через неделю"},
        {id:4, date:fmtDate(now),       views:214000, likes:11800, comments:702, saves:1450, salesCount:131, salesRevenue:1179000, note:"Через 3 недели, пик охвата"},
      ],
    },
  ];

  // Демо: крупные инфлюенс-интеграции + история продаж (для расчёта ROMI с кривой затухания)
  const influencerDeals = [
    {id:1, blogerLogin:"@dana.style", platform:"Instagram Reels", product:"Уход премиум",
     plannedDate: fmtDate(days(-14)), publishedDate: fmtDate(days(-14)),
     plannedReach:150000, plannedClicks:3000, reach:214000, clicks:4100,
     likes:0, comments:0, saves:0, lastUpdatedFrom:"", lastUpdatedAt:"",
     cost:350000, status:"Опубликована", notes:"Крупный блогер, охват выше плана"},
    {id:2, blogerLogin:"@erlan_review", platform:"YouTube Shorts", product:"Уход премиум",
     plannedDate: fmtDate(days(-6)), publishedDate: fmtDate(days(-6)),
     plannedReach:80000, plannedClicks:1500, reach:76000, clicks:1300,
     likes:0, comments:0, saves:0, lastUpdatedFrom:"", lastUpdatedAt:"",
     cost:220000, status:"Опубликована", notes:""},
  ];
  const salesByDay = [];
  // 21 день истории по товару "Уход премиум": база ~40 продаж/день + всплески в дни постов
  for(let i=-20;i<=0;i++){
    const d = fmtDate(days(i));
    let revenue = 40 + Math.round(Math.random()*6-3); // база с небольшим шумом
    if(i===-14) revenue += 90;      // день публикации @dana.style
    else if(i===-13) revenue += 45; // +1 день, 50% затухания
    else if(i===-12) revenue += 18; // +2 дня, 20% затухания
    else if(i===-6) revenue += 50;  // день публикации @erlan_review
    else if(i===-5) revenue += 25;
    else if(i===-4) revenue += 10;
    salesByDay.push({id: salesByDay.length+1, date:d, product:"Уход премиум", revenue: revenue*3500});
  }

  return {drivers, campaigns, orders, returns, publications, influencerDeals, salesByDay, microInfluencerDeals: [], productEvents: [], plans: [], productSkuOverrides: []};
}

let state = loadState();
// Журнал изменений (29.10.2026) — кто, что и когда поменял; удалённое можно вернуть. См. audit.js.
const audit = require("./audit.js")({ dataDir: DATA_DIR, getState: ()=> state });
// Дата покупки (24.11.2026): у старых интеграций createdAt берём из журнала изменений (запись «create»).
try{
  const created = { micro:new Map(), large:new Map() };
  for(const f of ["audit-old.jsonl", "audit.jsonl"]){
    const fp = path.join(DATA_DIR, f); if(!fs.existsSync(fp)) continue;
    for(const line of fs.readFileSync(fp, "utf8").split("\n")){
      if(!line.includes('"act":"create"')) continue;
      try{ const e = JSON.parse(line); const m = created[e.e]; if(m && !m.has(String(e.id))) m.set(String(e.id), e.at); }catch(e){}
    }
  }
  let n = 0;
  for(const [key, ent] of [["microInfluencerDeals","micro"],["influencerDeals","large"]])
    for(const d of state[key] || []) if(d && !d.createdAt && created[ent].has(String(d.id))){ d.createdAt = created[ent].get(String(d.id)); n++; }
  if(n){ console.log("createdAt из журнала:", n); setTimeout(()=>{ try{ persist(); }catch(e){} }, 5000); }
}catch(e){ console.error("createdAt из журнала:", e.message); }

// ---------- Проблемные блогеры (микро): разовая разметка по заметкам менеджеров (16.10.2026) ----------
// Причины P01–P10 (справочник — MICRO_PROBLEM_REASONS во фронтенде), статус, короткий комментарий.
// Ставится один раз (флаг в state.seeds) и только если у интеграции ещё нет своей отметки;
// дальше менеджеры правят сами в колонке «Проблема». Сверяем id И логин — если id занят другим
// блогером, строку пропускаем.
/* ---------- Тип сотрудничества (30.10.2026) ----------
   Раньше «За товар» (и старое «Бартер») писали в «Категорию блогера». Теперь это отдельное поле coopType:
   «Платная интеграция» / «За товар», а в категории — только тематика (Бьюти, Лайфстайл, Мама-блогер…).
   Разово: «За товар»/«Бартер» из категории → coopType «За товар», категория очищается; у остальных
   с суммой > 0 — «Платная интеграция»; у 0 ₸ (доп. видео и т.п.) тип не ставим. Опечатка «Лайфстал» → «Лайфстайл». */
function microIgLogin(u){
  let x = String(u||"").trim().toLowerCase().replace(/^https?:\/\//,"").replace(/^(www\.)?(instagram\.com|instagr\.am)\//,"");
  x = x.split(/[?#]/)[0].replace(/^\/+|\/+$/g,"").replace(/^@/,"");
  const first = x.split("/")[0];
  if(!first || ["p","reel","reels","stories","explore"].includes(first)) return "";
  return /^[a-z0-9._]{3,}$/.test(first) ? first : "";
}
function microTtLogin(u){
  const x = String(u||"").trim().toLowerCase();
  const m = x.match(/tiktok\.com\/@([a-z0-9._]+)/);
  if(m) return m[1];
  const y = x.replace(/^@/,"");
  return /^[a-z0-9._]{3,}$/.test(y) ? y : "";
}
function fillMicroCategoriesFromSameBlogger(){
  const list = state.microInfluencerDeals || [];
  const par = list.map((_,i)=>i);
  const find = (x)=>{ while(par[x]!==x){ par[x]=par[par[x]]; x=par[x]; } return x; };
  const first = new Map();
  list.forEach((d,i)=>{
    const at = String(d.blogerName||"").toLowerCase().match(/@([a-z0-9._]{3,})/);
    const keys = [["ig", microIgLogin(d.instagramAccount)], ["tt", microTtLogin(d.tiktokAccount)], ["ig", at ? at[1] : ""]];
    for(const [t,k] of keys){
      if(!k) continue;
      const key = t + ":" + k;
      if(first.has(key)) par[find(i)] = find(first.get(key)); else first.set(key, i);
    }
  });
  const groups = new Map();
  list.forEach((d,i)=>{ const r = find(i); if(!groups.has(r)) groups.set(r, []); groups.get(r).push(d); });
  let n = 0;
  for(const g of groups.values()){
    const cats = new Set(g.map(d=>String(d.bloggerCategory||"").trim()).filter(Boolean));
    if(cats.size !== 1) continue;
    const c = [...cats][0];
    for(const d of g) if(!String(d.bloggerCategory||"").trim()){ d.bloggerCategory = c; n++; }
  }
  return n;
}
// Разово: у строк без типа, где в имени блогера, комментарии или условиях написано «доп видео»/«допик», —
// тип «Доп. видео». Строки с уже выбранным типом не трогаем.
function applyCoopDopMigration(){
  const FLAG = "coopDop20261030";
  state.seeds = state.seeds && typeof state.seeds === "object" ? state.seeds : {};
  if(state.seeds[FLAG]) return;
  let n = 0;
  for(const d of state.microInfluencerDeals || []){
    if(d.coopType) continue;
    const text = [d.blogerName, d.notes, d.conditions].map(x=>String(x||"")).join(" ");
    if(/доп\.?\s*видео|допик/i.test(text)){ d.coopType = "Доп. видео"; n++; }
  }
  state.seeds[FLAG] = new Date().toISOString();
  console.log(`Тип «Доп. видео» проставлен: ${n}`);
  persist();
}
function applyCoopTypeMigration(){
  const FLAG = "coopType20261030";
  state.seeds = state.seeds && typeof state.seeds === "object" ? state.seeds : {};
  if(state.seeds[FLAG]) return;
  let forProduct = 0, paid = 0, typo = 0;
  for(const d of state.microInfluencerDeals || []){
    const cat = String(d.bloggerCategory || "").trim().toLowerCase();
    if(cat === "за товар" || cat === "бартер"){
      d.coopType = "За товар"; d.bloggerCategory = ""; forProduct++;
    } else {
      if(cat === "лайфстал"){ d.bloggerCategory = "Лайфстайл"; typo++; }
      if(!d.coopType && Number(d.cost) > 0){ d.coopType = "Платная интеграция"; paid++; }
    }
  }
  // Пустая категория → берём у других строк ЭТОГО ЖЕ блогера (тот же Instagram, TikTok или @логин в имени),
  // только если у него везде одна категория. По одному имени («Айдана») не сводим — это разные люди.
  const filled = fillMicroCategoriesFromSameBlogger();
  state.seeds[FLAG] = new Date().toISOString();
  console.log(`Тип сотрудничества: «За товар» ${forProduct}, «Платная интеграция» ${paid}, опечаток категории ${typo}; категория дозаполнена по тому же блогеру: ${filled}`);
  persist();
}
function applyMicroProblemSeed(){
  const FLAG = "microProblems20261016";
  state.seeds = state.seeds && typeof state.seeds === "object" ? state.seeds : {};
  if(state.seeds[FLAG]) return;
  const S = (id, who, r1, r2, note, status) => ({id, who, r1, r2, note, status: status || "Открыта"});
  const SEED = [
    S(189, "_asylaiym", "P01", "", "Не отвечает, пропала"),
    S(191, "adilkhanovva_asemma", "P06", "P01", "Не отправляет видео и не возвращает оплату"),
    S(442, "sailaybaevva", "P02", "P07", "Задерживает видео с 10.09, на звонки отвечает через раз; беременность, токсикоз; материал не отдаёт на монтаж"),
    S(467, "adema.tursinbekkyzy", "P03", "", "Отказывалась вносить правки и снимать по ТЗ"),
    S(499, "lasshyyyn", "P01", "", "После оплаты игнорировала"),
    S(528, "xxaamiixx", "P04", "", "Долго вносила правки"),
    S(585, "lesaeo", "P05", "P01", "Долго не отвечала, выложила видео без согласования"),
    S(619, "nurays.be", "P03", "", "Не хочет вносить правки"),
    S(644, "aknur.ihsan", "P01", "", "Читает и не отвечает"),
    S(671, "zhumagaali.a", "P02", "", "Затянула сроки"),
    S(703, "adiletkyzy.ayaulym", "P01", "P02", "Неделю не отвечает, переносит дату видео"),
    S(720, "mmahito_", "P07", "", "Беременна, в оздоровительном центре, не знает, когда сможет снять"),
    S(725, "aaliyah.tursun", "P07", "", "Лечит кожу, пока не может снять"),
    S(735, "ergallikyzym", "P04", "", "Долго отправляет на согласование"),
    S(759, "kamedenova", "P05", "", "Выложила без согласования"),
    S(778, "aidana.nrk", "P09", "", "Видео, видимо, ушло в бан"),
    S(894, "asemaa___s", "P02", "", "Затянула сроки"),
    S(915, "alina_serikovvnaa", "P03", "", "Не захотела вносить правки"),
    S(972, "allumia.star", "P06", "", "Потратила деньги, отправленные на товар"),
    S(992, "zhanayovna", "P08", "", "Негативные комментарии под постами в Threads, черный список", "Отказ от блогера"),
    S(1001, "aiym.ballet", "P08", "", "Скандальная из Threads, черный список", "Отказ от блогера"),
    S(1002, "yeshetayeva", "P08", "", "Скандальная из Threads, черный список", "Отказ от блогера"),
    S(1003, "yessalievnaaa", "P08", "", "Скандальная из Threads, черный список", "Отказ от блогера"),
  ];
  let applied = 0;
  SEED.forEach(x=>{
    const d = (state.microInfluencerDeals || []).find(z=>z.id===x.id);
    if(!d || d.problemReason) return;
    if(!String(d.blogerName||"").toLowerCase().includes(x.who)) return;
    Object.assign(d, {problemReason: x.r1, problemReason2: x.r2, problemStatus: x.status, problemNote: x.note, problemAt: "2026-10-16"});
    applied++;
  });
  state.seeds[FLAG] = new Date().toISOString();
  console.log(`[problems] разметка проблемных блогеров по заметкам: ${applied} из ${SEED.length}`);
  persist();
}

function loadState(){
  try{
    if(fs.existsSync(STATE_PATH)){
      const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
      const merged = Object.assign(emptyState(), raw);
      Object.keys(emptyState()).forEach(k=>{ if(!Array.isArray(merged[k])) merged[k] = []; });
      return merged;
    }
  }catch(e){
    console.error("Не удалось прочитать state.json:", e.message);
    // Не начинаем с нуля, если есть резервные копии — берём самую свежую рабочую.
    try{
      const dir = path.join(DATA_DIR, "backups");
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f=>/^state-.*\.json$/.test(f)).sort().reverse() : [];
      for(const f of files){
        try{
          const raw = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
          console.error("Восстановлено из резервной копии " + f);
          const merged = Object.assign(emptyState(), raw);
          Object.keys(emptyState()).forEach(k=>{ if(!Array.isArray(merged[k])) merged[k] = []; });
          return merged;
        }catch(e2){}
      }
    }catch(e3){}
    console.error("Резервных копий нет — создаю заново.");
  }
  const seeded = seedState();
  fs.writeFileSync(STATE_PATH, JSON.stringify(seeded));
  return seeded;
}

let persistScheduled = false;
/* ---------- История просмотров (22.10.2026) ----------
   Каждый раз, когда меняется охват/просмотры интеграции (авто по ссылке или вручную), сервер
   запоминает снимок за день (по Алматы): {d, r: Reels/IG, t: TikTok, s: сторис} у микро и {d, r} у крупных.
   Одна запись на день (последняя цифра дня), новая — только если цифры изменились. Видно, сколько
   прибавилось и когда, даже если позже число перезапишется. Клиент историю не присылает и не меняет. */
const VIEWS_HISTORY_MAX = 200;
function almatyDateStr(){ return new Date(Date.now() + 5*3600*1000).toISOString().slice(0,10); }
function viewsSnapshotOf(d, kind){
  const e = { r: Number(kind === "micro" ? d.factReachReels : d.reach) || 0 };
  if(kind === "micro"){
    const t = Number(d.factReachTT) || 0, s = Number(d.factReachStories) || 0;
    if(t) e.t = t;
    if(s) e.s = s;
  }
  return e;
}
function recordViewsHistory(){
  const today = almatyDateStr();
  let n = 0;
  for(const [kind, list] of [["micro", state.microInfluencerDeals || []], ["large", state.influencerDeals || []]]){
    for(const d of list){
      const snap = viewsSnapshotOf(d, kind);
      const h = Array.isArray(d.viewsHistory) ? d.viewsHistory : null;
      if(!snap.r && !snap.t && !snap.s && !(h && h.length)) continue;
      const last = h && h[h.length-1];
      if(last && (last.r||0) === snap.r && (last.t||0) === (snap.t||0) && (last.s||0) === (snap.s||0)) continue;
      const hist = h || (d.viewsHistory = []);
      const entry = Object.assign({ d: today }, snap);
      if(last && last.d === today) hist[hist.length-1] = entry; else hist.push(entry);
      if(hist.length > VIEWS_HISTORY_MAX) hist.splice(0, hist.length - VIEWS_HISTORY_MAX);
      n++;
    }
  }
  return n;
}
/* Запись state.json (29.10.2026): сначала во временный файл, потом переименование — файл никогда не
   остаётся наполовину записанным; две записи одновременно не идут (вторая ждёт первую).
   Раз в день (по Алматы) — резервная копия в DATA_DIR/backups, хранятся последние 10 дней. */
let stateWriting = false, stateDirty = false;
function writeStateNow(){
  if(stateWriting){ stateDirty = true; return; }
  stateWriting = true;
  const tmp = STATE_PATH + ".tmp";
  fs.writeFile(tmp, JSON.stringify(state), (err)=>{
    if(err){ console.error("Ошибка сохранения state.json:", err.message); stateWriting = false; return; }
    fs.rename(tmp, STATE_PATH, (err2)=>{
      if(err2) console.error("Ошибка сохранения state.json (rename):", err2.message);
      stateWriting = false;
      try{ dailyBackup(); }catch(e){ console.error("Резервная копия:", e.message); }
      if(stateDirty){ stateDirty = false; writeStateNow(); }
    });
  });
}
function dailyBackup(){
  const dir = path.join(DATA_DIR, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `state-${almatyDateStr()}.json`);
  if(fs.existsSync(f)) return;
  fs.copyFileSync(STATE_PATH, f);
  const all = fs.readdirSync(dir).filter(x=>/^state-\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort();
  all.slice(0, Math.max(0, all.length - 10)).forEach(x=>{ try{ fs.unlinkSync(path.join(dir, x)); }catch(e){} });
}
function persist(){
  try{ recordViewsHistory(); }catch(e){ console.error("История просмотров:", e.message); }
  try{ audit.check(); }catch(e){ console.error("Журнал изменений:", e.message); }
  // асинхронная запись, чтобы не блокировать event loop под нагрузкой от 20 пользователей;
  // in-memory state уже обновлён синхронно к этому моменту, так что читатели всегда видят
  // свежие данные независимо от того, успела ли запись на диск закончиться.
  if(persistScheduled) return;
  persistScheduled = true;
  setImmediate(()=>{
    persistScheduled = false;
    writeStateNow();
  });
}

function nextId(collection){
  const items = state[collection];
  return items.reduce((m,i)=>Math.max(m, i.id||0), 0) + 1;
}
function nextMeasurementId(){
  let max = 0;
  state.publications.forEach(p=> p.measurements.forEach(m=>{ if(m.id>max) max=m.id; }));
  return max + 1;
}

/* ---------- Синхронизация в Supabase (директор видит интеграции у себя) ----------
   Раз в несколько минут отправляем срез микро/средних и крупных инфлюенс-интеграций
   в public.influencer_placements того же Supabase-проекта, что и CRM блогеров.
   Один барter-box-блогер (микро) = одна строка — реальный ключ таблицы: (source, source_deal_id).
   Данные вводятся вручную в текстовые поля и могут быть "грязными" (не дата, не число) —
   всё проходит через safeDate/safeInt, и каждая строка апсертится ОТДЕЛЬНО: если что-то
   в одной строке всё же невалидно, в базу не попадёт только она, а не всё сразу. */
if (!process.env.SUPABASE_PLACEMENTS_URL) console.warn("[WARN] SUPABASE_PLACEMENTS_URL не задан — синк с Supabase и вклад в продажи не работают");
const pgPool = new Pool({
  connectionString: process.env.SUPABASE_PLACEMENTS_URL, // строка подключения — только в переменных Render, не в коде
  ssl: { rejectUnauthorized: false },
  max: 3, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000,
});

let placementsSyncing = false;

/* ---------- Авто-расчёт вклада блогеров в продажи (Kaspi, день в день, D0) ----------
   Синк выше ОТПРАВЛЯЕТ интеграции в Supabase, attribution.js СЧИТАЕТ auto_contribution_*,
   pull-fact-from-supabase.js ЗАБИРАЕТ результат обратно. С v5 это единственный источник
   "Вклада в продажи"/ROMI/ROAS для интеграций с сентября (см. kaspiContributionOf() во
   фронтенде). Расчёт v5 пересчитывает ВСЕ опубликованные интеграции целиком одним
   проходом (несколько запросов, без цикла по товарам), поэтому гоняем его раз в час,
   а не раз в сутки: исправленный ШК/охват/дата попадают в цифру в течение часа, и
   первый же прогон после деплоя затирает все старые результаты окна D0–D2. */
const { runDailyAttribution } = require("./attribution.js");
const { pullFactFromSupabase } = require("./pull-fact-from-supabase.js");

const ATTRIBUTION_EVERY_MS = 60*60*1000;
let lastAttributionRunAt = 0;
let attributionRunning = false; // защита от наложения двух прогонов

let attributionPromise = null;
// force=true — «Пересчитать сейчас» из интерфейса: не ждём часового интервала. Если прогон уже
// идёт, второй не запускаем, а дожидаемся текущего. Итог прогона пишем в state.attributionRun,
// чтобы на странице было видно, когда и чем закончился последний пересчёт.
async function maybeRunDailyAttribution(force){
  if(attributionRunning) return attributionPromise;
  if(!force && Date.now() - lastAttributionRunAt < ATTRIBUTION_EVERY_MS) return;
  attributionRunning = true;
  const t0 = Date.now();
  attributionPromise = (async ()=>{
    try{
      const res = await runDailyAttribution(pgPool);
      lastAttributionRunAt = Date.now();
      state.attributionRun = {lastRunAt:new Date().toISOString(), durationMs:Date.now()-t0, error:null, processed:res && res.processed, byStatus:(res && res.byStatus)||null};
    }catch(e){
      console.error("Attribution error:", e.message);
      state.attributionRun = Object.assign({}, state.attributionRun||{}, {lastErrorAt:new Date().toISOString(), error:e.message});
      // lastAttributionRunAt не трогаем — попробует снова на следующем тике
    }finally{
      attributionRunning = false;
      persist();
    }
  })();
  return attributionPromise;
}

// Забрать готовый результат на фронтенд — ОТДЕЛЬНО от расчёта выше и не дожидаясь
// его полного завершения. Расчёт всего бэклога может идти долго, а строки в
// auto_contribution_* появляются в Supabase постепенно, по мере готовности —
// эта функция подтягивает то, что уже готово, на каждом тике, чтобы во фронтенде
// цифры появлялись частями, а не разом только после того, как досчитается вообще всё.
// 22.12.2026: забираем результат только после нового прогона расчёта (раз в час или «Пересчитать»),
// а не каждые 3 минуты: между прогонами auto_contribution_* в базе не меняются.
let lastPulledRunAt = -1;
async function pullAttributionFact(force){
  if(!force && lastPulledRunAt === lastAttributionRunAt) return;
  try{
    const runAt = lastAttributionRunAt;
    await pullFactFromSupabase(pgPool, state, persist);
    lastPulledRunAt = runAt;
  }catch(e){
    console.error("Pull-fact error:", e.message);
  }
}

function safeDate(v){
  if(v===undefined || v===null) return null;
  const s = String(v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if(!m) return null;
  const d = new Date(s.slice(0,10)+"T00:00:00Z");
  return isNaN(d.getTime()) ? null : s.slice(0,10);
}
function safeInt(v){
  const n = parseInt(v,10);
  return Number.isFinite(n) ? n : null;
}
function safeText(v){
  if(v===undefined || v===null) return null;
  const s = String(v).trim();
  return s ? s.slice(0,2000) : null;
}

// Без протокола ("instagram.com/x" или голый логин) браузер на фронтенде трактует
// ссылку как относительный путь на самом barter-box, а не переход на внешний сайт
// (баг был в проде — ссылки из CSV-импорта сохранялись без https://). Нормализуем
// уже на сервере, чтобы это не могло повториться независимо от того, как именно
// значение попало в систему (ручной ввод, CSV-импорт, сторонний источник).
function normalizeLinkUrl(v){
  const s = String(v||"").trim();
  if(!s) return "";
  if(/^https?:\/\//i.test(s)) return s;
  if(/^\/\//.test(s)) return "https:" + s;
  return "https://" + s.replace(/^\/+/, "");
}
function rowIdForDrive(r){
  const id = parseInt(r["id"] || r["ID"], 10);
  return id ? (state.influencerDeals||[]).find(d=>d.id===id) : null;
}
function normalizeInstagramUrl(v){
  const s = String(v||"").trim();
  if(!s) return "";
  if(/^https?:\/\//i.test(s)) return s;
  if(/instagram\.com/i.test(s)) return normalizeLinkUrl(s);
  const handle = s.replace(/^@/, "").replace(/^\/+/, "").trim();
  return handle ? "https://instagram.com/" + handle : "";
}

const PLACEMENT_COLS = [
  "source","source_deal_id","blogger_handle","platform","followers","tier",
  "blogger_category","city","manager","kaspi_code","sku_name","deal_type",
  "cost_kzt","product_cost_kzt","planned_date","published_at","published_date",
  "video_url","reach","status","notes","created_at","updated_at",
];

// Ручной SKU живого товара в Kaspi, заданный менеджером во фронтенде для конкретного
// ШК (см. /api/product-sku ниже) — когда ШК из 1С устарел/битый, а авто-подбор по
// названию не справился или менеджер уже и так знает правильный код. Отдельной
// колонки под него в Supabase нет (чтобы не просить директора гонять ALTER TABLE
// ещё раз) — при синхронизации он просто ПОДМЕНЯЕТ собой kaspi_code: в Supabase и
// в attribution.js уходит уже правильный живой код, ШК из 1С в самом barter-box
// (state.influencerDeals / state.microInfluencerDeals) при этом не трогается.
function skuOverrideFor(barcode){
  const bc = (barcode||"").toString().trim();
  if(!bc) return null;
  const rec = (state.productSkuOverrides||[]).find(x=>x.barcode===bc);
  return rec && rec.sku ? rec.sku : null;
}

// 23.12.2026: строка в базе перезаписывается только если хоть одно поле реально изменилось
// (без created_at/updated_at) — иначе ON CONFLICT ничего не пишет на диск.
const PLACEMENT_CMP_COLS = PLACEMENT_COLS.filter(c=>!["source","source_deal_id","created_at","updated_at"].includes(c));
function placementUpdateClause(){
  const updateSet = PLACEMENT_COLS.filter(c=>c!=="source" && c!=="source_deal_id" && c!=="created_at").map(c=>`${c}=EXCLUDED.${c}`).join(",");
  const cur = PLACEMENT_CMP_COLS.map(c=>`influencer_placements.${c}`).join(","), inc = PLACEMENT_CMP_COLS.map(c=>`EXCLUDED.${c}`).join(",");
  return `DO UPDATE SET ${updateSet} WHERE (${cur}) IS DISTINCT FROM (${inc})`;
}
async function upsertOneRow(client, r){
  const values = PLACEMENT_COLS.map(c=> r[c] === undefined ? null : r[c]);
  const placeholders = PLACEMENT_COLS.map((_,i)=>`$${i+1}`).join(",");
  try{
    await client.query(
      `INSERT INTO public.influencer_placements (${PLACEMENT_COLS.join(",")}) VALUES (${placeholders})
       ON CONFLICT (source, source_deal_id) WHERE source_deal_id IS NOT NULL
       ${placementUpdateClause()}`,
      values
    );
    return true;
  }catch(e){
    console.error(`Supabase placements: пропущена строка ${r.source}/${r.source_deal_id}:`, e.message);
    return false;
  }
}

// Сторис (16.10.2026): формат «Сторис» / «Сторис + Reels + TikTok», охват и клики сторис вводятся
// вручную (ссылки у сторис нет, Apify их не считает). Сторис с охватом = вышла, даже без ссылки.
function microHasStories(d){ return /сторис/i.test(String(d.contentFormat||"")) || (safeInt(d.factReachStories)||0) > 0; }
function microDealStatus(d){
  if(d.videoStatus === "опубликовано") return "published";
  if(microHasStories(d) && (safeInt(d.factReachStories)||0) > 0) return "published";
  if(d.paymentStatus === "оплачено") return "paid";
  if(d.productStatus === "товар доставлен" || d.productStatus === "товар заказан") return "product_sent";
  return "planned";
}
function largeDealStatus(d){
  const map = { "Запланирована":"planned", "Опубликована":"published", "Оплачена":"paid", "Закрыта":"published", "Отменена":"cancelled" };
  return map[d.status] || "planned";
}

function buildPlacementRows(){
  const rows = [];
  const now = new Date().toISOString();
  (state.microInfluencerDeals || []).forEach(d=>{
    const hasIg = !!d.instagramAccount, hasTt = !!d.tiktokAccount;
    const storiesOnly = String(d.contentFormat||"").trim() === "Сторис";
    let platform = hasIg && hasTt ? "Instagram Reels + TikTok" : hasIg ? "Instagram Reels" : hasTt ? "TikTok" : "unknown";
    if(storiesOnly) platform = "Instagram Stories";
    else if(String(d.contentFormat||"").trim() === "Reels + Сторис") platform = "Instagram Reels + Stories";
    else if(microHasStories(d)) platform = (platform === "unknown" ? "Instagram" : platform) + " + Stories";
    const followers = (safeInt(d.followers)||0) + (safeInt(d.followersTT)||0) || null;
    const reach = (safeInt(d.factReachReels)||0) + (safeInt(d.factReachTT)||0) + (safeInt(d.factReachStories)||0) || null;
    const extraNote = (hasIg && hasTt && d.tiktokVideoLink) ? ("TikTok: "+d.tiktokVideoLink) : null;
    rows.push({
      source: "barter_box_micro", source_deal_id: String(d.id),
      blogger_handle: safeText(d.instagramAccount) || safeText(d.tiktokAccount) || ("micro_"+d.id),
      platform, followers, tier: "Малый",
      blogger_category: safeText(d.bloggerCategory), city: safeText(d.city),
      manager: safeText(d.responsible), kaspi_code: skuOverrideFor(d.barcode) || safeText(d.barcode),
      sku_name: safeText(d.product), deal_type: "mixed",
      cost_kzt: safeInt(d.cost) || 0, product_cost_kzt: safeInt(d.productCost) || 0,
      planned_date: safeDate(d.plannedDate),
      published_at: safeDate(d.publishDate), published_date: safeDate(d.publishDate),
      video_url: safeText(d.reelsLink) || safeText(d.tiktokVideoLink) || safeText(d.storiesLink), reach,
      status: microDealStatus(d),
      notes: [safeText(d.notes), d.paymentStatus ? ("оплата: "+d.paymentStatus) : null, extraNote].filter(Boolean).join(" / ") || null,
      created_at: now, updated_at: now,
    });
  });
  (state.influencerDeals || []).forEach(d=>{
    rows.push({
      source: "barter_box_deals", source_deal_id: String(d.id),
      blogger_handle: safeText(d.blogerLogin) || ("deal_"+d.id), platform: safeText(d.platform) || "unknown",
      followers: null, tier: "Крупный", blogger_category: safeText(d.bloggerCategory), city: null,
      manager: safeText(d.responsible), kaspi_code: skuOverrideFor(d.barcode) || safeText(d.barcode),
      sku_name: safeText(d.product), deal_type: "paid",
      cost_kzt: safeInt(d.cost) || 0, product_cost_kzt: 0,
      planned_date: safeDate(d.plannedDate),
      published_at: safeDate(d.publishedDate), published_date: safeDate(d.publishedDate),
      video_url: safeText(d.reelsLink), reach: safeInt(d.reach), status: largeDealStatus(d),
      notes: safeText(d.notes), created_at: now, updated_at: now,
    });
  });
  return rows;
}

// 22.12.2026 (оптимизация нагрузки на Supabase KZ). Раньше каждые 3 минуты в influencer_placements
// переписывались ВСЕ строки (~3,5 тыс. отдельных INSERT … ON CONFLICT, у каждой updated_at = now()).
// Теперь: отпечаток каждой строки (без created_at/updated_at) хранится в памяти, в базу уходят только
// новые и изменённые строки — пачками по 500 одним запросом; если пачка не прошла, она повторяется
// построчно, как раньше (битая строка не мешает остальным). Удаление пропавших сделок — только когда
// список id изменился. После перезапуска сервера первый проход отправляет всё (отпечатков ещё нет).
const placementHash = new Map(); // "source|id" → sha1
let placementIdsSig = "";
const PLACEMENT_BATCH = 500; // 500 строк × 23 колонки = 11 500 параметров (предел Postgres — 65 535)
function placementKey(r){ return r.source + "|" + r.source_deal_id; }
function placementFingerprint(r){
  const o = {}; PLACEMENT_COLS.forEach(c=>{ if(c!=="created_at" && c!=="updated_at") o[c] = r[c] === undefined ? null : r[c]; });
  return crypto.createHash("sha1").update(JSON.stringify(o)).digest("hex");
}
async function upsertBatch(client, batch){
  const values = []; const tuples = batch.map((r, i)=> "(" + PLACEMENT_COLS.map((c, j)=>{ values.push(r[c] === undefined ? null : r[c]); return `$${i*PLACEMENT_COLS.length + j + 1}`; }).join(",") + ")");
  await client.query(
    `INSERT INTO public.influencer_placements (${PLACEMENT_COLS.join(",")}) VALUES ${tuples.join(",")}
     ON CONFLICT (source, source_deal_id) WHERE source_deal_id IS NOT NULL
     ${placementUpdateClause()}`, values);
}
async function syncPlacementsToSupabase(){
  if(placementsSyncing) return;
  placementsSyncing = true;
  let client;
  try{
    const rows = buildPlacementRows();
    const changed = []; const newHash = new Map();
    for(const r of rows){ const k = placementKey(r), h = placementFingerprint(r); newHash.set(k, h); if(placementHash.get(k) !== h) changed.push(r); }
    const microIds = rows.filter(r=>r.source==="barter_box_micro").map(r=>r.source_deal_id);
    const largeIds = rows.filter(r=>r.source==="barter_box_deals").map(r=>r.source_deal_id);
    const sig = crypto.createHash("sha1").update(microIds.join(",") + "#" + largeIds.join(",")).digest("hex");
    if(!changed.length && sig === placementIdsSig) return; // ничего не поменялось — в базу не ходим
    client = await pgPool.connect();
    let sent = 0;
    for(let i = 0; i < changed.length; i += PLACEMENT_BATCH){
      const batch = changed.slice(i, i + PLACEMENT_BATCH);
      try{ await upsertBatch(client, batch); batch.forEach(r=> placementHash.set(placementKey(r), newHash.get(placementKey(r)))); sent += batch.length; }
      catch(e){
        console.error("Supabase placements: пачка не прошла, повторяю построчно:", e.message);
        for(const r of batch){ if(await upsertOneRow(client, r)){ placementHash.set(placementKey(r), newHash.get(placementKey(r))); sent++; } }
      }
    }
    if(sig !== placementIdsSig){
      await client.query(
        `DELETE FROM public.influencer_placements WHERE source='barter_box_micro' AND NOT (source_deal_id = ANY($1::text[]))`,
        [microIds.length ? microIds : ["__none__"]]
      );
      await client.query(
        `DELETE FROM public.influencer_placements WHERE source='barter_box_deals' AND NOT (source_deal_id = ANY($1::text[]))`,
        [largeIds.length ? largeIds : ["__none__"]]
      );
      placementIdsSig = sig;
      for(const k of [...placementHash.keys()]) if(!newHash.has(k)) placementHash.delete(k);
    }
    console.log(`Supabase placements sync OK: изменено ${sent} из ${rows.length}`);
  }catch(e){
    console.error("Supabase placements sync error:", e.message);
  }finally{
    if(client) client.release();
    placementsSyncing = false;
  }
}

/* =========================================================================
   2. Express app
   ========================================================================= */
const app = express();
app.use(audit.middleware); // чтобы журнал знал, чей это запрос
// 12mb — интерфейс это один большой index.html (~700 КБ), плюс запас на будущее.
app.use(express.json({limit: "12mb"}));

/* ---------- Горячее обновление интерфейса (без GitHub) ----------
   Раньше любая правка интерфейса означала ручную заливку index.html на GitHub и ожидание
   пересборки на Render. Теперь новую версию можно положить прямо через API: она сохраняется
   на постоянный диск рядом с данными и отдаётся вместо той, что лежит в образе контейнера.
   Файл из образа никуда не девается и остаётся запасным вариантом: если новая версия окажется
   сломанной, достаточно вызвать DELETE /api/app-version — и вернётся та, что пришла с деплоем.
   При следующем полноценном деплое с GitHub накат с диска НЕ сбрасывается автоматически:
   иначе свежий интерфейс молча откатился бы на старый. Сбрасывать — только вручную. */
const APP_HTML_PATH = path.join(DATA_DIR, "index.html");
const BUNDLED_HTML_PATH = path.join(__dirname, "public", "index.html");
function activeIndexPath(){
  try{ if(fs.existsSync(APP_HTML_PATH)) return APP_HTML_PATH; }catch(e){}
  return BUNDLED_HTML_PATH;
}
// Перехватываем index.html ДО express.static, иначе статика отдаст версию из образа.
// no-cache (29.10.2026): браузер каждый раз сверяется с сервером (по ETag — быстро), иначе часть людей
// после деплоя днями сидела на старой версии страницы (например, без колонки «ТЗ»).
// 08.12.2026 (Нина): вход по секретной ссылке. Без неё по адресу сайта — пустое «Not found».
// Ссылку /g/<секрет> раздаёт Нина (вкладка «Учётки»); браузер получает метку-cookie на 400 дней.
// Пока «закрыто» не включено, метку автоматически получает каждый, кто уже вошёл (POST /api/gate/claim).
function gateCfg(){ if(!state.loginGate || !state.loginGate.secret){ state.loginGate = Object.assign({ enforced:false, claims:{} }, state.loginGate||{}, { secret: crypto.randomBytes(9).toString("hex"), createdAt: new Date().toISOString() }); persist(); } return state.loginGate; }
const gateMark = ()=> crypto.createHmac("sha256", "bb-gate|" + gateCfg().secret).update("ok").digest("hex").slice(0, 32);
function gateOk(req){ const c = String(req.headers.cookie||""); const m = /(?:^|;\s*)bbg=([a-f0-9]{32})/.exec(c); return !!(m && m[1] === gateMark()); }
const gateClosed = (req)=> !!(gateCfg().enforced) && !gateOk(req);
function gateSetCookie(res){ res.append("Set-Cookie", `bbg=${gateMark()}; Max-Age=${400*86400}; Path=/; HttpOnly; Secure; SameSite=Lax`); }
const notFound = (res)=> res.status(404).type("text/plain").send("Not found");
app.get("/g/:secret", (req,res)=>{
  const g = gateCfg(); if(String(req.params.secret) !== g.secret) return notFound(res);
  gateSetCookie(res); const q = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""; res.redirect(302, "/" + q);
});
app.use(["/api/auth/login", "/api/auth/driver-login", "/api/auth/invite", "/api/auth/invite-info"], (req,res,next)=> gateClosed(req) ? notFound(res) : next());
app.get(["/", "/index.html"], (req,res)=>{ if(gateClosed(req)) return notFound(res); res.set("Cache-Control", "no-cache"); res.sendFile(activeIndexPath()); });

// 08.12.2026 (Нина): сайт не индексируется поисковиками
app.get("/robots.txt", (req,res)=>{ res.type("text/plain").send("User-agent: *\nDisallow: /\n"); });
app.use((req,res,next)=>{ res.set("X-Robots-Tag", "noindex, nofollow"); next(); });
app.use("/uploads", express.static(UPLOADS_DIR, {maxAge: "30d"}));
app.use(express.static(path.join(__dirname, "public")));

const upload = multer({
  storage: multer.diskStorage({
    destination: (req,file,cb)=> cb(null, UPLOADS_DIR),
    filename: (req,file,cb)=>{
      const ext = path.extname(file.originalname) || ".jpg";
      cb(null, `order-${req.params.id}-${Date.now()}-${Math.round(Math.random()*1e6)}${ext}`);
    },
  }),
  limits: {fileSize: 25*1024*1024},
});
// Фото доставки: ошибку загрузки (слишком большой файл и т.п.) отдаём понятным текстом, а не HTML-страницей 500.
function uploadPhoto(req, res, next){
  upload.single("photo")(req, res, (err)=>{
    if(!err) return next();
    const msg = err.code === "LIMIT_FILE_SIZE" ? "Фото больше 25 МБ — сделайте фото ещё раз или отправьте скриншот" : "Не удалось загрузить фото: " + err.message;
    res.status(400).json({error: msg});
  });
}

// ---------- Read-only API-ключ для внешних ассистентов ----------
// Ключ задаётся переменной окружения READONLY_API_KEY (минимум 24 символа). Он НЕ даёт
// сессию и не подходит к requireAuth: работает только на одном GET-маршруте ниже, который
// отдаёт сделки и публикации по белому списку полей — без телефонов, ИИН, адресов и фото.
const READONLY_API_KEY = process.env.READONLY_API_KEY || "bbro_aaeceac9fe013c32f47b4b08197e36ca8c89d106016403fbee6e29334bb1559c";
// Второй ключ — для ботов (Grok и т.п., 20.10.2026): READONLY_BOT_KEY в Render. Тот же адрес, те же данные,
// но БЕЗ раздела all (там телефоны, адреса, имена водителей). Меняется/отключается отдельно от основного.
const READONLY_BOT_KEY = String(process.env.READONLY_BOT_KEY || "");
function requireReadonlyKey(req, res, next){
  const given = getToken(req) || String(req.headers["x-api-key"] || "");
  const same = (k) => { const a = Buffer.from(given), b = Buffer.from(k); return k.length >= 24 && a.length === b.length && require("crypto").timingSafeEqual(a, b); };
  if(same(READONLY_API_KEY)){ req.readonlyScope = "full"; return next(); }
  if(same(READONLY_BOT_KEY)){ req.readonlyScope = "bot"; return next(); }
  // Боты, которые умеют только открывать ссылку (без заголовков) — ключ бота можно передать в адресе:
  // /api/readonly/deals?key=<READONLY_BOT_KEY> (27.10.2026). Полный ключ разработчиков — только в заголовке.
  if(req.query && req.query.key){
    const q = String(req.query.key), b = Buffer.from(READONLY_BOT_KEY), a = Buffer.from(q);
    if(READONLY_BOT_KEY.length >= 24 && a.length === b.length && require("crypto").timingSafeEqual(a, b)){ req.readonlyScope = "bot"; return next(); }
  }
  if(READONLY_API_KEY.length < 24 && READONLY_BOT_KEY.length < 24) return res.status(503).json({error:"read-only ключ не настроен на сервере"});
  return res.status(401).json({error: READONLY_BOT_KEY.length < 24 ? "неверный ключ (на сервере не задан READONLY_BOT_KEY — ключ бота не работает)" : "неверный ключ"});
}
function pickFields(o, keys){ const r = {}; keys.forEach(k=>{ if(o[k] !== undefined) r[k] = o[k]; }); return r; }
const RO_LARGE_FIELDS = ["id","blogerLogin","platform","product","barcode","responsible","bloggerCategory","status","plannedDate","publishedDate","plannedReach","reach","plannedClicks","clicks","plannedCost","cost","plannedContribution","autoContributionKzt","autoContributionStatus","likes","comments","saves"];
const RO_MICRO_FIELDS = ["id","responsible","blogerName","instagramAccount","tiktokAccount","followers","product","productCategory","barcode","bloggerCategory","plannedDate","publishDate","videoStatus","paymentStatus","cost","productCost","reelsLink","tiktokVideoLink","factReachReels","factReachTT","contentFormat","factReachStories","storiesClicks","storiesLink","autoContributionKzt","autoContributionStatus","problemReason","problemReason2","problemStatus","problemNote","tz","tzGroup","coopType"];
const RO_DROP_KEYS = new Set(["iin"]);
const RO_KEEP_DIGITS_KEYS = new Set(["phone","barcode","kaspiCode","kaspi_code","sku","code","autoContributionNote"]);
function readonlyScrub(v, key){
  if(Array.isArray(v)) return v.map(x=>readonlyScrub(x, key));
  if(v && typeof v === "object"){
    const o = {};
    for(const k of Object.keys(v)){ if(!RO_DROP_KEYS.has(k)) o[k] = readonlyScrub(v[k], k); }
    return o;
  }
  if(typeof v === "string" && !RO_KEEP_DIGITS_KEYS.has(key)) return v.replace(/\d(?:[\s-]?\d){11,}/g, "[скрыто]");
  return v;
}
function readonlyFullState(){
  const out = {};
  for(const k of Object.keys(state)){
    if(k === "seeds") continue;
    out[k] = readonlyScrub(state[k], k);
  }
  return out;
}
app.get("/api/readonly/deals", requireReadonlyKey, (req,res)=>{
  const orderById = new Map(state.orders.map(o=>[o.id, o]));
  const campById = new Map(state.campaigns.map(c=>[c.id, c]));
  const publications = state.publications.map(p=>{
    const o = orderById.get(p.orderId) || {};
    const c = campById.get(o.campaignId) || {};
    return Object.assign(pickFields(p, ["id","platform","link","publishedAt","tier","promoCode","paidAmount","measurements"]), {blogger: o.blogger || "", campaign: c.name || ""});
  });
  // Бартер и доставки (19.10.2026) — то же, что видит «Менеджер / логист» на дашборде, но без
  // персональных данных: нет телефонов, адресов, фото, комментариев водителя, имён/телефонов водителей.
  const ORDER_STATUS_LABEL = {created:"Создана", assigned:"Назначена водителю", accepted:"Принята водителем", in_route:"В маршруте",
    delivered:"Доставлено", no_answer:"Не дозвонился", addr_bad:"Адрес неактуален", absent:"Получатель отсутствует",
    reschedule:"Перенос доставки", returned:"Возврат в офис", cancelled:"Отменена"};
  const PROBLEM = new Set(["no_answer","addr_bad","absent","reschedule","returned"]);
  const pubOrderIds = new Set(state.publications.map(p=>p.orderId));
  const orders = state.orders.map(o=>({
    id: o.id, campaignId: o.campaignId || null, campaign: (campById.get(o.campaignId)||{}).name || "",
    blogger: o.blogger || "", city: o.city || "", box: o.box || "", followers: o.followers || 0,
    status: o.status, statusLabel: ORDER_STATUS_LABEL[o.status] || o.status, needsAttention: PROBLEM.has(o.status),
    closureType: o.closureType || null, logisticsCost: o.logisticsCost || 0,
    assignedAt: o.assignedAt || null, deliveredAt: o.deliveredAt || null,
    driverCode: o.driverCode || null, hasPhoto: !!o.photo, closedWithoutPhoto: !!o.closedWithoutPhoto, published: pubOrderIds.has(o.id),
  }));
  const campaigns = state.campaigns.map(c=>{
    const own = state.orders.filter(o=>o.campaignId===c.id);
    const boxesCost = (c.costPerBox||0) * own.length;
    const logisticsCost = own.reduce((a,o)=>a+(o.logisticsCost||0), 0);
    return {
      id: c.id, name: c.name, city: c.city, period: c.period, responsible: c.responsible, boxType: c.boxType,
      plannedCount: c.plannedCount || 0, stage: c.stage, budget: c.budget || 0, costPerBox: c.costPerBox || 0,
      ordersCount: own.length, deliveredCount: own.filter(o=>o.status==="delivered").length,
      boxesCost, logisticsCost, totalExpense: boxesCost + logisticsCost,
    };
  });
  const returns = (state.returns||[]).map(r=>({id:r.id, campaignId:r.campaignId||null, campaign:(campById.get(r.campaignId)||{}).name||"", item:r.item||"", qty:r.qty||0, status:r.status||""}));
  const drivers = (state.drivers||[]).map(d=>({code:d.code, city:d.city||"", type:d.type||"", active:d.active!==false,
    orders: state.orders.filter(o=>o.driverCode===d.code).length,
    delivered: state.orders.filter(o=>o.driverCode===d.code && o.status==="delivered").length,
    needsAttention: state.orders.filter(o=>o.driverCode===d.code && PROBLEM.has(o.status)).length}));
  const sum = (arr, k) => arr.reduce((a,x)=>a+(x[k]||0), 0);
  res.json({
    generatedAt: new Date().toISOString(),
    largeDeals: state.influencerDeals.map(d=>pickFields(d, RO_LARGE_FIELDS)),
    microDeals: state.microInfluencerDeals.map(d=>pickFields(d, RO_MICRO_FIELDS)),
    publications,
    barter: {
      summary: {
        totalDeliveries: orders.length,
        delivered: orders.filter(o=>o.status==="delivered").length,
        needsAttention: orders.filter(o=>o.needsAttention).length,
        unassigned: orders.filter(o=>!o.driverCode).length,
        deliveredWithoutPhoto: state.orders.filter(o=>o.status==="delivered" && !o.photo && !o.closedWithoutPhoto).length,
        totalExpense: sum(campaigns, "totalExpense"), logisticsCost: sum(campaigns, "logisticsCost"), boxesCost: sum(campaigns, "boxesCost"),
      },
      campaigns, orders, returns, drivers,
    },
    // ВСЕ данные сайта по вкладкам (19.10.2026, по просьбе: «всё, чтобы было») — полная копия базы
    // как есть: доставки с телефонами и адресами, водители, проекты, остатки, публикации с замерами,
    // крупные/микро интеграции, продажи по дням, планы, события товаров. Убрано только: ИИН (поле iin)
    // и в любом тексте — номера из 12+ цифр подряд (ИИН, номера карт в комментариях) → «[скрыто]».
    // Фото доставки — путь /uploads/… на этом же сервере.
    all: req.readonlyScope === "full" ? readonlyFullState() : undefined,
  });
});

// ---------- Коннектор для Claude (MCP), 23.10.2026 — см. mcp.js ----------
// Адрес: https://<сайт>/mcp/<MCP_KEY>. Только чтение: данные Barter Box + SELECT-запросы к Supabase.
require("./mcp.js")(app, { getState: ()=> state, pgPool, readonlyScrub });
// ИИ-координатор блогеров через WhatsApp/Wazzup (30.10.2026, тест на одном менеджере) — см. coordinator.js.
// Выключен, пока в Render не задан COORD_MODE=dry (проверка без отправки) или on.
require("./coordinator.js")(app, { getState: ()=> state, persist: ()=> persist(), requireAuth });
// Mobile logistics pilot: disabled unless FLOW_LOGISTICS_ENABLED=1.
const automationFlow = require("./automation-flow.js");
automationFlow.mount(app, {getState:()=>state, persist:()=>persist(), requireAuth});
require("./lifecycle").mount(app,{getState:()=>state,persist:()=>persist(),requireAuth});
require("./blogery-client").createClient({getState:()=>state,persist:()=>persist()}).mount(app,requireAuth);
require("./crm-link").mount(app,{getState:()=>state,persist:()=>persist(),requireAuth});
require("./crm-bloggers").mount(app,{getState:()=>state,requireAuth,kostPool:pgPool,persist:()=>persist(),dataDir:DATA_DIR});
require("./pub-check").mount(app,{getState:()=>state,requireAuth,persist:()=>persist()}); // 23.11.2026: в 23:55 сам ищет вышедшие ролики
require("./delivery-requests").mount(app,{getState:()=>state,requireAuth,persist});
require("./finance-client").createFinanceClient({getState:()=>state,persist:()=>persist()}).mount(app,requireAuth);
require("./contracts").createContracts({getState:()=>state,dataDir:DATA_DIR,persist:()=>persist()}).mount(app,requireAuth);

// ---------- state & health ----------
// /api/state отдаёт ВСЮ базу (заказы, телефоны, адреса, выручку, ROMI) — без
// requireAuth это было бы публично доступно кому угодно по прямой ссылке.
// 27.11.2026 (Нина): тимлид (Сая, Анеля) видит интеграции микро/средние только своей команды и свои —
// отсюда же дашборд, сводный отчёт, рабочий стол и планер. Остальные — всю базу, как раньше.
function bbScopeNames(req){ const n = req.session && req.session.name; const sc = accountsMod.scopeOf(n); return sc === undefined ? (n ? [n] : null) : sc; }
app.locals.bbScopeNames = bbScopeNames;
app.locals.bbScope = (req)=>{ const sc = accountsMod.scopeOf(req.session && req.session.name); if(!sc) return ()=> true; const set = new Set(sc); return (d)=> set.has(String((d && d.responsible) || "").trim()); };
app.get("/api/state", requireAuth, (req,res)=>{
  const n = req.session && req.session.name;
  if(accountsMod.largeOwn(n)){ // Алтынай, Айгерим: в крупных — только свои
    const own = d=> String(d.responsible || "").trim() === n;
    // 30.11.2026: Алтынай — только крупные и планер со своими; микро/средние других ей не отдаём.
    return res.json({...state, influencerDeals: (state.influencerDeals || []).filter(own), ...(n === "Алтынай" ? {microInfluencerDeals: (state.microInfluencerDeals || []).filter(own)} : {})});
  }
  if(req.session && req.session.role === "marketer" && accountsMod.lvlOf(n) === "lead" && !accountsMod.dashAll(n)){
    const set = new Set(accountsMod.scopeOf(n));
    return res.json({...state, microInfluencerDeals: (state.microInfluencerDeals || []).filter(d=> { const r = String(d.responsible || "").trim(); return !r || set.has(r); })});
  }
  res.json(state);
});
// health-check нарочно без авторизации — по нему Render проверяет, что сервис жив,
// и данных внутри него нет (только счётчик заказов и время).
app.get("/api/health", (req,res)=> res.json({ok:true, orders: state.orders.length, time:new Date().toISOString()}));

// ---------- авторизация (менеджер/логист, маркетолог) ----------
const DUAL_ROLE_NAMES = new Set(["Ольга"]);
app.post("/api/auth/login", (req,res)=>{
  const {role, login, password} = req.body || {};
  const actor = normName(req.body && req.body.actor);
  const cfg = AUTH[role];
  if(!cfg) return res.status(400).json({error:"Неизвестная роль"});
  const ip = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
  if(loginBlocked(ip)) return res.status(429).json({error:"Слишком много неверных попыток — подождите 15 минут"});
  // Личные учётки Нины и Саи — проверяем первыми, для любой из двух ролей.
  const personal = PERSONAL_USERS.find(u=> u.login && u.password && u.login===login && u.password===password);
  if(personal){
    loginFails.delete(ip);
    const token = signSession({role, name: personal.name, canExport: true, lvl: accountsMod.lvlOf(personal.name), team: accountsMod.teamOf(personal.name)});
    return res.json({ok:true, token, name: personal.name, canExport: true});
  }
  // Личные учётки сотрудников (пароль задан по ссылке-приглашению) — вход всегда как маркетолог
  const acc = ACCOUNTS && login && password ? ACCOUNTS.verify(login, password) : null;
  if(acc){
    loginFails.delete(ip);
    // 09.12.2026 (Нина): у Ольги один личный логин на обе роли — в окне «Менеджер / логист» входит логистом.
    if(role === "manager" && DUAL_ROLE_NAMES.has(acc.name)){
      const token = signSession({role:"manager", name: acc.name, canExport: EXPORT_NAMES.has(acc.name), lvl: acc.lvl, team: accountsMod.teamOf(acc.name)});
      return res.json({ok:true, token, role:"manager", name: acc.name, canExport: EXPORT_NAMES.has(acc.name)});
    }
    const token = signSession({role:"marketer", name: acc.name, canExport: EXPORT_NAMES.has(acc.name), lvl: acc.lvl, team: accountsMod.teamOf(acc.name)});
    return res.json({ok:true, token, role:"marketer", name: acc.name, canExport: EXPORT_NAMES.has(acc.name)});
  }
  // 04.12.2026 (Нина): в окне «Менеджер / логист» снова общий логин/пароль для всех — любое имя,
  // как было до личных учёток. Ограничение «входи по своему логину» оставлено только для маркетолога.
  const personalNames = new Set(PERSONAL_USERS.filter(u=>u.login && u.password).map(u=>u.name));
  if(role !== "manager"){
    if((ACCOUNTS && actor && ACCOUNTS.hasPassword(actor)) || personalNames.has(actor)){ loginFailed(ip); return res.status(403).json({error: "Неверный логин или пароль. Забыли — попросите Нину сбросить пароль в «Учётках»"}); }
  }
  // Логин маркетолога "только просмотр" (см. MARKETER_VIEWERS) — отдельные учётки, которые
  // проверяем ДО основного логина/пароля роли, чтобы не требовать заодно настройки основного.
  if(role === "marketer"){
    const viewer = MARKETER_VIEWERS.find(v=> v.login && v.password && v.login===login && v.password===password);
    if(viewer){
      loginFails.delete(ip);
      const token = signSession({role, readOnly:true, name: viewer.name});
      return res.json({ok:true, token, readOnly:true, name: viewer.name, canExport: false});
    }
    const user = MARKETER_USERS.find(v=> v.login && v.password && v.login===login && v.password===password);
    if(user){
      loginFails.delete(ip);
      const token = signSession({role, name: user.name});
      return res.json({ok:true, token, name: user.name, canExport: EXPORT_NAMES.has(user.name)});
    }
  }
  // 27.11.2026 (Нина): общий вход маркетолога отключён — у всех личные логины.
  if(role === "marketer" && login === cfg.login){ loginFailed(ip); return res.status(403).json({error:"Общий вход отключён — войдите по своему логину и паролю (спросите у Нины)"}); }
  if(!cfg.login || !cfg.password){
    return res.status(503).json({error:"Логин для этой роли ещё не настроен на сервере (нужны переменные окружения)"});
  }
  if(login !== cfg.login || password !== cfg.password){
    loginFailed(ip);
    return res.status(401).json({error:"Неверный логин или пароль"});
  }
  loginFails.delete(ip);
  // Нина/Сая без настроенной личной учётки пока входят по-старому (чтобы никого не запереть),
  // но выгрузка им даётся только через личную учётку.
  // 18.12.2026 (Нина): общий логин логиста — без выбора имени, входит как «Логист».
  const name = role === "manager" ? "Логист" : (actor || null);
  const token = signSession({role, name});
  res.json({ok:true, token, name, canExport: false});
});

// Кто я: имя и права из подписанной сессии (браузер берёт их отсюда, а не из своей памяти).
app.get("/api/auth/me", requireAuth, (req,res)=>{
  const s = req.session || {};
  const lvl = s.lvl || accountsMod.lvlOf(s.name) || null;
  res.json({role: s.role, name: s.name || null, readOnly: !!s.readOnly, canExport: !!s.canExport, staff: STAFF_NAMES, lvl, team: lvl==="lead" ? accountsMod.teamOf(s.name) : [], dashAll: accountsMod.dashAll(s.name), share: accountsMod.shareOf ? accountsMod.shareOf(s.name) : []});
});

// ---------- авторизация водителя (по номеру телефона, на который его добавили) ----------
// Раньше вход водителя проверялся только в браузере (сравнение с уже загруженным
// списком водителей) — сервер вообще не знал, кто на самом деле логинится. Теперь
// сверка телефона/кода идёт на сервере, и только после этого выдаётся токен.
app.post("/api/auth/driver-login", (req,res)=>{
  const input = String((req.body && req.body.phone) || "").trim();
  if(!input) return res.status(400).json({error:"Введите номер телефона"});
  const drv = findDriverByPhoneOrCode(input);
  if(!drv) return res.status(404).json({error:"Телефон не найден. Проверьте у диспетчера."});
  if(!drv.active) return res.status(403).json({error:"Этот водитель деактивирован."});
  const token = signSession({role:"driver", driverCode: drv.code});
  res.json({ok:true, token, driverCode: drv.code, name: drv.name});
});

// ---------- Личные учётки: приглашения (делает Нина), задать пароль по ссылке ----------
const accAdmin = (req,res)=>{ if((req.session||{}).name!=="Нина"){ res.status(403).json({error:"Учётками управляет Нина"}); return false; } if(!ACCOUNTS){ res.status(503).json({error:"Учётки недоступны"}); return false; } return true; };
app.post("/api/gate/claim", requireAuth, (req,res)=>{ const g = gateCfg(); gateSetCookie(res); const n = (req.session||{}).name || (req.session||{}).role || "?"; g.claims = g.claims || {}; const was = g.claims[n]; g.claims[n] = new Date().toISOString(); if(!was) persist(); res.json({ok:true}); });
app.get("/api/gate", requireAuth, (req,res)=>{ if((req.session||{}).name!=="Нина") return res.status(403).json({error:"Только Нина"}); const g = gateCfg(); const origin = (req.headers["x-forwarded-proto"]||"https")+"://"+req.headers.host;
  res.json({ link: origin + "/g/" + g.secret, enforced: !!g.enforced, claims: g.claims || {}, createdAt: g.createdAt }); });
app.post("/api/gate", requireAuth, (req,res)=>{ if((req.session||{}).name!=="Нина") return res.status(403).json({error:"Только Нина"}); const g = gateCfg(); const b = req.body||{};
  if(b.rotate){ g.secret = crypto.randomBytes(9).toString("hex"); g.createdAt = new Date().toISOString(); g.claims = {}; }
  if("enforced" in b) g.enforced = !!b.enforced; persist(); if(b.rotate) gateSetCookie(res); res.json({ok:true, enforced: g.enforced}); });
app.get("/api/accounts", requireAuth, async (req,res)=>{ if(!accAdmin(req,res)) return; await ACCOUNTS.ready; res.json(ACCOUNTS.list()); });
app.post("/api/accounts/:login/invite", requireAuth, async (req,res)=>{ if(!accAdmin(req,res)) return;
  try{ await ACCOUNTS.ready; const {token, user} = await ACCOUNTS.invite(req.params.login); const origin = (req.headers["x-forwarded-proto"]||"https")+"://"+req.headers.host;
    res.json({ok:true, name:user.name, login:user.login, link: origin + "/g/" + gateCfg().secret + "?invite=" + token}); }catch(e){ res.status(400).json({error:e.message}); } });
app.post("/api/accounts/:login/password", requireAuth, async (req,res)=>{ if(!accAdmin(req,res)) return;
  try{ await ACCOUNTS.ready; const u = await ACCOUNTS.setPassword(req.params.login, (req.body||{}).password); res.json({ok:true, name:u.name, login:u.login}); }catch(e){ res.status(400).json({error:e.message}); } });
app.post("/api/accounts/:login/disable", requireAuth, async (req,res)=>{ if(!accAdmin(req,res)) return;
  try{ await ACCOUNTS.ready; await ACCOUNTS.setDisabled(req.params.login, !!(req.body||{}).disabled); res.json({ok:true}); }catch(e){ res.status(400).json({error:e.message}); } });
app.get("/api/auth/invite-info", async (req,res)=>{ if(!ACCOUNTS) return res.status(503).json({error:"Учётки недоступны"}); await ACCOUNTS.ready;
  const u = ACCOUNTS.inviteUser(String(req.query.t||"")); if(!u) return res.status(404).json({error:"Ссылка недействительна или устарела — попросите Нину сделать новую"}); res.json({name:u.name, login:u.login}); });
app.post("/api/auth/invite", async (req,res)=>{
  const ip = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
  if(loginBlocked(ip)) return res.status(429).json({error:"Слишком много попыток — подождите 15 минут"});
  if(!ACCOUNTS) return res.status(503).json({error:"Учётки недоступны"});
  try{ await ACCOUNTS.ready; const u = await ACCOUNTS.accept(String((req.body||{}).token||""), String((req.body||{}).password||""));
    const token = signSession({role:"marketer", name:u.name, canExport: EXPORT_NAMES.has(u.name), lvl:u.lvl, team: accountsMod.teamOf(u.name)});
    res.json({ok:true, token, role:"marketer", name:u.name, login:u.login, canExport: EXPORT_NAMES.has(u.name)}); }
  catch(e){ loginFailed(ip); res.status(400).json({error:e.message}); } });

app.post("/api/auth/logout", (req,res)=>{
  const token = getToken(req);
  if(token) revokeToken(token);
  res.json({ok:true});
});

// ---------- drivers ----------
app.post("/api/drivers", requireAuth, (req,res)=>{
  const {code, name, phone, city, type} = req.body || {};
  if(!code || !name) return res.status(400).json({error:"code и name обязательны"});
  const upCode = String(code).trim().toUpperCase();
  if(state.drivers.some(d=>d.code===upCode)) return res.status(409).json({error:"Такой код уже есть"});
  const driver = {code:upCode, name, phone:phone||"", city:city||"", type:type||"внешний", active:true};
  state.drivers.push(driver);
  persist();
  res.json(driver);
});
app.patch("/api/drivers/:code", requireAuth, (req,res)=>{
  const d = state.drivers.find(d=>d.code===req.params.code);
  if(!d) return res.status(404).json({error:"not found"});
  Object.assign(d, req.body || {});
  persist();
  res.json(d);
});
app.delete("/api/drivers/:code", requireAuth, (req,res)=>{
  state.drivers = state.drivers.filter(d=>d.code!==req.params.code);
  persist();
  res.json({ok:true});
});

// ---------- campaigns ----------
app.post("/api/campaigns", requireAuth, (req,res)=>{
  const b = req.body || {};
  const campaign = {
    id: nextId("campaigns"), name: b.name||"Без названия", city: b.city||"—", period: b.period||"—",
    responsible: b.responsible||"—", boxType: b.boxType||"", plannedCount: b.plannedCount||0,
    stage: b.stage || CAMPAIGN_STAGES[0], budget: b.budget||0, costPerBox: parseInt(b.costPerBox,10)||0,
    // Номер реализации из 1С, по которой списывались товары этого проекта — не выводится
    // в общий отчёт, нужен только чтобы найти проводку списания при сверке с бухгалтерией.
    realizationNumber: b.realizationNumber || "",
  };
  state.campaigns.push(campaign);
  persist();
  res.json(campaign);
});
app.patch("/api/campaigns/:id", requireAuth, (req,res)=>{
  const c = state.campaigns.find(c=>c.id===+req.params.id);
  if(!c) return res.status(404).json({error:"not found"});
  Object.assign(c, req.body || {});
  persist();
  res.json(c);
});
app.delete("/api/campaigns/:id", requireAuth, (req,res)=>{
  const id = +req.params.id;
  state.campaigns = state.campaigns.filter(c=>c.id!==id);
  persist();
  res.json({ok:true});
});

// ---------- orders ----------
app.post("/api/orders", requireAuth, (req,res)=>{
  const b = req.body || {};
  const order = {
    id: nextId("orders"), campaignId: b.campaignId||null, driverCode: b.driverCode||null,
    blogger: b.blogger||"", phone: b.phone||"", city: b.city||"—", address: b.address||"",
    box: b.box||"", comment: b.comment||"", followers: parseInt(b.followers,10)||0,
    logisticsCost: b.logisticsCost!=null ? (parseInt(b.logisticsCost,10)||0) : LOGISTICS_COST_DEFAULT,
    // По умолчанию бартер закрывается реализацией (а не списанием) — так делается почти всегда,
    // менеджер меняет вручную в редких случаях, когда нужно списание.
    status: b.driverCode ? "assigned" : "created", closureType: "sale", photo: null, driverComment: "",
    assignedAt: b.driverCode ? new Date().toLocaleString("ru-RU") : null,
    deliveredAt: null, bitrixSynced: false,
  };
  state.orders.push(order);
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json(order);
});
app.patch("/api/orders/:id", requireAuth, (req,res)=>{
  const o = state.orders.find(o=>o.id===+req.params.id);
  if(!o) return res.status(404).json({error:"not found"});
  Object.assign(o, req.body || {});
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json(o);
});

// ---------- геокодирование (для построения маршрутов) ----------
// Бесплатный сервис OpenStreetMap Nominatim — без API-ключа, но с жёстким лимитом
// 1 запрос/сек на весь сервис (по их usage policy), поэтому держим здесь глобальную
// метку времени последнего запроса и придерживаем следующий, если он приходит раньше.
let lastGeocodeAt = 0;
app.post("/api/geocode", requireAuth, async (req,res)=>{
  const { address, city } = req.body || {};
  if(!address) return res.status(400).json({error:"address обязателен"});
  const q = encodeURIComponent([address, city, "Казахстан"].filter(Boolean).join(", "));
  const wait = Math.max(0, 1100 - (Date.now() - lastGeocodeAt));
  if(wait) await new Promise(r=>setTimeout(r, wait));
  lastGeocodeAt = Date.now();
  try{
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=1&q=${q}`, {
      headers: { "User-Agent": "BarterBoxApp/1.0 (barter-box-server.onrender.com)" }
    });
    if(!r.ok) return res.status(502).json({error:"Геосервис вернул ошибку: "+r.status});
    const data = await r.json();
    if(!data || !data.length) return res.status(404).json({error:"Адрес не найден"});
    const item = data[0];
    const a = item.address || {};
    const district = a.suburb || a.city_district || a.district || a.neighbourhood || a.borough || "";
    res.json({ lat: parseFloat(item.lat), lng: parseFloat(item.lon), district });
  }catch(e){
    res.status(502).json({error:"Не удалось обратиться к геосервису: "+e.message});
  }
});
app.delete("/api/orders/:id", requireAuth, (req,res)=>{
  const id = +req.params.id;
  state.orders = state.orders.filter(o=>o.id!==id);
  // без этого публикация (и её замеры охвата/продаж) остаётся "осиротевшей" в базе и
  // продолжает попадать в сводки на дашборде, хотя сам заказ уже удалён.
  state.publications = state.publications.filter(p=>p.orderId!==id);
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json({ok:true});
});

app.post("/api/orders/:id/deliver", requireAuth, uploadPhoto, (req,res)=>{
  const o = state.orders.find(o=>o.id===+req.params.id);
  if(!o) return res.status(404).json({error:"not found"});
  if(!req.file) return res.status(400).json({error:"Фото обязательно для статуса «Доставлено»"});
  o.status = "delivered";
  o.photo = "/uploads/" + req.file.filename;
  o.closedWithoutPhoto = false;
  o.driverComment = (req.body && req.body.comment) || "";
  o.deliveredAt = new Date().toLocaleString("ru-RU");
  o.bitrixSynced = false;
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json(o);
});

app.post("/api/orders/:id/problem", requireAuth, (req,res)=>{
  const o = state.orders.find(o=>o.id===+req.params.id);
  if(!o) return res.status(404).json({error:"not found"});
  const {statusCode, comment} = req.body || {};
  if(!statusCode || !comment) return res.status(400).json({error:"statusCode и comment обязательны"});
  o.status = statusCode;
  o.driverComment = comment;
  o.deliveredAt = new Date().toLocaleString("ru-RU");
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json(o);
});

app.post("/api/orders/:id/sync-bitrix", requireAuth, (req,res)=>{
  const o = state.orders.find(o=>o.id===+req.params.id);
  if(!o) return res.status(404).json({error:"not found"});
  o.bitrixSynced = true;
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json(o);
});

app.post("/api/orders/bulk-assign", requireAuth, (req,res)=>{
  const {ids, driverCode} = req.body || {};
  if(!Array.isArray(ids) || !driverCode) return res.status(400).json({error:"ids[] и driverCode обязательны"});
  const now = new Date().toLocaleString("ru-RU");
  const idSet = new Set(ids.map(Number));
  let count = 0;
  state.orders.forEach(o=>{
    if(idSet.has(o.id)){ o.driverCode = driverCode; o.status = "assigned"; o.assignedAt = now; count++; }
  });
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json({ok:true, count});
});
// Массовое закрытие доставок без фото (20.10.2026): для проектов, где фото от водителя не нужно
// (например, раздали в офисе). Уже доставленные не трогаем; помечаем closedWithoutPhoto, чтобы
// такие доставки не попадали в «Доставлено без фото» как проблема.
app.post("/api/orders/bulk-deliver", requireAuth, (req,res)=>{
  const {ids, closureType} = req.body || {};
  if(!Array.isArray(ids) || !ids.length) return res.status(400).json({error:"ids[] обязателен"});
  const closure = ["sale","writeoff"].includes(closureType) ? closureType : "sale";
  const now = new Date().toLocaleString("ru-RU");
  const idSet = new Set(ids.map(Number));
  let count = 0, skipped = 0;
  state.orders.forEach(o=>{
    if(!idSet.has(o.id)) return;
    if(o.status === "delivered"){ skipped++; return; }
    o.status = "delivered"; o.deliveredAt = now; o.closureType = closure;
    o.closedWithoutPhoto = true; o.bitrixSynced = false;
    count++;
  });
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json({ok:true, count, skipped});
});
// Массовая смена статуса доставок (21.10.2026): любой статус из списка. «Доставлено» без фото —
// как массовое закрытие (closedWithoutPhoto); уход из «Доставлено» — дата доставки и отметка
// «закрыто без фото» снимаются (фото, если было, остаётся), Bitrix — заново «не синхронизировано».
const ORDER_STATUS_KEYS = ["created","assigned","accepted","in_route","delivered","no_answer","addr_bad","absent","reschedule","returned","cancelled"];
app.post("/api/orders/bulk-status", requireAuth, (req,res)=>{
  const {ids, status} = req.body || {};
  if(!Array.isArray(ids) || !ids.length) return res.status(400).json({error:"ids[] обязателен"});
  if(!ORDER_STATUS_KEYS.includes(status)) return res.status(400).json({error:"неизвестный статус"});
  const now = new Date().toLocaleString("ru-RU");
  const idSet = new Set(ids.map(Number));
  let count = 0;
  state.orders.forEach(o=>{
    if(!idSet.has(o.id) || o.status === status) return;
    const wasDelivered = o.status === "delivered";
    o.status = status;
    if(status === "delivered"){
      o.deliveredAt = o.deliveredAt || now;
      if(!o.photo) o.closedWithoutPhoto = true;
      if(!o.closureType) o.closureType = "sale";
      o.bitrixSynced = false;
    } else if(wasDelivered){
      o.deliveredAt = null; o.closedWithoutPhoto = false; o.bitrixSynced = false;
    }
    if(status === "assigned" && !o.assignedAt) o.assignedAt = now;
    count++;
  });
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json({ok:true, count});
});
app.post("/api/orders/bulk-delete", requireAuth, (req,res)=>{
  const {ids} = req.body || {};
  if(!Array.isArray(ids)) return res.status(400).json({error:"ids[] обязателен"});
  const idSet = new Set(ids.map(Number));
  const before = state.orders.length;
  state.orders = state.orders.filter(o=>!idSet.has(o.id));
  // та же причина, что и в одиночном удалении: без каскада публикации выбранных заказов
  // остаются в базе и продолжают попадать в сводки на дашборде.
  state.publications = state.publications.filter(p=>!idSet.has(p.orderId));
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json({ok:true, count: before - state.orders.length});
});

app.post("/api/orders/import", requireAuth, (req,res)=>{
  const {rows, campaignId} = req.body || {};
  if(!Array.isArray(rows)) return res.status(400).json({error:"rows[] обязателен"});
  // Раньше тут всегда молча брался state.campaigns[0] — на проде первый проект в списке
  // ("Лимон вит с"), из-за чего любой импорт списка доставок уезжал не в тот проект.
  // Теперь клиент обязан передать campaignId выбранного проекта; без валидного campaignId
  // импорт отклоняется, чтобы данные не попали в случайный проект.
  const targetCampaign = campaignId!=null ? state.campaigns.find(c=>c.id===+campaignId) : null;
  if(!targetCampaign) return res.status(400).json({error:"Не выбран проект для импорта — укажите campaignId существующего проекта"});
  const driverCodes = new Set(state.drivers.map(d=>d.code));
  let added = 0;
  rows.forEach(r=>{
    const blogger = r["блогер"] || r["blogger"] || "";
    const address = r["адрес"] || r["address"] || "";
    if(!blogger || !address) return;
    const driverCodeRaw = (r["водитель"] || r["driver_code"] || "").toUpperCase();
    const validDriver = driverCodes.has(driverCodeRaw) ? driverCodeRaw : null;
    const followers = parseInt(r["подписчики"] || r["followers"], 10) || 0;
    state.orders.push({
      id: nextId("orders"), campaignId: targetCampaign.id,
      driverCode: validDriver, blogger, phone: r["телефон"] || r["phone"] || "",
      city: r["город"] || r["city"] || "—", address, box: r["бокс"] || r["box"] || "",
      followers, logisticsCost: LOGISTICS_COST_DEFAULT,
      comment: "", status: validDriver ? "assigned" : "created", closureType: "sale", photo: null,
      driverComment: "", assignedAt: validDriver ? new Date().toLocaleString("ru-RU") : null,
      deliveredAt: null, bitrixSynced: false,
    });
    added++;
  });
  if(process.env.FLOW_LOGISTICS_ENABLED === "1") state.orders.forEach(o=>automationFlow.syncOrderLinks(state,o));
  persist();
  res.json({added});
});

// ---------- returns ----------
app.post("/api/returns", requireAuth, (req,res)=>{
  const b = req.body || {};
  const r = {id: nextId("returns"), campaignId: b.campaignId||null, item: b.item||"", qty: b.qty||1, status: b.status||RETURN_STATUSES[0]};
  state.returns.push(r);
  persist();
  res.json(r);
});
app.patch("/api/returns/:id", requireAuth, (req,res)=>{
  const r = state.returns.find(r=>r.id===+req.params.id);
  if(!r) return res.status(404).json({error:"not found"});
  Object.assign(r, req.body || {});
  persist();
  res.json(r);
});
app.delete("/api/returns/:id", requireAuth, (req,res)=>{
  const id = +req.params.id;
  state.returns = state.returns.filter(r=>r.id!==id);
  persist();
  res.json({ok:true});
});

// ---------- publications & measurements ----------
app.post("/api/publications", requireAuth, (req,res)=>{
  const b = req.body || {};
  if(state.publications.some(p=>p.orderId===b.orderId)) return res.status(409).json({error:"У этой доставки уже есть публикация"});
  const pub = {
    id: nextId("publications"), orderId: b.orderId, platform: b.platform||PLATFORMS[0],
    link: b.link||"", publishedAt: b.publishedAt||"", tier: b.tier||BLOGGER_TIERS[0],
    promoCode: b.promoCode||"", paidAmount: parseInt(b.paidAmount,10)||0, measurements: [],
  };
  state.publications.push(pub);
  persist();
  res.json(pub);
});
// Частичное обновление публикации — используется инлайн-редактированием в "Сводном отчёте"
// (платформа/ссылка/сумма оплаты за интеграцию), см. inlineEditSpan/wireInlineEdit на клиенте.
app.patch("/api/publications/:id", requireAuth, (req,res)=>{
  const pub = state.publications.find(p=>p.id===+req.params.id);
  if(!pub) return res.status(404).json({error:"publication not found"});
  const b = req.body || {};
  if(b.platform!==undefined) pub.platform = b.platform;
  if(b.link!==undefined) pub.link = b.link;
  if(b.publishedAt!==undefined) pub.publishedAt = b.publishedAt;
  if(b.paidAmount!==undefined) pub.paidAmount = parseInt(b.paidAmount,10)||0;
  persist();
  res.json(pub);
});
app.delete("/api/publications/:id", requireAuth, (req,res)=>{
  const id = +req.params.id;
  state.publications = state.publications.filter(p=>p.id!==id);
  persist();
  res.json({ok:true});
});
app.post("/api/publications/:id/measurements", requireAuth, (req,res)=>{
  const pub = state.publications.find(p=>p.id===+req.params.id);
  if(!pub) return res.status(404).json({error:"publication not found"});
  const b = req.body || {};
  const measurement = {
    id: nextMeasurementId(), date: b.date||"", views: b.views||0, likes: b.likes||0,
    comments: b.comments||0, saves: b.saves||0, clicks: b.clicks||0, salesCount: b.salesCount||0,
    salesRevenue: b.salesRevenue||0, note: b.note||"",
    // Блогер часто выкладывает один и тот же бокс и в Reels, и в TikTok. Раньше публикация была
    // привязана к одной платформе и вторые цифры было некуда занести. Теперь платформа живёт
    // на самом замере: по каждой ведём свою историю, а охват публикации — сумма последних
    // замеров по всем платформам. У старых замеров поля нет — они считаются платформой публикации.
    platform: b.platform || pub.platform || "",
    link: b.link || "",
  };
  pub.measurements.push(measurement);
  persist();
  res.json(pub);
});
// Частичное обновление ПОСЛЕДНЕГО замера публикации (или создание первого, если замеров ещё не
// было) — для инлайн-редактирования одного числового поля (Охват/Клики/Продажи/Выручка) прямо в
// "Сводном отчёте". В отличие от POST выше (который всегда добавляет новую строку в историю
// замеров), этот эндпоинт правит last-запись на месте, чтобы клик по одному значению не плодил
// дубли в истории замеров.
app.patch("/api/publications/:id/measurements/latest", requireAuth, (req,res)=>{
  const pub = state.publications.find(p=>p.id===+req.params.id);
  if(!pub) return res.status(404).json({error:"publication not found"});
  const b = req.body || {};
  let m = pub.measurements[pub.measurements.length-1];
  if(!m){
    m = { id: nextMeasurementId(), date: new Date().toISOString().slice(0,10), views:0, likes:0, comments:0, saves:0, clicks:0, salesCount:0, salesRevenue:0, note:"" };
    pub.measurements.push(m);
  }
  ["views","likes","comments","saves","clicks","salesCount","salesRevenue"].forEach(k=>{
    if(b[k]!==undefined) m[k] = parseInt(b[k],10)||0;
  });
  if(b.note!==undefined) m.note = b.note;
  if(b.date!==undefined) m.date = b.date;
  persist();
  res.json(pub);
});

app.post("/api/publications/import", requireAuth, (req,res)=>{
  const {rows} = req.body || {};
  if(!Array.isArray(rows)) return res.status(400).json({error:"rows[] обязателен"});
  let created = 0, measured = 0, skipped = 0;
  rows.forEach(r=>{
    const bloggerRaw = (r["блогер"] || r["blogger"] || "").trim();
    if(!bloggerRaw){ skipped++; return; }
    const order = state.orders.find(o=> o.blogger.toLowerCase() === bloggerRaw.toLowerCase());
    if(!order){ skipped++; return; }

    let pub = state.publications.find(p=>p.orderId===order.id);
    if(!pub){
      pub = {
        id: nextId("publications"), orderId: order.id,
        platform: r["платформа"] || r["platform"] || PLATFORMS[0],
        link: r["ссылка"] || r["link"] || "",
        publishedAt: r["дата_публикации"] || r["published_at"] || new Date().toISOString().slice(0,10),
        tier: r["категория"] || r["tier"] || BLOGGER_TIERS[0],
        promoCode: r["промокод"] || r["promo_code"] || "",
        measurements: [],
      };
      state.publications.push(pub);
      created++;
    }

    const viewsRaw = r["просмотры"] !== undefined ? r["просмотры"] : r["views"];
    if(viewsRaw !== undefined && viewsRaw !== ""){
      pub.measurements.push({
        id: nextMeasurementId(),
        date: r["дата_замера"] || r["measure_date"] || new Date().toISOString().slice(0,10),
        views: parseInt(viewsRaw,10) || 0,
        likes: parseInt(r["лайки"] || r["likes"] || 0, 10) || 0,
        comments: parseInt(r["комментарии"] || r["comments"] || 0, 10) || 0,
        saves: parseInt(r["сохранения"] || r["saves"] || 0, 10) || 0,
        clicks: parseInt(r["клики"] || r["clicks"] || 0, 10) || 0,
        salesCount: parseInt(r["продажи"] || r["sales"] || 0, 10) || 0,
        salesRevenue: parseInt(r["выручка"] || r["revenue"] || 0, 10) || 0,
        note: r["комментарий"] || r["note"] || "",
      });
      measured++;
    }
  });
  persist();
  res.json({created, measured, skipped});
});

// ---------- инфлюенс-интеграции (крупные) ----------
app.post("/api/influencer-deals", requireAuth, (req,res)=>{
  const b = req.body || {};
  if(!b.blogerLogin) return res.status(400).json({error:"blogerLogin обязателен"});
  const meOwn = req.session && accountsMod.largeOwn(req.session.name) ? req.session.name : null;
  if(meOwn) b.responsible = meOwn;
  const deal = {
    id: nextId("influencerDeals"), blogerLogin: b.blogerLogin, platform: b.platform || PLATFORMS[0],
    product: b.product || "", plannedDate: b.plannedDate || "", publishedDate: b.publishedDate || "",
    plannedReach: b.plannedReach || 0, plannedClicks: b.plannedClicks || 0,
    reach: b.reach || 0, clicks: b.clicks || 0, cost: b.cost || 0, plannedCost: b.plannedCost || 0,
    barcode: (b.barcode || "").trim(),
    // Ответственный менеджер — как у микро/средних интеграций. Нужен, чтобы в "Планере блогеров"
    // каждый менеджер мог открыть календарь только по своим блогерам.
    responsible: b.responsible || "",
    // Категория (специализация) блогера — певица/телеведущая/актриса/тик-токер/лайфстайл/бьюти,
    // см. LARGE_BLOGGER_CATEGORIES во фронтенде. Свободный текст, ничем не валидируется — как и
    // bloggerCategory у микро/средних.
    bloggerCategory: b.bloggerCategory || "",
    // План по вкладу в продажи на эту интеграцию: сколько выручки она должна принести.
    // Факт считается моделью из продаж 1С и не редактируется — сравниваем план с ним.
    plannedContribution: parseInt(b.plannedContribution,10) || 0,
    likes: b.likes || 0, comments: b.comments || 0, saves: b.saves || 0,
    lastUpdatedFrom: "", lastUpdatedAt: "",
    // Ссылка на профиль Instagram и на конкретный Reels — те же поля, что у микро/средних
    // (instagramAccount/reelsLink), просто под своими именами здесь: blogerLogin у крупных уже
    // занят под @логин, а не под ссылку.
    instagramLink: normalizeInstagramUrl(b.instagramLink || ""), reelsLink: normalizeLinkUrl(b.reelsLink || ""),
    driveFolderLink: normalizeLinkUrl(b.driveFolderLink || ""),
    status: b.status || DEAL_STATUSES[0], notes: b.notes || "",
    crmBloggerId: String(b.crmBloggerId || ""), // перенос из Blogger CRM (18.11.2026)
    followers: +b.followers || 0, // подписчики (24.11.2026)
    createdAt: new Date().toISOString(), // дата покупки — для бюджета месяца (24.11.2026)
  };
  state.influencerDeals.push(deal);
  persist();
  res.json(deal);
});
app.patch("/api/influencer-deals/:id", requireAuth, (req,res)=>{
  const d = state.influencerDeals.find(d=>d.id===+req.params.id);
  if(!d) return res.status(404).json({error:"not found"});
  const meOwn = req.session && accountsMod.largeOwn(req.session.name) ? req.session.name : null;
  if(meOwn && String(d.responsible || "").trim() !== meOwn) return res.status(403).json({error:"Это не ваша интеграция"});
  const body = Object.assign({}, req.body || {});
  if(meOwn) delete body.responsible;
  if("instagramLink" in body) body.instagramLink = normalizeInstagramUrl(body.instagramLink);
  if("driveFolderLink" in body) body.driveFolderLink = normalizeLinkUrl(body.driveFolderLink);
  delete body.driveFolderAuto; // автоподбор ведёт только сервер
  delete body.socialViewsAuto; delete body.reachAutoSet; delete body.viewsHistory; // просмотры по ссылке (Apify) и их историю ведёт только сервер
  if("reelsLink" in body) body.reelsLink = normalizeLinkUrl(body.reelsLink);
  Object.assign(d, body);
  persist();
  res.json(d);
});
app.delete("/api/influencer-deals/:id", requireAuth, (req,res)=>{
  const id = +req.params.id;
  const meOwn = req.session && accountsMod.largeOwn(req.session.name) ? req.session.name : null;
  if(meOwn){ const d = state.influencerDeals.find(d=>d.id===id); if(d && String(d.responsible || "").trim() !== meOwn) return res.status(403).json({error:"Это не ваша интеграция"}); }
  state.influencerDeals = state.influencerDeals.filter(d=>d.id!==id);
  persist();
  res.json({ok:true});
});
app.post("/api/influencer-deals/import", requireAuth, (req,res)=>{
  // 24.11.2026: у каждой крупной интеграции есть ID (колонка «id» в экспорте и в таблице). Строка с id обновляет
  // эту интеграцию. Без id — ищем по блогеру + плановой дате (или дате выхода); нашли одну — обновляем, иначе добавляем.
  // При обновлении меняем только те поля, колонки которых есть в файле, — пустые колонки, которых нет, ничего не стирают.
  const {rows} = req.body || {};
  if(!Array.isArray(rows)) return res.status(400).json({error:"rows[] обязателен"});
  let added = 0, updated = 0, byId = 0, byLogin = 0;
  const meOwn = req.session && accountsMod.largeOwn(req.session.name) ? req.session.name : null;
  const pool = meOwn ? state.influencerDeals.filter(d=> String(d.responsible || "").trim() === meOwn) : state.influencerDeals;
  const has = (r, keys)=> keys.find(k=> Object.prototype.hasOwnProperty.call(r, k));
  const int = v=> parseInt(String(v||"").replace(/[\s\u00a0]/g,""), 10) || 0;
  const MAP = [
    ["platform", ["платформа","platform"], v=> v || PLATFORMS[0]],
    ["product", ["продукт","товар","product"], v=> v || ""],
    ["plannedDate", ["план_дата","плановая дата","planned_date"], v=> v || ""],
    ["publishedDate", ["факт_дата","дата выхода","published_date"], v=> v || ""],
    ["plannedReach", ["план_охват","planned_reach"], int], ["plannedClicks", ["план_клики","planned_clicks"], int],
    ["reach", ["охват","reach"], int], ["clicks", ["клики","clicks"], int],
    ["plannedCost", ["план_расход","planned_cost"], int], ["cost", ["расход","cost"], int],
    ["barcode", ["шк","штрихкод","barcode"], v=> String(v||"").trim()],
    ["responsible", ["ответственный","responsible"], v=> v || ""],
    ["bloggerCategory", ["категория","категория блогера","blogger_category"], v=> v || ""],
    ["followers", ["подписчики","followers"], int],
    ["plannedContribution", ["план_вклад","planned_contribution"], int],
    ["instagramLink", ["instagram","ссылка на instagram","instagram_link"], v=> normalizeInstagramUrl(v || "")],
    ["reelsLink", ["ссылка на reels","ссылка_на_reels","reels_link"], v=> normalizeLinkUrl(v || "")],
    ["status", ["статус","status"], v=> v || DEAL_STATUSES[0]],
    ["notes", ["комментарий","notes"], v=> v || ""],
  ];
  const key = v=> String(v||"").trim().toLowerCase().replace(/^@/,"").replace(/^https?:\/\/(www\.)?instagram\.com\//,"").replace(/[\/?].*$/,"");
  rows.forEach(r=>{
    const blogerLogin = String(r["блогер"] || r["blogger"] || r["логин"] || "").trim();
    const rowId = parseInt(r["id"] || r["ID"], 10);
    let existing = rowId ? pool.find(d=>d.id===rowId) : null;
    if(existing) byId++;
    if(!blogerLogin && !existing) return;
    const fields = {};
    for(const [f, keys, conv] of MAP){ const k = has(r, keys); if(k) fields[f] = conv(r[k]); }
    if(blogerLogin) fields.blogerLogin = blogerLogin;
    if(meOwn) fields.responsible = meOwn;
    if(!existing && blogerLogin){
      const pd = fields.plannedDate || "", fd = fields.publishedDate || "";
      const same = pool.filter(d=> key(d.blogerLogin)===key(blogerLogin) && ((pd && d.plannedDate===pd) || (fd && d.publishedDate===fd)));
      if(same.length===1){ existing = same[0]; byLogin++; }
    }
    // Папка с видео: трогаем, только если колонка есть в файле. Если в ячейке ссылка автоподбора — ручной её не делаем.
    const driveCol = ["папка_видео","папка с видео","drive_folder"].find(k=>Object.prototype.hasOwnProperty.call(r,k));
    if(driveCol){
      const v = normalizeLinkUrl(r[driveCol] || "");
      const ex = existing || rowIdForDrive(r);
      const autoUrl = ex && ex.driveFolderAuto && ex.driveFolderAuto.url;
      fields.driveFolderLink = (v && v===autoUrl) ? "" : v;
    }
    if(existing){
      Object.assign(existing, fields);
      updated++;
    } else {
      const base = {id: nextId("influencerDeals"), likes:0, comments:0, saves:0, lastUpdatedFrom:"", lastUpdatedAt:"", createdAt: new Date().toISOString()};
      for(const [f, , conv] of MAP) if(!(f in fields)) base[f] = conv("");
      state.influencerDeals.push(Object.assign(base, fields));
      added++;
    }
  });
  persist();
  res.json({added, updated, byId, byLogin});
});

// ---------- инфлюенс интеграции микро/средние (отв. Нина) ----------
// Модель под реальный формат таблицы ("Платные микро июль"): один блогер размещается сразу
// в Instagram Reels и TikTok кросспостингом за общую сумму; товар/статус/ссылки/факт.охват —
// отдельно на каждую платформу. cpv (сумма/факт.охват) считается на фронтенде, не тут.
app.post("/api/micro-influencer-deals", requireAuth, (req,res)=>{
  const b = req.body || {};
  if(!b.blogerName) return res.status(400).json({error:"blogerName обязателен"});
  let crmLinkedProfile = null;
  if(b.crmBloggerId){
    crmLinkedProfile=state.automationFlow?.bloggerLinks?.find(x=>x.crmBloggerId===String(b.crmBloggerId));
    // Связь через автоматизацию (FLOW) — сверяем Instagram; блогер из вкладки «Блогеры» — просто запоминаем его ID.
    if(crmLinkedProfile && microIgLogin(b.instagramAccount)!==crmLinkedProfile.handle)return res.status(409).json({error:'Связь с CRM не подтверждена'});
  }
  let flowSelection = null;
  if(b.flowGoodsInput){
    if(process.env.FLOW_LOGISTICS_ENABLED !== "1") return res.status(409).json({error:"Выбор товаров из справочника выключен"});
    try{ flowSelection = automationFlow.priceSelection(state,b.flowGoodsInput); }
    catch(e){ return res.status(e.status||400).json({error:e.message}); }
  }
  const deal = {
    id: nextId("microInfluencerDeals"),
    responsible: b.responsible || "Нина",
    blogerName: b.blogerName, bloggerCategory: b.bloggerCategory || "", phone: b.phone || "",
    instagramAccount: normalizeInstagramUrl(b.instagramAccount || ""), followers: b.followers || 0, er: b.er || 0, avgReach: b.avgReach || 0,
    tiktokAccount: b.tiktokAccount || "", followersTT: b.followersTT || 0, erTT: b.erTT || 0, avgReachTT: b.avgReachTT || 0,
    cost: b.cost || 0, productCost: b.productCost || 0, paymentStatus: b.paymentStatus || MICRO_PAYMENT_STATUSES[0],
    conditions: b.conditions || "", paymentMethod: b.paymentMethod || "", iin: b.iin || "",
    city: b.city || "", address: b.address || "",
    product: b.product || "", barcode: b.barcode || "", productCategory: b.productCategory || "",
    productStatus: b.productStatus || "", videoStatus: b.videoStatus || "", videoLang: b.videoLang || "",
    reelsLink: normalizeLinkUrl(b.reelsLink || ""), factReachReels: b.factReachReels || 0,
    tiktokVideoLink: b.tiktokVideoLink || "", factReachTT: b.factReachTT || 0,
    contentFormat: b.contentFormat || "", factReachStories: b.factReachStories || 0, storiesClicks: b.storiesClicks || 0,
    storiesLink: normalizeLinkUrl(b.storiesLink || ""),
    coopType: b.coopType || "", tz: b.tz || "", tzGroup: b.tzGroup || "",
    storiesCount: +b.storiesCount || 0, productDelivery: b.productDelivery || "", kaspiPrice: +b.kaspiPrice || 0, payTerms: b.payTerms || "",
    agreedDate: b.agreedDate || "", plannedDate: b.plannedDate || "", publishDate: b.publishDate || "", notes: b.notes || "",
  };
  deal.flowBriefAutoSend=b.flowBriefAutoSend===true;if(deal.flowBriefAutoSend)deal.flowBriefAutoSendPhone=String(deal.phone||'').replace(/\D/g,'').replace(/^8(?=\d{10}$)/,'7');
  if(crmLinkedProfile)deal.crmBloggerId=crmLinkedProfile.crmBloggerId;
  else if(b.crmBloggerId)deal.crmBloggerId=String(b.crmBloggerId).slice(0,80);
  if(flowSelection) Object.assign(deal,{flowGoods:flowSelection.items,flowGoodsCostMinor:flowSelection.costMinor,productCost:flowSelection.costMinor/100});
  deal.createdAt = new Date().toISOString(); // дата покупки — для бюджета месяца (24.11.2026)
  state.microInfluencerDeals.push(deal);
  bbFillSiblingPhones(deal);
  if(!String(deal.phone||"").replace(/\D/g,"")){ const keys = new Set(bbNickKeys(deal)); const sib = keys.size && state.microInfluencerDeals.find(x=> x!==deal && String(x.phone||"").replace(/\D/g,"").length >= 10 && bbNickKeys(x).some(k=> keys.has(k))); if(sib) deal.phone = sib.phone; }
  persist();
  res.json(deal);
});
// 27.11.2026 (Нина): блогер-«пакетник» — телефон вписали в одну интеграцию, в остальных его нет.
// Совпадение по нику / ссылке Instagram / TikTok → номер проставляется в интеграции этого блогера, где он пустой.
function bbNickKeys(d){ return [d && d.instagramAccount, d && d.tiktokAccount, d && !/\s/.test(String(d.blogerName||"").trim()) ? d.blogerName : ""].map(v=>{ /* имя с пробелом («Айгерим Иванова») — не ник, по нему не сравниваем */ let x = String(v||"").trim().toLowerCase(); const m = x.match(/(?:instagram\.com|tiktok\.com)\/@?([^/?#\s]+)/); x = m ? m[1] : x.replace(/^@/,"").split(/[\s/?#]/)[0]; return x.replace(/[^\w.]/g,""); }).filter(x=> x.length >= 3); }
function bbFillSiblingPhones(src){
  const ph = String((src && src.phone) || "").trim(); if(!ph || ph.replace(/\D/g,"").length < 10) return 0;
  const keys = new Set(bbNickKeys(src)); if(!keys.size) return 0; let n = 0;
  for(const d of state.microInfluencerDeals || []){ if(d === src || String(d.phone||"").replace(/\D/g,"")) continue; if(bbNickKeys(d).some(k=> keys.has(k))){ d.phone = ph; n++; } }
  return n;
}
setTimeout(()=>{ try{ let n = 0; for(const d of (state.microInfluencerDeals || []).slice()) n += bbFillSiblingPhones(d); if(n){ console.log("Телефоны пакетников проставлены:", n); persist(); } }catch(e){ console.error("Телефоны пакетников:", e.message); } }, 25000).unref();
app.patch("/api/micro-influencer-deals/:id", requireAuth, (req,res)=>{
  const d = state.microInfluencerDeals.find(d=>d.id===+req.params.id);
  if(!d) return res.status(404).json({error:"not found"});
  const body = Object.assign({}, req.body || {});
  if(body.flowGoodsInput){
    if(process.env.FLOW_LOGISTICS_ENABLED !== "1") return res.status(409).json({error:"Выбор товаров из справочника выключен"});
    try{ const choice=automationFlow.priceSelection(state,body.flowGoodsInput); Object.assign(body,{flowGoods:choice.items,flowGoodsCostMinor:choice.costMinor,productCost:choice.costMinor/100}); }
    catch(e){ return res.status(e.status||400).json({error:e.message}); }
  }
  delete body.flowGoodsInput;
  if(body.flowBriefAutoSend===true)body.flowBriefAutoSendPhone=String(body.phone??d.phone??'').replace(/\D/g,'').replace(/^8(?=\d{10}$)/,'7');
  if("instagramAccount" in body) body.instagramAccount = normalizeInstagramUrl(body.instagramAccount);
  if("reelsLink" in body) body.reelsLink = normalizeLinkUrl(body.reelsLink);
  if("tiktokVideoLink" in body) body.tiktokVideoLink = normalizeLinkUrl(body.tiktokVideoLink);
  if("storiesLink" in body) body.storiesLink = normalizeLinkUrl(body.storiesLink);
  // Комментарий по CPV: кто и когда написал (имя из логина, если есть; иначе ответственный).
  if("cpvNote" in body && String(body.cpvNote||"").trim() !== String(d.cpvNote||"").trim()){
    body.cpvNoteAt = body.cpvNote ? new Date().toISOString().slice(0,10) : "";
    body.cpvNoteBy = body.cpvNote ? ((req.session && req.session.name) || d.responsible || "") : "";
  }
  delete body.socialViewsAuto; delete body.reachAutoSet; delete body.viewsHistory; // просмотры по ссылке (Apify) и их историю ведёт только сервер
  if(body.paymentStatus==="оплачено" && d.paymentStatus!=="оплачено"){ body.paidAt = new Date().toISOString(); body.paidBy = (req.session && req.session.name) || ""; body.paidMsgSent = null; body.paidSkip = false; body.paidMsgNote = null; body.paidMsgErr = null; body.paidMsgTries = 0; body.paidMsgAuto = false; }
  delete body.planHistory; // 23.11.2026: история переносов плановой даты — ведёт только сервер (видят тимлиды)
  { const from = String(d.plannedDate||"").slice(0,10), to = "plannedDate" in body ? String(body.plannedDate||"").slice(0,10) : from;
    if(from && to !== from){ d.planHistory = (Array.isArray(d.planHistory) ? d.planHistory : []).concat([{ at:new Date().toISOString(), from, to, by:(req.session && req.session.name) || "" }]).slice(-30); } }
  Object.assign(d, body);
  if("phone" in body || "instagramAccount" in body || "tiktokAccount" in body || "blogerName" in body) bbFillSiblingPhones(d);
  persist();
  res.json(d);
});
app.delete("/api/micro-influencer-deals/:id", requireAuth, (req,res)=>{
  const id = +req.params.id;
  state.microInfluencerDeals = state.microInfluencerDeals.filter(d=>d.id!==id);
  persist();
  res.json({ok:true});
});
app.post("/api/micro-influencer-deals/bulk-delete", requireAuth, (req,res)=>{
  const {ids} = req.body || {};
  if(!Array.isArray(ids)) return res.status(400).json({error:"ids[] обязателен"});
  const idSet = new Set(ids.map(Number));
  const before = state.microInfluencerDeals.length;
  state.microInfluencerDeals = state.microInfluencerDeals.filter(d=>!idSet.has(d.id));
  persist();
  res.json({ok:true, count: before - state.microInfluencerDeals.length});
});
app.post("/api/micro-influencer-deals/import", requireAuth, (req,res)=>{
  const {rows} = req.body || {};
  if(!Array.isArray(rows)) return res.status(400).json({error:"rows[] обязателен"});
  let added = 0, updated = 0;
  rows.forEach(r=>{
    const blogerName = (r["блогер"] || r["blogger"] || "").trim();
    if(!blogerName) return;
    // Если в строке указан id (колонка появляется в экспортированном CSV) и он совпадает с
    // существующей интеграцией — обновляем её (upsert), а не создаём дубликат. Так работает
    // цикл "экспорт → правки в Excel → импорт обратно": для новых строк id оставляют пустым.
    const rawId = (r["id"] || r["ид"] || "").toString().trim();
    const existingId = rawId ? parseInt(rawId, 10) : null;
    const existing = existingId ? state.microInfluencerDeals.find(d=>d.id===existingId) : null;
    const fields = {
      responsible: r["ответственный"] || r["responsible"] || "Нина",
      blogerName,
      bloggerCategory: r["категория блогера"] || r["blogger_category"] || "",
      phone: (r["телефон"] || r["номер телефона"] || r["phone"] || "").toString().trim(),
      instagramAccount: normalizeInstagramUrl(r["instagram"] || r["аккаунт instagram"] || ""),
      followers: parseInt(r["подписчики"] || r["followers"] || 0, 10) || 0,
      er: parseFloat(r["er"] || 0) || 0,
      avgReach: parseInt(r["ср. охваты"] || r["ср охваты"] || r["avg_reach"] || 0, 10) || 0,
      tiktokAccount: r["tiktok"] || r["аккаунт tiktok"] || "",
      followersTT: parseInt(r["подписчики tt"] || r["followers_tt"] || 0, 10) || 0,
      erTT: parseFloat(r["er tt"] || 0) || 0,
      avgReachTT: parseInt(r["ср. охваты tt"] || r["ср охваты tt"] || r["avg_reach_tt"] || 0, 10) || 0,
      cost: parseInt(r["сумма"] || r["cost"] || 0, 10) || 0,
      productCost: parseInt(r["стоимость товара"] || r["себестоимость товара"] || r["product_cost"] || 0, 10) || 0,
      paymentStatus: r["статус оплаты"] || r["payment_status"] || MICRO_PAYMENT_STATUSES[0],
      conditions: r["условия"] || r["conditions"] || "",
      paymentMethod: r["способ оплаты"] || r["payment_method"] || "",
      iin: (r["иин"] || r["iin"] || "").toString().trim(),
      city: r["город"] || r["city"] || "",
      address: r["адрес"] || r["address"] || "",
      product: r["товар"] || r["product"] || "",
      barcode: (r["шк"] || r["штрихкод"] || r["barcode"] || "").toString().trim(),
      productCategory: r["категория товара"] || r["category"] || "",
      productStatus: r["статус товара"] || "",
      videoStatus: r["статус видео"] || "",
      reelsLink: normalizeLinkUrl(r["ссылка на reels"] || r["reels_link"] || ""),
      factReachReels: parseInt(r["факт охват reels"] || 0, 10) || 0,
      tiktokVideoLink: r["ссылка на видео тт"] || r["tiktok_link"] || "",
      factReachTT: parseInt(r["факт охват тт"] || 0, 10) || 0,
      plannedDate: r["плановая дата"] || r["дата план"] || r["planned_date"] || "",
      publishDate: r["дата выкладки"] || r["publish_date"] || "",
      notes: r["комментарий"] || r["notes"] || "",
    };
    // Проблемный блогер и сторис — только если колонки есть в файле (старые CSV их не стирают).
    const has = k => Object.prototype.hasOwnProperty.call(r, k);
    if(has("тз")) fields.tz = String(r["тз"]||"").trim().slice(0,120);
    // Язык видео (16.11.2026): ru / kz / под музыку; «смешанный» и «каз» → kz, «рус» → ru, «без речи»/«музыка» → под музыку.
    if(has("язык видео")){ const l = String(r["язык видео"]||"").trim().toLowerCase(); fields.videoLang = !l ? "" : /^(ru|рус)/.test(l) ? "ru" : /^(kz|каз|смеш)/.test(l) ? "kz" : /(музык|без речи)/.test(l) ? "под музыку" : ""; }
    if(has("тип сотрудничества")){ const ct = String(r["тип сотрудничества"]||"").trim().toLowerCase(); fields.coopType = ct.startsWith("за товар") || ct === "бартер" ? "За товар" : ct.startsWith("плат") ? "Платная интеграция" : /^доп/.test(ct) ? "Доп. видео" : ""; }
    // Старые файлы: «За товар»/«Бартер» в категории — это тип сотрудничества, а не категория.
    if(/^(за товар|бартер)$/i.test(String(fields.bloggerCategory||"").trim())){ fields.bloggerCategory = ""; if(!fields.coopType) fields.coopType = "За товар"; }
    if(has("формат")) fields.contentFormat = ["Сторис","Reels + Сторис","Сторис + Reels + TikTok"].includes(String(r["формат"]||"").trim()) ? String(r["формат"]).trim() : "";
    if(has("охват сторис")) fields.factReachStories = parseInt(r["охват сторис"] || 0, 10) || 0;
    if(has("клики сторис")) fields.storiesClicks = parseInt(r["клики сторис"] || 0, 10) || 0;
    if(has("ссылка на сторис")) fields.storiesLink = normalizeLinkUrl(r["ссылка на сторис"] || "");
    if(has("комментарий cpv")) fields.cpvNote = String(r["комментарий cpv"] || "").trim();
    if(has("проблема")){
      const code = String(r["проблема"]||"").trim().toUpperCase().slice(0,3);
      fields.problemReason = /^P(0[1-9]|10)$/.test(code) ? code : "";
      const code2 = String(r["причина 2"]||"").trim().toUpperCase().slice(0,3);
      fields.problemReason2 = fields.problemReason && /^P(0[1-9]|10)$/.test(code2) && code2!==fields.problemReason ? code2 : "";
      const st = String(r["статус проблемы"]||"").trim();
      fields.problemStatus = fields.problemReason ? (["Открыта","В работе","Решена","Не ждём / отменена","Отказ от блогера"].includes(st) ? st : "Открыта") : "";
      fields.problemNote = fields.problemReason ? String(r["комментарий проблемы"]||"").trim() : "";
      if(fields.problemReason && !(existing && existing.problemAt)) fields.problemAt = new Date().toISOString().slice(0,10);
    }
    if(existing){
      Object.assign(existing, fields);
      updated++;
    } else {
      state.microInfluencerDeals.push({ id: nextId("microInfluencerDeals"), ...fields });
      added++;
    }
  });
  persist();
  res.json({added, updated});
});

// ---------- продажи по дням (вручную из 1С) — нужны для расчёта ROMI блогеров ----------
// Ищем уже существующую запись за день: если у обеих строк (новой и в базе) заполнен ШК —
// сверяем по ШК (это надёжный ключ, в отличие от текстового названия товара из 1С/Каспи).
// Если ШК нет хотя бы у одной из сторон — сверяем по паре дата+название, как раньше.
function findSalesRow(list, date, product, barcode){
  const bc = (barcode || "").trim();
  if(bc){
    const byBarcode = list.find(s => s.date===date && (s.barcode||"").trim()===bc);
    if(byBarcode) return byBarcode;
  }
  return list.find(s => s.date===date && s.product===product && !((s.barcode||"").trim()));
}
app.post("/api/sales", requireAuth, (req,res)=>{
  const b = req.body || {};
  if(!b.date || !b.product) return res.status(400).json({error:"date и product обязательны"});
  const barcode = (b.barcode || "").trim();
  let row = findSalesRow(state.salesByDay, b.date, b.product, barcode);
  if(row){ row.revenue = b.revenue || 0; row.product = b.product; if(barcode) row.barcode = barcode; }
  else{
    row = {id: nextId("salesByDay"), date: b.date, product: b.product, barcode, revenue: b.revenue || 0};
    state.salesByDay.push(row);
  }
  persist();
  res.json(row);
});
app.delete("/api/sales/:id", requireAuth, (req,res)=>{
  const id = +req.params.id;
  state.salesByDay = state.salesByDay.filter(s=>s.id!==id);
  persist();
  res.json({ok:true});
});
app.post("/api/sales/import", requireAuth, (req,res)=>{
  const {rows} = req.body || {};
  if(!Array.isArray(rows)) return res.status(400).json({error:"rows[] обязателен"});
  let added = 0, updated = 0;
  rows.forEach(r=>{
    const date = (r["дата"] || r["date"] || "").trim();
    const product = (r["продукт"] || r["product"] || "").trim();
    if(!date || !product) return;
    const barcode = (r["шк"] || r["штрихкод"] || r["barcode"] || "").toString().trim();
    const revenue = parseInt(r["выручка"] || r["revenue"] || 0, 10) || 0;
    let row = findSalesRow(state.salesByDay, date, product, barcode);
    if(row){ row.revenue = revenue; row.product = product; if(barcode) row.barcode = barcode; updated++; }
    else{ state.salesByDay.push({id: nextId("salesByDay"), date, product, barcode, revenue}); added++; }
  });
  persist();
  res.json({added, updated});
});
// Эти три ручки (/api/sales, /api/sales/:id, /api/sales/import) с 30.09.2026 больше не вызываются
// из фронтенда — панель "Продажи по дням (1С)" убрана (тормозила интерфейс на больших объёмах,
// а Kaspi и так синхронизируется в Supabase отдельным авто-расчётом). Сами ручки оставлены на
// сервере нетронутыми — не удаляем на случай, если 1С-импорт понадобится вернуть.

// Разовая миграция "убрать 1С, заморозив уже посчитанные ROMI/ROAS как есть" (30.09.2026, см.
// maybeFreezeManualRomi() во фронтенде). Расчёт (сама формула ROMI/базовой линии/потолков
// правдоподобия) НЕ дублируется здесь — он делается там же, где и раньше всегда считался
// (браузер, computeInfluencerRomi/computeMicroInfluencerRomi), пока история 1С ещё жива. Сюда
// присылаются уже готовые числа — сервер только записывает их на нужные сделки и один раз
// чистит salesByDay. Идемпотентно: если уже сделано (salesByDayFrozen), просто отвечает
// {alreadyDone:true} и ничего не трогает — так что повторные заходы менеджера/маркетолога на
// сайт безопасны.
app.post("/api/influencer-romi-freeze", requireAuth, (req,res)=>{
  if(state.salesByDayFrozen){
    return res.json({ok:true, alreadyDone:true, large:0, micro:0});
  }
  const {large, micro} = req.body || {};
  const frozenAt = new Date().toISOString().slice(0,10);
  let largeCount = 0, microCount = 0;
  (Array.isArray(large) ? large : []).forEach(f=>{
    const d = state.influencerDeals.find(x=>x.id===+f.id);
    if(!d) return;
    d.frozenNetContribution = (f.netContribution===undefined || f.netContribution===null) ? null : Number(f.netContribution);
    d.frozenRomi = (f.romi===undefined || f.romi===null) ? null : Number(f.romi);
    d.frozenHasBaseline = !!f.hasBaseline;
    d.frozenCapped = !!f.capped;
    d.frozenAt = frozenAt;
    largeCount++;
  });
  (Array.isArray(micro) ? micro : []).forEach(f=>{
    const d = state.microInfluencerDeals.find(x=>x.id===+f.id);
    if(!d) return;
    d.frozenNetContribution = (f.netContribution===undefined || f.netContribution===null) ? null : Number(f.netContribution);
    d.frozenRomi = (f.romi===undefined || f.romi===null) ? null : Number(f.romi);
    d.frozenHasBaseline = !!f.hasBaseline;
    d.frozenCapped = !!f.capped;
    d.frozenAt = frozenAt;
    microCount++;
  });
  state.salesByDay = [];
  state.salesByDayFrozen = true;
  persist();
  res.json({ok:true, large: largeCount, micro: microCount});
});

/* ---------- Планы (план/факт) ----------
   Одна универсальная таблица на все разрезы, чтобы не плодить по справочнику на каждый случай.
   Запись = (месяц, разрез, ключ, показатель) → число. Разрезы:
     manager  — ключ это имя ответственного ("Нина"), показатели bloggers/budget/integrations
     product  — ключ это ШК товара, показатели integrations/budget
     large    — канал целиком (ключ пустой), показатели bloggers/budget/integrations
   Факт нигде не хранится: он всегда считается из интеграций на лету, чтобы план и факт
   не могли разъехаться. Запись с value=0 удаляется — так пустая ячейка означает "плана нет". */
function planKeyOf(p){ return [p.month, p.scope, p.key||"", p.metric].join("|"); }
app.get("/api/plans", requireAuth, (req,res)=> res.json(state.plans || []));
app.post("/api/plans", requireAuth, (req,res)=>{
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [req.body||{}];
  state.plans = state.plans || [];
  let saved = 0, removed = 0;
  rows.forEach(b=>{
    const month = (b.month||"").trim(), scope = (b.scope||"").trim(), metric = (b.metric||"").trim();
    if(!month || !scope || !metric) return;
    const rec = {month, scope, key:(b.key||"").toString().trim(), metric, value: Number(b.value)||0};
    const k = planKeyOf(rec);
    const idx = state.plans.findIndex(p=>planKeyOf(p)===k);
    if(!rec.value){ if(idx>=0){ state.plans.splice(idx,1); removed++; } return; }
    if(idx>=0){ state.plans[idx].value = rec.value; saved++; }
    else { state.plans.push(Object.assign({id: nextId("plans")}, rec)); saved++; }
  });
  persist();
  res.json({saved, removed, total: state.plans.length});
});

/* ---------- События по товарам (смена цены, акция, реклама Kaspi) ----------
   Зачем. Модель вклада блогеров сравнивает продажи дня с недавним уровнем товара. Но уровень
   меняется и без блогеров: например, 19.08.2026 цену на набор Коллаген+Биотин снизили с 7000
   до 5900 ₸ — продажи в штуках выросли в 2,55 раза и остались на новой полке. Модель этот
   скачок раздала тем, кто случайно выложился рядом: 4,5 млн ₸ "вклада" за 17–26 августа.
   Отметив такое событие, мы говорим расчёту: с этой даты старый уровень больше не эталон,
   сравнивать с ним нельзя. Пока после события не наберутся новые "чистые" дни, вклад по этому
   товару не начисляется никому — честнее оставить рост неопознанным, чем приписать его людям. */
app.get("/api/product-events", requireAuth, (req,res)=> res.json(state.productEvents || []));
app.post("/api/product-events", requireAuth, (req,res)=>{
  const b = req.body || {};
  const barcode = (b.barcode||"").toString().trim();
  const date = (b.date||"").trim();
  if(!barcode || !date) return res.status(400).json({error:"нужны ШК и дата"});
  state.productEvents = state.productEvents || [];
  const ev = {
    id: nextId("productEvents"), barcode, date,
    type: b.type || "Смена цены",
    priceFrom: parseInt(b.priceFrom,10) || 0,
    priceTo: parseInt(b.priceTo,10) || 0,
    note: (b.note||"").trim(),
  };
  state.productEvents.push(ev);
  persist();
  res.json(ev);
});
/* ---------- Ручной SKU для Kaspi (когда ШК из 1С устарел/битый) ----------
   Один товар (ШК) — одна запись. Пустое значение sku удаляет override и
   возвращает товар на авто-подбор по названию (см. attribution.js). */
app.get("/api/product-sku", requireAuth, (req,res)=> res.json(state.productSkuOverrides || []));
app.post("/api/product-sku", requireAuth, (req,res)=>{
  const b = req.body || {};
  const barcode = (b.barcode||"").toString().trim();
  const sku = (b.sku||"").toString().trim();
  if(!barcode) return res.status(400).json({error:"нужен ШК товара"});
  state.productSkuOverrides = state.productSkuOverrides || [];
  const idx = state.productSkuOverrides.findIndex(x=>x.barcode===barcode);
  if(!sku){
    if(idx>=0){ state.productSkuOverrides.splice(idx,1); persist(); }
    return res.json({ok:true, removed: idx>=0});
  }
  if(idx>=0){ state.productSkuOverrides[idx].sku = sku; state.productSkuOverrides[idx].updatedAt = new Date().toISOString(); }
  else{ state.productSkuOverrides.push({id: nextId("productSkuOverrides"), barcode, sku, updatedAt: new Date().toISOString()}); }
  persist();
  res.json({ok:true});
});
app.delete("/api/product-events/:id", requireAuth, (req,res)=>{
  state.productEvents = (state.productEvents || []).filter(e=>e.id !== +req.params.id);
  persist();
  res.json({ok:true});
});

/* ---------- Версия интерфейса ----------
   Кто может обновлять: только менеджер и маркетолог с правом записи. Аня (readOnly) и водители —
   нет. Это тот же круг людей, который и так может менять любые данные через остальные ручки,
   так что новых прав никому не выдаём. */
function requireStaffWrite(req,res,next){
  const s = req.session;
  if(!s || s.readOnly || (s.role!=="manager" && s.role!=="marketer")){
    return res.status(403).json({error:"нужен доступ менеджера или маркетолога с правом записи"});
  }
  next();
}
app.get("/api/app-version", requireAuth, (req,res)=>{
  const p = activeIndexPath();
  let size = 0, mtime = null;
  try{ const st = fs.statSync(p); size = st.size; mtime = st.mtime.toISOString(); }catch(e){}
  res.json({source: p===APP_HTML_PATH ? "disk" : "bundled", size, updatedAt: mtime});
});
app.post("/api/app-version", requireAuth, requireStaffWrite, (req,res)=>{
  const html = (req.body && req.body.html) || "";
  // Три дешёвые проверки, чтобы случайно не положить на прод пустой или обрезанный файл.
  if(typeof html !== "string" || html.length < 10000) return res.status(400).json({error:"файл слишком маленький — похоже, обрезан"});
  if(!/<!DOCTYPE html/i.test(html)) return res.status(400).json({error:"это не HTML-страница"});
  if(!html.includes("Barter Box")) return res.status(400).json({error:"не похоже на интерфейс Barter Box"});
  try{
    // Пишем во временный файл и только потом переименовываем: если процесс упадёт на середине
    // записи, на диске не останется обрезанного index.html, который сломает сайт всем.
    const tmp = APP_HTML_PATH + ".tmp";
    fs.writeFileSync(tmp, html, "utf8");
    fs.renameSync(tmp, APP_HTML_PATH);
  }catch(e){ return res.status(500).json({error:"не удалось сохранить: "+e.message}); }
  res.json({ok:true, size: Buffer.byteLength(html, "utf8"), source:"disk"});
});
// Откат на версию из образа контейнера — если накат оказался сломанным.
app.delete("/api/app-version", requireAuth, requireStaffWrite, (req,res)=>{
  try{ if(fs.existsSync(APP_HTML_PATH)) fs.unlinkSync(APP_HTML_PATH); }
  catch(e){ return res.status(500).json({error:"не удалось откатить: "+e.message}); }
  res.json({ok:true, source:"bundled"});
});

// 404 для неизвестных API-путей (чтобы не отдавать index.html вместо ошибки)
// Папки Google Drive — «Проверить сейчас» (сама функция ниже, у placementsTick).
// «Пересчитать вклад сейчас»: отправить свежие интеграции в Supabase → пересчитать → забрать
// результат. Обычно занимает до минуты; если дольше — отвечаем «идёт», расчёт доводится в фоне,
// а цифры появятся при следующем обновлении страницы.
app.post("/api/attribution/recalc", requireAuth, async (req,res)=>{
  const job = (async ()=>{
    await syncPlacementsToSupabase().catch(e=> console.error("Supabase sync (пересчёт):", e.message));
    await maybeRunDailyAttribution(true);
    await pullAttributionFact(true);
  })();
  const timeout = new Promise(r=> setTimeout(()=> r("timeout"), 80*1000));
  const out = await Promise.race([job.then(()=> "done"), timeout]);
  res.json(Object.assign({done: out==="done"}, state.attributionRun || {}));
});
// Ручного запуска больше нет (15.10.2026): просмотры обновляет только сам сервер — ролики текущего месяца,
// каждый раз в 3 дня. Маршрут оставлен, чтобы старая страница получила понятный ответ.
// 11.12.2026 (Нина): ролики без артикула Kaspi в описании — список и Excel. Описания собираются вместе с просмотрами.
app.get("/api/social-views/articles", requireAuth, (req,res)=>{
  const s = req.session || {};
  if(s.role !== "manager" && s.role !== "marketer") return res.status(403).json({error:"Нет доступа"});
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month||"")) ? String(req.query.month) : new Date(Date.now()+5*3600e3).toISOString().slice(0,7);
  const scope = app.locals.bbScope ? app.locals.bbScope(req) : ()=> true;
  const rows = require("./social-views.js").articleReport(state, month, scope);
  if(req.query.xlsx === "1"){
    let XLSX = null; try{ XLSX = require("xlsx"); }catch(e){}
    if(!XLSX) return res.status(503).json({error:"Excel недоступен"});
    const only = req.query.all === "1" ? rows : rows.filter(r=> r.status !== "есть");
    const aoa = [["Дата","Менеджер","Блогер","Товар","Тип","Артикул в описании","Найдено","Instagram","TikTok","Описание"], ...only.map(r=> [r.date, r.manager, r.blogger, r.product, r.coopType, r.status, r.codes, r.igUrl, r.ttUrl, r.caption])];
    const ws = XLSX.utils.aoa_to_sheet(aoa); ws["!cols"] = [10,12,24,30,16,12,14,40,40,80].map(w=>({wch:w}));
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Артикулы");
    const buf = XLSX.write(wb, {type:"buffer", bookType:"xlsx"});
    res.setHeader("Content-Type","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", "attachment; filename*=UTF-8''" + encodeURIComponent("без_артикула_" + month + ".xlsx"));
    return res.send(buf);
  }
  const counts = {"нет":0, "не проверено":0, "есть":0}; rows.forEach(r=> counts[r.status]++);
  res.json({ month, counts, rows });
});
app.post("/api/social-views/sync", requireAuth, (req,res)=>{
  res.status(403).json(Object.assign({error:"Охваты обновляются только по секретной ссылке администратора"}, state.socialViewsSync || {}));
});
// Принудительное обновление охватов (19.10.2026) — только для Нины, по секретной ссылке из браузера:
//   https://<сайт>/api/social-views/force?key=<SOCIAL_VIEWS_ADMIN_KEY>
// Ключ задаётся только в Render (env), кнопки в интерфейсе нет. Обновляет все ролики ТЕКУЩЕГО месяца
// (кроме проверенных за последний час), не чаще раза в час. Автообновление раз в 3 дня работает как раньше.
let lastForcedViewsAt = 0;
/* ---------- Справочник товаров для подбора ШК (22.10.2026) ----------
   Все товары, которые продавались в Kaspi за последние 90 дней: код (по нему идут продажи и считается
   вклад), название из public.products (если есть) и сколько продано. Кэш 6 часов. Для поиска в модалке
   микро-интеграции и в «Справочнике ШК» — кроме основных позиций там теперь есть уход, праймеры, салфетки и т.д. */
let skuCatalogCache = { at: 0, items: null, error: null };
async function loadSkuCatalog(){
  const { rows } = await pgPool.query(`
    WITH s AS (
      SELECT e.offer_code AS code, sum(e.quantity)::float8 AS qty, sum(e.total_price)::float8 AS kzt, max(e.order_date)::date::text AS last
      FROM analytics.kaspi_live_order_entries e
      WHERE e.order_date >= (now() - interval '90 days') AND NOT (COALESCE(e.order_status,'') = ANY($1::text[])) AND e.offer_code IS NOT NULL
      GROUP BY 1
    ), n AS (
      SELECT DISTINCT ON (p.kaspi_code) p.kaspi_code AS code,
             COALESCE(to_jsonb(p)->>'name', to_jsonb(p)->>'title', to_jsonb(p)->>'product_name') AS name
      FROM public.products p WHERE p.kaspi_code IS NOT NULL
      ORDER BY p.kaspi_code
    )
    SELECT s.code, n.name, s.qty, s.kzt, s.last FROM s LEFT JOIN n ON n.code = s.code
    ORDER BY s.kzt DESC NULLS LAST LIMIT 600`, [["CANCELLED", "CANCELLING"]]);
  return rows.map(r=>({ code: String(r.code), name: r.name ? String(r.name).trim() : "", qty: Math.round(Number(r.qty)||0), kzt: Math.round(Number(r.kzt)||0), last: r.last || "" }));
}
/* ---------- Справочник ТЗ для микро (28.10.2026) ----------
   Группы по товарам: {group, all (для всех товаров), match (слова/ШК для подбора к строке через |), items: [варианты ТЗ]}.
   Пока state.tzCatalog нет — фронтенд показывает встроенный список. Менять может менеджер/маркетолог (не только просмотр). */
/* ---------- Журнал изменений (29.10.2026) ---------- */
app.get("/api/audit", requireAuth, (req,res)=>{
  const s = req.session || {};
  if(s.role !== "manager" && s.role !== "marketer") return res.status(403).json({error:"Журнал доступен менеджеру и маркетологу"});
  const q = req.query || {};
  res.json({ items: audit.list({ entity: q.entity || "", id: q.id, q: q.q || "", before: q.before, limit: q.limit, includeSystem: q.system === "1" }) });
});
app.post("/api/audit/:n/revert", requireAuth, (req,res)=>{
  const s = req.session || {};
  if(s.role !== "manager" && s.role !== "marketer") return res.status(403).json({error:"Возвращать может менеджер или маркетолог"});
  const r = audit.revert(req.params.n, req.body && req.body.field);
  if(r.error) return res.status(400).json(r);
  persist();
  res.json(r);
});
// База ТЗ из Blogery Audit (файл Нины 23.11.2026): шаблоны по товарам, статус, автор — без текстов (тексты в Blogery Audit).
app.get("/api/tz-library", requireAuth, (req,res)=>{ try{ const L = require("./tz-library.json"); res.json(L.items.map(([id,group,hook,status,tpl,blogger])=>({id, group, match:L.groups[group]||"", hook, status, tpl:!!tpl, blogger}))); }catch(e){ res.json([]); } });
// Утверждённые базовые ТЗ (тексты) — Нина/Сая загружают файл из Blogery Audit (briefs_clean.json) кнопкой в «Базе ТЗ».
// Хранятся в данных Barter Box (диск), не в репозитории. Блок «Для команды» в текст для блогера не попадает.
const tzTextsUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20*1024*1024 } });
app.get("/api/tz-texts", requireAuth, (req,res)=>{ res.json((state.tzTexts||[]).map(({text, ...x})=> ({...x, addedAt: x.addedAt || x.approved || ""}))); });
app.get("/api/tz-texts/:id", requireAuth, (req,res)=>{ const x = (state.tzTexts||[]).find(t=> t.id===req.params.id); if(!x) return res.status(404).json({error:"ТЗ не найдено"}); res.json(x); });
app.post("/api/tz-texts/import", requireAuth, tzTextsUpload.single("file"), (req,res)=>{
  if(!req.session.canExport) return res.status(403).json({error:"Загружают Нина и Сая"});
  if(/^%PDF/.test(req.file.buffer.slice(0,5).toString("latin1"))) return res.status(400).json({error:"Это PDF — сюда загружается только briefs_clean.json из Blogery Audit. PDF базового ТЗ пришлите Нине в Claude, его добавят в список"});
  let rows; try{ rows = JSON.parse(req.file.buffer.toString("utf8")); }catch(e){ return res.status(400).json({error:"Это не JSON-файл из Blogery Audit"}); }
  if(!Array.isArray(rows)) return res.status(400).json({error:"Нужен список ТЗ (briefs_clean.json)"});
  const ok = rows.filter(b=> b && b.is_template && (b.status==="Утверждено" || b.status_code==="ok") && b.text);
  // 27.11.2026: файл без утверждённых ТЗ список больше не стирает; новые ТЗ добавляются к старым (одинаковый id — заменяется)
  if(!ok.length) return res.status(400).json({error:"В файле нет утверждённых базовых ТЗ — список не изменён"});
  const keep = new Map((state.tzTexts||[]).map(x=> [x.id, x]));
  // Дата добавления в базу: у ТЗ, которые уже были, сохраняем прежнюю; у новых — сегодня (время KZ)
  const today = new Date(Date.now() + 5*3600*1000).toISOString().slice(0,10);
  for(const b of ok){ const prev = keep.get(String(b.id)); keep.set(String(b.id), { id:String(b.id), family:String(b.family||""), product:String(b.product||""), hook:String(b.hook||""), angle:String(b.angle||""),
    approved:String(b.approved_at||b.updated_at||"").slice(0,10), addedAt: (prev && (prev.addedAt || prev.approved)) || today, text:String(b.text).split(/\n##\s*Для команды/)[0].trimEnd()+"\n" }); }
  state.tzTexts = [...keep.values()];
  state.tzTextsUploadedAt = new Date().toISOString(); state.tzTextsUploadedBy = req.session.name||"";
  persist(); res.json({ok:true, count: state.tzTexts.length});
});
// 03.12.2026 (Нина): лишнее или ошибочное базовое ТЗ можно удалить из «Базы ТЗ» (Нина и Сая)
app.delete("/api/tz-texts/:id", requireAuth, (req,res)=>{
  if(!req.session.canExport) return res.status(403).json({error:"Удаляют Нина и Сая"});
  const before = (state.tzTexts||[]).length;
  state.tzTexts = (state.tzTexts||[]).filter(t=> t.id !== req.params.id);
  if(state.tzTexts.length === before) return res.status(404).json({error:"ТЗ не найдено"});
  persist(); res.json({ok:true, count: state.tzTexts.length});
});
app.put("/api/micro-tz-catalog", requireAuth, (req,res)=>{
  const s = req.session || {};
  if(s.role !== "manager" && s.role !== "marketer") return res.status(403).json({error:"Справочник ТЗ меняет менеджер или маркетолог"});
  const raw = req.body && req.body.catalog;
  if(!Array.isArray(raw) || raw.length > 100) return res.status(400).json({error:"Неверный справочник"});
  const clean = [];
  for(const g of raw){
    const group = String((g && g.group) || "").trim().slice(0,80);
    if(!group) continue;
    const items = [...new Set((Array.isArray(g.items) ? g.items : []).map(x=>String(x||"").trim().slice(0,120)).filter(Boolean))].slice(0,60);
    clean.push({ group, all: !!g.all, match: String(g.match||"").trim().slice(0,300), items });
  }
  state.tzCatalog = clean;
  persist();
  res.json(clean);
});
// 27.11.2026 (Нина): «Артикулы» — ШК товара → артикул Kaspi (номер карточки). Заполняет любой менеджер.
// suggest — артикулы, которые менеджеры уже писали блогерам («артикул каспи 185758435») по интеграции с одним ШК.
app.get("/api/kaspi-articles", requireAuth, (req,res)=>{
  const items = state.kaspiArticles && typeof state.kaspiArticles === "object" ? state.kaspiArticles : {};
  const votes = {}, byId = new Map((state.microInfluencerDeals||[]).map(d=> [d.id, d]));
  const log = (state.coord && Array.isArray(state.coord.log)) ? state.coord.log : [];
  for(const l of log.slice(-20000)){ if(l.dir !== "out") continue; const m = String(l.text||"").match(/артикул[^\d\n]{0,25}(\d{6,12})/i); if(!m) continue;
    const d = byId.get(l.dealId); if(!d) continue; const codes = String(d.barcode||"").split(/[,;\s]+/).filter(Boolean); if(codes.length !== 1) continue;
    const v = votes[codes[0]] || (votes[codes[0]] = {}); v[m[1]] = (v[m[1]]||0) + 1; }
  const suggest = {}; for(const [c, v] of Object.entries(votes)){ if(items[c] && items[c].article) continue; suggest[c] = Object.entries(v).sort((a,b)=> b[1]-a[1])[0][0]; }
  res.json({ items, suggest });
});
app.put("/api/kaspi-articles/:code", requireAuth, (req,res)=>{
  const s = req.session || {}; if((s.role !== "marketer" && s.role !== "manager") || s.readOnly) return res.status(403).json({error:"Нет доступа"});
  const code = String(req.params.code||"").trim().slice(0,60); if(!code) return res.status(400).json({error:"Нет ШК"});
  const art = String((req.body||{}).article||"").replace(/\D/g,"").slice(0,14);
  if(!state.kaspiArticles || typeof state.kaspiArticles !== "object") state.kaspiArticles = {};
  if(!art){ delete state.kaspiArticles[code]; persist(); return res.json({ok:true, item:null}); }
  if(art.length < 5) return res.status(400).json({error:"Артикул Kaspi — это номер из 6–12 цифр"});
  // 29.12.2026 (Нина): «закреплённые» главные товары — наверху вкладки «Артикулы». Закрепляют Нина и тимлиды/руководство,
  // при обычной правке артикула менеджером закрепление сохраняется.
  const prev = state.kaspiArticles[code] || {}, canPin = s.name === "Нина" || ["lead","admin"].includes(s.lvl);
  const pinned = (canPin && (req.body||{}).pinned !== undefined) ? !!req.body.pinned : !!prev.pinned;
  state.kaspiArticles[code] = { article: art, name: String((req.body||{}).name||"").slice(0,200) || prev.name || "", by: s.name || "", at: new Date().toISOString() };
  if(pinned) state.kaspiArticles[code].pinned = true;
  persist(); res.json({ok:true, item: state.kaspiArticles[code]});
});
app.get("/api/sku-catalog", requireAuth, async (req,res)=>{
  const fresh = skuCatalogCache.items && Date.now() - skuCatalogCache.at < 6*3600*1000;
  if(!fresh){
    try{ skuCatalogCache = { at: Date.now(), items: await loadSkuCatalog(), error: null }; }
    catch(e){
      console.error("Справочник ШК:", e.message);
      skuCatalogCache.error = e.message;
      if(!skuCatalogCache.items) return res.status(503).json({ error: "Не удалось загрузить товары из Kaspi: " + e.message, items: [] });
    }
  }
  res.json({ items: skuCatalogCache.items, at: new Date(skuCatalogCache.at).toISOString() });
});
app.get("/api/social-views/force", (req,res)=>{
  const say = (code, text) => res.status(code).type("text/plain; charset=utf-8").send(text);
  const key = String(process.env.SOCIAL_VIEWS_ADMIN_KEY || "");
  if(key.length < 12) return say(503, "Ключ SOCIAL_VIEWS_ADMIN_KEY не задан в Render — принудительное обновление выключено.");
  const given = Buffer.from(String(req.query.key || "")), want = Buffer.from(key);
  if(given.length !== want.length || !require("crypto").timingSafeEqual(given, want)) return say(401, "Неверный ключ.");
  const last = state.socialViewsSync || {};
  const lastInfo = last.lastRunAt ? `Последнее обновление: ${new Date(last.lastRunAt).toLocaleString("ru-RU", {timeZone:"Asia/Almaty"})} — проверено ${last.checked||0}, обновлено ${last.updated||0}${last.error?`, ошибка: ${last.error}`:""}.` : "";
  if(socialRunning) return say(200, "Обновление уже идёт. Подождите 5–10 минут и обновите страницу Barter Box.\n" + lastInfo);
  const HOUR = 60*60*1000;
  if(Date.now() - lastForcedViewsAt < HOUR){
    const next = new Date(lastForcedViewsAt + HOUR).toLocaleTimeString("ru-RU", {timeZone:"Asia/Almaty", hour:"2-digit", minute:"2-digit"});
    return say(429, `Принудительно обновляли меньше часа назад. Следующий раз можно после ${next}.\n` + lastInfo);
  }
  lastForcedViewsAt = Date.now();
  const month = new Date(Date.now() + 5*3600*1000).toISOString().slice(0,7);
  // 25.12.2026 (Нина): &from=2026-07 — обновить все месяцы с указанного по текущий. Если ролик удалён
  // или не найден, прежняя цифра охвата остаётся (см. applyResult в social-views.js).
  const from = /^\d{4}-\d{2}$/.test(String(req.query.from||"")) ? String(req.query.from) : null;
  const months = []; if(from && from <= month){ let [y,m] = from.split("-").map(Number); for(let i=0;i<36;i++){ const k = `${y}-${String(m).padStart(2,"0")}`; months.push(k); if(k===month) break; m++; if(m>12){ m=1; y++; } } }
  if(months.length > 1){
    maybeSyncSocialViews(true, {months, recentDays: 7});
    return say(200, `Запущено обновление охватов всех роликов за ${months[0]} — ${month} (Instagram и TikTok по ссылкам). Если ролик удалён, прежняя цифра остаётся.\nЭто долго — 30–60 минут. Потом обновите страницу Barter Box.\n` + lastInfo);
  }
  maybeSyncSocialViews(true, {month, recentDays: 7});
  say(200, `Запущено обновление охватов всех роликов за ${month} и вышедших за последние 7 дней (Instagram и TikTok по ссылкам).\nЧерез 10–15 минут обновите страницу Barter Box.\n` + lastInfo);
});
app.post("/api/drive-folders/sync", requireAuth, async (req,res)=>{
  try{ await maybeSyncDriveFolders(true); res.json(state.driveSync || {}); }
  catch(e){ res.status(500).json({error:e.message}); }
});
app.use("/api", (req,res)=> res.status(404).json({error:"not found"}));

// SPA fallback — всё остальное отдаём как index.html
app.get(/^(?!\/api).*/, (req,res)=>{
  res.sendFile(activeIndexPath());
});

// Render при деплое сначала посылает процессу SIGTERM и только потом убивает. Успеваем сбросить
// на диск и данные, и сессии — страховка на случай, если что-то поменялось в памяти, но ещё не
// было записано (у state.json запись отложенная, см. persist()).
["SIGTERM","SIGINT"].forEach(sig=>{
  process.on(sig, ()=>{
    try{ fs.writeFileSync(STATE_PATH + ".tmp", JSON.stringify(state)); fs.renameSync(STATE_PATH + ".tmp", STATE_PATH); }catch(e){ console.error("Ошибка сохранения state.json при остановке:", e.message); }
    persistSessions();
    console.log("Получен "+sig+" — состояние и сессии сохранены, выходим.");
    process.exit(0);
  });
});

/* ---------- Папки Google Drive с видео для крупных интеграций (drive-folders.js) ----------
   Раз в час (и по кнопке «Проверить сейчас») находит папку блогера/интеграции на общем диске
   и кладёт ссылку + число файлов в deal.driveFolderAuto. Ручная ссылка deal.driveFolderLink
   главнее и автоподбором не трогается. Без GOOGLE_SERVICE_ACCOUNT_JSON просто ничего не делает. */
const { syncDriveFolders } = require("./drive-folders.js");
const DRIVE_EVERY_MS = 60*60*1000;
let lastDriveRunAt = 0, driveRunning = false;
async function maybeSyncDriveFolders(force){
  if(driveRunning) return;
  if(!force && Date.now() - lastDriveRunAt < DRIVE_EVERY_MS) return;
  driveRunning = true;
  try{
    const changed = await syncDriveFolders(state);
    lastDriveRunAt = Date.now();
    if(changed) persist();
  }finally{ driveRunning = false; }
}

/* ---------- Просмотры роликов Instagram/TikTok через Apify (social-views.js) ----------
   С 22.10.2026 сам НЕ обновляет — только по секретной ссылке /api/social-views/force (все ролики месяца). Пишет просмотры в
   пустые поля охвата (ручная цифра главнее). Работает в фоне, тик не ждёт. Без APIFY_TOKEN — ничего. */
const { syncSocialViews } = require("./social-views.js");
const SOCIAL_EVERY_MS = 30*60*1000;
let lastSocialRunAt = 0, socialRunning = false;
function maybeSyncSocialViews(force, opts){
  if(socialRunning) return;
  if(!force && Date.now() - lastSocialRunAt < SOCIAL_EVERY_MS) return;
  socialRunning = true;
  if(!opts) lastSocialRunAt = Date.now();
  syncSocialViews(state, Object.assign({force: !!force}, opts || {}))
    .then(changed=>{ if(changed) persist(); })
    .catch(e=> console.error("Просмотры (Apify):", e.message))
    .finally(()=>{ socialRunning = false; });
}

// Последовательно: сначала отправить свежие интеграции (ШК/дата/охват), потом считать,
// потом забрать результат — иначе расчёт шёл бы по устаревшим строкам, а фронтенд
// получал бы результат прошлого прогона.
async function placementsTick(label){
  await syncPlacementsToSupabase().catch(e=> console.error(`Supabase sync (${label}):`, e.message));
  await maybeRunDailyAttribution().catch(e=> console.error(`Attribution (${label}):`, e.message));
  await pullAttributionFact().catch(e=> console.error(`Pull-fact (${label}):`, e.message));
  await maybeSyncDriveFolders().catch(e=> console.error(`Drive (${label}):`, e.message));
  // Просмотры по ссылкам (Apify) сами больше НЕ обновляются (22.10.2026, решение Нины) —
  // только вручную по секретной ссылке /api/social-views/force. Включить снова (для координатора, 30.10.2026):
  // SOCIAL_VIEWS_AUTO=1 в Render — новые ссылки при ближайшей проверке, дальше раз в 3 дня.
  if(process.env.SOCIAL_VIEWS_AUTO === "1") maybeSyncSocialViews();
}
placementsTick("старт");
setInterval(()=> placementsTick("интервал"), 3*60*1000);

// Зеркало всех данных Barter Box в базу (схема bb) — см. bb-db-mirror.js
const { startBbDbMirror } = require("./bb-db-mirror.js");
startBbDbMirror(()=>state, almatyDateStr);

const PORT = process.env.PORT || 3001;
applyMicroProblemSeed(); // разовая разметка проблемных блогеров (см. выше), до старта сервера
applyCoopTypeMigration(); // «За товар» из категории блогера → отдельное поле «Тип сотрудничества» (30.10.2026)
applyCoopDopMigration();  // тип «Доп. видео» — по пометке «доп видео»/«допик» в имени или комментарии (30.10.2026)
app.listen(PORT, ()=>{
  console.log(`Barter Box сервер запущен: http://localhost:${PORT}`);
  console.log(`Заказов в базе: ${state.orders.length}`);
});

// Telegram-бот для инфлюенс-статистики: работает в этом же процессе (long polling,
// без отдельного сервиса на Render), включается только если заданы оба env var'а.
try{
  require("./telegram-bot").startTelegramBot(state, persist);
}catch(e){
  console.error("Не удалось запустить Telegram-бота:", e.message);
}
