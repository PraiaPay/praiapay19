import React, { useState, useEffect, useRef } from 'react';
import {
  ArrowLeft,
  Clock,
  CheckCircle2,
  XCircle,
  KeyRound,
  UtensilsCrossed,
  Flame,
  ChevronLeft,
  ChevronRight,
  MapPin,
  AlertTriangle,
} from 'lucide-react';
import { KioskProfile, OrderItemEntry } from '../../data/kiosksData';
import { KioskDeliveryModal } from './KioskDeliveryModal';
import { formatOrderTime } from '../../utils/brazilTime';
import { groupOrdersByOrderGroup, OrderGroupSummary } from '../../utils/clientOrderSelectors';

interface KioskPedidosScreenProps {
  activeKiosk: KioskProfile;
  onBack: () => void;
  onAcceptOrder: (orderId: string) => void;
  onDenyOrder?: (orderId: string, reason?: string) => void;
  onReadyOrder?: (orderId: string) => void;
  onDeliverOrder: (orderId: string, verifiedCode?: string) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
}

const getOrderSortKey = (ord: OrderItemEntry): number => {
  if ((ord as any).createdAt) {
    const d = new Date((ord as any).createdAt).getTime();
    if (!isNaN(d)) return d;
  }
  if (ord.timestamp) {
    const d = new Date(ord.timestamp).getTime();
    if (!isNaN(d)) return d;
    const parts = ord.timestamp.split(':');
    if (parts.length === 2) {
      const hours = parseInt(parts[0], 10) || 0;
      const mins = parseInt(parts[1], 10) || 0;
      return hours * 60 + mins;
    }
  }
  return 0;
};

