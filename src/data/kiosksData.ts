const heroImg = new URL('../assets/images/mobile_kiosk_hero_1791202083557.jpg', import.meta.url).href;
const pastelImg = new URL('../assets/images/mobile_pastel_siri_1791202098835.jpg', import.meta.url).href;
const moquecaImg = new URL('../assets/images/mobile_moqueca_dish_1791202109136.jpg', import.meta.url).href;
const polvoImg = new URL('../assets/images/mobile_polvo_brasa_1791202118875.jpg', import.meta.url).href;
const caipirinhaImg = new URL('../assets/images/mobile_caipirinha_drink_1791202129899.jpg', import.meta.url).href;
import { VerificationProofToken } from '../services/contactVerification/types';

export const MOBILE_HERO_IMAGE = heroImg;

export type MenuCategory =
  | 'Pratos'
  | 'Porções'
  | 'Bebidas'
  | 'Sobremesas'
  | 'Petiscos'
  | 'Principais'
  | 'Drinks'
  | 'Coco & Sucos';

export interface MenuItem {
  id: string;
  name: string;
  category: MenuCategory;
  description: string;
  price: number;
  prepTimeMinutes: number;
  inStock: boolean;
  stockQuantity?: number;
  imageUrl: string;
  servingInfo: string;
  voiceKeywords: string[];
}

export interface OrderItemEntry {
  id: string;
  orderGroupId?: string;
  umbrellaNumber?: number;
  menuItemId: string;
  name: string;
  unitPrice: number;
  quantity: number;
  notes: string;
  orderedBy: string;
  orderedVia: 'Voz' | 'Teclado';
  status:
    | 'Aguardando Aceite'
    | 'Aceite · Preparando'
    | 'Pronto para entrega'
    | 'Pronto para Entrega'
    | 'Entregue no Guarda-Sol'
    | 'Negado · Produto Acabou'
    | 'Arquivado';
  estimatedMinutes: number;
  timestamp: string;
  acceptedAt?: string;
  readyAt?: string;
  deliveredAt?: string;
  verifiedSecurityCode?: string;
  deniedReason?: string;
  deniedAt?: string;
  // Rastreabilidade oficial de autoria e responsabilidade
  responsibleAttendantId?: string;
  responsibleAttendantName?: string;
  placedByOperatorId?: string;
  placedByOperatorName?: string;
  originDeviceId?: string;
  clientRequestId?: string;
  deliveryPin?: string;
  createdAt?: number;
}

export type AttendantRole = 'gerente' | 'supervisor' | 'atendente';

export interface AttendantStaff {
  id: string;
  kioskId?: string;
  name: string;
  role: 'Garçom de Areia' | 'Atendente de Praia' | 'Supervisor de Areia' | AttendantRole;
  isAvailable: boolean;
  avatarInitials: string;
  assignedUmbrella?: number;
  assignedUmbrellas?: number[];
  status?: 'ativo' | 'pausado' | 'desativado';
  currentDeviceId?: string;
  lastLoginAt?: number;
  createdAt?: number;
}

export interface UmbrellaAssignmentHistoryEntry {
  id: string;
  kioskId: string;
  umbrellaNumber: number;
  previousAttendantId?: string | null;
  previousAttendantName?: string | null;
  newAttendantId?: string | null;
  newAttendantName?: string | null;
  requestedById: string;
  requestedByName: string;
  confirmedById?: string | null;
  confirmedByName?: string | null;
  actionType:
    | 'atribuicao_inicial'
    | 'transferencia_regular'
    | 'transferencia_direta_gerencia'
    | 'desatribuicao_por_desativacao';
  justification?: string | null;
  createdAt: number;
}

export interface AttendantCallEntry {
  id: string;
  kioskId: string;
  umbrellaNumber: number;
  activeSaleId?: string | null;
  customerName: string;
  status: 'pendente' | 'aceito' | 'encerrado' | 'cancelado';
  createdAt: number;
  acceptedByAttendantId?: string | null;
  acceptedByName?: string | null;
  acceptedAt?: number | null;
  closedByAttendantId?: string | null;
  closedByName?: string | null;
  closedAt?: number | null;
}

