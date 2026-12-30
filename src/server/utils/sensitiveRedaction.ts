import type {
  ClosedComandaReceipt,
  UmbrellaSession,
  ZeroConsumptionClosingRecord,
} from '../../data/kiosksData';

/**
 * Mascara número de telefone para exibição/retorno seguro (LGPD).
 * Idempotente: se já estiver mascarado, preserva o formato.
 */
export function maskPhone(phone?: string | null): string {
  if (!phone || typeof phone !== 'string') return '';
  const trimmed = phone.trim();
  if (!trimmed) return '';
  if (trimmed.includes('*')) return trimmed;

  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length >= 11) {
    const localDigits = digits.length > 11 && digits.startsWith('55') ? digits.slice(2) : digits;
    const ddd = localDigits.slice(0, 2);
    const last4 = localDigits.slice(-4);
    const firstDigit = localDigits.length >= 11 ? localDigits.slice(2, 3) : '';
    return `(${ddd}) ${firstDigit}****-${last4}`;
  }
  if (digits.length >= 10) {
    const ddd = digits.slice(0, 2);
    const last4 = digits.slice(-4);
    return `(${ddd}) ****-${last4}`;
  }
  if (digits.length >= 4) {
    return `****-${digits.slice(-4)}`;
  }
  return '****';
}

/**
 * Mascara endereço de e-mail para exibição/auditoria segura (LGPD).
 * Idempotente: se já estiver mascarado, preserva o formato.
 */
export function maskEmail(email?: string | null): string {
  if (!email || typeof email !== 'string') return '';
  const trimmed = email.trim();
  if (!trimmed) return '';
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0) return '***';

  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (local.includes('*')) {
    return `${local}@${domain}`;
  }
  const visiblePrefix = local.slice(0, 1);
  return `${visiblePrefix}***@${domain}`;
}

/**
 * Remove telefones, e-mails, hashes, tokens, PINs, códigos de segurança,
 * códigos de pareamento e credenciais de URLs em textos livres (logs e erros).
 */
export function redactSensitiveText(input?: string | null): string {
  if (!input || typeof input !== 'string') return '';
  let out = input;

  // 1. Credenciais em URLs de banco / serviços (postgres://user:pass@host)
  out = out.replace(/postgres(?:ql)?:\/\/[^\s'"`]+/gi, 'postgres://[REDACTED]');

  // 2. Tokens Bearer, JWTs e chaves de provedores de e-mail
  out = out.replace(/Bearer\s+[A-Za-z0-9\-_.=+/]+/gi, 'Bearer [REDACTED]');
  out = out.replace(
    /\beyJ[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]{8,}(?:\.[A-Za-z0-9\-_]{4,})?\b/g,
    '[REDACTED_TOKEN]'
  );
  out = out.replace(/\bre_[A-Za-z0-9_]{12,}\b/g, '[REDACTED_API_KEY]');
  out = out.replace(/\bSG\.[A-Za-z0-9._-]{16,}\b/g, '[REDACTED_API_KEY]');
  out = out.replace(/\bEAA[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_META_TOKEN]');

  // 3. Códigos de pareamento temporários (PRK-XXXXXXXX)
  out = out.replace(/\bPRK-[A-Za-z0-9]{4,}\b/gi, 'PRK-[REDACTED]');

  // 4. Hashes hexadecimais extensos (SHA-256, signatures HMAC, salts >= 32 hex chars)
  out = out.replace(/\b[a-fA-F0-9]{32,}\b/g, '[REDACTED_HASH]');

  // 5. E-mails em texto livre
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, (match) =>
    maskEmail(match)
  );

  // 6. Pares chave=valor / chave: valor sensíveis
  out = out.replace(
    /\b(password|pass|senha|newPassword|currentPassword|generatedPassword|managerPassword|pin|pinHash|securityCode|deliveryPin|ticketCode|devTestCode|serverSignature|signature|serverSecret|secret|salt|token|comandaToken|operatorToken|adminToken|cardToken|qrCodeHash|phoneHash|contactHash)\b(\s*[:=]\s*)(?:"([^"]*)"|'([^']*)'|([^\s,;}"']+))/gi,
    (_full, key, sep) => `${key}${sep}[REDACTED]`
  );

  // 7. Telefones formatados (BR / internacional com DDD, sem corromper timestamps numéricos)
  out = out.replace(
    /(?<!\d)(?:\+?55[\s.-]?\(?\d{2}\)?[\s.-]?(?:9\d{4}|\d{4})[-.\s]?\d{4}|\(\d{2}\)[\s.-]?(?:9\d{4}|\d{4})[-.\s]?\d{4}|\d{2}[\s.-](?:9\d{4}|\d{4})[-.\s]?\d{4}|\d{2}(?:9\d{4}|\d{4})[-.\s]\d{4})(?!\d)/g,
    (match) => maskPhone(match)
  );

  // 8. Telefones numéricos puros de 10 ou 11 dígitos (não confunde timestamps de 13 dígitos)
  out = out.replace(/\b([1-9]\d{9,10})\b/g, (match) => maskPhone(match));

  // 9. CPFs e CNPJs formatados
  out = out.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '***.***.***-**');
  out = out.replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, '**.***.***/****-**');

  return out;
}

