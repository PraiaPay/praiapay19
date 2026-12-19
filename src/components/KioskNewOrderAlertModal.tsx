import React, { useEffect } from 'react';
import {
  Bell,
  CheckCircle2,
  XCircle,
  Clock,
  Volume2,
  Flame,
  CheckCheck,
  AlertTriangle,
  Umbrella,
} from 'lucide-react';
import { OrderItemEntry, MenuItem } from '../data/kiosksData';
import { playBeachAlertSound } from '../utils/audioAlert';
import { groupOrdersByOrderGroup } from '../utils/clientOrderSelectors';

interface KioskNewOrderAlertModalProps {
  orders: OrderItemEntry[];
  menu?: MenuItem[];
  onAcceptOrder: (orderId: string) => void;
  onDenyOrder: (orderId: string, reason?: string) => void;
  onAcceptAll?: () => void;
}

export const KioskNewOrderAlertModal: React.FC<KioskNewOrderAlertModalProps> = ({
  orders,
  menu,
  onAcceptOrder,
  onDenyOrder,
  onAcceptAll,
}) => {
  // Whenever the modal opens or a new order enters the queue, synthesize the beach alert sound & vibration
  useEffect(() => {
    if (orders.length > 0) {
      playBeachAlertSound();
    }
  }, [orders.length]);

  if (orders.length === 0) {
    return null;
  }

  // Sort orders by arrival time (FIFO: the earliest order placed appears 1st in the queue)
  const sortedOrders = [...orders].reverse();
  const orderGroups = groupOrdersByOrderGroup(sortedOrders);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/85 backdrop-blur-xs animate-fade-in">
      <div className="w-full max-w-lg bg-white rounded-3xl shadow-2xl border-4 border-amber-500 overflow-hidden text-slate-950 flex flex-col max-h-[92vh] animate-scale-up">
        {/* Header - Alerta de Pedidos Simultâneos em Ordem de Chegada */}
        <div className="bg-gradient-to-r from-amber-500 via-orange-500 to-amber-600 p-4 text-slate-950 flex items-center justify-between gap-2 shadow-md shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-slate-950 text-amber-400 flex items-center justify-center shadow-md animate-bounce shrink-0">
              <Bell className="w-5 h-5 stroke-[2.5]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs uppercase font-black tracking-wide bg-slate-950 text-amber-300 px-2.5 py-0.5 rounded-full">
                  Fila de Entrada por Ordem de Chegada
                </span>
                <span className="flex items-center gap-1 text-xs font-black text-slate-950">
                  <Volume2 className="w-3.5 h-3.5" />
                  Alerta Sonoro Ativo
                </span>
              </div>
              <h2 className="text-lg font-black tracking-tight leading-tight mt-0.5">
                {orderGroups.length === 1
                  ? '1 Pedido Aguardando Decisão'
                  : `${orderGroups.length} Pedidos Aguardando Decisão`}
              </h2>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="px-2.5 py-1 bg-slate-950 text-amber-300 font-mono font-bold text-xs rounded-xl shadow-xs">
              {orderGroups.length} na fila
            </span>
          </div>
        </div>

        {/* Informative Subheader */}
        <div className="px-4 py-2.5 bg-amber-50 border-b-2 border-amber-300 text-xs text-slate-950 flex flex-col sm:flex-row sm:items-center justify-between gap-2 shrink-0">
          <span className="font-bold text-xs leading-snug text-slate-950">
            Decida cada pedido (Aceitar ou Negar por falta de estoque). A lista permanecerá na tela até que todos sejam decididos.
          </span>
          {orderGroups.length > 1 && onAcceptAll && (
            <button
              type="button"
              onClick={onAcceptAll}
              className="min-h-[44px] px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs flex items-center justify-center gap-1.5 shrink-0 transition-colors shadow-xs active:scale-95"
            >
              <CheckCheck className="w-4 h-4" />
              <span>Aceitar Todos ({orderGroups.length})</span>
            </button>
          )}
        </div>

        {/* Lista de Pedidos em Ordem de Chegada (FIFO) */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3.5 no-scrollbar">
          {orderGroups.map((group, idx) => {
            const ord = group.primaryOrder;
            const umbrellaNum = group.umbrellaNumber;

            return (
              <div
                key={group.orderGroupId}
                className="p-4 rounded-2xl bg-white border-2 border-slate-300 hover:border-amber-500 shadow-sm space-y-3 transition-all"
              >
                {/* Header do Card do Pedido com Número do Guarda-Sol & Posição na Fila */}
                <div className="flex items-start justify-between gap-2 border-b-2 border-slate-200 pb-2.5">
                  <div className="flex items-start gap-2 min-w-0">
                    <span className="w-8 h-8 rounded-xl bg-slate-900 text-amber-400 text-sm font-mono font-black flex items-center justify-center shrink-0 shadow-xs">
                      {idx + 1}º
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-mono font-black text-sm text-sky-900 bg-sky-100 px-2.5 py-0.5 rounded-lg border-2 border-sky-400 flex items-center gap-1">
                          <Umbrella className="w-3.5 h-3.5 text-sky-700" />
                          <span>Guarda-Sol #{umbrellaNum || '14'}</span>
                        </span>
                        <span className="text-sm font-bold text-slate-900 break-words">
                          Pedido #{group.orderGroupId.slice(-6)}
                        </span>
                      </div>
                      <span className="text-xs font-bold text-slate-700 block mt-0.5">
                        {idx === 0 ? '1º a chegar (mais antigo)' : `${idx + 1}º a chegar na fila`} ·{' '}
                        {group.items.length} {group.items.length === 1 ? 'produto' : 'produtos'}
                      </span>
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <span className="text-base font-mono font-black text-slate-950 block">
                      R$ {group.totalPrice.toFixed(2).replace('.', ',')}
                    </span>
                    <span className="text-xs font-bold text-slate-700 flex items-center gap-1 justify-end">
                      <Clock className="w-3.5 h-3.5" />
                      {group.timestamp || 'Agora'}
                    </span>
                  </div>
                </div>

                {/* Itens Solicitados e Observações */}
                <div className="space-y-2.5 text-sm">
                  {group.items.map((item) => {
                    const menuItem = menu?.find(
                      (m) => m.id === item.menuItemId || m.name.toLowerCase() === item.name.toLowerCase()
                    );
                    const isDepleted = menuItem && menuItem.inStock === false;

                    return (
                      <div key={item.id} className="space-y-1.5">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0 flex-wrap">
                            <span className="px-2 py-0.5 bg-slate-900 text-white rounded-md font-mono font-bold text-xs shrink-0">
                              {item.quantity}x
                            </span>
                            <span className="font-black text-slate-950 text-sm break-words">{item.name}</span>
                            <span className="text-xs text-slate-700 font-mono font-bold shrink-0">
                              (un. R$ {item.unitPrice.toFixed(2).replace('.', ',')})
                            </span>
                          </div>
                          {group.items.length > 1 && (
                            <button
                              type="button"
                              onClick={() =>
                                onDenyOrder(
                                  item.id,
                                  `O produto "${item.name}" acabou no estoque do quiosque.`
                                )
                              }
                              className="min-h-[44px] px-3 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-800 border-2 border-rose-400 text-xs font-black shrink-0 cursor-pointer"
                            >
                              Negar item
                            </button>
                          )}
                        </div>

                        {item.notes && item.notes.trim() ? (
                          <div className="p-2.5 bg-amber-100 rounded-xl border-2 border-amber-400 text-xs text-amber-950 font-bold flex items-start gap-1.5">
                            <Flame className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
                            <div>
                              <span className="font-black text-amber-950 block uppercase tracking-wide text-xs">
                                Observação ({item.name}):
                              </span>
                              <span className="text-slate-950 font-bold break-words">{item.notes.trim()}</span>
                            </div>
                          </div>
                        ) : null}

                        {isDepleted && (
                          <div className="p-2.5 bg-rose-50 border-2 border-rose-400 rounded-xl flex items-center gap-1.5 text-xs text-rose-950 font-bold animate-pulse">
                            <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0" />
                            <span>Estoque de &quot;{item.name}&quot; esgotado! Negue para alertar o cliente sem cobrança.</span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* BOTÕES DE AÇÃO: ACEITAR PEDIDO OU NEGAR (PRODUTO ACABOU) */}
                <div className={`${group.items.length === 1 ? 'grid grid-cols-1 sm:grid-cols-2 gap-2' : ''} pt-2 border-t-2 border-slate-200`}>
                  <button
                    type="button"
                    onClick={() => onAcceptOrder(ord.id)}
                    className="w-full min-h-[48px] py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.98] text-white text-sm font-black flex items-center justify-center gap-1.5 shadow-md transition-all cursor-pointer"
                  >
                    <CheckCircle2 className="w-4 h-4 stroke-[2.5]" />
                    <span>Aceitar Pedido</span>
                  </button>

                  {group.items.length === 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        onDenyOrder(
                          ord.id,
                          `O produto "${ord.name}" acabou no estoque do quiosque.`
                        )
                      }
                      className="min-h-[48px] py-2.5 px-3 rounded-xl bg-rose-50 hover:bg-rose-100 active:scale-[0.98] text-rose-800 hover:text-rose-950 border-2 border-rose-400 text-sm font-black flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                      title="Informa imediatamente ao cliente com alerta sonoro e visual que o produto acabou"
                    >
                      <XCircle className="w-4 h-4 text-rose-700 stroke-[2.5]" />
                      <span>Negar (Produto Acabou)</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Rodapé Informativo: Fica exibido até todos serem aceitos ou negados */}
        <div className="p-3 bg-slate-100 border-t-2 border-slate-300 flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-xs text-slate-900 shrink-0">
          <div className="flex items-center gap-1.5 font-bold">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            <span>{orderGroups.length} pedido(s) pendente(s) de decisão</span>
          </div>
          <span className="text-xs font-semibold text-slate-700">
            A lista fecha automaticamente quando todos forem decididos
          </span>
        </div>
      </div>
    </div>
  );
};
