import React, { useState, useEffect, useRef } from 'react';
import {
  ArrowLeft,
  Receipt,
  Footprints,
  UserCheck,
  CheckCircle2,
  AlertTriangle,
  ChevronRight,
  ChevronLeft,
  CreditCard,
  Clock,
  DollarSign,
} from 'lucide-react';
import { KioskProfile, UmbrellaSession } from '../../data/kiosksData';
import {
  CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE,
  formatOpenOrdersClosingErrorMessage,
  isOpenOrderStatus,
  isValidClientBillClosingUi,
} from '../../server/utils/financialMath';
import { getSessionScopedOrders } from '../../utils/clientOrderSelectors';

interface KioskFechamentosScreenProps {
  activeKiosk: KioskProfile;
  onBack: () => void;
  onAcceptClosing: (umbrellaNumber: number, attendantId: string) => void;
  onStartConferencia: (umbrellaNumber: number) => void;
  onConfirmZeroConsumptionClosing?: (umbrellaNumber: number, attendantId: string) => void;
}

export const KioskFechamentosScreen: React.FC<KioskFechamentosScreenProps> = ({
  activeKiosk,
  onBack,
  onAcceptClosing,
  onStartConferencia,
  onConfirmZeroConsumptionClosing,
}) => {
  const umbrellas = activeKiosk?.umbrellas ?? [];
  const closingUmbrellas = umbrellas.filter(
    (u) => u.billClosing?.status === 'solicitado' || u.billClosing?.status === 'aceito_em_deslocamento'
  );

  const attendants = activeKiosk.attendants || [];
  const availableAttendants = attendants.filter((a) => a.isAvailable);
  const [selectedAttendantByUmbrella, setSelectedAttendantByUmbrella] = useState<Record<number, string>>({});

  const [page, setPage] = useState(1);

  // Ref e cálculo dinâmico para distribuir os cartões de fechamento na área central
  const listContainerRef = useRef<HTMLDivElement>(null);
  const [itemsPerPage, setItemsPerPage] = useState(2);

  useEffect(() => {
    const updateItemsPerPage = () => {
      if (!listContainerRef.current) return;
      const height = listContainerRef.current.clientHeight;

      // Estimativa da altura confortável de um cartão de fechamento (~210px com espaçamentos)
      const estimatedRowHeight = 210;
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

  const totalPages = Math.max(1, Math.ceil(closingUmbrellas.length / itemsPerPage));
  const currentPage = Math.min(page, totalPages);
  const currentRequests = closingUmbrellas.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  return (
    <div className="w-full h-full flex flex-col justify-between p-3 sm:p-4 bg-slate-100 text-slate-900 overflow-hidden select-none">
      {/* 1. TOPO: CABEÇALHO & AVISO OPERACIONAL COM ALTO CONTRASTE */}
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

          <div className="flex items-center gap-2">
            <span className="text-xs font-black text-slate-950 uppercase tracking-wider hidden sm:inline">
              Solicitações da Areia
            </span>
            <span className="px-2.5 py-1 bg-amber-500 text-slate-950 border border-amber-700 rounded-lg text-xs font-black shadow-2xs animate-pulse">
              {closingUmbrellas.length} Fechamento(s)
            </span>
          </div>
        </div>

        {/* Lembrete da Maquininha */}
        <div className="p-2.5 bg-sky-100 border-2 border-sky-400 rounded-xl text-xs text-sky-950 font-bold flex items-center gap-2 shadow-2xs">
          <CreditCard className="w-4 h-4 text-sky-800 shrink-0" />
          <span>Leve a maquininha até a areia. O valor digitado é confrontado <strong>sem a taxa de 10%</strong>.</span>
        </div>
      </div>

      {/* 2. CENTRO: LISTA DE FECHAMENTOS EM 1 COLUNA DE LARGURA TOTAL E ALTO CONTRASTE */}
      <div
        ref={listContainerRef}
        className="flex-1 my-2.5 min-h-0 flex flex-col justify-start space-y-3 overflow-y-auto no-scrollbar"
      >
        {currentRequests.length === 0 ? (
          <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center rounded-2xl bg-white border-2 border-dashed border-slate-300 text-slate-700 min-h-[160px]">
            <CheckCircle2 className="w-10 h-10 text-emerald-700 stroke-1.5 mb-2" />
            <p className="text-sm font-bold text-slate-900">Nenhum fechamento pendente</p>
            <p className="text-xs font-medium text-slate-700 max-w-xs mt-1">
              Quando clientes solicitarem o fechamento da conta na praia, aparecerão aqui na hora.
            </p>
          </div>
        ) : (
          currentRequests.map((u) => {
            const req = u.billClosing!;
            const isZeroClosing = req.closingType === 'sem_consumo' || req.paymentMethod === 'sem_consumo';
            const isEnRoute = req.status === 'aceito_em_deslocamento';
            const hasValidClientClosing = isValidClientBillClosingUi(req, {
              expectedClosingType: isZeroClosing ? 'sem_consumo' : 'consumo',
            });
            const openOrders = getSessionScopedOrders(activeKiosk?.orders, u).filter((o) =>
              isOpenOrderStatus(o.status)
            );
            const hasOpenOrders = openOrders.length > 0;
            const openOrdersBlockMessage = hasOpenOrders
              ? formatOpenOrdersClosingErrorMessage(openOrders.length)
              : null;

            const currentAttendantId =
              selectedAttendantByUmbrella[u.umbrellaNumber] ||
              (availableAttendants.length > 0 ? availableAttendants[0].id : '');

            return (
              <div
                key={u.umbrellaNumber}
                className={`w-full p-3.5 sm:p-4 rounded-2xl border-2 shadow-2xs flex flex-col justify-between gap-3 shrink-0 transition-all ${
                  isZeroClosing
                    ? 'border-indigo-500 bg-indigo-50'
                    : isEnRoute
                    ? 'border-emerald-600 bg-emerald-50 ring-2 ring-emerald-500/40'
                    : 'border-amber-500 bg-amber-50'
                }`}
              >
                {/* Cabeçalho do Cartão de Fechamento */}
                <div className="flex items-start justify-between gap-3 border-b-2 border-slate-200 pb-2.5">
                  {/* Esquerda: Selo do Guarda-Sol Grande e Dados do Cliente */}
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <div
                      className={`w-14 h-14 sm:w-16 sm:h-16 rounded-xl font-mono font-black text-lg sm:text-xl flex items-center justify-center shrink-0 shadow-2xs ${
                        isZeroClosing
                          ? 'bg-indigo-700 text-white'
                          : isEnRoute
                          ? 'bg-emerald-700 text-white animate-pulse'
                          : 'bg-amber-500 text-slate-950 animate-pulse'
                      }`}
                    >
                      #{u.umbrellaNumber}
                    </div>

                    <div className="min-w-0 flex-1">
                      <span className="text-base sm:text-lg font-black text-slate-950 block break-words">
                        {u.customerName || 'Cliente'}
                      </span>
                      <div className="flex items-center gap-1.5 text-xs text-slate-700 font-mono font-bold mt-0.5">
                        <Clock className="w-3.5 h-3.5 text-slate-700 shrink-0" />
                        <span className="break-words">Tel: {u.customerPhone} · às {req.requestedAt}</span>
                      </div>
                    </div>
                  </div>

                  {/* Direita: Valor Total da Conta e Badge de Status */}
                  <div className="text-right shrink-0">
                    <span className="text-xl sm:text-2xl font-mono font-black text-slate-950 block">
                      R$ {req.totalAmount.toFixed(2).replace('.', ',')}
                    </span>
                    <span className="text-xs font-bold text-slate-700 block">
                      {isZeroClosing ? 'Sem consumo' : req.tipIncluded ? 'Com 10% serviço' : 'Sem taxa de serviço'}
                    </span>

                    {/* Badge de Status em Cor Sólida */}
                    <div className="mt-1">
                      {isZeroClosing ? (
                        <span className="px-2.5 py-1 bg-indigo-700 text-white font-black text-xs rounded-lg uppercase tracking-wider inline-block text-center shadow-2xs">
                          Encerramento sem consumo
                        </span>
                      ) : isEnRoute ? (
                        <span className="px-2.5 py-1 bg-emerald-700 text-white font-black text-xs rounded-lg uppercase tracking-wider inline-block text-center shadow-2xs animate-pulse">
                          A Caminho na Areia
                        </span>
                      ) : (
                        <span className="px-2.5 py-1 bg-amber-500 text-slate-950 font-black text-xs rounded-lg uppercase tracking-wider inline-block text-center shadow-2xs animate-pulse">
                          Aguardando Garçom
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Detalhes Financeiros ou Informativos */}
                <div className="p-3 bg-slate-100 border-2 border-slate-300 rounded-xl text-xs space-y-1.5">
                  <div className="flex justify-between items-center gap-2 text-slate-800">
                    <span className="font-bold">
                      {isZeroClosing ? 'Situação do Guarda-Sol:' : 'Subtotal Consumido (sem 10%):'}
                    </span>
                    <span className="font-mono font-black text-slate-950 text-sm shrink-0">
                      {isZeroClosing ? 'Nenhum pedido realizado (R$ 0,00)' : `R$ ${req.subtotal.toFixed(2).replace('.', ',')}`}
                    </span>
                  </div>
                </div>

                {/* Botões de Ação Grandes (Área de toque de pelo menos 48px) */}
                <div className="pt-2 border-t-2 border-slate-200 space-y-2">
                  {!hasValidClientClosing && (
                    <div
                      data-testid={`fechamento-client-closing-required-${u.umbrellaNumber}`}
                      role="alert"
                      className="p-2.5 bg-sky-100 border-2 border-sky-400 rounded-xl text-xs font-bold text-sky-950 flex items-start gap-2"
                    >
                      <AlertTriangle className="w-4 h-4 text-sky-800 shrink-0 mt-0.5" />
                      <span className="leading-snug">{CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE}</span>
                    </div>
                  )}
                  {hasOpenOrders && (
                    <div
                      data-testid={`fechamento-open-orders-block-${u.umbrellaNumber}`}
                      role="alert"
                      className="p-2.5 bg-amber-100 border-2 border-amber-400 rounded-xl text-xs font-bold text-amber-950 flex items-start gap-2"
                    >
                      <AlertTriangle className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
                      <span className="leading-snug">{openOrdersBlockMessage}</span>
                    </div>
                  )}
                  {isZeroClosing ? (
                    <div className="space-y-2.5">
                      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                        <label className="text-sm font-bold text-slate-900 shrink-0">
                          Atendente autorizador:
                        </label>
                        <select
                          value={currentAttendantId}
                          onChange={(e) =>
                            setSelectedAttendantByUmbrella((prev) => ({
                              ...prev,
                              [u.umbrellaNumber]: e.target.value,
                            }))
                          }
                          className="min-h-[44px] w-full sm:flex-1 sm:max-w-[240px] text-sm font-bold bg-white border-2 border-slate-300 rounded-xl px-3 py-2 text-slate-950 focus:outline-none focus:border-indigo-700 shadow-2xs"
                        >
                          {availableAttendants.length > 0 ? (
                            availableAttendants.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name} (Disponível)
                              </option>
                            ))
                          ) : attendants.length > 0 ? (
                            attendants.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                              </option>
                            ))
                          ) : (
                            <option value="op-default">Atendente Principal</option>
                          )}
                        </select>
                      </div>

                      <button
                        type="button"
                        disabled={hasOpenOrders || !hasValidClientClosing}
                        onClick={() => {
                          if (!hasValidClientClosing) return;
                          const attId = currentAttendantId || (attendants[0]?.id ?? 'attendant-default');
                          if (onConfirmZeroConsumptionClosing) {
                            onConfirmZeroConsumptionClosing(u.umbrellaNumber, attId);
                          }
                        }}
                        className={`min-h-[48px] w-full py-3 px-4 rounded-xl text-sm sm:text-base font-black flex items-center justify-center gap-2 transition-all shadow-xs ${
                          hasOpenOrders || !hasValidClientClosing
                            ? 'bg-slate-200 text-slate-700 border-2 border-slate-300 cursor-not-allowed shadow-none'
                            : 'bg-indigo-700 hover:bg-indigo-800 text-white active:scale-[0.98] cursor-pointer'
                        }`}
                      >
                        <CheckCircle2 className="w-5 h-5" />
                        <span>Confirmar encerramento</span>
                      </button>
                    </div>
                  ) : isEnRoute ? (
                    <div className="space-y-2">
                      <div className="p-2.5 bg-emerald-100 border-2 border-emerald-400 rounded-xl text-xs sm:text-sm text-emerald-950 font-bold flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <Footprints className="w-4 h-4 text-emerald-800 shrink-0" />
                          <span>Atendente na Areia:</span>
                        </div>
                        <span className="text-emerald-950 font-black break-words">
                          {req.attendantName || 'Tiago Silva'}
                        </span>
                      </div>

                      <button
                        type="button"
                        disabled={hasOpenOrders || !hasValidClientClosing}
                        onClick={() => {
                          if (!hasValidClientClosing) return;
                          onStartConferencia(u.umbrellaNumber);
                        }}
                        className={`min-h-[48px] w-full py-3 px-4 rounded-xl text-sm sm:text-base font-black flex items-center justify-center gap-2 shadow-xs transition-all ${
                          hasOpenOrders || !hasValidClientClosing
                            ? 'bg-slate-200 text-slate-700 border-2 border-slate-300 cursor-not-allowed shadow-none'
                            : 'bg-emerald-700 hover:bg-emerald-600 text-white active:scale-[0.98] cursor-pointer'
                        }`}
                      >
                        <Receipt className="w-5 h-5 stroke-[2.5]" />
                        <span>Fazer Conferência da Maquininha →</span>
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {/* Seleção de Garçom / Atendente */}
                      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                        <label className="text-sm font-bold text-slate-900 shrink-0">
                          Despachar Garçom:
                        </label>
                        <select
                          value={currentAttendantId}
                          onChange={(e) =>
                            setSelectedAttendantByUmbrella((prev) => ({
                              ...prev,
                              [u.umbrellaNumber]: e.target.value,
                            }))
                          }
                          className="min-h-[44px] w-full sm:flex-1 sm:max-w-[240px] text-sm font-bold bg-white border-2 border-slate-300 rounded-xl px-3 py-2 text-slate-950 focus:outline-none focus:border-sky-700 shadow-2xs"
                        >
                          {availableAttendants.length > 0 ? (
                            availableAttendants.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name} (Disponível)
                              </option>
                            ))
                          ) : (
                            <option value="">Nenhum garçom disponível</option>
                          )}
                        </select>
                      </div>

                      <button
                        type="button"
                        disabled={availableAttendants.length === 0 || hasOpenOrders || !hasValidClientClosing}
                        onClick={() => {
                          if (!hasValidClientClosing) return;
                          onAcceptClosing(u.umbrellaNumber, currentAttendantId);
                        }}
                        className={`min-h-[48px] w-full py-3 px-4 rounded-xl text-sm sm:text-base font-black flex items-center justify-center gap-2 transition-all shadow-xs ${
                          availableAttendants.length > 0 && !hasOpenOrders && hasValidClientClosing
                            ? 'bg-amber-500 hover:bg-amber-600 text-slate-950 border-2 border-amber-700 active:scale-[0.98] cursor-pointer animate-pulse'
                            : 'bg-slate-200 text-slate-700 border-2 border-slate-300 cursor-not-allowed'
                        }`}
                      >
                        <UserCheck className="w-5 h-5" />
                        <span>Despachar Garçom com Maquininha</span>
                      </button>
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

        {totalPages > 1 && (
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
        )}
      </div>
    </div>
  );
};

