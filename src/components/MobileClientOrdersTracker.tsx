import React from 'react';
import {
  Clock,
  CheckCircle2,
  KeyRound,
  ChefHat,
  Footprints,
  Utensils,
  QrCode,
} from 'lucide-react';
import { KioskProfile, OrderItemEntry, UmbrellaSession } from '../data/kiosksData';
import { formatOrderTime } from '../utils/brazilTime';
import { getClientInProgressOrders, getDisplayableComandaPin, groupOrdersByOrderGroup } from '../utils/clientOrderSelectors';

interface MobileClientOrdersTrackerProps {
  kiosk: KioskProfile;
  activeUmbrella: UmbrellaSession;
  onNavigateToMenu?: () => void;
  onNavigateToCheckIn?: () => void;
}

const ORDER_FLOW_STEPS: ReadonlyArray<{
  key: 'waiting' | 'preparing' | 'ready' | 'delivered';
  label: string;
}> = [
  { key: 'waiting', label: 'Aguardando Aceite' },
  { key: 'preparing', label: 'Aceite · Preparando' },
  { key: 'ready', label: 'Pronto para entrega' },
  { key: 'delivered', label: 'Entregue no Guarda-Sol' },
];

function getStepIndex(status: OrderItemEntry['status']): number {
  if (status === 'Aguardando Aceite') return 0;
  if (status === 'Aceite · Preparando') return 1;
  if (status === 'Pronto para entrega' || status === 'Pronto para Entrega') return 2;
  if (status === 'Entregue no Guarda-Sol') return 3;
  return 0;
}

