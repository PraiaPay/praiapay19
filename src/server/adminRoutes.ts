/**
 * PRAIAPAY — Rotas Express de Administração da Plataforma (/api/admin/*)
 * 
 * Regras Obrigatórias de Segurança (Passo 1):
 * 1. Separação Estrita de Contextos:
 *    - Tokens de operador (quiosques) e tokens de comanda (clientes) são terminantemente
 *      rejeitados pelos middlewares administrativos com HTTP 401/403.
 * 2. Autenticação Administrativa Robusta:
 *    - Scrypt com sal aleatório individual de 16 bytes.
 *    - Bloqueio temporário (lockout) de 15 minutos após 5 tentativas incorretas.
 *    - Tokens assinados HMAC-SHA256 com tipo 'admin_session' e validade de 4 horas.
 *    - Validação de versão de token (token_version) permitindo revogação instantânea de sessões.
 * 3. Proibição Expressa de Cadastro Público de Administradores:
 *    - Nenhum endpoint público de criação/registro de administradores é exposto via HTTP.
 *    - O provisionamento inicial ou de novos superadmins ocorre exclusivamente via CLI restrita.
 * 4. Pré-Cadastro de Quiosques (Onboarding):
 *    - Registra solicitações nos estados 'em_analise', 'pendente_documentos', 'aprovado' ou 'rejeitado'.
 *    - Proibido armazenar PIN de gerente no pré-cadastro (definido apenas na aprovação no Passo 2).
 * 5. Trilha de Auditoria Auditada e Sanitizada:
 *    - Zero vazamento de senhas, hashes, PINs ou tokens em logs e responses.
 */

import crypto from 'node:crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { operationsStorage } from './storage/storageFactory.js';
import { sessionService, AdminSessionPayload } from './sessionService.js';
import { getClientIp } from './operationsRoutes.js';
import { serverVerificationService } from './serverVerificationService.js';
import type {
  BillingCycleStatus,
  BillingNoticeChannel,
  BillingNoticeDeliveryStatus,
  BillingNoticeType,
  BillingPaymentMethod,
  BillingPaymentStatus,
  CustomerRestrictionAction,
  CustomerRestrictionStatus,
  MonthlyEligibilityDecision,
  OnboardingRequestStatus,
  PlatformAdminRole,
} from './storage/IOperationsStorage.js';
import { sanitizeErrorMessage, sanitizeUmbrellaForHttp } from './utils/sensitiveRedaction.js';
import { adminEmailService } from './adminEmailService.js';
import {
  buildKioskFinancialExport,
  evaluateAndReactivateKioskIfRegularized,
  evaluateAndSuspendDelinquentKiosks,
  findKiosksEligibleForSuspension,
  recordBillingPaymentAndRegularize,
} from './billingDelinquencyService.js';
import {
  generateBillingCycleForKiosk,
  runBillingCyclesCatchupAndRefresh,
} from './billingCycleEngineService.js';
import {
  ALL_BILLING_NOTICE_TYPES,
  evaluateAndDispatchBillingNotices,
} from './billingNoticeService.js';
import { isCycleKeyBiweekly, isCycleKeyMonthly } from './utils/financialMath.js';
import { getBrazilDateStr } from '../utils/brazilTime.js';
import {
  isValidCpfDigits,
  isValidPhoneDigits,
  isValidSha256Hex,
  normalizeCpfDigits,
  normalizePhoneDigits,
} from '../utils/customerIdentifier.js';

export const adminRouter = Router();

// ============================================================================
// MIDDLEWARES DE AUTORIZAÇÃO ADMINISTRATIVA
// ============================================================================

/**
 * Middleware: Exige token de administrador válido, ativo e não-revogado
 */
export async function requirePlatformAdminAuth(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const token = sessionService.extractBearerToken(req, 'x-admin-token');
  if (!token) {
    return res.status(401).json({
      success: false,
      errorMessage: 'Autenticação de administrador da plataforma obrigatória.',
    });
  }

  // Se o token fornecido for de operador ou cliente, o verifyAdminToken rejeitará por incompatibilidade de tipo
  const check = sessionService.verifyAdminToken(token);
  if (!check.isValid || !check.payload) {
    return res.status(401).json({
      success: false,
      errorMessage: check.reason || 'Sessão administrativa inválida ou expirada.',
    });
  }

  // Confere existência e status ativo da conta no banco de dados
  if (typeof operationsStorage.getAdminById !== 'function') {
    return res.status(500).json({
      success: false,
      errorMessage: 'Mecanismo de armazenamento administrativo não disponível.',
    });
  }

  const admin = await operationsStorage.getAdminById(check.payload.adminId);
  if (!admin || !admin.active) {
    return res.status(403).json({
      success: false,
      errorMessage: 'Conta administrativa desativada ou inexistente.',
    });
  }

  // Validação de revogação de sessão via token_version
  if (admin.tokenVersion !== check.payload.tokenVersion) {
    return res.status(401).json({
      success: false,
      errorMessage: 'Sessão administrativa revogada. Faça login novamente.',
    });
  }

  // Vincula sessão autenticada à requisição
  (req as any).adminSession = check.payload;
  (req as any).adminUser = admin;
  next();
}

/**
 * Middleware: Exige papel específico de administrador (ex: superadmin)
 */
export function requireAdminRole(...allowedRoles: PlatformAdminRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const session = (req as any).adminSession as AdminSessionPayload | undefined;
    if (!session || !allowedRoles.includes(session.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: permissão insuficiente para esta ação administrativa.',
      });
    }
    next();
  };
}

// ============================================================================
// ENDPOINTS DE AUTENTICAÇÃO ADMINISTRATIVA
// ============================================================================

async function enforceAdminRateLimit(
  res: Response,
  key: string,
  maxRequests: number,
  windowSeconds: number,
  errorMessage: string
): Promise<boolean> {
  if (typeof operationsStorage.checkRateLimit !== 'function') {
    return false;
  }
  const rl = await operationsStorage.checkRateLimit(key, maxRequests, windowSeconds);
  if (!rl.isAllowed) {
    res.setHeader('Retry-After', String(Math.max(1, rl.resetInSeconds)));
    res.status(429).json({
      success: false,
      rateLimited: true,
      retryAfterSeconds: rl.resetInSeconds,
      errorMessage,
    });
    return true;
  }
  return false;
}

/**
 * POST /api/admin/auth/login
 * Autentica administrador com e-mail e senha scrypt, proteção de lockout e emissão de token de 4h
 */
adminRouter.post('/auth/login', async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body || {};
    const clientIp = getClientIp(req);

    if (
      await enforceAdminRateLimit(
        res,
        `rl:admin_login:ip:${clientIp}`,
        20,
        60,
        'Muitas tentativas de login administrativo deste endereço IP. Aguarde alguns instantes e tente novamente.'
      )
    ) {
      return;
    }

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        errorMessage: 'E-mail e senha são obrigatórios.',
      });
    }

    if (typeof operationsStorage.authenticateAdmin !== 'function') {
      return res.status(500).json({
        success: false,
        errorMessage: 'Serviço de autenticação administrativa indisponível.',
      });
    }

    const authResult = await operationsStorage.authenticateAdmin(email, password, clientIp);

    if (!authResult.success || !authResult.admin) {
      const status = authResult.locked ? 429 : 401;
      return res.status(status).json({
        success: false,
        errorMessage: authResult.reason || 'Credenciais inválidas.',
        locked: Boolean(authResult.locked),
      });
    }

    // Emite token assinado com TTL de 4 horas
    const adminToken = sessionService.createAdminToken({
      adminId: authResult.admin.id,
      email: authResult.admin.email,
      name: authResult.admin.name,
      role: authResult.admin.role,
      tokenVersion: authResult.admin.tokenVersion,
      ttlHours: 4,
    });

    return res.status(200).json({
      success: true,
      token: adminToken,
      admin: {
        id: authResult.admin.id,
        email: authResult.admin.email,
        name: authResult.admin.name,
        role: authResult.admin.role,
      },
    });
  } catch (err: any) {
    console.error('[AdminAuth] Erro ao autenticar administrador:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      errorMessage: 'Erro interno ao processar autenticação administrativa.',
    });
  }
});

/**
 * GET /api/admin/auth/me
 * Retorna dados do administrador autenticado atual
 */
adminRouter.get('/auth/me', requirePlatformAdminAuth, async (req: Request, res: Response) => {
  const admin = (req as any).adminUser;
  return res.status(200).json({
    success: true,
    admin: {
      id: admin.id,
      email: admin.email,
      name: admin.name,
      role: admin.role,
      tokenVersion: admin.tokenVersion,
      lastLoginAt: admin.lastLoginAt,
    },
  });
});

/**
 * POST /api/admin/auth/logout
 * Encerra sessão administrativa revogando os tokens ativos do próprio usuário
 */
adminRouter.post('/auth/logout', requirePlatformAdminAuth, async (req: Request, res: Response) => {
  const session = (req as any).adminSession as AdminSessionPayload;
  try {
    if (typeof operationsStorage.revokeAdminSessions === 'function') {
      await operationsStorage.revokeAdminSessions(session.adminId, session.adminId, 'Logout voluntário');
    }
    return res.status(200).json({
      success: true,
      message: 'Sessão administrativa encerrada com sucesso.',
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      errorMessage: 'Erro ao encerrar sessão administrativa.',
    });
  }
});

/**
 * POST /api/admin/auth/change-password
 * Altera a própria senha do administrador autenticado, incrementando token_version
 * para invalidar sessões anteriores e emitindo um novo token válido para a sessão atual.
 */
adminRouter.post(
  '/auth/change-password',
  requirePlatformAdminAuth,
  async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};

      // Proíbe expressamente que o cliente informe ou escolha adminId / targetAdminId
      if ('adminId' in body || 'targetAdminId' in body) {
        return res.status(403).json({
          success: false,
          errorMessage:
            'Operação negada: não é permitido informar adminId na requisição. A conta é identificada exclusivamente pelo token autenticado.',
        });
      }

      const session = (req as any).adminSession as AdminSessionPayload;
      const clientIp = getClientIp(req);

      if (
        await enforceAdminRateLimit(
          res,
          `rl:admin_pwd:ip:${clientIp}`,
          25,
          60,
          'Muitas tentativas de alteração de senha administrativa. Aguarde antes de tentar novamente.'
        )
      ) {
        return;
      }

      const { currentPassword, newPassword, confirmPassword } = body;

      if (
        typeof currentPassword !== 'string' ||
        !currentPassword ||
        typeof newPassword !== 'string' ||
        !newPassword ||
        typeof confirmPassword !== 'string' ||
        !confirmPassword
      ) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Preencha a senha atual, a nova senha e a confirmação da nova senha.',
        });
      }

      if (newPassword !== confirmPassword) {
        return res.status(400).json({
          success: false,
          errorMessage: 'A confirmação da nova senha não coincide com a nova senha.',
        });
      }

      if (typeof operationsStorage.changeAdminPassword !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Serviço de alteração de senha administrativa indisponível.',
        });
      }

      const userAgent =
        typeof req.headers['user-agent'] === 'string'
          ? req.headers['user-agent'].slice(0, 255)
          : undefined;

      const result = await operationsStorage.changeAdminPassword({
        adminId: session.adminId,
        currentPassword,
        newPassword,
        ipAddress: clientIp,
        userAgent,
      });

      if (!result.success || !result.admin) {
        const status = result.locked ? 429 : 400;
        return res.status(status).json({
          success: false,
          locked: Boolean(result.locked),
          errorMessage:
            result.errorMessage || 'Não foi possível concluir a alteração da senha administrativa.',
        });
      }

      const newAdminToken = sessionService.createAdminToken({
        adminId: result.admin.id,
        email: result.admin.email,
        name: result.admin.name,
        role: result.admin.role,
        tokenVersion: result.admin.tokenVersion,
        ttlHours: 4,
      });

      return res.status(200).json({
        success: true,
        message: 'Senha administrativa alterada com sucesso.',
        token: newAdminToken,
        admin: {
          id: result.admin.id,
          email: result.admin.email,
          name: result.admin.name,
          role: result.admin.role,
          tokenVersion: result.admin.tokenVersion,
          lastLoginAt: result.admin.lastLoginAt,
        },
      });
    } catch {
      return res.status(500).json({
        success: false,
        errorMessage: 'Erro interno ao processar alteração de senha administrativa.',
      });
    }
  }
);

/**
 * GET /api/admin/auth/password-reset/status
 * Informa ao frontend se existe um serviço real de envio de e-mail configurado no servidor
 * (sem expor segredos, credenciais ou existência de contas).
 */
