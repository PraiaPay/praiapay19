/**
 * PRAIAPAY — Receptor Seguro de Webhooks da Meta WhatsApp Cloud API
 *
 * Responsabilidades:
 * 1. Handshake GET (hub.mode=subscribe + hub.verify_token com comparação timing-safe).
 * 2. Recebimento POST com validação estrita de assinatura `X-Hub-Signature-256`
 *    calculada sobre os bytes brutos da requisição (`rawBody`) usando o App Secret.
 * 3. Extração exclusiva de eventos de status (`sent`, `delivered`, `read`, `failed`)
 *    associados pelo `wamid`, descartando `recipient_id` (telefone completo) e sem
 *    nunca registrar tokens ou códigos OTP em logs.
 * 4. Processamento idempotente e monotônico: apenas atualiza observabilidade de entrega,
 *    nunca interferindo na validação de OTP.
 */

import crypto from 'node:crypto';
import { Router, Request, Response } from 'express';
import {
  IVerificationStorage,
  WebhookMessageStatus,
  WhatsAppWebhookStatusUpdateResult,
} from './storage/IVerificationStorage.js';
import { serverVerificationService } from './serverVerificationService.js';
import { redactSensitiveText, sanitizeErrorMessage } from './utils/sensitiveRedaction.js';

export interface RequestWithRawBody extends Request {
  rawBody?: Buffer;
}

export interface ExtractedMetaStatusEvent {
  eventKey: string;
  externalMessageId: string;
  status: WebhookMessageStatus;
  statusTimestamp: number;
  errorCode?: string;
  errorTitle?: string;
}

export interface MetaWebhookProcessingSummary {
  totalStatusEvents: number;
  appliedCount: number;
  duplicateCount: number;
  ignoredOutOfOrderCount: number;
  unmatchedCount: number;
  results: Array<{
    externalMessageId: string;
    status: WebhookMessageStatus;
    result: WhatsAppWebhookStatusUpdateResult;
  }>;
}

const SUPPORTED_STATUSES = new Set<WebhookMessageStatus>(['sent', 'delivered', 'read', 'failed']);

export function resolveMetaAppSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidate = (env.META_WHATSAPP_APP_SECRET || env.META_APP_SECRET || '').trim();
  return candidate.length > 0 ? candidate : null;
}

export function resolveMetaWebhookVerifyToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidate = (
    env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN ||
    env.WHATSAPP_WEBHOOK_VERIFY_TOKEN ||
    ''
  ).trim();
  return candidate.length > 0 ? candidate : null;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Valida o cabeçalho `X-Hub-Signature-256: sha256=<hex>` sobre o corpo bruto da requisição.
 * Fail-closed: retorna false se App Secret não estiver configurado, cabeçalho ausente ou inválido.
 */