export const MobileClientOrdersTracker: React.FC<MobileClientOrdersTrackerProps> = ({
  kiosk,
  activeUmbrella,
  onNavigateToMenu,
  onNavigateToCheckIn,
}) => {
  const isComandaOpen = activeUmbrella.status !== 'Livre';
  const inProgressOrders = getClientInProgressOrders(kiosk.orders, activeUmbrella);
  const orderGroups = groupOrdersByOrderGroup(inProgressOrders);
  const comandaPin = getDisplayableComandaPin(kiosk.orders, activeUmbrella);

  return (
    <div className="space-y-4 pb-6 animate-fade-in">
      {/* Cabeçalho da Aba Pedidos */}
      <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-xs flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-sky-50 text-[#0284C7] flex items-center justify-center shrink-0">
            <Clock className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-black text-slate-950 truncate">
              Pedidos em Andamento
            </h2>
            <p className="text-xs font-semibold text-slate-700 break-words">
              {isComandaOpen
                ? `Guarda-Sol #${activeUmbrella.umbrellaNumber} · Atualização automática`
                : 'Acompanhe seus pedidos após abrir a comanda'}
            </p>
          </div>
        </div>
        <span className="text-xs font-mono tabular-nums font-black px-2.5 py-1 rounded-xl bg-sky-100 text-[#0369A1] border border-sky-200 shrink-0">
          {orderGroups.length} {orderGroups.length === 1 ? 'ativo' : 'ativos'}
        </span>
      </div>

      {/* PIN exclusivo da Comanda (liberado somente após o primeiro pedido confirmado) */}
      {isComandaOpen && comandaPin && (
        <div
          data-testid="orders-comanda-pin-card"
          className="p-3.5 rounded-2xl bg-sky-50 border-2 border-sky-300 flex items-center justify-between gap-3 shadow-xs"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#0284C7] text-white flex items-center justify-center shrink-0">
              <KeyRound className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <span className="text-xs font-black text-sky-950 block leading-tight">
                PIN da Comanda (GS #{activeUmbrella.umbrellaNumber})
              </span>
              <span className="text-xs font-medium text-sky-900 leading-tight block">
                Gerado aleatoriamente para esta comanda (diferente do PIN de entrega de cada pedido)
              </span>
            </div>
          </div>
          <span
            data-testid="orders-comanda-pin-value"
            className="px-3 py-1.5 bg-white text-sky-950 font-mono tabular-nums font-black text-base tracking-widest rounded-xl border-2 border-sky-400 shrink-0"
          >
            {comandaPin}
          </span>
        </div>
      )}

      {!isComandaOpen && onNavigateToCheckIn && (
        <div className="bg-amber-50 border-2 border-amber-300 rounded-2xl p-4 text-amber-950 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <QrCode className="w-4 h-4 text-amber-700 shrink-0" />
            <div className="text-xs min-w-0">
              <span className="font-black block">Comanda não aberta</span>
              <p className="text-xs font-medium text-amber-900">
                Faça o check-in no guarda-sol para realizar e acompanhar pedidos.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onNavigateToCheckIn}
            className="min-h-[44px] px-3.5 py-2 bg-[#0284C7] text-white rounded-xl text-xs font-bold shrink-0 hover:bg-[#0369A1] transition-colors whitespace-nowrap cursor-pointer"
          >
            Abrir Comanda
          </button>
        </div>
      )}

      {orderGroups.length === 0 ? (
        <div className="bg-white rounded-3xl p-8 border-2 border-slate-200 shadow-xs text-center flex flex-col items-center justify-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-slate-100 text-slate-700 flex items-center justify-center">
            <Clock className="w-6 h-6 stroke-[1.75]" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-black text-slate-950">
              Nenhum pedido em andamento.
            </p>
            <p className="text-xs font-medium text-slate-700 max-w-xs mx-auto leading-relaxed">
              Quando você enviar um pedido pelo Cardápio, acompanhe aqui o aceite, o preparo e a entrega até a confirmação pelo PIN.
            </p>
          </div>
          {isComandaOpen && onNavigateToMenu && (
            <button
              type="button"
              onClick={onNavigateToMenu}
              className="mt-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white text-xs font-bold flex items-center gap-2 shadow-xs active:scale-[0.98] transition-all"
            >
              <Utensils className="w-4 h-4" />
              <span>Ir para o Cardápio</span>
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {orderGroups.map((group) => {
            const isWaiting = group.status === 'Aguardando Aceite';
            const isPreparing = group.status === 'Aceite · Preparando';
            const isReady =
              group.status === 'Pronto para entrega' ||
              group.status === 'Pronto para Entrega';
            const currentStepIdx = getStepIndex(group.status);

            return (
              <div
                key={group.orderGroupId}
                className="bg-white rounded-2xl p-4 border border-slate-200 shadow-xs space-y-3"
              >
                {/* Cabeçalho do Pedido Completo: número do pedido, horário e total */}
                <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-mono font-black px-2 py-0.5 rounded-lg bg-slate-100 text-slate-900 border border-slate-300">
                        Pedido #{group.orderGroupId.slice(-6)}
                      </span>
                      <span className="text-xs font-semibold text-slate-700">
                        {group.activeItems.length}{' '}
                        {group.activeItems.length === 1 ? 'produto' : 'produtos'} ·{' '}
                        {formatOrderTime(group.createdAt, group.timestamp)}
                      </span>
                    </div>
                  </div>
                  <span className="font-mono tabular-nums font-black text-base text-slate-950 shrink-0">
                    R$ {group.totalPrice.toFixed(2).replace('.', ',')}
                  </span>
                </div>

                {/* Itens pertencentes a este pedido */}
                <div className="space-y-2">
                  {group.items.map((ord) => (
                    <div key={ord.id} className="flex items-start justify-between gap-2 text-sm">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline gap-1.5">
                          <span className="font-black font-mono tabular-nums text-[#0369A1]">
                            {ord.quantity}x
                          </span>
                          <span className="font-bold text-slate-950 break-words">
                            {ord.name}
                          </span>
                        </div>
                        {ord.notes && ord.notes.trim() ? (
                          <p className="text-xs text-amber-950 bg-amber-100 rounded-lg px-2 py-1 mt-1 border border-amber-300 inline-block font-semibold">
                            Obs: {ord.notes.trim()}
                          </p>
                        ) : null}
                      </div>
                      <span className="font-mono tabular-nums text-xs font-bold text-slate-800 shrink-0 pt-0.5">
                        R$ {(ord.unitPrice * ord.quantity).toFixed(2).replace('.', ',')}
                      </span>
                    </div>
                  ))}
                </div>

                {/* Status atual destacado */}
                {isWaiting && (
                  <div className="p-3 rounded-xl bg-amber-50 border-2 border-amber-300 flex items-center justify-between gap-2 text-xs text-amber-950">
                    <div className="flex items-center gap-2 font-black min-w-0">
                      <Clock className="w-4 h-4 text-amber-700 shrink-0" />
                      <span>Aguardando Aceite</span>
                    </div>
                    <span className="text-xs font-bold text-amber-900 shrink-0">
                      Fila do quiosque
                    </span>
                  </div>
                )}

                {isPreparing && (
                  <div className="p-3 rounded-xl bg-sky-50 border-2 border-sky-300 text-xs text-sky-950 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-black text-sky-950">
                        <ChefHat className="w-4 h-4 text-sky-700 shrink-0" />
                        <span>Aceite · Preparando</span>
                      </div>
                      <span className="text-xs font-mono tabular-nums font-black text-sky-900 shrink-0">
                        ~{group.estimatedMinutes} min
                      </span>
                    </div>
                    <p className="text-xs font-medium text-sky-900 leading-snug">
                      A cozinha confirmou seu pedido{group.acceptedAt ? ` às ${group.acceptedAt}` : ''} e já está preparando.
                    </p>
                  </div>
                )}

                {isReady && (
                  <div className="p-3 rounded-xl bg-emerald-50 border-2 border-emerald-400 text-xs text-emerald-950 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-black text-emerald-950">
                        <Footprints className="w-4 h-4 text-emerald-700 shrink-0" />
                        <span>Pronto para entrega</span>
                      </div>
                      <span className="text-xs font-black text-emerald-900 shrink-0">
                        A caminho
                      </span>
                    </div>
                    <p className="text-xs font-medium text-emerald-950 leading-snug">
                      Quando o garçom chegar ao seu guarda-sol, <strong>informe seu PIN de 4 dígitos verbalmente</strong> para validar a entrega completa deste pedido.
                    </p>
                  </div>
                )}

                {/* Linha de progresso dos 4 estágios do pedido */}
                <div className="pt-1 space-y-1.5">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {ORDER_FLOW_STEPS.map((step, idx) => {
                      const isDone = idx < currentStepIdx;
                      const isCurrent = idx === currentStepIdx;
                      return (
                        <div key={step.key} className="space-y-1">
                          <div
                            className={`h-2 rounded-full transition-colors ${
                              isCurrent
                                ? isReady
                                  ? 'bg-emerald-600'
                                  : isPreparing
                                  ? 'bg-sky-600'
                                  : 'bg-amber-500'
                                : isDone
                                ? 'bg-emerald-600'
                                : 'bg-slate-300'
                            }`}
                          />
                          <span
                            className={`block text-xs leading-tight break-words ${
                              isCurrent
                                ? 'font-black text-slate-950'
                                : isDone
                                ? 'font-bold text-emerald-800'
                                : 'font-semibold text-slate-700'
                            }`}
                          >
                            {idx + 1}. {step.label}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* PIN único de Entrega de 4 dígitos do pedido para confirmação presencial */}
                {group.deliveryPin && (
                  <div className="p-3 rounded-xl bg-amber-50 border-2 border-amber-400 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-9 h-9 rounded-xl bg-amber-500 text-slate-950 flex items-center justify-center shrink-0">
                        <KeyRound className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <span className="text-xs font-black text-amber-950 block leading-tight">
                          PIN de Entrega do Pedido:
                        </span>
                        <span className="text-xs font-medium text-amber-950 leading-tight block">
                          Informe verbalmente ao garçom no ato da entrega
                        </span>
                      </div>
                    </div>
                    <span className="px-3 py-1.5 bg-amber-200 text-amber-950 font-mono tabular-nums font-black text-base tracking-widest rounded-xl border-2 border-amber-400 shrink-0">
                      {group.deliveryPin}
                    </span>
                  </div>
                )}

                {/* Lembrete objetivo do próximo passo (4. Entregue no Guarda-Sol) */}
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-700 pt-0.5">
                  <CheckCircle2 className="w-4 h-4 text-slate-700 shrink-0" />
                  <span>
                    Após confirmar com o PIN de 4 dígitos, todos os itens deste pedido entram na aba Comanda.
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