adminRouter.get('/auth/password-reset/status', (_req: Request, res: Response) => {
  const emailServiceConfigured = adminEmailService.isConfigured();
  return res.status(200).json({
    success: true,
    emailServiceConfigured,
    providerName: emailServiceConfigured ? adminEmailService.getProviderName() : null,
    notice: emailServiceConfigured
      ? 'Envio real de e-mail configurado no servidor.'
      : 'O serviço real de envio de e-mail não está configurado no servidor. Nenhum código de recuperação pode ser enviado automaticamente neste ambiente.',
  });
});

/**
 * POST /api/admin/auth/password-reset/request
 * Solicita código OTP de uso único (validade limitada de 10 minutos) via e-mail cadastrado.
 * Nunca simula envio bem-sucedido quando o serviço real de e-mail não está configurado.
 */
adminRouter.post('/auth/password-reset/request', async (req: Request, res: Response) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const clientIp = getClientIp(req);

    if (
      await enforceAdminRateLimit(
        res,
        `rl:admin_pwd_reset_req:ip:${clientIp}`,
        10,
        900,
        'Muitas solicitações de recuperação de senha deste endereço IP. Aguarde alguns minutos e tente novamente.'
      )
    ) {
      return;
    }

    const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!rawEmail || !EMAIL_REGEX.test(rawEmail)) {
      return res.status(400).json({
        success: false,
        errorCode: 'INVALID_EMAIL',
        errorMessage: 'Informe um endereço de e-mail corporativo válido.',
      });
    }

    const emailHash = crypto.createHash('sha256').update(rawEmail).digest('hex');
    if (
      await enforceAdminRateLimit(
        res,
        `rl:admin_pwd_reset_req:email:${emailHash}`,
        5,
        900,
        'Limite de solicitações de recuperação atingido para este e-mail. Aguarde antes de tentar novamente.'
      )
    ) {
      return;
    }

    // Regra obrigatória: sem serviço real de e-mail configurado, informa claramente a limitação e NÃO simula sucesso
    if (!adminEmailService.isConfigured()) {
      return res.status(503).json({
        success: false,
        emailServiceConfigured: false,
        errorCode: 'EMAIL_SERVICE_NOT_CONFIGURED',
        errorMessage:
          'O serviço real de envio de e-mail não está configurado neste servidor. Por segurança, o sistema não simula envio de códigos nem cria senhas padrão. Configure um provedor de e-mail transacional no backend (ex.: SendGrid ou Resend) ou realize o gerenciamento pelo console administrativo restrito do servidor.',
      });
    }

    if (
      typeof operationsStorage.createAdminPasswordResetChallenge !== 'function' ||
      typeof operationsStorage.revokeAdminPasswordResetChallenge !== 'function'
    ) {
      return res.status(500).json({
        success: false,
        errorMessage: 'Serviço de recuperação de senha administrativa indisponível.',
      });
    }

    const challenge = await operationsStorage.createAdminPasswordResetChallenge({
      email: rawEmail,
      ipAddress: clientIp,
      ttlSeconds: 600, // 10 minutos
      cooldownSeconds: 60,
      maxAttempts: 3,
    });

    if (challenge.locked) {
      if (challenge.retryAfterSeconds) {
        res.setHeader('Retry-After', String(challenge.retryAfterSeconds));
      }
      return res.status(429).json({
        success: false,
        locked: true,
        retryAfterSeconds: challenge.retryAfterSeconds,
        errorCode: 'LOCKED',
        errorMessage:
          challenge.reason ||
          'Recuperação de senha temporariamente bloqueada devido a múltiplas tentativas inválidas.',
      });
    }

    if (!challenge.created && challenge.cooldownSeconds && challenge.cooldownSeconds > 0) {
      res.setHeader('Retry-After', String(challenge.cooldownSeconds));
      return res.status(429).json({
        success: false,
        cooldownSeconds: challenge.cooldownSeconds,
        errorCode: 'RESEND_COOLDOWN_ACTIVE',
        errorMessage:
          challenge.reason ||
          `Aguarde ${challenge.cooldownSeconds} segundo(s) antes de solicitar um novo código.`,
      });
    }

    // Anti-enumeração: se a conta não existir ou estiver inativa, retorna resposta neutra sem emitir código
    if (!challenge.created || !challenge.challengeId || !challenge.otpCode || !challenge.admin) {
      return res.status(200).json({
        success: true,
        emailServiceConfigured: true,
        expiresInMinutes: 10,
        cooldownSeconds: 60,
        message:
          'Se o e-mail informado estiver cadastrado e ativo, um código OTP de uso único (válido por 10 minutos) foi enviado.',
      });
    }

    const ttlMinutes = Math.max(1, Math.round((challenge.expiresInSeconds || 600) / 60));
    const dispatch = await adminEmailService.sendPasswordResetOtp({
      toEmail: challenge.admin.email,
      recipientName: challenge.admin.name,
      otpCode: challenge.otpCode,
      ttlMinutes,
    });

    if (!dispatch.delivered) {
      await operationsStorage.revokeAdminPasswordResetChallenge(challenge.challengeId);
      if (typeof operationsStorage.recordAdminAuditLog === 'function') {
        await operationsStorage.recordAdminAuditLog({
          adminId: challenge.admin.id,
          adminName: challenge.admin.name,
          adminEmail: challenge.admin.email,
          targetType: 'admin_user',
          targetId: challenge.admin.id,
          action: 'admin_password_reset_dispatch_failed',
          justification:
            'Falha na entrega real do código OTP pelo provedor de e-mail; desafio revogado sem simulação',
          ipAddress: clientIp,
        });
      }
      return res.status(503).json({
        success: false,
        emailServiceConfigured: dispatch.errorCode !== 'EMAIL_SERVICE_NOT_CONFIGURED',
        errorCode: dispatch.errorCode || 'EMAIL_DISPATCH_FAILED',
        errorMessage:
          dispatch.errorMessage ||
          'Não foi possível enviar o código OTP pelo serviço de e-mail configurado.',
      });
    }

    if (typeof operationsStorage.recordAdminAuditLog === 'function') {
      await operationsStorage.recordAdminAuditLog({
        adminId: challenge.admin.id,
        adminName: challenge.admin.name,
        adminEmail: challenge.admin.email,
        targetType: 'admin_user',
        targetId: challenge.admin.id,
        action: 'admin_password_reset_requested',
        justification: `Código OTP de uso único emitido e entregue por e-mail (validade de ${ttlMinutes} minutos)`,
        ipAddress: clientIp,
      });
    }

    return res.status(200).json({
      success: true,
      emailServiceConfigured: true,
      expiresInMinutes: ttlMinutes,
      cooldownSeconds: challenge.cooldownSeconds || 60,
      message:
        'Se o e-mail informado estiver cadastrado e ativo, um código OTP de uso único (válido por 10 minutos) foi enviado.',
    });
  } catch (err: any) {
    console.error('[AdminPasswordReset] Erro ao solicitar recuperação:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      errorMessage: 'Erro interno ao processar solicitação de recuperação de senha.',
    });
  }
});

/**
 * POST /api/admin/auth/password-reset/confirm
 * Conclui a redefinição de senha exigindo obrigatoriamente e-mail + código OTP válido de uso único + nova senha forte.
 * Incrementa token_version para invalidar imediatamente todas as sessões anteriores.
 */
adminRouter.post('/auth/password-reset/confirm', async (req: Request, res: Response) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const clientIp = getClientIp(req);

    if (
      await enforceAdminRateLimit(
        res,
        `rl:admin_pwd_reset_confirm:ip:${clientIp}`,
        15,
        900,
        'Muitas tentativas de redefinição de senha deste endereço IP. Aguarde antes de tentar novamente.'
      )
    ) {
      return;
    }

    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const otpCode = typeof body.otpCode === 'string' ? body.otpCode.trim() : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    const confirmPassword = typeof body.confirmPassword === 'string' ? body.confirmPassword : '';

    if (!email || !otpCode || !newPassword || !confirmPassword) {
      return res.status(400).json({
        success: false,
        errorCode: 'INVALID_INPUT',
        errorMessage:
          'Informe o e-mail cadastrado, o código OTP de 6 dígitos, a nova senha e a confirmação da nova senha.',
      });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).json({
        success: false,
        errorCode: 'PASSWORD_MISMATCH',
        errorMessage: 'A confirmação da nova senha não coincide com a nova senha.',
      });
    }

    const emailHash = crypto.createHash('sha256').update(email).digest('hex');
    if (
      await enforceAdminRateLimit(
        res,
        `rl:admin_pwd_reset_confirm:email:${emailHash}`,
        10,
        900,
        'Muitas tentativas de validação de código para este e-mail. Aguarde antes de tentar novamente.'
      )
    ) {
      return;
    }

    if (typeof operationsStorage.confirmAdminPasswordResetWithOtp !== 'function') {
      return res.status(500).json({
        success: false,
        errorMessage: 'Serviço de redefinição de senha administrativa indisponível.',
      });
    }

    const result = await operationsStorage.confirmAdminPasswordResetWithOtp({
      email,
      otpCode,
      newPassword,
      ipAddress: clientIp,
    });

    if (!result.success) {
      if (result.retryAfterSeconds) {
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
      }
      const status = result.locked ? 429 : 400;
      return res.status(status).json({
        success: false,
        locked: Boolean(result.locked),
        retryAfterSeconds: result.retryAfterSeconds,
        remainingAttempts: result.remainingAttempts,
        errorCode: result.errorCode,
        errorMessage: result.errorMessage || 'Não foi possível redefinir a senha administrativa.',
      });
    }

    return res.status(200).json({
      success: true,
      message:
        'Senha administrativa redefinida com sucesso. Todas as sessões anteriores foram encerradas; faça login com sua nova senha.',
    });
  } catch (err: any) {
    console.error('[AdminPasswordReset] Erro ao confirmar redefinição:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      errorMessage: 'Erro interno ao concluir a redefinição de senha administrativa.',
    });
  }
});

/**
 * POST /api/admin/auth/revoke
 * Superadmin revoga todas as sessões ativas de um administrador específico
 */
adminRouter.post(
  '/auth/revoke',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    const { targetAdminId, justification } = req.body || {};
    const session = (req as any).adminSession as AdminSessionPayload;

    if (!targetAdminId) {
      return res.status(400).json({
        success: false,
        errorMessage: 'targetAdminId é obrigatório.',
      });
    }

    try {
      if (typeof operationsStorage.revokeAdminSessions !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento não suporta revogação.',
        });
      }

      const success = await operationsStorage.revokeAdminSessions(
        targetAdminId,
        session.adminId,
        justification || 'Revogação mandatória por superadministrador'
      );

      if (!success) {
        return res.status(404).json({
          success: false,
          errorMessage: 'Administrador não encontrado para revogação.',
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Todas as sessões do administrador foram revogadas.',
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: 'Erro ao revogar sessões.',
      });
    }
  }
);

// ============================================================================
// ENDPOINTS DE ONBOARDING E PRÉ-CADASTRO DE QUIOSQUES
// ============================================================================

const PRE_REGISTER_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hora
const PRE_REGISTER_MAX_PER_IP = 5;
const preRegisterIpStore = new Map<string, number[]>();

function checkPreRegisterRateLimit(ip: string): boolean {
  const now = Date.now();
  const timestamps = (preRegisterIpStore.get(ip) || []).filter(
    (t) => now - t < PRE_REGISTER_RATE_LIMIT_WINDOW_MS
  );
  if (timestamps.length >= PRE_REGISTER_MAX_PER_IP) {
    preRegisterIpStore.set(ip, timestamps);
    return true; // Rate limit excedido
  }
  timestamps.push(now);
  preRegisterIpStore.set(ip, timestamps);
  return false;
}

