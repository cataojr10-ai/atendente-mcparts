// Tarefas que rodam sozinhas, de tempos em tempos (Cron Trigger do Cloudflare, ver wrangler.toml).
// O worker.js chama rodarAgendado() a cada execucao e passa `f` com as funcoes do robo que as tarefas usam.
// Cada recurso novo acrescenta UMA linha de import e UMA linha de tarefa nos marcadores abaixo
// (separados de proposito, para os PRs de recursos diferentes nao darem conflito entre si).

import { alertaSemResposta } from "./alerta.js";

import { cobrancaOrcamento } from "./cobranca.js";

import { avisoVoltaEstoque } from "./voltaestoque.js";

async function seguro(nome, fn) {
  try { return await fn(); } catch (e) { console.log("erro agendado " + nome, e && e.message); }
}

export async function rodarAgendado(env, f) {
  await seguro("alerta", () => alertaSemResposta(env, f));

  await seguro("cobranca", () => cobrancaOrcamento(env, f));

  await seguro("estoque", () => avisoVoltaEstoque(env, f));
}

export { seguro };
