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
const TIPOS = ["toner", "cilindro", "tinta"];
const PAPEIS = ["admin", "almox", "nti"];
const DEFAULTS = [
  { u: "admin", nome: "Administrador", papel: "admin", cadastro: true, senha: "123456" },
  { u: "almoxarifado", nome: "Almoxarifado (cadastro)", papel: "almox", cadastro: true, senha: "123456" },
  { u: "almox2", nome: "Almoxarifado (operação)", papel: "almox", cadastro: false, senha: "almox123" },
  { u: "nti", nome: "NTI", papel: "nti", cadastro: false, senha: "nti123" }
];

/* ---------- utilidades ---------- */
const erro = (status, msg) => { const e = new Error(msg); e.status = status; return e; };
const txt = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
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
const pub = (u) => ({ u: u.login, nome: u.nome, papel: u.papel, cadastro: u.papel === "admin" || !!u.cadastro });
const podeCadastro = (u) => u.papel === "admin" || u.cadastro;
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
  "INSERT INTO movimentos(ts,tipo,modelo,descr,quem,usuario,obs) VALUES($1,$2,$3,$4,$5,$6,$7)",
  [Date.now(), m.tipo, m.modelo, m.desc, m.quem || null, m.usuario, m.obs || null]);

/* ---------- banco ---------- */
async function iniciaBanco() {
  await pool.query(`CREATE TABLE IF NOT EXISTS usuarios(login text PRIMARY KEY,nome text NOT NULL,papel text NOT NULL,cadastro boolean NOT NULL DEFAULT false,salt text NOT NULL,hash text NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS modelos(id serial PRIMARY KEY,tipo text NOT NULL,modelo text NOT NULL,compat text NOT NULL DEFAULT '',a jsonb NOT NULL,n jsonb NOT NULL,criado bigint NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS movimentos(id serial PRIMARY KEY,ts bigint NOT NULL,tipo text NOT NULL,modelo text NOT NULL,descr text NOT NULL,quem text,usuario text,obs text)`);
  const c = await pool.query("SELECT count(*)::int AS n FROM usuarios");
  if (c.rows[0].n === 0) {
    for (const d of DEFAULTS) {
      const h = hashSenha(d.senha);
      await pool.query("INSERT INTO usuarios(login,nome,papel,cadastro,salt,hash) VALUES($1,$2,$3,$4,$5,$6)", [d.u, d.nome, d.papel, d.cadastro, h.salt, h.hash]);
    }
    console.log("Usuários padrão criados. Troque as senhas na aba USUÁRIOS.");
  }
}

/* ---------- regras de estoque ---------- */
async function cadastraModelo(u, b) {
  const tipo = txt(b.tipo, 20), modelo = txt(b.modelo, 80), compat = txt(b.compat, 160);
  const qtd = parseInt(b.qtd, 10);
  if (!TIPOS.includes(tipo) || !modelo) throw erro(400, "Informe tipo e modelo.");
  if (!(qtd >= 0) || qtd > 100000) throw erro(400, "Quantidade inválida.");
  const cor = tipo === "tinta" ? txt(b.cor || "kit", 20) : "u";
  const ks = tipo === "tinta" ? (cor === "kit" ? CORES : CORES.includes(cor) ? [cor] : null) : ["u"];
  if (!ks) throw erro(400, "Cor inválida.");
  return comTransacao(async (c) => {
    const r = await c.query("SELECT * FROM modelos WHERE tipo=$1 AND lower(modelo)=lower($2) FOR UPDATE", [tipo, modelo]);
    const ex = r.rows[0];
    const a = ex ? { ...ex.a } : {}, n = ex ? { ...ex.n } : {};
    ks.forEach((k) => { a[k] = (a[k] || 0) + qtd; if (n[k] == null) n[k] = 0; });
    if (tipo === "tinta") CORES.forEach((k) => { if (a[k] == null) a[k] = 0; if (n[k] == null) n[k] = 0; });
    if (ex) await c.query("UPDATE modelos SET a=$1,n=$2,compat=$3 WHERE id=$4", [a, n, compat || ex.compat, ex.id]);
    else await c.query("INSERT INTO modelos(tipo,modelo,compat,a,n,criado) VALUES($1,$2,$3,$4,$5,$6)", [tipo, modelo, compat, a, n, Date.now()]);
    if (qtd > 0) await logMov(c, { tipo: "entrada", modelo: ex ? ex.modelo : modelo, usuario: u.login,
      desc: qtd + " un." + (tipo === "tinta" ? " (" + (cor === "kit" ? "kit completo" : cor) + ")" : "") });
    return { existia: !!ex };
  });
}
async function mover(u, kind, b) {
  const id = parseInt(b.id, 10), qtd = parseInt(b.qtd, 10), quem = txt(b.quem, 80), obs = txt(b.obs, 200);
  if (!(id > 0) || !(qtd >= 1) || qtd > 100000) throw erro(400, "Dados inválidos.");
  if (quem.length < 3) throw erro(400, "Informe o nome de quem " + (kind === "req" ? "requisitou" : "retirou") + ".");
  return comTransacao(async (c) => {
    const r = await c.query("SELECT * FROM modelos WHERE id=$1 FOR UPDATE", [id]);
    const m = r.rows[0];
    if (!m) throw erro(404, "Modelo não encontrado.");
    const a = { ...m.a }, n = { ...m.n }, from = kind === "req" ? a : n;
    const isT = m.tipo === "tinta", cor = isT ? txt(b.cor || "kit", 20) : "u";
    const ks = isT ? (cor === "kit" ? CORES : CORES.includes(cor) ? [cor] : null) : ["u"];
    if (!ks) throw erro(400, "Cor inválida.");
    for (const k of ks) if ((from[k] || 0) < qtd) throw erro(400, "Quantidade maior que o disponível" + (isT ? " (" + k + ")" : "") + ".");
    for (const k of ks) { from[k] -= qtd; if (kind === "req") n[k] = (n[k] || 0) + qtd; }
    await c.query("UPDATE modelos SET a=$1,n=$2 WHERE id=$3", [a, n, id]);
    await logMov(c, { tipo: kind, modelo: m.modelo, quem, usuario: u.login, obs,
      desc: qtd + (isT ? (cor === "kit" ? " kit(s)" : " un. " + cor) : " un.") });
    return {};
  });
}

