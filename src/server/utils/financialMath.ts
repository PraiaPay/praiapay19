/**
 * PRAIAPAY — Módulo de Precisão Financeira e Aritmética de Centavos
 * 
 * Política de Arredondamento Adotada:
 * 1. Todos os valores monetários são calculados em centavos inteiros (integers)
 *    para eliminar desvios de precisão da aritmética binária de ponto flutuante IEEE 754
 *    (ex.: 0.10 + 0.20 = 0.30000000000000004 -> em centavos: 10 + 20 = 30 -> R$ 0,30).
 * 2. Arredondamento comercial "half-up" (metade para cima) ao nível de centavo:
 *    Math.round(valorEmCentavos).
 * 3. Taxa de serviço opcional (10%): incide estritamente sobre o subtotal de consumo.
 * 4. Comissão da plataforma PraiaPay (2.0%): incide exclusivamente sobre o subtotal
 *    de consumo dos produtos, sendo expressamente vedada qualquer incidência sobre
 *    taxas de serviço ou gorjetas.
 * 5. Compatibilidade com PostgreSQL NUMERIC(12, 2): todos os valores monetários
 *    são formatados com duas casas decimais fixas antes da persistência.
 */

/**
 * Converte um valor em Reais (R$) para centavos inteiros.
 */
export function toCents(amount: number): number {
  if (isNaN(amount) || !isFinite(amount)) return 0;
  return Math.round(amount * 100);
}

/**
 * Converte centavos inteiros de volta para Reais (R$).
 */
export function fromCents(cents: number): number {
  return cents / 100;
}

/**
 * Soma múltiplos valores em Reais garantindo precisão exata de centavos.
 */
export function addMoney(...amounts: number[]): number {
  const sumCents = amounts.reduce((acc, a) => acc + toCents(a), 0);
  return fromCents(sumCents);
}

/**
 * Multiplica preço unitário por quantidade inteira sem perda de centavos.
 */
export function multiplyMoney(unitPrice: number, quantity: number): number {
  const priceCents = toCents(unitPrice);
  const qty = Math.max(0, Math.floor(quantity));
  return fromCents(priceCents * qty);
}

/**
 * Calcula o subtotal de uma lista de itens com preço e quantidade em centavos inteiros.
 */
export function calculateSubtotal(items: Array<{ unitPrice: number; quantity: number }>): number {
  const totalCents = items.reduce((acc, item) => {
    const priceCents = toCents(item.unitPrice);
    const qty = Math.max(0, Math.floor(item.quantity));
    return acc + (priceCents * qty);
  }, 0);
  return fromCents(totalCents);
}

/**
 * Calcula taxa de serviço opcional de 10% com arredondamento half-up no nível do centavo.
 */
export function calculateServiceFee(subtotal: number, tipIncluded: boolean): number {
  if (!tipIncluded || subtotal <= 0) return 0;
  const subtotalCents = toCents(subtotal);
  const tipCents = Math.round(subtotalCents * 0.10);
  return fromCents(tipCents);
}

/**
 * Calcula a comissão do quiosque (ex: 2.0%) estritamente sobre o subtotal de consumo.
 * Exclui expressamente gorjetas e taxas de serviço.
 */
export function calculateCommission(consumptionSubtotal: number, commissionPercentage: number): number {
  if (consumptionSubtotal <= 0 || commissionPercentage <= 0) return 0;
  const subtotalCents = toCents(consumptionSubtotal);
  const commissionCents = Math.round(subtotalCents * (commissionPercentage / 100));
  return fromCents(commissionCents);
}

/**
 * Divide o valor total da comanda entre o número de pessoas de forma equitativa.
 */
export function divideMoney(totalAmount: number, divisorsCount: number): number {
  const safeDivisor = Math.max(1, Math.floor(divisorsCount));
  const totalCents = toCents(totalAmount);
  const perPersonCents = Math.round(totalCents / safeDivisor);
  return fromCents(perPersonCents);
}

export const POS_PAYMENT_MODALITIES = ['credito', 'debito', 'pix', 'dinheiro'] as const;
export type PosPaymentModality = (typeof POS_PAYMENT_MODALITIES)[number];

export interface PosPaymentEntryInput {
  modality: PosPaymentModality;
  amount: number;
}

export interface NormalizedPosPaymentEntry {
  modality: PosPaymentModality;
  amount: number;
  amountCents: number;
}

export const POS_UNDERPAYMENT_ERROR_MESSAGE =
  'Pagamento inferior ao valor da conta. Regularize a diferença para concluir o fechamento.';

export const POS_OVERPAYMENT_ERROR_MESSAGE =
  'Pagamento superior ao valor da conta. Informe exatamente o total devido para concluir o fechamento.';

export const POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE =
  'Informe ao menos uma modalidade válida de pagamento (Crédito, Débito, Pix ou Dinheiro) com valor positivo e até 2 casas decimais.';

export class PosUnderpaymentError extends Error {
  constructor(message: string = POS_UNDERPAYMENT_ERROR_MESSAGE) {
    super(message);
    this.name = 'PosUnderpaymentError';
  }
}

export type PosPaymentValidationErrorCode =
  | 'UNDERPAYMENT'
  | 'OVERPAYMENT'
  | 'INVALID_ENTRIES'
  | 'TAMPERED_PAYLOAD';

export class PosPaymentValidationError extends Error {
  public readonly code: PosPaymentValidationErrorCode;

  constructor(message: string, code: PosPaymentValidationErrorCode) {
    super(message);
    this.name = 'PosPaymentValidationError';
    this.code = code;
  }
}

export function isValidPosPaymentModality(value: unknown): value is PosPaymentModality {
  return (
    typeof value === 'string' &&
    (value === 'credito' || value === 'debito' || value === 'pix' || value === 'dinheiro')
  );
}

/**
 * Converte um número monetário positivo com até 2 casas decimais para centavos inteiros.
 * Rejeita NaN, Infinity, <= 0 ou mais de 2 casas decimais.
 */
export function parseStrictPositiveMoneyToCents(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  const scaled = raw * 100;
  const cents = Math.round(scaled);
  if (cents <= 0 || Math.abs(scaled - cents) > 1e-6) {
    return null;
  }
  return cents;
}

/**
 * Faz o parsing seguro de entrada textual monetária da interface (ex: "50,00", "50.00", "1.250,50").
 * Rejeita valores <= 0, caracteres inválidos ou mais de 2 casas decimais.
 */
