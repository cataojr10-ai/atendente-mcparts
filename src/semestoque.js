// Quando o robo diz "nao temos", registra POR QUE: a peca nao tem cadastro nenhum no GestaoClick
// ("sem_cadastro") ou esta cadastrada com estoque zerado ("estoque_zerado"). A consulta aqui ignora o estoque.
// Rota do painel: GET /painel/api/sem-estoque?dia=AAAA-MM-DD  (mesma senha do painel)

let pronto = false;
async function preparar(env) {
  if (pronto) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS buscas_sem_estoque (id INTEGER PRIMARY KEY AUTOINCREMENT, tel TEXT NOT NULL DEFAULT '', busca TEXT NOT NULL, tipo TEXT NOT NULL DEFAULT '', motivo TEXT NOT NULL, detalhe TEXT NOT NULL DEFAULT '', em INTEGER NOT NULL)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS buscas_sem_estoque_em ON buscas_sem_estoque (em)"),
  ]);
  pronto = true;
}

// Classifica uma busca que nao achou nada com estoque. `ferr` traz as funcoes de busca do worker.
// Retorna { motivo, detalhe }:
//  sem_cadastro      nenhum produto ativo com esse modelo/peca (nem com estoque, nem zerado)
//  estoque_zerado    existe cadastro dessa peca, mas sem estoque
//  outra_variante    existe cadastro com estoque, mas o filtro (cor, versao, aro...) descartou
//  indeterminado     nao deu para consultar o cadastro (sem token do GestaoClick, erro da API)
export async function classificar(busca, tipo, env, ferr) {
  if (!env.GC_ACCESS_TOKEN || !env.GC_SECRET_TOKEN) return { motivo: "indeterminado", detalhe: "worker sem GC_ACCESS_TOKEN/GC_SECRET_TOKEN" };
  try {
    const termosTipo = ferr.termosDoTipo(tipo);
    const palavras = ferr.palavras(busca);
    let prods = ferr.filtrarPorPalavras(await ferr.consultarGC(palavras.join(" "), env), busca);
    if (!prods.length && palavras.length > 1) {
      const maior = palavras.map(ferr.singular).sort((a, b) => b.length - a.length)[0];
      prods = ferr.filtrarPorPalavras(await ferr.consultarGC(maior, env), busca);
    }
    const doTipo = prods.filter((p) => !termosTipo || termosTipo.some((t) => ferr.normalizar(p.nome).includes(t)));
    const nomes = (l) => l.slice(0, 4).map((p) => String(p.nome).replace(/\s+/g, " ").trim()).join(" | ");
    if (!doTipo.length) {
      return { motivo: "sem_cadastro", detalhe: prods.length ? "modelo cadastrado so com outras pecas: " + nomes(prods) : "" };
    }
    if (ferr.montarItens(doTipo, null).length) return { motivo: "outra_variante", detalhe: "cadastrado com estoque: " + nomes(doTipo) };
    return { motivo: "estoque_zerado", detalhe: nomes(doTipo) };
  } catch (e) {
    return { motivo: "indeterminado", detalhe: "erro: " + String((e && e.message) || e).slice(0, 80) };
  }
}

export async function registrarBusca(env, tel, busca, tipo, r) {
  try {
    console.log("sem estoque:", r.motivo, JSON.stringify(busca), tipo || "", r.detalhe || "");
    if (!env.DB) return;
    await preparar(env);
    await env.DB.prepare("INSERT INTO buscas_sem_estoque (tel, busca, tipo, motivo, detalhe, em) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(String(tel || ""), String(busca || "").slice(0, 120), String(tipo || "").slice(0, 40), r.motivo, String(r.detalhe || "").slice(0, 400), Date.now()).run();
  } catch (e) { console.log("erro: registrar busca sem estoque", e && e.message); }
}

// Relatorio do dia: pecas agrupadas por busca. `pecas_para_comprar` = so as sem cadastro nenhum.
export async function relatorioSemEstoque(env, dia) {
  await preparar(env);
  const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  if (!dia || !/^\d{4}-\d{2}-\d{2}$/.test(dia)) dia = hoje;
  const [a, m, d] = dia.split("-").map(Number);
  const ini = Date.UTC(a, m - 1, d, 3, 0, 0);
  const rows = (await env.DB.prepare("SELECT tel, busca, tipo, motivo, detalhe, em FROM buscas_sem_estoque WHERE em >= ? AND em < ? ORDER BY em").bind(ini, ini + 86400000).all()).results || [];
  const grupos = new Map();
  for (const x of rows) {
    const k = x.motivo + "|" + x.busca.toUpperCase() + "|" + x.tipo.toUpperCase();
    let g = grupos.get(k);
    if (!g) { g = { motivo: x.motivo, busca: x.busca, tipo: x.tipo, detalhe: x.detalhe, pedidos: 0, _tels: new Set() }; grupos.set(k, g); }
    g.pedidos++; g._tels.add(x.tel);
  }
  const lista = [...grupos.values()].map((g) => ({ motivo: g.motivo, busca: g.busca, tipo: g.tipo, detalhe: g.detalhe, pedidos: g.pedidos, clientes: g._tels.size }))
    .sort((p, q) => q.pedidos - p.pedidos);
  const contar = (mt) => rows.filter((x) => x.motivo === mt).length;
  return {
    dia,
    total_buscas_sem_estoque: rows.length,
    por_motivo: { sem_cadastro: contar("sem_cadastro"), estoque_zerado: contar("estoque_zerado"), outra_variante: contar("outra_variante"), indeterminado: contar("indeterminado") },
    pecas_para_comprar: lista.filter((g) => g.motivo === "sem_cadastro"),
    estoque_zerado: lista.filter((g) => g.motivo === "estoque_zerado"),
    outros: lista.filter((g) => g.motivo === "outra_variante" || g.motivo === "indeterminado"),
    nota: "sem_cadastro = nenhum produto ATIVO no GestaoClick (produtos inativos nao entram). 'busca' e o texto que o robo consultou, ja interpretado; confira com a conversa se parecer estranho. Buscas anteriores a esta funcao nao estao aqui.",
  };
}