const handlePreRegisterRequest = async (req: Request, res: Response) => {
  try {
    const clientIp = getClientIp(req);
    const {
      origin = 'pre_cadastro',
      kioskName,
      legalName,
      documentType,
      documentNumber,
      beach,
      cep,
      street,
      number,
      neighborhood,
      complement,
      referencePoint,
      city,
      state,
      region = 'Nordeste',
      phone,
      whatsapp,
      email,
      managerName,
      requestedUmbrellas = 20,
      phoneVerificationProof,
      emailVerificationProof,
    } = req.body || {};

    // 1. Validação estrita de origem: somente administrador ativo e autenticado pode enviar origin = 'direto_admin'
    let verifiedOrigin: 'pre_cadastro' | 'direto_admin' = 'pre_cadastro';
    if (origin === 'direto_admin') {
      const adminToken = sessionService.extractBearerToken(req, 'x-admin-token');
      if (!adminToken) {
        return res.status(401).json({
          success: false,
          errorMessage: 'Acesso negado: autenticação de administrador obrigatória para solicitações com origem direto_admin.',
        });
      }

      const adminCheck = sessionService.verifyAdminToken(adminToken);
      if (!adminCheck.isValid || !adminCheck.payload) {
        return res.status(401).json({
          success: false,
          errorMessage: adminCheck.reason || 'Sessão administrativa inválida ou expirada.',
        });
      }

      if (typeof operationsStorage.getAdminById !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Mecanismo de armazenamento administrativo não disponível.',
        });
      }

      const admin = await operationsStorage.getAdminById(adminCheck.payload.adminId);
      if (!admin || !admin.active) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Conta administrativa desativada ou inexistente.',
        });
      }

      if (admin.tokenVersion !== adminCheck.payload.tokenVersion) {
        return res.status(401).json({
          success: false,
          errorMessage: 'Sessão administrativa revogada. Faça login novamente.',
        });
      }

      if (admin.role !== 'superadmin' && admin.role !== 'analista_cadastral') {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: permissão insuficiente para registrar solicitação interna de onboarding.',
        });
      }

      verifiedOrigin = 'direto_admin';
    } else {
      // Rate Limiting Persistente no SQLite para pré-cadastro público: Máximo de 5 solicitações por hora por IP (HTTP 429)
      if (typeof operationsStorage.checkPreRegisterRateLimit === 'function') {
        const isExceeded = await operationsStorage.checkPreRegisterRateLimit(clientIp);
        if (isExceeded) {
          return res.status(429).json({
            success: false,
            errorMessage: 'Limite de 5 solicitações de pré-cadastro por hora excedido para este IP. Tente novamente mais tarde.',
          });
        }
      } else if (checkPreRegisterRateLimit(clientIp)) {
        return res.status(429).json({
          success: false,
          errorMessage: 'Limite de 5 solicitações de pré-cadastro por hora excedido para este IP. Tente novamente mais tarde.',
        });
      }
    }

    // 2. Validação de campos obrigatórios
    if (!kioskName || !beach || !city || !state || !phone || !email || !managerName) {
      return res.status(400).json({
        success: false,
        errorMessage: 'Campos obrigatórios ausentes para solicitação de cadastro do quiosque.',
      });
    }

    // 3. Validação sintática de e-mail (RFC compliant)
    const cleanEmail = String(email).trim().toLowerCase();
    const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!EMAIL_REGEX.test(cleanEmail)) {
      return res.status(400).json({
        success: false,
        errorMessage: 'Formato de e-mail inválido. Informe um endereço de e-mail válido.',
      });
    }

    // 4. Validação de telefone brasileiro com DDD (10 ou 11 dígitos numéricos)
    const cleanPhoneDigits = String(phone).replace(/\D/g, '');
    if (cleanPhoneDigits.length < 10 || cleanPhoneDigits.length > 11) {
      return res.status(400).json({
        success: false,
        errorMessage: 'Telefone inválido. Informe um número de telefone brasileiro válido com DDD (10 ou 11 dígitos).',
      });
    }

    if (typeof operationsStorage.createOnboardingRequest !== 'function') {
      return res.status(500).json({
        success: false,
        errorMessage: 'Armazenamento de onboarding não disponível.',
      });
    }

    // 5. Validação criptográfica opcional de provas de contato no servidor (NUNCA confia em flags do navegador)
    const cleanWhatsappDigits = whatsapp ? String(whatsapp).replace(/\D/g, '') : '';
    const expectedPhoneHash = crypto.createHash('sha256').update(cleanPhoneDigits).digest('hex');
    const expectedWhatsappHash = cleanWhatsappDigits
      ? crypto.createHash('sha256').update(cleanWhatsappDigits).digest('hex')
      : '';
    const expectedEmailHash = crypto.createHash('sha256').update(cleanEmail).digest('hex');

    let isPhoneVerifiedByServer = false;
    if (phoneVerificationProof && typeof phoneVerificationProof === 'object') {
      const phoneProofCheck = serverVerificationService.validateServerToken(
        phoneVerificationProof,
        'quiosque_responsavel'
      );
      if (
        phoneProofCheck.isValid &&
        phoneProofCheck.payload &&
        phoneProofCheck.payload.contactType === 'phone' &&
        (phoneProofCheck.payload.contactHash === expectedPhoneHash ||
          (expectedWhatsappHash && phoneProofCheck.payload.contactHash === expectedWhatsappHash))
      ) {
        isPhoneVerifiedByServer = true;
      }
    }

    let isEmailVerifiedByServer = false;
    if (emailVerificationProof && typeof emailVerificationProof === 'object') {
      const emailProofCheck = serverVerificationService.validateServerToken(
        emailVerificationProof,
        'quiosque_responsavel'
      );
      if (
        emailProofCheck.isValid &&
        emailProofCheck.payload &&
        emailProofCheck.payload.contactType === 'email' &&
        emailProofCheck.payload.contactHash === expectedEmailHash
      ) {
        isEmailVerifiedByServer = true;
      }
    }

    // 6. Normalização de dados antes do salvamento
    const requestRecord = await operationsStorage.createOnboardingRequest({
      origin: verifiedOrigin,
      kioskName: String(kioskName).trim(),
      legalName: legalName ? String(legalName).trim() : undefined,
      documentType: (documentType === 'CNPJ' || documentType === 'CPF') ? documentType : undefined,
      documentNumber: documentNumber ? String(documentNumber).trim() : undefined,
      beach: String(beach).trim(),
      cep: cep ? String(cep).trim() : undefined,
      street: street ? String(street).trim() : undefined,
      number: number ? String(number).trim() : undefined,
      neighborhood: neighborhood ? String(neighborhood).trim() : undefined,
      complement: complement ? String(complement).trim() : undefined,
      referencePoint: referencePoint ? String(referencePoint).trim() : undefined,
      city: String(city).trim(),
      state: String(state).trim(),
      region: String(region).trim(),
      phone: String(phone).trim(),
      whatsapp: whatsapp ? String(whatsapp).trim() : undefined,
      email: cleanEmail,
      managerName: String(managerName).trim(),
      requestedUmbrellas: Number(requestedUmbrellas) || 20,
      phoneVerified: isPhoneVerifiedByServer,
      emailVerified: isEmailVerifiedByServer,
    });

    // 7. Resposta pública segura: NUNCA expõe o objeto interno do banco ou dados confidenciais
    return res.status(201).json({
      success: true,
      protocol: requestRecord.protocol,
      message: `Solicitação de pré-cadastro registrada com sucesso! Seu protocolo é ${requestRecord.protocol}.`,
    });
  } catch (err: any) {
    const safeMsg = sanitizeErrorMessage(err, 'Erro ao registrar solicitação de onboarding.');
    console.error('[Onboarding] Falha ao registrar solicitação:', safeMsg);
    return res.status(500).json({
      success: false,
      errorMessage: safeMsg,
    });
  }
};

/**
 * POST /api/admin/onboarding/request e /api/admin/onboarding/pre-register
 * Solicitação de pré-cadastro de quiosque (origem pré-cadastro público)
 */
adminRouter.post('/onboarding/request', handlePreRegisterRequest);
adminRouter.post('/onboarding/pre-register', handlePreRegisterRequest);

/**
 * GET /api/admin/onboarding/requests
 * Consulta solicitações de cadastro com filtros (exclusivo para administradores)
 */
adminRouter.get(
  '/onboarding/requests',
  requirePlatformAdminAuth,
  async (req: Request, res: Response) => {
    try {
      const status = req.query.status as OnboardingRequestStatus | undefined;
      if (typeof operationsStorage.getOnboardingRequests !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento de onboarding não disponível.',
        });
      }

      const requests = await operationsStorage.getOnboardingRequests(status ? { status } : undefined);
      return res.status(200).json({
        success: true,
        requests,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: 'Erro ao consultar solicitações de onboarding.',
      });
    }
  }
);

/**
 * GET /api/admin/onboarding/requests/:id
 * Consulta detalhada de uma solicitação de cadastro específica
 */
adminRouter.get(
  '/onboarding/requests/:id',
  requirePlatformAdminAuth,
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      if (typeof operationsStorage.getOnboardingRequestById !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento de onboarding não disponível.',
        });
      }

      const request = await operationsStorage.getOnboardingRequestById(id);
      if (!request) {
        return res.status(404).json({
          success: false,
          errorMessage: 'Solicitação de cadastro não encontrada.',
        });
      }

      return res.status(200).json({
        success: true,
        request,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: 'Erro ao consultar solicitação de onboarding.',
      });
    }
  }
);

/**
 * POST /api/admin/onboarding/requests/:id/notes
 * Registra observação interna da equipe administrativa na solicitação
 */
adminRouter.post(
  '/onboarding/requests/:id/notes',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'analista_cadastral'),
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { note } = req.body || {};
      const session = (req as any).adminSession as AdminSessionPayload;

      if (!note || !String(note).trim()) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Conteúdo da observação interna é obrigatório.',
        });
      }

      if (typeof operationsStorage.addOnboardingInternalNote !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento de notas internas não disponível.',
        });
      }

      const updated = await operationsStorage.addOnboardingInternalNote(id, session.adminId, String(note).trim());
      return res.status(200).json({
        success: true,
        request: updated,
        message: 'Observação interna registrada com sucesso.',
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao registrar observação interna.'),
      });
    }
  }
);

/**
 * POST /api/admin/onboarding/requests/:id/request-info
 * Solicita complementação de informações ou documentos (transição para pendente_documentos)
 */
adminRouter.post(
  '/onboarding/requests/:id/request-info',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'analista_cadastral'),
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { notes, requestedItems } = req.body || {};
      const session = (req as any).adminSession as AdminSessionPayload;

      if (!notes || !String(notes).trim()) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Orientações sobre as informações/documentos pendentes são obrigatórias.',
        });
      }

      if (typeof operationsStorage.requestOnboardingInfo !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento não suporta solicitação de complementação.',
        });
      }

      const updated = await operationsStorage.requestOnboardingInfo({
        requestId: id,
        reviewerAdminId: session.adminId,
        notes: String(notes).trim(),
        requestedItems: Array.isArray(requestedItems) ? requestedItems : undefined,
      });

      return res.status(200).json({
        success: true,
        request: updated,
        message: 'Solicitação de complementação de documentos enviada com sucesso.',
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao solicitar complementação de informações.'),
      });
    }
  }
);

/**
 * POST /api/admin/onboarding/requests/:id/reject
 * Reprova solicitação de cadastro com justificativa obrigatória (transição para reprovado)
 */
adminRouter.post(
  '/onboarding/requests/:id/reject',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'analista_cadastral'),
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { reason, notes } = req.body || {};
      const session = (req as any).adminSession as AdminSessionPayload;

      if (!reason || !String(reason).trim()) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Motivo/justificativa da reprovação é obrigatório.',
        });
      }

      if (typeof operationsStorage.rejectOnboardingRequest !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento não suporta reprovação.',
        });
      }

      const updated = await operationsStorage.rejectOnboardingRequest({
        requestId: id,
        reviewerAdminId: session.adminId,
        rejectionReason: String(reason).trim(),
        notes: notes ? String(notes).trim() : undefined,
      });

      return res.status(200).json({
        success: true,
        request: updated,
        message: 'Solicitação de cadastro reprovada.',
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao reprovar solicitação de cadastro.'),
      });
    }
  }
);

/**
 * POST /api/admin/onboarding/requests/:id/approve
 * Aprova solicitação e ativa o quiosque operacional de forma atômica no backend
 */
adminRouter.post(
  '/onboarding/requests/:id/approve',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'analista_cadastral'),
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { notes, managerPassword } = req.body || {};
      const session = (req as any).adminSession as AdminSessionPayload;

      if (typeof operationsStorage.approveOnboardingRequest !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento não suporta aprovação.',
        });
      }

      const result = await operationsStorage.approveOnboardingRequest({
        requestId: id,
        reviewerAdminId: session.adminId,
        notes: notes ? String(notes).trim() : undefined,
        managerPassword: managerPassword ? String(managerPassword).trim() : undefined,
      });

      return res.status(200).json({
        success: true,
        message: 'Quiosque aprovado e ativado com sucesso para operações na plataforma.',
        request: result.request,
        kiosk: result.kiosk,
        operatorCredentials: {
          username: result.managerOperator.username,
          role: result.managerOperator.role,
          name: result.managerOperator.name,
          generatedPassword: result.generatedPassword,
          initialManagerPin: result.initialManagerPin,
        },
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao aprovar e ativar quiosque.'),
      });
    }
  }
);

// ============================================================================
// GESTÃO OPERACIONAL E SUSPENSÃO DE QUIOSQUES
// ============================================================================

/**
 * GET /api/admin/kiosks
 * Lista todos os quiosques com seus respectivos status operacionais (ativo / suspenso)
 */
adminRouter.get(
  '/kiosks',
  requirePlatformAdminAuth,
  async (req: Request, res: Response) => {
    try {
      const kiosks = await operationsStorage.getKiosks();
      const safeKiosks = kiosks.map((k) => ({
        ...k,
        umbrellas: Array.isArray(k.umbrellas)
          ? k.umbrellas.map((u) => sanitizeUmbrellaForHttp(u, { includeDeviceId: false }))
          : [],
      }));
      return res.status(200).json({
        success: true,
        kiosks: safeKiosks,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: 'Erro ao consultar quiosques.',
      });
    }
  }
);

