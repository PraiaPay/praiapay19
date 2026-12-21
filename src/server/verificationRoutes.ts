/**
 * PRAIAPAY — Rotas Express de Verificação de Contatos (/api/verification/*)
 * 
 * Regras Obrigatórias de Segurança do Endpoint:
 * 1. Validação estrita de corpo de requisição (JSON schema / tipos).
 * 2. Prevenção de abusos por IP e taxa de chamadas.
 * 3. Validação de origem (CORS e CSRF protection).
 * 4. NUNCA expor códigos gerados ou hashes nas respostas HTTP.
 * 5. Retornar status HTTP semânticos (200, 400, 403, 404, 429).
 */

import { Router, Request, Response } from 'express';
import { serverVerificationService } from './serverVerificationService';
import { getClientIp } from './utils/clientIp.js';
import { sanitizeErrorMessage } from './utils/sensitiveRedaction.js';
import {
  OtpChannel,
  VerificationTargetType,
} from '../services/contactVerification/types';
import { createMetaWhatsAppWebhookRouter } from './metaWhatsAppWebhook.js';
import {
  buildCustomerRestrictionMessage,
  checkGlobalCustomerRestriction,
  respondIfCustomerRestricted,
} from './customerRestrictionGuard.js';

export const verificationRouter = Router();

verificationRouter.use('/webhooks/meta', createMetaWhatsAppWebhookRouter());

/**
 * GET /api/verification/channels
 * Retorna os canais de OTP configurados no ambiente do servidor
 */
verificationRouter.get('/channels', (req: Request, res: Response) => {
  const smsAvailable = serverVerificationService.isSmsAvailable();
  const wppAvailable = serverVerificationService.isWhatsAppAvailable();
  const emailAvailable = serverVerificationService.isEmailAvailable();
  const isProduction = process.env.NODE_ENV === 'production';

  const channels: OtpChannel[] = [];
  if (smsAvailable) channels.push('sms');
  if (wppAvailable) channels.push('whatsapp');

  // Em desenvolvimento local autorizado (NODE_ENV !== 'production'), se não houver
  // gateways externos pagos configurados, ativa o modo de homologação local.
  // Em produção, o modo de teste é estritamente bloqueado.
  const isDevHomologationMode = !isProduction && (channels.length === 0 || !emailAvailable);
  const availableOtpChannels: OtpChannel[] =
    channels.length > 0 ? channels : !isProduction ? ['whatsapp', 'sms'] : [];
  const finalEmailAvailable = emailAvailable || (!isProduction && true);

  res.json({
    success: true,
    availableOtpChannels,
    isEmailAvailable: finalEmailAvailable,
    isDevHomologationMode,
  });
});

/**
 * POST /api/verification/otp/send
 * Solicita envio de código OTP via SMS ou WhatsApp
 */
verificationRouter.post('/otp/send', async (req: Request, res: Response) => {
  try {
    const { targetType, targetId, phoneNumber, channel } = req.body || {};

    if (!targetType || (targetType !== 'cliente' && targetType !== 'quiosque_responsavel')) {
      return res.status(400).json({
        success: false,
        errorCode: 'INVALID_TARGET_TYPE',
        errorMessage: 'Campo targetType inválido. Deve ser "cliente" ou "quiosque_responsavel".',
      });
    }

    if (!targetId || typeof targetId !== 'string' || targetId.trim() === '') {
      return res.status(400).json({
        success: false,
        errorCode: 'INVALID_TARGET_ID',
        errorMessage: 'Identificador targetId obrigatório.',
      });
    }

    if (!phoneNumber || typeof phoneNumber !== 'string') {
      return res.status(400).json({
        success: false,
        errorCode: 'INVALID_PHONE_NUMBER',
        errorMessage: 'Número de telefone obrigatório.',
      });
    }

    if (!channel || (channel !== 'sms' && channel !== 'whatsapp')) {
      return res.status(400).json({
        success: false,
        errorCode: 'INVALID_CHANNEL',
        errorMessage: 'Canal inválido. Escolha "sms" ou "whatsapp".',
      });
    }

    if (targetType === 'cliente') {
      if (await respondIfCustomerRestricted(res, { phone: phoneNumber.trim() })) {
        return;
      }
    }

    const clientIp = getClientIp(req);
    const result = await serverVerificationService.sendOtp({
      targetType: targetType as VerificationTargetType,
      targetId: targetId.trim(),
      phoneNumber: phoneNumber.trim(),
      channel: channel as OtpChannel,
      clientIp,
    });

    if (!result.success) {
      const statusCode =
        result.errorCode === 'RATE_LIMIT_EXCEEDED' || result.errorCode === 'RESEND_COOLDOWN_ACTIVE'
          ? 429
          : result.errorCode === 'PROVIDER_NOT_CONFIGURED' || result.errorCode === 'PROVIDER_UNAVAILABLE'
          ? 503
          : 400;
      return res.status(statusCode).json(result);
    }

    return res.status(200).json(result);
  } catch (err: unknown) {
    console.error('[API Verification Error] POST /otp/send:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      errorCode: 'INTERNAL_ERROR',
      errorMessage: 'Erro interno no servidor ao processar verificação de telefone.',
    });
  }
});