export function parsePosCurrencyInput(raw: string): {
  isEmpty: boolean;
  valid: boolean;
  amount: number | null;
  amountCents: number | null;
  error?: string;
} {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return { isEmpty: true, valid: false, amount: null, amountCents: null };
  }

  let normalized = trimmed;
  if (normalized.includes(',') && normalized.includes('.')) {
    if (!/^\d{1,3}(?:\.\d{3})*,\d{1,2}$/.test(normalized)) {
      return {
        isEmpty: false,
        valid: false,
        amount: null,
        amountCents: null,
        error: 'Formato de valor inválido. Use até 2 casas decimais (ex: 50,00).',
      };
    }
    normalized = normalized.replace(/\./g, '').replace(',', '.');
  } else {
    normalized = normalized.replace(',', '.');
  }

  if (!/^\d+(?:\.\d+)?$/.test(normalized)) {
    return {
      isEmpty: false,
      valid: false,
      amount: null,
      amountCents: null,
      error: 'Informe um valor numérico positivo válido.',
    };
  }

  const decimalPart = normalized.split('.')[1];
  if (decimalPart && decimalPart.length > 2) {
    return {
      isEmpty: false,
      valid: false,
      amount: null,
      amountCents: null,
      error: 'Informe no máximo 2 casas decimais.',
    };
  }

  const parsed = Number(normalized);
  const cents = parseStrictPositiveMoneyToCents(parsed);
  if (cents === null) {
    return {
      isEmpty: false,
      valid: false,
      amount: null,
      amountCents: null,
      error: 'O valor do pagamento deve ser maior que zero.',
    };
  }

  return {
    isEmpty: false,
    valid: true,
    amount: fromCents(cents),
    amountCents: cents,
  };
}

export function formatPosModalityLabel(modalityOrMethod: string | null | undefined): string {
  const val = String(modalityOrMethod || '').trim();
  switch (val) {
    case 'credito':
      return 'Crédito';
    case 'debito':
      return 'Débito';
    case 'pix':
      return 'Pix';
    case 'dinheiro':
      return 'Dinheiro';
    case 'misto':
      return 'Pagamento Misto';
    case 'sem_consumo':
      return 'Sem consumo';
    case 'card_100':
      return 'Maquininha (Registro legado · card_100)';
    case 'hybrid':
      return 'Maquininha (Registro legado · hybrid)';
    case 'cash_attempt':
      return 'Registro legado (cash_attempt)';
    default:
      return val ? `Registro legado (${val})` : 'Registro legado (desconhecido)';
  }
}

export function formatPosPaymentBreakdown(
  entries?: Array<{ modality: string; amount: number }> | null,
  fallbackPaymentMethod?: string | null
): string {
  if (Array.isArray(entries) && entries.length > 0) {
    return entries
      .map((entry) => {
        const label = formatPosModalityLabel(entry.modality);
        const formattedAmount = Number(entry.amount || 0).toFixed(2).replace('.', ',');
        return `${label} R$ ${formattedAmount}`;
      })
      .join(' + ');
  }
  return formatPosModalityLabel(fallbackPaymentMethod);
}

/**
 * Valida estritamente os lançamentos de pagamento na maquininha em relação ao total recalculado no servidor.
 * Exige soma exata em centavos (`sumCents === expectedTotalCents`), modalidades válidas e rejeita payloads adulterados.
 */
export function validatePosPaymentEntries(params: {
  expectedTotalDue: number;
  expectedSubtotal?: number;
  expectedTipAmount?: number;
  entries: unknown;
  posAmountReceived?: unknown;
  posDifference?: unknown;
  providedSubtotal?: unknown;
  providedTipAmount?: unknown;
  providedTotalAmount?: unknown;
  requireEntriesForZeroTotal?: boolean;
}): {
  totalCents: number;
  totalAmount: number;
  entries: NormalizedPosPaymentEntry[];
  summaryMethod: PosPaymentModality | 'misto' | 'sem_consumo';
} {
  const expectedTotalCents = Math.max(0, toCents(Number(params.expectedTotalDue) || 0));

  if (params.posDifference !== undefined && params.posDifference !== null) {
    if (typeof params.posDifference !== 'number' || !Number.isFinite(params.posDifference)) {
      throw new PosUnderpaymentError(POS_UNDERPAYMENT_ERROR_MESSAGE);
    }
    const diffCents = toCents(params.posDifference);
    if (diffCents > 0) {
      throw new PosUnderpaymentError(POS_UNDERPAYMENT_ERROR_MESSAGE);
    }
    if (diffCents < 0) {
      throw new PosPaymentValidationError(POS_OVERPAYMENT_ERROR_MESSAGE, 'OVERPAYMENT');
    }
  }

  if (params.providedTotalAmount !== undefined && params.providedTotalAmount !== null) {
    if (
      typeof params.providedTotalAmount !== 'number' ||
      !Number.isFinite(params.providedTotalAmount) ||
      toCents(params.providedTotalAmount) !== expectedTotalCents
    ) {
      throw new PosPaymentValidationError(
        'O total informado na requisição diverge do total oficial calculado no servidor.',
        'TAMPERED_PAYLOAD'
      );
    }
  }

  if (
    params.expectedSubtotal !== undefined &&
    params.providedSubtotal !== undefined &&
    params.providedSubtotal !== null
  ) {
    if (
      typeof params.providedSubtotal !== 'number' ||
      !Number.isFinite(params.providedSubtotal) ||
      toCents(params.providedSubtotal) !== Math.max(0, toCents(params.expectedSubtotal))
    ) {
      throw new PosPaymentValidationError(
        'O subtotal informado na requisição diverge do consumo oficial calculado no servidor.',
        'TAMPERED_PAYLOAD'
      );
    }
  }

  if (
    params.expectedTipAmount !== undefined &&
    params.providedTipAmount !== undefined &&
    params.providedTipAmount !== null
  ) {
    if (
      typeof params.providedTipAmount !== 'number' ||
      !Number.isFinite(params.providedTipAmount) ||
      toCents(params.providedTipAmount) !== Math.max(0, toCents(params.expectedTipAmount))
    ) {
      throw new PosPaymentValidationError(
        'A taxa de serviço informada diverge do valor calculado no servidor.',
        'TAMPERED_PAYLOAD'
      );
    }
  }

  if (expectedTotalCents === 0) {
    if (params.entries !== undefined && params.entries !== null) {
      if (!Array.isArray(params.entries)) {
        throw new PosPaymentValidationError(POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE, 'INVALID_ENTRIES');
      }
      if (params.entries.length > 0) {
        throw new PosPaymentValidationError(POS_OVERPAYMENT_ERROR_MESSAGE, 'OVERPAYMENT');
      }
    } else if (params.requireEntriesForZeroTotal) {
      throw new PosPaymentValidationError(POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE, 'INVALID_ENTRIES');
    }

    if (params.posAmountReceived !== undefined && params.posAmountReceived !== null) {
      if (typeof params.posAmountReceived !== 'number' || !Number.isFinite(params.posAmountReceived)) {
        throw new PosPaymentValidationError(POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE, 'INVALID_ENTRIES');
      }
      const receivedCents = toCents(params.posAmountReceived);
      if (receivedCents < 0) {
        throw new PosPaymentValidationError(POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE, 'INVALID_ENTRIES');
      }
      if (receivedCents > 0) {
        throw new PosPaymentValidationError(POS_OVERPAYMENT_ERROR_MESSAGE, 'OVERPAYMENT');
      }
    }

    return {
      totalCents: 0,
      totalAmount: 0,
      entries: [],
      summaryMethod: 'sem_consumo',
    };
  }

  if (!Array.isArray(params.entries) || params.entries.length === 0) {
    throw new PosPaymentValidationError(POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE, 'INVALID_ENTRIES');
  }

  if (params.entries.length > 20) {
    throw new PosPaymentValidationError(
      'Quantidade máxima de lançamentos por comanda excedida (máximo: 20).',
      'INVALID_ENTRIES'
    );
  }

  const normalizedEntries: NormalizedPosPaymentEntry[] = [];
  let sumCents = 0;

  for (const item of params.entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new PosPaymentValidationError(POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE, 'INVALID_ENTRIES');
    }
    const rawModality = (item as any).modality;
    const rawAmount = (item as any).amount;
    if (!isValidPosPaymentModality(rawModality)) {
      throw new PosPaymentValidationError(POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE, 'INVALID_ENTRIES');
    }
    const cents = parseStrictPositiveMoneyToCents(rawAmount);
    if (cents === null) {
      throw new PosPaymentValidationError(POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE, 'INVALID_ENTRIES');
    }
    sumCents += cents;
    normalizedEntries.push({
      modality: rawModality,
      amount: fromCents(cents),
      amountCents: cents,
    });
  }

  if (params.posAmountReceived !== undefined && params.posAmountReceived !== null) {
    if (typeof params.posAmountReceived !== 'number' || !Number.isFinite(params.posAmountReceived)) {
      throw new PosPaymentValidationError(
        'Valor recebido informado é inválido.',
        'TAMPERED_PAYLOAD'
      );
    }
    const providedReceivedCents = parseStrictPositiveMoneyToCents(params.posAmountReceived);
    if (providedReceivedCents === null || providedReceivedCents !== sumCents) {
      throw new PosPaymentValidationError(
        'O total recebido informado diverge da soma dos lançamentos das modalidades.',
        'TAMPERED_PAYLOAD'
      );
    }
  }

  if (sumCents < expectedTotalCents) {
    throw new PosUnderpaymentError(POS_UNDERPAYMENT_ERROR_MESSAGE);
  }
  if (sumCents > expectedTotalCents) {
    throw new PosPaymentValidationError(POS_OVERPAYMENT_ERROR_MESSAGE, 'OVERPAYMENT');
  }

  const summaryMethod: PosPaymentModality | 'misto' =
    normalizedEntries.length === 1 ? normalizedEntries[0].modality : 'misto';

  return {
    totalCents: sumCents,
    totalAmount: fromCents(sumCents),
    entries: normalizedEntries,
    summaryMethod,
  };
}