/**
 * POST /api/admin/kiosks/:kioskId/suspend
 * Suspende quiosque operacional (exclusivo para superadmin)
 */
adminRouter.post(
  '/kiosks/:kioskId/suspend',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const { kioskId } = req.params;
      const { reason } = req.body || {};
      const session = (req as any).adminSession as AdminSessionPayload;

      if (!reason || !String(reason).trim()) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Motivo da suspensão é obrigatório.',
        });
      }

      if (typeof operationsStorage.suspendKiosk !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento não suporta suspensão de quiosques.',
        });
      }

      const updatedKiosk = await operationsStorage.suspendKiosk({
        kioskId,
        adminId: session.adminId,
        reason: String(reason).trim(),
      });

      return res.status(200).json({
        success: true,
        message: 'Quiosque suspenso com sucesso. Novas operações, logins e listagem pública bloqueados.',
        kiosk: updatedKiosk,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao suspender quiosque.'),
      });
    }
  }
);

/**
 * POST /api/admin/kiosks/:kioskId/reactivate
 * Reativa quiosque operacional suspenso (exclusivo para superadmin)
 */
adminRouter.post(
  '/kiosks/:kioskId/reactivate',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const { kioskId } = req.params;
      const { justification } = req.body || {};
      const session = (req as any).adminSession as AdminSessionPayload;

      if (typeof operationsStorage.reactivateKiosk !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento não suporta reativação de quiosques.',
        });
      }

      const updatedKiosk = await operationsStorage.reactivateKiosk({
        kioskId,
        adminId: session.adminId,
        justification: justification ? String(justification).trim() : undefined,
      });

      return res.status(200).json({
        success: true,
        message: 'Quiosque reativado com sucesso.',
        kiosk: updatedKiosk,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao reativar quiosque.'),
      });
    }
  }
);

/**
 * DELETE /api/admin/kiosks/:kioskId
 * Exclusão lógica (soft delete) de quiosque operacional (exclusivo para superadmin)
 */
adminRouter.delete(
  '/kiosks/:kioskId',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const { kioskId } = req.params;
      const session = (req as any).adminSession as AdminSessionPayload;

      if (!kioskId) {
        return res.status(400).json({
          success: false,
          errorMessage: 'ID do quiosque é obrigatório.',
        });
      }

      if (kioskId === 'kiosk-1794397869822') {
        return res.status(403).json({
          success: false,
          errorMessage: 'O quiosque oficial operacional (TESTE 11/11) não pode ser excluído.',
        });
      }

      if (typeof operationsStorage.softDeleteKiosk !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento não suporta exclusão lógica de quiosques.',
        });
      }

      const success = await operationsStorage.softDeleteKiosk(kioskId);
      if (!success) {
        return res.status(404).json({
          success: false,
          errorMessage: 'Quiosque não encontrado ou já excluído.',
        });
      }

      if (typeof operationsStorage.recordAdminAuditLog === 'function') {
        await operationsStorage.recordAdminAuditLog({
          adminId: session.adminId,
          adminName: session.name || 'Superadmin',
          adminEmail: session.email || 'admin@praiapay.local',
          targetType: 'kiosk',
          targetId: kioskId,
          action: 'kiosk_soft_delete',
          justification: req.body?.reason || 'Exclusão lógica de quiosque indevido',
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Quiosque excluído logicamente com sucesso.',
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao realizar exclusão lógica do quiosque.'),
      });
    }
  }
);

/**
 * POST /api/admin/kiosks/:kioskId/recover-access
 * Recupera o acesso de qualquer quiosque cadastrado (ativo ou suspenso, não excluído),
 * revogando credenciais e sessões anteriores de proprietário e criando novo usuário/senha
 * com troca obrigatória de senha no primeiro login. Restrito a superadmin.
 */
adminRouter.post(
  '/kiosks/:kioskId/recover-access',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      const kioskId = String(req.params.kioskId || '').trim();
      if (!kioskId) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Identificador do quiosque inválido.',
        });
      }

      if (
        await enforceAdminRateLimit(
          res,
          `rl:admin_recover_kiosk:${session.adminId}`,
          10,
          300,
          'Muitas tentativas de recuperação de acesso em sequência. Aguarde alguns minutos e tente novamente.'
        )
      ) {
        return;
      }

      const rawJustification = typeof req.body?.justification === 'string' ? req.body.justification.trim() : '';
      if (rawJustification.length < 3) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Informe uma justificativa administrativa válida (mínimo 3 caracteres).',
        });
      }

      const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
      const rawPassword = typeof req.body?.password === 'string' ? req.body.password : '';
      const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';

      if (typeof operationsStorage.recoverKioskAccess !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento não suporta recuperação de acesso de quiosques.',
        });
      }

      const result = await operationsStorage.recoverKioskAccess({
        kioskId,
        adminId: session.adminId,
        username: rawUsername || undefined,
        password: rawPassword.length > 0 ? rawPassword : undefined,
        name: rawName || undefined,
        justification: rawJustification,
      });

      return res.status(200).json({
        success: true,
        kiosk: result.kiosk,
        operator: {
          id: result.operator.id,
          kioskId: result.operator.kioskId,
          username: result.operator.username,
          role: result.operator.role,
          name: result.operator.name,
          mustChangePassword: Boolean(result.operator.mustChangePassword),
        },
        ...(result.generatedPassword ? { generatedPassword: result.generatedPassword } : {}),
        revokedOwnerAccountsCount: result.revokedOwnerAccountsCount,
        revokedOwnerUsernames: result.revokedOwnerUsernames,
        message: 'Acesso do quiosque recuperado com sucesso. Credenciais anteriores de proprietário foram revogadas.',
      });
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('não encontrado')) {
        return res.status(404).json({
          success: false,
          errorMessage: sanitizeErrorMessage(err, 'Quiosque não encontrado.'),
        });
      }
      if (
        msg.includes('já está em uso') ||
        err?.code === '23505' ||
        msg.includes('UNIQUE constraint')
      ) {
        return res.status(409).json({
          success: false,
          errorMessage: 'O usuário informado já está em uso. Escolha outro usuário.',
        });
      }
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao recuperar acesso do quiosque.'),
      });
    }
  }
);

// ============================================================================
// AUDITORIA ADMINISTRATIVA
// ============================================================================

/**
 * GET /api/admin/audit-logs
 * Consulta histórico de logs administrativos (superadmin ou auditor_financeiro)
 */
adminRouter.get(
  '/audit-logs',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'auditor_financeiro'),
  async (req: Request, res: Response) => {
    try {
      const { adminId, targetType, targetId, limit } = req.query;
      if (typeof operationsStorage.getAdminAuditLogs !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Armazenamento de auditoria administrativa não disponível.',
        });
      }

      const logs = await operationsStorage.getAdminAuditLogs({
        adminId: typeof adminId === 'string' ? adminId : undefined,
        targetType: typeof targetType === 'string' ? targetType : undefined,
        targetId: typeof targetId === 'string' ? targetId : undefined,
        limit: limit ? Number(limit) : 50,
      });

      return res.status(200).json({
        success: true,
        logs,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: 'Erro ao consultar logs de auditoria administrativa.',
      });
    }
  }
);

// ============================================================================
// COBRANÇA QUINZENAL, INADIMPLÊNCIA E REGULARIZAÇÃO (ETAPA C)
// ============================================================================

const ADMIN_ALLOWED_CYCLE_STATUSES: readonly BillingCycleStatus[] = [
  'aberto',
  'emitido',
  'parcialmente_pago',
  'pago',
  'vencido',
  'inadimplente_suspenso',
  'sem_movimento',
  'cancelado',
];

const ADMIN_ALLOWED_PAYMENT_METHODS: readonly BillingPaymentMethod[] = [
  'pix',
  'boleto',
  'transferencia',
  'split_automatico',
  'ajuste_manual',
];

const ADMIN_ALLOWED_PAYMENT_STATUSES: readonly BillingPaymentStatus[] = ['confirmado', 'estornado'];
const ADMIN_ALLOWED_NOTICE_TYPES: readonly BillingNoticeType[] = ALL_BILLING_NOTICE_TYPES;
const ADMIN_ALLOWED_NOTICE_CHANNELS: readonly BillingNoticeChannel[] = ['in_app', 'email'];
const ADMIN_ALLOWED_NOTICE_DELIVERY_STATUSES: readonly BillingNoticeDeliveryStatus[] = [
  'pendente',
  'enviado',
  'falhou',
  'nao_configurado',
];

function isValidAdminIsoDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

async function triggerBillingNoticesNonBlocking(params: {
  kioskId?: string;
  asOfDate?: string;
  suspensionDays?: number;
  performedByAdminId?: string;
  performedByAdminName?: string;
  performedByAdminEmail?: string;
  ipAddress?: string | null;
}) {
  if (typeof operationsStorage.upsertBillingNoticeIdempotentAtomic !== 'function') {
    return null;
  }
  try {
    return await evaluateAndDispatchBillingNotices(operationsStorage, {
      kioskId: params.kioskId,
      asOfDate: params.asOfDate,
      suspensionDays: params.suspensionDays,
      channels: ['in_app', 'email'],
      triggerSource: 'admin_billing_action',
      performedByAdminId: params.performedByAdminId,
      performedByAdminName: params.performedByAdminName,
      performedByAdminEmail: params.performedByAdminEmail,
      ipAddress: params.ipAddress,
    });
  } catch {
    return null;
  }
}

/**
 * GET /api/admin/billing/delinquent-kiosks
 * Lista quiosques elegíveis à suspensão operacional seletiva (>= 15 dias corridos após vencimento).
 */
adminRouter.get(
  '/billing/delinquent-kiosks',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'auditor_financeiro'),
  async (req: Request, res: Response) => {
    try {
      const kioskId = typeof req.query?.kioskId === 'string' && req.query.kioskId.trim() ? req.query.kioskId.trim() : undefined;
      const asOfDate = typeof req.query?.asOfDate === 'string' && req.query.asOfDate.trim() ? req.query.asOfDate.trim() : undefined;

      if (asOfDate && !isValidAdminIsoDate(asOfDate)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Parâmetro asOfDate inválido. Utilize o formato YYYY-MM-DD.',
        });
      }

      const rawDays = req.query?.suspensionDays;
      const suspensionDays = rawDays !== undefined ? Number(rawDays) : undefined;
      if (suspensionDays !== undefined && (!Number.isFinite(suspensionDays) || suspensionDays < 1)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Parâmetro suspensionDays inválido. Deve ser um número inteiro positivo.',
        });
      }

      const delinquentKiosks = await findKiosksEligibleForSuspension(operationsStorage, {
        kioskId,
        asOfDate,
        suspensionDays: suspensionDays !== undefined ? Math.floor(suspensionDays) : undefined,
      });

      return res.status(200).json({
        success: true,
        count: delinquentKiosks.length,
        delinquentKiosks,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar quiosques elegíveis à suspensão por inadimplência.'),
      });
    }
  }
);

/**
 * POST /api/admin/billing/evaluate-delinquency
 * Executa avaliação e suspensão operacional seletiva por inadimplência (>= 15 dias após vencimento).
 * Exclusivo para superadmin.
 */
adminRouter.post(
  '/billing/evaluate-delinquency',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      const { kioskId, asOfDate, suspensionDays, justification, skipStatusRefresh } = req.body || {};

      if (asOfDate !== undefined && asOfDate !== null && !isValidAdminIsoDate(asOfDate)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo asOfDate inválido. Utilize o formato YYYY-MM-DD.',
        });
      }

      if (
        suspensionDays !== undefined &&
        (!Number.isFinite(Number(suspensionDays)) || Number(suspensionDays) < 1)
      ) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo suspensionDays inválido. Deve ser um número inteiro positivo.',
        });
      }

      const result = await evaluateAndSuspendDelinquentKiosks(operationsStorage, {
        kioskId: typeof kioskId === 'string' && kioskId.trim() ? kioskId.trim() : undefined,
        asOfDate: typeof asOfDate === 'string' && asOfDate.trim() ? asOfDate.trim() : undefined,
        suspensionDays: suspensionDays !== undefined ? Math.floor(Number(suspensionDays)) : undefined,
        performedByAdminId: session.adminId,
        performedByAdminName: session.name || 'Superadmin',
        performedByAdminEmail: session.email || 'admin@praiapay.local',
        justification: typeof justification === 'string' && justification.trim() ? justification.trim() : undefined,
        skipStatusRefresh: Boolean(skipStatusRefresh),
      });

      const noticeEvaluation = await triggerBillingNoticesNonBlocking({
        kioskId: typeof kioskId === 'string' && kioskId.trim() ? kioskId.trim() : undefined,
        asOfDate: result.asOfDate,
        suspensionDays: result.suspensionDays,
        performedByAdminId: session.adminId,
        performedByAdminName: session.name || 'Superadmin',
        performedByAdminEmail: session.email || 'admin@praiapay.local',
        ipAddress: getClientIp(req),
      });

      return res.status(200).json({
        success: true,
        ...result,
        noticeEvaluation,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao avaliar inadimplência de quiosques.'),
      });
    }
  }
);

