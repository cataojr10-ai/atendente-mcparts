// Recurso 5: avisa o cliente quando a peca que ele pediu (e o robo disse "nao temos") volta a ter estoque.
//
// Como funciona (sem chaves do GestaoClick no worker): quando o robo diz "nao temos", a busca vai para a lista de
// espera (tabela espera_peca). A cada ~30 min o Cron refaz a MESMA consulta pela ponte (a mesma que o robo usa para
// responder o cliente). Se agora a ponte acha a peca com estoque, o cliente recebe a lista com precos.
// So da certo para o que a ponte enxerga: peca zerada que volta ao estoque ou peca nova cadastrada com estoque.
//
// Chave no D1 (config): aviso_volta_estoque = vazio/"0" desligado (padrao) | "teste" | "1" ligado
//   teste = NAO fala com o cliente; manda para o dono (DONO_NUMERO) o que mandaria (1 vez por pedido).
// Teste sem esperar: /painel/api/volta-estoque-teste (lista a espera e o que ja voltou; ?conferir=1 refaz as consultas agora).
//
// Regras: so avisa com a loja aberta; so pedidos dos ultimos 14 dias; 1 aviso por pedido; no maximo 1 aviso por cliente por dia;
// nao avisa bloqueado, nem quem esta com o robo pausado ou aguardando atendente; no maximo 4 avisos por rodada.

import { lerCfg, modoCfg } from "./cfg.js";

const DIAS_VALIDADE = 14;
const INTERVALO_CONFERIR_S = 30 * 60;
const MAX_GRUPOS = 12;     // consultas a ponte por rodada
const MAX_AVISOS = 4;

let pronto = false;
async function preparar(env) {
  if (pronto) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS espera_peca (id INTEGER PRIMARY KEY AUTOINCREMENT, tel TEXT NOT NULL, busca TEXT NOT NULL, tipo TEXT NOT NULL DEFAULT '', ctx TEXT NOT NULL DEFAULT '', motivo TEXT NOT NULL DEFAULT '', criado INTEGER NOT NULL, avisado INTEGER NOT NULL DEFAULT 0, avisado_em INTEGER NOT NULL DEFAULT 0, teste_visto INTEGER NOT NULL DEFAULT 0)"),
    env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS espera_peca_unico ON espera_peca (tel, busca, tipo)"),
  ]);
  pronto = true;
}

// Chamado quando o robo diz "nao temos" (junto de registrarBusca). So clientes de verdade.
export async function registrarEspera(env, tel, busca, tipo, ctx, motivo) {
  try {
    tel = String(tel || "");
    if (!env.DB || !/^\d{8,}$/.test(tel) || !String(busca || "").trim()) return;
    await preparar(env);
    await env.DB.prepare("INSERT INTO espera_peca (tel, busca, tipo, ctx, motivo, criado) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(tel, busca, tipo) DO UPDATE SET criado = ?6, avisado = 0, avisado_em = 0, teste_visto = 0, ctx = ?4, motivo = ?5 WHERE avisado_em < ?7")
      .bind(tel, String(busca).slice(0, 120), String(tipo || "").slice(0, 40), String(ctx || "").slice(0, 300), String(motivo || "").slice(0, 30), Date.now(), Date.now() - 24 * 3600000).run();
  } catch (e) { console.log("erro: registrar espera", e && e.message); }
}

function textoAviso(opcoes) {
  const linhas = opcoes.slice(0, 5);
  return "Boa notícia! A peça que você procurou chegou 😊\n" + linhas.join("\n") + "\nQuer que eu separe pra você?";
}

// Refaz a consulta de cada busca em espera (agrupando iguais). Retorna [{ grupo, opcoes }] dos que voltaram.
export async function conferirEspera(env, f, limite) {
  await preparar(env);
  const t = Date.now();
  const rows = (await env.DB.prepare("SELECT id, tel, busca, tipo, ctx FROM espera_peca WHERE avisado = 0 AND criado > ? ORDER BY criado LIMIT 200").bind(t - DIAS_VALIDADE * 86400000).all()).results || [];
  const grupos = new Map();
  for (const r of rows) {
    const k = r.busca.toUpperCase() + "|" + r.tipo.toUpperCase();
    if (!grupos.has(k)) grupos.set(k, { busca: r.busca, tipo: r.tipo, ctx: r.ctx, itens: [] });
    grupos.get(k).itens.push(r);
  }
  const voltaram = [];
  let n = 0;
  for (const g of grupos.values()) {
    if (n++ >= (limite || MAX_GRUPOS)) break;
    try {
      env.__ctx = g.ctx; env.__tel = "";
      const j = await f.buscarEstoqueBase(g.busca, g.tipo, env);
      if (j && j.disponivel && Array.isArray(j.opcoes) && j.opcoes.length) voltaram.push({ grupo: g, opcoes: j.opcoes });
    } catch (e) { console.log("volta estoque: consulta falhou", g.busca, e && e.message); }
  }
  return voltaram;
}

