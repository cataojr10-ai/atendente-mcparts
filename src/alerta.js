// Recurso 1: alerta no WhatsApp do dono quando um cliente fica mais de 10 min sem resposta.
// "Sem resposta" = a ultima mensagem da conversa e do cliente (nem o robo nem a loja responderam depois).
// Chave no D1 (config): alerta_sem_resposta = "0" desliga; qualquer outro valor (ou vazio) = ligado.
// Numero do dono: variavel DONO_NUMERO do worker (a mesma do aviso "🔔 Cliente precisa de atendimento").
// Teste sem esperar: /painel/api/alerta-teste (so mostra) ou /painel/api/alerta-teste?enviar=1 (manda de verdade).

import { lerCfg } from "./cfg.js";

const MIN_PADRAO = 10;      // minutos esperando antes de avisar
const JANELA_MS = 2 * 60 * 60 * 1000; // ignora conversas paradas ha mais de 2 h (nao e mais "agora")
const MAX_POR_AVISO = 6;

function corta(t, n) {
  t = String(t || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

// Conversas esperando resposta ha pelo menos `min` minutos (so durante o horario da loja)
export async function conversasSemResposta(env, f, min, agora) {
  agora = agora || Date.now();
  if (f.foraDoHorarioLoja(new Date(agora))) return [];
  const rows = (await env.DB.prepare(
    "SELECT c.tel, c.nome, m.texto, m.em FROM conversas c " +
    "JOIN mensagens m ON m.id = (SELECT MAX(id) FROM mensagens WHERE tel = c.tel) " +
    "LEFT JOIN bloqueados b ON b.tel = c.tel " +
    "WHERE c.ultima_em < ?1 AND c.ultima_em > ?2 AND m.de = 'cliente' AND m.em < ?1 AND m.em > ?2 AND b.tel IS NULL ORDER BY m.em"
  ).bind(agora - min * 60000, agora - JANELA_MS).all()).results || [];
  const dono = String(f.donoNumero || "").replace(/[^0-9]/g, "");
  const out = [];
  for (const x of rows) {
    if (dono && String(x.tel) === dono) continue;
    if (f.foraDoHorarioLoja(new Date(x.em))) continue; // mensagem da noite/feriado: o aviso "recebemos sua mensagem" ja cobre
    const n = f.normalizar(x.texto);
    const soLetras = n.replace(/\[(FIGURINHA|FOTO)\]/g, " ").replace(/[^A-Z ,!?.]/g, " ").replace(/\s+/g, " ").trim();
    if (/\[FIGURINHA\]/.test(n) && !/\d/.test(n)) continue;
    if (!soLetras && !/\d/.test(n) && !/\[FOTO\]/.test(n)) continue; // so emoji
    if ((f.SO_OK.test(soLetras) || f.SO_SAUDACAO.test(soLetras)) && !/\[FOTO\]/.test(n) && !/\d/.test(n)) continue; // "obrigado", "ok", "boa tarde"
    out.push({ tel: x.tel, nome: x.nome || "", texto: x.texto, em: x.em, minutos: Math.round((agora - x.em) / 60000) });
  }
  return out;
}

export function textoDoAlerta(casos) {
  const l = ["⏰ " + (casos.length === 1 ? "Cliente sem resposta" : casos.length + " clientes sem resposta")];
  for (const c of casos.slice(0, MAX_POR_AVISO)) {
    l.push("• " + (c.nome ? c.nome + " " : "") + "(" + c.tel + ") há " + c.minutos + " min: \"" + corta(c.texto, 70) + "\"");
  }
  if (casos.length > MAX_POR_AVISO) l.push("… e mais " + (casos.length - MAX_POR_AVISO));
  return l.join("\n");
}

// Roda a cada 2 min no Cron. Avisa uma vez por mensagem esperando.
export async function alertaSemResposta(env, f) {
  const ligado = String((await lerCfg(env, "alerta_sem_resposta")) || "1").trim() !== "0";
  if (!ligado) return;
  if (!env.DONO_NUMERO) { console.log("alerta sem resposta: falta DONO_NUMERO"); return; }
  f.donoNumero = env.DONO_NUMERO;
  const casos = await conversasSemResposta(env, f, MIN_PADRAO);
  const novos = [];
  for (const c of casos) if (!(await env.MEMORIA.get("alerta1:" + c.tel + ":" + c.em))) novos.push(c);
  if (!novos.length) return;
  const ok = await f.enviar(env, env.DONO_NUMERO, textoDoAlerta(novos));
  if (!ok) { console.log("alerta sem resposta: envio falhou"); return; }
  for (const c of novos) await env.MEMORIA.put("alerta1:" + c.tel + ":" + c.em, "1", { expirationTtl: 60 * 60 * 24 });
  console.log("alerta sem resposta enviado", novos.length);
}

// Rota do painel: mostra (ou, com enviar=1, manda) o alerta agora. ?min=N muda os minutos so neste teste.
export async function alertaTeste(env, f, params) {
  f.donoNumero = env.DONO_NUMERO;
  const min = Math.max(0, parseInt(params.get("min"), 10) || MIN_PADRAO);
  const casos = await conversasSemResposta(env, f, min);
  const r = {
    minutos: min,
    ligado: String((await lerCfg(env, "alerta_sem_resposta")) || "1").trim() !== "0",
    dono_configurado: !!env.DONO_NUMERO,
    loja_aberta_agora: !f.foraDoHorarioLoja(),
    casos: casos.map((c) => ({ tel: c.tel, nome: c.nome, minutos: c.minutos, texto: corta(c.texto, 80) })),
    texto: casos.length ? textoDoAlerta(casos) : "(nenhum cliente esperando)",
  };
  if (params.get("enviar") === "1") {
    if (!env.DONO_NUMERO) r.enviado = "não: falta a variável DONO_NUMERO no worker";
    else r.enviado = casos.length ? !!(await f.enviar(env, env.DONO_NUMERO, textoDoAlerta(casos))) : "não: ninguém esperando";
  }
  return r;
}