/**
 * GET /api/admin/billing/monthly-eligible
 * Lista quiosques que completaram 90+ dias em cobrança quinzenal e são elegíveis
 * para avaliação explícita de transição para cobrança mensal (superadmin ou auditor_financeiro).
 */
adminRouter.get(
  '/billing/monthly-eligible',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'auditor_financeiro'),
  async (req: Request, res: Response) => {
    try {
      if (typeof operationsStorage.listMonthlyBillingEligibleKiosks !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Consulta de elegibilidade mensal não disponível no adaptador atual.',
        });
      }

      const kioskId =
        typeof req.query?.kioskId === 'string' && req.query.kioskId.trim()
          ? req.query.kioskId.trim()
          : undefined;
      const includeReviewed =
        typeof req.query?.includeReviewed === 'string'
          ? req.query.includeReviewed.trim().toLowerCase() !== 'false'
          : true;

      let asOfMs: number | undefined;
      if (req.query?.asOfMs !== undefined && String(req.query.asOfMs).trim() !== '') {
        const parsed = Number(req.query.asOfMs);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return res.status(400).json({
            success: false,
            errorMessage: 'Parâmetro asOfMs inválido. Deve ser um timestamp positivo em milissegundos.',
          });
        }
        asOfMs = Math.floor(parsed);
      }

      const eligibleKiosks = await operationsStorage.listMonthlyBillingEligibleKiosks({
        kioskId,
        includeReviewed,
        asOfMs,
      });

      return res.status(200).json({
        success: true,
        count: eligibleKiosks.length,
        eligibleKiosks,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(
          err,
          'Erro ao consultar quiosques elegíveis para cobrança mensal.'
        ),
      });
    }
  }
);

/**
 * POST /api/admin/kiosks/:kioskId/billing/monthly-eligibility
 * Registra decisão explícita do superadmin após 90 dias ('approve_monthly' ou 'keep_biweekly'),
 * mantendo integralmente ciclos anteriores, pagamentos e histórico sem sobreposição.
 */
adminRouter.post(
  '/kiosks/:kioskId/billing/monthly-eligibility',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      if (typeof operationsStorage.reviewKioskMonthlyBillingEligibilityAtomic !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Revisão de elegibilidade mensal não disponível no adaptador atual.',
        });
      }

      const cleanKioskId = (req.params.kioskId || '').trim();
      if (!cleanKioskId) {
        return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
      }

      const session = (req as any).adminSession as AdminSessionPayload;
      const { decision, justification, asOfMs } = req.body || {};

      if (decision !== 'approve_monthly' && decision !== 'keep_biweekly') {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo decision inválido. Utilize "approve_monthly" ou "keep_biweekly".',
        });
      }

      if (asOfMs !== undefined && asOfMs !== null && (!Number.isFinite(Number(asOfMs)) || Number(asOfMs) <= 0)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo asOfMs inválido.',
        });
      }

      const outcome = await operationsStorage.reviewKioskMonthlyBillingEligibilityAtomic({
        kioskId: cleanKioskId,
        decision: decision as MonthlyEligibilityDecision,
        performedByAdminId: session.adminId,
        performedByAdminName: session.name || 'Superadmin',
        performedByAdminEmail: session.email || 'admin@praiapay.local',
        justification: typeof justification === 'string' && justification.trim() ? justification.trim() : undefined,
        ipAddress: getClientIp(req),
        asOfMs: asOfMs !== undefined && asOfMs !== null ? Math.floor(Number(asOfMs)) : undefined,
      });

      return res.status(200).json({
        success: true,
        ...outcome,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao revisar elegibilidade para cobrança mensal.');
      if (msg.includes('não encontrado')) {
        return res.status(404).json({ success: false, errorMessage: msg });
      }
      if (msg.includes('90 dias')) {
        return res.status(409).json({ success: false, errorMessage: msg });
      }
      return res.status(400).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * POST /api/admin/billing/generate-cycles
 * Executa geração/catch-up segura e idempotente de ciclos quinzenais e mensais (exclusivo superadmin).
 */
adminRouter.post(
  '/billing/generate-cycles',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      const { kioskId, cycleKey, asOfDate, lookbackMonths, refreshExistingStatuses, justification } =
        req.body || {};

      const cleanKioskId = typeof kioskId === 'string' && kioskId.trim() ? kioskId.trim() : undefined;
      const cleanCycleKey = typeof cycleKey === 'string' && cycleKey.trim() ? cycleKey.trim() : undefined;
      const cleanAsOfDate =
        typeof asOfDate === 'string' && asOfDate.trim() ? asOfDate.trim() : undefined;

      if (cleanAsOfDate && !isValidAdminIsoDate(cleanAsOfDate)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo asOfDate inválido. Utilize o formato YYYY-MM-DD.',
        });
      }

      if (cleanCycleKey && !isCycleKeyBiweekly(cleanCycleKey) && !isCycleKeyMonthly(cleanCycleKey)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo cycleKey inválido. Utilize YYYY-MM-Q1, YYYY-MM-Q2 ou YYYY-MM.',
        });
      }

      let safeLookback = 3;
      if (lookbackMonths !== undefined && lookbackMonths !== null) {
        const parsedLookback = Number(lookbackMonths);
        if (!Number.isFinite(parsedLookback) || parsedLookback < 0 || parsedLookback > 12) {
          return res.status(400).json({
            success: false,
            errorMessage: 'Campo lookbackMonths inválido. Utilize um inteiro entre 0 e 12.',
          });
        }
        safeLookback = Math.floor(parsedLookback);
      }

      if (cleanKioskId) {
        const kiosk = await operationsStorage.getKiosk(cleanKioskId);
        if (!kiosk) {
          return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
        }
      }

      const effectiveAsOfDate = cleanAsOfDate || getBrazilDateStr();

      if (cleanCycleKey && cleanKioskId) {
        const singleOutcome = await generateBillingCycleForKiosk(operationsStorage, {
          kioskId: cleanKioskId,
          cycleKey: cleanCycleKey,
          asOfDate: effectiveAsOfDate,
        });

        if (typeof operationsStorage.recordAdminAuditLog === 'function') {
          await operationsStorage.recordAdminAuditLog({
            adminId: session.adminId,
            adminName: session.name || 'Superadmin',
            adminEmail: session.email || 'admin@praiapay.local',
            targetType: 'kiosk',
            targetId: cleanKioskId,
            action: 'billing_cycles_generated_manual',
            previousState: null,
            newState: {
              cycleKey: singleOutcome.cycle.cycleKey,
              billingFrequency: singleOutcome.cycle.billingFrequency,
              created: singleOutcome.created,
              updated: singleOutcome.updated,
              asOfDate: effectiveAsOfDate,
            },
            justification:
              typeof justification === 'string' && justification.trim()
                ? justification.trim()
                : `Geração manual do ciclo ${singleOutcome.cycle.cycleKey} (${singleOutcome.cycle.billingFrequency}).`,
            ipAddress: getClientIp(req),
          });
        }

        const noticeEvaluation = await triggerBillingNoticesNonBlocking({
          kioskId: cleanKioskId,
          asOfDate: effectiveAsOfDate,
          performedByAdminId: session.adminId,
          performedByAdminName: session.name || 'Superadmin',
          performedByAdminEmail: session.email || 'admin@praiapay.local',
          ipAddress: getClientIp(req),
        });

        return res.status(200).json({
          success: true,
          mode: 'single_cycle',
          asOfDate: effectiveAsOfDate,
          processedKiosks: 1,
          processedWindows: 1,
          createdCount: singleOutcome.created ? 1 : 0,
          updatedCount: singleOutcome.updated ? 1 : 0,
          unchangedCount: !singleOutcome.created && !singleOutcome.updated ? 1 : 0,
          skippedOverlapCount: 0,
          cycle: singleOutcome.cycle,
          noticeEvaluation,
        });
      }

      if (cleanCycleKey && !cleanKioskId) {
        const targetFrequency = isCycleKeyMonthly(cleanCycleKey) ? 'mensal' : 'quinzenal';
        const allKioskIds = operationsStorage.listKioskIdsForBilling
          ? await operationsStorage.listKioskIdsForBilling()
          : (await operationsStorage.getKiosks()).map((k) => k.id);

        let processedKiosks = 0;
        let createdCount = 0;
        let updatedCount = 0;
        let unchangedCount = 0;
        let skippedOverlapCount = 0;
        const cycles = [];

        for (const kId of allKioskIds) {
          const meta = operationsStorage.getKioskBillingMetadata
            ? await operationsStorage.getKioskBillingMetadata(kId)
            : null;
          if (!meta || meta.deletedAt !== null || meta.billingFrequency !== targetFrequency) {
            continue;
          }
          processedKiosks += 1;
          try {
            const outcome = await generateBillingCycleForKiosk(operationsStorage, {
              kioskId: kId,
              cycleKey: cleanCycleKey,
              asOfDate: effectiveAsOfDate,
            });
            if (outcome.created) createdCount += 1;
            else if (outcome.updated) updatedCount += 1;
            else unchangedCount += 1;
            cycles.push(outcome.cycle);
          } catch (err: any) {
            if (String(err?.message || '').includes('Conflito de período de cobrança')) {
              skippedOverlapCount += 1;
              continue;
            }
            throw err;
          }
        }

        const statusRefreshOutcome =
          refreshExistingStatuses !== false
            ? await operationsStorage.recalculateBillingCycleStatusesAtomic({
                asOfDate: effectiveAsOfDate,
                syncKioskBillingStatus: true,
              })
            : null;

        if (typeof operationsStorage.recordAdminAuditLog === 'function') {
          await operationsStorage.recordAdminAuditLog({
            adminId: session.adminId,
            adminName: session.name || 'Superadmin',
            adminEmail: session.email || 'admin@praiapay.local',
            targetType: 'billing_cycle',
            targetId: cleanCycleKey,
            action: 'billing_cycles_generated_manual',
            previousState: null,
            newState: {
              cycleKey: cleanCycleKey,
              targetFrequency,
              processedKiosks,
              createdCount,
              updatedCount,
              unchangedCount,
              skippedOverlapCount,
              asOfDate: effectiveAsOfDate,
            },
            justification:
              typeof justification === 'string' && justification.trim()
                ? justification.trim()
                : `Geração manual em lote para o ciclo ${cleanCycleKey} (${targetFrequency}).`,
            ipAddress: getClientIp(req),
          });
        }

        const noticeEvaluation = await triggerBillingNoticesNonBlocking({
          asOfDate: effectiveAsOfDate,
          performedByAdminId: session.adminId,
          performedByAdminName: session.name || 'Superadmin',
          performedByAdminEmail: session.email || 'admin@praiapay.local',
          ipAddress: getClientIp(req),
        });

        return res.status(200).json({
          success: true,
          mode: 'cycle_key_batch',
          asOfDate: effectiveAsOfDate,
          cycleKey: cleanCycleKey,
          processedKiosks,
          processedWindows: processedKiosks,
          createdCount,
          updatedCount,
          unchangedCount,
          skippedOverlapCount,
          statusRefreshOutcome,
          cyclesCount: cycles.length,
          noticeEvaluation,
        });
      }

      const batchOutcome = await runBillingCyclesCatchupAndRefresh(operationsStorage, {
        kioskIds: cleanKioskId ? [cleanKioskId] : undefined,
        asOfDate: effectiveAsOfDate,
        lookbackMonths: safeLookback,
        refreshExistingStatuses: refreshExistingStatuses !== false,
      });

      if (typeof operationsStorage.recordAdminAuditLog === 'function') {
        await operationsStorage.recordAdminAuditLog({
          adminId: session.adminId,
          adminName: session.name || 'Superadmin',
          adminEmail: session.email || 'admin@praiapay.local',
          targetType: cleanKioskId ? 'kiosk' : 'billing_cycle',
          targetId: cleanKioskId || `batch_${effectiveAsOfDate}`,
          action: 'billing_cycles_generated_manual',
          previousState: null,
          newState: {
            lockAcquired: batchOutcome.lockAcquired,
            asOfDate: batchOutcome.asOfDate,
            processedKiosks: batchOutcome.processedKiosks,
            processedWindows: batchOutcome.processedWindows,
            createdCount: batchOutcome.createdCount,
            updatedCount: batchOutcome.updatedCount,
            unchangedCount: batchOutcome.unchangedCount,
            skippedOverlapCount: batchOutcome.skippedOverlapCount,
          },
          justification:
            typeof justification === 'string' && justification.trim()
              ? justification.trim()
              : `Execução manual de geração e atualização de ciclos até ${batchOutcome.asOfDate}.`,
          ipAddress: getClientIp(req),
        });
      }

      const noticeEvaluation = batchOutcome.lockAcquired
        ? await triggerBillingNoticesNonBlocking({
            kioskId: cleanKioskId,
            asOfDate: batchOutcome.asOfDate,
            performedByAdminId: session.adminId,
            performedByAdminName: session.name || 'Superadmin',
            performedByAdminEmail: session.email || 'admin@praiapay.local',
            ipAddress: getClientIp(req),
          })
        : null;

      return res.status(200).json({
        success: true,
        mode: 'catchup_batch',
        lockAcquired: batchOutcome.lockAcquired,
        asOfDate: batchOutcome.asOfDate,
        processedKiosks: batchOutcome.processedKiosks,
        processedWindows: batchOutcome.processedWindows,
        createdCount: batchOutcome.createdCount,
        updatedCount: batchOutcome.updatedCount,
        unchangedCount: batchOutcome.unchangedCount,
        skippedOverlapCount: batchOutcome.skippedOverlapCount,
        statusRefreshOutcome: batchOutcome.statusRefreshOutcome,
        noticeEvaluation,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao gerar ciclos de cobrança.');
      if (msg.includes('Conflito de período de cobrança')) {
        return res.status(409).json({ success: false, errorMessage: msg });
      }
      return res.status(400).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * GET /api/admin/kiosks/:kioskId/billing/cycles
 * Lista demonstrativos de cobrança de um quiosque para auditoria administrativa.
 */
adminRouter.get(
  '/kiosks/:kioskId/billing/cycles',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'auditor_financeiro'),
  async (req: Request, res: Response) => {
    try {
      const cleanKioskId = (req.params.kioskId || '').trim();
      const kiosk = await operationsStorage.getKiosk(cleanKioskId);
      if (!kiosk) {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }

      const rawStatus = typeof req.query?.status === 'string' && req.query.status.trim() ? req.query.status.trim() : undefined;
      if (rawStatus && !ADMIN_ALLOWED_CYCLE_STATUSES.includes(rawStatus as BillingCycleStatus)) {
        return res.status(400).json({ success: false, errorMessage: 'Filtro de status inválido.' });
      }

      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 100;
      const safeLimit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(300, Math.floor(limitParam)) : 100;

      const cycles = await operationsStorage.getBillingCycles({
        kioskId: cleanKioskId,
        status: rawStatus as BillingCycleStatus | undefined,
        limit: safeLimit,
      });

      return res.status(200).json({
        success: true,
        kioskId: cleanKioskId,
        kioskStatus: kiosk.status || 'ativo',
        billingStatus: kiosk.billingStatus || 'regular',
        suspensionReason: kiosk.suspensionReason || null,
        cycles,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar demonstrativos do quiosque.'),
      });
    }
  }
);

/**
 * GET /api/admin/kiosks/:kioskId/billing/payments
 * Lista pagamentos de comissão registrados para um quiosque.
 */
adminRouter.get(
  '/kiosks/:kioskId/billing/payments',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'auditor_financeiro'),
  async (req: Request, res: Response) => {
    try {
      const cleanKioskId = (req.params.kioskId || '').trim();
      const kiosk = await operationsStorage.getKiosk(cleanKioskId);
      if (!kiosk) {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }

      const cycleId = typeof req.query?.cycleId === 'string' && req.query.cycleId.trim() ? req.query.cycleId.trim() : undefined;
      const rawStatus = typeof req.query?.status === 'string' && req.query.status.trim() ? req.query.status.trim() : undefined;
      if (rawStatus && !ADMIN_ALLOWED_PAYMENT_STATUSES.includes(rawStatus as BillingPaymentStatus)) {
        return res.status(400).json({ success: false, errorMessage: 'Filtro de status de pagamento inválido.' });
      }

      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 200;
      const safeLimit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(500, Math.floor(limitParam)) : 200;

      const payments = await operationsStorage.getBillingPayments({
        kioskId: cleanKioskId,
        cycleId,
        status: rawStatus as BillingPaymentStatus | undefined,
        limit: safeLimit,
      });

      return res.status(200).json({
        success: true,
        kioskId: cleanKioskId,
        payments,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar pagamentos de cobrança do quiosque.'),
      });
    }
  }
);