export function evaluatePosPaymentReconciliation(params: {
  expectedTotalDue: number;
  posAmountReceived?: number | null;
  posDifference?: number | null;
}): {
  expectedTotalDue: number;
  posAmountReceived: number | null;
  difference: number;
  overpayment: number;
  isReconciled: boolean;
} {
  const expectedTotalCents = Math.max(0, toCents(Number(params.expectedTotalDue) || 0));
  const expectedDue = fromCents(expectedTotalCents);

  if (params.posDifference !== undefined && params.posDifference !== null) {
    const providedDiff = Number(params.posDifference);
    if (!Number.isFinite(providedDiff) || toCents(providedDiff) !== 0) {
      const receivedVal =
        params.posAmountReceived !== undefined &&
        params.posAmountReceived !== null &&
        Number.isFinite(Number(params.posAmountReceived))
          ? fromCents(Math.max(0, toCents(Number(params.posAmountReceived))))
          : null;
      const providedDiffCents = Number.isFinite(providedDiff) ? toCents(providedDiff) : expectedTotalCents;
      const computedDiffCents =
        providedDiffCents > 0
          ? Math.max(providedDiffCents, receivedVal !== null ? Math.max(0, expectedTotalCents - toCents(receivedVal)) : expectedTotalCents)
          : 0;
      const computedOverpaymentCents = providedDiffCents < 0 ? Math.abs(providedDiffCents) : 0;
      return {
        expectedTotalDue: expectedDue,
        posAmountReceived: receivedVal,
        difference: fromCents(computedDiffCents),
        overpayment: fromCents(computedOverpaymentCents),
        isReconciled: false,
      };
    }
  }

  if (params.posAmountReceived === undefined || params.posAmountReceived === null) {
    if (expectedTotalCents === 0) {
      return {
        expectedTotalDue: 0,
        posAmountReceived: 0,
        difference: 0,
        overpayment: 0,
        isReconciled: true,
      };
    }
    return {
      expectedTotalDue: expectedDue,
      posAmountReceived: null,
      difference: expectedDue,
      overpayment: 0,
      isReconciled: false,
    };
  }

  const parsedReceived = Number(params.posAmountReceived);
  if (!Number.isFinite(parsedReceived) || parsedReceived < 0) {
    return {
      expectedTotalDue: expectedDue,
      posAmountReceived: null,
      difference: expectedDue > 0 ? expectedDue : 0.01,
      overpayment: 0,
      isReconciled: false,
    };
  }

  const receivedCents = toCents(parsedReceived);
  const diffCents = Math.max(0, expectedTotalCents - receivedCents);
  const overpaymentCents = Math.max(0, receivedCents - expectedTotalCents);

  return {
    expectedTotalDue: expectedDue,
    posAmountReceived: fromCents(receivedCents),
    difference: fromCents(diffCents),
    overpayment: fromCents(overpaymentCents),
    isReconciled: receivedCents === expectedTotalCents,
  };
}

// ============================================================================
// REGRAS COMERCIAIS DE COBRANÇA DA PLATAFORMA (ETAPA A)
// ============================================================================

export const DEFAULT_PLATFORM_COMMISSION_PERCENTAGE = 2.0;
export const DEFAULT_BILLING_DUE_DAYS = 5;
export const MONTHLY_BILLING_EVALUATION_DAYS = 90;
export const MONTHLY_BILLING_EVALUATION_MS = MONTHLY_BILLING_EVALUATION_DAYS * 24 * 60 * 60 * 1000;

export const BILLABLE_ORDER_STATUSES = [
  'Aguardando Aceite',
  'Aceite · Preparando',
  'Pronto para entrega',
  'Pronto para Entrega',
  'Entregue no Guarda-Sol',
] as const;

const BILLABLE_ORDER_STATUS_SET = new Set<string>(BILLABLE_ORDER_STATUSES);

/**
 * Determina se um pedido entra na base comissionável de produtos.
 * Exclui estritamente pedidos negados, cancelados, estornados ou arquivados.
 */
export function isBillableOrderStatus(status: string | null | undefined): boolean {
  if (!status || typeof status !== 'string') return false;
  const trimmed = status.trim();
  if (!trimmed) return false;
  return BILLABLE_ORDER_STATUS_SET.has(trimmed);
}

export const OPEN_ORDER_STATUSES = [
  'Aguardando Aceite',
  'Aceite · Preparando',
  'Pronto para entrega',
  'Pronto para Entrega',
] as const;

export const CLOSED_TERMINAL_ORDER_STATUSES = [
  'Entregue no Guarda-Sol',
  'Negado · Produto Acabou',
  'Cancelado',
  'Estornado',
  'Arquivado',
] as const;

const CLOSED_TERMINAL_ORDER_STATUS_SET = new Set<string>(CLOSED_TERMINAL_ORDER_STATUSES);

