import api from './api';

/** `lancarErro`: propaga a falha em vez de devolver vazio — o ErpContext usa pra manter
 * os dados que já estavam na tela quando uma busca falha (rede/timeout). */
type OpcoesBusca = { lancarErro?: boolean };

const normalizeEmail = (value: any): string => {
    const email = String(value || '').trim();
    if (email.includes('@')) return email;
    return 'comercial@linave.com.br';
};

/**
 * Funções de busca para o CRM e Módulo Comercial
 */

// Busca todos os negócios (Tabela comercialapp_negocio)
export const getNegocios = async (opcoes: OpcoesBusca = {}) => {
    try {
        const response = await api.get('negocios/');
        return response.data;
    } catch (error) {
        if (opcoes.lancarErro) throw error;
        console.error("Erro ao buscar negócios:", error);
        return [];
    }
};

// Busca um negócio específico direto do servidor (não a cópia carregada no login).
// Usado antes de gerar documentos (ex.: PDF da OS) que dependem de dados que podem ter
// sido editados depois que `obras` foi hidratado nesta sessão (ex.: escopo da proposta).
export const getNegocioPorId = async (id: any) => {
    try {
        const response = await api.get(`negocios/${id}/`);
        return response.data;
    } catch (error) {
        console.error("Erro ao buscar negócio por id:", error);
        return null;
    }
};

// ==========================================
// NOVAS FUNÇÕES ADICIONADAS AQUI:
// ==========================================

// Cria um novo negócio no Django (POST)
export const criarNegocio = async (dadosNegocio: any) => {
    try {
        const payload = {
            ...dadosNegocio,
            email: normalizeEmail(dadosNegocio?.email),
        };

        const response = await api.post('negocios/', payload);
        return response.data;
    } catch (error) {
        // Log detalhado do erro que volta do Django (ex: campos obrigatórios faltando)
        console.error("Erro ao criar negócio:", (error as any)?.response?.data || (error as any)?.message);
        throw error; // Joga o erro para a tela do React exibir o alerta vermelho
    }
};

// Atualiza um negócio existente no Django (PATCH)
export const atualizarNegocio = async (id: any, dadosAtualizados: any) => {
    try {
        // Usamos PATCH para permitir atualizações parciais (ex: só adicionar um arquivo)
        const response = await api.patch(`negocios/${id}/`, dadosAtualizados);
        return response.data;
    } catch (error) {
        console.error(`Erro ao atualizar negócio ${id}:`, (error as any)?.response?.data || (error as any)?.message);
        throw error;
    }
};

// Exclui um negócio no Django (DELETE)
export const excluirNegocio = async (id: any) => {
    try {
        const response = await api.delete(`negocios/${id}/`);
        return response.data;
    } catch (error) {
        console.error(`Erro ao excluir negócio ${id}:`, (error as any)?.response?.data || (error as any)?.message);
        throw error;
    }
};

// ==========================================
// FIM DAS NOVAS FUNÇÕES
// ==========================================

// Busca todos os clientes (Tabela comercialapp_cliente)
const mapClienteFromApi = (cliente: any) => ({
  id: cliente.id,
  tipoPessoa: cliente.tipo === 'Juridica' ? 'PJ' : 'PF',
  razaoSocial: cliente.razao_social,
  nomeFantasia: cliente.nome_fantasia || '',
  cpfCnpj: cliente.documento,
  inscricaoEstadual: cliente.inscricao_estadual || '',
  status: cliente.status,
  contato: cliente.contato_geral,
  endereco: cliente.endereco_completo,
  dataCadastro: cliente.data_cadastro,
  usuarioResponsavel: cliente.usuario_responsavel || null,
  negocios: Array.isArray(cliente.negocios) ? cliente.negocios : []
});

const mapClienteToApi = (cliente: any) => ({
  tipo: cliente.tipoPessoa === 'PJ' ? 'Juridica' : 'Fisica',
  razao_social: cliente.razaoSocial,
  nome_fantasia: cliente.nomeFantasia || '',
  documento: cliente.cpfCnpj,
  inscricao_estadual: cliente.inscricaoEstadual || '',
  status: cliente.status,
  contato_geral: cliente.contato || '',
  endereco_completo: cliente.endereco || '',
  usuario_responsavel: cliente.usuarioResponsavel || null,
});

export const getClientes = async (opcoes: OpcoesBusca = {}) => {
    try {
        const response = await api.get('clientes/');
        if (Array.isArray(response.data)) {
            return response.data.map(mapClienteFromApi);
        }
        return [];
    } catch (error) {
        if (opcoes.lancarErro) throw error;
        console.error("Erro ao buscar clientes:", error);
        return [];
    }
};