export type PosPaymentModality = 'credito' | 'debito' | 'pix' | 'dinheiro';

export type PaymentEntryStatus = 'confirmado' | 'pendente' | 'cancelado' | 'estornado';

export type FinancialPeriodPreset =
  | 'hoje'
  | 'ontem'
  | 'ultimos_7_dias'
  | 'ultimos_30_dias'
  | 'este_mes'
  | 'mes_anterior'
  | 'personalizado';

export interface PosPaymentEntry {
  modality: PosPaymentModality;
  amount: number;
}

export interface KioskPaymentModalityRates {
  credito: number;
  debito: number;
  pix: number;
  dinheiro: number;
  updatedAt?: number | null;
  updatedByName?: string | null;
}

export interface FinancialRateHistoryEntry {
  id: string;
  kioskId: string;
  modality: PosPaymentModality;
  previousFeePercentage: number;
  newFeePercentage: number;
  changedByOperatorId?: string | null;
  changedByName?: string | null;
  createdAt: number;
}

export interface FinancialTransactionEntry {
  id: string;
  receiptId: string;
  dailyClosingId?: string | null;
  kioskId: string;
  umbrellaNumber: number;
  customerName?: string | null;
  modality: PosPaymentModality;
  grossAmount: number;
  grossAmountCents: number;
  feePercentage: number;
  feeAmount: number;
  feeAmountCents: number;
  netAmount: number;
  netAmountCents: number;
  status: PaymentEntryStatus;
  transactionRef?: string | null;
  entryOrder: number;
  receiptSubtotal?: number;
  receiptTipIncluded?: boolean;
  receiptTipAmount?: number;
  receiptTotalAmount?: number;
  receiptPaymentMethod?: string | null;
  closedByAttendantName?: string | null;
  statusUpdatedAt?: number | null;
  statusUpdatedBy?: string | null;
  statusReason?: string | null;
  createdAt: number;
}

export interface FinancialModalityBreakdown {
  modality: PosPaymentModality;
  label: string;
  confirmedCount: number;
  grossAmount: number;
  feeAmount: number;
  netAmount: number;
  sharePercent: number;
  averageFeePercentage: number;
  configuredFeePercentage: number;
  pendingCount: number;
  pendingAmount: number;
  cancelledCount: number;
  cancelledAmount: number;
  refundedCount: number;
  refundedAmount: number;
}

export interface FinancialDailySeriesPoint {
  date: string; // YYYY-MM-DD
  grossAmount: number;
  feeAmount: number;
  netAmount: number;
  transactionsCount: number;
  creditoAmount: number;
  debitoAmount: number;
  pixAmount: number;
  dinheiroAmount: number;
}

export interface FinancialStatusSummary {
  status: PaymentEntryStatus;
  count: number;
  grossAmount: number;
  feeAmount: number;
  netAmount: number;
}

export interface FinancialPeriodComparison {
  previousStartDate: string;
  previousEndDate: string;
  previousGrossAmount: number;
  previousFeeAmount: number;
  previousNetAmount: number;
  previousTransactionsCount: number;
  previousAverageTicket: number;
  previousPlatformCommissionAmount: number;
  grossChangePercent: number | null;
  netChangePercent: number | null;
  transactionsChangePercent: number | null;
  ticketChangePercent: number | null;
  platformCommissionChangePercent: number | null;
}

