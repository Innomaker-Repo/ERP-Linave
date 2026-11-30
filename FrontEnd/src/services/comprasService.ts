import api from './api';

/** `lancarErro`: propaga a falha em vez de devolver vazio — o ErpContext usa pra manter
 * os dados que já estavam na tela quando uma busca falha (rede/timeout). */
type OpcoesBusca = { lancarErro?: boolean };

/**
 * Serviço de Compras. As requisições do kanban (ctx.compras) e o histórico
 * (ctx.comprasHistorico) são documentos agregados; o backend faz replace-all por
 * coleção, preservando o shape exato, então o kanban e o histórico seguem inalterados.
 *   GET  /comercial/compras/ -> { compras, comprasHistorico }
 *   POST /comercial/compras/ -> substitui a(s) coleção(ões) enviada(s)
 */

// A aprovação virou um fluxo sequencial em duas telas (Aprovar Com. / Aprovar Fin.) — o
// estágio único antigo 'APROVACAO' e a extinta coluna 'SELECAO_GERENTE' viram
// 'AGUARDANDO_COMERCIAL' em qualquer registro lido, pra pedidos já gravados antes da mudança
// continuarem aparecendo pra aprovar.
const migrarStageLegado = (r: any) =>
  (r?.stage === 'APROVACAO' || r?.stage === 'SELECAO_GERENTE') ? { ...r, stage: 'AGUARDANDO_COMERCIAL' } : r;

export const getCompras = async (opcoes: OpcoesBusca = {}): Promise<{ compras: any[]; comprasHistorico: any[] }> => {
  try {
    const response = await api.get('compras/');
    return {
      compras: (Array.isArray(response.data?.compras) ? response.data.compras : []).map(migrarStageLegado),
      comprasHistorico: Array.isArray(response.data?.comprasHistorico) ? response.data.comprasHistorico : [],
    };
  } catch (error) {
    if (opcoes.lancarErro) throw error;
    console.error('Erro ao carregar compras SQL:', error);
    return { compras: [], comprasHistorico: [] };
  }
};

export const syncCompras = async (compras: any[]): Promise<any[]> => {
  const response = await api.post('compras/', { compras });
  return Array.isArray(response.data?.compras) ? response.data.compras : compras;
};

export const syncComprasHistorico = async (comprasHistorico: any[]): Promise<any[]> => {
  const response = await api.post('compras/', { comprasHistorico });
  return Array.isArray(response.data?.comprasHistorico) ? response.data.comprasHistorico : comprasHistorico;
};