/* ---------- API ---------- */
async function api(req, res, url) {
  const rota = url.pathname, met = req.method;
  if (rota === "/api/login" && met === "POST") {
    const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?";
    if (limitaLogin(String(ip).split(",")[0])) throw erro(429, "Muitas tentativas. Aguarde alguns minutos.");
    const b = await lerBody(req);
    const r = await pool.query("SELECT * FROM usuarios WHERE lower(login)=lower($1)", [txt(b.u, 60)]);
    const u = r.rows[0];
    if (!u || !confere(String(b.senha || ""), u)) throw erro(401, "Usuário ou senha inválidos.");
    return send(res, 200, { token: criaToken(u.login), user: pub(u) });
  }
  const login = leToken((req.headers.authorization || "").replace(/^Bearer /, ""));
  const ur = login ? await pool.query("SELECT * FROM usuarios WHERE login=$1", [login]) : { rows: [] };
  const u = ur.rows[0];
  if (!u) throw erro(401, "Sessão expirada. Entre novamente.");

  if (rota === "/api/me" && met === "GET") return send(res, 200, { user: pub(u) });
  if (rota === "/api/dados" && met === "GET") {
    const m = await pool.query("SELECT id,tipo,modelo,compat,a,n FROM modelos ORDER BY tipo,modelo");
    const v = await pool.query("SELECT ts,tipo,modelo,descr AS \"desc\",quem,usuario,obs FROM movimentos ORDER BY ts DESC LIMIT 500");
    return send(res, 200, { modelos: m.rows, movimentos: v.rows.map((x) => ({ ...x, ts: Number(x.ts) })) });
  }
  if (rota === "/api/modelos" && met === "POST") {
    if (!podeCadastro(u)) throw erro(403, "Sem permissão para cadastrar modelos.");
    return send(res, 200, await cadastraModelo(u, await lerBody(req)));
  }
  let mt = rota.match(/^\/api\/modelos\/(\d+)$/);
  if (mt && met === "DELETE") {
    if (!podeCadastro(u)) throw erro(403, "Sem permissão.");
    await pool.query("DELETE FROM modelos WHERE id=$1", [mt[1]]);
    return send(res, 200, {});
  }
  if (rota === "/api/requisicao" && met === "POST") {
    if (u.papel === "nti") throw erro(403, "Sem permissão para requisitar.");
    return send(res, 200, await mover(u, "req", await lerBody(req)));
  }
  if (rota === "/api/retirada" && met === "POST") {
    if (u.papel === "almox") throw erro(403, "Sem permissão para retirar.");
    return send(res, 200, await mover(u, "ret", await lerBody(req)));
  }

  /* usuários: somente admin */
  if (rota.startsWith("/api/usuarios")) {
    if (u.papel !== "admin") throw erro(403, "Somente o administrador gerencia usuários.");
    if (rota === "/api/usuarios" && met === "GET") {
      const r = await pool.query("SELECT login,nome,papel,cadastro FROM usuarios ORDER BY login");
      return send(res, 200, { usuarios: r.rows.map(pub) });
    }
    if (rota === "/api/usuarios" && met === "POST") {
      const b = await lerBody(req), l = txt(b.u, 40).toLowerCase(), nome = txt(b.nome, 80), senha = String(b.senha || "");
      if (!/^[a-z0-9._-]+$/.test(l)) throw erro(400, "Login inválido (use letras, números, ponto, hífen).");
      if (!nome || senha.length < 4 || senha.length > 100 || !PAPEIS.includes(b.papel)) throw erro(400, "Dados inválidos.");
      const h = hashSenha(senha);
      try {
        await pool.query("INSERT INTO usuarios(login,nome,papel,cadastro,salt,hash) VALUES($1,$2,$3,$4,$5,$6)",
          [l, nome, b.papel, b.papel === "admin" || !!b.cadastro, h.salt, h.hash]);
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
      return send(res, 200, {});
    }
    if (mt && met === "DELETE") {
      const alvo = mt[1];
      if (alvo === u.login) throw erro(400, "Você não pode excluir o próprio usuário.");
      const adm = await pool.query("SELECT count(*)::int AS n FROM usuarios WHERE papel='admin' AND login<>$1", [alvo]);
      const t = await pool.query("SELECT papel FROM usuarios WHERE login=$1", [alvo]);
      if (t.rows[0] && t.rows[0].papel === "admin" && adm.rows[0].n < 1) throw erro(400, "Mantenha ao menos um administrador.");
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
iniciaBanco().then(() => server.listen(PORT, () => console.log("Servidor na porta " + PORT)))
  .catch((e) => { console.error("Falha ao iniciar o banco:", e.message); process.exit(1); });
