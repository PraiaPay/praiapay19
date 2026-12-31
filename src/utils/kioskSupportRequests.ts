/**
 * PRAIAPAY — Tipos, constantes e sanitização compartilhados para Solicitações dos Quiosques
 * ("Fale Conosco" e solicitações de alteração cadastral sujeitas à aprovação explícita do superadmin).
 */

export type KioskSupportRequestType = 'geral' | 'alteracao_cadastro';

export type KioskSupportRequestStatus =
  | 'pendente'
  | 'em_analise'
  | 'respondida'
  | 'concluida'
  | 'recusada';

export type KioskSupportRequestEventType =
  | 'criada'
  | 'em_analise'
  | 'resposta'
  | 'concluida'
  | 'recusada'
  | 'alteracao_aprovada';

export type KioskSupportActorType = 'proprietario' | 'superadmin';

export const KIOSK_SUPPORT_STATUS_LABELS: Record<KioskSupportRequestStatus, string> = {
  pendente: 'Pendente',
  em_analise: 'Em análise',
  respondida: 'Respondida',
  concluida: 'Concluída',
  recusada: 'Recusada',
};

export const KIOSK_SUPPORT_TYPE_LABELS: Record<KioskSupportRequestType, string> = {
  geral: 'Solicitação / Dúvida',
  alteracao_cadastro: 'Alteração Cadastral',
};

export const KIOSK_SUPPORT_EVENT_LABELS: Record<KioskSupportRequestEventType, string> = {
  criada: 'Solicitação enviada',
  em_analise: 'Marcada como em análise',
  resposta: 'Resposta da administração',
  concluida: 'Solicitação concluída',
  recusada: 'Solicitação recusada',
  alteracao_aprovada: 'Alteração cadastral aprovada e aplicada',
};

export const ALLOWED_KIOSK_PROFILE_CHANGE_FIELDS = [
  'name',
  'legalName',
  'documentType',
  'documentNumber',
  'beach',
  'cep',
  'street',
  'number',
  'neighborhood',
  'complement',
  'referencePoint',
  'address',
  'city',
  'state',
  'phone',
  'whatsapp',
  'email',
  'managerName',
] as const;

export type EditableKioskProfileField = (typeof ALLOWED_KIOSK_PROFILE_CHANGE_FIELDS)[number];

export const KIOSK_PROFILE_FIELD_LABELS: Record<EditableKioskProfileField, string> = {
  name: 'Nome Fantasia',
  legalName: 'Razão Social / Titular',
  documentType: 'Tipo de Documento',
  documentNumber: 'CPF / CNPJ',
  beach: 'Praia / Orla',
  cep: 'CEP',
  street: 'Rua / Logradouro',
  number: 'Número',
  neighborhood: 'Bairro',
  complement: 'Complemento',
  referencePoint: 'Ponto de Referência',
  address: 'Endereço Completo',
  city: 'Cidade',
  state: 'UF',
  phone: 'Telefone',
  whatsapp: 'WhatsApp',
  email: 'E-mail',
  managerName: 'Nome do Responsável',
};

export type KioskProfileProposedChanges = Partial<
  Record<EditableKioskProfileField, string>
>;

/**
 * Filtra estritamente campos cadastrais permitidos para solicitação de alteração.
 * Nunca aceita campos financeiros, comissões, status, guarda-sóis ou papéis de acesso.
 */
export function sanitizeProposedKioskChanges(
  raw: unknown
): KioskProfileProposedChanges | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const input = raw as Record<string, unknown>;
  const result: KioskProfileProposedChanges = {};
  let count = 0;

  for (const field of ALLOWED_KIOSK_PROFILE_CHANGE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) continue;
    const rawVal = input[field];
    if (typeof rawVal !== 'string') continue;
    let val = rawVal.trim();
    if (!val && field !== 'phone' && field !== 'complement' && field !== 'referencePoint') {
      continue;
    }
    if (field === 'documentType') {
      if (val !== 'CPF' && val !== 'CNPJ') continue;
    } else if (field === 'state') {
      val = val.toUpperCase().slice(0, 2);
    } else if (field === 'email') {
      val = val.toLowerCase().slice(0, 128);
    } else {
      val = val.slice(0, 255);
    }
    result[field] = val;
    count += 1;
  }

  return count > 0 ? result : null;
}

export interface KioskSupportRequestEventRecord {
  id: string;
  requestId: string;
  actorType: KioskSupportActorType;
  actorId: string;
  actorName: string;
  eventType: KioskSupportRequestEventType;
  message: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: number;
}

export interface KioskSupportRequestRecord {
  id: string;
  protocol: string;
  kioskId: string;
  kioskName: string;
  kioskCode: string | null;
  ownerOperatorId: string;
  ownerName: string;
  requestType: KioskSupportRequestType;
  subject: string;
  description: string;
  proposedChanges: KioskProfileProposedChanges | null;
  previousSnapshot: KioskProfileProposedChanges | null;
  status: KioskSupportRequestStatus;
  rejectionReason: string | null;
  adminUnread: boolean;
  ownerUnread: boolean;
  lastResponseText: string | null;
  lastResponseAt: number | null;
  lastResponseByName: string | null;
  approvedByAdminId: string | null;
  approvedByAdminName: string | null;
  approvedAt: number | null;
  createdAt: number;
  updatedAt: number;
  events: KioskSupportRequestEventRecord[];
}