/**
 * POST /api/admin/kiosks/:kioskId/billing/payments
 * Registra pagamento (parcial ou integral) de um demonstrativo e executa reativação automática
 * do quiosque quando todos os débitos vencidos há >= 15 dias forem regularizados.
 */
adminRouter.post(
  '/kiosks/:kioskId/billing/payments',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const cleanKioskId = (req.params.kioskId || '').trim();
      const session = (req as any).adminSession as AdminSessionPayload;
      const {
        cycleId,
        idempotencyKey,
        amount,
        paymentMethod,
        paymentReference,
        paidAt,
        notes,
        asOfDate,
        suspensionDays,
      } = req.body || {};

      if (!cycleId || typeof cycleId !== 'string' || !cycleId.trim()) {
        return res.status(400).json({ success: false, errorMessage: 'cycleId é obrigatório.' });
      }

      if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
        return res.status(400).json({ success: false, errorMessage: 'idempotencyKey é obrigatório.' });
      }

      const numericAmount = Number(amount);
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Valor do pagamento deve ser um número positivo.',
        });
      }

      if (
        paymentMethod !== undefined &&
        (typeof paymentMethod !== 'string' ||
          !ADMIN_ALLOWED_PAYMENT_METHODS.includes(paymentMethod.trim() as BillingPaymentMethod))
      ) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Método de pagamento inválido.',
        });
      }

      if (asOfDate !== undefined && asOfDate !== null && !isValidAdminIsoDate(asOfDate)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo asOfDate inválido. Utilize o formato YYYY-MM-DD.',
        });
      }

      if (paidAt !== undefined && paidAt !== null && (!Number.isFinite(Number(paidAt)) || Number(paidAt) <= 0)) {
        return res.status(400).json({ success: false, errorMessage: 'Campo paidAt inválido.' });
      }

      const outcome = await recordBillingPaymentAndRegularize(operationsStorage, {
        kioskId: cleanKioskId,
        cycleId: cycleId.trim(),
        idempotencyKey: idempotencyKey.trim(),
        amount: numericAmount,
        paymentMethod: typeof paymentMethod === 'string' ? (paymentMethod.trim() as BillingPaymentMethod) : 'pix',
        paymentReference: typeof paymentReference === 'string' ? paymentReference.trim() : null,
        paidAt: paidAt !== undefined && paidAt !== null ? Math.floor(Number(paidAt)) : undefined,
        recordedByAdminId: session.adminId,
        recordedByAdminName: session.name || 'Superadmin',
        recordedByAdminEmail: session.email || 'admin@praiapay.local',
        ipAddress: getClientIp(req),
        notes: typeof notes === 'string' ? notes.trim() : null,
        asOfDate: typeof asOfDate === 'string' && asOfDate.trim() ? asOfDate.trim() : undefined,
        suspensionDays: suspensionDays !== undefined ? Math.floor(Number(suspensionDays)) : undefined,
      });

      if (!outcome.isDuplicate) {
        await triggerBillingNoticesNonBlocking({
          kioskId: cleanKioskId,
          asOfDate: typeof asOfDate === 'string' && asOfDate.trim() ? asOfDate.trim() : undefined,
          suspensionDays:
            suspensionDays !== undefined ? Math.floor(Number(suspensionDays)) : undefined,
          performedByAdminId: session.adminId,
          performedByAdminName: session.name || 'Superadmin',
          performedByAdminEmail: session.email || 'admin@praiapay.local',
          ipAddress: getClientIp(req),
        });
      }

      return res.status(outcome.isDuplicate ? 200 : 201).json({
        success: true,
        ...outcome,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao registrar pagamento do demonstrativo.');
      if (msg.includes('não encontrado')) {
        return res.status(404).json({ success: false, errorMessage: msg });
      }
      if (
        msg.includes('excede') ||
        msg.includes('cancelado') ||
        msg.includes('integralmente pago') ||
        msg.includes('não pertence')
      ) {
        return res.status(409).json({ success: false, errorMessage: msg });
      }
      return res.status(400).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * POST /api/admin/kiosks/:kioskId/billing/evaluate-reactivation
 * Reavalia a adimplência de um quiosque e executa reativação automática caso todos os débitos
 * vencidos há >= 15 dias estejam regularizados (sem necessidade de intervenção manual).
 */
adminRouter.post(
  '/kiosks/:kioskId/billing/evaluate-reactivation',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const cleanKioskId = (req.params.kioskId || '').trim();
      const session = (req as any).adminSession as AdminSessionPayload;
      const { asOfDate, suspensionDays, justification } = req.body || {};

      if (asOfDate !== undefined && asOfDate !== null && !isValidAdminIsoDate(asOfDate)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo asOfDate inválido. Utilize o formato YYYY-MM-DD.',
        });
      }

      const outcome = await evaluateAndReactivateKioskIfRegularized(operationsStorage, {
        kioskId: cleanKioskId,
        asOfDate: typeof asOfDate === 'string' && asOfDate.trim() ? asOfDate.trim() : undefined,
        suspensionDays: suspensionDays !== undefined ? Math.floor(Number(suspensionDays)) : undefined,
        performedByAdminId: session.adminId,
        performedByAdminName: session.name || 'Superadmin',
        performedByAdminEmail: session.email || 'admin@praiapay.local',
        justification: typeof justification === 'string' && justification.trim() ? justification.trim() : undefined,
      });

      await triggerBillingNoticesNonBlocking({
        kioskId: cleanKioskId,
        asOfDate: typeof asOfDate === 'string' && asOfDate.trim() ? asOfDate.trim() : undefined,
        suspensionDays:
          suspensionDays !== undefined ? Math.floor(Number(suspensionDays)) : undefined,
        performedByAdminId: session.adminId,
        performedByAdminName: session.name || 'Superadmin',
        performedByAdminEmail: session.email || 'admin@praiapay.local',
        ipAddress: getClientIp(req),
      });

      return res.status(200).json({
        success: true,
        ...outcome,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao avaliar reativação automática do quiosque.');
      if (msg.includes('não encontrado')) {
        return res.status(404).json({ success: false, errorMessage: msg });
      }
      return res.status(400).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * GET /api/admin/kiosks/:kioskId/billing/export
 * Exporta extrato financeiro consolidado de um quiosque em JSON ou CSV (superadmin ou auditor_financeiro).
 */
adminRouter.get(
  '/kiosks/:kioskId/billing/export',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'auditor_financeiro'),
  async (req: Request, res: Response) => {
    try {
      const cleanKioskId = (req.params.kioskId || '').trim();
      const rawFormat = typeof req.query?.format === 'string' ? req.query.format.trim().toLowerCase() : 'json';
      if (!['json', 'csv'].includes(rawFormat)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Formato de exportação inválido. Utilize "json" ou "csv".',
        });
      }

      const startDate = typeof req.query?.startDate === 'string' && req.query.startDate.trim() ? req.query.startDate.trim() : undefined;
      const endDate = typeof req.query?.endDate === 'string' && req.query.endDate.trim() ? req.query.endDate.trim() : undefined;
      if ((startDate && !isValidAdminIsoDate(startDate)) || (endDate && !isValidAdminIsoDate(endDate))) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Formato de data inválido. Utilize YYYY-MM-DD.',
        });
      }

      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 500;
      const safeLimit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(1000, Math.floor(limitParam)) : 500;

      const exported = await buildKioskFinancialExport(operationsStorage, {
        kioskId: cleanKioskId,
        format: rawFormat as 'json' | 'csv',
        startDate,
        endDate,
        limit: safeLimit,
      });

      if (exported.format === 'csv') {
        res.setHeader('Content-Type', exported.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
        return res.status(200).send(exported.csvContent || '');
      }

      return res.status(200).json({
        success: true,
        filename: exported.filename,
        ...exported.overview,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao exportar dados financeiros do quiosque.');
      if (msg.includes('não encontrado')) {
        return res.status(404).json({ success: false, errorMessage: msg });
      }
      return res.status(500).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * GET /api/admin/kiosks/:kioskId/billing/notices
 * Consulta histórico de avisos de cobrança e inadimplência de um quiosque (superadmin ou auditor_financeiro).
 */
adminRouter.get(
  '/kiosks/:kioskId/billing/notices',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin', 'auditor_financeiro'),
  async (req: Request, res: Response) => {
    try {
      if (typeof operationsStorage.listKioskBillingNotices !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Consulta de avisos de cobrança não disponível no adaptador atual.',
        });
      }

      const cleanKioskId = (req.params.kioskId || '').trim();
      const kiosk = await operationsStorage.getKiosk(cleanKioskId);
      if (!kiosk) {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }

      const cycleId =
        typeof req.query?.cycleId === 'string' && req.query.cycleId.trim()
          ? req.query.cycleId.trim()
          : undefined;
      const noticeType =
        typeof req.query?.noticeType === 'string' && req.query.noticeType.trim()
          ? req.query.noticeType.trim()
          : undefined;
      const channel =
        typeof req.query?.channel === 'string' && req.query.channel.trim()
          ? req.query.channel.trim()
          : undefined;
      const deliveryStatus =
        typeof req.query?.deliveryStatus === 'string' && req.query.deliveryStatus.trim()
          ? req.query.deliveryStatus.trim()
          : undefined;

      if (noticeType && !ADMIN_ALLOWED_NOTICE_TYPES.includes(noticeType as BillingNoticeType)) {
        return res.status(400).json({ success: false, errorMessage: 'Filtro noticeType inválido.' });
      }
      if (channel && !ADMIN_ALLOWED_NOTICE_CHANNELS.includes(channel as BillingNoticeChannel)) {
        return res.status(400).json({ success: false, errorMessage: 'Filtro channel inválido.' });
      }
      if (
        deliveryStatus &&
        !ADMIN_ALLOWED_NOTICE_DELIVERY_STATUSES.includes(
          deliveryStatus as BillingNoticeDeliveryStatus
        )
      ) {
        return res
          .status(400)
          .json({ success: false, errorMessage: 'Filtro deliveryStatus inválido.' });
      }

      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 100;
      const safeLimit =
        Number.isFinite(limitParam) && limitParam > 0
          ? Math.min(500, Math.floor(limitParam))
          : 100;

      const notices = await operationsStorage.listKioskBillingNotices({
        kioskId: cleanKioskId,
        cycleId,
        noticeType: noticeType as BillingNoticeType | undefined,
        channel: channel as BillingNoticeChannel | undefined,
        deliveryStatus: deliveryStatus as BillingNoticeDeliveryStatus | undefined,
        limit: safeLimit,
      });

      return res.status(200).json({
        success: true,
        kioskId: cleanKioskId,
        externalEmailEnabled: adminEmailService.isBillingExternalDeliveryEnabled(),
        notices,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(
          err,
          'Erro ao consultar avisos de cobrança do quiosque.'
        ),
      });
    }
  }
);

/**
 * POST /api/admin/billing/evaluate-notices
 * Avalia e gera/reenvia avisos de cobrança de forma idempotente (exclusivo superadmin).
 */
adminRouter.post(
  '/billing/evaluate-notices',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      const {
        kioskId,
        cycleId,
        asOfDate,
        channels,
        retryFailed,
        retryUnconfigured,
        suspensionDays,
      } = req.body || {};

      const cleanKioskId =
        typeof kioskId === 'string' && kioskId.trim() ? kioskId.trim() : undefined;
      const cleanCycleId =
        typeof cycleId === 'string' && cycleId.trim() ? cycleId.trim() : undefined;
      const cleanAsOfDate =
        typeof asOfDate === 'string' && asOfDate.trim() ? asOfDate.trim() : undefined;

      if (cleanAsOfDate && !isValidAdminIsoDate(cleanAsOfDate)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo asOfDate inválido. Utilize o formato YYYY-MM-DD.',
        });
      }

      if (
        suspensionDays !== undefined &&
        (!Number.isFinite(Number(suspensionDays)) || Number(suspensionDays) < 1)
      ) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Campo suspensionDays inválido. Deve ser um número inteiro positivo.',
        });
      }

      let validChannels: BillingNoticeChannel[] | undefined;
      if (channels !== undefined) {
        if (!Array.isArray(channels) || channels.length === 0) {
          return res.status(400).json({
            success: false,
            errorMessage: 'Campo channels inválido. Utilize ["in_app", "email"].',
          });
        }
        const normalized: BillingNoticeChannel[] = [];
        for (const ch of channels) {
          if (
            typeof ch !== 'string' ||
            !ADMIN_ALLOWED_NOTICE_CHANNELS.includes(ch.trim() as BillingNoticeChannel)
          ) {
            return res.status(400).json({
              success: false,
              errorMessage: 'Canal de aviso inválido. Utilize "in_app" ou "email".',
            });
          }
          const typed = ch.trim() as BillingNoticeChannel;
          if (!normalized.includes(typed)) normalized.push(typed);
        }
        validChannels = normalized;
      }

      if (cleanKioskId) {
        const kiosk = await operationsStorage.getKiosk(cleanKioskId);
        if (!kiosk) {
          return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
        }
      }

      const result = await evaluateAndDispatchBillingNotices(operationsStorage, {
        kioskId: cleanKioskId,
        cycleId: cleanCycleId,
        asOfDate: cleanAsOfDate,
        channels: validChannels,
        retryFailed: Boolean(retryFailed),
        retryUnconfigured: Boolean(retryUnconfigured),
        suspensionDays:
          suspensionDays !== undefined ? Math.floor(Number(suspensionDays)) : undefined,
        performedByAdminId: session.adminId,
        performedByAdminName: session.name || 'Superadmin',
        performedByAdminEmail: session.email || 'admin@praiapay.local',
        triggerSource: 'admin_manual',
        ipAddress: getClientIp(req),
      });

      return res.status(200).json({
        success: true,
        ...result,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao avaliar e gerar avisos de cobrança.'),
      });
    }
  }
);

