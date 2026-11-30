/* =========================================================================================
 * ESTOQUE — mesclagem de três vias (base x local x servidor)
 *
 * A tela de Estoque mantém uma cópia local do almoxarifado e grava o objeto inteiro
 * (replace-all). Gravar a cópia local por cima do servidor apagava o que outras pessoas
 * lançaram desde que a tela foi aberta — e a tela também não mostrava esses lançamentos,
 * porque carregava o servidor uma vez só. Aqui, cada gravação/atualização aplica SÓ o que
 * mudou localmente (local x base) sobre a versão mais recente do servidor:
 *   - linhas de cada tabela, por `id`; históricos/alocações, por `id`; tipos de gás, pelo
 *     próprio valor; imagens, por chave;
 *   - mudou só no servidor → fica a do servidor; mudou localmente → fica a local;
 *     apagado localmente e intocado no servidor → sai; apagado localmente mas alterado no
 *     servidor depois → fica (não descarta trabalho de outra pessoa);
 *   - tabela nunca é removida; as colunas são derivadas do código e ficam as locais.
 * =======================================================================================*/

export interface EstadoEstoque {
  tables: any[];
  gasTypes: string[];
  allocations: any[];
  baixasHistorico: any[];
  alocacoesHistorico: any[];
  romaneiosHistorico: any[];
  manutencaoHistorico: any[];
  imagensPorItem: Record<string, any>;
}

export const CAMPOS_LISTA = ['allocations', 'baixasHistorico', 'alocacoesHistorico', 'romaneiosHistorico', 'manutencaoHistorico'] as const;

// JSON com as chaves ordenadas: a mesma linha com os campos em outra ordem é a mesma linha.
const json = (x: unknown) => JSON.stringify(x === undefined ? null : x, (_k, v) => (
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
    : v
));
const iguais = (a: unknown, b: unknown) => json(a) === json(b);

const chaveDe = (item: any): string => (
  item !== null && typeof item === 'object'
    ? (item.id !== undefined && item.id !== null && item.id !== '' ? `id:${item.id}` : `json:${json(item)}`)
    : `v:${json(item)}`
);

const porChave = (lista: any[]) => {
  const mapa = new Map<string, any>();
  (Array.isArray(lista) ? lista : []).forEach((item) => { const k = chaveDe(item); if (!mapa.has(k)) mapa.set(k, item); });
  return mapa;
};

/** Mescla de listas por chave. `mesclarItem` decide o conteúdo quando os dois lados têm o item. */
export function mesclarLista(
  base: any[], local: any[], servidor: any[],
  mesclarItem: (b: any, l: any, s: any) => any = (b, l, s) => (iguais(l, b) ? s : l),
): any[] {
  const mb = porChave(base), ml = porChave(local), ms = porChave(servidor);
  const resultado: any[] = [];
  // Novos locais (não existiam na base nem no servidor) entram na frente, na ordem local —
  // as telas sempre prependem o que é novo.
  for (const [k, l] of ml) if (!mb.has(k) && !ms.has(k)) resultado.push(l);
  for (const [k, s] of ms) {
    const l = ml.get(k), b = mb.get(k);
    if (l === undefined) {
      // Some localmente: só apaga se a pessoa apagou (existia na base) e ninguém mexeu depois.
      if (b !== undefined && iguais(s, b)) continue;
      resultado.push(s);
    } else {
      resultado.push(b === undefined ? (iguais(l, s) ? s : l) : mesclarItem(b, l, s));
    }
  }
  // Existia na base, foi apagado no servidor e alterado localmente: o trabalho local fica.
  for (const [k, l] of ml) if (mb.has(k) && !ms.has(k) && !iguais(l, mb.get(k))) resultado.push(l);
  return resultado;
}

const mesclarObjeto = (base: Record<string, any>, local: Record<string, any>, servidor: Record<string, any>) => {
  const b = base || {}, l = local || {}, s = servidor || {};
  const resultado: Record<string, any> = {};
  new Set([...Object.keys(s), ...Object.keys(l)]).forEach((k) => {
    const mudouLocal = !iguais(l[k], b[k]);
    const valor = mudouLocal ? l[k] : s[k];
    if (valor !== undefined) resultado[k] = valor;
  });
  return resultado;
};

const mesclarTabelas = (base: any[], local: any[], servidor: any[]) => {
  const porNome = (ts: any[]) => new Map((Array.isArray(ts) ? ts : []).map((t) => [String(t?.name), t]));
  const mb = porNome(base), ml = porNome(local), ms = porNome(servidor);
  const nomes = [...ms.keys(), ...[...ml.keys()].filter((n) => !ms.has(n))];
  return nomes.map((nome) => {
    const s = ms.get(nome), l = ml.get(nome), b = mb.get(nome);
    if (!s) return l;
    if (!l) return s;
    return { ...s, columns: l.columns, rows: mesclarLista(b?.rows || [], l.rows || [], s.rows || []) };
  });
};

export function mesclarEstoque(base: EstadoEstoque, local: EstadoEstoque, servidor: EstadoEstoque): EstadoEstoque {
  const resultado: any = {
    tables: mesclarTabelas(base.tables, local.tables, servidor.tables),
    gasTypes: mesclarLista(base.gasTypes, local.gasTypes, servidor.gasTypes),
    imagensPorItem: mesclarObjeto(base.imagensPorItem, local.imagensPorItem, servidor.imagensPorItem),
  };
  CAMPOS_LISTA.forEach((campo) => { resultado[campo] = mesclarLista(base[campo], local[campo], servidor[campo]); });
  return resultado as EstadoEstoque;
}

/** Mesmo conteúdo? (ignora as colunas, que são derivadas do código, e a ordem das tabelas) */
export function mesmoEstoque(a: EstadoEstoque, b: EstadoEstoque): boolean {
  const assinatura = (e: EstadoEstoque) => json({
    tables: [...(e.tables || [])].map((t) => [t?.name, t?.rows || []]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    gasTypes: e.gasTypes, imagensPorItem: e.imagensPorItem,
    ...Object.fromEntries(CAMPOS_LISTA.map((c) => [c, e[c]])),
  });
  return assinatura(a) === assinatura(b);
}