/**
 * POST /api/verification/otp/verify
 * Valida o código recebido no servidor e emite o token assinado
 */
verificationRouter.post('/otp/verify', async (req: Request, res: Response) => {
  try {
    const clientIp = getClientIp(req);
    const rl = await serverVerificationService.checkEndpointRateLimit('otp_verify', clientIp, 15, 60);
    if (!rl.isAllowed) {
      res.setHeader('Retry-After', String(Math.max(1, rl.resetInSeconds)));
      return res.status(429).json({
        success: false,
        verified: false,
        rateLimited: true,
        retryAfterSeconds: rl.resetInSeconds,
        errorCode: 'RATE_LIMIT_EXCEEDED',
        errorMessage: 'Muitas tentativas de validação de código. Aguarde antes de tentar novamente.',
      });
    }

    const { targetType, targetId, verificationId, code } = req.body || {};

    if (!targetType || !targetId || !verificationId || !code) {
      return res.status(400).json({
        success: false,
        verified: false,
        errorCode: 'INVALID_PARAMETERS',
        errorMessage: 'Parâmetros incompletos para validação.',
      });
    }

    const cleanCode = String(code).trim();
    if (cleanCode.length !== 6 || !/^\d{6}$/.test(cleanCode)) {
      return res.status(400).json({
        success: false,
        verified: false,
        errorCode: 'CODE_INVALID',
        errorMessage: 'O código deve conter exatamente 6 dígitos numéricos.',
      });
    }

    const result = await serverVerificationService.verifyOtp({
      targetType: targetType as VerificationTargetType,
      targetId: String(targetId).trim(),
      verificationId: String(verificationId).trim(),
      code: cleanCode,
    });

    if (!result.success || !result.verified) {
      const statusCode =
        result.errorCode === 'SESSION_NOT_FOUND'
          ? 404
          : result.errorCode === 'MAX_ATTEMPTS_EXCEEDED' || result.errorCode === 'CODE_EXPIRED'
          ? 410
          : 400;
      return res.status(statusCode).json(result);
    }

    if (targetType === 'cliente' && result.serverToken?.contactType === 'phone' && result.serverToken?.contactHash) {
      const restriction = await checkGlobalCustomerRestriction({ phoneHash: result.serverToken.contactHash });
      if (restriction.restricted && restriction.status) {
        const reasonCode = restriction.status === 'bloqueado' ? 'CUSTOMER_BLOCKED' : 'CUSTOMER_SUSPENDED';
        return res.status(403).json({
          success: false,
          verified: false,
          restricted: true,
          restrictionStatus: restriction.status,
          errorCode: reasonCode,
          reasonCode,
          errorMessage: buildCustomerRestrictionMessage(restriction.status),
        });
      }
    }

    return res.status(200).json(result);
  } catch (err: unknown) {
    console.error('[API Verification Error] POST /otp/verify:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      verified: false,
      errorCode: 'INTERNAL_ERROR',
      errorMessage: 'Erro interno no servidor ao validar código OTP.',
    });
  }
});

/**
 * POST /api/verification/email/send
 * Solicita envio de verificação por e-mail no servidor
 */
verificationRouter.post('/email/send', async (req: Request, res: Response) => {
  try {
    const { targetType, targetId, email } = req.body || {};

    if (!targetType || !targetId || !email) {
      return res.status(400).json({
        success: false,
        errorCode: 'INVALID_PARAMETERS',
        errorMessage: 'targetType, targetId e email são obrigatórios.',
      });
    }

    const clientIp = getClientIp(req);
    const result = await serverVerificationService.sendEmailVerification({
      targetType: targetType as VerificationTargetType,
      targetId: String(targetId).trim(),
      email: String(email).trim(),
      clientIp,
    });

    if (!result.success) {
      const statusCode =
        result.errorCode === 'RESEND_COOLDOWN_ACTIVE' || result.errorCode === 'RATE_LIMIT_EXCEEDED'
          ? 429
          : result.errorCode === 'PROVIDER_NOT_CONFIGURED' || result.errorCode === 'PROVIDER_UNAVAILABLE'
          ? 503
          : 400;
      return res.status(statusCode).json(result);
    }

    return res.status(200).json(result);
  } catch (err: unknown) {
    console.error('[API Verification Error] POST /email/send:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      errorCode: 'INTERNAL_ERROR',
      errorMessage: 'Erro interno no servidor ao processar verificação de e-mail.',
    });
  }
});

/**
 * POST /api/verification/email/verify
 * Valida o código recebido por e-mail no servidor
 */
