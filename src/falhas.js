// Recurso 7: registro das falhas da IA (e das partes que dependem dela) no banco, para aparecerem no resumo e no painel.
// Antes essas falhas so apareciam nos logs do Cloudflare (que somem). Agora ficam na tabela falhas_ia do D1.
// Nao guarda a conversa inteira: so tipo, detalhe do erro e o comeco da mensagem do cliente (para achar o caso).

let pronto = false;
async function preparar(env) {
  if (pronto) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS falhas_ia (id INTEGER PRIMARY KEY AUTOINCREMENT, tel TEXT NOT NULL DEFAULT '', tipo TEXT NOT NULL, detalhe TEXT NOT NULL DEFAULT '', msg TEXT NOT NULL DEFAULT '', em INTEGER NOT NULL)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS falhas_ia_em ON falhas_ia (em)"),
  ]);
  pronto = true;
}

// Tipos usados: claude_api, ferramenta, foto, audio, resposta_vazia, resposta_vazada, rodadas_esgotadas, webhook
export async function registrarFalha(env, tel, tipo, detalhe) {
  try {
    console.log("falha ia:", tipo, String(detalhe || "").slice(0, 200));
    if (!env.DB) return;
    await preparar(env);
    await env.DB.prepare("INSERT INTO falhas_ia (tel, tipo, detalhe, msg, em) VALUES (?, ?, ?, ?, ?)")
      .bind(String(tel || ""), String(tipo).slice(0, 40), String((detalhe && detalhe.message) || detalhe || "").slice(0, 400), String(env.__ctx || "").slice(0, 120), Date.now()).run();
  } catch (e) { console.log("erro: registrar falha", e && e.message); }
}

function inicioDoDia(dia) {
  const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  if (!dia || !/^\d{4}-\d{2}-\d{2}$/.test(dia)) dia = hoje;
  const [a, m, d] = dia.split("-").map(Number);
  return { dia, ini: Date.UTC(a, m - 1, d, 3, 0, 0) }; // 00:00 de Brasilia (UTC-3)
}
function hm(ms) {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
}

// Resumo das falhas do dia: total, por tipo e os ultimos casos
export async function falhasDoDia(env, dia, maxCasos) {
  await preparar(env);
  const { dia: d, ini } = inicioDoDia(dia);
  const rows = (await env.DB.prepare("SELECT tel, tipo, detalhe, msg, em FROM falhas_ia WHERE em >= ? AND em < ? ORDER BY em DESC").bind(ini, ini + 86400000).all()).results || [];
  const porTipo = {};
  for (const x of rows) porTipo[x.tipo] = (porTipo[x.tipo] || 0) + 1;
  return {
    dia: d,
    total: rows.length,
    por_tipo: Object.keys(porTipo).map((k) => k + ": " + porTipo[k]),
    casos: rows.slice(0, maxCasos || 15).map((x) => ({ hora: hm(x.em), tel: String(x.tel).slice(-4), tipo: x.tipo, detalhe: x.detalhe, msg: x.msg })),
  };
}

// Quantas falhas hoje (para o aviso no topo do painel)
export async function falhasHoje(env) {
  try { return (await falhasDoDia(env, null, 1)).total; } catch (e) { return 0; }
}