export const createCliente = async (cliente: any) => {
    try {
        const response = await api.post('clientes/', mapClienteToApi(cliente));
        return mapClienteFromApi(response.data);
    } catch (error) {
        console.error("Erro ao criar cliente:", error);
        throw error;
    }
};

export const updateCliente = async (id: any, cliente: any) => {
    try {
        const response = await api.put(`clientes/${id}/`, mapClienteToApi(cliente));
        return mapClienteFromApi(response.data);
    } catch (error) {
        console.error("Erro ao atualizar cliente:", error);
        throw error;
    }
};

export const deleteCliente = async (id: any) => {
    try {
        await api.delete(`clientes/${id}/`);
    } catch (error) {
        console.error("Erro ao excluir cliente:", error);
        throw error;
    }
};

// Busca negócios específicos de um cliente (Endpoint customizado)
export const getNegociosDoCliente = async (clienteId: any) => {
    try {
        const response = await api.get(`os-por-cliente/${clienteId}/`);
        return response.data;
    } catch (error) {
        console.error("Erro ao buscar negócios do cliente:", error);
        return [];
    }
};

// Busca ordens de serviço por negócio (endpoint customizado)
export const getOrdensPorNegocio = async (negocioId: any) => {
    try {
        const response = await api.get(`os-por-negocio/${negocioId}/`);
        return response.data;
    } catch (error) {
        console.error(`Erro ao buscar OS por negócio ${negocioId}:`, (error as any)?.response?.data || (error as any)?.message);
        return [];
    }
};

// Busca todas as Ordens de Serviço
export const getOrdensServico = async (opcoes: OpcoesBusca = {}) => {
    try {
        const response = await api.get('ordens-servico/');
        return response.data;
    } catch (error) {
        if (opcoes.lancarErro) throw error;
        console.error("Erro ao buscar OS:", error);
        return [];
    }
};

/**
 * Funções de persistência (POST/PATCH)
 */

// Cria um novo orçamento resolvendo o erro de IntegrityError (Duplicate Entry)
export const criarOrcamentoCompleto = async (dadosOrcamento: any) => {
    try {
        const response = await api.post('orcamentos/criar/', dadosOrcamento);
        return response.data;
    } catch (error) {
        console.error("Erro ao salvar orçamento:", error);
        throw error;
    }
};

// Cria uma nova Ordem de Serviço no backend
export const criarOrdemServico = async (dadosOS: any) => {
    try {
        const response = await api.post('ordens-servico/', dadosOS);
        return response.data;
    } catch (error) {
        console.error("Erro ao criar OS:", (error as any)?.response?.data || error);
        throw error;
    }
};

// Atualiza uma OS existente no backend (PATCH parcial; id numérico do SQL).
// Não renumera a OS (o numero_os só é gerado na criação).
export const atualizarOrdemServico = async (id: number | string, dadosOS: any) => {
    try {
        const response = await api.patch(`ordens-servico/${id}/`, dadosOS);
        return response.data;
    } catch (error) {
        console.error(`Erro ao atualizar OS ${id}:`, (error as any)?.response?.data || error);
        throw error;
    }
};

// Exclui uma OS no backend (id numérico do SQL)
export const deleteOrdemServico = async (id: number | string) => {
    try {
        await api.delete(`ordens-servico/${id}/`);
    } catch (error) {
        console.error(`Erro ao excluir OS ${id}:`, (error as any)?.response?.data || error);
        throw error;
    }
};

// Atualiza apenas o status de uma OS (id numérico do SQL).
// payload: { status_os?, status_envio?, status_aprovacao? }
export const atualizarStatusOs = async (id: number | string, payload: any) => {
    try {
        const response = await api.patch(`ordens-servico/${id}/atualizar-status/`, payload);
        return response.data;
    } catch (error) {
        console.error(`Erro ao atualizar status da OS ${id}:`, (error as any)?.response?.data || error);
        throw error;
    }
};

// Busca todas as Ordens de Serviço
export const getOrdensServicoPorNegocio = async (negocioId: number) => {
    try {
        const response = await api.get(`os-por-negocio/${negocioId}/`);
        return response.data;
    } catch (error) {
        console.error(`Erro ao buscar OS do negócio ${negocioId}:`, error);
        return { ordens_servico: [] };
    }
};

export const criarProposta = async (payload: any) => {
    try {
        const response = await api.post('propostas-comerciais/', payload);
        return response.data;
    } catch (error) {
        console.error('Erro ao criar proposta:', (error as any)?.response?.data || error);
        throw error;
    }
};

export const atualizarProposta = async (id: number, payload: any) => {
    try {
        const response = await api.patch(`propostas-comerciais/${id}/`, payload);
        return response.data;
    } catch (error) {
        console.error(`Erro ao atualizar proposta ${id}:`, (error as any)?.response?.data || error);
        throw error;
    }
};