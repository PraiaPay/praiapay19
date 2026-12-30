import React, { useState } from 'react';
import {
  ArrowLeft,
  Receipt,
  User,
  Clock,
  CheckCircle2,
  AlertTriangle,
  RotateCcw,
  Loader2,
  PackageCheck,
  FileText,
  DollarSign,
  Smartphone,
  ArrowLeftRight,
} from 'lucide-react';
import { KioskProfile, UmbrellaSession, OrderItemEntry } from '../../data/kiosksData';
import { formatOrderTime } from '../../utils/brazilTime';
import {
  CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE,
  formatOpenOrdersClosingErrorMessage,
  isBillableOrderStatus,
  isOpenOrderStatus,
  isValidClientBillClosingUi,
} from '../../server/utils/financialMath';
import { getSessionScopedOrders, matchesUmbrellaNumber } from '../../utils/clientOrderSelectors';

interface KioskComandaDetailsScreenProps {
  umbrellaNumber: number;
  activeKiosk: KioskProfile;
  onBack: () => void;
  onStartConferencia: (umbrellaNumber: number) => void;
  onAcceptClosing?: (umbrellaNumber: number, attendantId: string) => void;
  onReleaseUmbrella?: (umbrellaNumber: number) => void;
  onTransferUmbrella?: (
    fromUmbrellaNumber: number,
    toUmbrellaNumber: number,
    reason?: string
  ) => Promise<void> | void;
  onUmbrellaTransferred?: (newUmbrellaNumber: number) => void;
}