export function verifyMetaWebhookSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | string[] | undefined,
  appSecret: string | null | undefined
): boolean {
  if (!appSecret || !appSecret.trim()) return false;
  if (!rawBody || !Buffer.isBuffer(rawBody)) return false;

  const rawHeader = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!rawHeader || typeof rawHeader !== 'string') return false;

  const trimmed = rawHeader.trim();
  if (!trimmed.toLowerCase().startsWith('sha256=')) return false;

  const providedHex = trimmed.slice(7).trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(providedHex)) return false;

  const expectedHex = crypto
    .createHmac('sha256', appSecret.trim())
    .update(rawBody)
    .digest('hex')
    .toLowerCase();

  const providedBuf = Buffer.from(providedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function normalizeWebhookTimestampMs(rawTs: unknown, fallbackNow: number): number {
  const num = Number(rawTs);
  if (!Number.isFinite(num) || num <= 0) return fallbackNow;
  // Meta envia epoch em segundos (10 dígitos). Converte para milissegundos.
  return num < 1_000_000_000_000 ? Math.floor(num * 1000) : Math.floor(num);
}

export function buildWebhookEventKey(params: {
  externalMessageId: string;
  status: WebhookMessageStatus;
  statusTimestamp: number;
  errorCode?: string;
}): string {
  const canonical = `${params.externalMessageId}::${params.status}::${params.statusTimestamp}::${params.errorCode || ''}`;
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Extrai apenas metadados de status (`sent`, `delivered`, `read`, `failed`) por `wamid`.
 * Nunca extrai `recipient_id` nem dados pessoais do destinatário.
 */
export function extractMetaWhatsAppStatusEvents(
  payload: unknown,
  fallbackNow = Date.now()
): ExtractedMetaStatusEvent[] {
  if (!payload || typeof payload !== 'object') return [];
  const root = payload as Record<string, any>;
  if (root.object && root.object !== 'whatsapp_business_account') {
    return [];
  }

  const entries = Array.isArray(root.entry) ? root.entry : [];
  const events: ExtractedMetaStatusEvent[] = [];

  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      if (change?.field && change.field !== 'messages') continue;
      const statuses = Array.isArray(change?.value?.statuses) ? change.value.statuses : [];
      for (const st of statuses) {
        const externalMessageId = typeof st?.id === 'string' ? st.id.trim() : '';
        const rawStatus = typeof st?.status === 'string' ? st.status.trim().toLowerCase() : '';
        if (!externalMessageId || !SUPPORTED_STATUSES.has(rawStatus as WebhookMessageStatus)) {
          continue;
        }

        const status = rawStatus as WebhookMessageStatus;
        const statusTimestamp = normalizeWebhookTimestampMs(st?.timestamp, fallbackNow);

        let errorCode: string | undefined;
        let errorTitle: string | undefined;
        if (status === 'failed' && Array.isArray(st?.errors) && st.errors.length > 0) {
          const firstErr = st.errors[0];
          if (firstErr?.code !== undefined && firstErr?.code !== null) {
            errorCode = String(firstErr.code).trim().slice(0, 64);
          }
          const rawTitle =
            firstErr?.title ||
            firstErr?.error_data?.details ||
            firstErr?.message ||
            'Falha reportada pela Meta Cloud API.';
          errorTitle = redactSensitiveText(String(rawTitle)).slice(0, 500);
        }

        const eventKey = buildWebhookEventKey({
          externalMessageId,
          status,
          statusTimestamp,
          errorCode,
        });

        events.push({
          eventKey,
          externalMessageId,
          status,
          statusTimestamp,
          errorCode,
          errorTitle,
        });
      }
    }
  }

  return events;
}

export async function processMetaWhatsAppWebhookPayload(
  payload: unknown,
  storage: IVerificationStorage,
  receivedAt = Date.now()
): Promise<MetaWebhookProcessingSummary> {
  const events = extractMetaWhatsAppStatusEvents(payload, receivedAt);
  const summary: MetaWebhookProcessingSummary = {
    totalStatusEvents: events.length,
    appliedCount: 0,
    duplicateCount: 0,
    ignoredOutOfOrderCount: 0,
    unmatchedCount: 0,
    results: [],
  };

  for (const ev of events) {
    const result = await storage.recordWhatsAppWebhookStatusEvent({
      eventKey: ev.eventKey,
      externalMessageId: ev.externalMessageId,
      status: ev.status,
      statusTimestamp: ev.statusTimestamp,
      errorCode: ev.errorCode,
      errorTitle: ev.errorTitle,
      receivedAt,
    });

    if (result.duplicate) {
      summary.duplicateCount += 1;
    } else if (!result.matchedRecord) {
      summary.unmatchedCount += 1;
    } else if (result.applied) {
      summary.appliedCount += 1;
    } else {
      summary.ignoredOutOfOrderCount += 1;
    }

    console.log(
      '[META_WHATSAPP_WEBHOOK_STATUS]',
      JSON.stringify({
        externalMessageId: ev.externalMessageId,
        status: ev.status,
        applied: result.applied,
        duplicate: result.duplicate,
        matchedRecord: result.matchedRecord,
        verificationRecordId: result.verificationRecordId ?? null,
        errorCode: ev.errorCode ?? null,
      })
    );

    summary.results.push({
      externalMessageId: ev.externalMessageId,
      status: ev.status,
      result,
    });
  }

  return summary;
}

