import React from 'react';
import {
  Umbrella,
  UtensilsCrossed,
  Receipt,
  DollarSign,
  Settings,
  Bell,
  BellRing,
  CheckCircle2,
  AlertTriangle,
  Store,
  ChevronRight,
  TrendingUp,
  Users,
  KeyRound,
  QrCode,
} from 'lucide-react';
import { KioskProfile } from '../../data/kiosksData';

interface KioskDashboardScreenProps {
  activeKiosk: KioskProfile;
  onNavigate: (screen: string) => void;
  onSelectUmbrella: (umbrellaNumber: number) => void;
  onOpenAccessModal?: () => void;
  operatorName?: string | null;
  pendingAttendantCallsCount?: number;
  inProgressAttendantCallsCount?: number;
}

export const KioskDashboardScreen: React.FC<KioskDashboardScreenProps> = ({
  activeKiosk,
  onNavigate,
  onSelectUmbrella,
  onOpenAccessModal,
  operatorName,
  pendingAttendantCallsCount,
  inProgressAttendantCallsCount,
}) => {
  // Operational Metrics
  const totalUmbrellas = activeKiosk.totalUmbrellas || 40;
  const umbrellasList = Array.isArray(activeKiosk?.umbrellas) ? activeKiosk.umbrellas : [];
  const occupiedUmbrellas = umbrellasList.filter((u) => u.status !== 'Livre');
  const occupiedCount =
    umbrellasList.length > 0 ? occupiedUmbrellas.length : (activeKiosk.occupiedUmbrellas ?? 0);

  const activeOrders = (activeKiosk?.orders ?? []).filter(
    (o) => o.status !== 'Entregue no Guarda-Sol' && o.status !== 'Negado · Produto Acabou'
  );
  const waitingOrdersCount = (activeKiosk?.orders ?? []).filter((o) => o.status === 'Aguardando Aceite').length;
  const preparingOrdersCount = (activeKiosk?.orders ?? []).filter((o) => o.status === 'Aceite · Preparando').length;

  const closingRequests = (activeKiosk?.umbrellas ?? []).filter(
    (u) => u.billClosing?.status === 'solicitado' || u.billClosing?.status === 'aceito_em_deslocamento'
  );
  const pendingClosingCount = closingRequests.filter((u) => u.billClosing?.status === 'solicitado').length;

  // Real-time Subtotal Consumed on Active Tables
  const totalConsumedOpenBills = (activeKiosk?.orders ?? [])
    .filter((o) => o.status !== 'Negado · Produto Acabou')
    .reduce((sum, o) => sum + o.unitPrice * o.quantity, 0);

  const dailyClosing = activeKiosk.dailyClosing || {
    daySalesSubtotal: 0,
    commissionPercentage: activeKiosk.commissionPercentage || 2.0,
    commissionDue: 0,
    status: 'aberto' as const,
  };
  const isClosedDay =
    dailyClosing.status === 'fechado' || dailyClosing.status === 'comissao_transferida';

  return (
    <div className="w-full h-full flex flex-col justify-between gap-2.5 p-3 sm:p-4 bg-slate-100 text-slate-900 overflow-y-auto overflow-x-hidden no-scrollbar select-none">
      {/* 1. TOPO: Identificação do Quiosque & Barra de Navegação/Ações */}
      <div className="shrink-0 space-y-2.5" data-testid="kiosk-top-nav">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="w-9 h-9 rounded-xl bg-amber-500 text-slate-950 flex items-center justify-center font-bold shadow-xs shrink-0">
              <Store className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1">
              <h1 className="text-sm sm:text-base font-black text-slate-950 leading-tight break-words">
                {activeKiosk.name}
              </h1>
              <p className="text-xs font-semibold text-slate-700 break-words">
                {activeKiosk.beach} · {activeKiosk.city}
              </p>
            </div>
          </div>

          <span
            data-testid="kiosk-status-badge"
            className={`text-xs font-bold px-2.5 py-1 rounded-full flex items-center gap-1.5 shrink-0 whitespace-nowrap border ${
              isClosedDay
                ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                : 'bg-amber-100 text-amber-950 border-amber-300'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                isClosedDay ? 'bg-emerald-700' : 'bg-amber-700 animate-pulse'
              }`}
            />
            <span>{isClosedDay ? 'Fechado' : 'Aberto'}</span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 w-full">
          {onOpenAccessModal && (
            <button
              type="button"
              data-testid="kiosk-acesso-btn"
              onClick={onOpenAccessModal}
              className="min-h-[44px] text-xs font-black px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-sky-200 border-2 border-slate-700 flex items-center justify-center gap-1.5 shadow-xs cursor-pointer active:scale-95 transition-all whitespace-nowrap shrink-0"
              title="Autenticação do Proprietário ou Troca de Operador por PIN"
            >
              <KeyRound className="w-3.5 h-3.5 shrink-0" />
              <span>{operatorName ? operatorName.split(' ')[0] : 'Acesso'}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="kiosk-equipe-btn"
            onClick={() => onNavigate('staff_management')}
            className="min-h-[44px] text-xs font-black px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border-2 border-slate-700 flex items-center justify-center gap-1.5 shadow-xs cursor-pointer active:scale-95 transition-all whitespace-nowrap shrink-0"
            title="Gestão de Atendentes e Guarda-Sóis"
          >
            <Users className="w-3.5 h-3.5 shrink-0" />
            <span>Equipe</span>
          </button>
        </div>

        {/* Banner de Alerta Crítico se houver fechamentos chamando na areia */}
        {pendingClosingCount > 0 && (
          <button
            type="button"
            onClick={() => onNavigate('fechamentos')}
            className="w-full min-h-[48px] p-2.5 bg-amber-500 hover:bg-amber-400 border-2 border-amber-700 rounded-xl text-slate-950 flex items-center justify-between gap-2 text-xs font-bold shadow-xs animate-pulse cursor-pointer"
          >
            <div className="flex items-center gap-1.5">
              <Bell className="w-4 h-4 text-slate-950 stroke-[2.5] shrink-0" />
              <span>{pendingClosingCount} cliente(s) pediram a conta na areia!</span>
            </div>
            <span className="text-xs uppercase font-black tracking-wider bg-slate-950 text-amber-300 px-2.5 py-1 rounded-md shrink-0">
              Atender Agora →
            </span>
          </button>
        )}
      </div>

      {/* ACESSO DIRETO: MÓDULO DE ATENDIMENTO */}
      {(() => {
        const pendingCallsCount =
          pendingAttendantCallsCount ?? activeKiosk.pendingAttendantCalls?.length ?? 0;
        const inProgressCallsCount =
          inProgressAttendantCallsCount ?? activeKiosk.inProgressAttendantCalls?.length ?? 0;
        const hasPending = pendingCallsCount > 0;
        const hasInProgress = inProgressCallsCount > 0;
        return (
          <button
            type="button"
            data-testid="kiosk-atendimento-btn"
            onClick={() => onNavigate('atendimento')}
            className={`w-full min-h-[54px] p-3 rounded-2xl border-2 text-left flex items-center justify-between gap-2 shadow-2xs transition-all active:scale-[0.99] cursor-pointer shrink-0 ${
              hasPending
                ? 'bg-sky-50 border-sky-600 hover:bg-sky-100'
                : hasInProgress
                  ? 'bg-emerald-50 border-emerald-500 hover:bg-emerald-100'
                  : 'bg-white border-slate-300 hover:border-sky-500 hover:bg-sky-50'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  hasPending
                    ? 'bg-sky-700 text-white'
                    : hasInProgress
                      ? 'bg-emerald-700 text-white'
                      : 'bg-sky-100 text-sky-900'
                }`}
              >
                <BellRing className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <span className="text-sm font-black text-slate-950 block leading-tight">
                  Atendimento
                </span>
                <span className="text-xs font-mono tabular-nums font-bold text-slate-800 block break-words">
                  {pendingCallsCount} pendente{pendingCallsCount === 1 ? '' : 's'} ·{' '}
                  {inProgressCallsCount} em atendimento
                </span>
              </div>
            </div>
            <ChevronRight className="w-5 h-5 text-slate-700 shrink-0" />
          </button>
        );
      })()}

      {/* 2. CENTRO: GRID 2x2 DE CARDS OPERACIONAIS DE ALTO IMPACTO */}
      <div className="grid grid-cols-2 gap-2.5 my-auto shrink-0">
        {/* CARD 1: Comandas nos Guarda-Sóis */}
        <button
          type="button"
          onClick={() => onNavigate('comandas')}
          className="p-3 bg-white hover:bg-sky-50 rounded-2xl border-2 border-slate-300 hover:border-sky-500 text-left flex flex-col justify-between shadow-2xs transition-all active:scale-[0.98] cursor-pointer group"
        >
          <div className="flex items-center justify-between">
            <div className="w-9 h-9 rounded-xl bg-sky-100 text-sky-900 flex items-center justify-center font-bold">
              <Umbrella className="w-5 h-5" />
            </div>
            <ChevronRight className="w-5 h-5 text-slate-700 group-hover:text-sky-800 transition-colors" />
          </div>

          <div className="mt-2">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-700 block">
              Comandas
            </span>
            <div className="text-xl font-black font-mono text-slate-950">
              {occupiedCount}{' '}
              <span className="text-xs font-bold text-slate-700">/ {totalUmbrellas}</span>
            </div>
            <span className="text-xs font-bold text-sky-900 block break-words mt-0.5">
              R$ {totalConsumedOpenBills.toFixed(2).replace('.', ',')} consumidos
            </span>
          </div>
        </button>

        {/* CARD 2: Pedidos & Cozinha */}
        <button
          type="button"
          onClick={() => onNavigate('pedidos')}
          className={`p-3 rounded-2xl border-2 text-left flex flex-col justify-between shadow-2xs transition-all active:scale-[0.98] cursor-pointer group ${
            waitingOrdersCount > 0
              ? 'border-amber-500 bg-amber-50'
              : 'bg-white border-slate-300 hover:border-orange-500 hover:bg-orange-50'
          }`}
        >
          <div className="flex items-center justify-between">
            <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-900 flex items-center justify-center font-bold">
              <UtensilsCrossed className="w-5 h-5" />
            </div>
            {waitingOrdersCount > 0 ? (
              <span className="w-3 h-3 rounded-full bg-amber-600 animate-ping" />
            ) : (
              <ChevronRight className="w-5 h-5 text-slate-700 group-hover:text-orange-800 transition-colors" />
            )}
          </div>

          <div className="mt-2">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-700 block">
              Cozinha
            </span>
            <div className="text-xl font-black font-mono text-slate-950">
              {waitingOrdersCount > 0 ? (
                <span className="text-amber-800">{waitingOrdersCount} na fila</span>
              ) : (
                <span>{preparingOrdersCount} ativos</span>
              )}
            </div>
            <span className="text-xs font-bold text-slate-700 block break-words mt-0.5">
              {waitingOrdersCount > 0
                ? 'Decisão de aceite pendente'
                : `${activeOrders.length} pedidos em andamento`}
            </span>
          </div>
        </button>

        {/* CARD 3: Fechamento na Areia (Maquininha) */}
        <button
          type="button"
          onClick={() => onNavigate('fechamentos')}
          className={`p-3 rounded-2xl border-2 text-left flex flex-col justify-between shadow-2xs transition-all active:scale-[0.98] cursor-pointer group ${
            closingRequests.length > 0
              ? 'border-orange-500 bg-orange-50'
              : 'bg-white border-slate-300 hover:border-emerald-500 hover:bg-emerald-50'
          }`}
        >
          <div className="flex items-center justify-between">
            <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-900 flex items-center justify-center font-bold">
              <Receipt className="w-5 h-5" />
            </div>
            <ChevronRight className="w-5 h-5 text-slate-700 group-hover:text-emerald-800 transition-colors" />
          </div>

          <div className="mt-2">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-700 block">
              Fechamentos
            </span>
            <div className="text-xl font-black font-mono text-slate-950">
              {closingRequests.length}{' '}
              <span className="text-xs font-bold text-slate-700">solicitações</span>
            </div>
            <span className="text-xs font-bold text-emerald-900 block break-words mt-0.5">
              Cobrança com Maquininha
            </span>
          </div>
        </button>

        {/* CARD 4: Caixa & Repasse da Comissão (2%) */}
        <button
          type="button"
          onClick={() => onNavigate('fechamento_diario')}
          className="p-3 bg-white hover:bg-indigo-50 rounded-2xl border-2 border-slate-300 hover:border-indigo-500 text-left flex flex-col justify-between shadow-2xs transition-all active:scale-[0.98] cursor-pointer group"
        >
          <div className="flex items-center justify-between">
            <div className="w-9 h-9 rounded-xl bg-indigo-100 text-indigo-900 flex items-center justify-center font-bold">
              <DollarSign className="w-5 h-5" />
            </div>
            <ChevronRight className="w-5 h-5 text-slate-700 group-hover:text-indigo-800 transition-colors" />
          </div>

          <div className="mt-2">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-700 block">
              Comissão App
            </span>
            <div className="text-xl font-black font-mono text-slate-950">
              R$ {dailyClosing.commissionDue.toFixed(2).replace('.', ',')}
            </div>
            <span className="text-xs font-bold text-indigo-900 block break-words mt-0.5">
              2% s/ R$ {dailyClosing.daySalesSubtotal.toFixed(2).replace('.', ',')}
            </span>
          </div>
        </button>
      </div>

      {/* 3. RODAPÉ: AÇÕES PRINCIPAIS & CONFIGURAÇÕES */}
      <div className="shrink-0 pt-2 border-t-2 border-slate-200 space-y-2">
        {/* Botão Visível e Direto: Gerenciar Cardápio */}
        <button
          type="button"
          onClick={() => onNavigate('gerenciar_cardapio')}
          className="w-full min-h-[48px] py-2.5 px-3.5 bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-2xl text-sm font-black flex items-center justify-between shadow-sm active:scale-[0.98] cursor-pointer transition-all border-2 border-amber-700"
          title="Montar e gerenciar o cardápio do quiosque, cadastrar pratos e fotos"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-amber-600/30 flex items-center justify-center text-slate-950 shrink-0">
              <UtensilsCrossed className="w-4 h-4 stroke-[2.5]" />
            </div>
            <div className="text-left min-w-0">
              <span className="block text-sm font-black">Gerenciar Cardápio</span>
              <span className="block text-xs font-bold text-slate-900 break-words">
                {activeKiosk.menu.length === 0
                  ? 'Cardápio vazio · Toque para adicionar produtos'
                  : `${activeKiosk.menu.length} ${activeKiosk.menu.length === 1 ? 'produto' : 'produtos'} · Fotos, preços e estoque`}
              </span>
            </div>
          </div>
          <ChevronRight className="w-5 h-5 text-slate-950 shrink-0" />
        </button>

        <div className="grid grid-cols-2 gap-2">
          {/* Botão de Ir para Comandas Rápidas */}
          <button
            type="button"
            onClick={() => onNavigate('comandas')}
            className="min-h-[44px] py-2 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-sm font-bold flex items-center justify-center gap-1.5 shadow-sm active:scale-[0.98] cursor-pointer transition-colors"
          >
            <Umbrella className="w-4 h-4 text-sky-300 shrink-0" />
            <span>Ver Comandas</span>
          </button>

          {/* Atalho Direto: QR Codes dos Guarda-Sóis */}
          <button
            type="button"
            data-testid="kiosk-qr-codes-btn"
            onClick={() => onNavigate('qr_codes')}
            className="min-h-[44px] py-2 px-3 bg-sky-100 hover:bg-sky-200 border-2 border-sky-400 text-slate-950 rounded-xl text-sm font-black flex items-center justify-center gap-1.5 shadow-2xs active:scale-[0.98] cursor-pointer transition-colors"
            title="Gerenciar, visualizar, baixar e imprimir os QR Codes dos guarda-sóis"
          >
            <QrCode className="w-4 h-4 text-sky-900 shrink-0" />
            <span>QR Codes</span>
          </button>
        </div>

        {/* Botão de Configurações */}
        <button
          type="button"
          data-testid="kiosk-configuracoes-btn"
          onClick={() => onNavigate('configuracoes')}
          className="w-full min-h-[44px] py-2 px-3 bg-white hover:bg-slate-100 border-2 border-slate-300 text-slate-900 rounded-xl text-sm font-bold flex items-center justify-center gap-1.5 shadow-2xs active:scale-[0.98] cursor-pointer transition-colors"
        >
          <Settings className="w-4 h-4 text-slate-700" />
          <span>Configurações</span>
        </button>
      </div>
    </div>
  );
};
