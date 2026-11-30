import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Anchor, Cable, CheckCircle2, ChevronDown, ChevronUp, ClipboardList, Container, Cpu, Download, Droplets, Flame, Gauge, Hammer, HardHat, Layers3, Link2, MapPin, Microscope, Package, Plus, Search, Table2, Trash2, Wrench, X, Zap } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { baixarPlanilha } from '../../../utils/planilhaExcel';
import { Badge } from '../../../modules/shared/ui/badge';
import { Input } from '../../../modules/shared/ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '../../../modules/shared/ui/select';
import { useErp } from '../../../context/ErpContext';
import { boldOS } from '../../../utils/osHighlight';
import { getOrdensServico, getOsOptionLabel, getOsOptionValue, getOsStableValue, type OrdemServicoResumo, isOsAprovada, formatOsLabel } from '../../../../services/ordensServico';
import api from '../../../../services/api';
import { gerarRomaneioPdf, loadRomaneioLogoBase64, patrimonioDoItem } from './romaneioPdf';
import { uploadDocumento, excluirDocumento } from '../../../../services/documentosService';
import { toast } from 'sonner';
import { confirmDialog } from '../../ui/feedback';
import {
  EntradaManutencaoModal, EQUIPAMENTOS_TABLE_NAMES, MANUTENCAO_TABLE_NAMES, criarEntradaManutencao, gerarIdManutencao, itemEstaEmManutencao, itemPossuiManutencao,
  type ManutencaoHistoricoItem,
} from './manutencaoShared';
import { comAlmoxarifadoAtual, novoIdDeLinha, semIdsDeLinhaRepetidos } from '../../../../services/almoxarifadoSeguro';
import { mesclarEstoque, mesmoEstoque, type EstadoEstoque } from './estoqueMescla';
import { getLogoUrlForEmpresa } from '../../../utils/company';

interface StockColumn {
  key: string;
  label: string;
  align?: 'left' | 'center' | 'right';
}

interface StockRow {
  id: string;
  tableName: string;
  values: Record<string, string>;
  searchText: string;
}

interface StockTable {
  name: string;
  columns: StockColumn[];
  rows: StockRow[];
}

interface StockViewProps {
  searchQuery: string;
  mode?: 'public' | 'manage';
}

interface GasAllocation {
  id: string;
  supplierRowId: string;
  gasName: string;
  quantity: number;
  local: string;
  serviceOS: string;
}

interface BaixaHistoricoItem {
  id: string;
  dataBaixa: string;
  tableName: string;
  itemLabel: string;
  statusAnterior: string;
  motivo?: string;
  osId?: string;
  osLabel?: string;
  localizacao?: string;
  serviceOS?: string;
  snapshot: Record<string, string>;
}

interface AllocationHistoricoItem {
  id: string;
  action: 'alocar' | 'desalocar' | 'baixa';
  kind: 'gases' | 'equipamentos' | 'materiais' | 'alugaveis' | 'outros';
  dataEvento: string;
  osId: string;
  osLabel: string;
  itemLabel: string;
  tableName: string;
  quantity?: number;
  local?: string;
  gasName?: string;
}

interface RomaneioHistoricoItemRow {
  tableName: string;
  rowId: string;
  itemLabel: string;
  quantidade?: string;
  mode?: 'alocacao' | 'baixa';
  kind?: RomaneioItemKind;
  // Quantidades por tipo de gás que saíram (apenas itens de gás). Ex.: { gasoxigenio: 3 }
  gasQuantities?: Record<string, number>;
  snapshotBefore: Record<string, string>;
  snapshotAfter: Record<string, string>;
}

interface RomaneioHistoricoItem {
  id: string;
  createdAt: string;
  mode: 'alocacao' | 'baixa';
  osId: string;
  osLabel: string;
  osLocal?: string;
  osCliente?: string;
  items: RomaneioHistoricoItemRow[];
  revertedAt?: string;
  revertedBy?: string;
}

const cleanValue = (value: unknown) => {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
};

const normalizeKey = (value: string) =>
  cleanValue(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');

const generateItemId = (prefix: string, index: number) => {
  const base = normalizeKey(prefix).slice(0, 6) || 'item';
  return `${base}-${String(index + 1).padStart(3, '0')}`;
};

// Lê o valor de uma célula pela chave EXATA da coluna (ex.: "dataAluguel", "serviceOS") e,
// se não achar, cai pra versão normalizada (minúscula, sem acento/símbolo) — linhas salvas
// antes da correção abaixo (quando `makeRow` normalizava as CHAVES por engano, não só os
// valores) ficaram gravadas com a chave em minúsculo (ex.: "dataaluguel") e, sem esse
// fallback, voltariam a aparecer em branco mesmo já tendo o dado salvo.
const valorDaCelula = (values: Record<string, string> | undefined, columnKey: string): string =>
  (values?.[columnKey] ?? values?.[normalizeKey(columnKey)] ?? '');

const makeRow = (values: Record<string, string>, prefix: string, index: number, rowId?: string): StockRow => {
  // As chaves já chegam exatamente iguais à de `column.key` (do formulário de registro ou dos
  // dados de exemplo, que usam os mesmos nomes das colunas) — só os VALORES passam por
  // `cleanValue` (espaço/trim). Normalizar as chaves aqui (minúsculo, sem símbolo) quebrava a
  // leitura em `row.values[column.key]` pra toda coluna com letra maiúscula (dataAluguel,
  // dataDevolucao, serviceOS, numeroSerial, dataCalibracaoAfericao...), que é case-sensitive.
  const normalizedValues = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, cleanValue(value)])
  );

  if (!normalizedValues.material && normalizedValues.nome) {
    normalizedValues.material = normalizedValues.nome;
  }

  normalizedValues.item = normalizedValues.item || generateItemId(prefix, index);

  return {
    id: rowId || `${normalizeKey(prefix)}-${index + 1}`,
    tableName: prefix,
    values: normalizedValues,
    searchText: Object.values(normalizedValues).join(' ').toLowerCase()
  };
};

const STOCK_STORAGE_KEY = 'erp-estoque-storage';

const loadStoredStockState = () => {
  if (typeof window === 'undefined' || !window.localStorage) {
    return null;
  }

  const stored = window.localStorage.getItem(STOCK_STORAGE_KEY);
  if (!stored) return null;

  try {
    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as {
      tables?: StockTable[];
      gasTypes?: string[];
      allocations?: GasAllocation[];
    };
  } catch {
    return null;
  }
};

const saveStoredStockState = (state: { tables: StockTable[]; gasTypes: string[]; allocations: GasAllocation[] }) => {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }

  window.localStorage.setItem(STOCK_STORAGE_KEY, JSON.stringify(state));
};

const sharedColumns: StockColumn[] = [
  { key: 'item', label: 'Item' },
  { key: 'material', label: 'Material' },
  { key: 'categoria', label: 'Categoria' },
  { key: 'quantidade', label: 'Quantidade', align: 'center' },
  { key: 'unidade', label: 'Unidade', align: 'center' },
  { key: 'peso', label: 'Peso', align: 'center' },
  { key: 'fornecedor', label: 'Fornecedor' },
  { key: 'localizacao', label: 'Localização' },
  { key: 'status', label: 'Status', align: 'center' },
  { key: 'serviceOS', label: 'Serviço (OS)' }
];

const makeTable = (
  name: string,
  extraColumns: StockColumn[],
  rows: Array<Record<string, string>>,
  includeSharedColumns = true
): StockTable => ({
  name,
  columns: includeSharedColumns ? [...sharedColumns, ...extraColumns] : [...extraColumns],
  rows: rows.map((row, index) => makeRow(row, name, index))
});

const getTableIconConfig = (tableName: string): { Icon: LucideIcon; badgeClass: string; iconClass: string } => {
  const normalizedName = normalizeKey(tableName);

  switch (normalizedName) {
    case 'equipamentoseletricos':
      return { Icon: Zap, badgeClass: 'bg-amber-500/15 ring-amber-500/20', iconClass: 'text-amber-300' };
    case 'extensaocabos':
      return { Icon: Cable, badgeClass: 'bg-cyan-500/15 ring-cyan-500/20', iconClass: 'text-cyan-300' };
    case 'extintores':
      return { Icon: Flame, badgeClass: 'bg-red-500/15 ring-red-500/20', iconClass: 'text-red-300' };
    case 'mangueiras':
      return { Icon: Droplets, badgeClass: 'bg-sky-500/15 ring-sky-500/20', iconClass: 'text-sky-300' };
    case 'bombahidrojato':
      return { Icon: Gauge, badgeClass: 'bg-blue-500/15 ring-blue-500/20', iconClass: 'text-blue-300' };
    case 'instrumentos':
      return { Icon: Microscope, badgeClass: 'bg-violet-500/15 ring-violet-500/20', iconClass: 'text-violet-300' };
    case 'ferramentas':
      return { Icon: Hammer, badgeClass: 'bg-orange-500/15 ring-orange-500/20', iconClass: 'text-orange-300' };
    case 'civil':
      return { Icon: Wrench, badgeClass: 'bg-stone-500/15 ring-stone-500/20', iconClass: 'text-stone-300' };
    case 'tieletronicos':
      return { Icon: Cpu, badgeClass: 'bg-indigo-500/15 ring-indigo-500/20', iconClass: 'text-indigo-300' };
    case 'talhas':
      return { Icon: Anchor, badgeClass: 'bg-emerald-500/15 ring-emerald-500/20', iconClass: 'text-emerald-300' };
    case 'eslingas':
      return { Icon: Link2, badgeClass: 'bg-lime-500/15 ring-lime-500/20', iconClass: 'text-lime-300' };
    case 'controledeferramentas':
      return { Icon: ClipboardList, badgeClass: 'bg-pink-500/15 ring-pink-500/20', iconClass: 'text-pink-300' };
    case 'caixametalicaskid':
      return { Icon: Container, badgeClass: 'bg-slate-500/15 ring-slate-500/20', iconClass: 'text-slate-300' };
    case 'epiepc':
      return { Icon: HardHat, badgeClass: 'bg-yellow-500/15 ring-yellow-500/20', iconClass: 'text-yellow-300' };
    default:
      return { Icon: Table2, badgeClass: 'bg-cyan-500/15 ring-cyan-500/20', iconClass: 'text-cyan-300' };
  }
};

// Status do estoque/Suprimentos: FIXO em 3 opções, sem possibilidade de outras.
// Os mesmos 3 valores valem para TODAS as tabelas/telas de Suprimentos.
const STATUS_OPTIONS = ['Disponível', 'Alocado', 'Em manutenção'];
const STATUS_DEFAULT = 'Disponível';

// Tipos (subtipos) da categoria "Andaimes" — opções do campo Tipo do filtro e do campo
// obrigatório 'subtipo' no cadastro. Ficam todos na mesma tabela "Andaimes" (o filtro
// separa por linha), não em tabelas próprias como os subtipos de Equipamentos.
const ANDAIME_TIPOS = [
  'Pranchão de Alumínio', 'Pranchão de Madeira', 'Tubos Galvanizados', 'Braçadeira Fixa',
  'Braçadeira Giratória', 'Braçadeira Perfil', 'Luva', 'Placa de Base', 'Arco de Escada',
  'Escada', 'Proteção de Abraçadeira', 'Rodapé',
];

// Opções "Andaimes / <tipo>" no select "Tipo do item" do cadastro: valor = prefixo + tipo.
const ANDAIME_OPCAO_PREFIXO = 'Andaimes::';

// Converte itens de andaime do formato antigo (composição em 'subitens', sem tipo): descarta
// 'subitens' e, se a descrição é exatamente um dos tipos (caso dos itens semeados),
// classifica por ela; senão fica sem tipo até alguém editar (aparece só em "Todos os tipos").
const normalizarItemAndaime = (values: Record<string, string>): Record<string, string> => {
  const { subitens: _formatoAntigo, ...resto } = values;
  if (resto.subtipo) return resto;
  const tipo = ANDAIME_TIPOS.find((t) => normalizeKey(t) === normalizeKey(resto.material || ''));
  return tipo ? { ...resto, subtipo: tipo } : resto;
};

// Sentinel do filtro "Todos os tipos" no campo Tipo (categoria Equipamentos) — mostra os
// 6 subtipos de equipamento combinados numa única lista, com colunas comuns a todos eles.
const ALL_TYPES_VALUE = '__todos__';
const EQUIPAMENTOS_TODOS_TIPOS_COLUMNS: StockColumn[] = [
  { key: '__tipo__', label: 'Tipo' },
  { key: 'material', label: 'Material' },
  { key: 'unid', label: 'Unid.', align: 'center' },
  { key: 'qtd', label: 'Qtd.', align: 'center' },
  { key: 'peso', label: 'Peso', align: 'center' },
  { key: 'status', label: 'STATUS', align: 'center' },
  { key: 'localizacao', label: 'Local' },
  { key: 'serviceOS', label: 'Serviço (OS)' },
];

// Categoria "Todos": junta linhas de TODAS as tabelas (Materiais + os 6 subtipos de
// Equipamentos + os 2 de Alugados) numa única lista — cada tabela tem colunas próprias
// (Alugados não tem "material"/"status", por exemplo), então aqui só entram as colunas que
// fazem sentido pra maioria; `__tipo__` mostra de qual tabela a linha veio, pra não perder
// essa informação na mistura.
const TODAS_CATEGORIAS_COLUMNS: StockColumn[] = [
  { key: '__tipo__', label: 'Tabela' },
  { key: 'material', label: 'Material' },
  { key: 'status', label: 'STATUS', align: 'center' },
  { key: 'peso', label: 'Peso', align: 'center' },
  { key: 'localizacao', label: 'Local' },
  { key: 'serviceOS', label: 'Serviço (OS)' },
];

// Normaliza qualquer valor (inclusive legado) para um dos 3 status fixos.
const normalizeStatus = (status?: string): string => {
  const n = normalizeKey(status || '');
  if (n.includes('manut')) return 'Em manutenção';
  if (n.includes('aloc')) return 'Alocado';
  if (n.includes('dispon')) return 'Disponível';
  // Mapeia status legados conhecidos: "bons" → Disponível, "ruins" → Em manutenção.
  if (n.includes('crit') || n.includes('baix') || n.includes('defe') || n.includes('pend')
      || n.includes('naoapto') || n.includes('naoparaouso') || n.includes('naoconsta')
      || n.includes('aguardando') || n.includes('danific') || n.includes('vazio') || n.includes('naoretorn')) {
    return 'Em manutenção';
  }
  return 'Disponível';
};

const isNegativeStatus = (_tableName: string, status: string) => normalizeKey(status).includes('manut');
const isPositiveStatus = (_tableName: string, status: string) => normalizeKey(status).includes('dispon');

// Tabelas de item alugado (de fornecedor) que ganham "Data de Devolução" — usado tanto pra
// destacar a linha em vermelho quanto pro alerta no sino de notificações.
const TABELAS_ALUGADOS = new Set(['Alugados - Gases', 'Alugados - Equipamentos']);

// "Data de Devolução" (YYYY-MM-DD) já passou? Mesma lógica de `isOld` em finData.ts
// (Contas a Receber), duplicada aqui de propósito pra não criar um import cruzado
// Almoxarifado -> Financeiro só por causa de uma comparação de data trivial.
const isDataDevolucaoAtrasada = (tableName: string, dataDevolucao?: string): boolean => {
  if (!TABELAS_ALUGADOS.has(tableName) || !dataDevolucao) return false;
  const data = new Date(`${dataDevolucao}T00:00:00`);
  if (Number.isNaN(data.getTime())) return false;
  const hoje = new Date();
  hoje.setHours(0, 0, 0, 0);
  return data < hoje;
};

const getStatusTone = (status: string, _tableName?: string) => {
  const n = normalizeKey(status);
  if (n.includes('manut')) return 'bg-red-500/15 border-red-500/30 text-red-300';        // Em manutenção
  if (n.includes('aloc')) return 'bg-amber-500/15 border-amber-500/30 text-amber-300';     // Alocado
  return 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300';                       // Disponível (padrão)
};

const getStatusOptionsForTable = (_tableName?: string) => STATUS_OPTIONS;
const getDefaultStatusForTable = (_tableName?: string) => STATUS_DEFAULT;

// Coage o `status` de uma linha para um dos 3 valores fixos (status vazio fica vazio).
const normalizeRowValues = (values: any) => {
  const v = { ...(values || {}) };
  if (typeof v.status === 'string' && v.status.trim() !== '') v.status = normalizeStatus(v.status);
  return v;
};

const getOsLocalExecution = (os: any) => cleanValue(
  os?.negocio_detalhes?.servicos?.[0]?.local_execucao
  || os?.negocio_detalhes?.servicos?.[0]?.localExecucao
  || os?.local_execucao
  || os?.localExecucao
  || os?.local
);

type RomaneioItemKind = 'material' | 'gas' | 'equipamento';

// Define o tratamento de cada item no romaneio a partir da tabela de origem:
// - Materiais       -> baixa (consumível, deduz a quantidade escolhida do estoque)
// - Alugados - Gases -> gás (deduz as quantidades por tipo; retornam por quantidade)
// - Demais          -> equipamento/alugado, alocação do item inteiro
const getRomaneioItemKind = (tableName: string): RomaneioItemKind => {
  const normalized = normalizeKey(tableName);
  if (normalized === 'materiais') return 'material';
  if (normalized === 'alugadosgases') return 'gas';
  return 'equipamento';
};

// Lista as colunas de gás (chaves "gas...") de uma linha da tabela de gases.
const getGasKeys = (values: Record<string, string>) =>
  Object.keys(values || {}).filter((key) => key.startsWith('gas'));