export const OPEN_ORDERS_BLOCKING_BASE_MESSAGE =
  'Não é possível fechar a conta. Existem pedidos em aberto neste quiosque. Aguarde a conclusão dos pedidos antes de fechar a comanda.';

/**
 * Determina se um pedido está em aberto (pendente de conclusão/entrega ou cancelamento).
 * Fail-closed: qualquer status não vazio diferente de Entregue, Negado ou Arquivado é tratado como em aberto.
 */
export function isOpenOrderStatus(status: string | null | undefined): boolean {
  if (!status || typeof status !== 'string') return false;
  const trimmed = status.trim();
  if (!trimmed) return false;
  return !CLOSED_TERMINAL_ORDER_STATUS_SET.has(trimmed);
}

export function formatOpenOrdersClosingErrorMessage(openOrdersCount: number): string {
  const normalized = Math.max(1, Math.trunc(Number(openOrdersCount) || 1));
  const label = normalized === 1 ? 'pedido pendente' : 'pedidos pendentes';
  return `${OPEN_ORDERS_BLOCKING_BASE_MESSAGE} (${normalized} ${label})`;
}

export class OpenOrdersExistError extends Error {
  public readonly statusCode = 409;
  public readonly errorCode = 'OPEN_ORDERS_EXIST';
  public readonly openOrdersCount: number;

  constructor(openOrdersCount: number, message?: string) {
    const normalized = Math.max(1, Math.trunc(Number(openOrdersCount) || 1));
    super(message || formatOpenOrdersClosingErrorMessage(normalized));
    this.name = 'OpenOrdersExistError';
    this.openOrdersCount = normalized;
  }
}

export const CLOSING_LOCKED_STATUS_SET = new Set<string>([
  'aceito_em_deslocamento',
  'cobrado_concluido',
  'encerrado_sem_consumo',
]);

export function isBillClosingLockedStatus(status?: string | null): boolean {
  if (!status) return false;
  return CLOSING_LOCKED_STATUS_SET.has(String(status).trim());
}

export class ClosingLockedError extends Error {
  public readonly statusCode = 409;
  public readonly errorCode = 'CLOSING_LOCKED';
  public readonly closingStatus: string;

  constructor(closingStatus: string, message?: string) {
    const normalized = String(closingStatus || '').trim();
    const defaultMsg =
      normalized === 'aceito_em_deslocamento'
        ? 'O fechamento já foi aceito pelo quiosque e está bloqueado definitivamente. Não é possível alterar a taxa de serviço, reabrir a conta ou modificar os valores.'
        : 'Esta comanda já foi encerrada definitivamente e não pode ser alterada ou reaberta.';
    super(message || defaultMsg);
    this.name = 'ClosingLockedError';
    this.closingStatus = normalized;
  }
}

export const CLIENT_CLOSING_REQUEST_REQUIRED_MESSAGE =
  'Aguardando solicitação de fechamento pelo cliente';

export const CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE =
  'Aguardando solicitação de fechamento pelo cliente. Somente o cliente pode iniciar o encerramento da comanda pelo aplicativo PraiaPay Cliente.';

export const CLIENT_ZERO_CLOSING_REQUEST_REQUIRED_MESSAGE =
  'Aguardando solicitação de encerramento sem consumo pelo cliente. Somente o cliente pode iniciar este encerramento pelo aplicativo PraiaPay Cliente.';

export const CLIENT_CLOSING_OPERATOR_REQUEST_BLOCKED_MESSAGE =
  'Ação bloqueada: atendentes, supervisores, gerentes e proprietários não podem solicitar fechamento em nome do cliente.';

export class ClientClosingRequestRequiredError extends Error {
  public readonly statusCode: 400 | 403 | 409;
  public readonly errorCode = 'CLIENT_CLOSING_REQUEST_REQUIRED';
  public readonly reason: string;

  constructor(
    reason: string,
    message?: string,
    statusCode: 400 | 403 | 409 = 403
  ) {
    super(message || CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE);
    this.name = 'ClientClosingRequestRequiredError';
    this.reason = reason;
    this.statusCode = statusCode;
  }
}

export const CLIENT_ACTIVE_CLOSING_STATUS_SET = new Set<string>([
  'solicitado',
  'aceito_em_deslocamento',
]);

export function isValidClientBillClosingUi(
  billClosing: Record<string, any> | null | undefined,
  options?: { expectedClosingType?: 'consumo' | 'sem_consumo' }
): boolean {
  if (!billClosing || typeof billClosing !== 'object') return false;
  const status = typeof billClosing.status === 'string' ? billClosing.status.trim() : '';
  if (!CLIENT_ACTIVE_CLOSING_STATUS_SET.has(status)) return false;
  if (billClosing.origin !== 'cliente' || billClosing.requestedByRole !== 'cliente') return false;
  const requestId = typeof billClosing.requestId === 'string' ? billClosing.requestId.trim() : '';
  if (!requestId) return false;
  const isZero = billClosing.closingType === 'sem_consumo' || billClosing.paymentMethod === 'sem_consumo';
  if (options?.expectedClosingType === 'sem_consumo') {
    return billClosing.closingType === 'sem_consumo' && billClosing.paymentMethod === 'sem_consumo';
  }
  if (options?.expectedClosingType === 'consumo') {
    return !isZero && typeof billClosing.tipIncluded === 'boolean';
  }
  return true;
}