export interface FinancialReportSummary {
  kioskId: string;
  kioskName: string;
  periodPreset: FinancialPeriodPreset;
  startDate: string;
  endDate: string;
  generatedAt: number;
  filters: {
    modality?: PosPaymentModality | null;
    status?: PaymentEntryStatus | null;
    search?: string | null;
  };
  totals: {
    grossRevenue: number;
    estimatedFees: number;
    estimatedNetRevenue: number;
    transactionsCount: number;
    averageTicket: number;
    platformCommissionPercentage: number;
    platformCommissionBaseSubtotal: number;
    platformCommissionAmount: number;
    pendingCount: number;
    pendingAmount: number;
    cancelledCount: number;
    cancelledAmount: number;
    refundedCount: number;
    refundedAmount: number;
    platformCommissionNote: string;
    serviceFeeNote: string;
  };
  rates: KioskPaymentModalityRates;
  byModality: FinancialModalityBreakdown[];
  byStatus: FinancialStatusSummary[];
  comparison: FinancialPeriodComparison;
  dailySeries: FinancialDailySeriesPoint[];
  transactions: FinancialTransactionEntry[];
  totalTransactionsMatching: number;
  legacyUnclassifiedCount: number;
}

export interface BillClosingRequest {
  requestId?: string;
  origin?: 'cliente';
  requestedByRole?: 'cliente';
  requestedById?: string;
  requestedAt: string;
  requestedAtMs?: number;
  kioskId?: string;
  umbrellaNumber?: number;
  activeSaleId?: string | null;
  phoneHash?: string | null;
  registeredDeviceId?: string | null;
  subtotal: number;
  tipIncluded: boolean;
  tipAmount: number;
  totalAmount: number;
  peopleCount: number;
  amountPerPerson: number;
  paymentMethod: 'card_100' | 'hybrid' | 'cash_attempt' | 'sem_consumo' | PosPaymentModality | 'misto';
  paymentEntries?: PosPaymentEntry[];
  closingType?: 'consumo' | 'sem_consumo';
  cashPct?: number;
  status: 'solicitado' | 'aceito_em_deslocamento' | 'cobrado_concluido' | 'encerrado_sem_consumo';
  attendantName?: string;
  attendantId?: string;
  acceptedAt?: string;
  acceptedByOperatorId?: string;
  acceptedByRole?: string;
  locked?: boolean;
  lockedAt?: string;
  estimatedMinutes?: number;
  // Confronto com Maquininha do Quiosque
  posAmountReceived?: number;
  posReconciled?: boolean;
  posDifference?: number; // totalAmount - posAmountReceived
  finalizedAt?: string;
  consumedAt?: number;
}

export interface ZeroConsumptionClosingRecord {
  id: string;
  kioskId: string;
  umbrellaNumber: number;
  activeSaleId?: string | null;
  customerName: string;
  customerPhone?: string | null;
  phoneHash?: string | null;
  registeredDeviceId?: string | null;
  openedAt: number;
  closedAt: number;
  confirmedByAttendantId: string;
  confirmedByAttendantName: string;
  confirmedByDeviceId?: string | null;
  closureReason: string; // 'Encerrada sem consumo'
  totalAmount: number; // 0
  createdAt: number;
}

export interface ClosedReceiptItem {
  id: string;
  name: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  status: string;
  orderedVia?: string;
  timestamp?: string;
  notes?: string;
}

export interface ClosedComandaReceipt {
  id: string;
  kioskId: string;
  umbrellaNumber: number;
  customerName: string;
  customerPhone?: string;
  phoneHash?: string;
  registeredDeviceId?: string;
  comandaToken?: string;
  subtotal: number;
  tipIncluded: boolean;
  tipAmount: number;
  totalAmount: number;
  peopleCount: number;
  amountPerPerson: number;
  paymentMethod: string;
  paymentEntries?: PosPaymentEntry[];
  posAmountReceived?: number;
  posDifference?: number;
  closedByAttendantId?: string;
  closedByAttendantName?: string;
  finalizedAt: number;
  items: ClosedReceiptItem[];
  status: 'cobrado_concluido';
  successMessage: string;
  thankYouMessage: string;
  isReadOnly: boolean;
  createdAt: number;
}


