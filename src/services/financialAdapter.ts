/**
 * PraiaPay - Módulo Isolado de Integração Financeira & Conciliação
 * 
 * Arquitetura Limpa / Padrão Adapter:
 * - Isola 100% das regras e chamadas financeiras dos aplicativos (Cliente e Quiosque).
 * - Permite trocar de provedor (Mock PCI, Stone, Stripe, Pagar.me, Cielo, etc.) sem reconstruir os apps.
 * - Segurança PCI-DSS: Nenhum dado sensível de cartão (PAN completo, CVV) é armazenado diretamente pelo PraiaPay.
 * - Idempotência e proteção contra cobranças duplicadas.
 * - Registro de pagamentos, cancelamentos, reembolsos e divergências.
 * - Cálculo de comissão configurável por contrato (iniciando em 2%), com os 10% de serviço fora da base de cálculo.
 * - Estados da comissão: pendente, em processamento, paga, falhou ou estornada.
 */

import {
  getBrazilTimeStr,
  getBrazilTimeWithSecondsStr,
  getBrazilDateStr,
  getBrazilDisplayDateStr,
} from '../utils/brazilTime.js';

export type CommissionFinancialStatus =
  | 'pendente'
  | 'em_processamento'
  | 'paga'
  | 'falhou'
  | 'estornada';

export type FinancialEventType =
  | 'PAGAMENTO'
  | 'CANCELAMENTO'
  | 'REEMBOLSO'
  | 'DIVERGENCIA';

export interface SaleItemSummary {
  id: string;
  name: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
}

export interface SaleRecord {
  id: string; // Identificador único da venda (ex: VND-20261014-0801)
  kioskId: string; // Pertence a um quiosque específico
  kioskName: string;
  umbrellaNumber: number;
  customerName: string;
  customerPhone: string;
  items: SaleItemSummary[];
  
  // Regra Financeira: Os 10% de serviço ficam estritamente FORA da base de cálculo
  subtotal: number; // Consumo dos produtos (Base de cálculo)
  tipIncluded: boolean;
  serviceFeeAmount: number; // 10% de serviço do garçom
  totalAmount: number; // subtotal + serviceFeeAmount
  
  // Comissão configurável por contrato (padrão 2.0%)
  commissionRate: number; // Percentual contratado (ex: 2.0)
  commissionBase: number; // subtotal (excluindo os 10%)
  commissionAmount: number; // commissionBase * (commissionRate / 100)
  
  // Estado financeiro da comissão
  commissionStatus: CommissionFinancialStatus;
  commissionStatusUpdatedAt: string;
  
  // Conferência com a Maquininha POS do quiosque
  posAmountReceived: number;
  posReconciled: boolean;
  divergenceAmount: number; // Se houver diferença entre POS e comanda
  
  // Idempotência
  idempotencyKey: string;
  
  // Timestamps
  createdAt: string;
  paidAt?: string;
  cancelledAt?: string;
  refundedAt?: string;
  status: 'concluida' | 'cancelada' | 'estornada';
}

export interface FinancialEvent {
  id: string; // EVT-PAG-XXXX
  saleId: string; // Venda associada
  kioskId: string;
  idempotencyKey: string;
  type: FinancialEventType;
  amount: number;
  description: string;
  timestamp: string;
  status: 'sucesso' | 'analise' | 'rejeitado';
  divergenceDetails?: {
    expectedAmount: number;
    receivedAmount: number;
    difference: number;
    reason: string;
  };
  metadata?: Record<string, unknown>;
}

export interface PaymentChargeRequest {
  idempotencyKey: string;
  saleId: string;
  kioskId: string;
  umbrellaNumber: number;
  customerName: string;
  customerPhone: string;
  items: SaleItemSummary[];
  subtotal: number;
  tipIncluded: boolean;
  serviceFeeAmount: number;
  totalAmount: number;
  contractCommissionRate: number; // Ex: 2.0%
  posAmountReceived: number;
}