export const KioskComandaDetailsScreen: React.FC<KioskComandaDetailsScreenProps> = ({
  umbrellaNumber,
  activeKiosk,
  onBack,
  onStartConferencia,
  onAcceptClosing,
  onReleaseUmbrella,
  onTransferUmbrella,
  onUmbrellaTransferred,
}) => {
  const [isReleasing, setIsReleasing] = useState(false);
  const [showReleaseModal, setShowReleaseModal] = useState(false);
  const [releaseErrorMessage, setReleaseErrorMessage] = useState<string | null>(null);
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [selectedTargetUmbrella, setSelectedTargetUmbrella] = useState<number | ''>('');
  const [transferReason, setTransferReason] = useState('');
  const [isTransferring, setIsTransferring] = useState(false);
  const [transferErrorMessage, setTransferErrorMessage] = useState<string | null>(null);

  const umbrellas = Array.isArray(activeKiosk?.umbrellas) ? activeKiosk.umbrellas : [];
  const umbrella = umbrellas.find((u) => u.umbrellaNumber === umbrellaNumber) || umbrellas[0] || {
    umbrellaNumber,
    qrCodeHash: '',
    status: 'Livre',
    customerName: '',
    customerPhone: '',
    securityCode: '',
  };

  const isFree = umbrella.status === 'Livre';
  const hasValidClientClosing = isValidClientBillClosingUi(umbrella.billClosing);
  const isClosing = hasValidClientClosing;
  const closingStatus = hasValidClientClosing ? umbrella.billClosing?.status : undefined;

  // Filtra todos os pedidos da sessão ativa deste guarda-sol
  const sessionOrders: OrderItemEntry[] = isFree
    ? []
    : getSessionScopedOrders(activeKiosk?.orders, umbrella);
  const orders: OrderItemEntry[] = sessionOrders.filter(
    (o) =>
      matchesUmbrellaNumber(o, umbrellaNumber) &&
      isBillableOrderStatus(o.status)
  );
  const openOrders: OrderItemEntry[] = sessionOrders.filter((o) => isOpenOrderStatus(o.status));
  const hasOpenOrders = openOrders.length > 0;
  const openOrdersBlockMessage = hasOpenOrders
    ? formatOpenOrdersClosingErrorMessage(openOrders.length)
    : null;

  const subtotal = orders.reduce((sum, o) => sum + (o.unitPrice * o.quantity), 0);
  const tipIncluded = Boolean(umbrella.billClosing?.tipIncluded ?? true);
  const tipAmount = umbrella.billClosing?.tipAmount !== undefined
    ? umbrella.billClosing.tipAmount
    : subtotal * 0.1;
  const totalWithTip = subtotal + (tipIncluded ? tipAmount : 0);

  const handleConfirmRelease = async () => {
    if (isReleasing || !onReleaseUmbrella) return;
    setIsReleasing(true);
    setReleaseErrorMessage(null);
    try {
      await onReleaseUmbrella(umbrella.umbrellaNumber);
      setShowReleaseModal(false);
      onBack();
    } catch (err: any) {
      const msg = err?.message || 'Falha ao liberar guarda-sol no servidor.';
      setReleaseErrorMessage(msg);
    } finally {
      setIsReleasing(false);
    }
  };

  const totalUmbrellasCapacity = Math.max(
    Number(activeKiosk?.totalUmbrellas || 0),
    ...umbrellas.map((u) => Number(u.umbrellaNumber || 0)),
    0
  );
  const umbrellaByNumber = new Map<number, UmbrellaSession>();
  for (const u of umbrellas) {
    umbrellaByNumber.set(Number(u.umbrellaNumber), u);
  }
  const transferCandidates = Array.from({ length: totalUmbrellasCapacity }, (_, i) => i + 1)
    .filter((num) => num !== umbrella.umbrellaNumber)
    .map((num) => {
      const entry = umbrellaByNumber.get(num);
      const isOccupied = Boolean(entry && entry.status !== 'Livre');
      const isBlocked = Boolean(entry && entry.qrActive === false);
      return {
        umbrellaNumber: num,
        isAvailable: !isOccupied && !isBlocked,
        statusLabel: isBlocked ? 'Bloqueado' : isOccupied ? 'Ocupado' : 'Livre',
      };
    });

  const canTransfer = Boolean(
    !isFree &&
      umbrella.billClosing?.status !== 'cobrado_concluido' &&
      onTransferUmbrella
  );

  const handleConfirmTransfer = async () => {
    if (isTransferring || !onTransferUmbrella || !selectedTargetUmbrella) return;
    setIsTransferring(true);
    setTransferErrorMessage(null);
    try {
      await onTransferUmbrella(
        umbrella.umbrellaNumber,
        Number(selectedTargetUmbrella),
        transferReason.trim() || undefined
      );
      const nextNum = Number(selectedTargetUmbrella);
      setShowTransferModal(false);
      setSelectedTargetUmbrella('');
      setTransferReason('');
      if (onUmbrellaTransferred) {
        onUmbrellaTransferred(nextNum);
      }
    } catch (err: any) {
      setTransferErrorMessage(err?.message || 'Não foi possível concluir a transferência.');
    } finally {
      setIsTransferring(false);
    }
  };

  return (
    <div className="w-full h-full overflow-y-auto bg-slate-100 text-slate-900 p-3 sm:p-4 pb-28 space-y-4 animate-fade-in [scrollbar-gutter:stable]">
      {/* 1. CABEÇALHO DE NAVEGAÇÃO & IDENTIFICAÇÃO DO GUARDA-SOL */}
      <div className="bg-white rounded-3xl p-4 sm:p-5 border-2 border-slate-300 shadow-2xs space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[48px] px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-xs sm:text-sm font-black text-slate-900 active:scale-95 transition-all cursor-pointer flex items-center gap-2 shadow-2xs"
          >
            <ArrowLeft className="w-4 h-4 text-slate-900 stroke-[3]" />
            <span>Voltar ao Painel</span>
          </button>

          {/* Badge de Status Sólido de Alto Contraste */}
          <span
            className={`text-xs font-black px-3.5 py-1.5 rounded-xl uppercase tracking-wider border shadow-2xs ${
              isClosing
                ? 'bg-amber-400 text-amber-950 border-amber-500 animate-pulse'
                : isFree
                ? 'bg-emerald-600 text-white border-emerald-700'
                : 'bg-sky-700 text-white border-sky-800'
            }`}
          >
            {isClosing
              ? closingStatus === 'aceito_em_deslocamento'
                ? 'Garçom na Areia'
                : 'Fechamento Solicitado'
              : isFree
              ? 'Mesa Livre'
              : 'Consumindo'}
          </span>
        </div>

        {/* Card do Guarda-sol */}
        <div className="flex items-center gap-3.5 pt-1 border-t border-slate-200">
          <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl bg-sky-600 text-white font-mono font-black text-2xl sm:text-3xl flex items-center justify-center shrink-0 border-2 border-sky-400 shadow-md">
            #{umbrella.umbrellaNumber}
          </div>

          <div className="flex-1 min-w-0">
            <h2 className="text-base sm:text-xl font-black text-slate-950 leading-tight break-words">
              {isFree ? 'Guarda-sol Disponível' : umbrella.customerName || 'Cliente Praia'}
            </h2>
            <p className="text-xs font-semibold text-slate-600 mt-0.5 flex items-center gap-1">
              <Smartphone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <span>{isFree ? 'Disponível para check-in QR Code' : umbrella.customerPhone || '(11) 98765-4321'}</span>
            </p>
          </div>
        </div>
      </div>

      {/* 2. LISTA EM 1 COLUNA DE PRODUTOS CONSUMIDOS (Rolagem vertical integrada para qualquer quantidade de itens) */}
      <div className="bg-white rounded-3xl p-4 sm:p-5 border-2 border-slate-300 shadow-2xs space-y-3">
        <div className="flex items-center justify-between pb-2 border-b border-slate-200">
          <div className="flex items-center gap-2">
            <PackageCheck className="w-5 h-5 text-sky-700 shrink-0" />
            <h3 className="text-sm sm:text-base font-black text-slate-950 uppercase tracking-wider">
              Itens Consumidos ({orders.length})
            </h3>
          </div>
          {orders.length > 0 && (
            <span className="text-xs font-mono font-black text-slate-600">
              {orders.length} {orders.length === 1 ? 'item' : 'itens'}
            </span>
          )}
        </div>

        {orders.length === 0 ? (
          <div className="p-6 text-center text-slate-500 space-y-1">
            <p className="text-sm font-black text-slate-800">Nenhum item consumido nesta comanda</p>
            <p className="text-xs text-slate-600">Os pedidos realizados pelo cliente aparecerão listados aqui.</p>
          </div>
        ) : (
          <div className="space-y-3 max-h-[380px] sm:max-h-[480px] overflow-y-auto pr-1.5 touch-pan-y [scrollbar-gutter:stable]">
            {orders.map((item, idx) => (
              <div
                key={item.id || idx}
                className="p-3.5 sm:p-4 rounded-2xl bg-slate-50 border-2 border-slate-200 space-y-2.5 shadow-2xs"
              >
                {/* Linha Principal do Produto: Quantidade + Nome + Subtotal */}
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    <span className="w-10 h-10 rounded-xl bg-slate-950 text-white font-mono font-black text-sm flex items-center justify-center shrink-0 shadow-2xs">
                      {item.quantity}x
                    </span>
                    <div className="min-w-0 flex-1">
                      <h4 className="text-base sm:text-lg font-black text-slate-950 leading-snug break-words">
                        {item.name}
                      </h4>
                      <p className="text-xs font-mono font-bold text-slate-600 mt-0.5">
                        R$ {item.unitPrice.toFixed(2).replace('.', ',')} cada
                      </p>
                    </div>
                  </div>

                  <span className="text-base sm:text-lg font-mono font-black text-slate-950 tabular-nums shrink-0">
                    R$ {(item.unitPrice * item.quantity).toFixed(2).replace('.', ',')}
                  </span>
                </div>

                {/* Observações do Pedido (se houver) */}
                {item.notes && item.notes.trim() && (
                  <div className="p-2.5 bg-amber-50 rounded-xl border border-amber-300 text-xs font-bold text-amber-950 flex items-start gap-1.5">
                    <FileText className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-black block text-amber-900">Obs:</span>
                      <span className="break-words">{item.notes}</span>
                    </div>
                  </div>
                )}

                {/* Status do Pedido Individual */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 text-xs">
                  <span className="text-slate-500 font-medium">
                    {item.orderedVia ? `Via ${item.orderedVia}` : 'App Client'} · {formatOrderTime(item.createdAt, item.timestamp) || 'Hoje'}
                  </span>
                  <span className="px-2.5 py-0.5 rounded-lg font-bold text-[11px] bg-slate-200 text-slate-800 border border-slate-300">
                    {item.status}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 4. CARD FINANCEIRO CONSOLIDADO (Destaque para Subtotal, 10% e Total Geral) */}
      <div className="bg-white rounded-3xl p-4 sm:p-5 border-2 border-slate-300 shadow-2xs space-y-3">
        <h3 className="text-xs sm:text-sm font-black text-slate-950 uppercase tracking-wider pb-2 border-b border-slate-200 flex items-center gap-2">
          <DollarSign className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>Resumo Financeiro da Comanda</span>
        </h3>

        <div className="space-y-2 text-xs sm:text-sm">
          <div className="flex justify-between items-center text-slate-700 font-bold">
            <span>Subtotal Consumido (Produtos):</span>
            <span className="font-mono text-sm sm:text-base text-slate-950">
              R$ {subtotal.toFixed(2).replace('.', ',')}
            </span>
          </div>

          <div className="flex justify-between items-center text-slate-700 font-bold">
            <span>Taxa de Serviço (10% Atendimento):</span>
            <span className="font-mono text-sm sm:text-base text-slate-950">
              {tipIncluded ? `+ R$ ${tipAmount.toFixed(2).replace('.', ',')}` : 'R$ 0,00'}
            </span>
          </div>

          {/* Destaque em Caixa Forte para Total Devido */}
          <div className="p-3.5 rounded-2xl bg-emerald-50 border-2 border-emerald-300 flex items-center justify-between gap-2 mt-2">
            <span className="text-xs sm:text-sm font-black text-emerald-950 uppercase tracking-wider">
              Total Devido:
            </span>
            <span className="text-lg sm:text-2xl font-mono font-black text-emerald-950 tabular-nums">
              R$ {totalWithTip.toFixed(2).replace('.', ',')}
            </span>
          </div>
        </div>
      </div>

      {/* 5. AÇÕES PRINCIPAIS (Botões com altura mínima de 48px) */}
      <div className="bg-white rounded-3xl p-4 border-2 border-slate-300 shadow-2xs space-y-2.5">
        {!isFree && hasOpenOrders && (
          <div
            data-testid="kiosk-open-orders-closing-block"
            role="alert"
            className="p-3.5 rounded-2xl bg-amber-50 border-2 border-amber-300 text-amber-950 text-xs font-bold flex items-start gap-2.5"
          >
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <span className="leading-snug">{openOrdersBlockMessage}</span>
          </div>
        )}
        {!isFree && !hasValidClientClosing && (
          <div
            data-testid="kiosk-awaiting-client-closing-notice"
            role="status"
            className="p-3.5 rounded-2xl bg-sky-50 border-2 border-sky-300 text-sky-950 text-xs font-bold flex items-start gap-2.5"
          >
            <Clock className="w-4 h-4 text-sky-700 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <span className="block font-black leading-snug">
                {CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE}
              </span>
              <span className="block font-medium text-sky-900 leading-snug">
                Você pode conferir os itens e valores da conta, mas a finalização só será liberada após o cliente solicitar o fechamento pelo aplicativo.
              </span>
            </div>
          </div>
        )}
        {isClosing ? (
          <button
            type="button"
            disabled={hasOpenOrders}
            onClick={() => onStartConferencia(umbrella.umbrellaNumber)}
            className={`w-full min-h-[52px] py-3 px-4 rounded-2xl text-xs sm:text-sm font-black flex items-center justify-center gap-2 shadow-md transition-all ${
              hasOpenOrders
                ? 'bg-slate-200 text-slate-400 cursor-not-allowed shadow-none'
                : 'bg-emerald-600 hover:bg-emerald-500 text-white active:scale-95 cursor-pointer'
            }`}
          >
            <Receipt className="w-5 h-5 stroke-[2.5]" />
            <span>
              {hasOpenOrders
                ? `Fechamento Bloqueado (${openOrders.length} ${openOrders.length === 1 ? 'pedido em aberto' : 'pedidos em aberto'})`
                : 'Iniciar Conferência da Maquininha →'}
            </span>
          </button>
        ) : !isFree ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => onStartConferencia(umbrella.umbrellaNumber)}
              className="min-h-[48px] py-3 px-4 rounded-2xl text-xs sm:text-sm font-black flex items-center justify-center gap-2 shadow-2xs transition-all bg-sky-600 hover:bg-sky-500 text-white active:scale-95 cursor-pointer"
            >
              <Receipt className="w-5 h-5" />
              <span>Conferir Conta</span>
            </button>

            {onReleaseUmbrella && (
              <button
                type="button"
                disabled={isReleasing}
                onClick={() => {
                  setReleaseErrorMessage(null);
                  setShowReleaseModal(true);
                }}
                className="min-h-[48px] py-3 px-4 bg-rose-50 hover:bg-rose-100 border border-rose-300 text-rose-700 rounded-2xl text-xs sm:text-sm font-bold flex items-center justify-center gap-2 active:scale-95 transition-all cursor-pointer disabled:opacity-50"
              >
                <RotateCcw className="w-5 h-5 text-rose-600" />
                <span>Liberar Mesa</span>
              </button>
            )}
          </div>
        ) : (
          <div className="p-3 text-center text-xs font-bold text-slate-600 bg-slate-50 rounded-2xl border border-slate-200">
            Guarda-Sol livre e pronto para recepção de novos clientes.
          </div>
        )}

        {canTransfer && (
          <button
            type="button"
            data-testid="transfer-umbrella-button"
            onClick={() => {
              setTransferErrorMessage(null);
              const firstFree = transferCandidates.find((c) => c.isAvailable);
              setSelectedTargetUmbrella(firstFree ? firstFree.umbrellaNumber : '');
              setTransferReason('');
              setShowTransferModal(true);
            }}
            className="w-full min-h-[48px] py-3 px-4 bg-indigo-50 hover:bg-indigo-100 border-2 border-indigo-300 text-indigo-900 rounded-2xl text-xs sm:text-sm font-black flex items-center justify-center gap-2 active:scale-95 transition-all cursor-pointer"
          >
            <ArrowLeftRight className="w-4 h-4 text-indigo-700 shrink-0" />
            <span>Transferir cliente de guarda-sol</span>
          </button>
        )}

        <button
          type="button"
          onClick={onBack}
          className="w-full min-h-[48px] py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-2xl text-xs sm:text-sm font-bold transition-colors cursor-pointer text-center"
        >
          ← Voltar para a Lista de Comandas
        </button>
      </div>

      {/* MODAL DE CONFIRMAÇÃO DE LIBERAÇÃO DE MESA */}
      {showReleaseModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-xs animate-fade-in">
          <div className="w-full max-w-sm bg-white rounded-3xl p-5 sm:p-6 shadow-2xl border-2 border-slate-300 text-slate-900 space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-rose-100 border border-rose-300 text-rose-700 flex items-center justify-center shrink-0">
                <RotateCcw className="w-6 h-6 stroke-[2.5]" />
              </div>
              <div>
                <h3 className="text-base font-black text-slate-950">
                  Liberar Guarda-Sol #{umbrella.umbrellaNumber}
                </h3>
                <p className="text-xs text-slate-600 font-semibold">
                  Desocupação e limpeza da mesa
                </p>
              </div>
            </div>

            <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-300 text-xs sm:text-sm space-y-2 text-slate-800">
              <p>
                Deseja realmente desocupar o <strong>Guarda-Sol #{umbrella.umbrellaNumber}</strong>?
              </p>
              <p className="text-xs text-slate-600 font-medium leading-relaxed">
                A mesa será marcada como <strong>Livre</strong> e ficará disponível para novo check-in de clientes na praia.
              </p>

              {subtotal > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-1">
                  <div className="flex items-center gap-1.5 font-black text-amber-900">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                    <span>Consumo registrado: R$ {subtotal.toFixed(2).replace('.', ',')}</span>
                  </div>
                  <p className="text-[11px] text-amber-800 leading-snug">
                    Se a conta não foi paga, utilize <strong>"Conferir Conta"</strong> para cobrar na maquininha antes de desocupar.
                  </p>
                </div>
              )}
            </div>

            {releaseErrorMessage && (
              <div className="p-3 rounded-2xl bg-rose-100 border border-rose-300 text-rose-950 text-xs font-bold flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                <div>
                  <strong className="block font-black">Ação Bloqueada</strong>
                  <span className="leading-tight block mt-0.5">{releaseErrorMessage}</span>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                disabled={isReleasing}
                onClick={() => {
                  setShowReleaseModal(false);
                  setReleaseErrorMessage(null);
                }}
                className="min-h-[48px] py-3 px-3 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 font-bold text-xs sm:text-sm transition-colors disabled:opacity-50 cursor-pointer text-center"
              >
                Cancelar
              </button>

              <button
                type="button"
                disabled={isReleasing}
                onClick={handleConfirmRelease}
                className="min-h-[48px] py-3 px-3 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-black text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-xs transition-all disabled:opacity-50 cursor-pointer"
              >
                {isReleasing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Liberando...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4 stroke-[3]" />
                    <span>Confirmar Liberação</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE CONFIRMAÇÃO: TRANSFERIR CLIENTE DE GUARDA-SOL */}
      {showTransferModal && (
        <div
          data-testid="transfer-umbrella-modal"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-xs animate-fade-in"
        >
          <div className="w-full max-w-sm bg-white rounded-3xl p-5 sm:p-6 shadow-2xl border-2 border-slate-300 text-slate-900 space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-indigo-100 border border-indigo-300 text-indigo-700 flex items-center justify-center shrink-0">
                <ArrowLeftRight className="w-6 h-6 stroke-[2.5]" />
              </div>
              <div>
                <h3 className="text-base font-black text-slate-950">
                  Transferir cliente de guarda-sol
                </h3>
                <p className="text-xs text-slate-600 font-semibold">
                  {umbrella.customerName || 'Cliente'} · Origem: #{umbrella.umbrellaNumber}
                </p>
              </div>
            </div>

            <div className="space-y-3 text-xs sm:text-sm">
              <div className="p-3 rounded-2xl bg-slate-50 border border-slate-300 space-y-1">
                <div className="flex items-center justify-between font-bold text-slate-800">
                  <span>Guarda-sol de origem:</span>
                  <span className="font-mono font-black text-slate-950">#{umbrella.umbrellaNumber}</span>
                </div>
                <div className="flex items-center justify-between font-bold text-slate-800">
                  <span>Guarda-sol de destino:</span>
                  <span className="font-mono font-black text-indigo-700">
                    {selectedTargetUmbrella ? `#${selectedTargetUmbrella}` : 'Selecione abaixo'}
                  </span>
                </div>
              </div>

              <div>
                <label className="block text-xs font-black text-slate-900 mb-1.5">
                  Selecionar novo guarda-sol disponível *
                </label>
                <select
                  aria-label="Novo guarda-sol de destino"
                  value={selectedTargetUmbrella}
                  onChange={(e) => {
                    const val = e.target.value ? Number(e.target.value) : '';
                    setSelectedTargetUmbrella(val);
                    setTransferErrorMessage(null);
                  }}
                  className="w-full min-h-[48px] px-3 py-2.5 rounded-xl bg-white border-2 border-slate-300 text-sm font-bold text-slate-950 focus:outline-none focus:border-indigo-600"
                >
                  <option value="">Escolha um guarda-sol livre...</option>
                  {transferCandidates.map((cand) => (
                    <option
                      key={cand.umbrellaNumber}
                      value={cand.umbrellaNumber}
                      disabled={!cand.isAvailable}
                    >
                      Guarda-Sol #{cand.umbrellaNumber} — {cand.statusLabel}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1">
                  Motivo da transferência (opcional)
                </label>
                <input
                  type="text"
                  maxLength={200}
                  value={transferReason}
                  onChange={(e) => setTransferReason(e.target.value)}
                  placeholder="Ex: Cliente solicitou lugar na sombra"
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-white border-2 border-slate-300 text-xs sm:text-sm text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-indigo-600"
                />
              </div>

              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-950 text-xs font-medium leading-snug">
                Todo o consumo, pedidos, valores, taxas, PIN da comanda e PINs de entrega serão preservados integralmente na transferência.
              </div>
            </div>

            {transferErrorMessage && (
              <div className="p-3 rounded-2xl bg-rose-100 border border-rose-300 text-rose-950 text-xs font-bold flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                <div>
                  <strong className="block font-black">Transferência bloqueada</strong>
                  <span className="leading-tight block mt-0.5">{transferErrorMessage}</span>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                disabled={isTransferring}
                onClick={() => {
                  setShowTransferModal(false);
                  setTransferErrorMessage(null);
                }}
                className="min-h-[48px] py-3 px-3 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 font-bold text-xs sm:text-sm transition-colors disabled:opacity-50 cursor-pointer text-center"
              >
                Cancelar
              </button>

              <button
                type="button"
                disabled={isTransferring || !selectedTargetUmbrella}
                onClick={handleConfirmTransfer}
                className="min-h-[48px] py-3 px-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-black text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-xs transition-all disabled:opacity-50 cursor-pointer"
              >
                {isTransferring ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Transferindo...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4 stroke-[3]" />
                    <span>Confirmar Transferência</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