// ============================================================================
// 9. GESTÃO GLOBAL DE BLOQUEIO E SUSPENSÃO DE CLIENTES (EXCLUSIVO SUPERADMIN)
// ============================================================================

const VALID_CUSTOMER_RESTRICTION_ACTIONS = new Set<CustomerRestrictionAction>([
  'bloquear',
  'suspender',
  'desbloquear',
  'reativar',
]);

const VALID_CUSTOMER_RESTRICTION_STATUSES = new Set<CustomerRestrictionStatus | 'todos'>([
  'todos',
  'ativo',
  'bloqueado',
  'suspenso',
]);

/**
 * GET /api/admin/customers/search?q=<cpf-ou-telefone>
 * Pesquisa clientes por CPF ou telefone (normalizando formatação).
 * Retorna apenas dados mascarados conforme LGPD. Exclusivo para superadmin.
 */
adminRouter.get(
  '/customers/search',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      if (
        await enforceAdminRateLimit(
          res,
          `rl:admin_customer_search:${session.adminId}`,
          60,
          60,
          'Muitas consultas de clientes em sequência. Aguarde alguns segundos e tente novamente.'
        )
      ) {
        return;
      }

      const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const digitsOnly = rawQuery.replace(/\D/g, '');
      if (digitsOnly.length < 10) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Informe um CPF (11 dígitos) ou telefone (10 ou 11 dígitos) válido para pesquisar.',
        });
      }
      if (digitsOnly.length === 11 && !isValidPhoneDigits(rawQuery) && !isValidCpfDigits(rawQuery)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Informe um CPF ou telefone válido para pesquisar.',
        });
      }

      if (typeof operationsStorage.searchCustomersForAdmin !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Pesquisa global de clientes não disponível no storage atual.',
        });
      }

      const customers = await operationsStorage.searchCustomersForAdmin(rawQuery);
      return res.status(200).json({
        success: true,
        count: customers.length,
        customers,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao pesquisar clientes.'),
      });
    }
  }
);

/**
 * GET /api/admin/customers/restrictions
 * Lista restrições globais de clientes (ativas ou encerradas).
 * Exclusivo para superadmin.
 */
adminRouter.get(
  '/customers/restrictions',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : 'todos';
      if (!VALID_CUSTOMER_RESTRICTION_STATUSES.has(rawStatus as CustomerRestrictionStatus | 'todos')) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Filtro de status inválido. Use: todos, ativo, bloqueado ou suspenso.',
        });
      }

      const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : undefined;
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 100;
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 200) : 100;

      if (typeof operationsStorage.listCustomerRestrictions !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Listagem de restrições de clientes não disponível no storage atual.',
        });
      }

      const restrictions = await operationsStorage.listCustomerRestrictions({
        status: rawStatus as CustomerRestrictionStatus | 'todos',
        query: rawQuery,
        limit,
      });

      return res.status(200).json({
        success: true,
        count: restrictions.length,
        restrictions,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao listar restrições de clientes.'),
      });
    }
  }
);

/**
 * POST /api/admin/customers/restrictions/action
 * Aplica bloqueio, suspensão, desbloqueio ou reativação global de cliente.
 * Exige justificativa obrigatória e grava trilha de auditoria LGPD. Exclusivo para superadmin.
 */
adminRouter.post(
  '/customers/restrictions/action',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      if (
        await enforceAdminRateLimit(
          res,
          `rl:admin_customer_restriction_action:${session.adminId}`,
          30,
          300,
          'Muitas alterações de restrição de clientes em sequência. Aguarde alguns minutos e tente novamente.'
        )
      ) {
        return;
      }

      const rawAction = typeof req.body?.action === 'string' ? req.body.action.trim().toLowerCase() : '';
      if (!VALID_CUSTOMER_RESTRICTION_ACTIONS.has(rawAction as CustomerRestrictionAction)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Ação inválida. Use: bloquear, suspender, desbloquear ou reativar.',
        });
      }

      const justification = typeof req.body?.justification === 'string' ? req.body.justification.trim() : '';
      if (justification.length < 5) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Informe uma justificativa obrigatória com pelo menos 5 caracteres.',
        });
      }
      if (justification.length > 500) {
        return res.status(400).json({
          success: false,
          errorMessage: 'A justificativa deve ter no máximo 500 caracteres.',
        });
      }

      const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
      const rawPhoneHash = typeof req.body?.phoneHash === 'string' ? req.body.phoneHash.trim().toLowerCase() : '';
      const rawPhoneMasked = typeof req.body?.phoneMasked === 'string' ? req.body.phoneMasked.trim() : '';
      const rawCpf = typeof req.body?.cpf === 'string' ? req.body.cpf.trim() : '';
      const rawCpfHash = typeof req.body?.cpfHash === 'string' ? req.body.cpfHash.trim().toLowerCase() : '';
      const rawCpfMasked = typeof req.body?.cpfMasked === 'string' ? req.body.cpfMasked.trim() : '';
      const rawCustomerName = typeof req.body?.customerName === 'string' ? req.body.customerName.trim().slice(0, 120) : null;

      if (rawPhone && !isValidPhoneDigits(rawPhone)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Telefone inválido. Informe DDD + número (10 ou 11 dígitos).',
        });
      }
      if (rawCpf && !isValidCpfDigits(rawCpf)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'CPF inválido. Verifique os 11 dígitos informados.',
        });
      }
      if (rawPhoneHash && !isValidSha256Hex(rawPhoneHash)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Identificador de telefone inválido.',
        });
      }
      if (rawCpfHash && !isValidSha256Hex(rawCpfHash)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Identificador de CPF inválido.',
        });
      }

      const hasPhone = Boolean(rawPhone || rawPhoneHash);
      const hasCpf = Boolean(rawCpf || rawCpfHash);
      if (!hasPhone && !hasCpf) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Informe ao menos um CPF ou telefone do cliente.',
        });
      }

      if (typeof operationsStorage.applyCustomerRestrictionAtomic !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Gestão global de restrições não disponível no storage atual.',
        });
      }

      const result = await operationsStorage.applyCustomerRestrictionAtomic({
        action: rawAction as CustomerRestrictionAction,
        phone: rawPhone ? normalizePhoneDigits(rawPhone) : null,
        phoneHash: rawPhoneHash || null,
        phoneMasked: rawPhoneMasked || null,
        cpf: rawCpf ? normalizeCpfDigits(rawCpf) : null,
        cpfHash: rawCpfHash || null,
        cpfMasked: rawCpfMasked || null,
        customerName: rawCustomerName || null,
        justification,
        adminId: session.adminId,
        adminName: session.name || 'Superadmin',
        adminEmail: session.email || 'admin@praiapay.local',
        ipAddress: getClientIp(req),
      });

      const actionLabelMap: Record<CustomerRestrictionAction, string> = {
        bloquear: 'Cliente bloqueado globalmente em todos os quiosques.',
        suspender: 'Cliente suspenso globalmente em todos os quiosques.',
        desbloquear: 'Cliente desbloqueado e liberado para uso do PraiaPay.',
        reativar: 'Cliente reativado e liberado para uso do PraiaPay.',
      };

      return res.status(200).json({
        success: true,
        message: actionLabelMap[result.action],
        ...result,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao aplicar restrição global ao cliente.'),
      });
    }
  }
);

/**
 * GET /api/admin/customers/restrictions/audit
 * Lista a trilha de auditoria sanitizada das operações de bloqueio/suspensão de clientes.
 * Exclusivo para superadmin.
 */