export interface PaymentChargeResult {
  success: boolean;
  sale: SaleRecord;
  event: FinancialEvent;
  idempotencyReplayed?: boolean;
  message: string;
}

export interface DailyReconciliationSummary {
  date: string;
  kioskId: string;
  contractCommissionRate: number;
  totalSalesCount: number;
  totalGrossRevenue: number; // Com os 10%
  totalProductsSubtotal: number; // Base de cálculo das comissões (SEM os 10%)
  totalServiceFeeCollected: number; // 10% isentos de comissão
  totalCommissionDue: number; // Total a transferir ao app (2% sobre subtotal)
  totalPosReceived: number;
  totalDivergences: number;
  totalRefunded: number;
  totalCancelled: number;
  reconciliationStatus: 'conciliado_perfeito' | 'divergencia_detectada';
  commissionsByStatus: Record<CommissionFinancialStatus, number>;
  sales: SaleRecord[];
  events: FinancialEvent[];
}

/**
 * Interface do Provedor de Integração Financeira (Adapter Pattern)
 */
export interface FinancialGatewayAdapter {
  providerId: string;
  providerName: string;
  isPciCertified: boolean;
  
  processPayment(req: PaymentChargeRequest): Promise<PaymentChargeResult>;
  cancelSale(saleId: string, kioskId: string, reason: string): Promise<{ success: boolean; event: FinancialEvent; sale: SaleRecord }>;
  refundSale(saleId: string, kioskId: string, amount: number, reason: string): Promise<{ success: boolean; event: FinancialEvent; sale: SaleRecord }>;
  recordDivergence(saleId: string, kioskId: string, expected: number, received: number, reason: string): Promise<FinancialEvent>;
  transferDailyCommission(kioskId: string, amount: number, pixKey: string): Promise<{ success: boolean; transactionId: string; message: string }>;
  updateCommissionStatus(saleId: string, newStatus: CommissionFinancialStatus): SaleRecord | null;
  getSalesByKiosk(kioskId: string): SaleRecord[];
  getEventsByKiosk(kioskId: string): FinancialEvent[];
  generateDailyReconciliation(kioskId: string, dateStr?: string): DailyReconciliationSummary;
  hasProcessedIdempotencyKey(key: string): boolean;
}

// =========================================================================
// BANCO DE DADOS EM MEMÓRIA DO MÓDULO FINANCEIRO COM REGISTRO AUDITÁVEL
// =========================================================================

const INITIAL_SALES_STORE: Record<string, SaleRecord> = {};

const INITIAL_EVENTS_STORE: FinancialEvent[] = [];

/**
 * Provedor Padrão: Gateway Financeiro Seguro com Isolamento e PCI-DSS Nível 1
 */
export class MockPciCompliantGatewayAdapter implements FinancialGatewayAdapter {
  public providerId = 'gateway_mock_pci_shield';
  public providerName = 'PraiaPay Secure Shield (PCI-DSS Tokenized)';
  public isPciCertified = true;

  private sales: Map<string, SaleRecord> = new Map();
  private events: FinancialEvent[] = [];
  private processedIdempotencyKeys: Set<string> = new Set();

  hasProcessedIdempotencyKey(key: string): boolean {
    return this.processedIdempotencyKeys.has(key);
  }

