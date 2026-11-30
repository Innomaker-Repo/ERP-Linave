import api from './api';

/** `lancarErro`: propaga a falha em vez de devolver vazio — o ErpContext usa pra manter
 * os dados que já estavam na tela quando uma busca falha (rede/timeout). */
type OpcoesBusca = { lancarErro?: boolean };

/**
 * Serviço do Financeiro. O estado financeiro é uma lista de "FinRecord"
 * discriminados por `tipo` (ver useFin.ts/finData.ts). O backend expõe:
 *   GET  /comercial/financeiro/  -> lista unificada de FinRecord
 *   POST /comercial/financeiro/  -> substitui todo o estado (replace-all)
 *
 * Mantemos o shape FinRecord intacto, então useFin e todas as telas do Financeiro
 * continuam funcionando sem alteração — só a persistência mudou (blob -> SQL).
 */

export const getFinanceiro = async (opcoes: OpcoesBusca = {}): Promise<any[]> => {
  try {
    const response = await api.get('financeiro/');
    return Array.isArray(response.data) ? response.data : [];
  } catch (error) {
    if (opcoes.lancarErro) throw error;
    console.error('Erro ao carregar financeiro SQL:', error);
    return [];
  }
};

export const syncFinanceiro = async (records: any[]): Promise<any[]> => {
  const response = await api.post('financeiro/', records);
  return Array.isArray(response.data?.financeiro) ? response.data.financeiro : records;
};

/**
 * Cria UMA solicitação de pagamento (append-only). O endpoint é aberto a todo
 * usuário autenticado — diferente do replace-all acima, que exige permissão do
 * módulo Financeiro. Retorna a lista completa atualizada de FinRecord.
 */
export const criarSolicitacaoPagamento = async (record: any): Promise<any[]> => {
  const response = await api.post('financeiro/solicitacao/', record);
  return Array.isArray(response.data?.financeiro) ? response.data.financeiro : [];
};

/**
 * Aprova ou reprova UMA solicitação de pagamento — update direto no registro (com lock),
 * não o replace-all acima. Evita a corrida de "ler tudo -> regravar tudo" que já fez
 * aprovações perderem o campo `aprovadoPor` em produção quando duas aconteciam perto uma
 * da outra (ver docstring de `financeiro_solicitacao_decidir` no backend). Já cria a(s)
 * Conta(s) a Pagar correspondente(s) do lado do servidor — retorna a lista completa
 * atualizada de FinRecord, igual ao replace-all, para o chamador não precisar mudar nada
 * além de trocar a chamada.
 */
export const decidirSolicitacaoPagamento = async (
  id: string,
  acao: 'aprovar' | 'reprovar',
  motivo?: string,
): Promise<any[]> => {
  const response = await api.post(`financeiro/solicitacao/${encodeURIComponent(id)}/decidir/`, { acao, motivo });
  return Array.isArray(response.data?.financeiro) ? response.data.financeiro : [];
};

/**
 * Corrige e reenvia UMA solicitação (volta para "Aguardando aprovação") — endpoint próprio,
 * aberto ao autor mesmo sem permissão do módulo Financeiro (o replace-all exige essa
 * permissão, e quem só cria solicitações levava 403 ao reenviar). Retorna a lista atualizada.
 */
export const reenviarSolicitacaoPagamento = async (id: string, dados: any): Promise<any[]> => {
  const response = await api.post(`financeiro/solicitacao/${encodeURIComponent(id)}/reenviar/`, dados);
  return Array.isArray(response.data?.financeiro) ? response.data.financeiro : [];
};
