/**
 * PRAIAPAY — Padronização Central de Identificação da Marca em Mensagens (WhatsApp e SMS)
 *
 * Diretrizes arquiteturais:
 * 1. Todas as mensagens enviadas aos clientes devem identificar claramente a marca `PraiaPay`.
 * 2. WhatsApp (Meta Cloud API):
 *    - A API `POST /{phone_number_id}/messages` NÃO aceita parâmetro de nome de remetente.
 *    - O nome exibido ao cliente (`PraiaPay`) depende exclusivamente do Display Name aprovado
 *      no Meta Business Manager / WhatsApp Manager.
 *    - Templates de autenticação (`type: "template"`) também são gerenciados externamente no
 *      WhatsApp Manager. Os textos de referência abaixo padronizam o uso de `PraiaPay`.
 * 3. SMS no Brasil:
 *    - Atualmente NÃO existe gateway de SMS real integrado ao backend (apenas adaptador estrutural).
 *    - No Brasil, operadoras móveis/Anatel (e provedores como Twilio) NÃO suportam Sender ID
 *      alfanumérico (`PraiaPay`) para entrega local confiável — usam números/short codes numéricos.
 *    - Por isso, NÃO forçamos configuração incompatível de Sender ID alfanumérico e padronizamos
 *      o prefixo obrigatório `PraiaPay:` no início do conteúdo de todas as mensagens SMS.
 */

export const PRAIAPAY_BRAND_NAME = 'PraiaPay' as const;
export const PRAIAPAY_SMS_PREFIX = 'PraiaPay:' as const;

/**
 * Sender ID alfanumérico (`PraiaPay`) não é suportado de forma confiável no Brasil
 * pelas operadoras locais / Anatel / Twilio. Não forçar configuração incompatível.
 */
export const BRAZIL_SMS_ALPHANUMERIC_SENDER_SUPPORTED = false as const;

export type PraiaPayMessageFlow =
  | 'otp_verification'
  | 'registration_confirmation'
  | 'order_confirmation'
  | 'order_update'
  | 'pin_security_notice'
  | 'operational_notice';

export interface WhatsAppTemplateReference {
  flow: PraiaPayMessageFlow;
  recommendedName: string;
  language: 'pt_BR';
  category: 'AUTHENTICATION' | 'UTILITY';
  currentlyDispatchedByBackend: boolean;
  referenceTextPtBr: string;
}

export const WHATSAPP_BRANDING_CONFIG = {
  displayName: PRAIAPAY_BRAND_NAME,
  defaultTemplateName: 'praiapay_otp_code',
  defaultTemplateLanguage: 'pt_BR' as const,
  senderNameControlledByMetaManager: true as const,
  apiAcceptsCustomSenderNameField: false as const,
  recommendedTemplates: [
    {
      flow: 'otp_verification',
      recommendedName: 'praiapay_otp_code',
      language: 'pt_BR',
      category: 'AUTHENTICATION',
      currentlyDispatchedByBackend: true,
      referenceTextPtBr:
        '{{1}} é o seu código de verificação do PraiaPay. Por segurança, não compartilhe este código.',
    },
    {
      flow: 'registration_confirmation',
      recommendedName: 'praiapay_registration_confirmation',
      language: 'pt_BR',
      category: 'UTILITY',
      currentlyDispatchedByBackend: false,
      referenceTextPtBr:
        'PraiaPay: Olá, {{1}}! Seu cadastro foi confirmado. Guarda-sol vinculado: {{2}}.',
    },
    {
      flow: 'order_confirmation',
      recommendedName: 'praiapay_order_confirmation',
      language: 'pt_BR',
      category: 'UTILITY',
      currentlyDispatchedByBackend: false,
      referenceTextPtBr:
        'PraiaPay: Recebemos o seu pedido {{1}}. Total: {{2}}.',
    },
    {
      flow: 'order_update',
      recommendedName: 'praiapay_order_update',
      language: 'pt_BR',
      category: 'UTILITY',
      currentlyDispatchedByBackend: false,
      referenceTextPtBr:
        'PraiaPay: Atualização do pedido {{1}} — status: {{2}}.',
    },
    {
      flow: 'pin_security_notice',
      recommendedName: 'praiapay_security_pin_notice',
      language: 'pt_BR',
      category: 'UTILITY',
      currentlyDispatchedByBackend: false,
      referenceTextPtBr:
        'PraiaPay: Aviso de segurança — {{1}}. Nunca compartilhe seus códigos de acesso.',
    },
    {
      flow: 'operational_notice',
      recommendedName: 'praiapay_operational_notice',
      language: 'pt_BR',
      category: 'UTILITY',
      currentlyDispatchedByBackend: false,
      referenceTextPtBr: 'PraiaPay: {{1}}',
    },
  ] as readonly WhatsAppTemplateReference[],
} as const;

