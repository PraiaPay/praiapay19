import React, { useState } from 'react';
import {
  CheckCircle2,
  AlertTriangle,
  CreditCard,
  ShieldCheck,
  ChevronRight,
  Check,
  AlertOctagon,
  Plus,
  Pencil,
  Trash2,
  Banknote,
} from 'lucide-react';
import {
  KioskProfile,
  PosPaymentEntry,
  PosPaymentModality,
} from '../../data/kiosksData';
import {
  CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE,
  CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE,
  calculateSubtotal,
  calculateServiceFee,
  addMoney,
  toCents,
  fromCents,
  parsePosCurrencyInput,
  formatPosModalityLabel,
  formatPosPaymentBreakdown,
  formatOpenOrdersClosingErrorMessage,
  isBillableOrderStatus,
  isOpenOrderStatus,
  isValidClientBillClosingUi,
  POS_UNDERPAYMENT_ERROR_MESSAGE,
  POS_OVERPAYMENT_ERROR_MESSAGE,
} from '../../server/utils/financialMath';
import { getSessionScopedOrders, matchesUmbrellaNumber } from '../../utils/clientOrderSelectors';

interface WizardPaymentEntry {
  id: string;
  modality: PosPaymentModality;
  amount: number;
  amountCents: number;
}

export interface KioskConferenciaPosDetails {
  posAmountReceived: number;
  subtotal: number;
  posReconciled: boolean;
  paymentEntries: PosPaymentEntry[];
  paymentMethod: PosPaymentModality | 'misto';
}

interface KioskConferenciaWizardProps {
  umbrellaNumber: number;
  activeKiosk: KioskProfile;
  onCancel: () => void;
  onComplete: (
    umbrellaNumber: number,
    posDetails: KioskConferenciaPosDetails
  ) => Promise<void> | void;
}

const MODALITY_OPTIONS: Array<{ value: PosPaymentModality; label: string }> = [
  { value: 'credito', label: 'Crédito' },
  { value: 'debito', label: 'Débito' },
  { value: 'pix', label: 'Pix' },
  { value: 'dinheiro', label: 'Dinheiro' },
];

function formatBrl(value: number): string {
  return Number(value || 0).toFixed(2).replace('.', ',');
}

