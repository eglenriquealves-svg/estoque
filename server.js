"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const PORT = process.env.PORT || 3000;
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "disable" ? false : { rejectUnauthorized: false }
});
const CORES = ["ciano", "yellow", "magenta", "black"];
const PAPEIS = ["admin", "almox", "nti", "func"];
const DEF_TIPOS = [{ id: "toner", nome: "Toner", cores: false }, { id: "cilindro", nome: "Cilindro", cores: false }, { id: "tinta", nome: "Tinta", cores: true }];
const DEF_ESTOQUES = [{ id: "almox", nome: "Almoxarifado", central: true, origem: null }, { id: "nti", nome: "Estoque NTI", central: false, origem: "almox" }];
const DEF_USERS = [
  { u: "admin", nome: "Administrador", papel: "admin", cadastro: true, estoques: [], senha: "123456" },
  { u: "almoxarifado", nome: "Almoxarifado (cadastro)", papel: "almox", cadastro: true, estoques: ["almox"], senha: "123456" },
  { u: "almox2", nome: "Almoxarifado (operação)", papel: "almox", cadastro: false, estoques: ["almox"], senha: "almox123" },
  { u: "nti", nome: "NTI (solicitante)", papel: "nti", cadastro: false, estoques: ["nti"], senha: "nti123" },
  { u: "nti.func", nome: "NTI (funcionário)", papel: "func", cadastro: false, estoques: ["nti"], senha: "func123" }
];

/* ---------- utilidades ---------- */
const erro = (status, msg) => { const e = new Error(msg); e.status = status; return e; };
const txt = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const slug = (s) => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30);
function hashSenha(s, salt) {
  salt = salt || crypto.randomBytes(16).toString("hex");
  return { salt, hash: crypto.scryptSync(s, salt, 32).toString("hex") };
}
function confere(s, u) {
  const h = crypto.scryptSync(s, u.salt, 32), b = Buffer.from(u.hash, "hex");
  return b.length === h.length && crypto.timingSafeEqual(h, b);
}
const b64 = (b) => Buffer.from(b).toString("base64url");
function criaToken(login) {
  const p = b64(JSON.stringify({ u: login, exp: Date.now() + 12 * 3600 * 1000 }));
  return p + "." + crypto.createHmac("sha256", SECRET).update(p).digest("base64url");
}
function leToken(t) {
  const [p, s] = String(t || "").split(".");
  if (!p || !s) return null;
  const ok = crypto.createHmac("sha256", SECRET).update(p).digest("base64url");
  if (s.length !== ok.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(ok))) return null;
  try { const d = JSON.parse(Buffer.from(p, "base64url").toString()); return d.exp > Date.now() ? d.u : null; }
  catch (e) { return null; }
}
const pub = (u) => ({ u: u.login, nome: u.nome, papel: u.papel, cadastro: u.papel === "admin" || !!u.cadastro, estoques: u.estoques || [] });
function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function lerBody(req) {
  return new Promise((ok, no) => {
    let d = "";
    req.on("data", (c) => { d += c; if (d.length > 1e5) { no(erro(413, "Requisição grande demais.")); req.destroy(); } });
    req.on("end", () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { no(erro(400, "JSON inválido.")); } });
  });
}
const tentativas = new Map();
function limitaLogin(ip) {
  const agora = Date.now(), r = (tentativas.get(ip) || []).filter((t) => agora - t < 600000);
  r.push(agora); tentativas.set(ip, r);
  return r.length > 10;
}
async function comTransacao(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); const r = await fn(client); await client.query("COMMIT"); return r; }
  catch (e) { try { await client.query("ROLLBACK"); } catch (x) {} throw e; }
  finally { client.release(); }
}
const logMov = (c, m) => c.query(
  "INSERT INTO movimentos(ts,tipo,modelo,descr,quem,usuario,obs,estoque,origem,qtd,cor) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
  [Date.now(), m.tipo, m.modelo || "", m.desc || "", m.quem || null, m.usuario, m.obs || null, m.estoque || null, m.origem || null, m.qtd == null ? null : m.qtd, m.cor || null]);