export function validateClientBillClosingSnapshot(params: {
  rawBillClosing: unknown;
  kioskId: string;
  umbrellaNumber: number;
  activeSaleId?: string | null;
  phoneHash?: string | null;
  expectedClosingType: 'consumo' | 'sem_consumo';
  expectedRequestId?: string;
}): { valid: true; closing: Record<string, any> } | { valid: false; reason: string; message: string; statusCode: 403 | 409 } {
  const defaultMsg =
    params.expectedClosingType === 'sem_consumo'
      ? CLIENT_ZERO_CLOSING_REQUEST_REQUIRED_MESSAGE
      : CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE;

  if (params.rawBillClosing === null || params.rawBillClosing === undefined || params.rawBillClosing === '') {
    return { valid: false, reason: 'missing_request', message: defaultMsg, statusCode: 403 };
  }

  let parsed: any = null;
  try {
    parsed = typeof params.rawBillClosing === 'string'
      ? JSON.parse(params.rawBillClosing)
      : params.rawBillClosing;
  } catch {
    return { valid: false, reason: 'invalid_json', message: defaultMsg, statusCode: 409 };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, reason: 'invalid_payload', message: defaultMsg, statusCode: 409 };
  }

  const status = typeof parsed.status === 'string' ? parsed.status.trim() : '';
  if (!CLIENT_ACTIVE_CLOSING_STATUS_SET.has(status)) {
    return {
      valid: false,
      reason: status ? `invalid_status:${status}` : 'missing_status',
      message:
        status === 'cobrado_concluido' || status === 'encerrado_sem_consumo'
          ? 'Esta solicitação de fechamento já foi utilizada e não pode ser reutilizada.'
          : defaultMsg,
      statusCode: 409,
    };
  }

  if (parsed.origin !== 'cliente' || parsed.requestedByRole !== 'cliente') {
    return {
      valid: false,
      reason: 'invalid_origin',
      message: defaultMsg,
      statusCode: 403,
    };
  }

  const requestId = typeof parsed.requestId === 'string' ? parsed.requestId.trim() : '';
  if (!requestId) {
    return {
      valid: false,
      reason: 'missing_request_id',
      message: defaultMsg,
      statusCode: 403,
    };
  }

  if (params.expectedRequestId && params.expectedRequestId.trim() && requestId !== params.expectedRequestId.trim()) {
    return {
      valid: false,
      reason: 'request_id_mismatch',
      message: 'A solicitação de fechamento informada não corresponde à solicitação ativa desta comanda.',
      statusCode: 409,
    };
  }

  const reqKioskId = typeof parsed.kioskId === 'string' ? parsed.kioskId.trim() : '';
  if (!reqKioskId || reqKioskId !== params.kioskId.trim()) {
    return {
      valid: false,
      reason: 'kiosk_mismatch',
      message: 'A solicitação de fechamento não pertence a este quiosque.',
      statusCode: 403,
    };
  }

  const reqUmbrella = Number(parsed.umbrellaNumber);
  if (!Number.isFinite(reqUmbrella) || reqUmbrella !== Number(params.umbrellaNumber)) {
    return {
      valid: false,
      reason: 'umbrella_mismatch',
      message: 'A solicitação de fechamento não pertence a este guarda-sol.',
      statusCode: 403,
    };
  }

  const currentSaleId = params.activeSaleId ? String(params.activeSaleId).trim() : '';
  const reqSaleId = parsed.activeSaleId ? String(parsed.activeSaleId).trim() : '';
  if (currentSaleId || reqSaleId) {
    if (!currentSaleId || !reqSaleId || currentSaleId !== reqSaleId) {
      return {
        valid: false,
        reason: 'sale_mismatch',
        message: 'A solicitação de fechamento não pertence à comanda ativa atual.',
        statusCode: 409,
      };
    }
  }

  const currentPhoneHash = params.phoneHash ? String(params.phoneHash).trim() : '';
  const reqPhoneHash = parsed.phoneHash ? String(parsed.phoneHash).trim() : '';
  if (currentPhoneHash || reqPhoneHash) {
    if (!currentPhoneHash || !reqPhoneHash || currentPhoneHash !== reqPhoneHash) {
      return {
        valid: false,
        reason: 'phone_mismatch',
        message: 'A solicitação de fechamento não pertence ao cliente titular desta comanda.',
        statusCode: 403,
      };
    }
  }

  const isZeroClosing = parsed.closingType === 'sem_consumo' || parsed.paymentMethod === 'sem_consumo';
  if (params.expectedClosingType === 'sem_consumo') {
    if (parsed.closingType !== 'sem_consumo' || parsed.paymentMethod !== 'sem_consumo') {
      return {
        valid: false,
        reason: 'closing_type_mismatch',
        message: CLIENT_ZERO_CLOSING_REQUEST_REQUIRED_MESSAGE,
        statusCode: 409,
      };
    }
  } else {
    if (isZeroClosing) {
      return {
        valid: false,
        reason: 'closing_type_mismatch',
        message: CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE,
        statusCode: 409,
      };
    }
    if (typeof parsed.tipIncluded !== 'boolean') {
      return {
        valid: false,
        reason: 'missing_tip_decision',
        message: CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE,
        statusCode: 409,
      };
    }
  }

  return { valid: true, closing: parsed };
}

/**
 * Resolve o percentual de comissão configurado para o quiosque.
 * - Honra percentuais válidos cadastrados em `kiosks.commission_percentage` (0 a 100).
 * - Caso ausente ou inválido, aplica o padrão contratual de 2.0%.
 */
export function resolveKioskCommissionPercentage(
  rawPercentage: number | string | null | undefined
): number {
  if (rawPercentage === null || rawPercentage === undefined || rawPercentage === '') {
    return DEFAULT_PLATFORM_COMMISSION_PERCENTAGE;
  }
  const parsed = Number(rawPercentage);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    return DEFAULT_PLATFORM_COMMISSION_PERCENTAGE;
  }
  return Math.round(parsed * 100) / 100;
}

/**
 * Calcula o marco temporal (epoch ms) em que o quiosque completa 90 dias
 * e passa a ser elegível para avaliação manual de cobrança mensal (sem mudança automática).
 */
export function calculateMonthlyBillingEligibleAt(billingStartedAtMs: number): number {
  const safeStart = Number.isFinite(billingStartedAtMs) && billingStartedAtMs > 0
    ? Math.floor(billingStartedAtMs)
    : Date.now();
  return safeStart + MONTHLY_BILLING_EVALUATION_MS;
}

/**
 * Soma dias corridos a uma data ISO (YYYY-MM-DD) de forma determinística em UTC.
 */