adminRouter.get(
  '/customers/restrictions/audit',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 100;
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 200) : 100;

      if (typeof operationsStorage.getAdminAuditLogs !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Trilha de auditoria não disponível no storage atual.',
        });
      }

      const logs = await operationsStorage.getAdminAuditLogs({
        targetType: 'customer',
        limit,
      });

      return res.status(200).json({
        success: true,
        count: logs.length,
        logs,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao carregar auditoria de restrições de clientes.'),
      });
    }
  }
);

// ============================================================================
// SOLICITAÇÕES DOS QUIOSQUES ("FALE CONOSCO" E ALTERAÇÕES CADASTRAIS)
// Acesso exclusivo a superadmin, com auditoria completa e aprovação explícita.
// ============================================================================

const ALLOWED_SUPPORT_REQUEST_STATUSES = new Set([
  'todos',
  'pendente',
  'em_analise',
  'respondida',
  'concluida',
  'recusada',
]);

function classifyAdminSupportStorageError(
  err: unknown,
  context: string,
  fallbackMessage: string
): { statusCode: number; errorCode?: string; errorMessage: string } {
  const errObj = err as { code?: string; message?: string } | null | undefined;
  const pgCode = typeof errObj?.code === 'string' ? errObj.code : '';
  const rawMessage = err instanceof Error ? err.message : String(err || '');

  console.error(`[ADMIN_KIOSK_SUPPORT_ERROR] ${context}`, {
    code: pgCode || undefined,
    message: sanitizeErrorMessage(err, fallbackMessage),
  });

  if (
    pgCode === '42P01' ||
    /relation\s+"?(?:public\.)?kiosk_support_request/i.test(rawMessage) ||
    /no such table:\s*kiosk_support_request/i.test(rawMessage)
  ) {
    return {
      statusCode: 503,
      errorCode: 'SUPPORT_SCHEMA_NOT_READY',
      errorMessage:
        'O módulo de solicitações aguarda a aplicação da migração do banco de dados.',
    };
  }

  if (
    pgCode === '42501' ||
    /permission denied for table\s+(?:public\.)?kiosk_support_request/i.test(rawMessage)
  ) {
    return {
      statusCode: 503,
      errorCode: 'SUPPORT_DB_PERMISSION_DENIED',
      errorMessage:
        'Permissão de banco pendente para acessar as solicitações dos quiosques.',
    };
  }

  return {
    statusCode: 500,
    errorMessage: sanitizeErrorMessage(err, fallbackMessage),
  };
}

adminRouter.get(
  '/kiosk-requests/unread-count',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (_req: Request, res: Response) => {
    try {
      if (typeof operationsStorage.getKioskSupportUnreadCountForAdmin !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Armazenamento de solicitações indisponível.',
        });
      }
      const unreadCount = await operationsStorage.getKioskSupportUnreadCountForAdmin();
      return res.status(200).json({ success: true, unreadCount });
    } catch (err: any) {
      const classified = classifyAdminSupportStorageError(
        err,
        'GET /api/admin/kiosk-requests/unread-count',
        'Erro ao consultar contador de solicitações.'
      );
      return res.status(classified.statusCode).json({
        success: false,
        ...(classified.errorCode ? { errorCode: classified.errorCode } : {}),
        errorMessage: classified.errorMessage,
      });
    }
  }
);

adminRouter.get(
  '/kiosk-requests',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      if (typeof operationsStorage.listAllKioskSupportRequestsForAdmin !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Armazenamento de solicitações indisponível.',
        });
      }
      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : 'todos';
      const status = ALLOWED_SUPPORT_REQUEST_STATUSES.has(rawStatus)
        ? (rawStatus as any)
        : 'todos';
      const kioskId = typeof req.query.kioskId === 'string' ? req.query.kioskId.trim() : undefined;
      const query = typeof req.query.q === 'string' ? req.query.q.trim() : undefined;
      const unreadOnly = req.query.unreadOnly === 'true' || req.query.unreadOnly === '1';
      const limit = req.query.limit ? Number(req.query.limit) : 100;

      const [requests, unreadCount] = await Promise.all([
        operationsStorage.listAllKioskSupportRequestsForAdmin({
          status,
          kioskId: kioskId || undefined,
          unreadOnly,
          query: query || undefined,
          limit,
        }),
        typeof operationsStorage.getKioskSupportUnreadCountForAdmin === 'function'
          ? operationsStorage.getKioskSupportUnreadCountForAdmin()
          : Promise.resolve(0),
      ]);

      return res.status(200).json({
        success: true,
        count: requests.length,
        unreadCount,
        requests,
      });
    } catch (err: any) {
      const classified = classifyAdminSupportStorageError(
        err,
        'GET /api/admin/kiosk-requests',
        'Erro ao listar solicitações dos quiosques.'
      );
      return res.status(classified.statusCode).json({
        success: false,
        ...(classified.errorCode ? { errorCode: classified.errorCode } : {}),
        errorMessage: classified.errorMessage,
      });
    }
  }
);

adminRouter.get(
  '/kiosk-requests/:id',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      if (typeof operationsStorage.getKioskSupportRequestById !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Armazenamento de solicitações indisponível.',
        });
      }
      const request = await operationsStorage.getKioskSupportRequestById(String(req.params.id || '').trim());
      if (!request) {
        return res.status(404).json({
          success: false,
          errorMessage: 'Solicitação não encontrada.',
        });
      }
      return res.status(200).json({ success: true, request });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar solicitação.'),
      });
    }
  }
);

adminRouter.post(
  '/kiosk-requests/:id/review',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      if (typeof operationsStorage.markKioskSupportRequestInReview !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Operação indisponível no armazenamento atual.',
        });
      }
      const request = await operationsStorage.markKioskSupportRequestInReview({
        requestId: String(req.params.id || '').trim(),
        adminId: session.adminId,
        adminName: session.name || 'Superadmin',
        adminEmail: session.email || 'admin@praiapay.local',
        ipAddress: getClientIp(req),
      });
      const unreadCount =
        typeof operationsStorage.getKioskSupportUnreadCountForAdmin === 'function'
          ? await operationsStorage.getKioskSupportUnreadCountForAdmin()
          : 0;
      return res.status(200).json({ success: true, request, unreadCount });
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'SOLICITACAO_NAO_ENCONTRADA') {
        return res.status(404).json({ success: false, errorMessage: 'Solicitação não encontrada.' });
      }
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao marcar solicitação em análise.'),
      });
    }
  }
);

adminRouter.post(
  '/kiosk-requests/:id/reply',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      if (typeof operationsStorage.replyKioskSupportRequest !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Operação indisponível no armazenamento atual.',
        });
      }
      const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      const markStatus = req.body?.markStatus === 'concluida' ? 'concluida' : 'respondida';
      if (message.length < 3) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Escreva uma resposta com pelo menos 3 caracteres.',
        });
      }

      const request = await operationsStorage.replyKioskSupportRequest({
        requestId: String(req.params.id || '').trim(),
        message,
        markStatus,
        adminId: session.adminId,
        adminName: session.name || 'Superadmin',
        adminEmail: session.email || 'admin@praiapay.local',
        ipAddress: getClientIp(req),
      });
      const unreadCount =
        typeof operationsStorage.getKioskSupportUnreadCountForAdmin === 'function'
          ? await operationsStorage.getKioskSupportUnreadCountForAdmin()
          : 0;
      return res.status(200).json({ success: true, request, unreadCount });
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'SOLICITACAO_NAO_ENCONTRADA') {
        return res.status(404).json({ success: false, errorMessage: 'Solicitação não encontrada.' });
      }
      if (msg === 'RESPOSTA_OBRIGATORIA') {
        return res.status(400).json({ success: false, errorMessage: 'A resposta é obrigatória.' });
      }
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao enviar resposta ao proprietário.'),
      });
    }
  }
);

adminRouter.post(
  '/kiosk-requests/:id/complete',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      if (typeof operationsStorage.completeKioskSupportRequest !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Operação indisponível no armazenamento atual.',
        });
      }
      const note = typeof req.body?.note === 'string' ? req.body.note.trim() : undefined;
      const request = await operationsStorage.completeKioskSupportRequest({
        requestId: String(req.params.id || '').trim(),
        note,
        adminId: session.adminId,
        adminName: session.name || 'Superadmin',
        adminEmail: session.email || 'admin@praiapay.local',
        ipAddress: getClientIp(req),
      });
      const unreadCount =
        typeof operationsStorage.getKioskSupportUnreadCountForAdmin === 'function'
          ? await operationsStorage.getKioskSupportUnreadCountForAdmin()
          : 0;
      return res.status(200).json({ success: true, request, unreadCount });
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'SOLICITACAO_NAO_ENCONTRADA') {
        return res.status(404).json({ success: false, errorMessage: 'Solicitação não encontrada.' });
      }
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao concluir solicitação.'),
      });
    }
  }
);

adminRouter.post(
  '/kiosk-requests/:id/reject',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      if (typeof operationsStorage.rejectKioskSupportRequest !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Operação indisponível no armazenamento atual.',
        });
      }
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      if (reason.length < 5) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Informe o motivo obrigatório da recusa (mínimo 5 caracteres).',
        });
      }
      const request = await operationsStorage.rejectKioskSupportRequest({
        requestId: String(req.params.id || '').trim(),
        reason,
        adminId: session.adminId,
        adminName: session.name || 'Superadmin',
        adminEmail: session.email || 'admin@praiapay.local',
        ipAddress: getClientIp(req),
      });
      const unreadCount =
        typeof operationsStorage.getKioskSupportUnreadCountForAdmin === 'function'
          ? await operationsStorage.getKioskSupportUnreadCountForAdmin()
          : 0;
      return res.status(200).json({ success: true, request, unreadCount });
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'SOLICITACAO_NAO_ENCONTRADA') {
        return res.status(404).json({ success: false, errorMessage: 'Solicitação não encontrada.' });
      }
      if (msg === 'MOTIVO_RECUSA_OBRIGATORIO') {
        return res.status(400).json({
          success: false,
          errorMessage: 'Informe o motivo obrigatório da recusa (mínimo 5 caracteres).',
        });
      }
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao recusar solicitação.'),
      });
    }
  }
);

adminRouter.post(
  '/kiosk-requests/:id/approve-change',
  requirePlatformAdminAuth,
  requireAdminRole('superadmin'),
  async (req: Request, res: Response) => {
    try {
      const session = (req as any).adminSession as AdminSessionPayload;
      if (typeof operationsStorage.approveKioskProfileChangeRequest !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Aprovação de alteração cadastral indisponível no armazenamento atual.',
        });
      }
      const note = typeof req.body?.note === 'string' ? req.body.note.trim() : undefined;
      const result = await operationsStorage.approveKioskProfileChangeRequest({
        requestId: String(req.params.id || '').trim(),
        note,
        adminId: session.adminId,
        adminName: session.name || 'Superadmin',
        adminEmail: session.email || 'admin@praiapay.local',
        ipAddress: getClientIp(req),
      });
      const unreadCount =
        typeof operationsStorage.getKioskSupportUnreadCountForAdmin === 'function'
          ? await operationsStorage.getKioskSupportUnreadCountForAdmin()
          : 0;
      return res.status(200).json({
        success: true,
        message: 'Alteração cadastral aprovada e aplicada com sucesso.',
        request: result.request,
        kiosk: {
          ...result.kiosk,
          umbrellas: Array.isArray(result.kiosk.umbrellas)
            ? result.kiosk.umbrellas.map((u) => sanitizeUmbrellaForHttp(u, { includeDeviceId: false }))
            : [],
        },
        unreadCount,
      });
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'SOLICITACAO_NAO_ENCONTRADA') {
        return res.status(404).json({ success: false, errorMessage: 'Solicitação não encontrada.' });
      }
      if (msg === 'QUIOSQUE_NAO_ENCONTRADO') {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }
      if (msg === 'SOLICITACAO_NAO_E_ALTERACAO_CADASTRAL') {
        return res.status(400).json({
          success: false,
          errorMessage: 'Esta solicitação não possui alterações cadastrais para aprovação.',
        });
      }
      if (msg === 'SOLICITACAO_JA_APROVADA' || msg === 'SOLICITACAO_ENCERRADA') {
        return res.status(409).json({
          success: false,
          errorMessage: 'Esta solicitação já foi encerrada ou aprovada anteriormente.',
        });
      }
      if (msg.startsWith('DOCUMENTO_INVALIDO:') || msg === 'CEP_INVALIDO' || msg === 'DADOS_CADASTRAIS_OBRIGATORIOS') {
        return res.status(400).json({
          success: false,
          errorMessage: msg.startsWith('DOCUMENTO_INVALIDO:')
            ? msg.slice('DOCUMENTO_INVALIDO:'.length)
            : 'Os dados propostos não passaram na validação cadastral.',
        });
      }
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao aprovar alteração cadastral.'),
      });
    }
  }
);