export interface UmbrellaSession {
  umbrellaId?: string;
  umbrellaNumber: number;
  qrCodeHash: string;
  qrVersion?: number;
  qrActive?: boolean;
  status: 'Livre' | 'Aguardando Confirmação' | 'Confirmado pelo Quiosque';
  customerName: string;
  customerPhone: string;
  securityCode: string;
  registeredDeviceId?: string;
  registeredDeviceLabel?: string;
  locationEnabled: boolean;
  coordinates: string;
  peopleCount: number;
  limitMode: 'total' | 'per_person';
  spendingLimit: number;
  checkInTime: string;
  billClosing?: BillClosingRequest;
  activeSaleId?: string; // Identificador único da venda atual
  // Verificação de Contatos do Cliente
  customerPhoneVerified?: boolean;
  customerPhoneVerificationStatus?: 'nao_informado' | 'pendente' | 'verificado' | 'falha';
  customerPhoneVerificationProof?: VerificationProofToken;
  customerEmail?: string;
  customerEmailVerified?: boolean;
  customerEmailVerificationStatus?: 'nao_informado' | 'pendente' | 'verificado' | 'falha';
  customerEmailVerificationProof?: VerificationProofToken;
  // Atribuição Oficial de Atendente e Transferência de Mesa
  assignedAttendantId?: string | null;
  assignedAttendantName?: string | null;
  assignedDeviceId?: string | null;
  transferStatus?: 'nenhum' | 'solicitado';
  pendingTargetAttendantId?: string | null;
  pendingTargetAttendantName?: string | null;
  pendingRequestedAt?: number | null;
}

export interface PartnerRewardTier {
  id: string;
  tierName: string;
  requiredGrowthPercent: number;
  minMonthlyRevenue: number;
  rewardsList: {
    item: string;
    quantity: string;
    category: 'Insumos' | 'Mobiliário' | 'Brindes';
  }[];
  unlocked: boolean;
}

export interface DailyClosingRecord {
  id?: string;
  kioskId?: string;
  date: string;
  displayDate?: string;
  salesCount?: number;
  daySalesSubtotal: number; // Confrontado sem os 10%
  dayTipsCollected: number;
  totalPosReceived?: number;
  commissionPercentage: number; // 2.0%
  commissionDue: number; // daySalesSubtotal * (commissionPercentage / 100) sem gorjetas
  status: 'aberto' | 'fechado' | 'encerrado_pendente_repasso' | 'comissao_transferida' | 'bloqueado_inadimplente';
  periodStart?: number;
  periodEnd?: number;
  closedAt?: number;
  closedByOperatorId?: string;
  closedByOperatorName?: string;
  closedByRole?: string;
  closedByDeviceId?: string;
  notes?: string;
  pendingSalesCount?: number;
  pendingSalesSubtotal?: number;
  pendingTipsCollected?: number;
  pendingCommissionDue?: number;
  transferredAt?: string;
  pixTransactionId?: string;
  isAccessBlockedNextDay?: boolean;
}