export const KioskConferenciaWizard: React.FC<KioskConferenciaWizardProps> = ({
  umbrellaNumber,
  activeKiosk,
  onCancel,
  onComplete,
}) => {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [isFinalizing, setIsFinalizing] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Nenhuma modalidade nem valor vem pré-selecionado/pré-preenchido
  const [entries, setEntries] = useState<WizardPaymentEntry[]>([]);
  const [selectedModality, setSelectedModality] = useState<PosPaymentModality | null>(null);
  const [amountInput, setAmountInput] = useState<string>('');
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);

  const umbrellas = activeKiosk?.umbrellas ?? [];
  const umbrella = umbrellas.find((u) => u.umbrellaNumber === umbrellaNumber) || umbrellas[0] || {
    umbrellaNumber,
    qrCodeHash: '',
    status: 'Livre',
    customerName: '',
    customerPhone: '',
    securityCode: '',
  };
  const req = umbrella.billClosing;
  const hasValidClientClosing = isValidClientBillClosingUi(req, {
    expectedClosingType: 'consumo',
  });

  // Calcula subtotal real dos produtos da sessão ativa excluindo pedidos negados, cancelados e arquivados
  const sessionOrders = getSessionScopedOrders(activeKiosk?.orders, umbrella);
  const orders = sessionOrders.filter(
    (o) =>
      matchesUmbrellaNumber(o, umbrellaNumber) &&
      isBillableOrderStatus(o.status)
  );
  const openOrders = sessionOrders.filter((o) => isOpenOrderStatus(o.status));
  const hasOpenOrders = openOrders.length > 0;
  const openOrdersBlockMessage = hasOpenOrders
    ? formatOpenOrdersClosingErrorMessage(openOrders.length)
    : null;
  const calculatedSubtotal = calculateSubtotal(orders.map((o) => ({ unitPrice: o.unitPrice, quantity: o.quantity })));

  const subtotalProdutos = req?.subtotal ?? calculatedSubtotal;
  const tipIncluded = req ? Boolean(req.tipIncluded) : true;
  const tipServico = req ? req.tipAmount : calculateServiceFee(subtotalProdutos, tipIncluded);
  const expectedTotalDue = req ? req.totalAmount : addMoney(subtotalProdutos, tipServico);
  const expectedTotalCents = Math.max(0, toCents(expectedTotalDue));

  const sumInformedCents = entries.reduce((acc, item) => acc + item.amountCents, 0);
  const totalInformed = fromCents(sumInformedCents);
  const remainingCents = Math.max(0, expectedTotalCents - sumInformedCents);
  const excessCents = Math.max(0, sumInformedCents - expectedTotalCents);
  const remainingAmount = fromCents(remainingCents);
  const excessAmount = fromCents(excessCents);

  const isZeroBill = expectedTotalCents === 0;
  const isExactMatch = isZeroBill
    ? entries.length === 0
    : entries.length > 0 && sumInformedCents === expectedTotalCents;
  const isUnderpaid = !isZeroBill && sumInformedCents < expectedTotalCents;
  const isOverpaid = sumInformedCents > expectedTotalCents;

  const summaryPaymentMethod: PosPaymentModality | 'misto' =
    entries.length === 1 ? entries[0].modality : 'misto';

  const appCommissionOnSubtotal = Number(
    (subtotalProdutos * ((activeKiosk.commissionPercentage ?? 2.0) / 100)).toFixed(2)
  );

  // Identificador único gerado para a venda
  const [saleId] = useState<string>(
    umbrella.activeSaleId || `VND-20261017-U${umbrellaNumber}-${Math.floor(1000 + Math.random() * 9000)}`
  );

  const handleSaveEntry = () => {
    if (!selectedModality) {
      setDraftError('Selecione a modalidade de pagamento (Crédito, Débito, Pix ou Dinheiro).');
      return;
    }

    const parsed = parsePosCurrencyInput(amountInput);
    if (!parsed.valid || parsed.amount === null || parsed.amountCents === null) {
      setDraftError(parsed.error || 'Informe um valor positivo válido para esta modalidade.');
      return;
    }

    if (editingEntryId) {
      setEntries((prev) =>
        prev.map((item) =>
          item.id === editingEntryId
            ? {
                ...item,
                modality: selectedModality,
                amount: parsed.amount!,
                amountCents: parsed.amountCents!,
              }
            : item
        )
      );
      setEditingEntryId(null);
    } else {
      const newEntry: WizardPaymentEntry = {
        id: `entry_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        modality: selectedModality,
        amount: parsed.amount,
        amountCents: parsed.amountCents,
      };
      setEntries((prev) => [...prev, newEntry]);
    }

    setSelectedModality(null);
    setAmountInput('');
    setDraftError(null);
    if (errorMessage) setErrorMessage(null);
  };

  const handleStartEditEntry = (entry: WizardPaymentEntry) => {
    setEditingEntryId(entry.id);
    setSelectedModality(entry.modality);
    setAmountInput(entry.amount.toFixed(2).replace('.', ','));
    setDraftError(null);
    if (errorMessage) setErrorMessage(null);
  };

  const handleCancelEditEntry = () => {
    setEditingEntryId(null);
    setSelectedModality(null);
    setAmountInput('');
    setDraftError(null);
  };

  const handleRemoveEntry = (entryId: string) => {
    setEntries((prev) => prev.filter((item) => item.id !== entryId));
    if (editingEntryId === entryId) {
      handleCancelEditEntry();
    }
    if (errorMessage) setErrorMessage(null);
  };

  // Avança para a Etapa 3 somente após confirmação positiva do backend
  const handleProceedToFinalization = async () => {
    if (isFinalizing) return;
    if (!hasValidClientClosing) {
      setErrorMessage(CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE);
      return;
    }
    if (hasOpenOrders) {
      setErrorMessage(openOrdersBlockMessage);
      return;
    }
    if (isUnderpaid) {
      setErrorMessage(POS_UNDERPAYMENT_ERROR_MESSAGE);
      return;
    }
    if (isOverpaid || !isExactMatch) {
      setErrorMessage(POS_OVERPAYMENT_ERROR_MESSAGE);
      return;
    }

    setIsFinalizing(true);
    setErrorMessage(null);

    try {
      const normalizedEntries: PosPaymentEntry[] = entries.map((item) => ({
        modality: item.modality,
        amount: item.amount,
      }));
      await onComplete(umbrellaNumber, {
        posAmountReceived: totalInformed,
        subtotal: subtotalProdutos,
        posReconciled: isExactMatch,
        paymentEntries: normalizedEntries,
        paymentMethod: summaryPaymentMethod,
      });
      // Somente após a confirmação do backend avança para a conclusão
      setStep(3);
    } catch (err: any) {
      // Se ocorrer erro, permanece na tela de conferência e apresenta o erro ao operador
      setErrorMessage(err?.message || 'Falha ao finalizar comanda no servidor.');
    } finally {
      setIsFinalizing(false);
    }
  };

  // Botão Concluir na Etapa 3 (apenas fecha/volta ao painel sem re-registrar)
  const handleCloseAfterCompletion = () => {
    onCancel();
  };

  return (
    <div className="w-full h-full flex flex-col justify-between p-3 sm:p-4 bg-slate-100 text-slate-900 overflow-hidden select-none">
      {/* ========================================================================= */}
      {/* 1. TOPO: INDICADOR DE PROGRESSO DAS 3 ETAPAS (1 TELA POR VEZ)              */}
      {/* ========================================================================= */}
      <div className="shrink-0 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span className="w-8 h-8 rounded-lg bg-emerald-700 text-white font-mono font-bold text-xs flex items-center justify-center shadow-xs shrink-0">
              #{umbrellaNumber}
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-black text-slate-950 leading-tight">
                Fechamento de Comanda
              </h2>
              <p className="text-xs font-semibold text-slate-700 break-words">
                {umbrella.customerName || 'Cliente Praia'}
              </p>
            </div>
          </div>

          {/* Stepper Numérico 1 -> 2 -> 3 */}
          <div className="flex items-center gap-1 shrink-0">
            <span
              className={`w-7 h-7 rounded-full text-xs font-bold flex items-center justify-center transition-all ${
                step === 1
                  ? 'bg-sky-700 text-white font-black ring-2 ring-sky-300'
                  : 'bg-emerald-100 text-emerald-900 border border-emerald-400'
              }`}
            >
              1
            </span>
            <span className={`w-3 h-0.5 ${step > 1 ? 'bg-emerald-500' : 'bg-slate-400'}`} />
            <span
              className={`w-7 h-7 rounded-full text-xs font-bold flex items-center justify-center transition-all ${
                step === 2
                  ? 'bg-sky-700 text-white font-black ring-2 ring-sky-300'
                  : step > 2
                  ? 'bg-emerald-100 text-emerald-900 border border-emerald-400'
                  : 'bg-slate-200 text-slate-700 border border-slate-300'
              }`}
            >
              2
            </span>
            <span className={`w-3 h-0.5 ${step > 2 ? 'bg-emerald-500' : 'bg-slate-400'}`} />
            <span
              className={`w-7 h-7 rounded-full text-xs font-bold flex items-center justify-center transition-all ${
                step === 3
                  ? 'bg-emerald-700 text-white font-black ring-2 ring-emerald-300'
                  : 'bg-slate-200 text-slate-700 border border-slate-300'
              }`}
            >
              3
            </span>
          </div>
        </div>

        {/* Título Oficial Explicativo da Etapa Atual */}
        <div className="p-2.5 bg-white rounded-xl border-2 border-slate-300 flex items-center justify-between gap-2 text-xs font-bold text-slate-900 shadow-2xs">
          <span>
            {step === 1 && 'Etapa 1 de 3: Conferir Pagamento'}
            {step === 2 && 'Etapa 2 de 3: Confirmar Encerramento'}
            {step === 3 && 'Etapa 3 de 3: Finalizar Comanda'}
          </span>
          <span className="text-sky-900 font-mono text-xs font-bold px-2.5 py-0.5 bg-sky-100 border border-sky-300 rounded-md shrink-0">
            {step === 1 ? '1/3' : step === 2 ? '2/3' : '3/3 Concluído'}
          </span>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* 2. ÁREA CENTRAL: CONTEÚDO INDIVIDUAL DE CADA ETAPA                        */}
      {/* ========================================================================= */}
      <div className="flex-1 my-2.5 flex flex-col justify-start min-h-0 space-y-2.5 overflow-y-auto no-scrollbar">
        {/* ===================================================================== */}
        {/* ETAPA 1: CONFERIR PAGAMENTO POR MODALIDADE NA MAQUININHA              */}
        {/* ===================================================================== */}
        {step === 1 && (
          <div className="flex flex-col space-y-2.5 pb-1">
            {!hasValidClientClosing && (
              <div
                data-testid="wizard-client-closing-required-block"
                role="alert"
                className="p-3 bg-sky-100 rounded-2xl border-2 border-sky-400 text-xs font-bold text-sky-950 flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 text-sky-800 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <span className="block font-black leading-snug">
                    {CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE}
                  </span>
                  <span className="block font-medium text-sky-900 leading-snug">
                    Modo consulta: o encerramento e o registro do pagamento serão liberados somente após o cliente solicitar o fechamento pelo aplicativo PraiaPay Cliente.
                  </span>
                </div>
              </div>
            )}
            {hasOpenOrders && (
              <div
                data-testid="wizard-open-orders-closing-block"
                role="alert"
                className="p-3 bg-amber-100 rounded-2xl border-2 border-amber-400 text-xs font-bold text-amber-950 flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
                <span className="leading-snug">{openOrdersBlockMessage}</span>
              </div>
            )}
            {/* Bloco 1: Adicionar / Editar modalidade e valor */}
            <div className="p-3 bg-white rounded-2xl border-2 border-slate-300 shadow-2xs space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label className="text-xs font-black text-slate-900 flex items-center gap-1.5">
                  <CreditCard className="w-4 h-4 text-sky-700 shrink-0" />
                  <span>Forma de Pagamento:</span>
                </label>
                <span className="text-xs text-slate-800 font-bold shrink-0">
                  Total devido: R$ {formatBrl(expectedTotalDue)}
                </span>
              </div>

              {/* Seleção explícita sem pré-seleção (4 modalidades independentes) */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {MODALITY_OPTIONS.map((opt) => {
                  const isSelected = selectedModality === opt.value;
                  const isCash = opt.value === 'dinheiro';
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      data-testid={`pos-modality-${opt.value}`}
                      aria-pressed={isSelected}
                      onClick={() => {
                        setSelectedModality(opt.value);
                        if (draftError) setDraftError(null);
                      }}
                      className={`min-h-[44px] py-2 px-2 rounded-xl text-xs font-bold border-2 transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                        isSelected
                          ? isCash
                            ? 'bg-emerald-700 text-white border-emerald-800 shadow-xs'
                            : 'bg-sky-700 text-white border-sky-800 shadow-xs'
                          : isCash
                          ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-950 border-emerald-300'
                          : 'bg-slate-100 hover:bg-slate-200 text-slate-900 border-slate-300'
                      }`}
                    >
                      {isCash && <Banknote className="w-4 h-4 shrink-0" />}
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>

              {selectedModality === 'dinheiro' && (
                <div
                  data-testid="pos-cash-modality-note"
                  className="p-2 bg-emerald-50 border border-emerald-300 rounded-xl text-[11px] font-semibold text-emerald-950 flex items-center gap-1.5"
                >
                  <Banknote className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                  <span>
                    Pagamento em espécie registrado diretamente como <strong>Dinheiro</strong> — sem gerar cobrança de Pix ou cartão.
                  </span>
                </div>
              )}

              {/* Campo de valor da modalidade (sem valor pré-preenchido) */}
              <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
                <div className="relative flex-1 min-w-[140px]">
                  <span className="absolute left-3 top-3 text-sm font-black text-slate-700 font-mono">
                    R$
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    data-testid="pos-amount-input"
                    value={amountInput}
                    onChange={(e) => {
                      setAmountInput(e.target.value);
                      if (draftError) setDraftError(null);
                      if (errorMessage) setErrorMessage(null);
                    }}
                    placeholder="0,00"
                    className="w-full min-h-[44px] pl-10 pr-3 py-2 text-base font-mono font-black bg-slate-50 border-2 border-slate-300 rounded-xl text-slate-950 placeholder:text-slate-600 focus:outline-none focus:border-sky-700"
                  />
                </div>

                {remainingCents > 0 && !editingEntryId && (
                  <button
                    type="button"
                    data-testid="pos-fill-remaining-btn"
                    onClick={() => {
                      setAmountInput(remainingAmount.toFixed(2).replace('.', ','));
                      if (draftError) setDraftError(null);
                    }}
                    className="min-h-[44px] px-3 py-2 rounded-xl bg-sky-100 hover:bg-sky-200 border-2 border-sky-300 text-sky-950 text-xs font-bold shrink-0 cursor-pointer"
                  >
                    Restante: R$ {formatBrl(remainingAmount)}
                  </button>
                )}
              </div>

              {draftError && (
                <p
                  data-testid="pos-draft-error"
                  className="text-xs font-bold text-rose-900 bg-rose-50 border-2 border-rose-300 rounded-lg px-2.5 py-1.5"
                >
                  {draftError}
                </p>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="pos-add-entry-btn"
                  onClick={handleSaveEntry}
                  className="flex-1 min-h-[44px] py-2 px-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  <span>
                    {editingEntryId ? 'Salvar Alteração' : 'Adicionar Pagamento'}
                  </span>
                </button>
                {editingEntryId && (
                  <button
                    type="button"
                    data-testid="pos-cancel-edit-btn"
                    onClick={handleCancelEditEntry}
                    className="min-h-[44px] px-3 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-900 text-xs font-bold cursor-pointer"
                  >
                    Cancelar
                  </button>
                )}
              </div>
            </div>

            {/* Bloco 2: Lista de lançamentos informados (edição e remoção) */}
            {entries.length > 0 && (
              <div
                data-testid="pos-entries-list"
                className="p-3 bg-white rounded-2xl border-2 border-slate-300 shadow-2xs space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-black uppercase tracking-wide text-slate-700">
                    Lançamentos Informados ({entries.length})
                  </span>
                  <span className="text-xs font-mono font-bold text-slate-800">
                    {summaryPaymentMethod === 'misto'
                      ? 'Pagamento Misto'
                      : formatPosModalityLabel(summaryPaymentMethod)}
                  </span>
                </div>

                <div className="space-y-1.5">
                  {entries.map((entry, idx) => (
                    <div
                      key={entry.id}
                      data-testid={`pos-entry-row-${idx}`}
                      className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl border-2 text-xs ${
                        editingEntryId === entry.id
                          ? 'bg-sky-50 border-sky-400'
                          : 'bg-slate-100 border-slate-300'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="px-2 py-0.5 rounded-md bg-white border border-slate-300 text-xs font-black text-slate-900">
                          {formatPosModalityLabel(entry.modality)}
                        </span>
                        <span className="font-mono font-bold text-slate-950 text-sm">
                          R$ {formatBrl(entry.amount)}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          data-testid={`pos-edit-entry-${idx}`}
                          aria-label={`Editar ${formatPosModalityLabel(entry.modality)}`}
                          onClick={() => handleStartEditEntry(entry)}
                          className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-white hover:bg-sky-50 border-2 border-slate-300 text-slate-900 hover:text-sky-800 flex items-center justify-center cursor-pointer"
                        >
                          <Pencil className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          data-testid={`pos-remove-entry-${idx}`}
                          aria-label={`Remover ${formatPosModalityLabel(entry.modality)}`}
                          onClick={() => handleRemoveEntry(entry.id)}
                          className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-white hover:bg-rose-50 border-2 border-slate-300 text-slate-900 hover:text-rose-800 flex items-center justify-center cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Bloco 3: Resumo de conferência (Total Informado e Saldo Restante) */}
            <div className="p-3 bg-white rounded-2xl border-2 border-slate-300 shadow-2xs space-y-1.5 text-xs">
              <div className="flex justify-between text-slate-800 font-medium">
                <span>Total da conta:</span>
                <span className="font-mono font-bold text-slate-950">
                  R$ {formatBrl(expectedTotalDue)}
                </span>
              </div>
              <div className="flex justify-between text-slate-800 font-medium">
                <span>Total informado:</span>
                <span
                  data-testid="pos-total-informed"
                  className="font-mono font-black text-slate-950"
                >
                  R$ {formatBrl(totalInformed)}
                </span>
              </div>
              <div className="flex justify-between pt-1.5 border-t border-slate-200">
                <span className="font-bold text-slate-900">
                  {isOverpaid ? 'Excedente informado:' : 'Saldo restante:'}
                </span>
                <span
                  data-testid="pos-remaining-balance"
                  className={`font-mono font-black ${
                    isExactMatch
                      ? 'text-emerald-800'
                      : isOverpaid
                      ? 'text-rose-800'
                      : 'text-amber-800'
                  }`}
                >
                  R$ {formatBrl(isOverpaid ? excessAmount : remainingAmount)}
                </span>
              </div>
            </div>

            {/* Bloco 4: Alerta de conferência */}
            {isExactMatch ? (
              <div className="p-3 bg-emerald-50 rounded-2xl border-2 border-emerald-400 text-xs space-y-1">
                <div className="flex items-center gap-1.5 font-bold text-emerald-950">
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                  <span>Pagamento Conferido sem Divergência!</span>
                </div>
                <p className="text-xs text-emerald-950 font-medium">
                  {formatPosPaymentBreakdown(entries, summaryPaymentMethod)}
                </p>
              </div>
            ) : isOverpaid ? (
              <div
                data-testid="pos-overpayment-alert"
                role="alert"
                className="p-3 bg-rose-50 rounded-2xl border-2 border-rose-400 text-xs space-y-1"
              >
                <div className="flex items-center gap-1.5 font-bold text-rose-950">
                  <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0" />
                  <span>Excedente de R$ {formatBrl(excessAmount)}</span>
                </div>
                <p className="text-xs text-rose-950 font-semibold leading-snug">
                  {POS_OVERPAYMENT_ERROR_MESSAGE}
                </p>
              </div>
            ) : (
              <div
                data-testid="pos-underpayment-alert"
                role="alert"
                className="p-3 bg-rose-50 rounded-2xl border-2 border-rose-400 text-xs space-y-1"
              >
                <div className="flex items-center gap-1.5 font-bold text-rose-950">
                  <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0" />
                  <span>Divergência: Diferença de R$ {formatBrl(remainingAmount)}</span>
                </div>
                <p className="text-xs text-rose-950 font-semibold leading-snug">
                  {POS_UNDERPAYMENT_ERROR_MESSAGE}
                </p>
              </div>
            )}
          </div>
        )}

        {/* ===================================================================== */}
        {/* ETAPA 2: CONFIRMAR ENCERRAMENTO                                       */}
        {/* Conferir modalidades, valores, comissão e identificação da venda      */}
        {/* ===================================================================== */}
        {step === 2 && (
          <div className="flex-1 flex flex-col justify-between space-y-2.5">
            <div className="p-3.5 bg-white rounded-2xl border-2 border-slate-300 shadow-2xs space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-200">
                <span className="text-slate-700 font-bold">Identificador da Venda:</span>
                <span className="font-mono font-black text-sky-900 bg-sky-100 border border-sky-300 px-2 py-0.5 rounded-lg text-xs">
                  {saleId}
                </span>
              </div>

              <div className="flex justify-between gap-2 text-slate-800 text-xs">
                <span className="font-medium">Guarda-Sol / Cliente:</span>
                <span className="font-bold text-slate-950 break-words text-right">
                  #{umbrellaNumber} · {umbrella.customerName || 'Cliente Praia'}
                </span>
              </div>

              <div className="p-2.5 rounded-xl bg-slate-100 border border-slate-300 space-y-1.5">
                <span className="text-xs font-black uppercase text-slate-700 block">
                  Detalhamento do Pagamento
                </span>
                {entries.map((entry) => (
                  <div key={entry.id} className="flex justify-between text-xs text-slate-900">
                    <span className="font-bold">{formatPosModalityLabel(entry.modality)}</span>
                    <span className="font-mono font-bold">R$ {formatBrl(entry.amount)}</span>
                  </div>
                ))}
              </div>

              <div className="flex justify-between text-slate-800 text-xs font-medium">
                <span>Valor Total Recebido:</span>
                <span className="font-mono font-black text-slate-950">
                  R$ {formatBrl(totalInformed)}
                </span>
              </div>

              <div className="flex justify-between text-slate-800 text-xs font-medium">
                <span>Base de Cálculo (sem taxa 10%):</span>
                <span className="font-mono font-bold text-slate-950">
                  R$ {formatBrl(subtotalProdutos)}
                </span>
              </div>

              <div className="flex justify-between text-slate-800 text-xs pt-2 border-t border-slate-200">
                <span className="font-bold text-emerald-950">Comissão Apurada (2%):</span>
                <span className="font-mono font-black text-emerald-800 text-sm">
                  R$ {formatBrl(appCommissionOnSubtotal)}
                </span>
              </div>

              <p className="text-xs font-medium text-slate-700 leading-snug">
                * Conforme a regra contratual, a comissão incide apenas sobre os produtos consumidos (R$ {subtotalProdutos.toFixed(2)}). A taxa de serviço é 100% livre.
              </p>
            </div>

            {(!isExactMatch || errorMessage) && (
              <div
                data-testid={isOverpaid ? 'pos-overpayment-alert' : 'pos-underpayment-alert'}
                role="alert"
                className="p-3 bg-rose-50 border-2 border-rose-400 rounded-2xl text-xs text-rose-950 flex items-start gap-2 animate-fade-in"
              >
                <AlertOctagon className="w-5 h-5 text-rose-700 shrink-0 mt-0.5" />
                <div className="flex-1">
                  <span className="font-bold block text-rose-950">
                    {!isExactMatch ? 'Fechamento Bloqueado por Divergência' : 'Falha ao Encerrar Comanda'}
                  </span>
                  <span className="font-medium">
                    {isUnderpaid
                      ? POS_UNDERPAYMENT_ERROR_MESSAGE
                      : isOverpaid
                      ? POS_OVERPAYMENT_ERROR_MESSAGE
                      : errorMessage}
                  </span>
                </div>
              </div>
            )}

            <div className="p-3 bg-sky-50 rounded-2xl border-2 border-sky-300 text-xs flex items-center gap-2 text-sky-950">
              <ShieldCheck className="w-5 h-5 text-sky-800 shrink-0" />
              <span className="text-xs leading-snug font-bold">
                Ao avançar, o encerramento será registrado, o guarda-sol liberado e os registros financeiros atualizados.
              </span>
            </div>
          </div>
        )}

        {/* ===================================================================== */}
        {/* ETAPA 3: FINALIZAR COMANDA                                            */}
        {/* ===================================================================== */}
        {step === 3 && (
          <div className="flex-1 flex flex-col justify-between space-y-2.5">
            <div className="p-4 bg-emerald-50 rounded-2xl border-2 border-emerald-500 text-center space-y-3">
              <div className="w-12 h-12 mx-auto rounded-full bg-emerald-700 text-white flex items-center justify-center shadow-md">
                <Check className="w-6 h-6 stroke-[3]" />
              </div>

              <div>
                <h3 className="text-base font-black text-emerald-950">
                  Comanda Finalizada com Sucesso!
                </h3>
                <p className="text-xs text-emerald-900 font-bold mt-0.5">
                  Guarda-sol #{umbrellaNumber} liberado para novo cliente.
                </p>
              </div>

              <div className="p-3 bg-white rounded-xl border-2 border-emerald-300 text-left space-y-1.5 text-xs">
                <div className="flex justify-between text-xs">
                  <span className="text-slate-700 font-semibold">ID da Venda:</span>
                  <span className="font-mono font-bold text-slate-950">{saleId}</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-slate-700 font-semibold">Situação:</span>
                  <span className="font-bold text-emerald-800">Concluído & Conciliado</span>
                </div>
                <div className="flex justify-between gap-2 text-xs">
                  <span className="text-slate-700 font-semibold shrink-0">Modalidades:</span>
                  <span className="font-bold text-slate-950 text-right">
                    {formatPosPaymentBreakdown(entries, summaryPaymentMethod)}
                  </span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-slate-700 font-semibold">Valor Liquidado:</span>
                  <span className="font-mono font-bold text-slate-950">
                    R$ {formatBrl(totalInformed)}
                  </span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-slate-700 font-semibold">Comissão Registrada (2%):</span>
                  <span className="font-mono font-bold text-emerald-800">
                    R$ {formatBrl(appCommissionOnSubtotal)}
                  </span>
                </div>
              </div>
            </div>

            <div className="p-3 bg-slate-200 rounded-xl border border-slate-300 text-xs text-slate-800 text-center font-bold">
              Os registros financeiros foram atualizados com sucesso conforme o estado real da operação.
            </div>
          </div>
        )}
      </div>

      {/* ========================================================================= */}
      {/* 3. RODAPÉ COM BOTÕES EXPLÍCITOS DE NAVEGAÇÃO ENTRE ETAPAS (FIXO, SEM SCROLL)*/}
      {/* ========================================================================= */}
      <div className="shrink-0 pt-2 border-t-2 border-slate-200">
        {step === 1 && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="min-h-[46px] py-2.5 px-3 bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-900 rounded-xl text-sm font-bold transition-all active:scale-[0.98] cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={!hasValidClientClosing || !isExactMatch || Boolean(editingEntryId) || hasOpenOrders}
              onClick={() => {
                if (!hasValidClientClosing || !isExactMatch || editingEntryId || hasOpenOrders) return;
                setStep(2);
              }}
              className="min-h-[46px] py-2.5 px-3 bg-sky-700 hover:bg-sky-600 text-white rounded-xl text-sm font-black flex items-center justify-center gap-1 transition-all shadow-md active:scale-[0.98] cursor-pointer disabled:bg-slate-200 disabled:text-slate-600 disabled:border-2 disabled:border-slate-300 disabled:shadow-none disabled:cursor-not-allowed"
            >
              <span>Continuar</span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        )}

        {step === 2 && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={isFinalizing}
              onClick={() => setStep(1)}
              className="min-h-[46px] py-2.5 px-3 bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-900 rounded-xl text-sm font-bold transition-all active:scale-[0.98] cursor-pointer disabled:bg-slate-200 disabled:text-slate-600"
            >
              ← Voltar
            </button>
            <button
              type="button"
              disabled={isFinalizing || !hasValidClientClosing || !isExactMatch}
              onClick={handleProceedToFinalization}
              className="min-h-[46px] py-2.5 px-3 bg-emerald-700 hover:bg-emerald-600 text-white rounded-xl text-sm font-black flex items-center justify-center gap-1.5 transition-all shadow-md active:scale-[0.98] cursor-pointer disabled:bg-slate-200 disabled:text-slate-600 disabled:border-2 disabled:border-slate-300 disabled:shadow-none disabled:cursor-not-allowed"
            >
              {isFinalizing ? (
                <>
                  <div className="w-4 h-4 border-2 border-slate-700 border-t-transparent rounded-full animate-spin shrink-0" />
                  <span>Finalizando pagamento...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Registrar e Finalizar</span>
                </>
              )}
            </button>
          </div>
        )}

        {step === 3 && (
          <div>
            <button
              type="button"
              onClick={handleCloseAfterCompletion}
              className="w-full min-h-[46px] py-2.5 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-sm font-black flex items-center justify-center gap-1.5 transition-all shadow-md active:scale-[0.98] cursor-pointer"
            >
              <Check className="w-4 h-4" />
              <span>Concluir (Voltar ao Painel)</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
