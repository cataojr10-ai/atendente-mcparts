// Le uma chave da tabela config do D1 (texto) ou null. Usado pelas tarefas agendadas.
export async function lerCfg(env, chave) {
  try {
    const r = await env.DB.prepare("SELECT valor FROM config WHERE chave = ?").bind(chave).first();
    return r ? String(r.valor) : null;
  } catch (e) {
    return null;
  }
}

// Modo de um recurso: "off" (padrao, vazio ou "0"), "teste" (nao fala com clientes, so avisa o dono) ou "on" ("1").
export async function modoCfg(env, chave, padrao) {
  const v = String((await lerCfg(env, chave)) || "").trim().toLowerCase();
  if (!v) return padrao || "off";
  if (v === "1" || v === "on" || v === "ligado") return "on";
  if (v === "teste") return "teste";
  return "off";
}