export interface KioskProfile {
  id: string;
  code: string;
  name: string; // Nome Fantasia
  legalName?: string; // Razão Social (PJ) ou Nome Completo do Titular (PF)
  documentType?: 'CNPJ' | 'CPF'; // Tipo do documento cadastral
  cnpj?: string; // CNPJ (quando Pessoa Jurídica)
  cpf?: string; // CPF (quando Pessoa Física)
  documentNumber?: string; // Documento unificado formatado
  beach: string;
  city: string;
  state: string;
  address?: string; // Endereço / Posto
  cep?: string;
  street?: string; // Rua / Logradouro
  number?: string; // Número
  neighborhood?: string; // Bairro
  complement?: string; // Complemento (opcional)
  referencePoint?: string; // Ponto de Referência (opcional)
  phone: string;
  whatsapp?: string;
  email?: string;
  // Estados de verificação de contato do responsável pelo quiosque
  phoneVerificationStatus?: 'nao_informado' | 'pendente' | 'verificado' | 'falha';
  phoneVerificationProof?: VerificationProofToken;
  emailVerificationStatus?: 'nao_informado' | 'pendente' | 'verificado' | 'falha';
  emailVerificationProof?: VerificationProofToken;
  // Aprovação cadastral jurídica do estabelecimento (independente da verificação de contato)
  establishmentApprovalStatus?: 'pendente_documentacao' | 'em_analise_juridica' | 'aprovado' | 'reprovado';
  establishmentApprovalNotes?: string;
  // Status operacional do quiosque na plataforma
  status?: 'ativo' | 'suspenso' | string;
  billingStatus?: 'regular' | 'aviso_vencimento' | 'em_atraso' | 'suspenso_inadimplencia';
  suspensionReason?: string;
  suspendedAt?: number;
  suspendedByAdminId?: string;
  // Data e hora de criação/cadastro do quiosque em milissegundos Unix
  createdAt?: number;
  // Perfil de permissão do usuário logado no quiosque
  userRole?: 'proprietario' | 'gerente' | 'supervisor' | 'atendente';
  region: 'Sudeste' | 'Nordeste' | 'Sul' | 'Norte';
  totalUmbrellas: number;
  occupiedUmbrellas: number;
  activeOrdersCount: number;
  avgWaitMinutes: number;
  monthlyRevenue: number;
  monthlyGrowthPercent: number;
  targetGrowthPercent: number;
  monetizationModel: 'fixed' | 'percentage';
  fixedMonthlyFee: number;
  commissionPercentage: number; // 2%
  managerName: string;
  managerPin?: string;
  rating: number;
  trialDaysLeft?: number; // 30 dias gratuitos
  trialStartDate?: string;
  isTrialActive?: boolean;
  attendants: AttendantStaff[];
  menu: MenuItem[];
  umbrellas: UmbrellaSession[];
  orders: OrderItemEntry[];
  dailyClosing?: DailyClosingRecord;
  partnerRewards?: PartnerRewardTier[];
  notificationTarget?: 'todos' | 'responsavel_apenas';
  authorizedDevices?: any[];
  pendingAttendantCalls?: AttendantCallEntry[];
  inProgressAttendantCalls?: AttendantCallEntry[];
}

export const DEFAULT_ATTENDANTS: AttendantStaff[] = [
  {
    id: 'att-1',
    name: 'Tiago Silva',
    role: 'Garçom de Areia',
    isAvailable: true,
    avatarInitials: 'TS',
  },
  {
    id: 'att-2',
    name: 'Beatriz Santos',
    role: 'Atendente de Praia',
    isAvailable: true,
    avatarInitials: 'BS',
  },
  {
    id: 'att-3',
    name: 'Carlos Mendes',
    role: 'Garçom de Areia',
    isAvailable: false,
    avatarInitials: 'CM',
    assignedUmbrella: 21,
  },
];