export function addCalendarDaysIso(isoDate: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((isoDate || '').trim());
  if (!match) {
    throw new Error(`Data ISO inválida: "${isoDate}". Use YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day + Math.trunc(days)));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface CalendarBiweeklyCycleWindow {
  cycleKey: string;
  billingFrequency: 'quinzenal';
  periodStartDate: string;
  periodEndDate: string;
  periodStartMs: number;
  periodEndMs: number;
  issuedDate: string;
  dueDate: string;
}

/**
 * Calcula a janela canônica de ciclo quinzenal por calendário (fuso America/Sao_Paulo, UTC-03:00):
 * - 1ª quinzena: dias 01 a 15 (emissão no dia 16, vencimento +5 dias corridos)
 * - 2ª quinzena: dias 16 ao último dia do mês (emissão no dia 01 do mês seguinte, vencimento +5 dias corridos)
 */
export function resolveCalendarBiweeklyCycle(
  referenceIsoDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarBiweeklyCycleWindow {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((referenceIsoDate || '').trim());
  if (!match) {
    throw new Error(`Data de referência inválida para ciclo quinzenal: "${referenceIsoDate}".`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const monthStr = String(month).padStart(2, '0');

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error(`Data de referência fora do calendário: "${referenceIsoDate}".`);
  }

  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > lastDayOfMonth) {
    throw new Error(`Dia inválido para o mês informado: "${referenceIsoDate}".`);
  }

  const isFirstHalf = day <= 15;
  const periodStartDate = isFirstHalf ? `${year}-${monthStr}-01` : `${year}-${monthStr}-16`;
  const periodEndDate = isFirstHalf
    ? `${year}-${monthStr}-15`
    : `${year}-${monthStr}-${String(lastDayOfMonth).padStart(2, '0')}`;
  const cycleKey = `${year}-${monthStr}-${isFirstHalf ? 'Q1' : 'Q2'}`;
  const issuedDate = addCalendarDaysIso(periodEndDate, 1);
  const safeDueDays = Math.max(1, Math.floor(dueDays));
  const dueDate = addCalendarDaysIso(issuedDate, safeDueDays);

  const periodStartMs = Date.parse(`${periodStartDate}T00:00:00.000-03:00`);
  const periodEndMs = Date.parse(`${periodEndDate}T23:59:59.999-03:00`);

  return {
    cycleKey,
    billingFrequency: 'quinzenal',
    periodStartDate,
    periodEndDate,
    periodStartMs,
    periodEndMs,
    issuedDate,
    dueDate,
  };
}

/**
 * Resolve a janela da última quinzena encerrada considerando uma data de referência (YYYY-MM-DD).
 * - Se o dia de referência >= 16: retorna a 1ª quinzena do mesmo mês (01..15).
 * - Se o dia de referência <= 15: retorna a 2ª quinzena do mês anterior (16..último dia do mês anterior).
 */
export function resolvePreviousClosedBiweeklyCycle(
  asOfIsoDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarBiweeklyCycleWindow {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((asOfIsoDate || '').trim());
  if (!match) {
    throw new Error(`Data de referência inválida para ciclo anterior: "${asOfIsoDate}".`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > lastDayOfMonth) {
    throw new Error(`Data de referência fora do calendário: "${asOfIsoDate}".`);
  }

  if (day >= 16) {
    const monthStr = String(month).padStart(2, '0');
    return resolveCalendarBiweeklyCycle(`${year}-${monthStr}-01`, dueDays);
  }

  const prevMonthDate = new Date(Date.UTC(year, month - 1, 0));
  const prevYear = prevMonthDate.getUTCFullYear();
  const prevMonth = String(prevMonthDate.getUTCMonth() + 1).padStart(2, '0');
  return resolveCalendarBiweeklyCycle(`${prevYear}-${prevMonth}-16`, dueDays);
}

/**
 * Lista todas as janelas quinzenais por calendário (Q1 e Q2) que cobrem [startIsoDate, endIsoDate].
 */
export function listCalendarBiweeklyCyclesInRange(
  startIsoDate: string,
  endIsoDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarBiweeklyCycleWindow[] {
  const firstWindow = resolveCalendarBiweeklyCycle(startIsoDate, dueDays);
  const lastWindow = resolveCalendarBiweeklyCycle(endIsoDate, dueDays);
  if (firstWindow.periodStartDate > lastWindow.periodStartDate) {
    return [];
  }

  const windows: CalendarBiweeklyCycleWindow[] = [];
  let cursorDate = firstWindow.periodStartDate;
  while (cursorDate <= lastWindow.periodEndDate) {
    const win = resolveCalendarBiweeklyCycle(cursorDate, dueDays);
    windows.push(win);
    cursorDate = addCalendarDaysIso(win.periodEndDate, 1);
  }
  return windows;
}

export interface CalendarMonthlyCycleWindow {
  cycleKey: string;
  billingFrequency: 'mensal';
  periodStartDate: string;
  periodEndDate: string;
  periodStartMs: number;
  periodEndMs: number;
  issuedDate: string;
  dueDate: string;
}

export type CalendarBillingCycleWindow = CalendarBiweeklyCycleWindow | CalendarMonthlyCycleWindow;

export function isCycleKeyBiweekly(cycleKey: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])-(Q1|Q2)$/.test((cycleKey || '').trim());
}

export function isCycleKeyMonthly(cycleKey: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test((cycleKey || '').trim());
}

/**
 * Calcula a janela canônica de ciclo mensal por calendário (fuso America/Sao_Paulo, UTC-03:00):
 * - Período: dia 01 ao último dia do mês (cycleKey = 'YYYY-MM')
 * - Emissão: dia 01 do mês seguinte
 * - Vencimento: +5 dias corridos após a emissão (padrão)
 */
export function resolveCalendarMonthlyCycle(
  referenceIsoDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarMonthlyCycleWindow {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((referenceIsoDate || '').trim());
  if (!match) {
    throw new Error(`Data de referência inválida para ciclo mensal: "${referenceIsoDate}".`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const monthStr = String(month).padStart(2, '0');

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error(`Data de referência fora do calendário: "${referenceIsoDate}".`);
  }

  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > lastDayOfMonth) {
    throw new Error(`Dia inválido para o mês informado: "${referenceIsoDate}".`);
  }

  const periodStartDate = `${year}-${monthStr}-01`;
  const periodEndDate = `${year}-${monthStr}-${String(lastDayOfMonth).padStart(2, '0')}`;
  const cycleKey = `${year}-${monthStr}`;
  const issuedDate = addCalendarDaysIso(periodEndDate, 1);
  const safeDueDays = Math.max(1, Math.floor(dueDays));
  const dueDate = addCalendarDaysIso(issuedDate, safeDueDays);

  const periodStartMs = Date.parse(`${periodStartDate}T00:00:00.000-03:00`);
  const periodEndMs = Date.parse(`${periodEndDate}T23:59:59.999-03:00`);

  return {
    cycleKey,
    billingFrequency: 'mensal',
    periodStartDate,
    periodEndDate,
    periodStartMs,
    periodEndMs,
    issuedDate,
    dueDate,
  };
}

/**
 * Resolve a janela do último mês calendário encerrado considerando `asOfIsoDate` (YYYY-MM-DD).
 */
export function resolvePreviousClosedMonthlyCycle(
  asOfIsoDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarMonthlyCycleWindow {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((asOfIsoDate || '').trim());
  if (!match) {
    throw new Error(`Data de referência inválida para ciclo mensal anterior: "${asOfIsoDate}".`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > lastDayOfMonth) {
    throw new Error(`Data de referência fora do calendário: "${asOfIsoDate}".`);
  }

  const prevMonthDate = new Date(Date.UTC(year, month - 1, 0));
  const prevYear = prevMonthDate.getUTCFullYear();
  const prevMonth = String(prevMonthDate.getUTCMonth() + 1).padStart(2, '0');
  return resolveCalendarMonthlyCycle(`${prevYear}-${prevMonth}-01`, dueDays);
}

/**
 * Lista todas as janelas mensais por calendário (YYYY-MM) que cobrem [startIsoDate, endIsoDate].
 */
export function listCalendarMonthlyCyclesInRange(
  startIsoDate: string,
  endIsoDate: string,
  dueDays: number = DEFAULT_BILLING_DUE_DAYS
): CalendarMonthlyCycleWindow[] {
  const firstWindow = resolveCalendarMonthlyCycle(startIsoDate, dueDays);
  const lastWindow = resolveCalendarMonthlyCycle(endIsoDate, dueDays);
  if (firstWindow.periodStartDate > lastWindow.periodStartDate) {
    return [];
  }

  const windows: CalendarMonthlyCycleWindow[] = [];
  let cursorDate = firstWindow.periodStartDate;
  while (cursorDate <= lastWindow.periodEndDate) {
    const win = resolveCalendarMonthlyCycle(cursorDate, dueDays);
    windows.push(win);
    cursorDate = addCalendarDaysIso(win.periodEndDate, 1);
  }
  return windows;
}

export type CalculatedBiweeklyCycleStatus =
  | 'aberto'
  | 'emitido'
  | 'parcialmente_pago'
  | 'pago'
  | 'vencido'
  | 'sem_movimento'
  | 'cancelado';

export type CalculatedBillingCycleStatus = CalculatedBiweeklyCycleStatus;

/**
 * Calcula o status do ciclo de cobrança (quinzenal ou mensal) com base em saldo devedor,
 * pagamentos confirmados e vencimento.
 * - Não aplica suspensão por inadimplência nesta etapa (apenas classifica como 'vencido').
 */
export function resolveBiweeklyCycleStatus(params: {
  periodEndDate: string;
  dueDate: string;
  asOfDate: string;
  salesCount: number;
  netCommissionDue: number;
  paidAmount: number;
  existingStatus?: string | null;
}): CalculatedBiweeklyCycleStatus {
  if (params.existingStatus === 'cancelado') {
    return 'cancelado';
  }

  const netCents = Math.max(0, toCents(params.netCommissionDue));
  const paidCents = Math.max(0, toCents(params.paidAmount));
  const remainingCents = Math.max(0, netCents - paidCents);

  if (netCents === 0) {
    if (params.asOfDate <= params.periodEndDate) {
      return 'aberto';
    }
    return params.salesCount === 0 ? 'sem_movimento' : 'pago';
  }

  if (remainingCents === 0) {
    return 'pago';
  }

  if (params.asOfDate > params.dueDate) {
    return 'vencido';
  }

  if (paidCents > 0) {
    return 'parcialmente_pago';
  }

  if (params.asOfDate <= params.periodEndDate) {
    return 'aberto';
  }

  return 'emitido';
}

export const resolveBillingCycleStatus = resolveBiweeklyCycleStatus;

// ============================================================================
// REGRAS DE SUSPENSÃO POR INADIMPLÊNCIA E EXPORTAÇÃO (ETAPA C)
// ============================================================================

export const DEFAULT_DELINQUENCY_SUSPENSION_DAYS = 15;

const DELINQUENCY_ELIGIBLE_CYCLE_STATUSES = new Set<string>([
  'emitido',
  'parcialmente_pago',
  'vencido',
  'inadimplente_suspenso',
]);

/**
 * Calcula a diferença exata em dias corridos entre duas datas ISO (YYYY-MM-DD): end - start.
 */
export function calculateCalendarDaysBetweenIso(startIsoDate: string, endIsoDate: string): number {
  const startMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec((startIsoDate || '').trim());
  const endMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec((endIsoDate || '').trim());
  if (!startMatch || !endMatch) {
    throw new Error(`Datas ISO inválidas para cálculo de dias: "${startIsoDate}" -> "${endIsoDate}".`);
  }
  const startUtc = Date.UTC(Number(startMatch[1]), Number(startMatch[2]) - 1, Number(startMatch[3]));
  const endUtc = Date.UTC(Number(endMatch[1]), Number(endMatch[2]) - 1, Number(endMatch[3]));
  return Math.trunc((endUtc - startUtc) / (24 * 60 * 60 * 1000));
}

/**
 * Calcula quantos dias corridos se passaram após o vencimento (`due_date`) até `asOfDate`.
 * Retorna 0 se ainda estiver no prazo ou na data do vencimento.
 */
export function calculateDaysPastDue(dueDateIso: string, asOfDateIso: string): number {
  return Math.max(0, calculateCalendarDaysBetweenIso(dueDateIso, asOfDateIso));
}

/**
 * Regra canônica da Etapa C:
 * O ciclo só é elegível para suspensão por inadimplência quando:
 * - Possui saldo devedor em aberto (`remainingAmount > 0`);
 * - Está em status cobrável (`emitido`, `parcialmente_pago`, `vencido`, `inadimplente_suspenso`);
 * - Completou 15 ou mais dias corridos de atraso contados após o vencimento (`dueDate`).
 */
export function isCycleEligibleForDelinquencySuspension(params: {
  status: string;
  remainingAmount: number;
  dueDate: string;
  asOfDate: string;
  suspensionDays?: number;
}): boolean {
  if (!DELINQUENCY_ELIGIBLE_CYCLE_STATUSES.has(String(params.status || '').trim())) {
    return false;
  }
  if (toCents(Number(params.remainingAmount || 0)) <= 0) {
    return false;
  }
  const threshold = Math.max(1, Math.floor(params.suspensionDays ?? DEFAULT_DELINQUENCY_SUSPENSION_DAYS));
  return calculateDaysPastDue(params.dueDate, params.asOfDate) >= threshold;
}

/**
 * Determina o `billing_status` agregado de um quiosque a partir de seus ciclos.
 */
export function resolveKioskAggregateBillingStatus(
  cycles: Array<{
    status: string;
    remainingAmount: number;
    dueDate: string;
    issuedDate?: string;
  }>,
  asOfDate: string,
  suspensionDays: number = DEFAULT_DELINQUENCY_SUSPENSION_DAYS
): 'regular' | 'aviso_vencimento' | 'em_atraso' | 'suspenso_inadimplencia' {
  let hasOverdueSubThreshold = false;
  let hasUpcomingDue = false;
  const threshold = Math.max(1, Math.floor(suspensionDays));
  const warningCutoff = addCalendarDaysIso(asOfDate, 2);

  for (const c of cycles) {
    if (c.status === 'cancelado' || c.status === 'pago' || c.status === 'sem_movimento') {
      continue;
    }
    if (toCents(Number(c.remainingAmount || 0)) <= 0) {
      continue;
    }

    const daysPastDue = calculateDaysPastDue(c.dueDate, asOfDate);
    if (daysPastDue >= threshold && DELINQUENCY_ELIGIBLE_CYCLE_STATUSES.has(c.status)) {
      return 'suspenso_inadimplencia';
    }
    if (daysPastDue > 0) {
      hasOverdueSubThreshold = true;
    } else if (
      c.status === 'emitido' ||
      c.status === 'parcialmente_pago'
    ) {
      const issuedOk = !c.issuedDate || asOfDate >= c.issuedDate;
      if (issuedOk && c.dueDate <= warningCutoff) {
        hasUpcomingDue = true;
      }
    }
  }

  if (hasOverdueSubThreshold) return 'em_atraso';
  if (hasUpcomingDue) return 'aviso_vencimento';
  return 'regular';
}

/**
 * Escapa células CSV seguindo RFC-4180 com neutralização de fórmulas (=, +, -, @, tab, cr).
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// ============================================================================
// MÓDULO FINANCEIRO — TAXAS POR MODALIDADE, STATUS E PERÍODOS
// ============================================================================

export const PAYMENT_ENTRY_STATUSES = [
  'confirmado',
  'pendente',
  'cancelado',
  'estornado',
] as const;
export type PaymentEntryStatusType = (typeof PAYMENT_ENTRY_STATUSES)[number];

export function isValidPaymentEntryStatus(value: unknown): value is PaymentEntryStatusType {
  return (
    typeof value === 'string' &&
    (value === 'confirmado' ||
      value === 'pendente' ||
      value === 'cancelado' ||
      value === 'estornado')
  );
}

export function formatPaymentStatusLabel(status: string | null | undefined): string {
  switch (String(status || '').trim()) {
    case 'confirmado':
      return 'Confirmado';
    case 'pendente':
      return 'Pendente';
    case 'cancelado':
      return 'Cancelado';
    case 'estornado':
      return 'Estornado';
    default:
      return 'Desconhecido';
  }
}

export const DEFAULT_PAYMENT_MODALITY_RATES: Record<PosPaymentModality, number> = {
  credito: 0,
  debito: 0,
  pix: 0,
  dinheiro: 0,
};

/**
 * Valida uma taxa percentual de modalidade de pagamento (0 a 100%, até 2 casas decimais).
 */
export function validatePaymentFeePercentage(raw: unknown): {
  valid: boolean;
  value: number | null;
  error?: string;
} {
  if (raw === null || raw === undefined || raw === '') {
    return { valid: false, value: null, error: 'Informe um percentual válido entre 0% e 100%.' };
  }
  const normalized =
    typeof raw === 'string' ? raw.trim().replace(',', '.') : raw;
  const parsed = typeof normalized === 'number' ? normalized : Number(normalized);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    return { valid: false, value: null, error: 'A taxa deve estar entre 0% e 100%.' };
  }
  const scaled = parsed * 100;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6) {
    return { valid: false, value: null, error: 'Informe no máximo 2 casas decimais para a taxa.' };
  }
  return { valid: true, value: rounded / 100 };
}

/**
 * Calcula taxa estimada da operadora e valor líquido estimado usando aritmética inteira de centavos.
 * Fórmula oficial:
 *   taxa = roundHalfUp(valorBrutoCentavos * (percentual / 100))
 *   liquido = max(0, valorBrutoCentavos - taxa)
 */
export function calculatePaymentModalityFee(
  grossAmountCents: number,
  feePercentage: number
): {
  feePercentage: number;
  feeCents: number;
  feeAmount: number;
  netCents: number;
  netAmount: number;
} {
  const safeGrossCents = Math.max(0, Math.round(Number(grossAmountCents) || 0));
  const safePct = Number.isFinite(feePercentage)
    ? Math.max(0, Math.min(100, Math.round(feePercentage * 100) / 100))
    : 0;
  // Aritmética decimal exata em basis points (0..10000) com arredondamento half-up,
  // idêntica ao PostgreSQL ROUND((amount_cents::NUMERIC * fee_percentage) / 100.0, 0).
  // Elimina desvios binários IEEE-754 (ex.: R$ 1,25 * 2,80% = 3,5 centavos -> 4 centavos).
  const feeBasisPoints = Math.round(safePct * 100);
  const feeCentsRaw = Number(
    (BigInt(safeGrossCents) * BigInt(feeBasisPoints) + 5000n) / 10000n
  );
  const feeCents = Math.min(safeGrossCents, feeCentsRaw);
  const netCents = Math.max(0, safeGrossCents - feeCents);
  return {
    feePercentage: safePct,
    feeCents,
    feeAmount: fromCents(feeCents),
    netCents,
    netAmount: fromCents(netCents),
  };
}

/**
 * Retorna a data ISO atual no fuso horário de Brasília (America/Sao_Paulo, UTC-03:00).
 */
export function getBrazilIsoDate(nowMs: number = Date.now()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowMs));
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fallback abaixo
  }
  const shifted = new Date(nowMs - 3 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

export function isValidIsoDateString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= lastDay;
}

export interface ResolvedFinancialPeriod {
  preset:
    | 'hoje'
    | 'ontem'
    | 'ultimos_7_dias'
    | 'ultimos_30_dias'
    | 'este_mes'
    | 'mes_anterior'
    | 'personalizado';
  startDate: string;
  endDate: string;
  startMs: number;
  endMs: number;
  previousStartDate: string;
  previousEndDate: string;
  previousStartMs: number;
  previousEndMs: number;
}

export function resolveFinancialDateRange(params: {
  preset?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  nowMs?: number;
}): ResolvedFinancialPeriod {
  const today = getBrazilIsoDate(params.nowMs ?? Date.now());
  const rawPreset = String(params.preset || 'este_mes').trim();

  let preset: ResolvedFinancialPeriod['preset'] = 'este_mes';
  let startDate = today;
  let endDate = today;

  if (rawPreset === 'hoje') {
    preset = 'hoje';
    startDate = today;
    endDate = today;
  } else if (rawPreset === 'ontem') {
    preset = 'ontem';
    const yesterday = addCalendarDaysIso(today, -1);
    startDate = yesterday;
    endDate = yesterday;
  } else if (rawPreset === 'ultimos_7_dias') {
    preset = 'ultimos_7_dias';
    startDate = addCalendarDaysIso(today, -6);
    endDate = today;
  } else if (rawPreset === 'ultimos_30_dias') {
    preset = 'ultimos_30_dias';
    startDate = addCalendarDaysIso(today, -29);
    endDate = today;
  } else if (rawPreset === 'mes_anterior') {
    preset = 'mes_anterior';
    const prevMonth = resolvePreviousClosedMonthlyCycle(today);
    startDate = prevMonth.periodStartDate;
    endDate = prevMonth.periodEndDate;
  } else if (rawPreset === 'personalizado') {
    if (!isValidIsoDateString(params.startDate) || !isValidIsoDateString(params.endDate)) {
      throw new Error('Informe data inicial e data final válidas (YYYY-MM-DD) para o período personalizado.');
    }
    const s = params.startDate.trim();
    const e = params.endDate.trim();
    if (s > e) {
      throw new Error('A data inicial não pode ser maior que a data final.');
    }
    preset = 'personalizado';
    startDate = s;
    endDate = e;
  } else {
    preset = 'este_mes';
    const curMonth = resolveCalendarMonthlyCycle(today);
    startDate = curMonth.periodStartDate;
    endDate = curMonth.periodEndDate;
  }

  let previousStartDate: string;
  let previousEndDate: string;
  if (preset === 'este_mes') {
    const prev = resolvePreviousClosedMonthlyCycle(today);
    previousStartDate = prev.periodStartDate;
    previousEndDate = prev.periodEndDate;
  } else if (preset === 'mes_anterior') {
    const prev = resolvePreviousClosedMonthlyCycle(startDate);
    previousStartDate = prev.periodStartDate;
    previousEndDate = prev.periodEndDate;
  } else {
    const spanDays = Math.max(1, calculateCalendarDaysBetweenIso(startDate, endDate) + 1);
    previousEndDate = addCalendarDaysIso(startDate, -1);
    previousStartDate = addCalendarDaysIso(previousEndDate, -(spanDays - 1));
  }

  return {
    preset,
    startDate,
    endDate,
    startMs: Date.parse(`${startDate}T00:00:00.000-03:00`),
    endMs: Date.parse(`${endDate}T23:59:59.999-03:00`),
    previousStartDate,
    previousEndDate,
    previousStartMs: Date.parse(`${previousStartDate}T00:00:00.000-03:00`),
    previousEndMs: Date.parse(`${previousEndDate}T23:59:59.999-03:00`),
  };
}

export function calculatePercentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(previous) || previous <= 0) {
    return current > 0 ? 100 : 0;
  }
  const change = ((current - previous) / previous) * 100;
  return Math.round(change * 10) / 10;
}

export const ALLOWED_PAYMENT_STATUS_TRANSITIONS: Record<
  PaymentEntryStatusType,
  PaymentEntryStatusType[]
> = {
  pendente: ['confirmado', 'cancelado'],
  confirmado: ['estornado'],
  cancelado: [],
  estornado: [],
};