/**
 * Extrai e higieniza mensagens de erro para resposta HTTP ou log seguro.
 */
export function sanitizeErrorMessage(
  err: unknown,
  fallback = 'Erro interno no servidor.'
): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
      ? err
      : fallback;
  const cleaned = redactSensitiveText(String(raw || fallback)).trim();
  return cleaned || fallback;
}

const AUDIT_REDACTED_KEYS = new Set([
  'password',
  'passwordhash',
  'currentpassword',
  'newpassword',
  'confirmpassword',
  'oldpassword',
  'temporarypassword',
  'generatedpassword',
  'managerpassword',
  'senha',
  'senhaatual',
  'novasenha',
  'pin',
  'pinhash',
  'currentpin',
  'newpin',
  'initialmanagerpin',
  'managerpin',
  'securitycode',
  'deliverypin',
  'deliverypincode',
  'deliverypinhash',
  'verifiedsecuritycode',
  'token',
  'accesstoken',
  'systemuseraccesstoken',
  'admintoken',
  'operatortoken',
  'comandatoken',
  'sessiontoken',
  'qrtoken',
  'cardtoken',
  'serversecret',
  'secret',
  'salt',
  'serversignature',
  'signature',
  'ticketcode',
  'devtestcode',
  'qrcodehash',
  'hash',
  'phonehash',
  'contacthash',
  'destinationhash',
  'codehash',
  'customerphoneproof',
  'customeremailproof',
  'phoneverificationproof',
  'emailverificationproof',
  'customerphone',
  'phone',
  'whatsapp',
  'phonenumber',
  'customeremail',
  'email',
  'adminemail',
  'documentnumber',
  'cpf',
  'cnpj',
  'pixkey',
  'coordinates',
  'useragent',
]);

function redactAuditNode(node: any): any {
  if (node === null || node === undefined) return node;
  if (typeof node === 'string') {
    return redactSensitiveText(node);
  }
  if (Array.isArray(node)) {
    return node.map((item) => redactAuditNode(item));
  }
  if (typeof node === 'object') {
    const out: Record<string, any> = {};
    for (const key of Object.keys(node)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (AUDIT_REDACTED_KEYS.has(normalized)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactAuditNode(node[key]);
      }
    }
    return out;
  }
  return node;
}

/**
 * Higieniza qualquer estado/detalhe antes de persistir em tabelas de auditoria.
 * Trata objetos, arrays, strings JSON e strings simples.
 */
export function sanitizeAuditValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return JSON.stringify(redactAuditNode(parsed));
      } catch {
        return redactSensitiveText(value);
      }
    }
    return redactSensitiveText(value);
  }

  try {
    const cloned = JSON.parse(JSON.stringify(value));
    return JSON.stringify(redactAuditNode(cloned));
  } catch {
    return redactSensitiveText(String(value));
  }
}

/**
 * Higieniza UmbrellaSession para respostas HTTP, removendo tokens/hashes/provas/e-mail/coordenadas
 * e mascarando telefone.
 */