export const BASE_MENU_ITEMS: MenuItem[] = [
  // 1. PRATOS
  {
    id: 'item-moqueca-camarao',
    name: 'Moqueca de Camarão Rosa e Badejo',
    category: 'Pratos',
    description: 'Borbulhante na panela de barro com leite de coco fresco, pirão do caldo de peixe e arroz soltinho.',
    price: 189.0,
    prepTimeMinutes: 26,
    inStock: true,
    imageUrl: moquecaImg,
    servingInfo: 'Serve 2 a 3 pessoas · 750g',
    voiceKeywords: ['moqueca', 'camarão', 'badejo', 'panela de barro'],
  },
  {
    id: 'item-polvo-grelhado',
    name: 'Polvo na Brasa com Batatas ao Murro',
    category: 'Pratos',
    description: 'Tentáculos macios grelhados no carvão vegetal com páprica espanhola defumada e flor de sal da restinga.',
    price: 164.0,
    prepTimeMinutes: 22,
    inStock: true,
    imageUrl: polvoImg,
    servingInfo: 'Serve 2 pessoas · 420g',
    voiceKeywords: ['polvo', 'polvo grelhado', 'polvo na brasa', 'batatas'],
  },
  // 2. PORÇÕES
  {
    id: 'item-isca-peixe',
    name: 'Isca de Peixe Crocante com Molho Tártaro',
    category: 'Porções',
    description: 'Tiras de pescada amarela empanadas na farinha panko temperada com limão siciliano e molho tártaro caseiro.',
    price: 82.0,
    prepTimeMinutes: 15,
    inStock: true,
    imageUrl: pastelImg,
    servingInfo: 'Porção 450g · Serve 2 a 3 pessoas',
    voiceKeywords: ['isca', 'peixe', 'peixe frito', 'isca de peixe'],
  },
  {
    id: 'item-queijo-coalho',
    name: 'Queijo Coalho Grelhado com Melado de Cana',
    category: 'Porções',
    description: 'Espetinhos dourados na brasa com crosta crocante de orégano fresco e melaço de cana da praia.',
    price: 36.0,
    prepTimeMinutes: 8,
    inStock: true,
    imageUrl: polvoImg,
    servingInfo: '4 espetos · 280g',
    voiceKeywords: ['queijo', 'coalho', 'queijo coalho'],
  },
  // 3. BEBIDAS
  {
    id: 'item-caipirinha-caju',
    name: 'Caipirinha de Caju e Limão Cravo',
    category: 'Bebidas',
    description: 'Cachaça artesanal de alambique, caju da restinga macerado na hora, limão cravo e gelo cristal triturado.',
    price: 38.0,
    prepTimeMinutes: 5,
    inStock: true,
    imageUrl: caipirinhaImg,
    servingInfo: 'Copo 320ml',
    voiceKeywords: ['caipirinha', 'caju', 'limão', 'drink', 'cachaça'],
  },
  {
    id: 'item-agua-coco-balde',
    name: 'Água de Coco Gelada no Coco Verde',
    category: 'Bebidas',
    description: 'Coco verde geladinho aberto na hora na bancada, com canudo biodegradável.',
    price: 12.0,
    prepTimeMinutes: 2,
    inStock: true,
    imageUrl: caipirinhaImg,
    servingInfo: 'Coco verde natural 450ml',
    voiceKeywords: ['coco', 'água de coco', 'gelado'],
  },
  // 4. SOBREMESAS
  {
    id: 'item-acai-tigela',
    name: 'Açaí Puro da Amazônia na Tigela',
    category: 'Sobremesas',
    description: 'Açaí cremoso batido sem xarope artificial, servido com banana fatiada, morango e granola artesanal.',
    price: 32.0,
    prepTimeMinutes: 6,
    inStock: true,
    imageUrl: caipirinhaImg,
    servingInfo: 'Tigela 400ml com frutas',
    voiceKeywords: ['açaí', 'tigela', 'banana', 'granola'],
  },
  {
    id: 'item-cocada-cremosa',
    name: 'Cocada Cremosa de Tabuleiro com Canela',
    category: 'Sobremesas',
    description: 'Feita no tacho com coco ralado fresco e leite condensado moça, servida quentinha com leve toque de canela.',
    price: 24.0,
    prepTimeMinutes: 5,
    inStock: true,
    imageUrl: moquecaImg,
    servingInfo: 'Fatia generosa 180g',
    voiceKeywords: ['cocada', 'doce de coco', 'sobremesa'],
  },
  // 5. PETISCOS
  {
    id: 'item-pastel-siri',
    name: 'Quarteto de Pastéis de Siri',
    category: 'Petiscos',
    description: 'Massa crocante com siri temperado no coentro e azeite de dendê leve. Acompanha geleia de pimenta e limão.',
    price: 58.0,
    prepTimeMinutes: 12,
    inStock: true,
    imageUrl: pastelImg,
    servingInfo: '4 unid. · 260g',
    voiceKeywords: ['pastel', 'pastéis', 'siri', 'porção de pastel'],
  },
  {
    id: 'item-ceviche-robalo',
    name: 'Ceviche de Robalo no Leite de Tigre',
    category: 'Petiscos',
    description: 'Cubos de robalo fresco marinados no limão taiti, leite de coco, cebola roxa e chips de banana-da-terra.',
    price: 72.0,
    prepTimeMinutes: 10,
    inStock: false, // Esgotado para demonstrar remoção automática
    imageUrl: polvoImg,
    servingInfo: 'Individual · 220g',
    voiceKeywords: ['ceviche', 'robalo', 'peixe cru'],
  },
];