export const SMS_BRANDING_CONFIG = {
  prefix: PRAIAPAY_SMS_PREFIX,
  providerIntegrated: false as const,
  alphanumericSenderIdSupportedInBrazil: BRAZIL_SMS_ALPHANUMERIC_SENDER_SUPPORTED,
  configuredAlphanumericSenderId: null as null,
} as const;

/**
 * Normaliza o nome do aplicativo para garantir identificação consistente como `PraiaPay`.
 */
export function normalizePraiaPayAppName(appName?: string): string {
  const trimmed = String(appName || '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'praiapay') {
    return PRAIAPAY_BRAND_NAME;
  }
  return trimmed.includes(PRAIAPAY_BRAND_NAME) ? trimmed : `${PRAIAPAY_BRAND_NAME} - ${trimmed}`;
}

/**
 * Garante de forma idempotente que toda mensagem SMS comece exatamente com `PraiaPay: `.
 * Preserva códigos, links, valores e conteúdo funcional intactos.
 */
export function formatPraiaPaySms(rawMessage: string): string {
  const trimmed = String(rawMessage || '').trim();
  if (!trimmed) {
    return PRAIAPAY_SMS_PREFIX;
  }
  if (/^praiapay\s*:/i.test(trimmed)) {
    const rest = trimmed.replace(/^praiapay\s*:\s*/i, '');
    return rest ? `${PRAIAPAY_SMS_PREFIX} ${rest}` : PRAIAPAY_SMS_PREFIX;
  }
  return `${PRAIAPAY_SMS_PREFIX} ${trimmed}`;
}

/**
 * 1. Código de validação e autenticação (OTP)
 */
export function buildSmsOtpMessage(params: { code: string; ttlMinutes: number }): string {
  const safeCode = String(params.code || '').trim();
  const safeMinutes = Math.max(1, Math.floor(Number(params.ttlMinutes) || 5));
  return formatPraiaPaySms(
    `Seu codigo de verificacao e ${safeCode}. Valido por ${safeMinutes} min. Nao compartilhe.`
  );
}

/**
 * 2. Confirmação de cadastro / check-in
 */
export function buildSmsRegistrationConfirmationMessage(params: {
  customerName?: string;
  umbrellaNumber?: string;
  link?: string;
}): string {
  const namePart = params.customerName?.trim() ? ` ${params.customerName.trim()},` : '';
  const umbrellaPart = params.umbrellaNumber?.trim()
    ? ` Guarda-sol ${params.umbrellaNumber.trim()}.`
    : '';
  const linkPart = params.link?.trim() ? ` ${params.link.trim()}` : '';
  return formatPraiaPaySms(
    `Ola,${namePart} seu cadastro foi confirmado.${umbrellaPart}${linkPart}`
  );
}

/**
 * 3. Confirmação de pedido
 */
export function buildSmsOrderConfirmationMessage(params: {
  orderCode: string;
  totalFormatted?: string;
  link?: string;
}): string {
  const code = String(params.orderCode || '').trim();
  const totalPart = params.totalFormatted?.trim() ? ` Total: ${params.totalFormatted.trim()}.` : '';
  const linkPart = params.link?.trim() ? ` ${params.link.trim()}` : '';
  return formatPraiaPaySms(`Pedido ${code} confirmado.${totalPart}${linkPart}`);
}

/**
 * 4. Atualização de status de pedido
 */
export function buildSmsOrderUpdateMessage(params: {
  orderCode: string;
  statusLabel: string;
  link?: string;
}): string {
  const code = String(params.orderCode || '').trim();
  const status = String(params.statusLabel || '').trim();
  const linkPart = params.link?.trim() ? ` ${params.link.trim()}` : '';
  return formatPraiaPaySms(`Atualizacao do pedido ${code}: ${status}.${linkPart}`);
}

/**
 * 5. PINs e notificações de segurança
 */
export function buildSmsPinSecurityNoticeMessage(params: {
  kind: 'comanda_pin' | 'delivery_pin' | 'security_alert';
  pinCode?: string;
  detail?: string;
}): string {
  const detailPart = params.detail?.trim() ? ` ${params.detail.trim()}` : '';
  if (params.kind === 'comanda_pin' && params.pinCode?.trim()) {
    return formatPraiaPaySms(
      `Seu PIN da comanda e ${params.pinCode.trim()}. Uso exclusivo e confidencial.${detailPart}`
    );
  }
  if (params.kind === 'delivery_pin' && params.pinCode?.trim()) {
    return formatPraiaPaySms(
      `Seu PIN de entrega e ${params.pinCode.trim()}. Informe ao atendente ao receber.${detailPart}`
    );
  }
  return formatPraiaPaySms(
    `Aviso de seguranca:${detailPart || ' verifique sua conta.'} Nao compartilhe seus codigos.`
  );
}

/**
 * 6. Avisos operacionais gerais
 */
export function buildSmsOperationalNoticeMessage(params: {
  notice: string;
  link?: string;
}): string {
  const linkPart = params.link?.trim() ? ` ${params.link.trim()}` : '';
  return formatPraiaPaySms(`${String(params.notice || '').trim()}${linkPart}`);
}
