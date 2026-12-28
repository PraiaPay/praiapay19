import React, { useEffect, useState } from 'react';
import {
  Users,
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  Banknote,
  Sliders,
  Receipt,
  ShieldAlert,
  KeyRound,
  X,
  Percent,
  Check,
  Clock,
  UserCheck,
  Send,
  Bell,
  Footprints,
  Sparkles,
  ChevronDown,
  Eye,
  EyeOff,
  Lock,
  LogOut,
  Loader2,
  Heart,
} from 'lucide-react';
import { KioskProfile, UmbrellaSession, BillClosingRequest, ClosedComandaReceipt, ClosedReceiptItem } from '../data/kiosksData';
import { operationsApiClient } from '../services/operationsApiClient';
import {
  calculateSubtotal,
  calculateServiceFee,
  addMoney,
  divideMoney,
  formatOpenOrdersClosingErrorMessage,
  formatPosPaymentBreakdown,
  isBillClosingLockedStatus,
} from '../server/utils/financialMath';
import {
  getClientDeliveredOrders,
  getClientInProgressOrders,
  getDisplayableComandaPin,
} from '../utils/clientOrderSelectors';

interface MobileAccountSplitLimitProps {
  kiosk: KioskProfile;
  activeUmbrella: UmbrellaSession;
  currentDeviceId?: string;
  closedReceipt?: ClosedComandaReceipt | null;
  onUpdateUmbrella: (
    updated: UmbrellaSession
  ) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
  onCancelBillClosing?: (
    umbrellaNumber: number
  ) => Promise<{ success: boolean; umbrella?: UmbrellaSession; errorMessage?: string }>;
  onNavigateToCheckIn?: () => void;
}

