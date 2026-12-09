# Controle de Estoque — Toners, Cilindros e Tintas

Aplicação web (Node.js + PostgreSQL) com login, Almoxarifado, NTI, histórico e usuários.
Abre em qualquer navegador, sem precisar de conta do Claude.

## Como colocar no ar (grátis): Neon (banco) + Render (site)

### 1) Banco de dados — Neon (neon.tech)
1. Crie uma conta gratuita e um projeto novo.
2. Copie a **connection string** (começa com `postgresql://...`).

### 2) Código no GitHub
1. Crie um repositório (pode ser privado) e envie estes arquivos:
   `server.js`, `package.json`, `public/index.html` e `README.md`.

### 3) Site — Render (render.com)
1. **New → Web Service** e conecte o repositório.
2. Runtime: **Node** · Build Command: `npm install` · Start Command: `npm start` · Plano: **Free**.
3. Em **Environment**, adicione:
   - `DATABASE_URL` = a connection string do Neon
   - `SESSION_SECRET` = um texto longo e aleatório (ex.: 40 caracteres)
4. Faça o deploy. O Render gera o endereço público (`https://seu-app.onrender.com`).

As tabelas e os usuários padrão são criados automaticamente no primeiro start.

## Usuários padrão (troque as senhas no primeiro acesso, na aba USUÁRIOS)
| Usuário | Senha | Acesso |
|---|---|---|
| admin | 123456 | Tudo + usuários + cadastro de modelos |
| almoxarifado | 123456 | Almoxarifado + cadastro de modelos |
| almox2 | almox123 | Almoxarifado (requisições) |
| nti | nti123 | Estoque NTI (retiradas) |

## Observações
- O plano gratuito do Render "dorme" após ~15 min sem uso: o primeiro acesso pode levar cerca de 1 minuto. Os dados ficam salvos no Neon e não se perdem.
- Alerta de estoque baixo: 10 unidades ou menos (por cor, nas tintas; kit = 1 de cada cor).
- Requisição e retirada exigem o nome de quem requisitou/retirou; tudo fica no Histórico (exportável em CSV).
- Os dados que já estão na versão do Claude não são migrados automaticamente; recadastre os modelos aqui.