/* ---------- permissões ---------- */
const isAdmin = (u) => u.papel === "admin";
const meusIds = (u, ests) => isAdmin(u) ? ests.map((e) => e.id) : (u.estoques || []).filter((id) => ests.some((e) => e.id === id));
const podeCentral = (u, e) => !!e && e.central && (isAdmin(u) || (u.papel === "almox" && u.cadastro && (u.estoques || []).includes(e.id)));
const podeSolicitar = (u, e) => !!e && !e.central && !!e.origem && (isAdmin(u) || (u.papel === "nti" && (u.estoques || []).includes(e.id)));
const podeRetirar = (u, e) => !!e && !e.central && (isAdmin(u) || ((u.papel === "nti" || u.papel === "func") && (u.estoques || []).includes(e.id)));
const exigeAdmin = (u) => { if (!isAdmin(u)) throw erro(403, "Somente o administrador."); };
async function getEst(c, id) { const r = await c.query("SELECT * FROM estoques WHERE id=$1", [id]); return r.rows[0]; }
async function getTipo(c, id) { const r = await c.query("SELECT * FROM tipos WHERE id=$1", [id]); return r.rows[0]; }
const chaves = (t, cor) => t.cores ? (cor === "kit" ? CORES : CORES.includes(cor) ? [cor] : null) : ["u"];
const descQ = (t, cor, qtd) => qtd + (t.cores ? (cor === "kit" ? " kit(s)" : " un. " + cor) : " un.");
const sq = (m, e) => ({ ...((m.qtd || {})[e] || {}) });

/* ---------- banco ---------- */
async function iniciaBanco() {
  const q = (s) => pool.query(s);
  await q(`CREATE TABLE IF NOT EXISTS usuarios(login text PRIMARY KEY,nome text NOT NULL,papel text NOT NULL,cadastro boolean NOT NULL DEFAULT false,salt text NOT NULL,hash text NOT NULL)`);
  await q(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS estoques jsonb NOT NULL DEFAULT '[]'`);
  await q(`CREATE TABLE IF NOT EXISTS tipos(id text PRIMARY KEY,nome text NOT NULL,cores boolean NOT NULL DEFAULT false)`);
  await q(`CREATE TABLE IF NOT EXISTS estoques(id text PRIMARY KEY,nome text NOT NULL,central boolean NOT NULL DEFAULT false,origem text)`);
  await q(`CREATE TABLE IF NOT EXISTS modelos(id serial PRIMARY KEY,tipo text NOT NULL,modelo text NOT NULL,compat text NOT NULL DEFAULT '',a jsonb,n jsonb,criado bigint NOT NULL)`);
  await q(`ALTER TABLE modelos ALTER COLUMN a DROP NOT NULL`);
  await q(`ALTER TABLE modelos ALTER COLUMN n DROP NOT NULL`);
  await q(`ALTER TABLE modelos ADD COLUMN IF NOT EXISTS nti_ativo boolean NOT NULL DEFAULT false`);
  await q(`ALTER TABLE modelos ADD COLUMN IF NOT EXISTS qtd jsonb NOT NULL DEFAULT '{}'`);
  await q(`ALTER TABLE modelos ADD COLUMN IF NOT EXISTS ativos jsonb NOT NULL DEFAULT '{}'`);
  await q(`CREATE TABLE IF NOT EXISTS movimentos(id serial PRIMARY KEY,ts bigint NOT NULL,tipo text NOT NULL,modelo text NOT NULL,descr text NOT NULL,quem text,usuario text,obs text)`);
  for (const c of ["estoque text", "origem text", "qtd int", "cor text"]) await q(`ALTER TABLE movimentos ADD COLUMN IF NOT EXISTS ${c}`);
  await q(`CREATE TABLE IF NOT EXISTS pedidos(id serial PRIMARY KEY,ts bigint NOT NULL,modelo_id int NOT NULL,modelo text NOT NULL,tipo text NOT NULL,cor text NOT NULL,qtd int NOT NULL,quem text NOT NULL,usuario text NOT NULL,obs text,status text NOT NULL DEFAULT 'pendente',resp_usuario text,resp_ts bigint,motivo text)`);
  await q(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS estoque text NOT NULL DEFAULT 'nti'`);

  if ((await q("SELECT count(*)::int AS n FROM tipos")).rows[0].n === 0)
    for (const t of DEF_TIPOS) await pool.query("INSERT INTO tipos(id,nome,cores) VALUES($1,$2,$3)", [t.id, t.nome, t.cores]);
  if ((await q("SELECT count(*)::int AS n FROM estoques")).rows[0].n === 0)
    for (const e of DEF_ESTOQUES) await pool.query("INSERT INTO estoques(id,nome,central,origem) VALUES($1,$2,$3,$4)", [e.id, e.nome, e.central, e.origem]);

  /* migração da versão anterior (colunas a / n) */
  await q(`UPDATE modelos SET qtd=jsonb_build_object('almox',a,'nti',n),ativos=jsonb_build_object('nti',nti_ativo),a=NULL,n=NULL WHERE a IS NOT NULL`);
  await q(String.raw`UPDATE movimentos SET estoque=CASE WHEN tipo='entrada' THEN 'almox' ELSE 'nti' END,origem=CASE WHEN tipo='req' THEN 'almox' ELSE NULL END WHERE estoque IS NULL AND tipo IN ('entrada','req','ret')`);
  await q(String.raw`UPDATE movimentos SET qtd=NULLIF(substring(descr from '^[0-9]+'),'')::int,cor=CASE WHEN descr ILIKE '%kit%' THEN 'kit' WHEN descr ~* 'un\.\s*\(?(ciano|yellow|magenta|black)' THEN lower(substring(descr from 'un\.\s*\(?(ciano|yellow|magenta|black)')) ELSE 'u' END WHERE qtd IS NULL AND tipo IN ('entrada','req','ret')`);
  await q(`UPDATE usuarios SET estoques='["almox"]'::jsonb WHERE papel='almox' AND estoques='[]'::jsonb`);
  await q(`UPDATE usuarios SET estoques='["nti"]'::jsonb WHERE papel='nti' AND estoques='[]'::jsonb`);

  if ((await q("SELECT count(*)::int AS n FROM usuarios")).rows[0].n === 0) {
    for (const d of DEF_USERS) {
      const h = hashSenha(d.senha);
      await pool.query("INSERT INTO usuarios(login,nome,papel,cadastro,estoques,salt,hash) VALUES($1,$2,$3,$4,$5,$6,$7)", [d.u, d.nome, d.papel, d.cadastro, JSON.stringify(d.estoques), h.salt, h.hash]);
    }
    console.log("Usuários padrão criados. Troque as senhas na aba USUÁRIOS.");
  }
}