export async function avisoVoltaEstoque(env, f) {
  const modo = await modoCfg(env, "aviso_volta_estoque");
  if (modo === "off") return;
  if (f.foraDoHorarioLoja()) return;
  if (!(await f.roboLigado(env))) return;
  if (await env.MEMORIA.get("espera:conferiu")) return; // so a cada ~30 min
  await env.MEMORIA.put("espera:conferiu", "1", { expirationTtl: INTERVALO_CONFERIR_S });
  const voltaram = await conferirEspera(env, f);
  let avisos = 0;
  for (const v of voltaram) {
    for (const it of v.grupo.itens) {
      if (avisos >= MAX_AVISOS) return;
      const tel = it.tel;
      if (await f.bloqueado(env, tel)) continue;
      if (await f.estaPausado(env, tel)) continue; // loja/atendente cuidando: tenta na proxima rodada
      const c = await env.DB.prepare("SELECT aguardando FROM conversas WHERE tel = ?").bind(tel).first();
      if (c && c.aguardando) continue;
      if (await env.MEMORIA.get("aviso_estoque:" + tel + ":" + f.dataSP())) continue; // 1 por cliente por dia
      const msg = textoAviso(v.opcoes);
      if (modo === "teste") {
        if (!env.DONO_NUMERO) continue;
        const ja = await env.DB.prepare("SELECT teste_visto FROM espera_peca WHERE id = ?").bind(it.id).first();
        if (ja && ja.teste_visto) continue;
        await env.DB.prepare("UPDATE espera_peca SET teste_visto = 1 WHERE id = ?").bind(it.id).run();
        await f.enviar(env, env.DONO_NUMERO, "🧪 TESTE aviso de peça de volta (nada foi mandado ao cliente)\nCliente (" + tel + ") pediu \"" + v.grupo.busca + "\" " + v.grupo.tipo + " e o robô disse que não tinha. Agora tem:\n" + v.opcoes.slice(0, 5).join("\n"));
        avisos++;
        continue;
      }
      await env.DB.prepare("UPDATE espera_peca SET avisado = 1, avisado_em = ? WHERE id = ?").bind(Date.now(), it.id).run(); // marca antes: se falhar o envio, nao repete
      const ok = await f.enviar(env, tel, msg);
      if (!ok) { console.log("volta estoque: envio falhou", String(tel).slice(-4)); continue; }
      await env.MEMORIA.put("aviso_estoque:" + tel + ":" + f.dataSP(), "1", { expirationTtl: 60 * 60 * 24 });
      await f.registrar(env, tel, "robo", msg);
      const hist = await f.lerHistorico(env, tel);
      if (hist.length) { hist.push({ role: "assistant", content: msg }); await f.salvarHistorico(env, tel, hist); }
      console.log("aviso volta estoque", String(tel).slice(-4), v.grupo.busca);
      avisos++;
    }
  }
}

// Rota do painel: mostra a lista de espera; com conferir=1 refaz as consultas agora (nao envia nada).
export async function voltaEstoqueTeste(env, f, params) {
  await preparar(env);
  const t = Date.now();
  const rows = (await env.DB.prepare("SELECT tel, busca, tipo, motivo, criado, avisado FROM espera_peca WHERE criado > ? ORDER BY criado DESC LIMIT 100").bind(t - DIAS_VALIDADE * 86400000).all()).results || [];
  const r = {
    modo: await modoCfg(env, "aviso_volta_estoque"),
    em_espera: rows.filter((x) => !x.avisado).length,
    ja_avisados: rows.filter((x) => x.avisado).length,
    pedidos: rows.slice(0, 40).map((x) => ({ tel_final: String(x.tel).slice(-4), busca: x.busca, tipo: x.tipo, motivo: x.motivo, ha_horas: Math.round((t - x.criado) / 3600000), avisado: !!x.avisado })),
  };
  if (params.get("conferir") === "1") {
    const v = await conferirEspera(env, f, 40);
    r.voltaram_agora = v.map((x) => ({ busca: x.grupo.busca, tipo: x.grupo.tipo, clientes: x.grupo.itens.length, opcoes: x.opcoes.slice(0, 5) }));
  }
  return r;
}