export const KioskPedidosScreen: React.FC<KioskPedidosScreenProps> = ({
  activeKiosk,
  onBack,
  onAcceptOrder,
  onDenyOrder,
  onReadyOrder,
  onDeliverOrder,
}) => {
  const [filter, setFilter] = useState<'em_andamento' | 'prontos' | 'entregues' | 'todos'>('em_andamento');
  const [page, setPage] = useState(1);
  const [deliveringGroup, setDeliveringGroup] = useState<OrderGroupSummary | null>(null);

  // Ref e cálculo dinâmico para distribuir os cartões de pedidos na área central
  const listContainerRef = useRef<HTMLDivElement>(null);
  const [itemsPerPage, setItemsPerPage] = useState(3);

  useEffect(() => {
    const updateItemsPerPage = () => {
      if (!listContainerRef.current) return;
      const height = listContainerRef.current.clientHeight;

      // Estimativa de altura de um cartão de pedido (~180px com espaçamentos)
      const estimatedRowHeight = 180;
      const calculatedCount = Math.max(2, Math.floor((height + 12) / estimatedRowHeight));

      setItemsPerPage(calculatedCount);
    };

    updateItemsPerPage();

    const observer = new ResizeObserver(() => {
      updateItemsPerPage();
    });

    if (listContainerRef.current) {
      observer.observe(listContainerRef.current);
    }

    window.addEventListener('resize', updateItemsPerPage);

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateItemsPerPage);
    };
  }, []);

  const orders = activeKiosk?.orders ?? [];
  const umbrellas = activeKiosk?.umbrellas ?? [];

  const emAndamentoOrders = orders
    .filter(
      (ord) =>
        ord.status === 'Aguardando Aceite' ||
        ord.status === 'Aceite · Preparando'
    )
    .sort((a, b) => getOrderSortKey(a) - getOrderSortKey(b));

  const readyOrders = orders.filter(
    (ord) => ord.status === 'Pronto para entrega' || ord.status === 'Pronto para Entrega'
  );

  const deliveredOrders = orders.filter(
    (ord) => ord.status === 'Entregue no Guarda-Sol'
  );

  const allOrderGroups = groupOrdersByOrderGroup(orders);
  const emAndamentoGroups = allOrderGroups
    .filter((g) => g.status === 'Aguardando Aceite' || g.status === 'Aceite · Preparando')
    .sort((a, b) => getOrderSortKey(a.primaryOrder) - getOrderSortKey(b.primaryOrder));
  const readyGroups = allOrderGroups.filter(
    (g) => g.status === 'Pronto para entrega' || g.status === 'Pronto para Entrega'
  );
  const deliveredGroups = allOrderGroups.filter(
    (g) => g.status === 'Entregue no Guarda-Sol'
  );

  const filteredGroups = (() => {
    if (filter === 'em_andamento') return emAndamentoGroups;
    if (filter === 'prontos') return readyGroups;
    if (filter === 'entregues') return deliveredGroups;
    return allOrderGroups;
  })();

  const totalPages = Math.max(1, Math.ceil(filteredGroups.length / itemsPerPage));
  const currentPage = Math.min(page, totalPages);
  const currentGroups = filteredGroups.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  const waitingCount = allOrderGroups.filter((g) => g.status === 'Aguardando Aceite').length;
  const readyCount = readyGroups.length;

  return (
    <div className="w-full h-full flex flex-col justify-between p-3 sm:p-4 bg-slate-100 text-slate-900 overflow-hidden select-none">
      {/* 1. TOPO: NAVEGAÇÃO & FILTROS COM ALTO CONTRASTE */}
      <div className="shrink-0 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-sm font-bold text-slate-900 active:scale-95 transition-all cursor-pointer shadow-2xs min-h-[44px]"
          >
            <ArrowLeft className="w-4 h-4 text-slate-900" />
            <span>Voltar ao Painel</span>
          </button>

          <div className="flex items-center gap-2 flex-wrap justify-end">
            <span className="text-xs font-black text-slate-950 uppercase tracking-wider hidden sm:inline">
              Controle da Cozinha
            </span>
            {waitingCount > 0 && (
              <span className="px-2.5 py-1 bg-amber-500 text-slate-950 border border-amber-700 rounded-lg text-xs font-black animate-pulse shadow-2xs">
                {waitingCount} novos
              </span>
            )}
            {readyCount > 0 && (
              <span className="px-2.5 py-1 bg-emerald-700 text-white rounded-lg text-xs font-black shadow-2xs">
                {readyCount} prontos
              </span>
            )}
          </div>
        </div>

        {/* 4 FILTROS DE STATUS EM PÍLULAS DE ALTO CONTRASTE */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-bold">
          <button
            type="button"
            onClick={() => {
              setFilter('em_andamento');
              setPage(1);
            }}
            className={`py-2 px-2 rounded-xl text-center transition-all min-h-[44px] flex items-center justify-center cursor-pointer ${
              filter === 'em_andamento'
                ? 'bg-sky-700 text-white font-black shadow-xs border-2 border-sky-800'
                : 'bg-white text-slate-900 border-2 border-slate-300 hover:bg-slate-200'
            }`}
          >
            Em Andamento ({emAndamentoGroups.length})
          </button>
          <button
            type="button"
            onClick={() => {
              setFilter('prontos');
              setPage(1);
            }}
            className={`py-2 px-2 rounded-xl text-center transition-all min-h-[44px] flex items-center justify-center cursor-pointer ${
              filter === 'prontos'
                ? 'bg-emerald-700 text-white font-black shadow-xs border-2 border-emerald-800'
                : 'bg-white text-slate-900 border-2 border-slate-300 hover:bg-slate-200'
            }`}
          >
            Prontos ({readyGroups.length})
          </button>
          <button
            type="button"
            onClick={() => {
              setFilter('entregues');
              setPage(1);
            }}
            className={`py-2 px-2 rounded-xl text-center transition-all min-h-[44px] flex items-center justify-center cursor-pointer ${
              filter === 'entregues'
                ? 'bg-slate-800 text-white font-black shadow-xs border-2 border-slate-950'
                : 'bg-white text-slate-900 border-2 border-slate-300 hover:bg-slate-200'
            }`}
          >
            Entregues ({deliveredGroups.length})
          </button>
          <button
            type="button"
            onClick={() => {
              setFilter('todos');
              setPage(1);
            }}
            className={`py-2 px-2 rounded-xl text-center transition-all min-h-[44px] flex items-center justify-center cursor-pointer ${
              filter === 'todos'
                ? 'bg-slate-950 text-white font-black shadow-xs border-2 border-slate-950'
                : 'bg-white text-slate-900 border-2 border-slate-300 hover:bg-slate-200'
            }`}
          >
            Todos ({allOrderGroups.length})
          </button>
        </div>
      </div>

      {/* 2. CENTRO: LISTA DE PEDIDOS EM 1 COLUNA DE LARGURA TOTAL E ALTO CONTRASTE */}
      <div
        ref={listContainerRef}
        className="flex-1 my-2.5 min-h-0 flex flex-col space-y-3 overflow-y-auto no-scrollbar"
      >
        {currentGroups.length === 0 ? (
          <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center rounded-2xl bg-white border-2 border-dashed border-slate-300 text-slate-700 min-h-[160px]">
            <UtensilsCrossed className="w-10 h-10 text-slate-500 stroke-1.5 mb-2" />
            <p className="text-sm font-bold text-slate-900">Nenhum pedido nesta aba</p>
            <p className="text-xs font-medium text-slate-700 max-w-xs mt-1">
              {filter === 'em_andamento'
                ? 'Sem pedidos aguardando aceite ou em preparo no momento.'
                : filter === 'prontos'
                ? 'Nenhum pedido aguardando entrega no guarda-sol.'
                : filter === 'entregues'
                ? 'Nenhum pedido entregue registrado.'
                : 'Nenhum pedido realizado.'}
            </p>
          </div>
        ) : (
          currentGroups.map((group) => {
            const ord = group.primaryOrder;
            const isWaiting = group.status === 'Aguardando Aceite';
            const isPreparing = group.status === 'Aceite · Preparando';
            const isReady = group.status === 'Pronto para entrega' || group.status === 'Pronto para Entrega';
            const isDelivered = group.status === 'Entregue no Guarda-Sol';
            const isDenied = group.status === 'Negado · Produto Acabou';
            const umbrellaNum = group.umbrellaNumber;

            return (
              <div
                key={group.orderGroupId}
                className={`w-full p-3.5 sm:p-4 rounded-2xl border-2 shadow-2xs flex flex-col justify-between gap-3 shrink-0 transition-all ${
                  isReady
                    ? 'border-emerald-600 bg-emerald-50 ring-2 ring-emerald-500/40'
                    : isWaiting
                    ? 'border-amber-500 bg-amber-50'
                    : isPreparing
                    ? 'border-sky-500 bg-white'
                    : 'border-slate-300 bg-white'
                }`}
              >
                {/* Cabeçalho do Cartão do Pedido */}
                <div className="flex items-start justify-between gap-3 border-b-2 border-slate-200 pb-2.5">
                  {/* Esquerda: Selo do Guarda-Sol Grande e Identificação */}
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <div
                      className={`w-14 h-14 sm:w-16 sm:h-16 rounded-xl font-mono font-black text-lg sm:text-xl flex items-center justify-center shrink-0 shadow-2xs ${
                        isWaiting
                          ? 'bg-amber-500 text-slate-950 animate-pulse'
                          : isPreparing
                          ? 'bg-sky-700 text-white'
                          : isReady
                          ? 'bg-emerald-700 text-white animate-pulse'
                          : isDelivered
                          ? 'bg-slate-800 text-white'
                          : 'bg-rose-700 text-white'
                      }`}
                    >
                      #{umbrellaNum || '14'}
                    </div>

                    <div className="min-w-0 flex-1">
                      <span className="text-base sm:text-lg font-black text-slate-950 block break-words">
                        {group.orderedBy || 'Cliente Praia'}
                      </span>
                      <div className="flex items-center gap-1.5 text-xs text-slate-700 font-semibold mt-0.5">
                        <MapPin className="w-3.5 h-3.5 text-slate-700 shrink-0" />
                        <span className="break-words">
                          Pedido #{group.orderGroupId.slice(-6)} · {group.items.length}{' '}
                          {group.items.length === 1 ? 'item' : 'itens'}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Direita: Valor Total e Badge do Status Atual */}
                  <div className="text-right shrink-0">
                    <span className="text-lg sm:text-xl font-mono font-black text-slate-950 block">
                      R$ {group.totalPrice.toFixed(2).replace('.', ',')}
                    </span>
                    <span className="text-xs font-mono font-bold text-slate-700 block">
                      {formatOrderTime(group.createdAt, group.timestamp) || 'Agora'}
                    </span>
                    {/* Badge de Status em Cor Sólida */}
                    <div className="mt-1">
                      {isWaiting && (
                        <span className="px-2.5 py-1 bg-amber-500 text-slate-950 font-black text-xs rounded-lg uppercase tracking-wider inline-block text-center shadow-2xs animate-pulse">
                          Aguardando Aceite
                        </span>
                      )}
                      {isPreparing && (
                        <span className="px-2.5 py-1 bg-sky-700 text-white font-black text-xs rounded-lg uppercase tracking-wider inline-block text-center shadow-2xs">
                          Aceite · Preparando
                        </span>
                      )}
                      {isReady && (
                        <span className="px-2.5 py-1 bg-emerald-700 text-white font-black text-xs rounded-lg uppercase tracking-wider inline-block text-center shadow-2xs animate-pulse">
                          Pronto para Entrega
                        </span>
                      )}
                      {isDelivered && (
                        <span className="px-2.5 py-1 bg-slate-800 text-white font-bold text-xs rounded-lg uppercase tracking-wider inline-block text-center">
                          Entregue ({group.deliveredAt || 'Ok'})
                        </span>
                      )}
                      {isDenied && (
                        <span className="px-2.5 py-1 bg-rose-700 text-white font-bold text-xs rounded-lg uppercase tracking-wider inline-block text-center">
                          Cancelado (Esgotado)
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Lista de Produtos do Pedido */}
                <div className="space-y-2.5 py-0.5">
                  {group.items.map((item) => {
                    const itemDenied = item.status === 'Negado · Produto Acabou';
                    return (
                      <div key={item.id} className="space-y-1.5">
                        <div className="flex items-start justify-between gap-2.5">
                          <div className="flex items-start gap-2.5 min-w-0 flex-1">
                            <span className="px-3 py-1 bg-slate-950 text-white rounded-lg font-mono font-black text-base shrink-0">
                              {item.quantity}x
                            </span>
                            <div className="flex-1 min-w-0">
                              <span
                                className={`font-black text-base leading-snug block break-words ${
                                  itemDenied ? 'line-through text-slate-600' : 'text-slate-950'
                                }`}
                              >
                                {item.name}
                              </span>
                              <span className="text-xs text-slate-700 font-mono font-bold block mt-0.5">
                                Unit.: R$ {item.unitPrice.toFixed(2).replace('.', ',')}
                                {itemDenied ? ' · Negado (Esgotado)' : ''}
                              </span>
                            </div>
                          </div>
                          {isWaiting && onDenyOrder && group.items.length > 1 && !itemDenied && (
                            <button
                              type="button"
                              onClick={() =>
                                onDenyOrder(
                                  item.id,
                                  `O produto "${item.name}" acabou no quiosque.`
                                )
                              }
                              className="min-h-[44px] px-3 py-2 rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-950 border-2 border-rose-300 text-xs font-bold shrink-0 cursor-pointer"
                            >
                              Falta item
                            </button>
                          )}
                        </div>

                        {item.notes && item.notes.trim() ? (
                          <div className="p-2.5 bg-amber-100 border-2 border-amber-400 rounded-xl text-xs text-amber-950 font-bold flex items-start gap-2 shadow-2xs">
                            <Flame className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
                            <div className="min-w-0 flex-1">
                              <span className="font-black text-amber-950 block uppercase tracking-wider text-xs">
                                Observação ({item.name}):
                              </span>
                              <span className="text-slate-950 font-bold break-words">{item.notes.trim()}</span>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                {/* Botões de Ação Grandes (Pelo menos 48px de altura) */}
                <div className="pt-2 border-t-2 border-slate-200">
                  {isWaiting && (
                    <div className={group.items.length === 1 && onDenyOrder ? 'grid grid-cols-1 sm:grid-cols-2 gap-2.5' : ''}>
                      <button
                        type="button"
                        onClick={() => onAcceptOrder(ord.id)}
                        className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-emerald-700 hover:bg-emerald-600 text-white text-sm sm:text-base font-black flex items-center justify-center gap-2 shadow-xs active:scale-[0.98] transition-all cursor-pointer"
                      >
                        <CheckCircle2 className="w-5 h-5 stroke-[2.5]" />
                        <span>{group.items.length > 1 ? 'Aceitar Pedido' : 'Aceitar'}</span>
                      </button>

                      {onDenyOrder && group.items.length === 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            onDenyOrder(
                              ord.id,
                              `O produto "${ord.name}" acabou no quiosque.`
                            )
                          }
                          className="min-h-[48px] py-3 px-4 rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-950 border-2 border-rose-300 text-sm sm:text-base font-black flex items-center justify-center gap-2 active:scale-[0.98] transition-all cursor-pointer"
                        >
                          <XCircle className="w-5 h-5 text-rose-800 stroke-[2.5]" />
                          <span>Negar (Acabou)</span>
                        </button>
                      )}
                    </div>
                  )}

                  {isPreparing && (
                    <button
                      type="button"
                      onClick={() => onReadyOrder && onReadyOrder(ord.id)}
                      className="min-h-[48px] w-full py-3 px-4 rounded-xl bg-sky-700 hover:bg-sky-600 text-white text-sm sm:text-base font-black flex items-center justify-center gap-2 shadow-xs active:scale-[0.98] transition-all cursor-pointer"
                    >
                      <CheckCircle2 className="w-5 h-5 stroke-[2.5]" />
                      <span>Marcar como Pronto (Concluir Preparo)</span>
                    </button>
                  )}

                  {isReady && (
                    <div className="flex flex-col gap-2">
                      <div className="p-2.5 bg-emerald-100 border-2 border-emerald-400 rounded-xl text-xs sm:text-sm text-emerald-950 font-bold flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <CheckCircle2 className="w-4 h-4 text-emerald-800 shrink-0" />
                          <span>Pronto · Solicite o PIN de 4 dígitos ao cliente</span>
                        </div>
                        <span className="font-mono font-bold text-xs bg-emerald-200 text-emerald-950 px-2 py-0.5 rounded-lg uppercase tracking-wider shrink-0">
                          Na Mesa
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setDeliveringGroup(group)}
                        className="min-h-[48px] w-full py-3 px-4 rounded-xl bg-emerald-700 hover:bg-emerald-600 text-white text-sm sm:text-base font-black flex items-center justify-center gap-2 shadow-xs active:scale-[0.98] transition-all cursor-pointer"
                      >
                        <KeyRound className="w-5 h-5 stroke-[2.5]" />
                        <span>Confirmar Entrega (Digitar PIN)</span>
                      </button>
                    </div>
                  )}

                  {isDelivered && (
                    <div className="p-3 bg-emerald-100 border-2 border-emerald-400 rounded-xl text-xs sm:text-sm text-emerald-950 font-bold flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <CheckCircle2 className="w-5 h-5 text-emerald-800 shrink-0" />
                        <span>Confirmado pelo Cliente</span>
                      </div>
                      <span className="font-mono font-bold text-xs bg-emerald-200 text-emerald-950 px-2 py-0.5 rounded">
                        Entregue
                      </span>
                    </div>
                  )}

                  {isDenied && (
                    <div className="p-3 bg-rose-100 border-2 border-rose-400 rounded-xl text-xs sm:text-sm text-rose-950 font-bold flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <XCircle className="w-5 h-5 text-rose-800 shrink-0" />
                        <span>Cancelado · Produto Acabou</span>
                      </div>
                      <span className="text-xs text-rose-900 font-mono font-bold">Recusado</span>
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* 3. RODAPÉ COM PAGINAÇÃO ADAPTATIVA */}
      <div className="shrink-0 pt-2 border-t-2 border-slate-200 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="min-h-[44px] px-3.5 bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-950 text-sm font-bold rounded-xl flex items-center gap-1.5 transition-colors active:scale-95 cursor-pointer shadow-2xs"
        >
          <ArrowLeft className="w-4 h-4 text-slate-950" />
          <span>Painel</span>
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-white border-2 border-slate-300 flex items-center justify-center text-slate-950 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed hover:bg-slate-100 active:scale-90 transition-all cursor-pointer shadow-2xs"
            aria-label="Página anterior"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>

          <span className="text-sm font-black font-mono text-slate-950">
            {currentPage} / {totalPages}
          </span>

          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-white border-2 border-slate-300 flex items-center justify-center text-slate-950 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed hover:bg-slate-100 active:scale-90 transition-all cursor-pointer shadow-2xs"
            aria-label="Próxima página"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Modal de Confirmação de Entrega com PIN do Cliente */}
      {deliveringGroup && (
        <KioskDeliveryModal
          isOpen={!!deliveringGroup}
          onClose={() => setDeliveringGroup(null)}
          order={deliveringGroup.primaryOrder}
          groupOrders={deliveringGroup.activeItems}
          onConfirmDelivery={async (orderId, pin) => {
            const result = await onDeliverOrder(orderId, pin);
            if (result && typeof result === 'object' && result.success === false) {
              return result;
            }
            setDeliveringGroup(null);
            return { success: true };
          }}
        />
      )}
    </div>
  );
};

