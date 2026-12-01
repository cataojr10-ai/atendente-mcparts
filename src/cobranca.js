// Recurso 6: cobranca leve de orcamento. Quando o cliente recebeu preco e sumiu por algumas horas,
// o robo manda UMA mensagem curta perguntando se ele conseguiu ver os valores.
//
// Chave no D1 (config): cobranca_orcamento = vazio/"0" desligado (padrao) | "teste" | "1" ligado
//   teste = NAO fala com o cliente; manda para o dono (DONO_NUMERO) o que mandaria. Cada conversa aparece 1 vez.
//   1     = manda para o cliente.
// Opcional: cobranca_horas = horas de silencio antes de cobrar (padrao 3).
// Teste sem esperar: /painel/api/cobranca-teste (lista os candidatos, sem mandar nada).
//
// Regras (todas precisam ser verdadeiras):
//  - a ultima mensagem da conversa e do ROBO, com preco (R$), e o cliente nao respondeu depois
//  - passou o tempo de silencio (padrao 3 h) e menos de 20 h
//  - a loja esta aberta agora, nao e feriado, e faltam pelo menos 30 min para fechar
//  - a loja NAO falou com esse cliente nas ultimas 24 h (se a loja assumiu, o robo nao cobra)
//  - robo ligado, cliente nao bloqueado, robo nao pausado nessa conversa, nada aguardando atendente
//  - nao e "Pedido anotado" (cliente ja escolheu) e nao ja foi cobrado nos ultimos 3 dias (no maximo 1 por conversa)

import { lerCfg, modoCfg } from "./cfg.js";

const MAX_HORAS = 20;
const MAX_POR_RODADA = 3;
const TTL_COBRADO = 60 * 60 * 24 * 3;
export const MSG_COBRANCA = "Oi! Conseguiu ver os valores que te passei? Se quiser, já separo as peças pra você 😊";

function corta(t, n) {
  t = String(t || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}
// minutos desde meia-noite (Brasilia) e fim do expediente de hoje
function folgaParaFechar(f, agora) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(agora);
  const pega = (t) => (p.find((x) => x.type === t) || {}).value;
  const min = (parseInt(pega("hour"), 10) % 24) * 60 + parseInt(pega("minute"), 10);
  const fecha = pega("weekday") === "Sat" ? 13 * 60 : 18 * 60;
  return fecha - min;
}

// Candidatos agora (sem enviar nada). `horas` = silencio minimo.
export async function candidatosCobranca(env, f, horas, agora) {
  agora = agora || new Date();
  const t = agora.getTime();
  if (f.foraDoHorarioLoja(agora) || folgaParaFechar(f, agora) < 30) return [];
  const rows = (await env.DB.prepare(
    "SELECT c.tel, c.nome, c.aguardando, m.texto, m.em FROM conversas c " +
    "JOIN mensagens m ON m.id = (SELECT MAX(id) FROM mensagens WHERE tel = c.tel) " +
    "LEFT JOIN bloqueados b ON b.tel = c.tel " +
    "WHERE c.ultima_em < ?1 AND c.ultima_em > ?2 AND m.de = 'robo' AND m.texto LIKE '%R$%' AND m.em < ?1 AND m.em > ?2 AND b.tel IS NULL AND c.aguardando = 0 " +
    "AND NOT EXISTS (SELECT 1 FROM mensagens x WHERE x.tel = c.tel AND x.de = 'loja' AND x.em > ?3) " +
    "AND EXISTS (SELECT 1 FROM mensagens y WHERE y.tel = c.tel AND y.de = 'cliente' AND y.em > ?2) ORDER BY m.em"
  ).bind(t - horas * 3600000, t - MAX_HORAS * 3600000, t - 24 * 3600000).all()).results || [];
  const out = [];
  for (const x of rows) {
    if (!/^\d{8,}$/.test(String(x.tel))) continue; // so numero de cliente de verdade
    if (/^\s*PEDIDO ANOTADO/.test(f.normalizar(x.texto))) continue;
    if (!/R\$ ?\d/.test(x.texto)) continue;
    if (await f.estaPausado(env, x.tel)) continue;
    out.push({ tel: x.tel, nome: x.nome || "", texto: x.texto, em: x.em, horas: Math.round(((t - x.em) / 3600000) * 10) / 10 });
  }
  return out;
}

export async function cobrancaOrcamento(env, f) {
  const modo = await modoCfg(env, "cobranca_orcamento");
  if (modo === "off") return;
  if (!(await f.roboLigado(env))) return;
  const horas = Math.max(1, parseFloat(await lerCfg(env, "cobranca_horas")) || 3);
  const casos = await candidatosCobranca(env, f, horas);
  let feitos = 0;
  for (const c of casos) {
    if (feitos >= MAX_POR_RODADA) break;
    if (modo === "teste") {
      if (!env.DONO_NUMERO || (await env.MEMORIA.get("cobrado_teste:" + c.tel))) continue;
      await env.MEMORIA.put("cobrado_teste:" + c.tel, "1", { expirationTtl: TTL_COBRADO });
      await f.enviar(env, env.DONO_NUMERO, "🧪 TESTE de cobrança (nada foi mandado ao cliente)\nSeria enviado para " + (c.nome ? c.nome + " " : "") + "(" + c.tel + "), que recebeu preço há " + c.horas + " h e não respondeu:\n\"" + MSG_COBRANCA + "\"\nÚltima mensagem do robô: " + corta(c.texto, 100));
      feitos++;
      continue;
    }
    if (await env.MEMORIA.get("cobrado:" + c.tel)) continue;
    await env.MEMORIA.put("cobrado:" + c.tel, "1", { expirationTtl: TTL_COBRADO }); // marca antes: se o envio falhar, nao fica tentando
    const ok = await f.enviar(env, c.tel, MSG_COBRANCA);
    if (!ok) { console.log("cobranca: envio falhou", String(c.tel).slice(-4)); continue; }
    await f.registrar(env, c.tel, "robo", MSG_COBRANCA);
    const hist = await f.lerHistorico(env, c.tel);
    if (hist.length) { hist.push({ role: "assistant", content: MSG_COBRANCA, cobranca: true }); await f.salvarHistorico(env, c.tel, hist); }
    console.log("cobranca enviada", String(c.tel).slice(-4));
    feitos++;
  }
}

// Rota do painel: lista quem seria cobrado agora (nao envia). ?horas=N muda o silencio minimo so no teste.
export async function cobrancaTeste(env, f, params) {
  const horas = Math.max(0.1, parseFloat(params.get("horas")) || parseFloat(await lerCfg(env, "cobranca_horas")) || 3);
  const casos = await candidatosCobranca(env, f, horas);
  return {
    modo: await modoCfg(env, "cobranca_orcamento"),
    horas_de_silencio: horas,
    loja_aberta_agora: !f.foraDoHorarioLoja(),
    mensagem: MSG_COBRANCA,
    candidatos: casos.map((c) => ({ tel: c.tel, nome: c.nome, horas_sem_resposta: c.horas, ultima_do_robo: corta(c.texto, 100) })),
    nota: "Só aparece quem atende todas as regras (loja aberta, 30 min antes de fechar, loja não falou com o cliente nas últimas 24 h, não bloqueado/pausado/aguardando).",
  };
}