/* ---------- regras de estoque ---------- */
async function entrada(u, b, porId) {
  const est = await getEst(pool, txt(b.estoque, 40));
  if (!podeCentral(u, est)) throw erro(403, "Sem permissão para dar entrada neste estoque.");
  const qtd = parseInt(b.qtd, 10), obs = txt(b.obs, 200);
  if (isNaN(qtd) || qtd < (porId ? 1 : 0) || qtd > 100000) throw erro(400, "Quantidade inválida.");
  return comTransacao(async (c) => {
    let m = null;
    if (porId) {
      m = (await c.query("SELECT * FROM modelos WHERE id=$1 FOR UPDATE", [parseInt(b.id, 10)])).rows[0];
      if (!m) throw erro(404, "Modelo não encontrado.");
    }
    const tipoId = m ? m.tipo : txt(b.tipo, 40), modelo = m ? m.modelo : txt(b.modelo, 80);
    const t = await getTipo(c, tipoId);
    if (!t || !modelo) throw erro(400, "Informe tipo e modelo.");
    if (!m) m = (await c.query("SELECT * FROM modelos WHERE tipo=$1 AND lower(modelo)=lower($2) FOR UPDATE", [tipoId, modelo])).rows[0];
    const cor = t.cores ? txt(b.cor || "kit", 20) : "u", ks = chaves(t, cor);
    if (!ks) throw erro(400, "Cor inválida.");
    const q = m ? sq(m, est.id) : {};
    ks.forEach((k) => { q[k] = (q[k] || 0) + qtd; });
    if (t.cores) CORES.forEach((k) => { if (q[k] == null) q[k] = 0; });
    const compat = txt(b.compat, 160);
    if (m) await c.query("UPDATE modelos SET qtd=$1,compat=$2 WHERE id=$3", [{ ...(m.qtd || {}), [est.id]: q }, compat || m.compat, m.id]);
    else await c.query("INSERT INTO modelos(tipo,modelo,compat,qtd,ativos,criado) VALUES($1,$2,$3,$4,'{}',$5)", [tipoId, modelo, compat, { [est.id]: q }, Date.now()]);
    if (qtd > 0) await logMov(c, { tipo: "entrada", modelo, usuario: u.login, estoque: est.id, qtd, cor, obs, desc: descQ(t, cor, qtd) });
    return { existia: !!m };
  });
}
async function retirada(u, b) {
  const est = await getEst(pool, txt(b.estoque, 40));
  if (!podeRetirar(u, est)) throw erro(403, "Sem permissão para retirar deste estoque.");
  const id = parseInt(b.id, 10), qtd = parseInt(b.qtd, 10), quem = txt(b.quem, 80), obs = txt(b.obs, 200);
  if (!(id > 0) || !(qtd >= 1) || qtd > 100000) throw erro(400, "Dados inválidos.");
  if (quem.length < 3) throw erro(400, "Informe o nome de quem retirou.");
  return comTransacao(async (c) => {
    const m = (await c.query("SELECT * FROM modelos WHERE id=$1 FOR UPDATE", [id])).rows[0];
    if (!m) throw erro(404, "Modelo não encontrado.");
    const t = await getTipo(c, m.tipo), cor = t.cores ? txt(b.cor || "kit", 20) : "u", ks = chaves(t, cor);
    if (!ks) throw erro(400, "Cor inválida.");
    const q = sq(m, est.id);
    for (const k of ks) if ((q[k] || 0) < qtd) throw erro(400, "Quantidade maior que o disponível" + (t.cores ? " (" + k + ")" : "") + ".");
    ks.forEach((k) => { q[k] -= qtd; });
    await c.query("UPDATE modelos SET qtd=$1 WHERE id=$2", [{ ...m.qtd, [est.id]: q }, id]);
    await logMov(c, { tipo: "ret", modelo: m.modelo, quem, usuario: u.login, obs, estoque: est.id, qtd, cor, desc: descQ(t, cor, qtd) });
    return {};
  });
}
async function criaPedido(u, b) {
  const dest = await getEst(pool, txt(b.estoque, 40));
  if (!podeSolicitar(u, dest)) throw erro(403, "Sem permissão para solicitar para este estoque.");
  const id = parseInt(b.id, 10), qtd = parseInt(b.qtd, 10), quem = txt(b.quem, 80), obs = txt(b.obs, 200);
  if (!(id > 0) || !(qtd >= 1) || qtd > 100000) throw erro(400, "Dados inválidos.");
  if (quem.length < 3) throw erro(400, "Informe o nome de quem solicitou.");
  const m = (await pool.query("SELECT * FROM modelos WHERE id=$1", [id])).rows[0];
  if (!m) throw erro(404, "Modelo não encontrado.");
  const t = await getTipo(pool, m.tipo), cor = t.cores ? txt(b.cor || "kit", 20) : "u", ks = chaves(t, cor);
  if (!ks) throw erro(400, "Cor inválida.");
  const qo = sq(m, dest.origem);
  for (const k of ks) if ((qo[k] || 0) < qtd) throw erro(400, "Quantidade maior que o disponível na origem" + (t.cores ? " (" + k + ")" : "") + ".");
  const ins = await pool.query(
    "INSERT INTO pedidos(ts,modelo_id,modelo,tipo,cor,qtd,quem,usuario,obs,status,estoque) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'pendente',$10) RETURNING id",
    [Date.now(), id, m.modelo, m.tipo, cor, qtd, quem, u.login, obs || null, dest.id]);
  return { id: ins.rows[0].id };
}
async function confirmaPedido(u, id) {
  return comTransacao(async (c) => {
    const p = (await c.query("SELECT * FROM pedidos WHERE id=$1 FOR UPDATE", [id])).rows[0];
    if (!p) throw erro(404, "Pedido não encontrado.");
    if (p.status !== "pendente") throw erro(409, "Este pedido já está " + p.status + ".");
    const dest = await getEst(c, p.estoque), orig = dest && await getEst(c, dest.origem);
    if (!podeCentral(u, orig)) throw erro(403, "Somente o administrador do estoque de origem confirma pedidos.");
    const m = (await c.query("SELECT * FROM modelos WHERE id=$1 FOR UPDATE", [p.modelo_id])).rows[0];
    if (!m) throw erro(404, "O modelo deste pedido foi excluído.");
    const t = await getTipo(c, m.tipo), ks = chaves(t, p.cor);
    const qo = sq(m, orig.id), qd = sq(m, dest.id);
    for (const k of ks) if ((qo[k] || 0) < p.qtd) throw erro(400, "Estoque de origem insuficiente" + (t.cores ? " (" + k + ")" : "") + ".");
    for (const k of ks) { qo[k] -= p.qtd; qd[k] = (qd[k] || 0) + p.qtd; }
    if (t.cores) CORES.forEach((k) => { if (qd[k] == null) qd[k] = 0; });
    await c.query("UPDATE modelos SET qtd=$1,ativos=$2 WHERE id=$3", [{ ...m.qtd, [orig.id]: qo, [dest.id]: qd }, { ...m.ativos, [dest.id]: true }, m.id]);
    await c.query("UPDATE pedidos SET status='confirmado',resp_usuario=$1,resp_ts=$2 WHERE id=$3", [u.login, Date.now(), id]);
    await logMov(c, { tipo: "req", modelo: m.modelo, quem: p.quem, usuario: u.login, estoque: dest.id, origem: orig.id, qtd: p.qtd, cor: p.cor,
      obs: "Pedido #" + id + (p.obs ? " · " + p.obs : ""), desc: descQ(t, p.cor, p.qtd) });
    return {};
  });
}
async function decidePedido(u, id, status, motivo) {
  const p = (await pool.query("SELECT * FROM pedidos WHERE id=$1", [id])).rows[0];
  if (!p) throw erro(404, "Pedido não encontrado.");
  if (status === "cancelado") { if (p.usuario !== u.login && !isAdmin(u)) throw erro(403, "Só quem fez o pedido (ou o admin) pode cancelar."); }
  else { const dest = await getEst(pool, p.estoque); if (!podeCentral(u, dest && await getEst(pool, dest.origem))) throw erro(403, "Sem permissão para recusar."); }
  const up = await pool.query("UPDATE pedidos SET status=$1,resp_usuario=$2,resp_ts=$3,motivo=$4 WHERE id=$5 AND status='pendente'", [status, u.login, Date.now(), motivo || null, id]);
  if (!up.rowCount) throw erro(409, "Este pedido já foi " + p.status + ".");
  return {};
}