export interface CreateMetaWebhookRouterOptions {
  storage?: IVerificationStorage;
  env?: NodeJS.ProcessEnv;
}

export function createMetaWhatsAppWebhookRouter(
  options: CreateMetaWebhookRouterOptions = {}
): Router {
  const router = Router();
  const getStorage = () => options.storage || serverVerificationService.getStorage();
  const getEnv = () => options.env || process.env;

  /**
   * GET /api/verification/webhooks/meta
   * Validação de assinatura do webhook (hub.challenge) na Meta.
   */
  router.get('/', (req: Request, res: Response) => {
    const mode = typeof req.query['hub.mode'] === 'string' ? req.query['hub.mode'].trim() : '';
    const token =
      typeof req.query['hub.verify_token'] === 'string' ? req.query['hub.verify_token'].trim() : '';
    const challenge =
      typeof req.query['hub.challenge'] === 'string' ? req.query['hub.challenge'] : '';

    const expectedToken = resolveMetaWebhookVerifyToken(getEnv());
    if (!expectedToken) {
      return res.status(403).json({
        success: false,
        errorCode: 'WEBHOOK_NOT_CONFIGURED',
        errorMessage: 'Token de verificação do webhook Meta não configurado no servidor.',
      });
    }

    if (mode !== 'subscribe' || !challenge || !timingSafeEqualStrings(token, expectedToken)) {
      return res.status(403).json({
        success: false,
        errorCode: 'WEBHOOK_VERIFICATION_FAILED',
        errorMessage: 'Falha na validação do token de verificação do webhook.',
      });
    }

    return res.status(200).type('text/plain').send(challenge);
  });

  /**
   * POST /api/verification/webhooks/meta
   * Recebe eventos de status da Meta Cloud API validados por `X-Hub-Signature-256`.
   */
  router.post('/', async (req: RequestWithRawBody, res: Response) => {
    try {
      const appSecret = resolveMetaAppSecret(getEnv());
      if (!appSecret) {
        return res.status(403).json({
          success: false,
          errorCode: 'WEBHOOK_APP_SECRET_MISSING',
          errorMessage: 'App Secret da Meta não configurado no servidor.',
        });
      }

      const rawBody = Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.isBuffer(req.body)
        ? req.body
        : undefined;

      const isValidSignature = verifyMetaWebhookSignature(
        rawBody,
        req.headers['x-hub-signature-256'],
        appSecret
      );

      if (!isValidSignature) {
        return res.status(401).json({
          success: false,
          errorCode: 'INVALID_WEBHOOK_SIGNATURE',
          errorMessage: 'Assinatura X-Hub-Signature-256 ausente ou inválida.',
        });
      }

      let parsedBody: unknown = req.body;
      if (Buffer.isBuffer(req.body)) {
        try {
          parsedBody = JSON.parse(req.body.toString('utf-8'));
        } catch {
          return res.status(400).json({
            success: false,
            errorCode: 'INVALID_WEBHOOK_PAYLOAD',
            errorMessage: 'Payload JSON inválido no webhook da Meta.',
          });
        }
      }

      if (!parsedBody || typeof parsedBody !== 'object') {
        return res.status(400).json({
          success: false,
          errorCode: 'INVALID_WEBHOOK_PAYLOAD',
          errorMessage: 'Corpo do webhook deve ser um objeto JSON.',
        });
      }

      const summary = await processMetaWhatsAppWebhookPayload(parsedBody, getStorage());

      return res.status(200).json({
        success: true,
        processed: summary.totalStatusEvents,
        applied: summary.appliedCount,
        duplicates: summary.duplicateCount,
      });
    } catch (err: unknown) {
      console.error('[META_WHATSAPP_WEBHOOK_ERROR]', sanitizeErrorMessage(err));
      return res.status(500).json({
        success: false,
        errorCode: 'INTERNAL_ERROR',
        errorMessage: 'Erro interno ao processar webhook da Meta.',
      });
    }
  });

  return router;
}