// Converte quantidades textuais do estoque ("120", "6", "1,5") em número.
const parseEstoqueQty = (value: unknown): number => {
  const parsed = parseFloat(String(value ?? '').replace(',', '.').replace(/[^0-9.]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
};

const INITIAL_GAS_TYPES = ['Oxigênio', 'Acetileno'];
const EMPTY_SERVICE_OS_VALUE = '__none__';

const STOCK_TABLES: StockTable[] = [
  makeTable(
    'EQUIPAMENTOS ELETRICOS',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'modelo', label: 'Modelo' }, { key: 'numeroSerial', label: 'N° Serial' }, { key: 'tag', label: 'TAG' },
      { key: 'marca', label: 'Marca' }, { key: 'dataCalibracaoAfericao', label: 'Data da Calibração/Aferição', align: 'center' }, { key: 'validadeCalibracaoAfericao', label: 'Validade da Calibração/Aferição', align: 'center' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [
      { material: 'Painel de Comando 380V IP65', descricao: 'Aço carbono pintado', unid: 'un', qtd: '6', patrimonio: 'PAT-EL-001', dataEntradaPlanilha: '2026-04-08', modelo: 'PC-380IP65', numeroSerial: 'SN-54821', tag: 'TAG-001', marca: 'WEG', dataCalibracaoAfericao: '2026-03-12', validadeCalibracaoAfericao: '2027-03-12', status: 'Funcionando', observacao: 'Instalado no rack A1', unidade: 'un' },
      { material: 'Cabo PP 4x2,5mm²', descricao: 'Cobre flexível', unid: 'm', qtd: '120', patrimonio: 'PAT-EL-002', dataEntradaPlanilha: '2026-04-10', modelo: 'PP-4X2,5', numeroSerial: 'SN-88214', tag: 'TAG-002', marca: 'Prysmian', dataCalibracaoAfericao: '—', validadeCalibracaoAfericao: '—', status: 'Funcionando', observacao: 'Bobina B3', unidade: 'm' },
      { material: 'Disjuntor 3P 63A', descricao: 'Termomagnético', unid: 'un', qtd: '9', patrimonio: 'PAT-EL-003', dataEntradaPlanilha: '2026-04-12', modelo: 'DJ-3P-63A', numeroSerial: 'SN-99201', tag: 'TAG-003', marca: 'Schneider', dataCalibracaoAfericao: '2026-02-20', validadeCalibracaoAfericao: '2027-02-20', status: 'Manutenção', observacao: 'Prateleira E2', unidade: 'un' }
    ], false
  ),
  makeTable(
    'EXTENSÃO-CABOS',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'metros', label: 'METROS', align: 'center' }, { key: 'bitola', label: '(BITOLA)', align: 'center' }, { key: 'tag', label: 'TAG' },
      { key: 'marca', label: 'Marca' }, { key: 'dataCalibracaoAfericao', label: 'Data da Calibração/Aferição', align: 'center' }, { key: 'validadeCalibracaoAfericao', label: 'Validade da Calibração/Aferição', align: 'center' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [
      { material: 'Extensão Industrial 30m', unid: 'un', qtd: '18', patrimonio: 'PAT-CAB-001', dataEntradaPlanilha: '2026-04-02', metros: '30', bitola: '2,5mm²', tag: 'TAG-CAB-001', marca: 'Tramontina', dataCalibracaoAfericao: '—', validadeCalibracaoAfericao: '—', status: 'Normal', observacao: 'Parede C1', unidade: 'm' },
      { material: 'Extensão IP44 50m', unid: 'un', qtd: '8', patrimonio: 'PAT-CAB-002', dataEntradaPlanilha: '2026-04-05', metros: '50', bitola: '4mm²', tag: 'TAG-CAB-002', marca: 'Wurth', dataCalibracaoAfericao: '—', validadeCalibracaoAfericao: '—', status: 'Crítico', observacao: 'Parede C2', unidade: 'm' },
      { material: 'Cabo de Rede Industrial 25m', unid: 'un', qtd: '24', patrimonio: 'PAT-CAB-003', dataEntradaPlanilha: '2026-04-09', metros: '25', bitola: 'Cat6', tag: 'TAG-CAB-003', marca: 'Furukawa', dataCalibracaoAfericao: '—', validadeCalibracaoAfericao: '—', status: 'Normal', observacao: 'Armário de Rede', unidade: 'm' }
    ], false
  ),
  makeTable(
    'EXTINTORES',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'metros', label: 'METROS', align: 'center' }, { key: 'bitola', label: '(BITOLA)', align: 'center' }, { key: 'tag', label: 'TAG' },
      { key: 'marca', label: 'Marca' }, { key: 'dataCalibracaoAfericao', label: 'Data da Calibração/Aferição', align: 'center' }, { key: 'validadeCalibracaoAfericao', label: 'Validade da Calibração/Aferição', align: 'center' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [], false
  ),
  makeTable(
    'MANGUEIRAS',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'metros', label: 'METROS', align: 'center' }, { key: 'bitola', label: '(BITOLA)', align: 'center' }, { key: 'tag', label: 'TAG' },
      { key: 'marca', label: 'Marca' }, { key: 'dataCalibracaoAfericao', label: 'Data da Calibração/Aferição', align: 'center' }, { key: 'validadeCalibracaoAfericao', label: 'Validade da Calibração/Aferição', align: 'center' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [], false
  ),
  makeTable(
    'BOMBA HIDROJATO',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonioIdentificacao', label: 'Patrimônio/Identificação' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'identificacao', label: 'IDENTIFICAÇÃO' }, { key: 'certificacao', label: 'CERTIFICAÇÃO' }, { key: 'marca', label: 'Marca' },
      { key: 'dataCalibracaoAfericao', label: 'Data da Calibração/Aferição', align: 'center' }, { key: 'validadeCalibracaoAfericao', label: 'Validade da Calibração/Aferição', align: 'center' }, { key: 'status', label: 'STATUS', align: 'center' },
      { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' }, { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [
      { material: 'Bomba Hidrojato LNV 0158', unid: 'un', qtd: '1', patrimonioIdentificacao: 'PAT-HJ-001', dataEntradaPlanilha: '2026-04-15', identificacao: 'HJ-0158', certificacao: 'CERT-2026-01', marca: 'LNV', dataCalibracaoAfericao: '2026-03-20', validadeCalibracaoAfericao: '2027-03-20', status: 'Apto para uso', observacao: 'Bay 3', unidade: 'un' },
      { material: 'Mangueira Alta Pressão 20m', unid: 'kit', qtd: '6', patrimonioIdentificacao: 'PAT-HJ-002', dataEntradaPlanilha: '2026-04-16', identificacao: 'HJ-MANG-20', certificacao: 'CERT-2026-02', marca: 'LNV', dataCalibracaoAfericao: '—', validadeCalibracaoAfericao: '—', status: 'Apto para uso', observacao: 'Armário Hidrojato', unidade: 'kit' }
    ], false
  ),
  makeTable(
    'INSTRUMENTOS',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'identificacao', label: 'INDENTIFICAÇÃO' }, { key: 'certificacao', label: 'CERTIFICAÇÃO' }, { key: 'marca', label: 'Marca' },
      { key: 'dataCalibracaoAfericao', label: 'Data da Calibração/Aferição', align: 'center' }, { key: 'validadeCalibracaoAfericao', label: 'Validade da Calibração/Aferição', align: 'center' }, { key: 'status', label: 'STATUS', align: 'center' },
      { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' }, { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [
      { material: 'Multímetro Digital', unid: 'un', qtd: '12', patrimonio: 'PAT-INS-001', dataEntradaPlanilha: '2026-04-11', identificacao: 'INS-MULT-001', certificacao: 'CERT-2026-07', marca: 'Minipa', dataCalibracaoAfericao: '2026-04-01', validadeCalibracaoAfericao: '2027-04-01', status: 'Ok', observacao: 'Armário D2', unidade: 'un' },
      { material: 'Calibrador de Pressão', unid: 'un', qtd: '5', patrimonio: 'PAT-INS-002', dataEntradaPlanilha: '2026-04-13', identificacao: 'INS-CAL-002', certificacao: 'CERT-2026-08', marca: 'Wika', dataCalibracaoAfericao: '2026-03-22', validadeCalibracaoAfericao: '2027-03-22', status: 'Aguardando calibração', observacao: 'Sala Técnica', unidade: 'un' }
    ], false
  ),
  makeTable(
    'FERRAMENTAS',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'modelo', label: 'Modelo' }, { key: 'numeroSerial', label: 'N° Serial' }, { key: 'marca', label: 'Marca' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [
      { material: 'Furadeira Industrial 850W', unid: 'un', qtd: '8', patrimonio: 'PAT-FER-001', dataEntradaPlanilha: '2026-04-07', modelo: 'GSB 16 RE', numeroSerial: 'SN-FER-850-001', marca: 'Bosch', status: 'Adequada', observacao: 'Ferramentas A3', unidade: 'un' },
      { material: 'Jogo de Chaves Allen', unid: 'jogo', qtd: '25', patrimonio: 'PAT-FER-002', dataEntradaPlanilha: '2026-04-09', modelo: 'Allen 9 peças', numeroSerial: 'SN-FER-ALLEN-002', marca: 'Vonder', status: 'Não para o uso', observacao: 'Ferramentas B1', unidade: 'jogo' }
    ], false
  ),
  makeTable(
    'CIVIL',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'modelo', label: 'Modelo' }, { key: 'numeroSerial', label: 'N° Serial' }, { key: 'marca', label: 'Marca' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [], false
  ),
  makeTable(
    'TI-ELETRÔNICOS',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'modelo', label: 'Modelo' }, { key: 'numeroSerial', label: 'N° Serial' }, { key: 'marca', label: 'Marca' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [], false
  ),
  makeTable(
    'TALHAS',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'modelo', label: 'Modelo' }, { key: 'numeroSerial', label: 'N° Serial' }, { key: 'marca', label: 'Marca' },
      { key: 'dataCalibracaoAfericao', label: 'Data da Calibração/Aferição', align: 'center' }, { key: 'validadeCalibracaoAfericao', label: 'Validade da Calibração/Aferição', align: 'center' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    [
      { material: 'Talha Manual 2T', unid: 'un', qtd: '7', patrimonio: 'PAT-TAL-001', dataEntradaPlanilha: '2026-04-06', modelo: 'TM-2T', numeroSerial: 'SN-TAL-002T-001', marca: 'Vonder', dataCalibracaoAfericao: '2026-03-30', validadeCalibracaoAfericao: '2027-03-30', status: 'Normal', observacao: 'Pátio', unidade: 'un' },
      { material: 'Talha Elétrica 5T', unid: 'un', qtd: '3', patrimonio: 'PAT-TAL-002', dataEntradaPlanilha: '2026-04-08', modelo: 'TE-5T', numeroSerial: 'SN-TAL-005T-002', marca: 'Demag', dataCalibracaoAfericao: '2026-03-18', validadeCalibracaoAfericao: '2027-03-18', status: 'Crítico', observacao: 'Pátio', unidade: 'un' }
    ], false
  ),
  makeTable(
    'ESLINGAS',
    [
      { key: 'material', label: 'Material' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' }, { key: 'dataEntradaPlanilha', label: 'Data(ENTRADA NA PLANILHA)', align: 'center' },
      { key: 'modelo', label: 'Modelo' }, { key: 'capacidadeCarga', label: 'Capacidade de Carga', align: 'center' }, { key: 'marca', label: 'Marca' },
      { key: 'dataCalibracaoAfericao', label: 'Data da Calibração/Aferição', align: 'center' }, { key: 'validadeCalibracaoAfericao', label: 'Validade da Calibração/Aferição', align: 'center' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ], [], false
  ),
  makeTable(
    'Controle de ferramentas',
    [
      { key: 'material', label: 'FERRAMENTA' }, { key: 'tagNumeroSeriePatrimonio', label: 'TAG/NUMERO SÉRIE/PATRIMÔNIO' },
      { key: 'retiradoPor', label: 'RETIRADO POR' }, { key: 'assinaturaRetirada', label: 'ASSINATURA (RETIRADA)' }, { key: 'dataRetirada', label: 'DATA (RETIRADA)', align: 'center' },
      { key: 'condicaoFerramentaRetirada', label: 'CONDIÇÃO DA FERRAMENTA (RETIRADA)' }, { key: 'lvSeAplicavel', label: 'LV (SE APLICÁVEL)' }, { key: 'dataDevolucao', label: 'DATA (DEVOLUCAO)', align: 'center' },
      { key: 'assinaturaDevolucao', label: 'ASSINATURA (DEVOLUÇÃO)' }, { key: 'status', label: 'STATUS', align: 'center' }, { key: 'condicaoFerramentaDevolucao', label: 'CONDIÇÃO DA FERRAMENTA (DEVOLUÇÃO)' },
      { key: 'localizacao', label: 'Local' }, { key: 'serviceOS', label: 'Serviço (OS)' }
    ],
    [
      { material: 'Lixadeira Angular 7"', tagNumeroSeriePatrimonio: 'TAG-CTRL-001 / SN-CTRL-001 / PAT-CTRL-001', retiradoPor: 'Equipe de Manutenção', assinaturaRetirada: 'Ass. eletrônica', dataRetirada: '2026-04-18', condicaoFerramentaRetirada: 'Boa', lvSeAplicavel: 'Não se aplica', dataDevolucao: '2026-04-18', assinaturaDevolucao: 'Ass. eletrônica', status: 'Conferido', condicaoFerramentaDevolucao: 'Boa' },
      { material: 'Serra Tico-Tico', tagNumeroSeriePatrimonio: 'TAG-CTRL-002 / SN-CTRL-002 / PAT-CTRL-002', retiradoPor: 'Almoxarifado', assinaturaRetirada: 'Ass. eletrônica', dataRetirada: '2026-04-20', condicaoFerramentaRetirada: 'Boa', lvSeAplicavel: 'Não se aplica', dataDevolucao: '—', assinaturaDevolucao: '—', status: 'Pendente', condicaoFerramentaDevolucao: '—' }
    ], false
  ),
  makeTable(
    'Materiais',
    [
      { key: 'material', label: 'Descrição' }, { key: 'quantidade', label: 'Quantidade', align: 'center' },
      { key: 'peso', label: 'Peso', align: 'center' }, { key: 'status', label: 'STATUS', align: 'center' },
      { key: 'localizacao', label: 'Local' }, { key: 'serviceOS', label: 'Serviço (OS)' }
    ], [], false
  ),
  makeTable(
    'Caixa Metálica / Skid',
    [
      { key: 'material', label: 'Descrição' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' },
      { key: 'modelo', label: 'Modelo' }, { key: 'marca', label: 'Marca' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ], [], false
  ),
  makeTable(
    'Andaimes',
    [
      // Tipo do andaime (um de ANDAIME_TIPOS, escolhido num select — ver renderRegisterField).
      // Por estar na lista de colunas, entra na checagem de campos obrigatórios do
      // handleSaveRegister: todo andaime precisa ter tipo.
      { key: 'subtipo', label: 'Tipo' },
      { key: 'material', label: 'Descrição' },
      { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'patrimonio', label: 'Patrimônio' },
      { key: 'modelo', label: 'Modelo' }, { key: 'marca', label: 'Marca' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ],
    ANDAIME_TIPOS.map((tipo) => ({ subtipo: tipo, material: tipo, unid: 'un', qtd: '0', status: 'Disponível', unidade: 'un' })),
    false
  ),
  makeTable(
    'EPI/EPC',
    [
      { key: 'material', label: 'Descrição' }, { key: 'unid', label: 'Unid.', align: 'center' },
      { key: 'qtd', label: 'Qtd.', align: 'center' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'ca', label: 'C.A.' },
      { key: 'modelo', label: 'Modelo' }, { key: 'marca', label: 'Marca' },
      { key: 'status', label: 'STATUS', align: 'center' }, { key: 'possuiManutencao', label: 'Possui Manutenção', align: 'center' },
      { key: 'observacao', label: 'Observação' }, { key: 'localizacao', label: 'Local' },
      { key: 'serviceOS', label: 'Serviço (OS)' }, { key: 'unidade', label: 'Unidade', align: 'center' }
    ], [], false
  ),
  makeTable(
    'Alugados - Gases',
    [
      { key: 'fornecedor', label: 'Fornecedor' },
      ...INITIAL_GAS_TYPES.map(g => ({ key: `gas${normalizeKey(g)}`, label: g, align: 'center' as const })),
      { key: 'total', label: 'TOTAL', align: 'center' },
      { key: 'dataDevolucao', label: 'Data de Devolução', align: 'center' },
      { key: 'actions', label: '', align: 'right' }
    ], [], false
  ),
  makeTable(
    'Alugados - Equipamentos',
    [
      { key: 'equipamento', label: 'Nome do Equipamento' }, { key: 'dataAluguel', label: 'Data de Aluguel', align: 'center' },
      { key: 'dataDevolucao', label: 'Data de Devolução', align: 'center' },
      { key: 'descricao', label: 'Descrição' }, { key: 'peso', label: 'Peso', align: 'center' }, { key: 'localizacao', label: 'Local' }, { key: 'serviceOS', label: 'Serviço (OS)' }
    ], [], false
  )
];


// Colunas canônicas (estrutura definida em código) por nome de tabela.
const CANONICAL_COLUMNS_BY_TABLE = new Map<string, StockColumn[]>(
  STOCK_TABLES.map((table) => [table.name, table.columns])
);

// Reconcilia as colunas de uma tabela persistida (que pode estar com a estrutura ANTIGA,
// ex.: sem a coluna "peso") com as colunas canônicas do código, preservando as linhas e
// quaisquer colunas extras que o usuário tenha criado. A tabela de gases tem colunas
// dinâmicas (tipos de gás) → mantém as persistidas como estão.
const reconcileTableColumns = (table: StockTable): StockColumn[] => {
  // "item" saiu de vez da grade (era só o id automático do registro, já exibido em
  // nenhum lugar útil) — filtrado aqui mesmo pra tabelas JÁ PERSISTIDAS com essa coluna
  // antiga também pararem de mostrá-la, não só as novas. Mesmo caso de "subitens" (Andaimes),
  // substituída pelo campo Tipo ('subtipo').
  const persisted = (Array.isArray(table.columns) ? table.columns : [])
    .filter((column) => column.key !== 'item' && column.key !== 'subitens');
  if (normalizeKey(table.name) === 'alugadosgases') {
    // Colunas de tipo de gás são dinâmicas (o usuário pode cadastrar novos tipos em tempo
    // de uso) — por isso a tabela de gases não usa o merge genérico abaixo (que reordenaria
    // tudo pelas colunas canônicas primeiro). Em vez de ignorar completamente as colunas
    // canônicas novas (ex.: "Data de Devolução", adicionada depois que esta tabela já tinha
    // sido persistida), insere só as que ainda faltam, na posição logo antes de "actions"
    // (ou no fim, se não houver coluna de ações) — preserva a ordem/posição das colunas de
    // gás já existentes.
    const persistedKeys = new Set(persisted.map((column) => column.key));
    const faltantes = (CANONICAL_COLUMNS_BY_TABLE.get(table.name) || [])
      .filter((column) => !persistedKeys.has(column.key) && !column.key.startsWith('gas'));
    if (faltantes.length === 0) return [...persisted];
    const resultado = [...persisted];
    const posicaoActions = resultado.findIndex((column) => column.key === 'actions');
    resultado.splice(posicaoActions >= 0 ? posicaoActions : resultado.length, 0, ...faltantes);
    return resultado;
  }
  const canonical = CANONICAL_COLUMNS_BY_TABLE.get(table.name);
  if (!canonical) return [...persisted]; // tabela custom/desconhecida: mantém como está
  const canonicalKeys = new Set(canonical.map((column) => column.key));
  const extras = persisted.filter((column) => !canonicalKeys.has(column.key));
  return [...canonical, ...extras];
};

// Tabelas renomeadas no código depois de já terem sido salvas: o nome identifica a tabela
// (e cada linha guarda o seu em `tableName`), então a cópia salva com o nome antigo é
// renomeada ao carregar — senão sobraria como uma tabela solta, fora da sua categoria.
const TABELAS_RENOMEADAS: Record<string, string> = {
  'TI-ELETRÔNICO': 'TI-ELETRÔNICOS',
  'TI-ELETRONICOS': 'TI-ELETRÔNICOS',
};

const renomearTabelaAntiga = (table: StockTable): StockTable => {
  const novoNome = TABELAS_RENOMEADAS[table.name];
  if (!novoNome) return table;
  return {
    ...table,
    name: novoNome,
    rows: Array.isArray(table.rows) ? table.rows.map((row) => ({ ...row, tableName: novoNome })) : [],
  };
};

// Mesmo formato do estado local da tela, a partir do objeto do servidor (ou do próprio estado
// local): ids de linha únicos, tabelas renomeadas, colunas reconciliadas com o código, status
// normalizado e tabelas novas do código incluídas. Campo ausente no servidor fica com `padrao`.
// Idempotente — aplicar duas vezes dá o mesmo resultado (a mesclagem depende disso).
const normalizarEstadoEstoque = (almox: any, padrao: EstadoEstoque): EstadoEstoque => {
  const a = semIdsDeLinhaRepetidos(almox && typeof almox === 'object' ? almox : {});
  let tables = padrao.tables;
  if (Array.isArray(a.tables)) {
    const persistidas = a.tables.map(renomearTabelaAntiga).map((table: StockTable) => ({
      ...table,
      columns: reconcileTableColumns(table),
      rows: Array.isArray(table.rows)
        ? table.rows.map((row) => {
            const values = normalizeRowValues(row.values);
            return { ...row, values: table.name === 'Andaimes' ? normalizarItemAndaime(values) : values };
          })
        : [],
    }));
    // Categoria/subtipo NOVO no código (ex.: "Eslingas", "Caixa Metálica / Skid") que a
    // instância ainda não tinha salvo — sem isso a tabela nova nunca aparecia.
    const nomesPersistidos = new Set(persistidas.map((t: StockTable) => t.name));
    tables = [...persistidas, ...STOCK_TABLES.filter((t) => !nomesPersistidos.has(t.name))];
  }
  const lista = (v: any, p: any[]) => (Array.isArray(v) ? v : p);
  return {
    tables,
    gasTypes: lista(a.gasTypes, padrao.gasTypes),
    allocations: lista(a.allocations, padrao.allocations),
    baixasHistorico: lista(a.baixasHistorico, padrao.baixasHistorico),
    alocacoesHistorico: lista(a.alocacoesHistorico, padrao.alocacoesHistorico),
    romaneiosHistorico: lista(a.romaneiosHistorico, padrao.romaneiosHistorico),
    manutencaoHistorico: lista(a.manutencaoHistorico, padrao.manutencaoHistorico),
    imagensPorItem: a.imagensPorItem && typeof a.imagensPorItem === 'object' ? a.imagensPorItem : padrao.imagensPorItem,
  };
};

const getCommonColumns = (tables: StockTable[]) => {
  if (tables.length === 0) return sharedColumns;

  const commonKeys = tables.reduce<Set<string>>((accumulator, table, index) => {
    const tableKeys = new Set(table.columns.map((column) => column.key));
    if (index === 0) return tableKeys;
    return new Set([...accumulator].filter((key) => tableKeys.has(key)));
  }, new Set<string>());

  return sharedColumns.filter((column) => commonKeys.has(column.key));
};

const createRegisterValues = (table?: StockTable, baseValues: Record<string, string> = {}) => {
  const values: Record<string, string> = {};
  const columns = table?.columns || sharedColumns;

  columns.forEach((column) => {
    // `normalizeKey(column.key)` (não só `column.label`) cobre linhas salvas antes da correção
    // de `makeRow`, que gravava a chave em minúsculo (ex.: "dataaluguel" em vez de "dataAluguel")
    // — sem isso, editar uma linha antiga dessas reabria o campo em branco.
    const previous = baseValues[column.key] || baseValues[normalizeKey(column.key)] || baseValues[normalizeKey(column.label)] || '';

    if (column.key === 'item') {
      values[column.key] = previous || generateItemId(table?.name || 'item', table?.rows.length ?? 0);
      return;
    }

    if (column.key === 'status') {
      values[column.key] = previous || getDefaultStatusForTable(table?.name);
      return;
    }

    if (column.key === 'possuiManutencao') {
      values[column.key] = previous || 'Não';
      return;
    }

    if (table?.name === 'Alugados - Gases') {
      if (column.key.startsWith('gas') && previous === '') {
        values[column.key] = '0';
        return;
      }
      if (column.key === 'total' && previous === '') {
        values[column.key] = '0';
        return;
      }
    }

    values[column.key] = previous;
  });

  return values;
};

export function EstoqueView({ searchQuery, mode = 'manage' }: StockViewProps) {
  const { os, obras, almoxerifado, saveEntity, loading, manualRefreshTick, userSession } = useErp() as any;

  // Rótulo EXIBIDO da OS: "<número> — <embarcação>" (padrão do ERP). Só para a interface —
  // `getOsOptionLabel` continua sendo a identidade usada para casar/gravar valores, então
  // registros antigos (romaneio, histórico de baixa) seguem batendo.
  const osDisplayLabel = React.useCallback(
    (item: any) => formatOsLabel(item, obras) || getOsOptionLabel(item),
    [obras],
  );
  // Último `manualRefreshTick` (ErpContext) já processado — só serve pra avisar quando o
  // "Atualizar" do Header é clicado com o formulário de cadastro aberto (ver sincronização abaixo).
  const ultimoRefreshTickProcessado = useRef(manualRefreshTick);
  const [ordensServicoBackend, setOrdensServicoBackend] = useState<OrdemServicoResumo[]>([]);
  const [publicSearch, setPublicSearch] = useState<string>(searchQuery || '');

  const [tables, setTables] = useState<StockTable[]>(() => STOCK_TABLES.map((table) => ({
    ...table,
    columns: [...table.columns],
    rows: []
  })));
  
  const [selectedCategory, setSelectedCategory] = useState<'Todos' | 'Materiais' | 'Equipamentos' | 'Alugados' | 'Caixa Metálica / Skid' | 'Andaimes'>('Materiais');
  const [selectedType, setSelectedType] = useState<string>('');
  const [filtro, setFiltro] = useState<string>(searchQuery || '');
  const [selectedOsFilter, setSelectedOsFilter] = useState<string>('');
  const [selectedStatusFilter, setSelectedStatusFilter] = useState<string>('');
  
  const [isRegisterOpen, setIsRegisterOpen] = useState(false);
  const [registerTableName, setRegisterTableName] = useState<string>(tables[0]?.name || '');
  const [registerValues, setRegisterValues] = useState<Record<string, string>>(() => createRegisterValues(tables[0]));
  const [activeRowTarget, setActiveRowTarget] = useState<{ tableName: string; rowId: string } | null>(null);
  const [editingRowTarget, setEditingRowTarget] = useState<{ tableName: string; rowId: string } | null>(null);

  const [manutencaoHistorico, setManutencaoHistorico] = useState<ManutencaoHistoricoItem[]>([]);
  const [manutencaoEntradaAlvo, setManutencaoEntradaAlvo] = useState<{ row: StockRow; numeroManutencao: string } | null>(null);

  // Imagem de cada item (1 por item), guardada à parte de `tables` — se ficasse dentro de
  // `row.values`, "Editar item" reconstrói os values só a partir das colunas do formulário
  // (ver handleSaveRegister) e apagaria a imagem na primeira edição. Chave = StockRow.id.
  const [imagensPorItem, setImagensPorItem] = useState<Record<string, { url: string; backendId?: number; nome?: string }>>({});
  const [isUploadingImagem, setIsUploadingImagem] = useState(false);
  const [lightboxImageUrl, setLightboxImageUrl] = useState<string | null>(null);

  const [gasTypes, setGasTypes] = useState<string[]>(INITIAL_GAS_TYPES);
  const [newGasName, setNewGasName] = useState('');
  const [expandedGasRows, setExpandedGasRows] = useState<Set<string>>(new Set());
  const [baixasHistorico, setBaixasHistorico] = useState<BaixaHistoricoItem[]>([]);
  const [alocacoesHistorico, setAlocacoesHistorico] = useState<AllocationHistoricoItem[]>([]);
  const [romaneiosHistorico, setRomaneiosHistorico] = useState<RomaneioHistoricoItem[]>([]);
  const [isBaixaModalOpen, setIsBaixaModalOpen] = useState(false);
  const [baixaTargetRow, setBaixaTargetRow] = useState<StockRow | null>(null);
  const [baixaForm, setBaixaForm] = useState({
    osId: '',
    dataBaixa: new Date().toISOString().slice(0, 10),
    motivo: ''
  });
  
  const [isAllocateModalOpen, setIsAllocateModalOpen] = useState(false);
  const [allocations, setAllocations] = useState<GasAllocation[]>(() => {
    if (almoxerifado?.allocations && Array.isArray(almoxerifado.allocations)) {
      return almoxerifado.allocations;
    }
    return [];
  });
  const [allocateForm, setAllocateForm] = useState({
    supplierRowId: '',
    gasName: '',
    quantity: '1',
    local: '',
    serviceOS: ''
  });

  const [isEquipAllocateModalOpen, setIsEquipAllocateModalOpen] = useState(false);
  const [equipAllocateForm, setEquipAllocateForm] = useState({
    rowId: '',
    tableName: '',
    equipName: '',
    local: '',
    osId: ''
  });

  const [selectedForRomaneio, setSelectedForRomaneio] = useState<Set<string>>(new Set());
  const [isRomaneioModalOpen, setIsRomaneioModalOpen] = useState(false);
  const [romaneioOsId, setRomaneioOsId] = useState<string>('');
  // Quantidade de baixa por material selecionado (chave `tableName::rowId`).
  const [romaneioQuantities, setRomaneioQuantities] = useState<Record<string, string>>({});

  // Essa tela busca as OS de novo (além do `os` do contexto) pra não perder uma recém-criada
  // que ainda não chegou no contexto — mas essa busca é assíncrona e começa vazia a CADA mount.
  // Sem um sinal de "carregando", o Select de "Serviço (OS)" abria vazio pra quem clicasse
  // rápido demais (ex.: editar um item assim que a tela abre), parecendo quebrado/sumido.
  const [carregandoOS, setCarregandoOS] = useState(true);

  useEffect(() => {
    let mounted = true;

    const carregarOrdensServico = async () => {
      try {
        const ordens = await getOrdensServico();
        if (mounted) {
          setOrdensServicoBackend(ordens);
        }
      } catch (error) {
        console.error('Erro ao carregar ordens de servico do backend:', error);
        if (mounted) {
          setOrdensServicoBackend([]);
        }
      } finally {
        if (mounted) setCarregandoOS(false);
      }
    };

    void carregarOrdensServico();

    return () => {
      mounted = false;
    };
  }, []);

  const availableOS = useMemo(() => {
    const backend = Array.isArray(ordensServicoBackend) ? ordensServicoBackend : [];
    const ctx = Array.isArray(os) ? os : [];

    // Regra: só OS APROVADAS podem receber alocação/baixa (mesma regra da Produção).
    // A aprovação é gravada no contexto (workspace) pela CRM, então priorizamos o contexto
    // para não ser ofuscado por um registro "pendente" vindo do backend com o mesmo número.
    const result: any[] = [];
    const seen = new Set<string>();

    const adicionar = (item: any) => {
      if (!isOsAprovada(item)) return;
      const val = getOsStableValue(item as any) || String((item as any)?.id || '');
      if (!val || seen.has(val)) return;
      seen.add(val);
      result.push(item);
    };

    ctx.forEach(adicionar);
    backend.forEach(adicionar);

    return result;
  }, [ordensServicoBackend, os]);

  React.useEffect(() => {
    if (isEquipAllocateModalOpen) {
      console.log('[EstoqueView] Equip allocation modal opened', { availableOS, os });
    }
  }, [isEquipAllocateModalOpen, availableOS, os]);

  // ---- Sincronização com o servidor (ver estoqueMescla.ts) ----------------------------------
  // `baseRef` = versão do servidor de que o estado local partiu. Toda vez que o contexto traz
  // uma versão nova (polling de 45s, foco de aba, "Atualizar" ou a gravação de outra tela),
  // ela é mesclada ao que está na tela — quem está com o Estoque aberto (o admin inclusive)
  // passa a ver o que os outros lançaram, sem perder o que ainda não foi gravado. Antes a tela
  // carregava o servidor UMA vez e o auto-save regravava essa cópia antiga por cima de tudo,
  // apagando lançamentos feitos por outras pessoas nesse meio-tempo.
  const estadoLocal: EstadoEstoque = useMemo(() => ({
    tables, gasTypes, allocations, baixasHistorico, alocacoesHistorico, romaneiosHistorico, manutencaoHistorico, imagensPorItem,
  }), [tables, gasTypes, allocations, baixasHistorico, alocacoesHistorico, romaneiosHistorico, manutencaoHistorico, imagensPorItem]);
  const estadoLocalRef = useRef(estadoLocal);
  estadoLocalRef.current = estadoLocal;
  const baseRef = useRef<EstadoEstoque | null>(null);

  const aplicarEstado = useCallback((e: EstadoEstoque) => {
    setTables(e.tables);
    setGasTypes(e.gasTypes);
    setAllocations(e.allocations);
    setBaixasHistorico(e.baixasHistorico);
    setAlocacoesHistorico(e.alocacoesHistorico);
    setRomaneiosHistorico(e.romaneiosHistorico);
    setManutencaoHistorico(e.manutencaoHistorico);
    setImagensPorItem(e.imagensPorItem);
  }, []);

  useEffect(() => {
    // Com o formulário de cadastro aberto, espera fechar (o efeito roda de novo quando
    // `isRegisterOpen` muda) — trocar `tables` por baixo de um cadastro em andamento pode
    // descasar `registerValues` da linha sendo editada.
    if (manualRefreshTick !== ultimoRefreshTickProcessado.current && isRegisterOpen) {
      toast.error('Feche o formulário de cadastro antes de atualizar os dados desta tela.');
    }
    ultimoRefreshTickProcessado.current = manualRefreshTick;
    if (loading || isRegisterOpen) return;

    const local = normalizarEstadoEstoque(estadoLocalRef.current, estadoLocalRef.current);
    if (!almoxerifado || typeof almoxerifado !== 'object') {
      if (!baseRef.current) baseRef.current = local; // servidor vazio/indisponível: parte do padrão
      return;
    }
    const servidor = normalizarEstadoEstoque(almoxerifado, local);
    const base = baseRef.current;
    if (!base) {
      baseRef.current = servidor;
      aplicarEstado(servidor);
      return;
    }
    if (mesmoEstoque(servidor, base)) return; // nada de novo no servidor
    const mesclado = mesclarEstoque(base, local, servidor);
    baseRef.current = servidor;
    if (!mesmoEstoque(mesclado, local)) aplicarEstado(mesclado);
  }, [loading, almoxerifado, manualRefreshTick, isRegisterOpen, aplicarEstado]);

  // Auto-save: grava só se o estado local difere da base, e grava a MESCLA com a versão mais
  // recente do servidor (nunca a cópia local inteira). Debounce de 400ms: a hidratação e os
  // handlers chamam vários `setXxx` em sequência que nem sempre colapsam num commit só.
  const salvandoRef = useRef(false);
  // Mudança feita enquanto uma gravação estava em andamento: grava de novo ao terminar.
  const [regravar, setRegravar] = useState(0);
  const regravarPendenteRef = useRef(false);
  useEffect(() => {
    const timeoutId = window.setTimeout(async () => {
      const base = baseRef.current;
      if (!base) return;
      if (salvandoRef.current) { regravarPendenteRef.current = true; return; }
      const local = normalizarEstadoEstoque(estadoLocalRef.current, estadoLocalRef.current);
      if (mesmoEstoque(local, base)) return;
      salvandoRef.current = true;
      try {
        const mesclado = await comAlmoxarifadoAtual(async (bruto) => {
          const servidor = normalizarEstadoEstoque(bruto, local);
          const resultado = mesclarEstoque(base, local, servidor);
          await saveEntity('almoxerifado', { ...bruto, version: 2, ...resultado });
          return resultado;
        });
        if (!mesclado) return; // comAlmoxarifadoAtual já avisou o usuário
        baseRef.current = mesclado;
        // O que a pessoa mudou enquanto gravava continua valendo (e será gravado em seguida).
        const atual = normalizarEstadoEstoque(estadoLocalRef.current, estadoLocalRef.current);
        const proximo = mesclarEstoque(local, atual, mesclado);
        if (!mesmoEstoque(proximo, atual)) aplicarEstado(proximo);
        if (!mesmoEstoque(proximo, mesclado)) regravarPendenteRef.current = true;
      } finally {
        salvandoRef.current = false;
        if (regravarPendenteRef.current) {
          regravarPendenteRef.current = false;
          setRegravar((n) => n + 1);
        }
      }
    }, 400);
    return () => window.clearTimeout(timeoutId);
  }, [estadoLocal, saveEntity, aplicarEstado, regravar]);

  // Seleção do romaneio: é de cada pessoa, não do estoque — fica no navegador de quem
  // seleciona. Antes ia no objeto compartilhado do almoxarifado: marcar um item regravava o
  // estoque inteiro e a seleção de um usuário aparecia/sumia na tela de outro.
  const chaveSelecaoRomaneio = `erp-romaneio-selecao:${userSession?.cpf || userSession?.email || 'anon'}`;
  useEffect(() => {
    try {
      const salvo = window.localStorage.getItem(chaveSelecaoRomaneio);
      if (salvo) setSelectedForRomaneio(new Set(JSON.parse(salvo)));
    } catch { /* sem storage disponível */ }
  }, [chaveSelecaoRomaneio]);
  useEffect(() => {
    try { window.localStorage.setItem(chaveSelecaoRomaneio, JSON.stringify(Array.from(selectedForRomaneio))); } catch { /* idem */ }
  }, [chaveSelecaoRomaneio, selectedForRomaneio]);

  const handleRemoveGas = (gasToRemove: string) => {
    setGasTypes((prev) => prev.filter((g) => g !== gasToRemove));

    const gasKeyToRemove = `gas${normalizeKey(gasToRemove)}`;
    setRegisterValues((prev) => {
      const next = { ...prev };
      delete next[gasKeyToRemove];
      
      const newTotal = gasTypes
        .filter(g => g !== gasToRemove)
        .reduce((sum, g) => sum + (Number(next[`gas${normalizeKey(g)}`]) || 0), 0);
      
      next['total'] = String(newTotal);
      return next;
    });

    setTables((prevTables) =>
      prevTables.map((table) => {
        if (table.name === 'Alugados - Gases') {
          return {
            ...table,
            rows: table.rows.map((row) => {
              const newValues = { ...row.values };
              delete newValues[gasKeyToRemove];
              return { ...row, values: newValues };
            }),
          };
        }
        return table;
      })
    );

    setAllocations((prev) => prev.filter((a) => a.gasName !== gasToRemove));
  };

  useEffect(() => {
    setTables((prevTables) =>
      prevTables.map((table) => {
        if (table.name === 'Alugados - Gases') {
          const baseCols: StockColumn[] = [
            { key: 'fornecedor', label: 'Fornecedor' }
          ];
          const gasCols: StockColumn[] = gasTypes.map((g) => ({
            key: `gas${normalizeKey(g)}`,
            label: g,
            align: 'center'
          }));
          const endCols: StockColumn[] = [
            { key: 'total', label: 'TOTAL', align: 'center' },
            { key: 'dataDevolucao', label: 'Data de Devolução', align: 'center' },
            { key: 'actions', label: '', align: 'right' }
          ];
          return { ...table, columns: [...baseCols, ...gasCols, ...endCols] };
        }
        return table;
      })
    );
  }, [gasTypes]);

  const categoryMap = {
    'Todos': [],
    'Materiais': [],
    'Equipamentos': EQUIPAMENTOS_TABLE_NAMES,
    'Alugados': ['Gases', 'Equipamentos'],
    'Caixa Metálica / Skid': [],
    'Andaimes': ANDAIME_TIPOS
  };

  useEffect(() => {
    if (!selectedType && selectedCategory === 'Andaimes') {
      setSelectedType(ALL_TYPES_VALUE);
    } else if (!selectedType && (selectedCategory === 'Materiais' || selectedCategory === 'Caixa Metálica / Skid')) {
      setSelectedType(selectedCategory);
    } else if (!selectedType && selectedCategory !== 'Materiais' && selectedCategory !== 'Todos') {
      const types = categoryMap[selectedCategory] as string[];
      if (types.length > 0) {
        setSelectedType(types[0]);
      }
    }
  }, []);

  useEffect(() => {
    setFiltro(searchQuery || '');
  }, [searchQuery]);

  useEffect(() => {
    setPublicSearch(searchQuery || '');
  }, [searchQuery, mode]);

  useEffect(() => {
    const types = categoryMap[selectedCategory] as string[];
    if (selectedCategory === 'Andaimes') {
      setSelectedType(ALL_TYPES_VALUE);
    } else if (selectedCategory === 'Materiais' || selectedCategory === 'Caixa Metálica / Skid') {
      setSelectedType(selectedCategory);
    } else if (selectedCategory === 'Todos') {
      setSelectedType('');
    } else if (types.length > 0 && !types.includes(selectedType)) {
      setSelectedType(types[0]);
    }
  }, [selectedCategory]);

  const getVisibleTables = () => {
    if (selectedCategory === 'Todos') return tables;
    if (selectedCategory === 'Materiais') return tables.filter(t => t.name === 'Materiais');
    if (selectedCategory === 'Caixa Metálica / Skid') return tables.filter(t => t.name === 'Caixa Metálica / Skid');
    if (selectedCategory === 'Andaimes') return tables.filter(t => t.name === 'Andaimes');
    if (selectedCategory === 'Equipamentos') {
      if (selectedType === ALL_TYPES_VALUE) {
        const tipos = categoryMap['Equipamentos'] as string[];
        return tables.filter(t => tipos.includes(t.name));
      }
      return tables.filter(t => t.name === selectedType);
    }
    if (selectedCategory === 'Alugados') {
      return selectedType === 'Gases'
        ? tables.filter(t => t.name === 'Alugados - Gases')
        : tables.filter(t => t.name === 'Alugados - Equipamentos');
    }
    return [];
  };

  const visibleTables = getVisibleTables();
  // "Todos os tipos" (Equipamentos): junta as linhas dos 6 subtipos num único pseudo-table,
  // com um conjunto de colunas comuns a todos eles — os demais usos de `selectedTable`
  // (contagem, botão "Registrar Item", filtros) continuam funcionando sem mudança porque
  // `visibleRows`/`visibleColumns` só dependem desta estrutura, nunca de um nome de tabela real.
  const selectedTable = useMemo(() => {
    if (selectedCategory === 'Todos') {
      return {
        name: 'Todos',
        columns: TODAS_CATEGORIAS_COLUMNS,
        rows: visibleTables.flatMap((table) => table.rows),
      };
    }
    if (selectedCategory === 'Equipamentos' && selectedType === ALL_TYPES_VALUE) {
      return {
        name: 'Todos os tipos',
        columns: EQUIPAMENTOS_TODOS_TIPOS_COLUMNS,
        rows: visibleTables.flatMap((table) => table.rows),
      };
    }
    // Andaimes com um tipo escolhido: mesma tabela, só as linhas daquele tipo.
    if (selectedCategory === 'Andaimes' && selectedType !== ALL_TYPES_VALUE && visibleTables[0]) {
      return {
        ...visibleTables[0],
        rows: visibleTables[0].rows.filter((row) => row.values.subtipo === selectedType),
      };
    }
    return visibleTables[0] || { name: 'Vazio', columns: [], rows: [] };
  }, [visibleTables, selectedCategory, selectedType]);
  
  const visibleColumns = useMemo(() => {
    const cols = [...selectedTable.columns];
    if (!cols.some(c => c.key === 'actions')) {
      cols.push({ key: 'actions', label: '', align: 'right' });
    }
    if (!cols.some(c => c.key === '__select__')) {
      cols.unshift({ key: '__select__', label: '', align: 'center' });
    }
    return cols;
  }, [selectedTable]);

  const visibleRows = useMemo(() => {
    const query = filtro.toLowerCase().trim();
    return selectedTable.rows.filter((row) => {
      const matchesOsFilter = !selectedOsFilter || (() => {
        const rowServiceOs = cleanValue(row.values.serviceOS);
        const selectedOs = availableOS.find((item: any) => getOsOptionValue(item) === selectedOsFilter);

        if (!selectedOs) {
          return normalizeKey(rowServiceOs).includes(normalizeKey(selectedOsFilter));
        }

        const selectedLabels = [
          getOsOptionValue(selectedOs),
          selectedOs.numeroOs,
          selectedOs.cc,
          selectedOs.projeto
        ].filter(Boolean).map((value) => normalizeKey(String(value)));

        if (selectedLabels.some((value) => value && normalizeKey(rowServiceOs).includes(value))) {
          return true;
        }

        if (row.tableName === 'Alugados - Gases') {
          return allocations.some((allocation) =>
            allocation.supplierRowId === row.id && selectedLabels.some((value) => value && normalizeKey(allocation.serviceOS).includes(value))
          );
        }

        return false;
      })();

      const matchesQuery = !query || (() => {
      const matchesColumns = visibleColumns.some((column) => valorDaCelula(row.values, column.key).toLowerCase().includes(query));
      return matchesColumns || (row.searchText || '').includes(query);
      })();

      const matchesStatusFilter = !selectedStatusFilter || normalizeStatus(row.values.status) === selectedStatusFilter;

      return matchesQuery && matchesOsFilter && matchesStatusFilter;
    });
  }, [allocations, availableOS, filtro, selectedOsFilter, selectedStatusFilter, selectedTable.rows, visibleColumns]);

  // Chaves selecionáveis pra Romaneio dentre as linhas visíveis (mesmo filtro que decide o
  // checkbox de cada linha, ver renderCell) — usadas pelo checkbox "selecionar tudo" do
  // cabeçalho da tabela, que só marca/desmarca o que está na tela agora.
  const selectableVisibleKeys = useMemo(
    () => visibleRows.filter((row) => !itemEstaEmManutencao(row)).map((row) => `${row.tableName}::${row.id}`),
    [visibleRows],
  );
  const allVisibleSelected = selectableVisibleKeys.length > 0 && selectableVisibleKeys.every((key) => selectedForRomaneio.has(key));
  const someVisibleSelected = selectableVisibleKeys.some((key) => selectedForRomaneio.has(key));

  const toggleSelectAllVisible = () => {
    setSelectedForRomaneio((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) selectableVisibleKeys.forEach((key) => next.delete(key));
      else selectableVisibleKeys.forEach((key) => next.add(key));
      return next;
    });
  };

  // Exporta exatamente o que está sendo exibido (respeitando categoria/tipo/busca/OS/status
  // já aplicados) — cada categoria/subtipo tem seu próprio conjunto de colunas (equipamento
  // tem calibração/patrimônio/etc., material não), então as colunas da planilha vêm direto
  // de `visibleColumns`, a mesma fonte que já define as colunas da tabela na tela.
  const handleBaixarPlanilha = () => {
    if (visibleRows.length === 0) {
      toast.error('Não há itens para exportar com os filtros atuais.');
      return;
    }

    const colunasExport = visibleColumns.filter((coluna) => coluna.key !== '__select__' && coluna.key !== 'actions');
    const cabecalho = colunasExport.map((coluna) => coluna.label || coluna.key);
    const linhas = visibleRows.map((row) =>
      colunasExport.map((coluna) => {
        if (coluna.key === '__tipo__') return row.tableName;
        return valorDaCelula(row.values, coluna.key);
      })
    );

    const nomeAba = (selectedCategory === 'Andaimes' && selectedType === ALL_TYPES_VALUE ? 'Andaimes' : selectedCategory === 'Equipamentos' && selectedType === ALL_TYPES_VALUE ? 'Todos os tipos' : (selectedType || selectedCategory))
      .replace(/[:\\/?*[\]]/g, '-')
      .slice(0, 31) || 'Estoque';

    const identificadorArquivo = selectedCategory === 'Todos'
      ? 'todas-as-categorias'
      : selectedCategory === 'Equipamentos'
      ? (selectedType === ALL_TYPES_VALUE ? 'todos-os-tipos' : selectedType)
      : selectedCategory === 'Alugados'
      ? `alugados-${selectedType}`
      : selectedCategory === 'Andaimes' && selectedType !== ALL_TYPES_VALUE
      ? `andaimes-${selectedType}`
      : selectedCategory;
    const nomeArquivo = `estoque-${identificadorArquivo}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');

    void baixarPlanilha(`${nomeArquivo}.xlsx`, nomeAba, [cabecalho, ...linhas]);
    toast.success(`Planilha gerada com ${visibleRows.length} item(ns).`);
  };

  // Modo "public" (Consulta ao Estoque) é só leitura, então lê direto do estoque do contexto
  // em vez da cópia local `tables` — essa tela não escreve nada, então não precisa (nem deve)
  // herdar a trava de "hidrata uma vez só" que a tela de cadastro usa pra não se auto-sobrepor.
  // Lendo do contexto, a Consulta acompanha o que o ErpContext já busca sozinho a cada 45s/foco
  // de aba, sem precisar de F5 pra ver o que outra pessoa cadastrou enquanto a tela já estava
  // aberta (antes, `tables` local congelava no que a tela tinha ao abrir e nunca mais mudava).
  const publicSourceTables: StockTable[] = useMemo(() => {
    if (mode !== 'public') return tables;
    return Array.isArray(almoxerifado?.tables) ? almoxerifado.tables : [];
  }, [mode, tables, almoxerifado]);

  const publicRows = useMemo(() => {
    const query = publicSearch.toLowerCase().trim();

    return publicSourceTables.flatMap((table) => (table.rows || []).filter((row) => {
      if (!query) return true;

      const searchableName = [
        row.values.item,
        row.values.material,
        row.values.nome,
        row.values.equipamento,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      return searchableName.includes(query);
    }).map((row) => ({ ...row, tableName: table.name })));
  }, [publicSearch, publicSourceTables]);

  const currentRegisterTable = useMemo(
    () => tables.find((table) => table.name === registerTableName) || tables[0],
    [registerTableName, tables]
  );
  const registerTableIcon = getTableIconConfig(currentRegisterTable?.name || '');
  
  const activeRow = useMemo(() => {
    if (!activeRowTarget) return null;
    const table = tables.find((item) => item.name === activeRowTarget.tableName);
    const row = table?.rows.find((item) => item.id === activeRowTarget.rowId);
    if (!table || !row) return null;
    return { table, row };
  }, [activeRowTarget, tables]);

  useEffect(() => {
    if (!isRegisterOpen || !currentRegisterTable) return;
    setRegisterValues((previous) => createRegisterValues(currentRegisterTable, previous));
  }, [currentRegisterTable, isRegisterOpen]);

  useEffect(() => {
    if (!isAllocateModalOpen || !allocateForm.serviceOS) return;
    const { osLocal } = resolveSelectedOsData(allocateForm.serviceOS);
    if (osLocal && allocateForm.local !== osLocal) {
      setAllocateForm((previous) => ({ ...previous, local: osLocal }));
    }
  }, [allocateForm.serviceOS, allocateForm.local, isAllocateModalOpen]);

  useEffect(() => {
    if (!isEquipAllocateModalOpen || !equipAllocateForm.osId) return;
    const { osLocal } = resolveSelectedOsData(equipAllocateForm.osId);
    if (osLocal && equipAllocateForm.local !== osLocal) {
      setEquipAllocateForm((previous) => ({ ...previous, local: osLocal }));
    }
  }, [equipAllocateForm.osId, equipAllocateForm.local, isEquipAllocateModalOpen]);

  if (mode === 'public') {
    return (
      <div className="flex flex-1 flex-col overflow-hidden bg-gradient-to-br from-[#101f3d] via-[#0d1830] to-[#0b1220]">
        <div className="border-b border-white/5 p-8 pb-6">
          <div className="flex flex-wrap items-start justify-between gap-6">
            <div>
              <h1 className="text-3xl font-black uppercase tracking-wide text-white flex items-center drop-shadow-md">
                <Package className="mr-3 text-amber-400" size={32} />
                Estoque
              </h1>
              <p className="mt-2 text-xs font-bold uppercase tracking-widest text-white/40">
                Consulta pública de itens disponíveis no estoque
              </p>
            </div>
          </div>
        </div>

        <div className="px-8 pt-6">
          <div className="flex items-center gap-3 rounded-[24px] border border-white/5 bg-white/[0.03] px-4 py-3 shadow-xl backdrop-blur-md">
            <Search size={16} className="text-white/45 shrink-0" />
            <Input
              value={publicSearch}
              onChange={(event) => setPublicSearch(event.target.value)}
              placeholder="Pesquisar por nome"
              className="h-10 border-0 bg-transparent px-0 text-white placeholder:text-white/30 shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 px-8 pt-4">
          <div className="flex items-center gap-2 rounded-full border border-white/5 bg-white/5 px-4 py-1.5 text-[11px] font-bold uppercase tracking-wider text-white/60 shadow-sm">
            <Layers3 size={14} className="text-amber-400" />
            Pesquisa por nome
          </div>
          <div className="rounded-full border border-white/5 bg-white/5 px-4 py-1.5 text-[11px] font-bold uppercase tracking-wider text-white/50 shadow-sm">
            Exibindo {publicRows.length} registros
          </div>
        </div>

        <div className="flex-1 overflow-auto px-8 py-4 pb-8">
          {publicRows.length === 0 ? (
            <div className="flex h-full items-center justify-center rounded-[24px] border border-white/5 bg-white/[0.02] backdrop-blur shadow-inner">
              <div className="text-center">
                <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl border border-white/5 bg-[#0b1220]/50 shadow-sm">
                  <Package size={28} className="text-white/30" />
                </div>
                <p className="font-bold text-white/60">Nenhum item encontrado</p>
                <p className="mt-2 text-sm text-white/35">Tente outro nome na busca.</p>
              </div>
            </div>
          ) : (
            <div className="overflow-hidden rounded-[24px] border border-white/5 bg-[#0b1220]/40 shadow-xl backdrop-blur-md">
              <div className="overflow-auto">
                <table className="min-w-max w-full text-sm">
                  <thead className="sticky top-0 z-10 bg-[#131f37] shadow-sm">
                    <tr className="border-b border-white/10">
                      <th className="px-5 py-4 text-left text-[11px] font-bold uppercase tracking-wider text-white/50">Tabela</th>
                      <th className="px-5 py-4 text-left text-[11px] font-bold uppercase tracking-wider text-white/50">Item</th>
                      <th className="px-5 py-4 text-left text-[11px] font-bold uppercase tracking-wider text-white/50">Material</th>
                      <th className="px-5 py-4 text-center text-[11px] font-bold uppercase tracking-wider text-white/50">Quantidade</th>
                      <th className="px-5 py-4 text-center text-[11px] font-bold uppercase tracking-wider text-white/50">Unidade</th>
                      <th className="px-5 py-4 text-center text-[11px] font-bold uppercase tracking-wider text-white/50">Peso</th>
                      <th className="px-5 py-4 text-left text-[11px] font-bold uppercase tracking-wider text-white/50">Fornecedor</th>
                      <th className="px-5 py-4 text-left text-[11px] font-bold uppercase tracking-wider text-white/50">Local</th>
                      <th className="px-5 py-4 text-center text-[11px] font-bold uppercase tracking-wider text-white/50">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {publicRows.map((row) => {
                      const itemLabel = row.values.item || row.id;
                      const materialLabel = row.values.material || row.values.equipamento || row.values.nome || '—';

                      return (
                        <tr key={`${row.tableName}-${row.id}`} className="hover:bg-white/5 transition-colors">
                          <td className="px-5 py-4 align-middle text-[13px] text-white/80">{row.tableName}</td>
                          <td className="px-5 py-4 align-middle text-[13px] text-white/80">{itemLabel}</td>
                          <td className="px-5 py-4 align-middle text-[13px] text-white/80">{materialLabel}</td>
                          <td className="px-5 py-4 align-middle text-center text-[13px] text-white/80">{row.values.quantidade || row.values.qtd || '—'}</td>
                          <td className="px-5 py-4 align-middle text-center text-[13px] text-white/80">{row.values.unidade || row.values.unid || '—'}</td>
                          <td className="px-5 py-4 align-middle text-center text-[13px] text-white/80">{row.values.peso || '—'}</td>
                          <td className="px-5 py-4 align-middle text-[13px] text-white/80">{row.values.fornecedor || '—'}</td>
                          <td className="px-5 py-4 align-middle text-[13px] text-white/80">{row.values.localizacao || '—'}</td>
                          <td className="px-5 py-4 align-middle text-center">
                            <Badge variant="outline" className={`rounded-full border px-3 py-1 shadow-sm ${getStatusTone(row.values.status || '', row.tableName)}`}>
                              {row.values.status || '—'}
                            </Badge>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const closeRegisterModal = () => {
    setIsRegisterOpen(false);
    setEditingRowTarget(null);
  };

  const openRowDetails = (row: StockRow) => {
    setActiveRowTarget({ tableName: row.tableName, rowId: row.id });
  };

  const closeRowDetails = () => {
    setActiveRowTarget(null);
  };

  // Imagem do item exibido em "Detalhes do item" — 1 por item, sobe pro mesmo
  // repositório de documentos (disco) já usado pelo resto do sistema, e a URL fica em
  // `imagensPorItem` (guardado à parte de `tables`, ver comentário no useState).
  const handleUploadImagemAtivo = async (file: File) => {
    if (!activeRowTarget) return;
    const isImagem = file.type.startsWith('image/');
    if (!isImagem) {
      toast.error('Selecione um arquivo de imagem (PNG, JPG, etc.).');
      return;
    }

    const rowId = activeRowTarget.rowId;
    const anterior = imagensPorItem[rowId];
    setIsUploadingImagem(true);
    try {
      const documento = await uploadDocumento(file, {
        vinculoTipo: 'almoxarifado',
        vinculoId: rowId,
        categoria: 'almoxarifado_imagem',
      });
      setImagensPorItem((prev) => ({
        ...prev,
        [rowId]: { url: documento.url, backendId: documento.backendId, nome: documento.nome },
      }));
      if (anterior?.backendId) {
        excluirDocumento(anterior.backendId).catch(() => { /* imagem antiga órfã não é crítico */ });
      }
      toast.success('Imagem adicionada.');
    } catch (error) {
      console.error('Erro ao subir imagem do item:', error);
      toast.error('Não foi possível enviar a imagem. Tente novamente.');
    } finally {
      setIsUploadingImagem(false);
    }
  };

  const handleRemoverImagemAtivo = async () => {
    if (!activeRowTarget) return;
    const rowId = activeRowTarget.rowId;
    const atual = imagensPorItem[rowId];
    if (!atual) return;
    setImagensPorItem((prev) => {
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
    if (atual.backendId) {
      try {
        await excluirDocumento(atual.backendId);
      } catch {
        // segue mesmo se falhar — a referência local já foi removida
      }
    }
  };

  const openBaixaModal = (row: StockRow) => {
    const currentOs = cleanValue(row.values.serviceOS);
    const matchedOs = availableOS.find((ordemServico: any) => {
      const osValue = getOsOptionValue(ordemServico as any);
      const osLabel = getOsOptionLabel(ordemServico as any);
      const osId = String((ordemServico as any)?.id || '');
      return currentOs && (currentOs === osValue || currentOs === osLabel || currentOs === osId);
    });

    setBaixaTargetRow(row);
    setBaixaForm({
      osId: matchedOs ? String((matchedOs as any)?.id || getOsOptionValue(matchedOs as any)) : '',
      dataBaixa: new Date().toISOString().slice(0, 10),
      motivo: ''
    });
    setIsBaixaModalOpen(true);
  };

  const closeBaixaModal = () => {
    setIsBaixaModalOpen(false);
    setBaixaTargetRow(null);
  };

  const handleConfirmBaixa = async () => {
    if (!baixaTargetRow) return;

    const itemName = baixaTargetRow.values.material || baixaTargetRow.values.fornecedor || baixaTargetRow.values.equipamento || baixaTargetRow.values.item || 'item';
    const motivo = cleanValue(baixaForm.motivo);
    const osId = cleanValue(baixaForm.osId);
    const dataBaixa = cleanValue(baixaForm.dataBaixa);

    if (!osId || !dataBaixa || !motivo) {
      toast.error('Preencha OS, data e motivo para registrar a baixa.');
      return;
    }

    const selectedOs = availableOS.find((ordemServico: any) => {
      const osValue = getOsOptionValue(ordemServico as any);
      const osLabel = getOsOptionLabel(ordemServico as any);
      const currentId = String((ordemServico as any)?.id || '');
      return osId === osValue || osId === osLabel || osId === currentId;
    });
    const osLabel = selectedOs ? getOsOptionLabel(selectedOs as any) : osId;
    const osLocal = selectedOs ? getOsLocalExecution(selectedOs) : '';

    const novaBaixa = {
      id: `baixa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      dataBaixa,
      tableName: baixaTargetRow.tableName,
      itemLabel: itemName,
      statusAnterior: baixaTargetRow.values.status || '',
      motivo,
      osId,
      osLabel,
      localizacao: baixaTargetRow.values.localizacao || osLocal || '',
      serviceOS: osLabel,
      snapshot: { ...baixaTargetRow.values }
    };

    // Mesmo motivo de `handleSaveRegister`: dar baixa REMOVE uma linha, então é a operação mais
    // exposta à trava anti-encolhimento do backend se a cópia local de `tables` estiver
    // desatualizada (ver comentário detalhado em handleSaveRegister). Busca o estado atual do
    // servidor e aplica a remoção em cima dele, não da cópia local.
    const resultado = await comAlmoxarifadoAtual(async (base) => {
      const baseTables = Array.isArray(base.tables) ? base.tables : [];
      const baseAllocations = Array.isArray(base.allocations) ? base.allocations : [];
      const baseBaixasHistorico = Array.isArray(base.baixasHistorico) ? base.baixasHistorico : [];

      const nextTables = baseTables.map((table: any) => {
        if (table.name !== baixaTargetRow.tableName) return table;
        return { ...table, rows: table.rows.filter((row: StockRow) => row.id !== baixaTargetRow.id) };
      });
      const nextAllocations = baixaTargetRow.tableName === 'Alugados - Gases'
        ? baseAllocations.filter((allocation: GasAllocation) => allocation.supplierRowId !== baixaTargetRow.id)
        : baseAllocations;
      const nextBaixasHistorico = [novaBaixa, ...baseBaixasHistorico];

      await saveEntity('almoxerifado', {
        ...base,
        tables: nextTables,
        allocations: nextAllocations,
        baixasHistorico: nextBaixasHistorico,
      });
      return { nextTables, nextAllocations, nextBaixasHistorico };
    });

    if (!resultado) return;

    setTables(resultado.nextTables);
    setAllocations(resultado.nextAllocations);
    setBaixasHistorico(resultado.nextBaixasHistorico);

    if (baixaTargetRow.tableName === 'Alugados - Gases') {
      setExpandedGasRows((previous) => {
        const next = new Set(previous);
        next.delete(baixaTargetRow.id);
        return next;
      });
    }

    if (activeRowTarget?.tableName === baixaTargetRow.tableName && activeRowTarget?.rowId === baixaTargetRow.id) {
      setActiveRowTarget(null);
    }

    closeBaixaModal();
    setBaixaForm({
      osId: '',
      dataBaixa: new Date().toISOString().slice(0, 10),
      motivo: ''
    });
  };

  const openEditFromRow = () => {
    if (!activeRow) return;
    setEditingRowTarget({ tableName: activeRow.table.name, rowId: activeRow.row.id });
    setRegisterTableName(activeRow.table.name);
    setRegisterValues(createRegisterValues(activeRow.table, activeRow.row.values));
    setIsRegisterOpen(true);
    setActiveRowTarget(null);
  };

  const openRegisterModal = () => {
    setEditingRowTarget(null);
    let tableToUse: StockTable | undefined;
    
    if (selectedCategory === 'Materiais') {
      tableToUse = tables.find(t => t.name === 'Materiais');
    } else if (selectedCategory === 'Caixa Metálica / Skid') {
      tableToUse = tables.find(t => t.name === 'Caixa Metálica / Skid');
    } else if (selectedCategory === 'Andaimes') {
      tableToUse = tables.find(t => t.name === 'Andaimes');
    } else if (selectedCategory === 'Equipamentos') {
      // "Todos os tipos" não é uma tabela de verdade — um novo item sempre precisa
      // pertencer a um subtipo específico, então cai no primeiro da categoria.
      const tipoAlvo = selectedType === ALL_TYPES_VALUE ? (categoryMap['Equipamentos'] as string[])[0] : selectedType;
      tableToUse = tables.find(t => t.name === tipoAlvo);
    } else if (selectedCategory === 'Alugados') {
      if (selectedType === 'Gases') {
        tableToUse = tables.find(t => t.name === 'Alugados - Gases');
      } else {
        tableToUse = tables.find(t => t.name === 'Alugados - Equipamentos');
      }
    }
    
    if (!tableToUse) tableToUse = tables[0];

    // Andaimes filtrado por um tipo: o cadastro já abre com esse tipo escolhido.
    const valoresIniciais: Record<string, string> = selectedCategory === 'Andaimes' && selectedType !== ALL_TYPES_VALUE
      ? { subtipo: selectedType }
      : {};
    setRegisterTableName(tableToUse.name);
    setRegisterValues(createRegisterValues(tableToUse, valoresIniciais));
    setIsRegisterOpen(true);
  };

  const resolveSelectedOsData = (osId: string) => {
    const selectedOs = availableOS.find((ordemServico: any) => {
      const osValue = String(getOsOptionValue(ordemServico as any) || '');
      const currentId = String((ordemServico as any)?.id || '');
      return osValue === String(osId) || currentId === String(osId);
    });

    const osLabel = selectedOs ? getOsOptionLabel(selectedOs as any) : osId;
    const osLocal = selectedOs ? getOsLocalExecution(selectedOs) : '';

    return { selectedOs, osLabel, osLocal };
  };

  const handleRegisterChange = (columnKey: string, value: string) => {
    setRegisterValues((previous) => {
      const next = { ...previous, [columnKey]: value };

      if (columnKey === 'serviceOS') {
        const selectedOs = availableOS.find((ordemServico: any) => String(getOsOptionValue(ordemServico as any)) === String(value) || String((ordemServico as any)?.id || '') === String(value));
        next.localizacao = selectedOs ? getOsLocalExecution(selectedOs) : '';
      }

      if (registerTableName === 'Alugados - Gases' && columnKey.startsWith('gas')) {
        const newTotal = gasTypes.reduce((sum, gas) => {
          const key = `gas${normalizeKey(gas)}`;
          return sum + (Number(next[key]) || 0);
        }, 0);
        next['total'] = String(newTotal);
      }

      return next;
    });
  };

  const getRequiredFieldForTable = (tableName: string) => {
    if (tableName.includes('Alugados - Gases')) return 'fornecedor';
    if (tableName.includes('Alugados - Equipamentos')) return 'equipamento';
    return 'material';
  };

  const handleSaveRegister = async () => {
    const table = tables.find((item) => item.name === registerTableName);
    if (!table) return;
    const wasEditing = Boolean(editingRowTarget && editingRowTarget.tableName === table.name);

    const missingRequiredFields = table.columns
      .filter((column) => column.key !== 'actions' && column.key !== 'item' && column.key !== 'peso')
      // Serviço (OS) é sempre opcional: o item pode ou não estar vinculado a uma OS.
      .filter((column) => column.key !== 'serviceOS')
      .filter((column) => !cleanValue(registerValues[column.key]));

    if (missingRequiredFields.length > 0) {
      toast.error(`Preencha todos os campos obrigatórios antes de salvar:\n\n${missingRequiredFields.map((column) => `- ${column.label}`).join('\n')}`);
      return;
    }

    const payload = table.columns.reduce<Record<string, string>>((accumulator, column) => {
      const value = cleanValue(registerValues[column.key]);
      if (value) {
        accumulator[column.key] = value;
      }
      return accumulator;
    }, {});

    const requiredField = getRequiredFieldForTable(table.name);
    if (!payload[requiredField]) {
      return;
    }

    // Busca o almoxerifado direto do backend em vez de montar a escrita em cima de `tables` do
    // componente — mesmo motivo de `comAlmoxarifadoAtual` em ManutencaoView.tsx/
    // almoxarifadoSeguro.ts: o contexto reidrata `almoxerifado` sozinho a cada 45s/foco de aba,
    // mas essa tela usa estado local espelhado + auto-save (debounce de 400ms), então uma
    // hidratação concorrente que o componente ainda não mesclou (ver estoqueMescla.ts) deixa
    // `tables` divergente do servidor. Cadastrar em cima dessa cópia desatualizada tinha dois
    // efeitos: (1) `generateItemId`/`makeRow` geravam o MESMO id pra duas pessoas cadastrando
    // quase ao mesmo tempo na mesma categoria (o índice vem de `table.rows.length`, que cada
    // cópia local via diferente), colidindo/sobrescrevendo uma linha em vez de criar duas; e (2)
    // salvar o objeto inteiro com menos linhas do que o servidor já tinha (porque a cópia local
    // não tinha o que outra pessoa cadastrou enquanto isso) esbarrava na trava anti-encolhimento
    // do backend (`ALMOXARIFADO_QUEDA_FRACAO_MAXIMA` em views.py) e a operação era recusada —
    // mais provável justamente nas categorias recém-criadas, por terem poucas linhas (qualquer
    // cadastro concorrente já passa da metade) e serem cadastradas em rajada por várias pessoas
    // logo que a categoria aparece.
    const resultado = await comAlmoxarifadoAtual(async (base) => {
      const baseTables = Array.isArray(base.tables) ? base.tables : [];
      const baseTableIndex = baseTables.findIndex((item: any) => item.name === table.name);
      const baseRows = baseTableIndex >= 0 ? (baseTables[baseTableIndex].rows || []) : [];

      const existingRowIndex = wasEditing
        ? baseRows.findIndex((row: StockRow) => row.id === editingRowTarget!.rowId)
        : -1;
      const rowIndex = existingRowIndex >= 0 ? existingRowIndex : baseRows.length;
      // Linha nova recebe id único: o antigo "tabela-(nº de linhas + 1)" repetia o id de uma linha
      // existente sempre que alguma já tinha saído da tabela (ver semIdsDeLinhaRepetidos).
      const nextRow = makeRow(payload, table.name, rowIndex, editingRowTarget?.rowId || novoIdDeLinha(normalizeKey(table.name)));

      const nextRows = existingRowIndex >= 0
        ? baseRows.map((row: StockRow) => (row.id === editingRowTarget!.rowId ? nextRow : row))
        : [nextRow, ...baseRows];

      const nextTable = { ...table, rows: nextRows };
      const nextTables = baseTableIndex >= 0
        ? baseTables.map((item: any, idx: number) => (idx === baseTableIndex ? nextTable : item))
        : [...baseTables, nextTable];

      await saveEntity('almoxerifado', { ...base, tables: nextTables });
      return { nextTables, nextRow };
    });

    if (!resultado) return;

    setTables(resultado.nextTables);

    setFiltro('');
    setIsRegisterOpen(false);
    setEditingRowTarget(null);
    setActiveRowTarget(wasEditing ? { tableName: table.name, rowId: resultado.nextRow.id } : null);
  };

  // Trocar o Status pra "Em manutenção" no formulário de edição abre o modal guiado (foto +
  // motivo + responsável) em vez de mudar o valor direto — auto-contido, igual ao fluxo de
  // Baixa: confirmar grava o histórico e atualiza a linha direto em `tables`, sem depender
  // do botão "Salvar alterações" do formulário (que pode ter outras edições pendentes).
  const abrirEntradaManutencaoDoFormulario = () => {
    if (!editingRowTarget) return;
    const table = tables.find((t) => t.name === editingRowTarget.tableName);
    const row = table?.rows.find((r) => r.id === editingRowTarget.rowId);
    if (!row) return;
    setManutencaoEntradaAlvo({ row, numeroManutencao: gerarIdManutencao() });
  };

  // Mesmo modal guiado de entrada em manutenção, disparado direto do painel "Detalhes do
  // item" — não passa pelo formulário de edição, então não depende de `editingRowTarget`.
  // `confirmarEntradaManutencao` já fecha `activeRowTarget` ao confirmar, o que fecha o
  // painel de detalhes sozinho.
  const abrirEntradaManutencaoDaLinha = (row: StockRow) => {
    setManutencaoEntradaAlvo({ row, numeroManutencao: gerarIdManutencao() });
  };

  const confirmarEntradaManutencao = async (dados: {
    data: string; motivo: string; responsavel: string; observacao: string; fotoUrl: string; fotoBackendId?: number;
  }) => {
    if (!manutencaoEntradaAlvo) return;
    const { row, numeroManutencao } = manutencaoEntradaAlvo;

    const entrada: ManutencaoHistoricoItem = {
      ...criarEntradaManutencao({
        row,
        data: dados.data,
        motivo: dados.motivo,
        responsavel: dados.responsavel,
        observacao: dados.observacao,
        fotoUrl: dados.fotoUrl,
        fotoBackendId: dados.fotoBackendId,
        origem: 'edicaoItem',
      }),
      id: numeroManutencao,
    };

    // Mesmo motivo de handleSaveRegister/handleConfirmBaixa: busca o estado atual do servidor
    // em vez de gravar em cima da cópia local de `tables`, que pode estar desatualizada.
    const resultado = await comAlmoxarifadoAtual(async (base) => {
      const baseTables = Array.isArray(base.tables) ? base.tables : [];
      const baseManutencaoHistorico: ManutencaoHistoricoItem[] = Array.isArray(base.manutencaoHistorico) ? base.manutencaoHistorico : [];

      const nextTables = baseTables.map((table: any) => {
        if (table.name !== row.tableName) return table;
        return {
          ...table,
          rows: table.rows.map((r: StockRow) => {
            if (r.id !== row.id) return r;
            const nextValues = { ...r.values, status: 'Em manutenção' };
            return { ...r, values: nextValues, searchText: Object.values(nextValues).join(' ').toLowerCase() };
          }),
        };
      });
      const nextManutencaoHistorico = [entrada, ...baseManutencaoHistorico];

      await saveEntity('almoxerifado', { ...base, tables: nextTables, manutencaoHistorico: nextManutencaoHistorico });
      return { nextTables, nextManutencaoHistorico };
    });

    if (!resultado) return;

    setTables(resultado.nextTables);
    setManutencaoHistorico(resultado.nextManutencaoHistorico);

    setManutencaoEntradaAlvo(null);
    // Fecha o formulário de edição junto — evita misturar essa mudança de status (já
    // aplicada direto) com outros campos que o usuário possa ter editado e não salvado.
    setIsRegisterOpen(false);
    setEditingRowTarget(null);
    setActiveRowTarget(null);
    toast.success('Item enviado para manutenção.');
  };

  const handleSaveAllocation = () => {
    const { supplierRowId, gasName, quantity, local, serviceOS } = allocateForm;

    if (!supplierRowId || !gasName || !quantity || !local || !serviceOS) {
      toast.error('Por favor, preencha todos os campos da alocação e selecione uma OS.');
      return;
    }

    const tableGases = tables.find(t => t.name === 'Alugados - Gases');
    const supplierRow = tableGases?.rows.find(r => r.id === supplierRowId);

    if (!supplierRow) return;

    if (itemEstaEmManutencao(supplierRow)) {
      toast.error('Este fornecedor está em manutenção e não pode ser alocado.');
      return;
    }

    const { osLabel, osLocal } = resolveSelectedOsData(serviceOS);
    const effectiveLocal = osLocal || local;

    const gasKey = `gas${normalizeKey(gasName)}`;
    const totalOwned = Number(supplierRow.values[gasKey]) || 0;
    
    const totalAlreadyAllocated = allocations
      .filter(a => a.supplierRowId === supplierRowId && a.gasName === gasName)
      .reduce((sum, a) => sum + a.quantity, 0);

    const availableNow = totalOwned - totalAlreadyAllocated;
    const requestedQuantity = Number(quantity);

    if (requestedQuantity > availableNow) {
      toast.error(
        `Erro: Saldo insuficiente! \n\n` +
        `Você tentou alocar ${requestedQuantity} unidade(s) de ${gasName}, ` +
        `mas existem apenas ${availableNow} disponível(eis) no estoque deste fornecedor.`
      );
      return; 
    }

    const newAlloc: GasAllocation = {
      id: Math.random().toString(36).substring(7),
      supplierRowId,
      gasName,
      quantity: requestedQuantity,
      local: effectiveLocal,
      serviceOS,
    };

    setAllocations((prev) => [...prev, newAlloc]);
    setAlocacoesHistorico((prev) => [
      {
        id: `aloc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        action: 'alocar',
        kind: 'gases',
        dataEvento: new Date().toISOString(),
        osId: serviceOS,
        osLabel,
        itemLabel: gasName,
        tableName: 'Alugados - Gases',
        quantity: requestedQuantity,
        local: effectiveLocal,
        gasName
      },
      ...prev
    ]);
    setIsAllocateModalOpen(false);
    setAllocateForm({ supplierRowId: '', gasName: '', quantity: '1', local: '', serviceOS: '' });
    setExpandedGasRows(prev => new Set(prev).add(supplierRowId));
  };

  const handleRemoveAllocation = async (allocationId: string, supplierRowId: string) => {
    const confirmRemoval = await confirmDialog({ message: 'Deseja desalocar este serviço?', danger: true, confirmText: 'Desalocar' });
    if (!confirmRemoval) return;

    const allocationToRemove = allocations.find((allocation) => allocation.id === allocationId);
    setAllocations((prev) => prev.filter((allocation) => allocation.id !== allocationId));
    if (allocationToRemove) {
      setAlocacoesHistorico((prev) => [
        {
          id: `desal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          action: 'desalocar',
          kind: 'gases',
          dataEvento: new Date().toISOString(),
          osId: allocationToRemove.serviceOS,
          osLabel: allocationToRemove.serviceOS,
          itemLabel: allocationToRemove.gasName,
          tableName: 'Alugados - Gases',
          quantity: allocationToRemove.quantity,
          local: allocationToRemove.local,
          gasName: allocationToRemove.gasName
        },
        ...prev
      ]);
    }
    setExpandedGasRows((prev) => new Set(prev).add(supplierRowId));
  };

  const handleDisallocateRow = async (row: StockRow) => {
    const confirmRemoval = await confirmDialog({ message: 'Deseja desalocar este item?', danger: true, confirmText: 'Desalocar' });
    if (!confirmRemoval) return;

    const novoEvento: AllocationHistoricoItem = {
      id: `desal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      action: 'desalocar',
      kind: row.tableName === 'Alugados - Equipamentos' ? 'equipamentos' : row.tableName === 'Materiais' ? 'materiais' : 'outros',
      dataEvento: new Date().toISOString(),
      osId: row.values.serviceOS || '',
      osLabel: row.values.serviceOS || '',
      itemLabel: row.values.material || row.values.equipamento || row.values.modelo || row.values.item || 'Item',
      tableName: row.tableName,
      local: row.values.localizacao || ''
    };

    // Mesmo motivo das demais ações: busca o estado atual do servidor antes de gravar, em vez
    // de partir da cópia local de `tables`.
    const resultado = await comAlmoxarifadoAtual(async (base) => {
      const baseTables = Array.isArray(base.tables) ? base.tables : [];
      const baseAlocacoesHistorico = Array.isArray(base.alocacoesHistorico) ? base.alocacoesHistorico : [];

      const nextTables = baseTables.map((table: any) => {
        if (table.name !== row.tableName) return table;
        return {
          ...table,
          rows: table.rows.map((currentRow: StockRow) => {
            if (currentRow.id !== row.id) return currentRow;

            const nextValues = { ...currentRow.values };
            delete nextValues.serviceOS;
            delete nextValues.localizacao;
            if (normalizeKey(nextValues.status || '') === 'alocado') {
              nextValues.status = getDefaultStatusForTable(currentRow.tableName);
            }

            return { ...currentRow, values: nextValues };
          })
        };
      });
      const nextAlocacoesHistorico = [novoEvento, ...baseAlocacoesHistorico];

      await saveEntity('almoxerifado', { ...base, tables: nextTables, alocacoesHistorico: nextAlocacoesHistorico });
      return { nextTables, nextAlocacoesHistorico };
    });

    if (!resultado) return;

    setTables(resultado.nextTables);
    setAlocacoesHistorico(resultado.nextAlocacoesHistorico);
  };

  const handleSaveEquipAllocation = async () => {
    if (!equipAllocateForm.local || !equipAllocateForm.osId) {
      toast.error('Por favor, preencha o local e selecione a OS.');
      return;
    }

    const { osLabel, osLocal } = resolveSelectedOsData(equipAllocateForm.osId);
    const effectiveLocal = osLocal || equipAllocateForm.local;

    const novoEvento: AllocationHistoricoItem = {
      id: `aloc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      action: 'alocar',
      kind: equipAllocateForm.tableName === 'Alugados - Equipamentos' ? 'equipamentos' : equipAllocateForm.tableName === 'Materiais' ? 'materiais' : 'outros',
      dataEvento: new Date().toISOString(),
      osId: equipAllocateForm.osId,
      osLabel,
      itemLabel: equipAllocateForm.equipName,
      tableName: equipAllocateForm.tableName,
      local: effectiveLocal
    };

    // Mesmo motivo das demais ações: busca o estado atual do servidor antes de gravar, em vez
    // de partir da cópia local de `tables`.
    const resultado = await comAlmoxarifadoAtual(async (base) => {
      const baseTables = Array.isArray(base.tables) ? base.tables : [];
      const baseAlocacoesHistorico = Array.isArray(base.alocacoesHistorico) ? base.alocacoesHistorico : [];

      const nextTables = baseTables.map((table: any) => {
        if (table.name !== equipAllocateForm.tableName) return table;
        return {
          ...table,
          rows: table.rows.map((row: StockRow) => {
            if (row.id !== equipAllocateForm.rowId) return row;
            return {
              ...row,
              values: {
                ...row.values,
                status: 'Alocado',
                localizacao: effectiveLocal,
                serviceOS: equipAllocateForm.osId
              }
            };
          })
        };
      });
      const nextAlocacoesHistorico = [novoEvento, ...baseAlocacoesHistorico];

      await saveEntity('almoxerifado', { ...base, tables: nextTables, alocacoesHistorico: nextAlocacoesHistorico });
      return { nextTables, nextAlocacoesHistorico };
    });

    if (!resultado) return;

    setTables(resultado.nextTables);
    setAlocacoesHistorico(resultado.nextAlocacoesHistorico);

    setIsEquipAllocateModalOpen(false);
    setEquipAllocateForm({ rowId: '', tableName: '', equipName: '', local: '', osId: '' });
  };

  const keyForRow = (tableName: string, rowId: string) => `${tableName}::${rowId}`;

  // Estoque disponível de uma linha (quando há coluna de quantidade).
  const estoqueDaLinha = (row: StockRow) => parseEstoqueQty(row.values.quantidade ?? row.values.qtd);

  // Quantidade efetiva que sai no romaneio para uma linha:
  // - gás  -> soma do estoque atual por tipo de gás;
  // - item com quantidade -> a quantidade escolhida (0 enquanto não informada);
  // - item sem quantidade (equipamento único) -> 1 unidade.
  const romaneioQtyForRow = (tableName: string, row: StockRow): number => {
    if (getRomaneioItemKind(tableName) === 'gas') {
      return getGasKeys(row.values).reduce((soma, gk) => soma + parseEstoqueQty(row.values[gk]), 0);
    }
    const estoque = estoqueDaLinha(row);
    if (estoque <= 0) return 1;
    const escolhida = parseEstoqueQty(romaneioQuantities[keyForRow(tableName, row.id)] ?? '');
    return escolhida > 0 ? Math.min(escolhida, estoque) : 0;
  };

  // Peso (kg) que sai no romaneio para a linha = peso unitário × quantidade que sai.
  const romaneioPesoForRow = (tableName: string, row: StockRow): number => {
    const pesoUnit = parseEstoqueQty(row.values.peso);
    if (pesoUnit <= 0) return 0;
    return pesoUnit * romaneioQtyForRow(tableName, row);
  };

  const getSelectedRows = () => {
    const items: { tableName: string; row: StockRow }[] = [];
    for (const key of Array.from(selectedForRomaneio)) {
      const [tableName, rowId] = key.split('::');
      const table = tables.find(t => t.name === tableName);
      const row = table?.rows.find(r => r.id === rowId);
      if (table && row) items.push({ tableName: table.name, row });
    }
    return items;
  };

  const handleConfirmRomaneio = async () => {
    const selectedRows = getSelectedRows();
    if (selectedRows.length === 0) {
      toast.error('Selecione ao menos um item para gerar o romaneio.');
      return;
    }

    if (!romaneioOsId) {
      toast.error('Selecione uma OS para executar a alocação.');
      return;
    }

    let { selectedOs, osLabel, osLocal } = resolveSelectedOsData(romaneioOsId);

    if (!selectedOs) {
      try {
        const resp = await api.get(`ordens-servico/${romaneioOsId}/`);
        const data = resp.data;
        selectedOs = data;
        osLabel = getOsOptionLabel(data as any);
        osLocal = data?.negocio_detalhes?.servicos?.[0]?.local_execucao || data?.local || '';
      } catch (e) {
      }
    }

    const effectiveOsLabel = osLabel || romaneioOsId;
    const effectiveOsLocal = osLocal || '';

    // Valida as quantidades de TODOS os itens quantificáveis (com coluna de quantidade)
    // antes de aplicar qualquer mudança: obrigatória e nunca acima do estoque. Validação rápida
    // em cima do que a tela já tem — a validação que realmente decide roda de novo lá embaixo,
    // em cima do estoque fresco do servidor.
    for (const { tableName, row } of selectedRows) {
      if (getRomaneioItemKind(tableName) === 'gas') continue;
      const estoque = estoqueDaLinha(row);
      if (estoque <= 0) continue; // item sem quantidade (equipamento único) → 1 unidade
      const key = keyForRow(tableName, row.id);
      const qty = parseEstoqueQty(romaneioQuantities[key] ?? '');
      const nome = row.values.material || row.values.equipamento || row.values.item || row.id;
      if (qty <= 0) {
        toast.error(`Informe a quantidade para "${nome}".`);
        return;
      }
      if (qty > estoque) {
        toast.error(`A quantidade (${qty}) de "${nome}" excede o estoque disponível (${estoque}).`);
        return;
      }
    }

    const timestamp = new Date().toISOString();
    const selectedKeys = Array.from(selectedForRomaneio);

    // Mesmo motivo de `handleSaveRegister`/`handleConfirmBaixa`: o romaneio pode CONSUMIR
    // totalmente um material (linha sai da tabela) e mexe em 3 históricos de uma vez
    // (alocacoesHistorico/baixasHistorico/romaneiosHistorico) — a operação em lote mais exposta
    // de todo o Almoxarifado à trava anti-encolhimento do backend se partir da cópia local.
    // Por isso todo o cálculo (inclusive a revalidação de estoque) roda em cima do `base`
    // buscado na hora, não da `selectedRows` de cima (que só serve pra validação rápida/feedback
    // imediato de UI).
    const resultado = await comAlmoxarifadoAtual(async (base) => {
      const baseTables = Array.isArray(base.tables) ? base.tables : [];

      const baseSelectedRows: { tableName: string; row: StockRow }[] = [];
      for (const key of selectedKeys) {
        const [tableName, rowId] = key.split('::');
        const table = baseTables.find((t: any) => t.name === tableName);
        const row = table?.rows.find((r: StockRow) => r.id === rowId);
        if (table && row) baseSelectedRows.push({ tableName: table.name, row });
      }

      if (baseSelectedRows.length === 0) {
        toast.error('Os itens selecionados não existem mais no estoque atual. Recarregue a página e tente de novo.');
        return false;
      }

      for (const { tableName, row } of baseSelectedRows) {
        if (getRomaneioItemKind(tableName) === 'gas') continue;
        const estoque = estoqueDaLinha(row);
        if (estoque <= 0) continue;
        const key = keyForRow(tableName, row.id);
        const qty = parseEstoqueQty(romaneioQuantities[key] ?? '');
        const nome = row.values.material || row.values.equipamento || row.values.item || row.id;
        if (qty > estoque) {
          toast.error(`O estoque de "${nome}" mudou (alguém mais atualizou o Almoxarifado). Recarregue a página e confira as quantidades.`);
          return false;
        }
      }

      // Define o tratamento de cada item conforme seu tipo:
      // - material -> baixa (deduz a quantidade escolhida);
      // - gás      -> deduz as quantidades atuais por tipo (saem do estoque, retornam por quantidade);
      // - demais   -> alocação do item inteiro.
      const romaneioItems = baseSelectedRows.map(({ tableName, row }) => {
        const kind = getRomaneioItemKind(tableName);
        const key = keyForRow(tableName, row.id);

        if (kind === 'material') {
          const estoque = parseEstoqueQty(row.values.quantidade);
          const baixaQty = Math.min(estoque, Math.max(0, parseEstoqueQty(romaneioQuantities[key] ?? '')));
          const restante = Math.max(0, estoque - baixaQty);
          const nextValues = {
            ...row.values,
            quantidade: String(restante),
            serviceOS: effectiveOsLabel,
            localizacao: effectiveOsLocal || row.values.localizacao,
          };
          return {
            tableName,
            rowId: row.id,
            mode: 'baixa' as const,
            kind,
            itemLabel: row.values.material || row.values.item || row.id,
            quantidade: String(baixaQty),
            removed: restante <= 0,
            snapshotBefore: { ...row.values },
            snapshotAfter: nextValues,
          };
        }

        if (kind === 'gas') {
          // Registra a quantidade atual de cada gás (sai do estoque) e zera na linha.
          const gasQuantities: Record<string, number> = {};
          const nextValues = { ...row.values };
          getGasKeys(row.values).forEach((gasKey) => {
            const atual = parseEstoqueQty(row.values[gasKey]);
            if (atual > 0) gasQuantities[gasKey] = atual;
            nextValues[gasKey] = '0';
          });
          nextValues.total = '0';
          const totalSaida = Object.values(gasQuantities).reduce((soma, valor) => soma + valor, 0);
          return {
            tableName,
            rowId: row.id,
            mode: 'alocacao' as const,
            kind,
            itemLabel: row.values.fornecedor || row.values.item || row.id,
            quantidade: String(totalSaida),
            gasQuantities,
            removed: false,
            snapshotBefore: { ...row.values },
            snapshotAfter: nextValues,
          };
        }

        // Equipamento/alugado: se houver coluna de quantidade, deduz a quantidade ESCOLHIDA
        // (alocação parcial, limitada ao estoque); senão, aloca o item inteiro (1 unidade).
        const estoqueEquip = estoqueDaLinha(row);
        const itemLabelEquip = row.values.material || row.values.equipamento || row.values.fornecedor || row.values.item || row.id;

        if (estoqueEquip > 0) {
          const saida = Math.min(estoqueEquip, Math.max(0, parseEstoqueQty(romaneioQuantities[key] ?? '')));
          const restante = Math.max(0, estoqueEquip - saida);
          const fieldKey = (row.values.quantidade ?? '') !== '' ? 'quantidade' : 'qtd';
          const nextValues = {
            ...row.values,
            [fieldKey]: String(restante),
            // Só marca a linha inteira como alocada à OS quando esgota o estoque disponível.
            serviceOS: restante <= 0 ? effectiveOsLabel : row.values.serviceOS,
            localizacao: restante <= 0 ? (effectiveOsLocal || row.values.localizacao) : row.values.localizacao,
            status: restante <= 0 ? 'Alocado' : row.values.status,
          };
          return {
            tableName,
            rowId: row.id,
            mode: 'alocacao' as const,
            kind,
            itemLabel: itemLabelEquip,
            quantidade: String(saida),
            removed: false,
            snapshotBefore: { ...row.values },
            snapshotAfter: nextValues,
          };
        }

        const nextValues = {
          ...row.values,
          serviceOS: effectiveOsLabel,
          localizacao: effectiveOsLocal || row.values.localizacao,
          status: 'Alocado',
        };
        return {
          tableName,
          rowId: row.id,
          mode: 'alocacao' as const,
          kind,
          itemLabel: itemLabelEquip,
          quantidade: '1',
          removed: false,
          snapshotBefore: { ...row.values },
          snapshotAfter: nextValues,
        };
      });

      const byKey = new Map(romaneioItems.map((item) => [keyForRow(item.tableName, item.rowId), item]));

      // Aplica no estoque: materiais totalmente consumidos saem da tabela;
      // os demais (baixa parcial ou alocação) têm os valores atualizados.
      const nextTables = baseTables.map((table: any) => ({
        ...table,
        rows: table.rows.flatMap((row: StockRow) => {
          const item = byKey.get(keyForRow(table.name, row.id));
          if (!item) return [row];
          if (item.removed) return [];
          return [{
            ...row,
            values: item.snapshotAfter,
            searchText: Object.values(item.snapshotAfter).join(' ').toLowerCase(),
          }];
        })
      }));

      const novosEventos = romaneioItems.map((item) => ({
        id: `aloc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        action: (item.mode === 'baixa' ? 'baixa' : 'alocar') as AllocationHistoricoItem['action'],
        kind: (item.kind === 'gas'
          ? 'gases'
          : item.tableName === 'Alugados - Equipamentos'
            ? 'equipamentos'
            : item.tableName === 'Materiais'
              ? 'materiais'
              : 'outros') as AllocationHistoricoItem['kind'],
        dataEvento: timestamp,
        osId: romaneioOsId,
        osLabel: effectiveOsLabel,
        itemLabel: item.itemLabel,
        tableName: item.tableName,
        quantity: (item.mode === 'baixa' || item.kind === 'gas') ? (Number(item.quantidade) || undefined) : undefined,
        local: effectiveOsLocal || item.snapshotBefore.localizacao || '',
      }));

      const baseAlocacoesHistorico = Array.isArray(base.alocacoesHistorico) ? base.alocacoesHistorico : [];
      const nextAlocacoesHistorico = [...novosEventos, ...baseAlocacoesHistorico];

      // Histórico de baixa registra apenas os materiais consumidos.
      const baixaItems = romaneioItems.filter((item) => item.mode === 'baixa');
      const baseBaixasHistorico = Array.isArray(base.baixasHistorico) ? base.baixasHistorico : [];
      const nextBaixasHistorico = baixaItems.length > 0
        ? [
          ...baixaItems.map((item) => ({
            id: `baixa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            dataBaixa: timestamp,
            tableName: item.tableName,
            itemLabel: `${item.itemLabel} (x${item.quantidade})`,
            statusAnterior: item.snapshotBefore.status || '',
            osId: romaneioOsId,
            osLabel: effectiveOsLabel,
            localizacao: effectiveOsLocal || item.snapshotBefore.localizacao || '',
            serviceOS: effectiveOsLabel,
            snapshot: { ...item.snapshotBefore },
          })),
          ...baseBaixasHistorico
        ]
        : baseBaixasHistorico;

      // Romaneio só é considerado de "baixa" (sem devolução) quando todos os itens são materiais.
      const romaneioModeResolvido = romaneioItems.every((item) => item.mode === 'baixa') ? 'baixa' : 'alocacao';

      const osCliente = cleanValue(
        (selectedOs as any)?.cliente_detalhes?.razao_social
        || (selectedOs as any)?.cliente_detalhes?.razaoSocial
        || (selectedOs as any)?.cliente
        || ''
      );

      const baseRomaneiosHistorico = Array.isArray(base.romaneiosHistorico) ? base.romaneiosHistorico : [];
      const nextRomaneiosHistorico = [
        {
          id: `rom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          createdAt: timestamp,
          mode: romaneioModeResolvido,
          osId: romaneioOsId,
          osLabel: effectiveOsLabel,
          osLocal: effectiveOsLocal,
          osCliente,
          items: romaneioItems.map(({ removed, ...rest }) => rest),
        },
        ...baseRomaneiosHistorico
      ];

      await saveEntity('almoxerifado', {
        ...base,
        tables: nextTables,
        alocacoesHistorico: nextAlocacoesHistorico,
        baixasHistorico: nextBaixasHistorico,
        romaneiosHistorico: nextRomaneiosHistorico,
      });

      return { nextTables, nextAlocacoesHistorico, nextBaixasHistorico, nextRomaneiosHistorico, romaneioItems, baseSelectedRows, osCliente };
    });

    if (!resultado) return;

    setTables(resultado.nextTables);
    setAlocacoesHistorico(resultado.nextAlocacoesHistorico);
    setBaixasHistorico(resultado.nextBaixasHistorico);
    setRomaneiosHistorico(resultado.nextRomaneiosHistorico);

    // Peso (kg) por item do romaneio = peso unitário (da linha) × quantidade que saiu.
    const rowByKeyPeso = new Map(resultado.baseSelectedRows.map(({ tableName, row }) => [keyForRow(tableName, row.id), row]));
    const itemsPdf = resultado.romaneioItems.map((item) => {
      const rowOrigem = rowByKeyPeso.get(keyForRow(item.tableName, item.rowId));
      const pesoUnit = parseEstoqueQty(rowOrigem?.values.peso);
      const pesoLinha = pesoUnit > 0 ? pesoUnit * (Number(item.quantidade) || 0) : 0;
      return { descricao: item.itemLabel, quantidade: item.quantidade || '1', peso: pesoLinha, patrimonio: patrimonioDoItem(rowOrigem?.values) };
    });
    const pesoTotalRomaneio = itemsPdf.reduce((soma, it) => soma + (Number(it.peso) || 0), 0);

    try {
      // Logo do romaneio: segue a empresa da OS (prefixo VTS/SN = Servinave, LN = Linave — mesma
      // convenção usada em todo o resto do ERP). O logoBase64 era buscado sem argumento nenhum
      // antes (sempre o logo da Linave), então o romaneio de uma OS da Servinave sempre saía com
      // o logo errado. Sem prefixo reconhecível (ex.: as duas OS de uso interno), cai pro
      // empresaPrestadora do negócio vinculado.
      const numeroOsUpper = String(romaneioOsId || '').trim().toUpperCase();
      const obraDaOs = (Array.isArray(obras) ? obras : []).find((o: any) => o?.id === (selectedOs as any)?.obraId);
      const empresaDoRomaneio = numeroOsUpper.startsWith('VTS') || numeroOsUpper.startsWith('SN')
        ? 'Servinave'
        : numeroOsUpper.startsWith('LN')
          ? 'Linave'
          : (obraDaOs?.empresaPrestadora || (selectedOs as any)?.negocio_detalhes?.empresa_prestadora || (selectedOs as any)?.empresa_prestadora || 'Linave');
      const logoBase64 = await loadRomaneioLogoBase64(getLogoUrlForEmpresa(empresaDoRomaneio));
      const doc = gerarRomaneioPdf({
        cliente: resultado.osCliente,
        osLabel: effectiveOsLabel,
        enderecoEntrega: effectiveOsLocal,
        dataEmissao: timestamp,
        items: itemsPdf,
        pesoTotal: pesoTotalRomaneio,
        logoBase64,
      });
      doc.save(`romaneio-${effectiveOsLabel || romaneioOsId}.pdf`);
    } catch (e) {
      console.error('Erro ao gerar pdf do romaneio', e);
      // A baixa do estoque já foi gravada acima (saveEntity) mesmo se o PDF falhar — sem o
      // toast, o usuário achava que também tinha saído o documento, sem nenhum aviso.
      toast.error('Romaneio registrado, mas não foi possível gerar o PDF. Baixe de novo pelo Histórico de Romaneio.');
    }

    setSelectedForRomaneio(new Set());
    setRomaneioQuantities({});
    setIsRomaneioModalOpen(false);
    setRomaneioOsId('');
  };

  const renderCell = (row: StockRow, column: StockColumn) => {
    if (column.key === '__select__') {
      const key = `${row.tableName}::${row.id}`;
      const checked = selectedForRomaneio.has(key);
      const emManutencao = itemEstaEmManutencao(row);
      return (
        <div className="flex items-center justify-center">
          <input
            type="checkbox"
            checked={checked}
            disabled={emManutencao}
            title={emManutencao ? 'Item em manutenção não pode entrar em romaneio' : undefined}
            onChange={(e) => {
              e.stopPropagation();
              if (emManutencao) {
                toast.error('Este item está em manutenção e não pode entrar em romaneio.');
                return;
              }
              setSelectedForRomaneio((prev) => {
                const next = new Set(prev);
                if (checked) next.delete(key);
                else next.add(key);
                return next;
              });
            }}
            onClick={(e) => e.stopPropagation()}
            className="h-4 w-4 rounded border-white/20 bg-black/20 accent-emerald-500 transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-30"
          />
        </div>
      );
    }
    if (column.key === 'actions') {
      const isGasTable = row.tableName === 'Alugados - Gases';
      // Caixa Metálica/Skid e Andaimes entram no mesmo fluxo de alocação por unidade inteira dos
      // Equipamentos (são itens retornáveis, não consumíveis como Materiais) — EPI/EPC e CIVIL já
      // caem em `selectedCategory === 'Equipamentos'` por serem subtipos dela, não precisam de caso à parte.
      const isEquipamentosCategory = selectedCategory === 'Equipamentos' || selectedCategory === 'Caixa Metálica / Skid' || selectedCategory === 'Andaimes';
      // "Alugados - Equipamentos" (equipamento de terceiro alugado) é retornável do mesmo jeito
      // — precisa do ciclo completo Alocar/Desalocar, não só do botão de Desalocar. Sem isso não
      // havia NENHUM jeito de alocar esses itens: a linha só mostrava "Desalocar" quando já
      // alocada e nada quando disponível, e o "Alocar" da Ação Rápida é exclusivo de Gases.
      const usaFluxoAlocarRetornavel = isEquipamentosCategory || row.tableName === 'Alugados - Equipamentos';
      const isAlocado = normalizeKey(row.values.status || '') === 'alocado';
      const hasServiceAllocation = Boolean(cleanValue(row.values.serviceOS));
      const isExpanded = expandedGasRows.has(row.id);

      return (
        <div className="inline-flex items-center justify-end gap-2">
          {isGasTable && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                const next = new Set(expandedGasRows);
                if (isExpanded) next.delete(row.id);
                else next.add(row.id);
                setExpandedGasRows(next);
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-red-500/15 border border-red-500/30 px-3 py-1.5 text-xs font-bold uppercase tracking-wide text-red-300 transition hover:bg-red-500/25 hover:text-white"
            >
              Alocados {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          )}
          {usaFluxoAlocarRetornavel && (
            hasServiceAllocation ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleDisallocateRow(row);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/15 px-3 py-1.5 text-xs font-bold uppercase tracking-wide text-emerald-200 transition hover:bg-emerald-500/25 hover:text-white"
              >
                <Trash2 size={14} />
                Desalocar
              </button>
            ) : (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (itemEstaEmManutencao(row)) {
                    toast.error('Este item está em manutenção e não pode ser alocado.');
                    return;
                  }
                  setEquipAllocateForm({
                    rowId: row.id,
                    tableName: row.tableName,
                    equipName: row.values.equipamento || row.values.material || row.values.modelo || row.values.item || 'Equipamento',
                    local: '',
                    osId: ''
                  });
                  setIsEquipAllocateModalOpen(true);
                }}
                disabled={itemEstaEmManutencao(row)}
                className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/15 px-3 py-1.5 text-xs font-bold uppercase tracking-wide text-red-300 transition hover:bg-red-500/25 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                <MapPin size={14} />
                Alocar
              </button>
            )
          )}

          {!usaFluxoAlocarRetornavel && hasServiceAllocation && row.tableName !== 'Alugados - Gases' && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleDisallocateRow(row);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/15 px-3 py-1.5 text-xs font-bold uppercase tracking-wide text-emerald-200 transition hover:bg-emerald-500/25 hover:text-white"
            >
              <Trash2 size={14} />
              Desalocar
            </button>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              openBaixaModal(row);
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-red-500/15 border border-red-500/30 px-3 py-1.5 text-xs font-bold uppercase tracking-wide text-red-300 transition hover:bg-red-500/25 hover:text-white"
          >
            <Trash2 size={14} />
            Baixa
          </button>
        </div>
      );
    }

    if (column.key === '__tipo__') {
      return (
        <span className="inline-flex items-center rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-bold uppercase tracking-wide text-cyan-200">
          {row.tableName}
        </span>
      );
    }

    const value = valorDaCelula(row.values, column.key) || '—';
    const rowIsNegative = isNegativeStatus(row.tableName, row.values.status || '');
    const textTone = rowIsNegative ? 'text-red-100' : 'text-white/80';

    if (column.key === 'status') {
      return (
        <Badge variant="outline" className={`rounded-full border px-3 py-1 shadow-sm ${getStatusTone(value, row.tableName)}`}>
          {value}
        </Badge>
      );
    }

    if (column.key === 'dataDevolucao' && isDataDevolucaoAtrasada(row.tableName, valorDaCelula(row.values, 'dataDevolucao'))) {
      return (
        <span className="inline-flex items-center gap-2 font-bold text-red-300">
          {value}
          <Badge variant="outline" className="rounded-full border border-red-500/30 bg-red-500/15 px-2 py-0.5 text-[10px] uppercase tracking-wide text-red-300">
            Atrasado
          </Badge>
        </span>
      );
    }

    return (
      <span className={`block whitespace-pre-wrap text-[13px] leading-relaxed ${textTone} ${column.align === 'center' ? 'text-center' : ''} ${column.align === 'right' ? 'text-right' : ''}`}>
        {value}
      </span>
    );
  };

  const renderRegisterField = (column: StockColumn, table: StockTable) => {
    const value = registerValues[column.key] || '';
    const isTextarea = /descricao|observacao|texto|detalhe|conteudo/.test(column.key);
    const baseClass = 'w-full rounded-xl border border-white/10 bg-[#0b1220]/80 px-4 py-3 text-sm text-white outline-none shadow-sm transition placeholder:text-white/30 focus:border-amber-400 focus:ring-1 focus:ring-amber-400';

    if (column.key === 'item') {
      return <Input value={value} readOnly className={`${baseClass} h-12 opacity-70`} placeholder="ID automático do item" />;
    }

    if (column.key === 'status') {
      // "Em manutenção" aparece pra todas as tabelas (ver MANUTENCAO_TABLE_NAMES) — o filtro
      // continua aqui só como salvaguarda, caso alguma tabela um dia saia dessa lista.
      const statusOptions = getStatusOptionsForTable(table.name)
        .filter((option) => MANUTENCAO_TABLE_NAMES.includes(table.name) || !normalizeKey(option).includes('manut'));
      return (
        <Select
          value={value}
          onValueChange={(nextValue) => {
            const indoParaManutencao = normalizeKey(nextValue).includes('manut') && !normalizeKey(value).includes('manut');
            // Só abre o fluxo guiado (com foto/motivo) se o item já existe — um item recém
            // cadastrado ainda não tem linha/rowId pra anexar a foto e o histórico.
            if (indoParaManutencao && editingRowTarget) {
              abrirEntradaManutencaoDoFormulario();
              return;
            }
            handleRegisterChange(column.key, nextValue);
          }}
        >
          <SelectTrigger className={`${baseClass} h-12 justify-between`}>
            <SelectValue placeholder="Selecione o status" />
          </SelectTrigger>
          <SelectContent className="border border-white/10 bg-[#0b1220] text-white shadow-2xl">
            {statusOptions.map((option) => (
              <SelectItem key={option} value={option} className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                {option}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    }

    if (column.key === 'subtipo' && table.name === 'Andaimes') {
      return (
        <Select value={value} onValueChange={(nextValue) => handleRegisterChange(column.key, nextValue)}>
          <SelectTrigger className={`${baseClass} h-12 justify-between`}>
            <SelectValue placeholder="Selecione o tipo" />
          </SelectTrigger>
          <SelectContent className="border border-white/10 bg-[#0b1220] text-white shadow-2xl">
            {ANDAIME_TIPOS.map((tipo) => (
              <SelectItem key={tipo} value={tipo} className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                {tipo}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    }

    if (column.key === 'serviceOS') {
      return (
        <Select value={value} onValueChange={(nextValue) => handleRegisterChange(column.key, nextValue)}>
          <SelectTrigger className={`${baseClass} h-12 justify-between`}>
            <SelectValue placeholder="Selecione uma OS" />
          </SelectTrigger>
          <SelectContent className="border border-white/10 bg-[#0b1220] text-white shadow-2xl">
            {carregandoOS && availableOS.length === 0 ? (
              <SelectItem value="__carregando__" disabled className="cursor-not-allowed rounded-lg px-3 py-2 text-sm text-white/40">
                Carregando OS...
              </SelectItem>
            ) : availableOS.length === 0 ? (
              <SelectItem value="__none__" disabled className="cursor-not-allowed rounded-lg px-3 py-2 text-sm text-white/40">
                Nenhuma OS aprovada disponível
              </SelectItem>
            ) : (
              availableOS.map((ordemServico) => (
                <SelectItem key={getOsOptionValue(ordemServico)} value={getOsOptionValue(ordemServico)} className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                  {osDisplayLabel(ordemServico)}
                </SelectItem>
              ))
            )}
          </SelectContent>
        </Select>
      );
    }

    if (column.key === 'possuiManutencao') {
      return (
        <Select value={value} onValueChange={(nextValue) => handleRegisterChange(column.key, nextValue)}>
          <SelectTrigger className={`${baseClass} h-12 justify-between`}>
            <SelectValue placeholder="Selecione" />
          </SelectTrigger>
          <SelectContent className="border border-white/10 bg-[#0b1220] text-white shadow-2xl">
            {['Sim', 'Não'].map((option) => (
              <SelectItem key={option} value={option} className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                {option}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    }

    if (column.key === 'dataDevolucao' || column.key === 'dataAluguel') {
      return (
        <Input
          type="date"
          value={value}
          onChange={(event) => handleRegisterChange(column.key, event.target.value)}
          className={`${baseClass} h-12`}
        />
      );
    }

    if (isTextarea) {
      return (
        <textarea
          value={value}
          onChange={(event) => handleRegisterChange(column.key, event.target.value)}
          className={`${baseClass} min-h-[104px] resize-y`}
          placeholder={`Preencha ${column.label.toLowerCase()}`}
        />
      );
    }

    return (
      <Input
        value={value}
        onChange={(event) => handleRegisterChange(column.key, event.target.value)}
        placeholder={column.key.startsWith('gas') ? 'Qtd de cilindros' : `Preencha ${column.label.toLowerCase()}`}
        inputMode={column.key === 'quantidade' || column.key.startsWith('gas') ? 'numeric' : 'text'}
        className={`${baseClass} h-12`}
      />
    );
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-gradient-to-br from-[#101f3d] via-[#0d1830] to-[#0b1220]">
      <div className="border-b border-white/5 p-8 pb-6">
        <div className="flex flex-wrap items-start justify-between gap-6">
          <div>
            <h1 className="text-3xl font-black uppercase tracking-wide text-white flex items-center drop-shadow-md">
              <Package className="mr-3 text-amber-400" size={32} />
              Controle de Estoque
            </h1>
            <p className="mt-2 text-xs font-bold uppercase tracking-widest text-white/40">
              Gerenciamento de estoque com alocação em cascata
            </p>
          </div>
        </div>
      </div>

      <div className="mx-8 mt-6 flex flex-col gap-5 rounded-[24px] border border-white/5 bg-gradient-to-r from-white/[0.03] to-transparent p-6 shadow-xl backdrop-blur-md">
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_minmax(260px,320px)] lg:items-end">
        <div className="space-y-2">
          <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Categoria</label>
          <Select value={selectedCategory} onValueChange={(val) => setSelectedCategory(val as 'Todos' | 'Materiais' | 'Equipamentos' | 'Alugados' | 'Caixa Metálica / Skid' | 'Andaimes')}>
            <SelectTrigger className="relative h-12 w-full rounded-xl border border-white/5 bg-[#0b1220]/80 pl-11 pr-4 text-white shadow-sm transition focus:border-amber-400 focus:ring-1 focus:ring-amber-400 hover:border-white/20">
              <Package size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-amber-400" />
              <SelectValue placeholder="Selecione" className="text-sm font-semibold" />
            </SelectTrigger>
            <SelectContent className="border border-white/10 bg-[#0b1220]/95 text-white shadow-2xl backdrop-blur">
              <SelectItem value="Todos" className="cursor-pointer rounded-lg px-3 py-2 text-sm font-bold text-amber-300 focus:bg-white/10 focus:text-amber-200">
                Todos
              </SelectItem>
              <SelectItem value="Materiais" className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                Materiais
              </SelectItem>
              <SelectItem value="Equipamentos" className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                Equipamentos
              </SelectItem>
              <SelectItem value="Alugados" className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                Alugados
              </SelectItem>
              <SelectItem value="Caixa Metálica / Skid" className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                Caixa Metálica / Skid
              </SelectItem>
              <SelectItem value="Andaimes" className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                Andaimes
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-2">
          <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Tipo</label>
          {(selectedCategory === 'Equipamentos' || selectedCategory === 'Alugados' || selectedCategory === 'Andaimes') ? (
            <Select value={selectedType} onValueChange={setSelectedType}>
              <SelectTrigger className="relative h-12 w-full rounded-xl border border-white/5 bg-[#0b1220]/80 pl-11 pr-4 text-white shadow-sm transition focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 hover:border-white/20">
                <Layers3 size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-cyan-400" />
                <SelectValue placeholder="Selecione" className="text-sm font-semibold" />
              </SelectTrigger>
              <SelectContent className="border border-white/10 bg-[#0b1220]/95 text-white shadow-2xl backdrop-blur">
                {(selectedCategory === 'Equipamentos' || selectedCategory === 'Andaimes') && (
                  <SelectItem value={ALL_TYPES_VALUE} className="cursor-pointer rounded-lg px-3 py-2 text-sm font-bold text-cyan-300 focus:bg-white/10 focus:text-cyan-200">
                    Todos os tipos
                  </SelectItem>
                )}
                {(categoryMap[selectedCategory] as string[]).map((type) => (
                  <SelectItem key={type} value={type} className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                    {type}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <div className="flex h-12 w-full items-center rounded-xl border border-white/5 bg-[#0b1220]/40 px-4 text-xs font-semibold uppercase tracking-widest text-white/30">
              Sem subtipo
            </div>
          )}
        </div>

        <div className="space-y-2">
          <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Ação Rápida</label>
          <div className="grid grid-cols-2 gap-2 w-full min-w-[260px]">
            {selectedTable.name === 'Alugados - Gases' ? (
              <>
                <button
                  type="button"
                  onClick={openRegisterModal}
                  className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/15 px-4 text-xs font-bold uppercase tracking-widest text-emerald-200 transition hover:bg-emerald-500/25 hover:text-white shadow-sm"
                >
                  <Plus size={16} />
                  Registrar Item
                </button>
                <button
                  type="button"
                  onClick={() => setIsAllocateModalOpen(true)}
                  className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-red-500/30 bg-red-500/15 px-4 text-xs font-bold uppercase tracking-widest text-red-200 transition hover:bg-red-500/25 hover:text-white shadow-sm"
                >
                  <MapPin size={16} />
                  Alocar
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={openRegisterModal}
                className="col-span-2 inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/15 px-4 text-xs font-bold uppercase tracking-widest text-emerald-200 transition hover:bg-emerald-500/25 hover:text-white shadow-sm"
              >
                <Plus size={16} />
                Registrar Item
              </button>
            )}

            <div className="col-span-2 flex h-12 w-full items-center justify-between rounded-xl border border-white/5 bg-[#0b1220]/60 px-3 overflow-hidden shadow-inner">
               <div className="text-[10px] font-bold uppercase tracking-widest text-white/40 truncate mr-2">
                 Selec. <span className="ml-1 rounded-md bg-amber-500/20 px-1.5 py-0.5 text-amber-400">{selectedForRomaneio.size}</span>
               </div>
               <button
                type="button"
                disabled={selectedForRomaneio.size === 0}
                onClick={() => setIsRomaneioModalOpen(true)}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[10px] font-bold uppercase tracking-widest transition whitespace-nowrap ${selectedForRomaneio.size === 0 ? 'border-transparent bg-white/5 text-white/30' : 'border-amber-500/30 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25 hover:text-white shadow-sm'}`}
               >
                 <ClipboardList size={14} />
                 Romaneio
               </button>
            </div>
          </div>
        </div>
      </div>

      <div>
        <div className="space-y-2">
          <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Busca e Filtro</label>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-[1fr_200px_200px]">
            <div className="relative">
              <Search size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-white/40" />
              <Input
                placeholder="Buscar por nome, fornecedor..."
                value={filtro}
                onChange={(event) => setFiltro(event.target.value)}
                className="h-12 w-full rounded-xl border border-white/5 bg-[#0b1220]/80 pl-11 pr-4 text-white placeholder:text-white/30 shadow-sm transition focus:border-white/30 hover:border-white/20"
              />
            </div>

            <Select value={selectedOsFilter || '__all__'} onValueChange={(value) => setSelectedOsFilter(value === '__all__' ? '' : value)}>
              <SelectTrigger className="h-12 w-full rounded-xl border border-white/5 bg-[#0b1220]/80 px-4 text-white shadow-sm transition hover:border-white/20">
                <SelectValue placeholder="Filtrar por OS" />
              </SelectTrigger>
              <SelectContent className="border border-white/10 bg-[#0b1220] text-white shadow-2xl">
                <SelectItem value="__all__" className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                  Todas as OS
                </SelectItem>
                {availableOS.map((ordemServico: any) => (
                  <SelectItem
                    key={getOsOptionValue(ordemServico)}
                    value={getOsOptionValue(ordemServico)}
                    className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white"
                  >
                    {osDisplayLabel(ordemServico)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={selectedStatusFilter || '__all__'} onValueChange={(value) => setSelectedStatusFilter(value === '__all__' ? '' : value)}>
              <SelectTrigger className="h-12 w-full rounded-xl border border-white/5 bg-[#0b1220]/80 px-4 text-white shadow-sm transition hover:border-white/20">
                <SelectValue placeholder="Filtrar por status" />
              </SelectTrigger>
              <SelectContent className="border border-white/10 bg-[#0b1220] text-white shadow-2xl">
                <SelectItem value="__all__" className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                  Todos os status
                </SelectItem>
                {STATUS_OPTIONS.map((status) => (
                  <SelectItem
                    key={status}
                    value={status}
                    className="cursor-pointer rounded-lg px-3 py-2 text-sm text-white/80 focus:bg-white/10 focus:text-white"
                  >
                    {status}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
      </div>

      <div className="flex items-center justify-between gap-4 px-8 pt-6">
        <div className="flex items-center gap-2 rounded-full border border-white/5 bg-white/5 px-4 py-1.5 text-[11px] font-bold uppercase tracking-wider text-white/60 shadow-sm">
          <Layers3 size={14} className="text-amber-400" />
          {selectedCategory === 'Todos'
            ? 'Visualizando Todas as categorias'
            : selectedCategory === 'Materiais'
            ? 'Visualizando Materiais'
            : selectedCategory === 'Caixa Metálica / Skid'
            ? 'Visualizando Caixa Metálica / Skid'
            : selectedCategory === 'Andaimes'
            ? `Andaimes / ${selectedType === ALL_TYPES_VALUE ? 'Todos os tipos' : selectedType}`
            : selectedCategory === 'Equipamentos'
            ? `Equipamentos / ${selectedType === ALL_TYPES_VALUE ? 'Todos os tipos' : selectedType}`
            : `Alugados / ${selectedType}`}
        </div>
        <div className="flex items-center gap-3">
          <div className="rounded-full border border-white/5 bg-white/5 px-4 py-1.5 text-[11px] font-bold uppercase tracking-wider text-white/50 shadow-sm">
            Exibindo {visibleRows.length} de {selectedTable.rows.length} registros
          </div>
          <button
            type="button"
            onClick={handleBaixarPlanilha}
            title="Baixa em Excel os itens exibidos com os filtros atuais"
            className="inline-flex h-9 items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-4 text-[11px] font-bold uppercase tracking-wider text-emerald-200 shadow-sm transition hover:bg-emerald-500/25 hover:text-white"
          >
            <Download size={14} />
            Baixar planilha
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto px-8 py-4 pb-8">
        {visibleRows.length === 0 ? (
          <div className="flex h-full items-center justify-center rounded-[24px] border border-white/5 bg-white/[0.02] backdrop-blur shadow-inner">
            <div className="text-center">
              <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl border border-white/5 bg-[#0b1220]/50 shadow-sm">
                <Package size={28} className="text-white/30" />
              </div>
              <p className="font-bold text-white/60">Nenhum registro encontrado</p>
              <p className="mt-2 text-sm text-white/35">{boldOS('Ajuste a busca, o filtro de OS, o filtro de status ou troque o tipo.')}</p>
            </div>
          </div>
        ) : (
          <div className="overflow-hidden rounded-[24px] border border-white/5 bg-[#0b1220]/40 shadow-xl backdrop-blur-md">
            <div className="overflow-auto">
              <table className="min-w-max w-full text-sm">
                <thead className="sticky top-0 z-10 bg-[#131f37] shadow-sm">
                  <tr className="border-b border-white/10">
                    {visibleColumns.map((column) => (
                      <th
                        key={column.key}
                        className={`px-5 py-4 text-left text-[11px] font-bold uppercase tracking-wider text-white/50 ${column.align === 'center' ? 'text-center' : ''} ${column.align === 'right' ? 'text-right' : ''}`}
                      >
                        {column.key === '__select__' ? (
                          <div className="flex items-center justify-center">
                            <input
                              type="checkbox"
                              checked={allVisibleSelected}
                              ref={(el) => { if (el) el.indeterminate = !allVisibleSelected && someVisibleSelected; }}
                              disabled={selectableVisibleKeys.length === 0}
                              onChange={toggleSelectAllVisible}
                              title={allVisibleSelected ? 'Descelecionar todos os itens exibidos' : 'Selecionar todos os itens exibidos'}
                              className="h-4 w-4 rounded border-white/20 bg-black/20 accent-emerald-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-30"
                            />
                          </div>
                        ) : column.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {visibleRows.map((row) => {
                    const rowIsNegative = isNegativeStatus(row.tableName, row.values.status || '');
                    const rowIsAtrasada = isDataDevolucaoAtrasada(row.tableName, valorDaCelula(row.values, 'dataDevolucao'));
                    const isExpanded = expandedGasRows.has(row.id);

                    return (
                      <React.Fragment key={row.id}>
                        <tr
                          role="button"
                          tabIndex={0}
                          onClick={() => openRowDetails(row)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              openRowDetails(row);
                            }
                          }}
                          className={`cursor-pointer transition-colors ${
                            rowIsAtrasada
                              ? 'bg-red-500/15 hover:bg-red-500/25'
                              : rowIsNegative
                                ? 'bg-red-500/15 hover:bg-red-500/25'
                                : 'hover:bg-white/5'
                          }`}
                        >
                          {visibleColumns.map((column) => (
                            <td
                              key={`${row.id}-${column.key}`}
                              className={`px-5 py-4 align-middle ${column.align === 'center' ? 'text-center' : ''} ${column.align === 'right' ? 'text-right' : ''}`}
                            >
                              {renderCell(row, column)}
                            </td>
                          ))}
                        </tr>

                        {/* SUBTABELA DE ALOCAÇÕES */}
                        {isExpanded && row.tableName === 'Alugados - Gases' && (
                          <tr className="bg-[#080d18] cursor-default" onClick={(e) => e.stopPropagation()}>
                            <td colSpan={visibleColumns.length} className="p-0 border-b border-white/5">
                              <div className="p-6 pt-5 pb-6 pl-14 shadow-inner border-l-2 border-red-500/40">
                                <h4 className="text-[11px] font-bold text-white/50 mb-4 uppercase tracking-wider flex items-center gap-2">
                                  <ChevronDown size={14} className="text-red-400" /> Detalhamento de Alocação - Fornecedor: {row.values.fornecedor}
                                </h4>

                                <div className="mb-6 flex flex-wrap items-center gap-4 rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-4 shadow-sm">
                                  <Badge className="bg-emerald-500/15 text-emerald-300 border-emerald-500/30 py-1.5 px-3 rounded-lg text-xs">
                                    Disponíveis no Estoque
                                  </Badge>
                                  <div className="flex flex-wrap gap-8 ml-2">
                                    {gasTypes.map(g => {
                                      const gasKey = `gas${normalizeKey(g)}`;
                                      const totalOwned = Number(row.values[gasKey]) || 0;
                                      const totalAllocated = allocations
                                        .filter(a => a.supplierRowId === row.id && a.gasName === g)
                                        .reduce((sum, a) => sum + a.quantity, 0);
                                      const available = totalOwned - totalAllocated;
                                      return (
                                        <div key={g} className="text-center">
                                          <p className="text-[10px] font-bold uppercase tracking-widest text-white/50">{g}</p>
                                          <p className="text-lg font-bold text-emerald-400 drop-shadow-sm">{available}</p>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>

                                <h5 className="text-[10px] font-bold text-white/50 mb-3 uppercase tracking-widest">
                                  Cilindros Alocados (Em campo)
                                </h5>
                                <div className="rounded-xl border border-white/5 overflow-hidden bg-[#0b1220]/80">
                                  <table className="w-full text-sm">
                                    <thead>
                                      <tr className="border-b border-white/5 bg-white/5 text-[10px] uppercase tracking-widest text-white/40">
                                        <th className="py-3 px-4 text-left w-28">Status</th>
                                        <th className="py-3 px-4 text-left">Local</th>
                                        <th className="py-3 px-4 text-left">{boldOS('Serviço (OS)')}</th>
                                        {gasTypes.map(g => <th key={g} className="py-3 px-4 text-center">{g}</th>)}
                                        <th className="py-3 px-4 text-center">Total Linha</th>
                                        <th className="py-3 px-4 text-right">Ações</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-white/5">
                                      {allocations.filter(a => a.supplierRowId === row.id).length === 0 && (
                                        <tr>
                                          <td colSpan={gasTypes.length + 5} className="py-8 text-center text-white/30 text-xs">
                                            Nenhum cilindro alocado para este fornecedor.
                                          </td>
                                        </tr>
                                      )}
                                      {allocations.filter(a => a.supplierRowId === row.id).map(alloc => (
                                        <tr key={alloc.id} className="hover:bg-white/5 transition-colors">
                                          <td className="py-3 px-4">
                                            <Badge className="bg-red-500/15 text-red-300 border-red-500/30 rounded-lg shadow-sm">Alocado</Badge>
                                          </td>
                                          <td className="py-3 px-4 text-[13px] text-white/80">{alloc.local}</td>
                                          <td className="py-3 px-4 text-[13px] text-white/80">{alloc.serviceOS}</td>
                                          {gasTypes.map(g => (
                                            <td key={g} className="py-3 px-4 text-center text-[13px] text-white/60">
                                              {alloc.gasName === g ? (
                                                <span className="font-bold text-white">{alloc.quantity}</span>
                                              ) : '—'}
                                            </td>
                                          ))}
                                          <td className="py-3 px-4 text-center text-[13px] text-red-300 font-bold">
                                            {alloc.quantity}
                                          </td>
                                          <td className="py-3 px-4 text-right">
                                            <button
                                              type="button"
                                              onClick={() => handleRemoveAllocation(alloc.id, row.id)}
                                              className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-[10px] font-bold uppercase tracking-widest text-red-300 transition hover:bg-red-500/20 hover:text-white"
                                            >
                                              <Trash2 size={12} />
                                              Desalocar
                                            </button>
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* MODAL DE REGISTRO / EDIÇÃO PADRÃO */}
      {isRegisterOpen && currentRegisterTable && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="max-h-[92vh] w-full max-w-6xl overflow-hidden rounded-[24px] border border-white/10 bg-[#0d1830] shadow-2xl shadow-black/50">
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-white/5 bg-gradient-to-r from-[#101f3d] to-[#0d1830] p-6 shadow-sm">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-emerald-400/80 mb-1">{editingRowTarget ? 'Editar registro' : 'Novo registro'}</p>
                <h2 className="text-2xl font-black uppercase tracking-wide text-white">
                  {editingRowTarget ? 'Editar item no estoque' : 'Cadastrar item no estoque'}
                </h2>
              </div>
              <button
                type="button"
                onClick={closeRegisterModal}
                className="rounded-full bg-white/5 p-2.5 text-white/70 transition hover:bg-white/10 hover:text-white"
              >
                <X size={18} />
              </button>
            </div>

            <div className="max-h-[calc(92vh-100px)] overflow-y-auto p-8 space-y-6">
              <div className="grid grid-cols-1 gap-6 xl:grid-cols-[340px_1fr]">
                <div className="space-y-2">
                  <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Tipo do item</label>
                  <Select
                    value={registerTableName === 'Andaimes' && registerValues.subtipo
                      ? `${ANDAIME_OPCAO_PREFIXO}${registerValues.subtipo}`
                      : registerTableName}
                    onValueChange={(valor) => {
                      if (valor.startsWith(ANDAIME_OPCAO_PREFIXO)) {
                        setRegisterTableName('Andaimes');
                        handleRegisterChange('subtipo', valor.slice(ANDAIME_OPCAO_PREFIXO.length));
                        return;
                      }
                      setRegisterTableName(valor);
                    }}
                    disabled={Boolean(editingRowTarget)}
                  >
                    <SelectTrigger className="h-16 rounded-xl border border-white/5 bg-[#0b1220]/80 px-4 text-white shadow-sm transition hover:border-emerald-400/40 focus:ring-1 focus:ring-emerald-400">
                      <div className="flex min-w-0 items-center gap-3 text-left w-full">
                        <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ring-1 shadow-inner ${registerTableIcon.badgeClass}`}>
                          <registerTableIcon.Icon size={18} className={registerTableIcon.iconClass} />
                        </div>
                        <div className="min-w-0 flex-1">
                           <SelectValue placeholder="Escolha o tipo" className="text-sm font-semibold truncate" />
                        </div>
                      </div>
                    </SelectTrigger>
                    {editingRowTarget && (
                      <p className="ml-1 mt-2 text-[10px] font-bold uppercase tracking-widest text-white/30">
                        A tabela fica fixa na edição.
                      </p>
                    )}
                    <SelectContent className="border border-white/10 bg-[#0b1220]/95 p-2 text-white shadow-2xl backdrop-blur">
                      {tables.map((table) => {
                        // Subtipos de Equipamentos agrupados sob um título "Equipamentos" (não
                        // selecionável — Equipamentos é categoria, não tabela), no lugar do
                        // primeiro deles, como "Equipamentos / <subtipo>".
                        if (EQUIPAMENTOS_TABLE_NAMES.includes(table.name)) {
                          const primeiroEquipamento = tables.find((t) => EQUIPAMENTOS_TABLE_NAMES.includes(t.name));
                          if (table !== primeiroEquipamento) return null;
                          const subtipos = tables
                            .filter((t) => EQUIPAMENTOS_TABLE_NAMES.includes(t.name))
                            .sort((a, b) => EQUIPAMENTOS_TABLE_NAMES.indexOf(a.name) - EQUIPAMENTOS_TABLE_NAMES.indexOf(b.name));
                          return (
                            <SelectGroup key="__equipamentos__">
                              <SelectLabel className="flex items-center gap-3 px-3 py-3 text-sm font-semibold text-white/80">
                                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-cyan-500/15 ring-1 ring-cyan-500/20">
                                  <Layers3 size={14} className="text-cyan-300" />
                                </div>
                                Equipamentos
                              </SelectLabel>
                              {subtipos.map((subtipo) => (
                                <SelectItem key={subtipo.name} value={subtipo.name} className="cursor-pointer rounded-lg py-2 pl-14 pr-3 text-sm text-white/70 focus:bg-white/10 focus:text-white">
                                  Equipamentos / {subtipo.name}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          );
                        }
                        return (
                        <React.Fragment key={table.name}>
                          <SelectItem value={table.name} className="cursor-pointer rounded-lg px-3 py-3 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                            {(() => {
                              const tableIcon = getTableIconConfig(table.name);
                              return (
                                <div className="flex items-center gap-3">
                                  <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ring-1 ${tableIcon.badgeClass}`}>
                                    <tableIcon.Icon size={14} className={tableIcon.iconClass} />
                                  </div>
                                  <span className="min-w-0 flex-1 truncate font-semibold">{table.name}</span>
                                </div>
                              );
                            })()}
                          </SelectItem>
                          {/* Tipos de andaime logo abaixo de "Andaimes": escolher um já define o campo Tipo. */}
                          {table.name === 'Andaimes' && ANDAIME_TIPOS.map((tipo) => (
                            <SelectItem key={tipo} value={`${ANDAIME_OPCAO_PREFIXO}${tipo}`} className="cursor-pointer rounded-lg py-2 pl-14 pr-3 text-sm text-white/70 focus:bg-white/10 focus:text-white">
                              Andaimes / {tipo}
                            </SelectItem>
                          ))}
                        </React.Fragment>
                        );
                      })}
                    </SelectContent>
                  </Select>
                </div>

                <div className="rounded-xl border border-white/5 bg-white/[0.02] p-5 shadow-inner flex items-center justify-between gap-4">
                    <div>
                      <p className="text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1">Campos do tipo selecionado</p>
                      <p className="text-sm text-white/70">Os campos adaptam-se à tabela {currentRegisterTable.name}.</p>
                    </div>
                    <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/15 px-3 py-1.5 text-xs font-bold tracking-wide text-emerald-300 whitespace-nowrap shadow-sm">
                      {currentRegisterTable.columns.length} campos
                    </div>
                </div>
              </div>

              <div className="rounded-xl border border-white/5 bg-white/[0.02] p-6 shadow-inner">
                <div className="mb-6 flex items-center gap-2">
                  <CheckCircle2 size={18} className="text-emerald-400" />
                  <h3 className="text-sm font-bold uppercase tracking-widest text-white">Preenchimento do item</h3>
                </div>

                <p className="mb-5 rounded-xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-[11px] font-semibold uppercase tracking-wider text-amber-100">
                  {editingRowTarget
                    ? 'Todos os campos são obrigatórios. Ao selecionar a OS, o local é preenchido automaticamente.'
                    : 'Todos os campos são obrigatórios.'}
                </p>

                {currentRegisterTable.name === 'Alugados - Gases' && (
                  <div className="col-span-full mb-8 space-y-6">
                    <div className="rounded-xl border border-cyan-500/20 bg-cyan-500/5 p-5 shadow-sm">
                      <h4 className="mb-3 text-[11px] font-bold uppercase tracking-wider text-cyan-400">
                        Configuração de Colunas de Gases
                      </h4>
                      <div className="flex flex-wrap items-center gap-3">
                        <Input
                          value={newGasName}
                          onChange={(e) => setNewGasName(e.target.value)}
                          placeholder="Ex: Hidrogênio..."
                          className="h-12 w-full max-w-xs rounded-xl border border-cyan-500/30 bg-[#0b1220]/80 text-sm text-white focus:border-cyan-400"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const trimmed = newGasName.trim();
                            if (trimmed && !gasTypes.includes(trimmed)) {
                              setGasTypes((prev) => [...prev, trimmed]);
                              setNewGasName('');
                              setRegisterValues((prev) => ({ ...prev, [`gas${normalizeKey(trimmed)}`]: '0' }));
                            }
                          }}
                          className="inline-flex h-12 items-center gap-2 rounded-xl bg-cyan-600 px-5 text-xs font-bold uppercase tracking-wider text-white shadow-sm transition hover:bg-cyan-500"
                        >
                          <Plus size={16} />
                          Add Gás
                        </button>
                      </div>
                    </div>

                    <div className="rounded-xl border border-white/5 bg-[#0b1220]/40 p-5 shadow-inner">
                      <p className="mb-4 text-[11px] font-bold uppercase tracking-wider text-red-400/80">
                        Gases Ativos (Clique no X para remover)
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {gasTypes.map((gas) => (
                          <div 
                            key={gas} 
                            className="flex items-center gap-2 rounded-lg bg-[#131f37] border border-white/10 pl-3 pr-1 py-1 shadow-sm"
                          >
                            <span className="text-xs font-bold text-white/90">{gas}</span>
                            <button
                              type="button"
                              onClick={() => handleRemoveGas(gas)}
                              className="p-1.5 hover:bg-red-500/20 rounded-md text-white/50 hover:text-red-400 transition"
                            >
                              <X size={14} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3">
                  {currentRegisterTable.columns.map((column) => {
                    if (column.key === 'actions') return null;
                    return (
                      <div key={column.key} className={column.key === 'status' ? 'md:col-span-1' : ''}>
                        <label className="ml-1 mb-1.5 block text-[11px] font-bold uppercase tracking-wider text-white/50">
                          {column.label}
                        </label>
                        {renderRegisterField(column, currentRegisterTable)}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap justify-end gap-3 border-t border-white/5 pt-6 mt-4">
                <button
                  type="button"
                  onClick={closeRegisterModal}
                  className="rounded-xl border border-white/5 bg-[#0b1220]/80 px-6 py-3 text-xs font-bold uppercase tracking-wider text-white transition hover:bg-white/10"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={handleSaveRegister}
                  className="inline-flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-600 px-6 py-3 text-xs font-bold uppercase tracking-wider text-white shadow-lg shadow-emerald-900/40 transition hover:bg-emerald-500"
                >
                  <CheckCircle2 size={16} />
                  {editingRowTarget ? 'Salvar alterações' : 'Salvar item'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {isBaixaModalOpen && baixaTargetRow && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-3xl overflow-hidden rounded-[24px] border border-white/10 bg-[#0d1830] shadow-2xl shadow-black/50">
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-white/5 bg-gradient-to-r from-red-500/20 to-orange-500/20 p-6 shadow-sm">
              <div>
                <p className="mb-1 text-[11px] font-bold uppercase tracking-wider text-red-400">Baixa de item</p>
                <h2 className="text-2xl font-black uppercase tracking-wide text-white">Registrar baixa</h2>
              </div>
              <button
                type="button"
                onClick={closeBaixaModal}
                className="rounded-full bg-white/5 p-2.5 text-white/70 transition hover:bg-white/10 hover:text-white"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-6 p-8">
              <div className="rounded-xl border border-white/5 bg-white/[0.02] p-5 shadow-inner">
                <p className="text-[11px] font-bold uppercase tracking-wider text-white/50">Item selecionado</p>
                <p className="mt-2 text-lg font-black text-white">
                  {baixaTargetRow.values.material || baixaTargetRow.values.equipamento || baixaTargetRow.values.fornecedor || baixaTargetRow.values.item || 'Item'}
                </p>
                <p className="mt-1 text-sm text-white/45">{baixaTargetRow.tableName}</p>
              </div>

              <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                <div className="space-y-2">
                  <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">{boldOS('OS')}</label>
                  <Select value={baixaForm.osId} onValueChange={(value) => setBaixaForm((prev) => ({ ...prev, osId: value }))}>
                    <SelectTrigger className="h-12 rounded-xl border border-white/5 bg-[#0b1220]/80 px-4 text-white shadow-sm transition hover:border-red-400/40 focus:ring-1 focus:ring-red-400">
                      <SelectValue placeholder="Selecione a OS" />
                    </SelectTrigger>
                    <SelectContent className="border border-white/10 bg-[#0b1220]/95 p-2 text-white shadow-2xl backdrop-blur">
                      {carregandoOS && availableOS.length === 0 ? (
                        <SelectItem value="__carregando__" disabled className="cursor-not-allowed rounded-lg px-3 py-3 text-sm text-white/40">
                          Carregando OS...
                        </SelectItem>
                      ) : availableOS.length === 0 ? (
                        <SelectItem value="__none__" disabled className="cursor-not-allowed rounded-lg px-3 py-3 text-sm text-white/40">
                          Nenhuma OS disponível
                        </SelectItem>
                      ) : (
                        availableOS.map((ordemServico) => {
                          const value = String((ordemServico as any)?.id || getOsOptionValue(ordemServico as any));
                          return (
                            <SelectItem key={value} value={value} className="cursor-pointer rounded-lg px-3 py-3 text-sm text-white/80 focus:bg-white/10 focus:text-white">
                              {osDisplayLabel(ordemServico as any)}
                            </SelectItem>
                          );
                        })
                      )}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Data da baixa</label>
                  <Input
                    type="date"
                    value={baixaForm.dataBaixa}
                    onChange={(event) => setBaixaForm((prev) => ({ ...prev, dataBaixa: event.target.value }))}
                    className="h-12 rounded-xl border border-white/5 bg-[#0b1220]/80 px-4 text-white shadow-sm transition hover:border-red-400/40 focus:border-red-400 focus:ring-1 focus:ring-red-400"
                  />
                </div>

                <div className="space-y-2 md:col-span-2">
                  <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Motivo</label>
                  <textarea
                    value={baixaForm.motivo}
                    onChange={(event) => setBaixaForm((prev) => ({ ...prev, motivo: event.target.value }))}
                    placeholder="Descreva o motivo da baixa"
                    className="min-h-[120px] w-full rounded-xl border border-white/5 bg-[#0b1220]/80 px-4 py-3 text-sm text-white outline-none shadow-sm transition placeholder:text-white/30 focus:border-red-400 focus:ring-1 focus:ring-red-400"
                  />
                </div>
              </div>

              <div className="flex flex-wrap justify-end gap-3 border-t border-white/5 pt-6">
                <button
                  type="button"
                  onClick={closeBaixaModal}
                  className="rounded-xl border border-white/5 bg-[#0b1220]/80 px-6 py-3 text-xs font-bold uppercase tracking-wider text-white transition hover:bg-white/10"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={handleConfirmBaixa}
                  className="inline-flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-600 px-6 py-3 text-xs font-bold uppercase tracking-wider text-white shadow-lg shadow-red-900/40 transition hover:bg-red-500"
                >
                  <Trash2 size={16} />
                  Confirmar baixa
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE ALOCAÇÃO DE GASES */}
      {isAllocateModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-2xl overflow-hidden rounded-[24px] border border-white/10 bg-[#0d1830] shadow-2xl shadow-black/50">
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-white/5 bg-gradient-to-r from-red-500/20 to-orange-500/20 p-6 shadow-sm">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-red-400 mb-1">Alocação de Cilindros</p>
                <h2 className="text-2xl font-black uppercase tracking-wide text-white">Alocar Gás</h2>
              </div>
              <button
                type="button"
                onClick={() => setIsAllocateModalOpen(false)}
                className="rounded-full bg-white/5 p-2.5 text-white/70 transition hover:bg-white/10 hover:text-white"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-8 space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                <div className="space-y-2">
                  <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Fornecedor</label>
                  <Select 
                    value={allocateForm.supplierRowId} 
                    onValueChange={(val) => setAllocateForm(prev => ({ ...prev, supplierRowId: val }))}
                  >
                    <SelectTrigger className="w-full rounded-xl border border-white/5 bg-[#0b1220]/80 h-12 text-white shadow-sm focus:border-white/30 hover:border-white/20">
                      <SelectValue placeholder="Selecione..." />
                    </SelectTrigger>
                    <SelectContent className="border border-white/10 bg-[#0b1220] text-white">
                      {tables.find(t => t.name === 'Alugados - Gases')?.rows.map(row => (
                        <SelectItem key={row.id} value={row.id} className="rounded-lg">
                          {row.values.fornecedor || row.id}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Substância (Gás)</label>
                  <Select 
                    value={allocateForm.gasName} 
                    onValueChange={(val) => setAllocateForm(prev => ({ ...prev, gasName: val }))}
                  >
                    <SelectTrigger className="w-full rounded-xl border border-white/5 bg-[#0b1220]/80 h-12 text-white shadow-sm focus:border-white/30 hover:border-white/20">
                      <SelectValue placeholder="Selecione..." />
                    </SelectTrigger>
                    <SelectContent className="border border-white/10 bg-[#0b1220] text-white">
                      {gasTypes.map(g => (
                        <SelectItem key={g} value={g} className="rounded-lg">{g}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Quantidade</label>
                  <Input 
                    type="number"
                    value={allocateForm.quantity}
                    onChange={(e) => setAllocateForm(prev => ({ ...prev, quantity: e.target.value }))}
                    className="w-full rounded-xl border border-white/5 bg-[#0b1220]/80 h-12 text-white shadow-sm focus:border-white/30 hover:border-white/20"
                  />

                  {allocateForm.supplierRowId && allocateForm.gasName && (
                    <div className="mt-1.5 ml-1">
                      {(() => {
                        const row = tables.find(t => t.name === 'Alugados - Gases')?.rows.find(r => r.id === allocateForm.supplierRowId);
                        const total = Number(row?.values[`gas${normalizeKey(allocateForm.gasName)}`]) || 0;
                        const allocated = allocations
                          .filter(a => a.supplierRowId === allocateForm.supplierRowId && a.gasName === allocateForm.gasName)
                          .reduce((sum, a) => sum + a.quantity, 0);
                        const diff = total - allocated;
                        
                        return (
                          <p className={`text-[10px] font-bold uppercase tracking-widest ${diff <= 0 ? 'text-red-400' : 'text-emerald-400'}`}>
                            {diff <= 0 ? '⚠️ Sem estoque disponível' : `Disponível: ${diff} unidades`}
                          </p>
                        );
                      })()}
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-5 mt-2">
                <div className="space-y-2">
                  <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">{boldOS('Serviço (OS)')}</label>
                  <Select
                    value={allocateForm.serviceOS}
                    onValueChange={(val) => setAllocateForm((prev) => ({ ...prev, serviceOS: val }))}
                  >
                    <SelectTrigger className="w-full rounded-xl border border-white/5 bg-[#0b1220]/80 h-12 text-white shadow-sm focus:border-white/30 hover:border-white/20">
                      <SelectValue placeholder="Selecione a OS..." />
                    </SelectTrigger>
                    <SelectContent className="border border-white/10 bg-[#0b1220] text-white">
                      {availableOS.length > 0 ? (
                        availableOS.map((ordemServico: any) => {
                          const value = getOsStableValue(ordemServico);
                          if (!value) return null;

                          return (
                            <SelectItem key={value} value={value} className="rounded-lg">
                              {osDisplayLabel(ordemServico) || value}
                            </SelectItem>
                          );
                        })
                      ) : Array.isArray(os) && os.length > 0 ? (
                        os.map((ordemServico: any) => {
                          const value = getOsStableValue(ordemServico);
                          if (!value) return null;

                          return (
                            <SelectItem key={value} value={value} className="rounded-lg">
                              {osDisplayLabel(ordemServico) || value}
                            </SelectItem>
                          );
                        })
                      ) : (
                        <SelectItem value="none" disabled>
                          Nenhuma OS elegível encontrada
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Local / Destino</label>
                  <Input 
                    placeholder="Ex: Estaleiro"
                    value={allocateForm.local}
                    onChange={(e) => setAllocateForm(prev => ({ ...prev, local: e.target.value }))}
                    className="w-full rounded-xl border border-white/5 bg-[#0b1220]/80 h-12 text-white shadow-sm focus:border-white/30 hover:border-white/20"
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-3 border-t border-white/5 p-6 bg-[#131f37]">
              <button
                type="button"
                onClick={() => setIsAllocateModalOpen(false)}
                className="rounded-xl border border-white/5 bg-[#0b1220]/80 px-6 py-3 text-xs font-bold uppercase tracking-wider text-white transition hover:bg-white/10"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleSaveAllocation}
                className="inline-flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-600 px-6 py-3 text-xs font-bold uppercase tracking-wider text-white shadow-lg shadow-red-900/40 transition hover:bg-red-500"
              >
                <MapPin size={16} />
                Confirmar Alocação
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE ROMANEIO / ALOCAÇÃO EM MASSA */}
      {isRomaneioModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-3xl overflow-hidden rounded-[24px] border border-white/10 bg-[#0d1830] shadow-2xl shadow-black/50">
            <div className="flex items-center justify-between border-b border-white/5 p-6 bg-[#101f3d]">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-amber-400 mb-1">Romaneio</p>
                <h2 className="text-xl font-black uppercase tracking-wide text-white">
                  Gerar romaneio
                </h2>
              </div>
              <button type="button" onClick={() => setIsRomaneioModalOpen(false)} className="rounded-full bg-white/5 p-2.5 text-white/70 hover:bg-white/10">
                <X size={18} />
              </button>
            </div>

            <div className="p-8 space-y-6">
              <div className="flex flex-col md:flex-row items-end justify-between gap-6">
                <div className="flex-1 w-full">
                  <label className="block ml-1 mb-2 text-[11px] font-bold uppercase tracking-wider text-white/50">{boldOS('Ordem de Serviço (OS)')}</label>
                  <Select value={romaneioOsId} onValueChange={setRomaneioOsId}>
                    <SelectTrigger className="w-full rounded-xl border border-white/5 bg-[#0b1220]/80 h-12 text-white shadow-sm focus:border-white/30 hover:border-white/20">
                      <SelectValue placeholder="Selecione a OS..." />
                    </SelectTrigger>
                    <SelectContent className="border border-white/10 bg-[#0b1220] text-white">
                      {carregandoOS && availableOS.length === 0 ? (
                        <SelectItem value="__carregando__" disabled className="cursor-not-allowed rounded-lg text-white/40">
                          Carregando OS...
                        </SelectItem>
                      ) : availableOS.length === 0 ? (
                        <SelectItem value="__none__" disabled className="cursor-not-allowed rounded-lg text-white/40">
                          Nenhuma OS aprovada disponível
                        </SelectItem>
                      ) : (
                        availableOS.map((ordemServico: any) => (
                          <SelectItem key={ordemServico.id} value={String(ordemServico.id)} className="rounded-lg">
                            {osDisplayLabel(ordemServico)}
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                </div>

                <div className="w-full md:w-auto min-w-[140px]">
                   <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-center shadow-inner">
                      <p className="text-[10px] font-bold uppercase tracking-widest text-amber-400/80 mb-1">Selecionados</p>
                      <p className="text-2xl font-black text-amber-400">{selectedForRomaneio.size}</p>
                   </div>
                </div>
              </div>

              <div className="rounded-xl border border-white/5 bg-white/[0.02] p-4 shadow-inner">
                <p className="text-[11px] font-bold uppercase tracking-wider text-white/50">{boldOS('Local de destino (preenchido pela OS)')}</p>
                <p className="mt-2 text-sm font-semibold text-white/80">
                  {(() => {
                    const { osLocal } = resolveSelectedOsData(romaneioOsId);
                    return osLocal || 'Será preenchido automaticamente ao selecionar uma OS.';
                  })()}
                </p>
              </div>

              <div className="rounded-xl border border-white/5 bg-white/[0.02] p-5 shadow-inner">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-[11px] font-bold uppercase tracking-wider text-white/50">Itens Selecionados</h4>
                  <p className="text-[10px] text-white/40">
                    <span className="font-bold text-red-300">Materiais</span> são baixados (consumidos) •{' '}
                    <span className="font-bold text-emerald-300">Equipamentos e alugados</span> são alocados
                  </p>
                </div>
                <div className="max-h-60 overflow-y-auto pr-2 custom-scrollbar">
                  {getSelectedRows().length === 0 ? (
                    <p className="text-white/40 text-sm text-center py-4">Nenhum item selecionado.</p>
                  ) : (
                    <ul className="space-y-2">
                      {getSelectedRows().map(({ tableName, row }) => {
                        const key = `${tableName}::${row.id}`;
                        const kind = getRomaneioItemKind(tableName);
                        const estoque = parseEstoqueQty(row.values.quantidade || row.values.qtd);
                        const qtdBaixa = romaneioQuantities[key] ?? '';
                        return (
                          <li key={key} className="flex items-center justify-between gap-3 rounded-lg border border-white/5 bg-[#0b1220]/40 p-3 shadow-sm">
                            <div className="min-w-0 flex-1 pr-2">
                              <div className="text-sm font-bold text-white truncate">{row.values.material || row.values.equipamento || row.values.fornecedor || row.values.item}</div>
                              <div className="mt-1 flex items-center gap-2 text-xs text-white/50">
                                <span className="truncate">{tableName}</span>
                                {patrimonioDoItem(row.values) && (
                                  <span className="shrink-0 rounded-md bg-white/5 px-1.5 py-0.5 text-[10px] text-white/60">Patrimônio: {patrimonioDoItem(row.values)}</span>
                                )}
                                {kind === 'material' ? (
                                  <span className="shrink-0 rounded-md bg-red-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-red-300">Baixa</span>
                                ) : kind === 'gas' ? (
                                  <span className="shrink-0 rounded-md bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-cyan-300">Gás</span>
                                ) : (
                                  <span className="shrink-0 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300">Alocação</span>
                                )}
                                {parseEstoqueQty(row.values.peso) > 0 && (
                                  <span className="shrink-0 rounded-md bg-white/5 px-1.5 py-0.5 text-[10px] text-white/50">{romaneioPesoForRow(tableName, row).toLocaleString('pt-BR', { maximumFractionDigits: 2 })} kg</span>
                                )}
                              </div>
                            </div>

                            {estoque > 0 ? (
                              <div className="flex flex-col items-end shrink-0">
                                <input
                                  type="number"
                                  min={1}
                                  max={estoque || undefined}
                                  value={qtdBaixa}
                                  // Dica "0" (não o estoque disponível): deixado em branco, é
                                  // exatamente 0 que sai no romaneio (romaneioQtyForRow acima) —
                                  // mostrar o estoque aqui sugeria, errado, que ele sairia inteiro.
                                  placeholder="0"
                                  onChange={(e) => setRomaneioQuantities((prev) => ({ ...prev, [key]: e.target.value }))}
                                  className="h-9 w-20 rounded-lg border border-white/10 bg-[#0b1220]/80 px-2 text-center text-sm text-white placeholder:text-white/30 focus:border-amber-500/40 focus:outline-none"
                                />
                                <span className="mt-0.5 text-[10px] text-white/40">{kind === 'material' ? 'baixar' : 'levar'} de {estoque || '—'}</span>
                              </div>
                            ) : kind === 'gas' ? (
                              <span className="shrink-0 text-[10px] text-white/50 whitespace-nowrap text-right">envia o estoque<br/>atual ({getGasKeys(row.values).reduce((soma, gk) => soma + parseEstoqueQty(row.values[gk]), 0)} un.)</span>
                            ) : (
                              <span className="shrink-0 text-xs font-semibold text-white/60 whitespace-nowrap">1 unid.</span>
                            )}

                            <button
                              type="button"
                              onClick={() => {
                                setSelectedForRomaneio(prev => { const next = new Set(prev); next.delete(key); return next; });
                                setRomaneioQuantities(prev => { const next = { ...prev }; delete next[key]; return next; });
                              }}
                              className="shrink-0 rounded-lg bg-red-500/10 px-3 py-1.5 text-red-300 text-[10px] font-bold uppercase tracking-wider hover:bg-red-500/20 transition whitespace-nowrap"
                            >
                              Remover
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                {getSelectedRows().length > 0 && (
                  <div className="mt-4 flex items-center justify-end gap-2 border-t border-white/5 pt-3">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-white/50">Peso total</span>
                    <span className="rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-1 text-sm font-black text-amber-300">
                      {getSelectedRows().reduce((soma, { tableName, row }) => soma + romaneioPesoForRow(tableName, row), 0).toLocaleString('pt-BR', { maximumFractionDigits: 2 })} kg
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-3 border-t border-white/5 p-6 bg-[#131f37]">
              <button type="button" onClick={() => setIsRomaneioModalOpen(false)} className="rounded-xl border border-white/5 bg-[#0b1220]/80 px-6 py-3 text-xs font-bold uppercase tracking-wider text-white hover:bg-white/10 transition">Cancelar</button>
              <button type="button" onClick={handleConfirmRomaneio} disabled={selectedForRomaneio.size === 0} className="rounded-xl bg-amber-600 px-6 py-3 text-xs font-bold uppercase tracking-wider text-white disabled:opacity-40 hover:bg-amber-500 shadow-lg transition">Gerar Romaneio</button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE ALOCAÇÃO DE EQUIPAMENTOS */}
      {isEquipAllocateModalOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md overflow-hidden rounded-[24px] border border-white/10 bg-[#0d1830] shadow-2xl shadow-black/50">
            <div className="flex items-center justify-between border-b border-white/5 bg-gradient-to-r from-red-500/20 to-orange-500/20 p-6">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-red-400 mb-1">Alocação de Equipamento</p>
                <h2 className="text-xl font-black uppercase tracking-wide text-white">Alocar Item</h2>
              </div>
              <button
                type="button"
                onClick={() => setIsEquipAllocateModalOpen(false)}
                className="rounded-full bg-white/5 p-2.5 text-white/70 hover:bg-white/10 hover:text-white"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-8 space-y-6">
              <div className="rounded-xl bg-white/[0.02] p-5 border border-white/5 shadow-inner">
                 <p className="text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">Equipamento Selecionado</p>
                 <p className="font-bold text-white text-base leading-tight">{equipAllocateForm.equipName}</p>
              </div>

              <div className="space-y-2">
                <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">{boldOS('Ordem de Serviço (OS)')}</label>
                <Select 
                  value={equipAllocateForm.osId} 
                  onValueChange={(val) => setEquipAllocateForm(prev => ({ ...prev, osId: val }))}
                >
                  <SelectTrigger className="w-full rounded-xl border border-white/5 bg-[#0b1220]/80 h-12 text-white shadow-sm focus:border-white/30 hover:border-white/20">
                    <SelectValue placeholder="Selecione uma OS em produção..." />
                  </SelectTrigger>
                  <SelectContent className="border border-white/10 bg-[#0b1220] text-white">
                    {availableOS.length > 0 ? (
                      availableOS.map((ordemServico: any) => (
                        <SelectItem key={getOsOptionValue(ordemServico) || ordemServico?.id} value={getOsOptionValue(ordemServico) || ordemServico?.id} className="rounded-lg cursor-pointer">
                          {osDisplayLabel(ordemServico) || String(ordemServico?.ordemServicoNumero || ordemServico?.numeroOs || ordemServico?.id || 'OS')}
                        </SelectItem>
                      ))
                    ) : Array.isArray(os) && os.length > 0 ? (
                      os.map((ordemServico: any) => (
                        <SelectItem key={getOsOptionValue(ordemServico) || ordemServico?.id} value={getOsOptionValue(ordemServico) || ordemServico?.id} className="rounded-lg cursor-pointer">
                          {osDisplayLabel(ordemServico) || String(ordemServico?.ordemServicoNumero || ordemServico?.numeroOs || ordemServico?.id || 'OS')}
                        </SelectItem>
                      ))
                    ) : (
                      <SelectItem value="none" disabled>Nenhuma OS em produção</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <label className="ml-1 block text-[11px] font-bold uppercase tracking-wider text-white/50">Local / Destino</label>
                <Input 
                  placeholder="Ex: Canteiro 3, Bordo..."
                  value={equipAllocateForm.local}
                  onChange={(e) => setEquipAllocateForm(prev => ({ ...prev, local: e.target.value }))}
                  className="w-full rounded-xl border border-white/5 bg-[#0b1220]/80 h-12 text-white shadow-sm focus:border-white/30 hover:border-white/20"
                />
              </div>
            </div>

            <div className="flex gap-3 border-t border-white/5 p-6 bg-[#131f37]">
              <button
                type="button"
                onClick={() => setIsEquipAllocateModalOpen(false)}
                className="flex-1 rounded-xl border border-white/5 bg-[#0b1220]/80 py-3 text-xs font-bold uppercase tracking-wider text-white hover:bg-white/10 transition"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleSaveEquipAllocation}
                className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-red-600 py-3 text-xs font-bold uppercase tracking-wider text-white shadow-lg shadow-red-900/40 hover:bg-red-500 transition"
              >
                <MapPin size={16} />
                Confirmar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DETALHES DA LINHA LATERAL */}
      {activeRow && (
        <div className="fixed inset-0 z-[60] flex justify-end bg-black/70 backdrop-blur-sm">
          <button
            type="button"
            aria-label="Fechar detalhes do item"
            className="absolute inset-0 cursor-default"
            onClick={closeRowDetails}
          />

          <aside className="relative h-full w-full max-w-xl overflow-hidden border-l border-white/10 bg-[#0d1830] shadow-2xl shadow-black/60 flex flex-col">
            <div className="flex items-start justify-between gap-4 border-b border-white/5 bg-[#101f3d] p-8 shadow-sm">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-white/50">Detalhes do item</p>
                <h3 className="mt-2 text-2xl font-black uppercase tracking-wide text-white leading-tight">
                  {activeRow.row.values.material || activeRow.row.values.fornecedor || activeRow.row.values.item || 'Item selecionado'}
                </h3>
              </div>
              <button
                type="button"
                onClick={closeRowDetails}
                className="rounded-full bg-white/5 p-2.5 text-white/70 transition hover:bg-white/10 hover:text-white"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-8 custom-scrollbar">
              <div className="mb-8 flex flex-wrap items-center gap-3">
                <div className="rounded-lg border border-white/5 bg-white/[0.03] px-4 py-2 text-[11px] font-bold uppercase tracking-wider text-white/70 shadow-sm">
                  {activeRow.table.name}
                </div>
                {activeRow.table.name !== 'Alugados - Gases' && (
                  <Badge variant="outline" className={`rounded-lg border px-4 py-2 shadow-sm ${getStatusTone(activeRow.row.values.status || '—', activeRow.row.tableName)}`}>
                    {activeRow.row.values.status || '—'}
                  </Badge>
                )}
              </div>

              {/* IMAGEM DO ITEM — miniatura clicável (abre em tamanho cheio) + adicionar/trocar/remover */}
              <div className="mb-8 rounded-xl border border-white/5 bg-[#0b1220]/40 p-5 shadow-inner">
                <p className="mb-3 text-[10px] font-bold uppercase tracking-widest text-white/40">Imagem do item</p>
                {imagensPorItem[activeRow.row.id] ? (
                  <div className="flex items-center gap-4">
                    <button
                      type="button"
                      onClick={() => setLightboxImageUrl(imagensPorItem[activeRow.row.id].url)}
                      className="group relative h-24 w-24 shrink-0 overflow-hidden rounded-lg border border-white/10 shadow-sm"
                      title="Ver imagem inteira"
                    >
                      <img
                        src={imagensPorItem[activeRow.row.id].url}
                        alt={imagensPorItem[activeRow.row.id].nome || 'Imagem do item'}
                        className="h-full w-full object-cover transition group-hover:opacity-80"
                      />
                    </button>
                    <div className="flex flex-col gap-2">
                      <label className="cursor-pointer rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-center text-[11px] font-bold uppercase tracking-wider text-white/70 transition hover:bg-white/10">
                        {isUploadingImagem ? 'Enviando...' : 'Trocar imagem'}
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          disabled={isUploadingImagem}
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) void handleUploadImagemAtivo(file);
                            e.target.value = '';
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        onClick={handleRemoverImagemAtivo}
                        className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2 text-[11px] font-bold uppercase tracking-wider text-red-300 transition hover:bg-red-500/20"
                      >
                        Remover
                      </button>
                    </div>
                  </div>
                ) : (
                  <label className="flex h-24 w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-white/15 bg-white/[0.02] text-xs font-bold uppercase tracking-wider text-white/40 transition hover:border-cyan-400/40 hover:text-cyan-300">
                    {isUploadingImagem ? 'Enviando...' : '+ Adicionar imagem'}
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      disabled={isUploadingImagem}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleUploadImagemAtivo(file);
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}
              </div>

              <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                {activeRow.table.columns.filter(col => col.key !== 'actions').map((column) => (
                  <div key={column.key} className="rounded-xl border border-white/5 bg-[#0b1220]/40 p-5 shadow-inner">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">{column.label}</p>
                    <p className={`mt-2.5 whitespace-pre-wrap text-[13px] font-medium leading-relaxed ${column.align === 'center' ? 'text-center' : ''} ${column.align === 'right' ? 'text-right' : ''} ${isNegativeStatus(activeRow.row.tableName, activeRow.row.values.status || '') ? 'text-red-300' : 'text-white/90'}`}>
                      {valorDaCelula(activeRow.row.values, column.key) || '—'}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap gap-3 border-t border-white/5 p-8 bg-[#131f37]">
              <button
                type="button"
                onClick={closeRowDetails}
                className="rounded-xl border border-white/5 bg-[#0b1220]/80 px-6 py-3 text-xs font-bold uppercase tracking-wider text-white transition hover:bg-white/10"
              >
                Fechar
              </button>
              <button
                type="button"
                onClick={openEditFromRow}
                className="inline-flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/15 px-6 py-3 text-xs font-bold uppercase tracking-wider text-emerald-200 transition hover:bg-emerald-500/25 hover:text-white shadow-sm"
              >
                Editar item
              </button>
              <button
                type="button"
                onClick={() => openBaixaModal(activeRow.row)}
                className="inline-flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-500/15 px-6 py-3 text-xs font-bold uppercase tracking-wider text-red-300 transition hover:bg-red-500/25 hover:text-white shadow-sm"
              >
                <Trash2 size={14} />
                Dar baixa
              </button>
              {itemPossuiManutencao(activeRow.row) && !itemEstaEmManutencao(activeRow.row) && (
                <button
                  type="button"
                  onClick={() => abrirEntradaManutencaoDaLinha(activeRow.row)}
                  className="inline-flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/15 px-6 py-3 text-xs font-bold uppercase tracking-wider text-amber-200 transition hover:bg-amber-500/25 hover:text-white shadow-sm"
                >
                  <Wrench size={14} />
                  Enviar para manutenção
                </button>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* IMAGEM EM TAMANHO CHEIO */}
      {lightboxImageUrl && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/85 p-8 backdrop-blur-sm"
          onClick={() => setLightboxImageUrl(null)}
        >
          <button
            type="button"
            aria-label="Fechar imagem"
            onClick={() => setLightboxImageUrl(null)}
            className="absolute right-6 top-6 rounded-full bg-white/10 p-2.5 text-white transition hover:bg-white/20"
          >
            <X size={22} />
          </button>
          <img
            src={lightboxImageUrl}
            alt="Imagem do item em tamanho cheio"
            className="max-h-full max-w-full rounded-xl object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}

      {/* ENTRADA EM MANUTENÇÃO */}
      {manutencaoEntradaAlvo && (
        <EntradaManutencaoModal
          row={manutencaoEntradaAlvo.row}
          categoriaLabel={manutencaoEntradaAlvo.row.tableName}
          numeroManutencao={manutencaoEntradaAlvo.numeroManutencao}
          onClose={() => setManutencaoEntradaAlvo(null)}
          onConfirm={confirmarEntradaManutencao}
        />
      )}
    </div>
  );
}