export const INITIAL_KIOSKS: KioskProfile[] = [
  {
    id: 'kiosk-ipanema',
    code: 'ORLA-RJ-009',
    name: 'Quiosque Maresia Posto 9',
    legalName: 'Maresia Gastronomia da Orla Ltda',
    cnpj: '24.918.402/0001-88',
    beach: 'Praia de Ipanema',
    city: 'Rio de Janeiro',
    state: 'RJ',
    cep: '22410-000',
    street: 'Av. Vieira Souto',
    number: '380',
    neighborhood: 'Ipanema',
    referencePoint: 'Posto 9',
    address: 'Av. Vieira Souto, 380 - Ipanema, Rio de Janeiro - RJ',
    phone: '(21) 3209-8800',
    whatsapp: '(21) 99812-4410',
    email: 'contato@quiosquemaresia.com.br',
    region: 'Sudeste',
    totalUmbrellas: 40,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 14,
    monthlyRevenue: 172000,
    monthlyGrowthPercent: 24.5,
    targetGrowthPercent: 30,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 790,
    commissionPercentage: 2.0, // Configurado por contrato: iniciando em 2.0%
    managerName: 'Marcelo Vasconcelos',
    rating: 4.9,
    trialDaysLeft: 28, // 30 dias gratuitos inicial
    trialStartDate: '01/10/2026',
    isTrialActive: true,
    attendants: DEFAULT_ATTENDANTS.map((a) => ({ ...a, isAvailable: true, assignedUmbrella: undefined })),
    menu: [],
    umbrellas: [],
    orders: [],
  },
  {
    id: 'kiosk-cumbuco',
    code: 'ORLA-CE-018',
    name: 'Barraca Sol do Cumbuco',
    legalName: 'Sol do Cumbuco Bar e Restaurante de Praia Ltda',
    cnpj: '08.432.190/0001-44',
    beach: 'Praia do Cumbuco',
    city: 'Caucaia',
    state: 'CE',
    address: 'Av. dos Coqueiros, 1420 - Orla do Cumbuco',
    phone: '(85) 3318-7200',
    whatsapp: '(85) 99641-8820',
    email: 'financeiro@soldocumbuco.com.br',
    region: 'Nordeste',
    totalUmbrellas: 65,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 18,
    monthlyRevenue: 210000,
    monthlyGrowthPercent: 31.0,
    targetGrowthPercent: 30,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 890,
    commissionPercentage: 2.0, // Taxa por contrato iniciando em 2.0%
    managerName: 'Luciana Cavalcante',
    rating: 4.8,
    trialDaysLeft: 22,
    trialStartDate: '07/10/2026',
    isTrialActive: true,
    attendants: DEFAULT_ATTENDANTS.map((a) => ({ ...a, isAvailable: true, assignedUmbrella: undefined })),
    menu: [],
    umbrellas: [],
    orders: [],
  },
  {
    id: 'kiosk-jurere',
    code: 'ORLA-SC-042',
    name: 'Villa dos Corais Deck',
    legalName: 'Villa dos Corais Entretenimento e Praia Eireli',
    cnpj: '31.782.901/0001-12',
    beach: 'Jurerê Internacional',
    city: 'Florianópolis',
    state: 'SC',
    address: 'Al. dos Hibiscos, s/n - Acesso Praia',
    phone: '(48) 3282-5500',
    whatsapp: '(48) 99104-3391',
    email: 'adm@villadoscorais.com.br',
    region: 'Sul',
    totalUmbrellas: 45,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 15,
    monthlyRevenue: 195000,
    monthlyGrowthPercent: 27.5,
    targetGrowthPercent: 30,
    monetizationModel: 'fixed',
    fixedMonthlyFee: 950,
    commissionPercentage: 3.5,
    managerName: 'Henrique Bornhausen',
    rating: 4.9,
    trialDaysLeft: 0,
    trialStartDate: '01/08/2026',
    isTrialActive: false,
    attendants: DEFAULT_ATTENDANTS.map((a) => ({ ...a, isAvailable: true, assignedUmbrella: undefined })),
    menu: [],
    umbrellas: [],
    orders: [],
  },
  {
    id: 'kiosk-carneiros',
    code: 'ORLA-PE-011',
    name: 'Maré Alta Carneiros',
    beach: 'Praia dos Carneiros',
    city: 'Tamandaré',
    state: 'PE',
    region: 'Nordeste',
    totalUmbrellas: 55,
    occupiedUmbrellas: 46,
    activeOrdersCount: 18,
    avgWaitMinutes: 16,
    monthlyRevenue: 152000,
    monthlyGrowthPercent: 22.0,
    targetGrowthPercent: 25,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 750,
    commissionPercentage: 2.0, // Configurado por contrato: iniciando em 2.0%
    managerName: 'Renata Bezerra',
    phone: '(81) 99722-6104',
    rating: 4.8,
    attendants: DEFAULT_ATTENDANTS.map((a) => ({ ...a })),
    menu: [],
    umbrellas: [],
    orders: [],
  },
];