/* ---------- API ---------- */
async function dados(u) {
  const ests = (await pool.query("SELECT * FROM estoques ORDER BY central DESC, nome")).rows;
  const meus = meusIds(u, ests), vis = new Set(meus);
  ests.filter((e) => meus.includes(e.id) && !e.central && e.origem).forEach((e) => vis.add(e.origem));
  const tipos = (await pool.query("SELECT * FROM tipos ORDER BY nome")).rows;
  const filtra = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => vis.has(k)));
  const modelos = (await pool.query("SELECT id,tipo,modelo,compat,qtd,ativos FROM modelos ORDER BY tipo,modelo")).rows
    .map((m) => ({ ...m, qtd: filtra(m.qtd), ativos: filtra(m.ativos) }));
  const adm = isAdmin(u), dests = ests.filter((e) => meus.includes(e.origem)).map((e) => e.id);
  const mv = await pool.query(`SELECT ts,tipo,modelo,descr AS "desc",quem,usuario,obs,estoque,origem,qtd,cor FROM movimentos
    WHERE $1 OR estoque = ANY($2) OR origem = ANY($2) ORDER BY ts DESC LIMIT 500`, [adm, meus]);
  const pd = await pool.query(`SELECT id,ts,modelo_id,modelo,tipo,cor,qtd,quem,usuario,obs,status,resp_usuario,resp_ts,motivo,estoque FROM pedidos
    WHERE $1 OR estoque = ANY($2) ORDER BY (status='pendente') DESC, id DESC LIMIT 200`, [adm, meus.concat(dests)]);
  const nomes = Object.fromEntries((await pool.query("SELECT login,nome FROM usuarios")).rows.map((x) => [x.login, x.nome]));
  return { tipos, estoques: ests, modelos, nomes,
    movimentos: mv.rows.map((x) => ({ ...x, ts: Number(x.ts) })),
    pedidos: pd.rows.map((x) => ({ ...x, ts: Number(x.ts), resp_ts: x.resp_ts == null ? null : Number(x.resp_ts) })) };
}
async function api(req, res, url) {
  const rota = url.pathname, met = req.method;
  if (rota === "/api/login" && met === "POST") {
    const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?";
    if (limitaLogin(String(ip).split(",")[0])) throw erro(429, "Muitas tentativas. Aguarde alguns minutos.");
    const b = await lerBody(req);
    const u = (await pool.query("SELECT * FROM usuarios WHERE lower(login)=lower($1)", [txt(b.u, 60)])).rows[0];
    if (!u || !confere(String(b.senha || ""), u)) throw erro(401, "Usuário ou senha inválidos.");
    return send(res, 200, { token: criaToken(u.login), user: pub(u) });
  }
  const login = leToken((req.headers.authorization || "").replace(/^Bearer /, ""));
  const u = login ? (await pool.query("SELECT * FROM usuarios WHERE login=$1", [login])).rows[0] : null;
  if (!u) throw erro(401, "Sessão expirada. Entre novamente.");

  if (rota === "/api/me" && met === "GET") return send(res, 200, { user: pub(u) });
  if (rota === "/api/dados" && met === "GET") return send(res, 200, await dados(u));
  if (rota === "/api/modelos" && met === "POST") return send(res, 200, await entrada(u, await lerBody(req), false));
  if (rota === "/api/entradas" && met === "POST") return send(res, 200, await entrada(u, await lerBody(req), true));
  if (rota === "/api/retirada" && met === "POST") return send(res, 200, await retirada(u, await lerBody(req)));
  if (rota === "/api/pedidos" && met === "POST") return send(res, 200, await criaPedido(u, await lerBody(req)));
  let mt = rota.match(/^\/api\/pedidos\/(\d+)\/(confirmar|recusar|cancelar)$/);
  if (mt && met === "POST") {
    const id = parseInt(mt[1], 10), acao = mt[2];
    if (acao === "confirmar") return send(res, 200, await confirmaPedido(u, id));
    if (acao === "cancelar") return send(res, 200, await decidePedido(u, id, "cancelado", ""));
    return send(res, 200, await decidePedido(u, id, "recusado", txt((await lerBody(req)).motivo, 200)));
  }
  mt = rota.match(/^\/api\/modelos\/(\d+)$/);
  if (mt && met === "DELETE") {
    exigeAdmin(u);
    const est = await getEst(pool, txt(url.searchParams.get("estoque"), 40));
    if (!est) throw erro(400, "Estoque inválido.");
    if (est.central) await pool.query("DELETE FROM modelos WHERE id=$1", [mt[1]]);
    else await pool.query("UPDATE modelos SET qtd=qtd-$1::text,ativos=ativos-$1::text WHERE id=$2", [est.id, mt[1]]);
    await logMov(pool, { tipo: "admin", usuario: u.login, desc: "Item excluído do estoque " + est.nome + " (modelo #" + mt[1] + ")", estoque: est.id });
    return send(res, 200, {});
  }

  /* ---- somente admin ---- */
  if (rota === "/api/relatorio" && met === "GET") {
    exigeAdmin(u);
    const de = Number(url.searchParams.get("de")) || 0, ate = Number(url.searchParams.get("ate")) || Date.now() + 86400000;
    const m = await pool.query(`SELECT ts,tipo,modelo,descr AS "desc",quem,usuario,obs,estoque,origem,qtd,cor FROM movimentos WHERE ts>=$1 AND ts<=$2 ORDER BY ts DESC LIMIT 20000`, [de, ate]);
    const p = await pool.query("SELECT id,ts,modelo,tipo,cor,qtd,quem,usuario,status,resp_usuario,resp_ts,estoque FROM pedidos WHERE ts>=$1 AND ts<=$2 ORDER BY id DESC LIMIT 20000", [de, ate]);
    return send(res, 200, { movimentos: m.rows.map((x) => ({ ...x, ts: Number(x.ts) })), pedidos: p.rows.map((x) => ({ ...x, ts: Number(x.ts), resp_ts: x.resp_ts == null ? null : Number(x.resp_ts) })) });
  }
  if (rota === "/api/tipos" && met === "POST") {
    exigeAdmin(u);
    const b = await lerBody(req), nome = txt(b.nome, 40), id = slug(nome);
    if (!id) throw erro(400, "Informe o nome do tipo.");
    try { await pool.query("INSERT INTO tipos(id,nome,cores) VALUES($1,$2,$3)", [id, nome, !!b.cores]); }
    catch (e) { if (e.code === "23505") throw erro(409, "Esse tipo já existe."); throw e; }
    return send(res, 200, {});
  }
  mt = rota.match(/^\/api\/tipos\/([a-z0-9-]+)$/);
  if (mt && met === "DELETE") {
    exigeAdmin(u);
    const n = (await pool.query("SELECT count(*)::int AS n FROM modelos WHERE tipo=$1", [mt[1]])).rows[0].n;
    if (n > 0) throw erro(400, "Há " + n + " modelo(s) deste tipo. Exclua-os antes.");
    await pool.query("DELETE FROM tipos WHERE id=$1", [mt[1]]);
    return send(res, 200, {});
  }
  if (rota === "/api/estoques" && met === "POST") {
    exigeAdmin(u);
    const b = await lerBody(req), nome = txt(b.nome, 40), id = slug(nome), central = !!b.central;
    if (!id) throw erro(400, "Informe o nome do estoque.");
    let origem = null;
    if (!central) {
      const o = await getEst(pool, txt(b.origem, 40));
      if (!o || !o.central) throw erro(400, "Escolha um estoque central de origem.");
      origem = o.id;
    }
    try { await pool.query("INSERT INTO estoques(id,nome,central,origem) VALUES($1,$2,$3,$4)", [id, nome, central, origem]); }
    catch (e) { if (e.code === "23505") throw erro(409, "Já existe um estoque com esse nome."); throw e; }
    return send(res, 200, {});
  }
  mt = rota.match(/^\/api\/estoques\/([a-z0-9-]+)$/);
  if (mt && met === "PUT") {
    exigeAdmin(u);
    const nome = txt((await lerBody(req)).nome, 40);
    if (!nome) throw erro(400, "Nome inválido.");
    await pool.query("UPDATE estoques SET nome=$1 WHERE id=$2", [nome, mt[1]]);
    return send(res, 200, {});
  }
  if (mt && met === "DELETE") {
    exigeAdmin(u);
    const id = mt[1], e = await getEst(pool, id);
    if (!e) throw erro(404, "Estoque não encontrado.");
    const filhos = (await pool.query("SELECT count(*)::int AS n FROM estoques WHERE origem=$1", [id])).rows[0].n;
    if (filhos > 0) throw erro(400, "Existem estoques que dependem deste como origem.");
    const com = (await pool.query("SELECT count(*)::int AS n FROM modelos WHERE qtd ? $1::text AND (SELECT bool_or(v::int>0) FROM jsonb_each_text(qtd->($1::text)) x(k,v))", [id])).rows[0].n;
    if (com > 0) throw erro(400, "O estoque ainda tem itens. Use “Zerar estoque” antes de excluir.");
    await pool.query("UPDATE modelos SET qtd=qtd-$1::text,ativos=ativos-$1::text", [id]);
    await pool.query("UPDATE usuarios SET estoques=COALESCE((SELECT jsonb_agg(x) FROM jsonb_array_elements_text(estoques) x WHERE x<>$1),'[]'::jsonb)", [id]);
    await pool.query("DELETE FROM estoques WHERE id=$1", [id]);
    return send(res, 200, {});
  }
  if (rota === "/api/admin/limpar" && met === "POST") {
    exigeAdmin(u);
    const b = await lerBody(req), acao = txt(b.acao, 20);
    if (acao === "historico") { await pool.query("DELETE FROM movimentos"); await logMov(pool, { tipo: "admin", usuario: u.login, desc: "Histórico de movimentações limpo" }); }
    else if (acao === "pedidos") await pool.query("DELETE FROM pedidos WHERE status<>'pendente'");
    else if (acao === "zerar") {
      const e = await getEst(pool, txt(b.estoque, 40));
      if (!e) throw erro(400, "Estoque inválido.");
      await pool.query("UPDATE modelos SET qtd=qtd-$1::text,ativos=ativos-$1::text", [e.id]);
      await logMov(pool, { tipo: "admin", usuario: u.login, desc: "Estoque " + e.nome + " zerado", estoque: e.id });
    } else throw erro(400, "Ação inválida.");
    return send(res, 200, {});
  }

  /* ---- usuários ---- */
  if (rota.startsWith("/api/usuarios")) {
    exigeAdmin(u);
    const ids = (await pool.query("SELECT id FROM estoques")).rows.map((x) => x.id);
    const limpaEst = (a) => (Array.isArray(a) ? a : []).filter((x) => ids.includes(x));
    if (rota === "/api/usuarios" && met === "GET") {
      const r = await pool.query("SELECT login,nome,papel,cadastro,estoques FROM usuarios ORDER BY login");
      return send(res, 200, { usuarios: r.rows.map(pub) });
    }
    if (rota === "/api/usuarios" && met === "POST") {
      const b = await lerBody(req), l = txt(b.u, 40).toLowerCase(), nome = txt(b.nome, 80), senha = String(b.senha || "");
      if (!/^[a-z0-9._-]+$/.test(l)) throw erro(400, "Login inválido (use letras, números, ponto, hífen).");
      if (!nome || senha.length < 4 || senha.length > 100 || !PAPEIS.includes(b.papel)) throw erro(400, "Dados inválidos.");
      const h = hashSenha(senha);
      try {
        await pool.query("INSERT INTO usuarios(login,nome,papel,cadastro,estoques,salt,hash) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [l, nome, b.papel, b.papel === "admin" || (b.papel === "almox" && !!b.cadastro), JSON.stringify(limpaEst(b.estoques)), h.salt, h.hash]);
      } catch (e) { if (e.code === "23505") throw erro(409, "Esse login já existe."); throw e; }
      return send(res, 200, {});
    }
    mt = rota.match(/^\/api\/usuarios\/([a-z0-9._-]+)$/);
    if (mt && met === "PUT") {
      const b = await lerBody(req), alvo = mt[1];
      if (b.senha != null) {
        if (String(b.senha).length < 4 || String(b.senha).length > 100) throw erro(400, "Senha inválida (mín. 4).");
        const h = hashSenha(String(b.senha));
        await pool.query("UPDATE usuarios SET salt=$1,hash=$2 WHERE login=$3", [h.salt, h.hash, alvo]);
      }
      if (b.cadastro != null) await pool.query("UPDATE usuarios SET cadastro=$1 WHERE login=$2", [!!b.cadastro, alvo]);
      if (b.estoques != null) await pool.query("UPDATE usuarios SET estoques=$1 WHERE login=$2", [JSON.stringify(limpaEst(b.estoques)), alvo]);
      return send(res, 200, {});
    }
    if (mt && met === "DELETE") {
      const alvo = mt[1];
      if (alvo === u.login) throw erro(400, "Você não pode excluir o próprio usuário.");
      const adm = (await pool.query("SELECT count(*)::int AS n FROM usuarios WHERE papel='admin' AND login<>$1", [alvo])).rows[0].n;
      const t = (await pool.query("SELECT papel FROM usuarios WHERE login=$1", [alvo])).rows[0];
      if (t && t.papel === "admin" && adm < 1) throw erro(400, "Mantenha ao menos um administrador.");
      await pool.query("DELETE FROM usuarios WHERE login=$1", [alvo]);
      return send(res, 200, {});
    }
  }
  throw erro(404, "Rota não encontrada.");
}

/* ---------- servidor ---------- */
const INDEX = path.join(__dirname, "public", "index.html");
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (url.pathname === "/health") { res.writeHead(200); return res.end("ok"); }
    if (req.method !== "GET") { res.writeHead(405); return res.end(); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Cache-Control": "no-cache" });
    fs.createReadStream(INDEX).pipe(res);
  } catch (e) {
    if (e.status) return send(res, e.status, { erro: e.message });
    console.error(e); send(res, 500, { erro: "Erro interno do servidor." });
  }
});
function checaUrl() {
  const u = process.env.DATABASE_URL;
  if (!u) { console.error("DATABASE_URL não definida. Cadastre-a em Environment no Render."); process.exit(1); }
  try {
    const p = new URL(u);
    console.log("Banco: host=" + p.hostname + " | banco=" + p.pathname.slice(1) + " | usuário=" + p.username);
    if (!p.hostname.includes(".")) console.error("ATENÇÃO: o host \"" + p.hostname + "\" não parece válido. Confira a DATABASE_URL.");
  } catch (e) { console.error("DATABASE_URL inválida. Formato: postgresql://usuario:senha@host/banco?sslmode=require"); process.exit(1); }
}
checaUrl();
iniciaBanco().then(() => server.listen(PORT, () => console.log("Servidor na porta " + PORT)))
  .catch((e) => { console.error("Falha ao iniciar o banco:", e.message); process.exit(1); });