export function sanitizeUmbrellaForHttp(
  umbrella: UmbrellaSession,
  options: { includeDeviceId?: boolean } = {}
): UmbrellaSession {
  const { includeDeviceId = false } = options;
  const maskedPhone = umbrella.customerPhone ? maskPhone(umbrella.customerPhone) : '';

  const sanitized: UmbrellaSession = {
    umbrellaId: umbrella.umbrellaId,
    umbrellaNumber: umbrella.umbrellaNumber,
    qrCodeHash: '',
    qrVersion: umbrella.qrVersion,
    qrActive: umbrella.qrActive,
    status: umbrella.status,
    customerName: umbrella.customerName || '',
    customerPhone: maskedPhone,
    securityCode: '',
    ...(includeDeviceId && umbrella.registeredDeviceId
      ? { registeredDeviceId: umbrella.registeredDeviceId }
      : {}),
    ...(includeDeviceId && umbrella.registeredDeviceLabel
      ? { registeredDeviceLabel: umbrella.registeredDeviceLabel }
      : {}),
    locationEnabled: Boolean(umbrella.locationEnabled),
    coordinates: '',
    peopleCount: umbrella.peopleCount,
    limitMode: umbrella.limitMode,
    spendingLimit: umbrella.spendingLimit,
    checkInTime: umbrella.checkInTime,
    ...(umbrella.billClosing
      ? {
          billClosing: (() => {
            const {
              phoneHash: _ph,
              registeredDeviceId: _rd,
              requestedById: _rid,
              ...safeBillClosing
            } = umbrella.billClosing;
            return safeBillClosing;
          })(),
        }
      : {}),
    ...(umbrella.activeSaleId ? { activeSaleId: umbrella.activeSaleId } : {}),
    customerPhoneVerified: Boolean(umbrella.customerPhoneVerified),
    customerEmailVerified: Boolean(umbrella.customerEmailVerified),
    ...(umbrella.assignedAttendantId !== undefined
      ? { assignedAttendantId: umbrella.assignedAttendantId }
      : {}),
    ...(umbrella.assignedAttendantName !== undefined
      ? { assignedAttendantName: umbrella.assignedAttendantName }
      : {}),
    ...(umbrella.assignedDeviceId !== undefined
      ? { assignedDeviceId: umbrella.assignedDeviceId }
      : {}),
    ...(umbrella.transferStatus !== undefined
      ? { transferStatus: umbrella.transferStatus }
      : {}),
    ...(umbrella.pendingTargetAttendantId !== undefined
      ? { pendingTargetAttendantId: umbrella.pendingTargetAttendantId }
      : {}),
    ...(umbrella.pendingTargetAttendantName !== undefined
      ? { pendingTargetAttendantName: umbrella.pendingTargetAttendantName }
      : {}),
    ...(umbrella.pendingRequestedAt !== undefined
      ? { pendingRequestedAt: umbrella.pendingRequestedAt }
      : {}),
  };

  return sanitized;
}

/**
 * Higieniza recibo de conta encerrada para retorno via API HTTP, removendo
 * phoneHash, comandaToken e registeredDeviceId, além de mascarar o telefone.
 */
export function sanitizeClosedReceiptForHttp(
  receipt: ClosedComandaReceipt | null | undefined
): Omit<ClosedComandaReceipt, 'phoneHash' | 'comandaToken' | 'registeredDeviceId'> & {
  customerPhoneMasked?: string;
} | null {
  if (!receipt) return null;
  const { phoneHash: _ph, comandaToken: _ct, registeredDeviceId: _rd, ...rest } = receipt;
  const maskedPhone = receipt.customerPhone ? maskPhone(receipt.customerPhone) : undefined;
  return {
    ...rest,
    ...(maskedPhone ? { customerPhone: maskedPhone, customerPhoneMasked: maskedPhone } : { customerPhone: undefined }),
  };
}

/**
 * Higieniza registro de encerramento sem consumo para retorno via API HTTP,
 * removendo hashes/deviceIds internos e mascarando o telefone do cliente.
 */
export function sanitizeZeroConsumptionForHttp(
  record: ZeroConsumptionClosingRecord | null | undefined
): Omit<ZeroConsumptionClosingRecord, 'phoneHash' | 'registeredDeviceId' | 'confirmedByDeviceId'> & {
  customerPhoneMasked?: string | null;
} | null {
  if (!record) return null;
  const { phoneHash: _ph, registeredDeviceId: _rd, confirmedByDeviceId: _cbd, ...rest } = record;
  const maskedPhone = record.customerPhone ? maskPhone(record.customerPhone) : null;
  return {
    ...rest,
    customerPhone: maskedPhone,
    customerPhoneMasked: maskedPhone,
  };
}