verificationRouter.post('/email/verify', async (req: Request, res: Response) => {
  try {
    const clientIp = getClientIp(req);
    const rl = await serverVerificationService.checkEndpointRateLimit('email_verify', clientIp, 15, 60);
    if (!rl.isAllowed) {
      res.setHeader('Retry-After', String(Math.max(1, rl.resetInSeconds)));
      return res.status(429).json({
        success: false,
        verified: false,
        rateLimited: true,
        retryAfterSeconds: rl.resetInSeconds,
        errorCode: 'RATE_LIMIT_EXCEEDED',
        errorMessage: 'Muitas tentativas de validação de e-mail. Aguarde antes de tentar novamente.',
      });
    }

    const { targetType, targetId, verificationId, code } = req.body || {};

    if (!targetType || !targetId || !verificationId || !code) {
      return res.status(400).json({
        success: false,
        verified: false,
        errorCode: 'INVALID_PARAMETERS',
        errorMessage: 'Parâmetros incompletos para validação de e-mail.',
      });
    }

    const result = await serverVerificationService.verifyEmailCode({
      targetType: targetType as VerificationTargetType,
      targetId: String(targetId).trim(),
      verificationId: String(verificationId).trim(),
      code: String(code).trim(),
    });

    if (!result.success || !result.verified) {
      const statusCode =
        result.errorCode === 'SESSION_NOT_FOUND'
          ? 404
          : result.errorCode === 'MAX_ATTEMPTS_EXCEEDED' || result.errorCode === 'CODE_EXPIRED'
          ? 410
          : 400;
      return res.status(statusCode).json(result);
    }

    return res.status(200).json(result);
  } catch (err: unknown) {
    console.error('[API Verification Error] POST /email/verify:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      verified: false,
      errorCode: 'INTERNAL_ERROR',
      errorMessage: 'Erro interno no servidor ao validar código de e-mail.',
    });
  }
});

/**
 * POST /api/verification/token/validate
 * Permite ao frontend validar a autenticidade de um Server Verification Token.
 * Rejeita qualquer tentativa de forja ou adulteração no localStorage.
 */
verificationRouter.post('/token/validate', async (req: Request, res: Response) => {
  try {
    const clientIp = getClientIp(req);
    const rl = await serverVerificationService.checkEndpointRateLimit('token_validate', clientIp, 30, 60);
    if (!rl.isAllowed) {
      res.setHeader('Retry-After', String(Math.max(1, rl.resetInSeconds)));
      return res.status(429).json({
        isValid: false,
        rateLimited: true,
        retryAfterSeconds: rl.resetInSeconds,
        reason: 'Limite de validações de token excedido temporariamente. Aguarde antes de tentar novamente.',
      });
    }

    const { serverToken, expectedTargetType, expectedTargetId } = req.body || {};

    const validation = serverVerificationService.validateServerToken(
      serverToken,
      expectedTargetType,
      expectedTargetId
    );

    if (!validation.isValid) {
      return res.status(403).json({
        isValid: false,
        reason: validation.reason,
      });
    }

    if (
      validation.payload &&
      validation.payload.targetType === 'cliente' &&
      validation.payload.contactType === 'phone' &&
      validation.payload.contactHash
    ) {
      const restriction = await checkGlobalCustomerRestriction({ phoneHash: validation.payload.contactHash });
      if (restriction.restricted && restriction.status) {
        const reasonCode = restriction.status === 'bloqueado' ? 'CUSTOMER_BLOCKED' : 'CUSTOMER_SUSPENDED';
        return res.status(403).json({
          isValid: false,
          restricted: true,
          restrictionStatus: restriction.status,
          reasonCode,
          reason: buildCustomerRestrictionMessage(restriction.status),
        });
      }
    }

    return res.status(200).json({
      isValid: true,
      payload: validation.payload,
    });
  } catch (err: unknown) {
    console.error('[API Verification Error] POST /token/validate:', sanitizeErrorMessage(err));
    return res.status(500).json({
      isValid: false,
      reason: 'Erro interno ao validar token no servidor.',
    });
  }
});

/**
 * GET /api/verification/status
 * Consulta resumida de status da verificação diretamente no servidor (sem expor tokens, assinaturas ou provas OTP)
 */
verificationRouter.get('/status', async (req: Request, res: Response) => {
  try {
    const targetType = req.query.targetType as VerificationTargetType | undefined;
    const targetId = req.query.targetId as string | undefined;

    if (!targetType || !targetId || !String(targetId).trim()) {
      return res.status(400).json({
        success: false,
        errorMessage: 'targetType e targetId são parâmetros obrigatórios.',
      });
    }

    if (targetType !== 'cliente' && targetType !== 'quiosque_responsavel') {
      return res.status(400).json({
        success: false,
        errorMessage: 'targetType inválido.',
      });
    }

    const status = await serverVerificationService.getStatus(targetType, String(targetId).trim());
    return res.status(200).json({
      success: true,
      targetType,
      targetId: String(targetId).trim(),
      phoneVerified: Boolean(status.phoneVerified),
      emailVerified: Boolean(status.emailVerified),
    });
  } catch (err: unknown) {
    console.error('[API Verification Error] GET /status:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      errorMessage: 'Erro interno ao consultar status de verificação no servidor.',
    });
  }
});