export const PARTNER_REWARD_TIERS: PartnerRewardTier[] = [
  {
    id: 'tier-1',
    tierName: 'Nível Brisa (+10% Volume/Mês)',
    requiredGrowthPercent: 10,
    minMonthlyRevenue: 85000,
    unlocked: true,
    rewardsList: [
      { item: 'Sacos de Gelo Cristal Filtrado (20kg)', quantity: '60 sacos / mês', category: 'Insumos' },
      { item: 'Sacos de Lixo Reforçados 100L (Coleta Seletiva)', quantity: '300 unidades / mês', category: 'Insumos' },
      { item: 'Copos Ecológicos Reutilizáveis 400ml', quantity: '150 copos / mês', category: 'Brindes' },
    ],
  },
  {
    id: 'tier-2',
    tierName: 'Nível Sol (+20% Volume/Mês)',
    requiredGrowthPercent: 20,
    minMonthlyRevenue: 135000,
    unlocked: true,
    rewardsList: [
      { item: 'Sacos de Gelo Cristal Filtrado (20kg)', quantity: '120 sacos / mês', category: 'Insumos' },
      { item: 'Ecobags Impermeáveis Térmicas para Clientes', quantity: '80 bags / mês', category: 'Brindes' },
      { item: 'Cadeiras de Praia Alumínio Naval Reforçado', quantity: '12 cadeiras / trimestre', category: 'Mobiliário' },
    ],
  },
  {
    id: 'tier-3',
    tierName: 'Nível Maré Alta (+30% Volume/Mês)',
    requiredGrowthPercent: 30,
    minMonthlyRevenue: 190000,
    unlocked: false,
    rewardsList: [
      { item: 'Guarda-Sóis Profissionais FPS 80 com QR Code Gravado', quantity: '15 guarda-sóis / semestre', category: 'Mobiliário' },
      { item: 'Cadeiras Espreguiçadeiras em Tela Sling', quantity: '20 unidades / semestre', category: 'Mobiliário' },
      { item: 'Cota Máxima Mensal de Gelo + Sacos + Copos + Bags', quantity: 'Garantido o Ano Todo', category: 'Insumos' },
    ],
  },
];