export const MobileAccountSplitLimit: React.FC<MobileAccountSplitLimitProps> = React.memo(({
  kiosk,
  activeUmbrella,
  currentDeviceId = 'dev_primary_titular',
  closedReceipt,
  onUpdateUmbrella,
  onCancelBillClosing,
  onNavigateToCheckIn,
}) => {
  const [shouldSplitBill, setShouldSplitBill] = useState<boolean>(false);
  const [splitPeopleCount, setSplitPeopleCount] = useState<number>(activeUmbrella.peopleCount || 2);
  const [paymentMethod, setPaymentMethod] = useState<'card_100' | 'hybrid' | 'cash_attempt'>('card_100');
  const [cashPct, setCashPct] = useState<number>(25);
  const [isClosingModalOpen, setIsClosingModalOpen] = useState<boolean>(false);
  const [serviceFeeChoice, setServiceFeeChoice] = useState<'accept' | 'deny'>('accept');
  const [isSkipServiceFeeConfirmOpen, setIsSkipServiceFeeConfirmOpen] = useState<boolean>(false);
  const [hasConfirmedSkipServiceFee, setHasConfirmedSkipServiceFee] = useState<boolean>(false);
  const [isExtratoOpen, setIsExtratoOpen] = useState<boolean>(true);
  const [isModalExtratoOpen, setIsModalExtratoOpen] = useState<boolean>(false);
  const [isCanceling, setIsCanceling] = useState<boolean>(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const cancelInFlightRef = React.useRef<boolean>(false);
  const [isZeroClosingConfirmOpen, setIsZeroClosingConfirmOpen] = useState<boolean>(false);
  const [isSubmittingZeroClosing, setIsSubmittingZeroClosing] = useState<boolean>(false);
  const [isSubmittingClosingRequest, setIsSubmittingClosingRequest] = useState<boolean>(false);
  const [closingRequestError, setClosingRequestError] = useState<string | null>(null);

  const isComandaOpen = activeUmbrella.status !== 'Livre';
  const closingRecord = activeUmbrella.billClosing;
  const isClosingLocked = isBillClosingLockedStatus(closingRecord?.status);
  const isClosingActiveOrLocked = Boolean(closingRecord);

  const isAuthorizedDevice = Boolean(
    isComandaOpen &&
      (!activeUmbrella.registeredDeviceId || activeUmbrella.registeredDeviceId === currentDeviceId)
  );

  // Bloqueio imediato na interface: ao solicitar/aceitar/encerrar, fecha qualquer modal aberto
  // e sincroniza a decisão oficial da taxa vinda do servidor (inclusive em refresh/back/bfcache)
  useEffect(() => {
    if (isClosingActiveOrLocked && closingRecord) {
      setIsClosingModalOpen(false);
      setIsSkipServiceFeeConfirmOpen(false);
      setIsZeroClosingConfirmOpen(false);
      setServiceFeeChoice(closingRecord.tipIncluded ? 'accept' : 'deny');
    }
  }, [isClosingActiveOrLocked, closingRecord?.status, closingRecord?.tipIncluded]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const enforceLockedModalsClosed = () => {
      if (isClosingActiveOrLocked) {
        setIsClosingModalOpen(false);
        setIsSkipServiceFeeConfirmOpen(false);
        setIsZeroClosingConfirmOpen(false);
      }
    };
    window.addEventListener('popstate', enforceLockedModalsClosed);
    window.addEventListener('pageshow', enforceLockedModalsClosed);
    return () => {
      window.removeEventListener('popstate', enforceLockedModalsClosed);
      window.removeEventListener('pageshow', enforceLockedModalsClosed);
    };
  }, [isClosingActiveOrLocked]);

  const deliveredOrders = getClientDeliveredOrders(kiosk.orders, activeUmbrella);
  const inProgressOrders = getClientInProgressOrders(kiosk.orders, activeUmbrella);
  const hasOpenOrders = inProgressOrders.length > 0;
  const openOrdersBlockMessage = hasOpenOrders
    ? formatOpenOrdersClosingErrorMessage(inProgressOrders.length)
    : null;

  const subtotal = calculateSubtotal(
    deliveredOrders.map((item) => ({ unitPrice: item.unitPrice, quantity: item.quantity }))
  );

  // Modal calculation based on user choices inside the closing modal (before closing is requested/locked)
  const effectivePeopleCount = shouldSplitBill ? Math.max(2, splitPeopleCount) : 1;
  const modalTipAmount = calculateServiceFee(subtotal, serviceFeeChoice === 'accept');
  const modalTotalAmount = addMoney(subtotal, modalTipAmount);
  const modalAmountPerPerson = divideMoney(modalTotalAmount, effectivePeopleCount);

  // Valores exibidos no card principal: uma vez solicitado/aceito/encerrado, SEMPRE reflete o snapshot oficial do servidor
  const displaySubtotal = closingRecord ? closingRecord.subtotal : subtotal;
  const displayTipIncluded = closingRecord ? Boolean(closingRecord.tipIncluded) : serviceFeeChoice === 'accept';
  const displayTipAmount = closingRecord ? closingRecord.tipAmount : modalTipAmount;
  const displayTotalAmount = closingRecord ? closingRecord.totalAmount : modalTotalAmount;

  const handleSelectSkipServiceFee = () => {
    if (isClosingActiveOrLocked) return;
    if (hasConfirmedSkipServiceFee) {
      setServiceFeeChoice('deny');
      return;
    }
    setIsSkipServiceFeeConfirmOpen(true);
  };

  const handleAcceptServiceFeeFromConfirm = () => {
    if (isClosingActiveOrLocked) return;
    setServiceFeeChoice('accept');
    setIsSkipServiceFeeConfirmOpen(false);
  };

  const handleContinueWithoutServiceFee = () => {
    if (isClosingActiveOrLocked) return;
    setServiceFeeChoice('deny');
    setHasConfirmedSkipServiceFee(true);
    setIsSkipServiceFeeConfirmOpen(false);
  };

  const handleOpenCloseModal = () => {
    if (paymentMethod === 'cash_attempt') return;
    if (!isAuthorizedDevice) return;
    if (isClosingActiveOrLocked) {
      setIsClosingModalOpen(false);
      return;
    }
    if (hasOpenOrders) {
      setClosingRequestError(openOrdersBlockMessage);
      return;
    }
    setClosingRequestError(null);
    setIsSkipServiceFeeConfirmOpen(false);
    if (!hasConfirmedSkipServiceFee) {
      setServiceFeeChoice('accept');
    }
    setIsClosingModalOpen(true);
  };

  const handleConfirmCloseBill = async () => {
    if (paymentMethod === 'cash_attempt' || isSubmittingClosingRequest) return;
    if (isClosingActiveOrLocked) {
      setIsClosingModalOpen(false);
      setIsSkipServiceFeeConfirmOpen(false);
      return;
    }
    if (hasOpenOrders) {
      setClosingRequestError(openOrdersBlockMessage);
      setIsClosingModalOpen(false);
      return;
    }
    if (serviceFeeChoice === 'deny' && !hasConfirmedSkipServiceFee) {
      setIsSkipServiceFeeConfirmOpen(true);
      return;
    }
    setClosingRequestError(null);
    setIsSubmittingClosingRequest(true);
    const shouldAddTip = serviceFeeChoice === 'accept';
    const finalPeopleCount = shouldSplitBill ? Math.max(2, splitPeopleCount) : 1;
    const finalTip = calculateServiceFee(subtotal, shouldAddTip);
    const finalTotal = addMoney(subtotal, finalTip);
    const finalPerPerson = divideMoney(finalTotal, finalPeopleCount);

    const closingData: BillClosingRequest = {
      requestedAt: new Date().toLocaleTimeString('pt-BR', {
        hour: '2-digit',
        minute: '2-digit',
      }),
      subtotal,
      tipIncluded: shouldAddTip,
      tipAmount: finalTip,
      totalAmount: finalTotal,
      peopleCount: finalPeopleCount,
      amountPerPerson: finalPerPerson,
      paymentMethod,
      cashPct: paymentMethod === 'card_100' ? 0 : cashPct,
      status: 'solicitado',
    };

    try {
      const result = await onUpdateUmbrella({
        ...activeUmbrella,
        peopleCount: finalPeopleCount,
        billClosing: closingData,
      });

      if (result && result.success === false) {
        setClosingRequestError(
          result.errorMessage ||
            'Não é possível fechar a conta. Existem pedidos em aberto neste quiosque. Aguarde a conclusão dos pedidos antes de fechar a comanda.'
        );
        setIsClosingModalOpen(false);
        return;
      }

      setCancelError(null);
      setIsSkipServiceFeeConfirmOpen(false);
      setHasConfirmedSkipServiceFee(false);
      setIsClosingModalOpen(false);

      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try {
          navigator.vibrate([60, 80, 60]);
        } catch {
          // ignore
        }
      }
    } finally {
      setIsSubmittingClosingRequest(false);
    }
  };

  const handleCancelClosing = async () => {
    if (isClosingLocked || isCanceling || cancelInFlightRef.current) return;
    cancelInFlightRef.current = true;
    setIsCanceling(true);
    setCancelError(null);

    try {
      if (onCancelBillClosing) {
        const result = await onCancelBillClosing(activeUmbrella.umbrellaNumber);
        if (!result.success) {
          setCancelError(
            result.errorMessage ||
              'O cancelamento não foi confirmado pelo servidor. A solicitação de fechamento permanece ativa.'
          );
          return;
        }
        setCancelError(null);
        return;
      }

      const res = await operationsApiClient.cancelBillClosing({
        kioskId: kiosk.id,
        umbrellaNumber: activeUmbrella.umbrellaNumber,
        deviceId: currentDeviceId,
      });

      if (res.success && res.data) {
        setCancelError(null);
        await onUpdateUmbrella({
          ...res.data,
          billClosing: res.data.billClosing,
        });
      } else {
        const isConnectivityOrTimeout = res.statusCode === 408 || res.statusCode === 0;
        const baseError = res.errorMessage || 'Falha ao cancelar solicitação no servidor.';
        setCancelError(
          isConnectivityOrTimeout
            ? `O cancelamento não foi confirmado por falha de conexão ou tempo limite esgotado. A solicitação de fechamento permanece ativa. (${baseError})`
            : baseError.toLowerCase().includes('não foi confirmado')
            ? baseError
            : `O cancelamento não foi confirmado pelo servidor: ${baseError}`
        );
      }
    } catch {
      setCancelError(
        'O cancelamento não foi confirmado por falha de conexão com o servidor. A solicitação de fechamento permanece ativa.'
      );
    } finally {
      cancelInFlightRef.current = false;
      setIsCanceling(false);
    }
  };

  const isZeroClosing = Boolean(
    activeUmbrella.billClosing?.closingType === 'sem_consumo' ||
    activeUmbrella.billClosing?.paymentMethod === 'sem_consumo'
  );

  const handleConfirmZeroClosing = async () => {
    setIsSubmittingZeroClosing(true);
    try {
      const res = await operationsApiClient.requestZeroConsumptionClosing({
        kioskId: kiosk.id,
        umbrellaNumber: activeUmbrella.umbrellaNumber,
        deviceId: currentDeviceId,
      });
      if (res.success && res.data) {
        onUpdateUmbrella(res.data);
        setIsZeroClosingConfirmOpen(false);
      } else {
        alert(res.errorMessage || 'Falha ao solicitar encerramento sem consumo.');
      }
    } catch (err: any) {
      alert(err?.message || 'Erro ao solicitar encerramento sem consumo.');
    } finally {
      setIsSubmittingZeroClosing(false);
    }
  };

  const isPaidAndClosed = Boolean(
    activeUmbrella.billClosing?.status === 'cobrado_concluido' ||
    (!isComandaOpen && closedReceipt)
  );

  if (isPaidAndClosed) {
    const finalSubtotal = closedReceipt ? closedReceipt.subtotal : (activeUmbrella.billClosing?.subtotal ?? subtotal);
    const finalTipIncluded = closedReceipt ? closedReceipt.tipIncluded : (activeUmbrella.billClosing?.tipIncluded ?? (serviceFeeChoice === 'accept'));
    const finalTipAmount = closedReceipt ? closedReceipt.tipAmount : (activeUmbrella.billClosing?.tipAmount ?? (finalTipIncluded ? calculateServiceFee(finalSubtotal, true) : 0));
    const finalTotalAmount = closedReceipt ? closedReceipt.totalAmount : (activeUmbrella.billClosing?.totalAmount ?? (finalSubtotal + finalTipAmount));
    const finalPeopleCount = closedReceipt ? closedReceipt.peopleCount : (activeUmbrella.billClosing?.peopleCount ?? 1);
    const finalAmountPerPerson = closedReceipt ? closedReceipt.amountPerPerson : (activeUmbrella.billClosing?.amountPerPerson ?? finalTotalAmount);
    const finalAttendantName = closedReceipt?.closedByAttendantName || activeUmbrella.billClosing?.attendantName || 'Atendente do Quiosque';
    const finalPaymentEntries = closedReceipt?.paymentEntries ?? activeUmbrella.billClosing?.paymentEntries;
    const finalPaymentMethod = closedReceipt?.paymentMethod ?? activeUmbrella.billClosing?.paymentMethod;
    const finalPaymentSummary = formatPosPaymentBreakdown(finalPaymentEntries, finalPaymentMethod);
    const displayItems: ClosedReceiptItem[] = closedReceipt?.items && closedReceipt.items.length > 0
      ? closedReceipt.items
      : deliveredOrders.map((o) => ({
          id: o.id,
          name: o.name,
          quantity: o.quantity,
          unitPrice: o.unitPrice,
          totalPrice: o.unitPrice * o.quantity,
          status: o.status,
          orderedVia: o.orderedVia,
          timestamp: o.timestamp,
          notes: o.notes,
        }));

    return (
      <div className="space-y-4 pb-6">
        {/* Banner 1: Pagamento efetuado com sucesso + Agradecimento */}
        <div className="bg-emerald-50 border-2 border-emerald-500 rounded-3xl p-5 shadow-sm space-y-3">
          <div className="flex items-start gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-emerald-700 text-white flex items-center justify-center shrink-0 shadow-md">
              <CheckCircle2 className="w-7 h-7" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-200 text-emerald-950 text-xs font-black uppercase tracking-wider mb-1">
                <Lock className="w-3.5 h-3.5 text-emerald-900" />
                <span>Extrato Finalizado · Somente Leitura</span>
              </div>
              <h2 className="text-base sm:text-lg font-black text-emerald-950 leading-tight">
                Pagamento efetuado com sucesso!
              </h2>
              <p className="text-xs text-emerald-950 font-semibold mt-1 leading-snug">
                Obrigado pela preferência! Esperamos você de volta em breve na praia.
              </p>
            </div>
          </div>

          <div className="pt-2.5 border-t-2 border-emerald-300 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-950">
            <span className="font-bold">
              Guarda-Sol #{activeUmbrella.umbrellaNumber} · {activeUmbrella.customerName || 'Cliente'}
            </span>
            <span className="font-mono font-bold text-emerald-950">
              Cobrança: {finalAttendantName}
            </span>
          </div>
        </div>

        {/* Banner 2: Total Pago com bastante destaque visual */}
        <div className="bg-white rounded-3xl p-5 border-2 border-slate-300 shadow-sm space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <span className="text-xs font-bold text-slate-700 uppercase tracking-wider block">
                Valor Total Pago
              </span>
              <div className="text-3xl sm:text-4xl font-black font-mono tabular-nums text-emerald-700 tracking-tight">
                R$ {finalTotalAmount.toFixed(2).replace('.', ',')}
              </div>
              <div className="text-xs text-slate-700 font-semibold">
                Subtotal: R$ {finalSubtotal.toFixed(2).replace('.', ',')} · Taxa de serviço (10%):{' '}
                {finalTipIncluded
                  ? `+ R$ ${finalTipAmount.toFixed(2).replace('.', ',')}`
                  : 'Não inclusa (R$ 0,00)'}
              </div>
            </div>

            <div className="text-left sm:text-right shrink-0 space-y-1">
              <span className="inline-flex items-center gap-1 text-xs font-bold text-emerald-900 bg-emerald-100 px-2.5 py-1 rounded-xl border border-emerald-300">
                <Check className="w-3.5 h-3.5 text-emerald-700" />
                <span>Pago na Maquininha</span>
              </span>
              <div
                data-testid="closed-receipt-payment-breakdown"
                className="text-xs font-bold text-slate-800 break-words"
              >
                {finalPaymentSummary}
              </div>
            </div>
          </div>

          {/* Divisão por pessoa, se tiver sido utilizada */}
          {finalPeopleCount > 1 && (
            <div className="p-3 bg-sky-50 border-2 border-sky-300 rounded-2xl flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Users className="w-4 h-4 text-[#0284C7]" />
                <span className="text-xs font-bold text-slate-900">
                  Divisão da conta ({finalPeopleCount} pessoas):
                </span>
              </div>
              <span className="text-sm font-black font-mono text-sky-800">
                R$ {finalAmountPerPerson.toFixed(2).replace('.', ',')} / pessoa
              </span>
            </div>
          )}
        </div>

        {/* Banner 3: Extrato detalhado do consumo (Somente Leitura) */}
        <div className="bg-white rounded-2xl p-4 border-2 border-slate-300 shadow-xs space-y-3">
          <div className="flex items-center justify-between gap-2 border-b-2 border-slate-200 pb-3">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-sky-100 text-sky-800 flex items-center justify-center">
                <Receipt className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-950">
                  Extrato Completo do Consumo
                </h3>
                <p className="text-xs font-medium text-slate-700">
                  {displayItems.length} {displayItems.length === 1 ? 'item registrado' : 'itens registrados'}
                </p>
              </div>
            </div>
            <span className="text-xs font-bold text-slate-800 bg-slate-200 px-2.5 py-1 rounded-lg shrink-0">
              Somente Leitura
            </span>
          </div>

          {displayItems.length === 0 ? (
            <div className="py-6 text-center text-slate-700 space-y-1">
              <Receipt className="w-8 h-8 mx-auto text-slate-500 stroke-1.5" />
              <p className="text-sm font-bold text-slate-900">Nenhum item consumido registrado</p>
            </div>
          ) : (
            <div className="divide-y divide-slate-200 text-xs">
              {displayItems.map((ord) => {
                const isDenied = ord.status === 'Negado · Produto Acabou';
                return (
                  <div key={ord.id} className="py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0 flex items-start gap-2.5">
                      <span className="px-2 py-0.5 rounded-md bg-slate-200 text-slate-950 font-bold font-mono text-xs shrink-0">
                        {ord.quantity}x
                      </span>
                      <div className="min-w-0">
                        <span className={`text-sm font-bold block break-words text-slate-950 ${isDenied ? 'line-through text-slate-700' : ''}`}>
                          {ord.name}
                        </span>
                        {ord.notes && ord.notes.trim() ? (
                          <span className="block text-xs text-amber-950 font-semibold italic mt-0.5 break-words">
                            Obs: {ord.notes.trim()}
                          </span>
                        ) : null}
                        <span className="block text-xs text-slate-700 font-medium mt-0.5">
                          {isDenied ? (
                            <span className="text-rose-800 font-bold">Item esgotado no quiosque (não cobrado)</span>
                          ) : (
                            `R$ ${ord.unitPrice.toFixed(2).replace('.', ',')} un. · ${ord.orderedVia || 'Teclado'}${ord.timestamp ? ` · ${ord.timestamp}` : ''}`
                          )}
                        </span>
                      </div>
                    </div>
                    <span
                      className={`font-mono tabular-nums font-bold text-sm shrink-0 ${
                        isDenied ? 'text-slate-600 line-through' : 'text-slate-950'
                      }`}
                    >
                      {isDenied ? 'R$ 0,00' : `R$ ${(ord.unitPrice * ord.quantity).toFixed(2).replace('.', ',')}`}
                    </span>
                  </div>
                );
              })}

              {/* Linhas de Fechamento do Extrato */}
              <div className="pt-3 space-y-1.5 font-semibold text-xs">
                <div className="flex items-center justify-between text-slate-800">
                  <span>Subtotal dos itens:</span>
                  <span className="font-mono">R$ {finalSubtotal.toFixed(2).replace('.', ',')}</span>
                </div>
                <div className="flex items-center justify-between text-slate-800">
                  <span>Taxa de serviço (10%):</span>
                  <span className={`font-mono ${finalTipIncluded ? 'text-emerald-800 font-bold' : 'text-slate-700'}`}>
                    {finalTipIncluded
                      ? `+ R$ ${finalTipAmount.toFixed(2).replace('.', ',')}`
                      : 'Não inclusa (R$ 0,00)'}
                  </span>
                </div>
                <div className="pt-2 border-t-2 border-slate-200 flex items-center justify-between font-bold text-sm text-slate-950">
                  <span>Total Pago:</span>
                  <span className="font-mono text-base text-emerald-700">
                    R$ {finalTotalAmount.toFixed(2).replace('.', ',')}
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Aviso de Sessão Finalizada e Bloqueio Operacional */}
        <div className="p-4 bg-slate-100 rounded-2xl border-2 border-slate-300 text-slate-800 text-xs font-medium flex items-start gap-3">
          <Lock className="w-4 h-4 text-slate-700 shrink-0 mt-0.5" />
          <p className="leading-snug">
            Esta comanda foi encerrada e paga presencialmente. A sessão operacional está finalizada e o extrato acima é disponibilizado exclusivamente para sua conferência em modo somente leitura. Para realizar novos pedidos, faça um novo check-in em um guarda-sol.
          </p>
        </div>
      </div>
    );
  }

  const comandaPin = getDisplayableComandaPin(kiosk.orders, activeUmbrella);

  return (
    <div className="space-y-4 pb-6">
      {/* PIN exclusivo da Comanda (liberado somente após o primeiro pedido confirmado) */}
      {activeUmbrella.status !== 'Livre' && comandaPin && (
        <div
          data-testid="comanda-tab-pin-card"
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
                Código de segurança exclusivo para identificação desta comanda
              </span>
            </div>
          </div>
          <span
            data-testid="comanda-tab-pin-value"
            className="px-3 py-1.5 bg-white text-sky-950 font-mono tabular-nums font-black text-base tracking-widest rounded-xl border-2 border-sky-400 shrink-0"
          >
            {comandaPin}
          </span>
        </div>
      )}

      {/* 1. CARD PRINCIPAL: VALOR TOTAL A PAGAR (Alto Contraste e Destaque Visual) */}
      <div className="bg-white rounded-3xl p-5 border-2 border-slate-300 shadow-sm space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-600 animate-pulse" />
              <span className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                Total a Pagar
              </span>
            </div>
            <div className="text-3xl sm:text-4xl font-black font-mono tabular-nums text-slate-950 tracking-tight">
              R$ {displayTotalAmount.toFixed(2).replace('.', ',')}
            </div>
            <p className="text-xs text-slate-700 font-semibold">
              Subtotal: R$ {displaySubtotal.toFixed(2).replace('.', ',')}
              {displayTipIncluded && (
                <span> · Taxa 10%: +R$ {displayTipAmount.toFixed(2).replace('.', ',')}</span>
              )}
            </p>
          </div>

          <div className="text-right shrink-0">
            <span className="inline-block text-xs font-mono font-black px-3 py-1.5 bg-sky-700 text-white rounded-xl shadow-2xs">
              GS #{activeUmbrella.umbrellaNumber}
            </span>
            {activeUmbrella.customerName && (
              <span className="block text-xs font-bold text-slate-800 mt-1 break-words max-w-[160px]">
                {activeUmbrella.customerName}
              </span>
            )}
          </div>
        </div>

        {/* Alternância Rápida da Taxa de Serviço 10% (Garçom) — BLOQUEADA após fechamento solicitado/aceito/encerrado */}
        <div className="pt-3 border-t-2 border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1.5">
            <Percent className="w-4 h-4 text-sky-700 shrink-0" />
            <span className="font-bold text-slate-800">Taxa de serviço 10% (Garçom):</span>
          </div>
          {isClosingActiveOrLocked ? (
            <div
              data-testid="service-fee-locked-badge"
              className={`min-h-[40px] px-3.5 py-2 rounded-xl font-bold text-xs flex items-center gap-1.5 border-2 ${
                displayTipIncluded
                  ? 'bg-emerald-50 border-emerald-400 text-emerald-950'
                  : 'bg-slate-100 border-slate-300 text-slate-800'
              }`}
            >
              <Lock className="w-3.5 h-3.5 shrink-0" />
              <span>
                {displayTipIncluded
                  ? `Inclusa (R$ ${displayTipAmount.toFixed(2).replace('.', ',')}) · Confirmada`
                  : 'Não incluída · Confirmada'}
              </span>
            </div>
          ) : (
            <button
              type="button"
              data-testid="service-fee-quick-toggle"
              onClick={() => (serviceFeeChoice === 'accept' ? handleSelectSkipServiceFee() : setServiceFeeChoice('accept'))}
              className={`min-h-[44px] px-3.5 py-2 rounded-xl font-bold text-xs transition-all active:scale-95 cursor-pointer flex items-center gap-1.5 border-2 ${
                serviceFeeChoice === 'accept'
                  ? 'bg-emerald-700 border-emerald-800 text-white shadow-2xs'
                  : 'bg-slate-100 border-slate-300 text-slate-800 hover:bg-slate-200'
              }`}
            >
              {serviceFeeChoice === 'accept' ? (
                <>
                  <Check className="w-4 h-4" />
                  <span>Inclusa (R$ {calculateServiceFee(subtotal, true).toFixed(2).replace('.', ',')})</span>
                </>
              ) : (
                <span>Não incluir</span>
              )}
            </button>
          )}
        </div>
      </div>

      {/* 2. EXTRATO DETALHADO DO CONSUMO (Sempre Visível, Organizado e com Boa Leitura) */}
      <div className="bg-white rounded-2xl p-4 border-2 border-slate-300 shadow-xs space-y-3">
        <div className="flex items-center justify-between gap-2 border-b-2 border-slate-200 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-sky-100 text-sky-800 flex items-center justify-center">
              <Receipt className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-950">
                Extrato Detalhado do Consumo
              </h3>
              <p className="text-xs font-medium text-slate-700">
                {deliveredOrders.reduce((acc, i) => acc + i.quantity, 0)} {deliveredOrders.reduce((acc, i) => acc + i.quantity, 0) === 1 ? 'produto entregue' : 'produtos entregues'} no Guarda-Sol #{activeUmbrella.umbrellaNumber}
              </p>
            </div>
          </div>
          <span className="text-xs font-mono tabular-nums font-bold text-slate-800 bg-slate-200 px-2.5 py-1 rounded-lg shrink-0">
            {deliveredOrders.length} {deliveredOrders.length === 1 ? 'item' : 'itens'}
          </span>
        </div>

        {deliveredOrders.length === 0 ? (
          <div className="py-6 text-center text-slate-700 space-y-1.5">
            <Receipt className="w-8 h-8 mx-auto text-slate-500 stroke-1.5" />
            <p className="text-sm font-bold text-slate-900">Nenhum produto entregue ainda</p>
            <p className="text-xs text-slate-700 font-medium max-w-xs mx-auto leading-snug">
              {inProgressOrders.length > 0
                ? 'Seus pedidos em andamento estão na aba Pedidos e entrarão aqui somente após a confirmação da entrega.'
                : 'Os produtos aparecem na Comanda somente após a confirmação da entrega.'}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-200 text-xs">
            {deliveredOrders.map((ord) => (
              <div key={ord.id} className="py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0 flex items-start gap-2.5">
                  <span className="px-2 py-0.5 rounded-md bg-slate-200 text-slate-950 font-bold font-mono tabular-nums text-xs shrink-0">
                    {ord.quantity}x
                  </span>
                  <div className="min-w-0">
                    <span className="text-sm font-bold block break-words text-slate-950">
                      {ord.name}
                    </span>
                    {ord.notes && ord.notes.trim() ? (
                      <span className="block text-xs text-amber-950 font-semibold italic mt-0.5 break-words">
                        Obs: {ord.notes.trim()}
                      </span>
                    ) : null}
                    <span className="block text-xs text-slate-700 font-medium mt-0.5">
                      R$ {ord.unitPrice.toFixed(2).replace('.', ',')} un. · Entregue{ord.deliveredAt ? ` às ${ord.deliveredAt}` : ord.timestamp ? ` · ${ord.timestamp}` : ''}
                    </span>
                  </div>
                </div>
                <span className="font-mono tabular-nums font-bold text-sm shrink-0 text-slate-950">
                  R$ {(ord.unitPrice * ord.quantity).toFixed(2).replace('.', ',')}
                </span>
              </div>
            ))}

            {/* Linhas de Fechamento do Extrato */}
            <div className="pt-3 space-y-1.5 font-semibold text-xs">
              <div className="flex items-center justify-between text-slate-800">
                <span>Subtotal dos itens:</span>
                <span className="font-mono tabular-nums">R$ {displaySubtotal.toFixed(2).replace('.', ',')}</span>
              </div>
              <div className="flex items-center justify-between text-slate-800">
                <span>Taxa de serviço (10%):</span>
                <span className={`font-mono tabular-nums ${displayTipIncluded ? 'text-emerald-800 font-bold' : 'text-slate-700'}`}>
                  {displayTipIncluded
                    ? `+ R$ ${displayTipAmount.toFixed(2).replace('.', ',')}`
                    : 'Não inclusa (R$ 0,00)'}
                </span>
              </div>
              <div className="pt-2 border-t-2 border-slate-200 flex items-center justify-between font-bold text-sm text-slate-950">
                <span>Total Consumido:</span>
                <span className="font-mono tabular-nums text-base text-sky-800">
                  R$ {displayTotalAmount.toFixed(2).replace('.', ',')}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Fechamento de Conta - Exigência: deixar SOMENTE o botão para encerrar a conta */}
      <div className="bg-white rounded-2xl p-4 border-2 border-slate-300 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Receipt className="w-4 h-4 text-sky-700" />
            <h3 className="text-sm font-bold text-slate-950">
              Fechamento de Conta
            </h3>
          </div>
          <span className="text-xs font-bold text-emerald-900 bg-emerald-100 px-2.5 py-0.5 rounded-full border border-emerald-300 flex items-center gap-1">
            <Lock className="w-3 h-3" />
            <span>Cobrança na Maquininha do Quiosque</span>
          </span>
        </div>

        <p className="text-xs text-slate-700 font-medium leading-snug">
          Ao clicar no botão abaixo, o atendente do quiosque será acionado e levará a maquininha física (crédito, débito ou Pix) até o seu guarda-sol.
        </p>

        {!isAuthorizedDevice && isComandaOpen && (
          <div className="p-3 bg-amber-50 border-2 border-amber-300 rounded-xl text-xs font-semibold text-amber-950 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <span>
              Apenas o celular cadastrado na abertura da comanda ({activeUmbrella.customerName || 'Titular'}) possui autorização para encerrar e pagar a conta.
            </span>
          </div>
        )}

        {/* STATE 1: CLOSING REQUESTED (Waiting for kiosk to check attendant availability) */}
        {activeUmbrella.billClosing?.status === 'solicitado' && (
          <div className="p-4 bg-amber-50 border-2 border-amber-400 rounded-2xl text-slate-900 shadow-sm space-y-3 animate-fade-in">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-amber-600 text-white flex items-center justify-center shrink-0 shadow-xs animate-pulse">
                <Clock className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-200 text-amber-950 text-xs font-bold uppercase tracking-wider mb-1">
                  <Bell className="w-3.5 h-3.5" />
                  {isZeroClosing ? 'Aguardando confirmação do atendente' : 'Notificação Enviada ao Quiosque'}
                </div>
                <h4 className="text-sm font-bold text-slate-950 leading-tight">
                  {isZeroClosing ? 'Encerramento sem consumo solicitado' : 'Aguardando Atendente Disponível'}
                </h4>
                <p className="text-xs text-slate-800 font-medium mt-1 leading-snug">
                  {isZeroClosing ? (
                    <>
                      O quiosque recebeu seu pedido às{' '}
                      <strong className="text-slate-950">{activeUmbrella.billClosing.requestedAt}</strong>. Como não foram registrados pedidos, nenhum pagamento é necessário. Aguarde o atendente liberar a mesa.
                    </>
                  ) : (
                    <>
                      O quiosque recebeu seu pedido de fechamento às{' '}
                      <strong className="text-slate-950">{activeUmbrella.billClosing.requestedAt}</strong> e está verificando a disponibilidade de um atendente para se deslocar até o{' '}
                      <strong>Guarda-Sol #{activeUmbrella.umbrellaNumber}</strong>.
                    </>
                  )}
                </p>
              </div>
            </div>

            {/* Requested Values Summary - Simplified when split */}
            <div className="p-3 bg-white rounded-xl border-2 border-amber-300 text-xs space-y-1.5">
              {isZeroClosing ? (
                <div className="space-y-1">
                  <div className="flex justify-between items-center text-slate-800">
                    <span className="font-semibold">Tipo de Encerramento:</span>
                    <span className="text-amber-950 font-black">Sem consumo</span>
                  </div>
                  <div className="flex justify-between items-center text-slate-800">
                    <span className="font-semibold">Total a Pagar:</span>
                    <span className="font-mono font-black text-emerald-700 text-sm">R$ 0,00</span>
                  </div>
                  <p className="text-xs text-slate-700 font-medium pt-1 border-t border-slate-200 leading-snug">
                    Nenhum valor será cobrado na maquininha do quiosque.
                  </p>
                </div>
              ) : activeUmbrella.billClosing.peopleCount > 1 ? (
                <div>
                  <span className="text-xs font-bold text-amber-900 uppercase tracking-wider block">
                    Valor por Pessoa ({activeUmbrella.billClosing.peopleCount} pessoas)
                  </span>
                  <div className="flex items-baseline gap-1 mt-0.5">
                    <span className="text-xl font-black font-mono text-sky-800">
                      R$ {activeUmbrella.billClosing.amountPerPerson.toFixed(2).replace('.', ',')}
                    </span>
                    <span className="text-xs text-slate-700 font-mono font-semibold">/ cada pessoa</span>
                  </div>
                  <span className="text-xs text-slate-700 font-medium block mt-0.5">
                    Total: R$ {activeUmbrella.billClosing.totalAmount.toFixed(2).replace('.', ',')} · {activeUmbrella.billClosing.tipIncluded ? 'Com 10% de serviço' : 'Sem taxa de serviço'}
                  </span>
                </div>
              ) : (
                <>
                  <div className="flex justify-between text-slate-800 font-medium">
                    <span>Subtotal consumido:</span>
                    <span className="font-mono font-bold">
                      R$ {activeUmbrella.billClosing.subtotal.toFixed(2).replace('.', ',')}
                    </span>
                  </div>
                  <div className="flex justify-between text-slate-800 font-medium">
                    <span>Taxa de serviço 10%:</span>
                    <span className="font-mono font-bold">
                      {activeUmbrella.billClosing.tipIncluded
                        ? `+ R$ ${activeUmbrella.billClosing.tipAmount.toFixed(2).replace('.', ',')} (Aceita)`
                        : 'Não incluída (R$ 0,00)'}
                    </span>
                  </div>
                  <div className="pt-1.5 border-t border-slate-200 flex justify-between font-bold text-slate-950">
                    <span>Total a Cobrar:</span>
                    <span className="text-sm font-mono text-sky-800">
                      R$ {activeUmbrella.billClosing.totalAmount.toFixed(2).replace('.', ',')}
                    </span>
                  </div>
                </>
              )}
            </div>

            <div className="flex flex-col gap-2 pt-1">
              {cancelError && (
                <div
                  role="alert"
                  data-testid="cancel-closing-error"
                  className="p-2.5 bg-rose-50 border-2 border-rose-300 rounded-xl text-xs text-rose-950 font-semibold flex items-center justify-between gap-2"
                >
                  <span>{cancelError}</span>
                  <button
                    type="button"
                    onClick={() => setCancelError(null)}
                    aria-label="Fechar aviso de erro"
                    className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-900 font-bold flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    ✕
                  </button>
                </div>
              )}
              <button
                type="button"
                data-testid="cancel-closing-btn"
                onClick={handleCancelClosing}
                disabled={isCanceling}
                className="w-full min-h-[44px] py-2.5 rounded-xl bg-white hover:bg-slate-50 active:scale-[0.98] text-slate-900 text-sm font-bold border-2 border-slate-300 shadow-2xs transition-all disabled:bg-slate-200 disabled:text-slate-700 flex items-center justify-center gap-2 cursor-pointer"
              >
                {isCanceling ? (
                  <>
                    <div className="w-4 h-4 border-2 border-slate-700 border-t-transparent rounded-full animate-spin" />
                    <span>Cancelando solicitação...</span>
                  </>
                ) : (
                  <span>Cancelar Solicitação de Fechamento</span>
                )}
              </button>
            </div>
          </div>
        )}

        {/* STATE 2: CLOSING ACCEPTED BY KIOSK (Attendant en route to umbrella) */}
        {activeUmbrella.billClosing?.status === 'aceito_em_deslocamento' && (
          <div className="p-4 bg-emerald-50 border-2 border-emerald-500 rounded-2xl text-slate-900 shadow-md space-y-3 animate-fade-in">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-emerald-700 text-white flex items-center justify-center shrink-0 shadow-xs animate-bounce">
                <Footprints className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-200 text-emerald-950 text-xs font-bold uppercase tracking-wider mb-1">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-800" />
                  Fechamento Aceito pelo Quiosque!
                </div>
                <h4 className="text-sm font-bold text-slate-950 leading-tight">
                  Atendente a Caminho do seu Guarda-Sol
                </h4>
                <p className="text-xs text-slate-800 font-medium mt-1 leading-snug">
                  O atendente{' '}
                  <strong className="text-emerald-950">
                    {activeUmbrella.billClosing.attendantName || 'Tiago Silva'}
                  </strong>{' '}
                  já está se deslocando até o <strong>Guarda-Sol #{activeUmbrella.umbrellaNumber}</strong> para efetuar a cobrança presencial.
                </p>
              </div>
            </div>

            {/* Travel and payment summary */}
            <div className="p-3 bg-white rounded-xl border-2 border-emerald-300 text-xs space-y-2">
              <div className="flex items-center justify-between text-slate-800 font-medium">
                <span className="flex items-center gap-1.5">
                  <Clock className="w-4 h-4 text-emerald-700" />
                  <span>Previsão de chegada na areia:</span>
                </span>
                <span className="font-bold text-emerald-800">~2 a 3 minutos</span>
              </div>
              <div className="flex items-center justify-between text-slate-800 font-medium">
                <span>Total a debitar:</span>
                <span className="font-mono font-bold text-slate-950">
                  {activeUmbrella.billClosing.peopleCount > 1
                    ? `R$ ${activeUmbrella.billClosing.amountPerPerson.toFixed(2).replace('.', ',')} / pessoa (${activeUmbrella.billClosing.peopleCount}x)`
                    : `R$ ${activeUmbrella.billClosing.totalAmount.toFixed(2).replace('.', ',')}`}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-slate-700 pt-1.5 border-t border-slate-200">
                <span className="font-bold text-slate-800">Cobrança: Na Maquininha do Quiosque</span>
                <span className="text-emerald-800 font-bold">
                  {activeUmbrella.billClosing.tipIncluded ? '10% de serviço incluso' : 'Sem taxa 10%'}
                </span>
              </div>
              <p className="text-xs text-slate-700 font-medium leading-snug pt-0.5">
                💳 O atendente trará a maquininha do quiosque para você pagar na areia (crédito, débito ou Pix).
              </p>
            </div>

            <div className="pt-1 space-y-2">
              {cancelError && (
                <div
                  role="alert"
                  data-testid="cancel-closing-error"
                  className="p-2.5 bg-rose-50 border-2 border-rose-300 rounded-xl text-xs text-rose-950 font-semibold flex items-center justify-between gap-2"
                >
                  <span>{cancelError}</span>
                  <button
                    type="button"
                    onClick={() => setCancelError(null)}
                    aria-label="Fechar aviso de erro"
                    className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-900 font-bold flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    ✕
                  </button>
                </div>
              )}
              <div className="p-3 bg-white rounded-xl border-2 border-emerald-400 text-xs text-emerald-950 flex items-center gap-2.5">
                <Lock className="w-4 h-4 text-emerald-800 shrink-0" />
                <span className="font-semibold">
                  Fechamento aceito e confirmado pelo quiosque. O atendente já está a caminho com a maquininha física.
                </span>
              </div>
            </div>
          </div>
        )}

        {/* STATE 3: PAYMENT COMPLETED */}
        {activeUmbrella.billClosing?.status === 'cobrado_concluido' && (
          <div className="p-4 bg-emerald-50 border-2 border-emerald-400 rounded-2xl text-slate-900 shadow-sm space-y-3 animate-fade-in">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-emerald-700 text-white flex items-center justify-center shrink-0">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <div>
                <h4 className="text-sm font-bold text-emerald-950">
                  Conta Encerrada & Paga com Sucesso!
                </h4>
                <p className="text-xs font-medium text-emerald-900 mt-0.5">
                  Cobrança de R${' '}
                  {activeUmbrella.billClosing.totalAmount.toFixed(2).replace('.', ',')} finalizada pelo atendente{' '}
                  {activeUmbrella.billClosing.attendantName || 'do quiosque'}.
                </p>
              </div>
            </div>

            <div className="p-3 bg-white rounded-xl border-2 border-emerald-300 text-xs space-y-1 font-mono">
              <div className="flex justify-between text-slate-800">
                <span>Comanda:</span>
                <span>GS #{activeUmbrella.umbrellaNumber} · {activeUmbrella.customerName}</span>
              </div>
              <div className="flex justify-between gap-2 text-slate-800">
                <span className="shrink-0">Meio de Pagamento:</span>
                <span className="text-right">
                  Maquininha do Quiosque ·{' '}
                  {formatPosPaymentBreakdown(
                    activeUmbrella.billClosing.paymentEntries,
                    activeUmbrella.billClosing.paymentMethod
                  )}
                </span>
              </div>
              <div className="flex justify-between text-slate-800">
                <span>Serviço 10%:</span>
                <span>{activeUmbrella.billClosing.tipIncluded ? 'Incluído' : 'Não cobrado'}</span>
              </div>
              <div className="flex justify-between font-bold text-slate-950 pt-1 border-t border-slate-200">
                <span>Total Pago:</span>
                <span>R$ {activeUmbrella.billClosing.totalAmount.toFixed(2).replace('.', ',')}</span>
              </div>
            </div>
          </div>
        )}

        {!isComandaOpen ? (
          <div className="p-3 bg-amber-50 border-2 border-amber-300 rounded-xl text-xs font-semibold text-amber-950 flex flex-wrap items-center justify-between gap-3">
            <span>Abra uma comanda no guarda-sol para acompanhar entregas e solicitar o fechamento.</span>
            {onNavigateToCheckIn && (
              <button
                type="button"
                onClick={onNavigateToCheckIn}
                className="min-h-[44px] px-4 py-2 bg-[#0284C7] hover:bg-[#0369A1] text-white rounded-xl text-sm font-bold shrink-0 whitespace-nowrap cursor-pointer"
              >
                Abrir Comanda
              </button>
            )}
          </div>
        ) : !activeUmbrella.billClosing && (
          <div className="space-y-2 pt-1">
            {deliveredOrders.length === 0 ? (
              inProgressOrders.length > 0 ? (
                <div
                  data-testid="open-orders-closing-block"
                  role="alert"
                  className="p-3 bg-amber-50 border-2 border-amber-300 rounded-xl text-xs text-amber-950 font-semibold leading-snug space-y-1"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <span>{openOrdersBlockMessage}</span>
                  </div>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={!isAuthorizedDevice}
                    onClick={() => setIsZeroClosingConfirmOpen(true)}
                    className={`w-full min-h-[52px] px-4 py-3 rounded-2xl text-sm font-bold flex items-center justify-center gap-2.5 active:scale-[0.98] transition-all shadow-sm cursor-pointer ${
                      !isAuthorizedDevice
                        ? 'bg-slate-200 text-slate-700 border-2 border-slate-300 cursor-not-allowed shadow-none'
                        : 'bg-slate-900 hover:bg-slate-800 text-white shadow-slate-900/10'
                    }`}
                  >
                    <LogOut className={`w-5 h-5 ${!isAuthorizedDevice ? 'text-slate-600' : 'text-amber-300'}`} />
                    <span>
                      {!isAuthorizedDevice && isComandaOpen
                        ? 'Bloqueado: Restrito ao Celular Titular'
                        : 'Encerrar comanda sem consumo'}
                    </span>
                  </button>
                  <p className="text-xs text-slate-700 font-medium text-center leading-snug">
                    Como não existem pedidos entregues nesta comanda, o encerramento é solicitado sem necessidade de pagamento.
                  </p>
                </>
              )
            ) : (
              <>
                {(hasOpenOrders || closingRequestError) && (
                  <div
                    data-testid="open-orders-closing-block"
                    role="alert"
                    className="p-3 bg-amber-50 border-2 border-amber-300 rounded-xl text-xs text-amber-950 font-semibold leading-snug flex items-start gap-2"
                  >
                    <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <span>{openOrdersBlockMessage || closingRequestError}</span>
                  </div>
                )}
                <button
                  type="button"
                  disabled={paymentMethod === 'cash_attempt' || !isAuthorizedDevice || hasOpenOrders}
                  onClick={handleOpenCloseModal}
                  className={`w-full min-h-[52px] px-4 py-3 rounded-2xl text-sm font-bold flex items-center justify-center gap-2.5 active:scale-[0.98] transition-all shadow-sm cursor-pointer ${
                    paymentMethod === 'cash_attempt' || !isAuthorizedDevice || hasOpenOrders
                      ? 'bg-slate-200 text-slate-700 border-2 border-slate-300 cursor-not-allowed shadow-none'
                      : 'bg-[#0F172A] hover:bg-slate-800 text-white shadow-slate-900/10'
                  }`}
                >
                  <Receipt className={`w-5 h-5 ${paymentMethod === 'cash_attempt' || !isAuthorizedDevice || hasOpenOrders ? 'text-slate-600' : 'text-sky-300'}`} />
                  <span>
                    {!isAuthorizedDevice && isComandaOpen
                      ? 'Bloqueado: Restrito ao Celular Titular'
                      : hasOpenOrders
                      ? `Aguarde ${inProgressOrders.length} ${inProgressOrders.length === 1 ? 'pedido em aberto' : 'pedidos em aberto'}`
                      : 'Fechar Conta'}
                  </span>
                </button>
                <p className="text-xs text-slate-700 font-medium text-center leading-snug">
                  Ao fechar, o atendente virá até o seu guarda-sol com a maquininha para efetuar o pagamento.
                </p>
              </>
            )}
          </div>
        )}
      </div>

      {/* 10% Service Fee Option & Bill Checkout Modal — nunca renderiza após fechamento solicitado/aceito/encerrado */}
      {isClosingModalOpen && !isClosingActiveOrLocked && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in">
          <div
            className="w-full max-w-sm bg-white rounded-3xl shadow-2xl border-2 border-slate-300 overflow-hidden text-slate-900 flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="px-5 py-4 border-b-2 border-slate-200 flex items-center justify-between gap-2 bg-sky-50">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[#0284C7] text-white flex items-center justify-center shrink-0 shadow-xs">
                  <Receipt className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900">
                    Fechamento da Conta
                  </h3>
                  <p className="text-xs font-medium text-slate-700 break-words">
                    Guarda-Sol #{activeUmbrella.umbrellaNumber} · {activeUmbrella.customerName}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsClosingModalOpen(false)}
                aria-label="Fechar"
                className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-slate-200 hover:bg-slate-300 text-slate-900 flex items-center justify-center shrink-0 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Content */}
            <div className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
              {/* Consumption Subtotal Box */}
              <div className="p-3.5 rounded-2xl bg-slate-100 border-2 border-slate-300 flex items-center justify-between text-xs">
                <span className="text-slate-800 font-bold">Subtotal dos Consumos</span>
                <span className="font-mono font-black text-slate-950 text-base">
                  R$ {subtotal.toFixed(2).replace('.', ',')}
                </span>
              </div>

              {/* STEP 1: BILL SPLITTING (Requirement 3: Appears when requesting account closure, before sending to kiosk) */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                  <Users className="w-4 h-4 text-[#0284C7] shrink-0" />
                  <h4>1. Deseja dividir a conta por pessoas?</h4>
                </div>
                <p className="text-xs text-slate-700 font-medium leading-snug">
                  Escolha se o pagamento será integral em uma única cobrança ou se a conta será dividida entre amigos no guarda-sol.
                </p>

                <div className="grid grid-cols-2 gap-2 pt-1">
                  {/* Option: No Split */}
                  <button
                    type="button"
                    onClick={() => setShouldSplitBill(false)}
                    className={`min-h-[60px] p-3 rounded-2xl border-2 text-left transition-all cursor-pointer ${
                      !shouldSplitBill
                        ? 'border-[#0284C7] bg-sky-50 ring-2 ring-[#0284C7]/25 shadow-xs'
                        : 'border-slate-300 bg-white hover:bg-slate-100'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <div
                        className={`w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                          !shouldSplitBill ? 'bg-[#0284C7] text-white' : 'border-2 border-slate-400'
                        }`}
                      >
                        {!shouldSplitBill && <Check className="w-3 h-3" />}
                      </div>
                      <span className="font-bold text-sm text-slate-900">Não dividir</span>
                    </div>
                    <p className="text-xs font-medium text-slate-700 mt-1 pl-7 leading-tight">
                      Conta única (1 pagador)
                    </p>
                  </button>

                  {/* Option: Split */}
                  <button
                    type="button"
                    onClick={() => setShouldSplitBill(true)}
                    className={`min-h-[60px] p-3 rounded-2xl border-2 text-left transition-all cursor-pointer ${
                      shouldSplitBill
                        ? 'border-[#0284C7] bg-sky-50 ring-2 ring-[#0284C7]/25 shadow-xs'
                        : 'border-slate-300 bg-white hover:bg-slate-100'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <div
                        className={`w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                          shouldSplitBill ? 'bg-[#0284C7] text-white' : 'border-2 border-slate-400'
                        }`}
                      >
                        {shouldSplitBill && <Check className="w-3 h-3" />}
                      </div>
                      <span className="font-bold text-sm text-slate-900">Sim, dividir</span>
                    </div>
                    <p className="text-xs font-medium text-slate-700 mt-1 pl-7 leading-tight">
                      Dividir por pessoas
                    </p>
                  </button>
                </div>

                {/* Number of people selector when splitting */}
                {shouldSplitBill && (
                  <div className="p-3 bg-slate-100 border-2 border-slate-300 rounded-2xl space-y-2.5 animate-fade-in">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-slate-800">Dividir igualmente por:</span>
                      <span className="font-mono font-black text-[#0369A1]">
                        {effectivePeopleCount} pessoas
                      </span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {[2, 3, 4, 5, 6, 8, 10].map((num) => (
                        <button
                          key={num}
                          type="button"
                          onClick={() => setSplitPeopleCount(num)}
                          className={`min-h-[44px] py-2 px-2 rounded-xl text-xs font-mono font-bold transition-all cursor-pointer ${
                            splitPeopleCount === num
                              ? 'bg-slate-900 text-white shadow-xs'
                              : 'bg-white text-slate-900 border-2 border-slate-300 hover:bg-slate-200'
                          }`}
                        >
                          {num} {num === 1 ? 'pes.' : 'pessoas'}
                        </button>
                      ))}
                    </div>
                    <div className="pt-1 text-xs text-slate-800 text-center font-mono font-medium">
                      Subtotal por pessoa: <strong className="text-slate-950">R$ {(subtotal / effectivePeopleCount).toFixed(2).replace('.', ',')}</strong>
                    </div>
                  </div>
                )}
              </div>

              {/* STEP 2: 10% SERVICE FEE (Requirement 1 & 2) */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                  <Percent className="w-4 h-4 text-[#0284C7] shrink-0" />
                  <h4>2. Taxa de Serviço de 10% (Garçom & Atendimento)</h4>
                </div>
                <p className="text-xs text-slate-700 font-medium leading-snug">
                  Deseja acrescentar a taxa de serviço de 10% aos consumos? A taxa é opcional e destinada aos garçons do quiosque.
                </p>

                <div className="grid grid-cols-1 gap-2 pt-1">
                  {/* Option: Accept 10% */}
                  <button
                    type="button"
                    onClick={() => setServiceFeeChoice('accept')}
                    className={`min-h-[56px] p-3.5 rounded-2xl border-2 text-left transition-all cursor-pointer ${
                      serviceFeeChoice === 'accept'
                        ? 'border-[#0284C7] bg-sky-50 ring-2 ring-[#0284C7]/25 shadow-xs'
                        : 'border-slate-300 bg-white hover:bg-slate-100'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <div
                          className={`w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                            serviceFeeChoice === 'accept'
                              ? 'bg-[#0284C7] text-white'
                              : 'border-2 border-slate-400'
                          }`}
                        >
                          {serviceFeeChoice === 'accept' && <Check className="w-3 h-3" />}
                        </div>
                        <span className="font-bold text-sm text-slate-900">
                          Sim, acrescentar 10% de serviço
                        </span>
                      </div>
                      <span className="text-xs font-mono font-black text-[#0369A1] shrink-0">
                        + R$ {(subtotal * 0.1).toFixed(2).replace('.', ',')}
                      </span>
                    </div>
                    <p className="text-xs font-medium text-slate-700 mt-1 pl-7 leading-snug">
                      Acrescenta 10% no valor total da conta. Total com taxa: <strong className="text-slate-950">R$ {(subtotal * 1.1).toFixed(2).replace('.', ',')}</strong>
                    </p>
                  </button>

                  {/* Option: Deny 10% */}
                  <button
                    type="button"
                    onClick={handleSelectSkipServiceFee}
                    className={`min-h-[56px] p-3.5 rounded-2xl border-2 text-left transition-all cursor-pointer ${
                      serviceFeeChoice === 'deny'
                        ? 'border-[#0284C7] bg-sky-50 ring-2 ring-[#0284C7]/25 shadow-xs'
                        : 'border-slate-300 bg-white hover:bg-slate-100'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <div
                          className={`w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                            serviceFeeChoice === 'deny'
                              ? 'bg-[#0284C7] text-white'
                              : 'border-2 border-slate-400'
                          }`}
                        >
                          {serviceFeeChoice === 'deny' && <Check className="w-3 h-3" />}
                        </div>
                        <span className="font-bold text-sm text-slate-900">
                          Não, manter sem taxa de serviço
                        </span>
                      </div>
                      <span className="text-xs font-mono font-bold text-slate-700 shrink-0">
                        R$ 0,00
                      </span>
                    </div>
                    <p className="text-xs font-medium text-slate-700 mt-1 pl-7 leading-snug">
                      Mantém o valor total exato dos consumos: <strong className="text-slate-950">R$ {subtotal.toFixed(2).replace('.', ',')}</strong>
                    </p>
                  </button>
                </div>
              </div>

              {/* STEP 3: FINANCIAL RECAP BEFORE SENDING TO KIOSK */}
              {shouldSplitBill ? (
                <div className="p-4 rounded-2xl bg-slate-900 border-2 border-slate-700 text-white space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-sky-300 uppercase tracking-wider">
                      Resumo Simplificado da Conta
                    </span>
                    <span className="text-xs px-2.5 py-0.5 rounded-full bg-sky-700 text-white font-mono font-bold shrink-0">
                      {effectivePeopleCount} pessoas
                    </span>
                  </div>

                  <div>
                    <span className="text-xs font-bold text-slate-200 uppercase block tracking-wider">
                      Valor a Pagar por Pessoa
                    </span>
                    <div className="flex items-baseline gap-1 mt-0.5">
                      <span className="text-3xl font-black font-mono text-white tracking-tight">
                        R$ {modalAmountPerPerson.toFixed(2).replace('.', ',')}
                      </span>
                      <span className="text-xs text-slate-200 font-mono">/ cada pessoa</span>
                    </div>
                    <span className="text-xs text-slate-200 font-medium block mt-1">
                      Total da conta: R$ {modalTotalAmount.toFixed(2).replace('.', ',')}{' '}
                      ({serviceFeeChoice === 'accept' ? 'inclui 10% de taxa' : 'sem taxa de serviço'})
                    </span>
                  </div>

                  {/* Opção Conferir Conta dentro do modal */}
                  <div className="pt-2 border-t border-slate-700">
                    <button
                      type="button"
                      onClick={() => setIsModalExtratoOpen((prev) => !prev)}
                      className="w-full min-h-[44px] py-2.5 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 text-sky-200 text-xs font-bold flex items-center justify-between transition-colors cursor-pointer"
                    >
                      <span className="flex items-center gap-1.5">
                        <Receipt className="w-4 h-4" />
                        <span>Conferir conta (ver extrato de consumos)</span>
                      </span>
                      <ChevronDown
                        className={`w-4 h-4 transition-transform duration-200 ${
                          isModalExtratoOpen ? 'rotate-180' : ''
                        }`}
                      />
                    </button>

                    {isModalExtratoOpen && (
                      <div className="mt-2 p-3 rounded-xl bg-slate-950 border-2 border-slate-700 divide-y divide-slate-800 text-xs text-slate-100 max-h-44 overflow-y-auto animate-fade-in">
                        {deliveredOrders.map((ord) => (
                          <div key={ord.id} className="py-2 flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <span className="font-bold font-mono text-white">{ord.quantity}x</span> {ord.name}
                              <span className="block text-xs text-slate-300">{ord.timestamp}</span>
                            </div>
                            <span className="font-mono font-bold text-white shrink-0">
                              R$ {(ord.unitPrice * ord.quantity).toFixed(2).replace('.', ',')}
                            </span>
                          </div>
                        ))}
                        <div className="pt-2 flex justify-between font-bold text-xs text-white">
                          <span>Subtotal dos itens:</span>
                          <span className="font-mono">R$ {subtotal.toFixed(2).replace('.', ',')}</span>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="p-4 rounded-2xl bg-slate-900 border-2 border-slate-700 text-white space-y-2">
                  <div className="flex items-center justify-between text-xs text-slate-200">
                    <span>Subtotal consumido:</span>
                    <span className="font-mono font-bold text-white">R$ {subtotal.toFixed(2).replace('.', ',')}</span>
                  </div>
                  <div className="flex items-center justify-between text-xs text-slate-200">
                    <span>Divisão da conta:</span>
                    <span className="font-semibold text-slate-100">
                      Não dividida (1 pessoa)
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-xs text-slate-200">
                    <span>Taxa de serviço (10%):</span>
                    <span className={`font-mono font-bold ${serviceFeeChoice === 'accept' ? 'text-emerald-300' : 'text-slate-100'}`}>
                      {serviceFeeChoice === 'accept'
                        ? `+ R$ ${(subtotal * 0.1).toFixed(2).replace('.', ',')}`
                        : 'R$ 0,00 (Não incluído)'}
                    </span>
                  </div>
                  <div className="pt-2 border-t border-slate-700 flex items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-bold text-slate-200 uppercase tracking-wider block">
                        Total Final a Pagar
                      </span>
                      <span className="text-xs text-slate-300 font-mono">
                        Pagamento total (1 pagador)
                      </span>
                    </div>
                    <span className="text-2xl font-mono font-black text-white">
                      R$ {modalTotalAmount.toFixed(2).replace('.', ',')}
                    </span>
                  </div>
                </div>
              )}

              {/* Payment Details */}
              <div className="p-3 rounded-xl bg-slate-100 border-2 border-slate-300 text-xs text-slate-800 flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-bold">
                  <CreditCard className="w-4 h-4 text-[#0284C7] shrink-0" />
                  <span>Maquininha do Quiosque na areia</span>
                </span>
                <span className="font-mono text-xs text-emerald-800 font-bold shrink-0">Crédito, Débito ou Pix</span>
              </div>

              {/* Notice before notifying kiosk */}
              <p className="text-xs text-slate-700 font-medium text-center leading-snug">
                Ao confirmar, o quiosque será notificado com os dados da divisão e taxa para despachar um atendente disponível até a sua cadeira para efetuar a cobrança.
              </p>

              {/* Modal Action Buttons */}
              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  disabled={isSubmittingClosingRequest}
                  onClick={handleConfirmCloseBill}
                  className={`w-full min-h-[48px] px-4 py-2.5 rounded-xl text-sm font-bold flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer ${
                    isSubmittingClosingRequest
                      ? 'bg-slate-200 text-slate-700 border-2 border-slate-300 cursor-not-allowed'
                      : 'bg-[#0284C7] hover:bg-[#0369A1] active:scale-[0.98] text-white'
                  }`}
                >
                  <Send className="w-4 h-4 shrink-0" />
                  <span>
                    {isSubmittingClosingRequest
                      ? 'Validando pedidos e enviando...'
                      : `Confirmar e Enviar Solicitação para o Quiosque (R$ ${modalTotalAmount.toFixed(2).replace('.', ',')})`}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setIsClosingModalOpen(false)}
                  className="w-full min-h-[44px] py-2.5 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-900 text-sm font-bold transition-colors cursor-pointer"
                >
                  Cancelar / Voltar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Confirmação — Encerramento Sem Consumo */}
      {isZeroClosingConfirmOpen && !isClosingActiveOrLocked && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in">
          <div
            className="w-full max-w-sm bg-white rounded-3xl shadow-2xl border-2 border-slate-300 overflow-hidden text-slate-900 flex flex-col p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-12 h-12 rounded-2xl bg-amber-100 border-2 border-amber-300 text-amber-900 flex items-center justify-center mx-auto">
              <LogOut className="w-6 h-6" />
            </div>

            <div className="text-center space-y-2">
              <h3 className="text-base font-black text-slate-900">
                Encerrar comanda sem consumo?
              </h3>
              <p className="text-sm text-slate-700 font-medium leading-relaxed">
                Você deseja encerrar esta comanda? Como não existem pedidos, nenhum pagamento será necessário.
              </p>
              <div className="p-3 bg-slate-100 rounded-2xl border-2 border-slate-300 flex items-center justify-between text-xs font-mono font-bold text-slate-800">
                <span>Total a Pagar:</span>
                <span className="text-emerald-800 text-base font-black">R$ 0,00</span>
              </div>
            </div>

            <div className="space-y-2 pt-2">
              <button
                type="button"
                disabled={isSubmittingZeroClosing}
                onClick={handleConfirmZeroClosing}
                className={`w-full min-h-[48px] py-3 px-4 rounded-xl font-black text-sm flex items-center justify-center gap-2 transition-all shadow-sm ${
                  isSubmittingZeroClosing
                    ? 'bg-slate-200 text-slate-700 border-2 border-slate-300 cursor-not-allowed'
                    : 'bg-slate-900 hover:bg-slate-800 text-white cursor-pointer active:scale-98'
                }`}
              >
                {isSubmittingZeroClosing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Enviando solicitação...</span>
                  </>
                ) : (
                  <span>Sim, encerrar comanda</span>
                )}
              </button>

              <button
                type="button"
                disabled={isSubmittingZeroClosing}
                onClick={() => setIsZeroClosingConfirmOpen(false)}
                className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-slate-200 hover:bg-slate-300 disabled:bg-slate-200 disabled:text-slate-600 text-slate-900 font-bold text-sm cursor-pointer transition-colors"
              >
                Voltar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Conscientização — Não pagar os 10% de taxa de serviço */}
      {isSkipServiceFeeConfirmOpen && !isClosingActiveOrLocked && (
        <div
          className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in"
          role="dialog"
          aria-modal="true"
          aria-labelledby="skip-service-fee-title"
          data-testid="skip-service-fee-confirm-modal"
        >
          <div
            className="w-full max-w-sm bg-white rounded-3xl shadow-2xl border-2 border-slate-300 overflow-hidden text-slate-900 flex flex-col p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-12 h-12 rounded-2xl bg-rose-50 border-2 border-rose-200 text-rose-600 flex items-center justify-center mx-auto">
              <Heart className="w-6 h-6" />
            </div>

            <div className="text-center space-y-2">
              <h3 id="skip-service-fee-title" className="text-base font-black text-slate-900">
                Deseja continuar sem os 10%?
              </h3>
              <p
                data-testid="skip-service-fee-message"
                className="text-sm text-slate-700 font-medium leading-relaxed"
              >
                Os 10% de serviço valorizam o trabalho de nossa equipe e reconhecem a dedicação de quem cuida do seu atendimento. Sua contribuição faz a diferença! ❤️
              </p>
            </div>

            <div className="space-y-2 pt-1">
              <button
                type="button"
                data-testid="skip-service-fee-back-accept"
                onClick={handleAcceptServiceFeeFromConfirm}
                className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-emerald-700 hover:bg-emerald-800 active:scale-[0.98] text-white font-black text-sm flex items-center justify-center gap-2 transition-all shadow-sm cursor-pointer"
              >
                <Heart className="w-4 h-4 shrink-0" />
                <span>Voltar e pagar 10%</span>
              </button>

              <button
                type="button"
                data-testid="skip-service-fee-continue"
                onClick={handleContinueWithoutServiceFee}
                className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-slate-200 hover:bg-slate-300 active:scale-[0.98] text-slate-900 font-bold text-sm transition-colors cursor-pointer"
              >
                Continuar sem pagar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