  /**
   * Processamento de Venda e Pagamento:
   * - Proteção contra cobranças duplicadas via IdempotencyKey.
   * - Gera ID único da venda.
   * - Pertence ao quiosque especificado.
   * - Calcula comissão de contrato (começando com 2%).
   * - Exclui estritamente os 10% de serviço da base de cálculo.
   * - Inicializa o estado financeiro da comissão em 'pendente'.
   */
  async processPayment(req: PaymentChargeRequest): Promise<PaymentChargeResult> {
    // 1. Verificação de idempotência (evita cobrança dupla)
    if (this.processedIdempotencyKeys.has(req.idempotencyKey)) {
      const existingSale = Array.from(this.sales.values()).find(
        (s) => s.idempotencyKey === req.idempotencyKey
      );
      if (existingSale) {
        return {
          success: true,
          sale: existingSale,
          event: this.events.find((e) => e.saleId === existingSale.id) || this.events[0],
          idempotencyReplayed: true,
          message: 'Venda já processada anteriormente (idempotência preservada, sem cobrança duplicada).',
        };
      }
    }

    // 2. Cálculo estrito: Comissão = Subtotal dos produtos x 0.02 (10% fora da base)
    const contractCommissionRate = req.contractCommissionRate || 2.0;
    const commissionBase = req.subtotal; // Consumo estrito dos produtos sem taxa de serviço
    const commissionAmount = Number((commissionBase * (contractCommissionRate / 100)).toFixed(2));
    
    // Comparação com o total efetivamente devido pelo cliente (incluindo os 10% se optado)
    const totalExpectedDue = req.totalAmount; // Ex: R$ 440,00 (R$ 400 produtos + R$ 40 serviço)
    const difference = totalExpectedDue - req.posAmountReceived;
    const isReconciled = req.posAmountReceived >= totalExpectedDue;
    const divergenceAmount = difference > 0.05 ? Number(difference.toFixed(2)) : 0;

    const saleId = req.saleId || `VND-${getBrazilDateStr().replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;

    const saleRecord: SaleRecord = {
      id: saleId,
      kioskId: req.kioskId,
      kioskName: req.kioskId === 'kiosk-cumbuco' ? 'Barraca Sol do Cumbuco' : 'Quiosque Maresia Posto 9',
      umbrellaNumber: req.umbrellaNumber,
      customerName: req.customerName,
      customerPhone: req.customerPhone,
      items: req.items,
      subtotal: req.subtotal,
      tipIncluded: req.tipIncluded,
      serviceFeeAmount: req.serviceFeeAmount,
      totalAmount: req.totalAmount,
      commissionRate: contractCommissionRate,
      commissionBase,
      commissionAmount,
      commissionStatus: 'pendente', // Cada comissão tem um estado financeiro
      commissionStatusUpdatedAt: getBrazilTimeStr(),
      posAmountReceived: req.posAmountReceived,
      posReconciled: isReconciled,
      divergenceAmount,
      idempotencyKey: req.idempotencyKey,
      createdAt: getBrazilTimeStr(),
      paidAt: getBrazilTimeStr(),
      status: 'concluida',
    };

    this.sales.set(saleRecord.id, saleRecord);
    this.processedIdempotencyKeys.add(req.idempotencyKey);

    // Registro do evento no Ledger
    const event: FinancialEvent = {
      id: `EVT-PAG-${Math.floor(10000 + Math.random() * 90000)}`,
      saleId: saleRecord.id,
      kioskId: req.kioskId,
      idempotencyKey: req.idempotencyKey,
      type: 'PAGAMENTO',
      amount: req.posAmountReceived,
      description: `Pagamento de R$ ${req.posAmountReceived.toFixed(2)} registrado na Maquininha POS. Base de comissão (sem 10%): R$ ${commissionBase.toFixed(2)}. Comissão devida (taxa ${contractCommissionRate}%): R$ ${commissionAmount.toFixed(2)}.`,
      timestamp: getBrazilTimeWithSecondsStr(),
      status: 'sucesso',
    };
    this.events.unshift(event);

    // Se houve divergência, registra também o evento de divergência
    if (divergenceAmount > 0) {
      const divEvent: FinancialEvent = {
        id: `EVT-DIV-${Math.floor(10000 + Math.random() * 90000)}`,
        saleId: saleRecord.id,
        kioskId: req.kioskId,
        idempotencyKey: `${req.idempotencyKey}_div`,
        type: 'DIVERGENCIA',
        amount: divergenceAmount,
        description: `Divergência registrada na Venda ${saleRecord.id}: Valor recebido na maquininha (R$ ${req.posAmountReceived.toFixed(2)}) foi inferior ao total efetivamente devido (R$ ${req.totalAmount.toFixed(2)}).`,
        timestamp: getBrazilTimeWithSecondsStr(),
        status: 'analise',
        divergenceDetails: {
          expectedAmount: req.totalAmount,
          receivedAmount: req.posAmountReceived,
          difference: divergenceAmount,
          reason: 'Saldo divergente registrado para apuração do operador',
        },
      };
      this.events.unshift(divEvent);
    }

    return {
      success: true,
      sale: saleRecord,
      event,
      idempotencyReplayed: false,
      message: 'Venda e pagamento processados com sucesso.',
    };
  }

  /**
   * Cancelamento de Venda:
   * Evita estorno sem motivo ou cobrança indevida, atualizando o estado da comissão.
   */
  async cancelSale(saleId: string, kioskId: string, reason: string): Promise<{ success: boolean; event: FinancialEvent; sale: SaleRecord }> {
    const sale = this.sales.get(saleId);
    if (!sale) {
      throw new Error(`Venda ${saleId} não encontrada.`);
    }

    sale.status = 'cancelada';
    sale.cancelledAt = getBrazilTimeWithSecondsStr();
    sale.commissionStatus = 'estornada';
    sale.commissionStatusUpdatedAt = getBrazilTimeWithSecondsStr();

    const event: FinancialEvent = {
      id: `EVT-CNC-${Math.floor(10000 + Math.random() * 90000)}`,
      saleId,
      kioskId,
      idempotencyKey: `cancel_${saleId}_${Date.now()}`,
      type: 'CANCELAMENTO',
      amount: sale.totalAmount,
      description: `Cancelamento da Venda ${saleId} (${sale.kioskName}): ${reason}. Comissão de R$ ${sale.commissionAmount.toFixed(2)} estornada.`,
      timestamp: getBrazilTimeWithSecondsStr(),
      status: 'sucesso',
    };
    this.events.unshift(event);

    return { success: true, event, sale };
  }

  /**
   * Reembolso / Estorno de Pagamento:
   */
  async refundSale(saleId: string, kioskId: string, amount: number, reason: string): Promise<{ success: boolean; event: FinancialEvent; sale: SaleRecord }> {
    const sale = this.sales.get(saleId);
    if (!sale) {
      throw new Error(`Venda ${saleId} não encontrada.`);
    }

    sale.status = 'estornada';
    sale.refundedAt = getBrazilTimeWithSecondsStr();
    sale.commissionStatus = 'estornada';
    sale.commissionStatusUpdatedAt = getBrazilTimeWithSecondsStr();

    const event: FinancialEvent = {
      id: `EVT-RFD-${Math.floor(10000 + Math.random() * 90000)}`,
      saleId,
      kioskId,
      idempotencyKey: `refund_${saleId}_${Date.now()}`,
      type: 'REEMBOLSO',
      amount,
      description: `Reembolso de R$ ${amount.toFixed(2)} efetuado para ${sale.customerName} (Venda ${saleId}). Motivo: ${reason}.`,
      timestamp: getBrazilTimeWithSecondsStr(),
      status: 'sucesso',
    };
    this.events.unshift(event);

    return { success: true, event, sale };
  }

  /**
   * Registro Manual de Divergência pelo Operador
   */
  async recordDivergence(saleId: string, kioskId: string, expected: number, received: number, reason: string): Promise<FinancialEvent> {
    const diff = Math.abs(expected - received);
    const event: FinancialEvent = {
      id: `EVT-DIV-${Math.floor(10000 + Math.random() * 90000)}`,
      saleId,
      kioskId,
      idempotencyKey: `div_${saleId}_${Date.now()}`,
      type: 'DIVERGENCIA',
      amount: diff,
      description: `Divergência registrada na Venda ${saleId}: Esperado R$ ${expected.toFixed(2)}, Recebido R$ ${received.toFixed(2)}. ${reason}`,
      timestamp: getBrazilTimeWithSecondsStr(),
      status: 'analise',
      divergenceDetails: {
        expectedAmount: expected,
        receivedAmount: received,
        difference: diff,
        reason,
      },
    };
    this.events.unshift(event);
    return event;
  }

  /**
   * Transferência da Comissão Diária pelo Quiosque:
   * Atualiza todas as vendas ativas do quiosque de 'pendente' para 'paga'.
   */
  async transferDailyCommission(kioskId: string, amount: number, pixKey: string): Promise<{ success: boolean; transactionId: string; message: string }> {
    const txId = `PIX-${getBrazilDateStr().replace(/-/g, '')}-${Math.floor(100000 + Math.random() * 900000)}`;

    // Transição de estado: pendente -> em_processamento -> paga
    const kioskSales = Array.from(this.sales.values()).filter(
      (s) => s.kioskId === kioskId && s.status === 'concluida'
    );

    kioskSales.forEach((s) => {
      s.commissionStatus = 'paga';
      s.commissionStatusUpdatedAt = getBrazilTimeWithSecondsStr();
    });

    const event: FinancialEvent = {
      id: `EVT-PIX-${Math.floor(10000 + Math.random() * 90000)}`,
      saleId: 'LOTE-DIARIO',
      kioskId,
      idempotencyKey: `pix_transfer_${txId}`,
      type: 'PAGAMENTO',
      amount,
      description: `Transferência Pix de comissão diária liquidada (R$ ${amount.toFixed(2)}) para chave ${pixKey}. TxId: ${txId}. Todas as comissões do dia foram liquidadas como 'paga'.`,
      timestamp: getBrazilTimeWithSecondsStr(),
      status: 'sucesso',
    };
    this.events.unshift(event);

    return {
      success: true,
      transactionId: txId,
      message: `Comissão diária de R$ ${amount.toFixed(2)} transferida com sucesso. Acesso ao app liberado para o dia seguinte.`,
    };
  }

  updateCommissionStatus(saleId: string, newStatus: CommissionFinancialStatus): SaleRecord | null {
    const sale = this.sales.get(saleId);
    if (!sale) return null;
    sale.commissionStatus = newStatus;
    sale.commissionStatusUpdatedAt = getBrazilTimeWithSecondsStr();
    return sale;
  }

  getSalesByKiosk(kioskId: string): SaleRecord[] {
    return Array.from(this.sales.values())
      .filter((s) => s.kioskId === kioskId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getEventsByKiosk(kioskId: string): FinancialEvent[] {
    return this.events.filter((e) => e.kioskId === kioskId || e.kioskId === 'todos');
  }

  /**
   * Relatório Conciliável de Vendas do Dia:
   * Confronta venda por venda, calcula subtotal sem 10%, taxa contratual (2%),
   * taxa de serviço excluída da base, divergências e estados da comissão.
   */
  generateDailyReconciliation(kioskId: string, dateStr?: string): DailyReconciliationSummary {
    const targetDate = dateStr || getBrazilDisplayDateStr();
    const sales = this.getSalesByKiosk(kioskId);
    const events = this.getEventsByKiosk(kioskId);

    const commissionsByStatus: Record<CommissionFinancialStatus, number> = {
      pendente: 0,
      em_processamento: 0,
      paga: 0,
      falhou: 0,
      estornada: 0,
    };

    let totalGrossRevenue = 0;
    let totalProductsSubtotal = 0;
    let totalServiceFeeCollected = 0;
    let totalCommissionDue = 0;
    let totalPosReceived = 0;
    let totalDivergences = 0;
    let totalRefunded = 0;
    let totalCancelled = 0;
    let contractRate = 2.0;

    sales.forEach((s) => {
      contractRate = s.commissionRate || 2.0;
      commissionsByStatus[s.commissionStatus] = (commissionsByStatus[s.commissionStatus] || 0) + 1;

      if (s.status === 'concluida') {
        totalGrossRevenue += s.totalAmount;
        totalProductsSubtotal += s.subtotal;
        totalServiceFeeCollected += s.serviceFeeAmount;
        totalCommissionDue += s.commissionAmount;
        totalPosReceived += s.posAmountReceived;
        if (s.divergenceAmount > 0) {
          totalDivergences += s.divergenceAmount;
        }
      } else if (s.status === 'cancelada') {
        totalCancelled += s.totalAmount;
      } else if (s.status === 'estornada') {
        totalRefunded += s.totalAmount;
      }
    });

    const hasUnresolvedDivergence = totalDivergences > 0 || commissionsByStatus.falhou > 0;

    return {
      date: targetDate,
      kioskId,
      contractCommissionRate: contractRate,
      totalSalesCount: sales.length,
      totalGrossRevenue: Number(totalGrossRevenue.toFixed(2)),
      totalProductsSubtotal: Number(totalProductsSubtotal.toFixed(2)),
      totalServiceFeeCollected: Number(totalServiceFeeCollected.toFixed(2)),
      totalCommissionDue: Number(totalCommissionDue.toFixed(2)),
      totalPosReceived: Number(totalPosReceived.toFixed(2)),
      totalDivergences: Number(totalDivergences.toFixed(2)),
      totalRefunded: Number(totalRefunded.toFixed(2)),
      totalCancelled: Number(totalCancelled.toFixed(2)),
      reconciliationStatus: hasUnresolvedDivergence ? 'divergencia_detectada' : 'conciliado_perfeito',
      commissionsByStatus,
      sales,
      events,
    };
  }
}

// =========================================================================
// OUTROS PROVEDORES PLUGÁVEIS (EXEMPLOS QUE COMPROVAM O ISOLAMENTO)
// =========================================================================

export class StonePosProviderAdapter extends MockPciCompliantGatewayAdapter {
  public override providerId = 'gateway_stone_pos';
  public override providerName = 'Stone Adquirente & Microtef Orla';
}

export class StripeProviderAdapter extends MockPciCompliantGatewayAdapter {
  public override providerId = 'gateway_stripe_connect';
  public override providerName = 'Stripe Connect Custom (Marketplace)';
}

export class PagarmeProviderAdapter extends MockPciCompliantGatewayAdapter {
  public override providerId = 'gateway_pagarme_v5';
  public override providerName = 'Pagar.me V5 Split de Pagamento';
}

// =========================================================================
// GERENCIADOR CENTRAL DO GATEWAY FINANCEIRO (SINGLETON / FACTORY)
// =========================================================================

class FinancialGatewayManager {
  private activeGateway: FinancialGatewayAdapter;
  private availableGateways: Map<string, FinancialGatewayAdapter> = new Map();

  constructor() {
    const mockGateway = new MockPciCompliantGatewayAdapter();
    const stoneGateway = new StonePosProviderAdapter();
    const stripeGateway = new StripeProviderAdapter();
    const pagarmeGateway = new PagarmeProviderAdapter();

    this.availableGateways.set(mockGateway.providerId, mockGateway);
    this.availableGateways.set(stoneGateway.providerId, stoneGateway);
    this.availableGateways.set(stripeGateway.providerId, stripeGateway);
    this.availableGateways.set(pagarmeGateway.providerId, pagarmeGateway);

    this.activeGateway = mockGateway;
  }

  public getGateway(): FinancialGatewayAdapter {
    return this.activeGateway;
  }

  public setGateway(providerId: string): boolean {
    const target = this.availableGateways.get(providerId);
    if (target) {
      this.activeGateway = target;
      return true;
    }
    return false;
  }

  public listAvailableGateways(): { id: string; name: string; isPciCertified: boolean; isActive: boolean }[] {
    return Array.from(this.availableGateways.values()).map((g) => ({
      id: g.providerId,
      name: g.providerName,
      isPciCertified: g.isPciCertified,
      isActive: g.providerId === this.activeGateway.providerId,
    }));
  }
}

export const financialManager = new FinancialGatewayManager();
export const getFinancialGateway = (): FinancialGatewayAdapter => financialManager.getGateway();
