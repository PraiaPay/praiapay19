/**
 * PRAIAPAY — Rotas Express de Operações de Restaurante e Praia (/api/*)
 * 
 * Endpoints Oficiais com Segurança e Autenticação Criptográfica:
 * - Sessões de Comanda isoladas por guarda-sol e quiosque via tokens assinados HMAC-SHA256
 * - Sessões de Operador autenticadas e restritas ao próprio quiosque
 * - Proteção de dados sensíveis: Zero vazamento de PINs ou códigos em responses e logs
 * - Proteção contra Força Bruta: Limite de 3 tentativas e bloqueio temporário de entrega
 * - Cardápios, Preços Oficiais no Servidor, Estoque Atômico e Idempotência
 */

import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import { operationsStorage } from './storage/storageFactory.js';
import { ImageStorageFactory } from './storage/imageStorageFactory.js';
import { validateImageFile } from './utils/imageFileValidator.js';
import { serverVerificationService } from './serverVerificationService.js';
import { sessionService, AuthenticatedRequest, ComandaSessionPayload, OperatorSessionPayload } from './sessionService.js';
import { qrCodeSecurityService } from './qrCodeSecurityService.js';
import {
  buildKioskFinancialExport,
  getKioskFinancialOverview,
} from './billingDelinquencyService.js';
import { ALL_BILLING_NOTICE_TYPES } from './billingNoticeService.js';
import type {
  BillingCycleStatus,
  BillingNoticeChannel,
  BillingNoticeDeliveryStatus,
  BillingNoticeType,
  BillingPaymentStatus,
} from './storage/IOperationsStorage.js';
import { OrderItemEntry, UmbrellaSession } from '../data/kiosksData.js';
import { getClientIp } from './utils/clientIp.js';
import { validateDocument } from '../utils/documentValidator.js';
import { normalizePairingCode } from '../utils/pairingCode.js';
import { sanitizeProposedKioskChanges } from '../utils/kioskSupportRequests.js';
import {
  maskPhone,
  sanitizeClosedReceiptForHttp,
  sanitizeErrorMessage,
  sanitizeUmbrellaForHttp,
  sanitizeZeroConsumptionForHttp,
} from './utils/sensitiveRedaction.js';
import {
  OPEN_ORDERS_BLOCKING_BASE_MESSAGE,
  OpenOrdersExistError,
  ClosingLockedError,
  ClientClosingRequestRequiredError,
  CLIENT_CLOSING_OPERATOR_REQUEST_BLOCKED_MESSAGE,
  CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE,
  CLIENT_ZERO_CLOSING_REQUEST_REQUIRED_MESSAGE,
  POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE,
  POS_OVERPAYMENT_ERROR_MESSAGE,
  POS_UNDERPAYMENT_ERROR_MESSAGE,
  PosPaymentValidationError,
  PosUnderpaymentError,
  toCents,
  isValidPosPaymentModality,
  isValidPaymentEntryStatus,
  validatePaymentFeePercentage,
} from './utils/financialMath.js';
import {
  buildFinancialCsv,
  buildFinancialPdfBuffer,
} from './utils/financialReportExporter.js';
import type {
  FinancialPeriodPreset,
  PaymentEntryStatus,
  PosPaymentModality,
} from '../data/kiosksData.js';
import { respondIfCustomerRestricted } from './customerRestrictionGuard.js';
import { hashIdentifier, isValidCpfDigits, normalizeCpfDigits } from '../utils/customerIdentifier.js';

export { getClientIp };
export const operationsRouter = Router();

async function enforceOpsRateLimit(
  res: Response,
  key: string,
  maxRequests: number,
  windowSeconds: number,
  errorMessage: string,
  extraPayload?: Record<string, unknown>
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
      ...(extraPayload || {}),
    });
    return true;
  }
  return false;
}

// ============================================================================
// MIDDLEWARES DE AUTENTICAÇÃO E AUTORIZAÇÃO
// ============================================================================

interface OperatorBlockReason {
  statusCode: 401 | 403;
  errorMessage: string;
  mustChangePassword?: boolean;
  mustChangePin?: boolean;
}

interface AuthContext {
  operatorSession?: OperatorSessionPayload;
  comandaSession?: ComandaSessionPayload;
  operatorBlock?: OperatorBlockReason;
  operatorAuthInvalid?: {
    reasonCode: 'OPERATOR_SESSION_EXPIRED' | 'INVALID_OPERATOR_TOKEN';
    errorMessage: string;
  };
}

async function hasPendingManagerPinChangeForSession(
  kioskId: string,
  attendantId?: string
): Promise<boolean> {
  if (attendantId) {
    const attRecord = await operationsStorage.getAttendant(kioskId, attendantId);
    return Boolean(attRecord && attRecord.mustChangePin);
  }
  const attendants = await operationsStorage.getAttendants(kioskId);
  return attendants.some((a) => a.role === 'gerente' && a.mustChangePin);
}

/**
 * Avalia integridade de estado da sessão de operador (revogação, tokenVersion, suspensão, must_change_password e must_change_pin)
 */
async function evaluateOperatorSessionSecurity(
  payload: OperatorSessionPayload,
  options?: {
    allowPendingPasswordChange?: boolean;
    allowPendingPinChange?: boolean;
    allowSuspendedLogout?: boolean;
    allowDelinquencyFinancialReadAccess?: boolean;
  }
): Promise<OperatorBlockReason | null> {
  const isDevicePinSession = Boolean(payload.sessionId);
  let opState: Awaited<ReturnType<typeof operationsStorage.getOperatorSecurityState>> | null = null;

  // 1. Para sessões de conta de operador (sem sessionId de PIN), valida atividade e tokenVersion imediatamente (401)
  if (!isDevicePinSession) {
    opState = await operationsStorage.getOperatorSecurityState(payload.operatorId);
    if (opState.exists) {
      if (!opState.active) {
        return {
          statusCode: 401,
          errorMessage: 'Acesso negado: sessão revogada ou operador desativado.',
        };
      }
      const claimVersion = payload.tokenVersion ?? 1;
      if (claimVersion !== opState.tokenVersion) {
        return {
          statusCode: 401,
          errorMessage: 'Sessão de operador inválida ou revogada após alteração de senha.',
        };
      }
    } else {
      const fallbackActive = await operationsStorage.isOperatorActive(payload.operatorId);
      if (!fallbackActive) {
        return {
          statusCode: 401,
          errorMessage: 'Acesso negado: sessão revogada ou atendente desativado.',
        };
      }
    }
  }

  // 2. Validação de Suspensão de Quiosque no Backend (bloqueia operações comerciais; libera modo financeiro apenas ao proprietário/gerente quando inadimplente)
  if (!options?.allowSuspendedLogout) {
    const kioskRecord = await operationsStorage.getKiosk(payload.kioskId);
    if (kioskRecord && (kioskRecord as any).status === 'suspenso') {
      const isDelinquencySuspension =
        (kioskRecord as any).billingStatus === 'suspenso_inadimplencia';
      const canUseFinancialReadMode = Boolean(
        options?.allowDelinquencyFinancialReadAccess &&
          isDelinquencySuspension &&
          (payload.role === 'proprietario' || payload.role === 'gerente')
      );

      if (!canUseFinancialReadMode) {
        return {
          statusCode: 403,
          errorMessage: isDelinquencySuspension
            ? 'Operação bloqueada: quiosque suspenso por inadimplência. Apenas consultas financeiras, histórico e exportação estão disponíveis para proprietário ou gerente.'
            : 'Acesso negado: quiosque suspenso pela administração da plataforma.',
        };
      }
    }
  }

  // 3. Validação de Troca Obrigatória da Senha Inicial do Proprietário (Anti-Bypass Total, inclusive contra PIN)
  const selfNeedsPasswordChange = Boolean(!isDevicePinSession && !payload.attendantId && opState?.exists && opState.mustChangePassword);
  const kioskOwnerNeedsPasswordChange = await operationsStorage.hasPendingOwnerPasswordChange(payload.kioskId);

  if ((selfNeedsPasswordChange || kioskOwnerNeedsPasswordChange) && !options?.allowPendingPasswordChange) {
    return {
      statusCode: 403,
      mustChangePassword: true,
      errorMessage:
        'Troca obrigatória da senha inicial do proprietário pendente. Altere a senha inicial antes de executar operações no quiosque.',
    };
  }

  // 4. Para sessões de dispositivo por PIN: valida status do aparelho autorizado (403) antes da sessão revogada (401)
  if (isDevicePinSession) {
    if (payload.role === 'atendente') {
      if (!payload.deviceId) {
        return {
          statusCode: 403,
          errorMessage: 'Acesso negado: atendente sem identificador de aparelho autorizado.',
        };
      }
      const deviceRecord = await operationsStorage.getAuthorizedDevice(payload.kioskId, payload.deviceId);
      if (!deviceRecord) {
        return {
          statusCode: 403,
          errorMessage: 'Acesso negado: este aparelho não está cadastrado neste quiosque.',
        };
      }
      if (deviceRecord.status !== 'ativo') {
        return {
          statusCode: 403,
          errorMessage: 'Acesso negado: este aparelho foi desativado pelo quiosque.',
        };
      }
    }

    const active = await operationsStorage.isDeviceSessionActive(payload.sessionId!);
    if (!active) {
      return {
        statusCode: 401,
        errorMessage: 'Acesso negado: sessão revogada ou atendente desativado.',
      };
    }
  }

  // 4. Validação de Troca Obrigatória de PIN do Gestor no Backend
  if (!options?.allowPendingPinChange && !options?.allowPendingPasswordChange) {
    const pendingPinChange = await hasPendingManagerPinChangeForSession(
      payload.kioskId,
      payload.attendantId
    );
    if (pendingPinChange) {
      return {
        statusCode: 403,
        mustChangePin: true,
        errorMessage:
          'Troca obrigatória do PIN do gestor pendente. Altere o PIN inicial antes de executar operações na plataforma.',
      };
    }
  }

  return null;
}

/**
 * Helper para extrair e validar tokens de sessão (rotas híbridas de cliente e operador)
 */
async function resolveAuthContext(
  req: Request,
  options?: { allowDelinquencyFinancialReadAccess?: boolean }
): Promise<AuthContext> {
  const explicitComandaHeader =
    typeof req.headers['x-comanda-token'] === 'string' ? req.headers['x-comanda-token'].trim() : '';
  const explicitOperatorHeader =
    typeof req.headers['x-operator-token'] === 'string' ? req.headers['x-operator-token'].trim() : '';
  const rawAuthHeader =
    typeof req.headers['authorization'] === 'string' ? req.headers['authorization'].trim() : '';
  const hasBearerPrefix = /^Bearer\b/i.test(rawAuthHeader);
  const bearerToken = rawAuthHeader.startsWith('Bearer ') ? rawAuthHeader.slice(7).trim() : '';

  const token = explicitComandaHeader || explicitOperatorHeader || bearerToken;

  if (!token) {
    if (req.headers['x-operator-token'] !== undefined || hasBearerPrefix) {
      return {
        operatorAuthInvalid: {
          reasonCode: 'INVALID_OPERATOR_TOKEN',
          errorMessage: 'Sessão de operador inválida ou malformada. Faça login novamente.',
        },
      };
    }
    return {};
  }

  const opCheck = sessionService.verifyOperatorToken(token);
  if (opCheck.isValid && opCheck.payload) {
    const block = await evaluateOperatorSessionSecurity(opCheck.payload, {
      allowPendingPinChange: true,
      allowDelinquencyFinancialReadAccess: options?.allowDelinquencyFinancialReadAccess,
    });
    if (block) {
      return { operatorBlock: block };
    }
    return { operatorSession: opCheck.payload };
  }

  // Se x-operator-token não foi enviado exclusivamente, tenta validar como token de comanda do cliente
  const comandaTokenCandidate = explicitComandaHeader || (!explicitOperatorHeader ? bearerToken : '');
  if (comandaTokenCandidate) {
    const comandaCheck = sessionService.verifyComandaToken(comandaTokenCandidate);
    if (comandaCheck.isValid && comandaCheck.payload) {
      let resolvedPayload = comandaCheck.payload;
      if (
        resolvedPayload.activeSaleId &&
        typeof operationsStorage.resolveActiveComandaForSession === 'function'
      ) {
        const resolved = await operationsStorage.resolveActiveComandaForSession({
          kioskId: resolvedPayload.kioskId,
          umbrellaNumber: resolvedPayload.umbrellaNumber,
          phoneHash: resolvedPayload.phoneHash,
          activeSaleId: resolvedPayload.activeSaleId,
        });
        if (resolved && resolved.wasTransferred) {
          resolvedPayload = {
            ...resolvedPayload,
            umbrellaNumber: resolved.umbrellaNumber,
          };
        }
      }
      return { comandaSession: resolvedPayload };
    }
  }

  // Token foi enviado em cabeçalho de operador / Authorization Bearer, mas é inválido ou expirado
  if (explicitOperatorHeader || bearerToken || hasBearerPrefix) {
    const isExpired = Boolean(opCheck.reason && /expirad/i.test(opCheck.reason));
    return {
      operatorAuthInvalid: {
        reasonCode: isExpired ? 'OPERATOR_SESSION_EXPIRED' : 'INVALID_OPERATOR_TOKEN',
        errorMessage: isExpired
          ? 'Sessão do operador expirada. Faça login novamente.'
          : 'Sessão do operador inválida. Faça login novamente.',
      },
    };
  }

  return {};
}

async function ensureKioskActiveForCommercialOperation(
  kioskId: string
): Promise<
  | { allowed: true }
  | { allowed: false; statusCode: 403 | 404; reasonCode: string; errorMessage: string }
> {
  const cleanId = String(kioskId || '').trim();
  if (!cleanId) {
    return {
      allowed: false,
      statusCode: 404,
      reasonCode: 'KIOSK_NOT_FOUND',
      errorMessage: 'Quiosque não encontrado.',
    };
  }
  const kiosk = await operationsStorage.getKiosk(cleanId);
  if (!kiosk) {
    return {
      allowed: false,
      statusCode: 404,
      reasonCode: 'KIOSK_NOT_FOUND',
      errorMessage: 'Quiosque não encontrado ou foi removido.',
    };
  }
  if ((kiosk as any).status !== 'ativo') {
    const isDelinquency = (kiosk as any).billingStatus === 'suspenso_inadimplencia';
    return {
      allowed: false,
      statusCode: 403,
      reasonCode: 'KIOSK_INACTIVE',
      errorMessage: isDelinquency
        ? 'Operação bloqueada: quiosque suspenso por inadimplência para novas operações comerciais.'
        : 'Este quiosque não está ativo no momento.',
    };
  }
  return { allowed: true };
}

/**
 * Middleware: Exige autenticação de administrador da plataforma (superadmin ou analista_cadastral)
 */
async function requirePlatformAdminForKioskCreation(req: Request, res: Response, next: NextFunction) {
  const token = sessionService.extractBearerToken(req, 'x-admin-token');
  if (!token) {
    return res.status(401).json({
      success: false,
      errorMessage: 'Autenticação de administrador da plataforma obrigatória. Novos quiosques devem usar o fluxo de solicitação de cadastro.',
    });
  }

  const check = sessionService.verifyAdminToken(token);
  if (!check.isValid || !check.payload) {
    return res.status(401).json({
      success: false,
      errorMessage: check.reason || 'Sessão administrativa inválida ou expirada.',
    });
  }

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

  if (admin.tokenVersion !== check.payload.tokenVersion) {
    return res.status(401).json({
      success: false,
      errorMessage: 'Sessão administrativa revogada. Faça login novamente.',
    });
  }

  if (admin.role !== 'superadmin' && admin.role !== 'analista_cadastral') {
    return res.status(403).json({
      success: false,
      errorMessage: 'Acesso negado: permissão insuficiente para criar quiosques diretamente.',
    });
  }

  (req as any).adminSession = check.payload;
  (req as any).adminUser = admin;
  next();
}

/**
 * Middleware: Exige autenticação de operador vinculado ao kioskId informado
 */
function createOperatorAuthMiddleware(options?: {
  allowDelinquencyFinancialReadAccess?: boolean;
}) {
  return async function operatorAuthMiddleware(req: Request, res: Response, next: NextFunction) {
    const token = sessionService.extractBearerToken(req, 'x-operator-token');
    if (!token) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Autenticação de operador obrigatória. Forneça o token de sessão do quiosque.',
      });
    }

    const check = sessionService.verifyOperatorToken(token);
    if (!check.isValid || !check.payload) {
      return res.status(401).json({
        success: false,
        errorMessage: check.reason || 'Sessão de operador inválida ou expirada.',
      });
    }

    const queryKioskId = typeof req.query?.kioskId === 'string' ? req.query.kioskId : undefined;
    const targetKioskId = req.params.kioskId || req.body?.kioskId || queryKioskId;
    if (targetKioskId && check.payload.kioskId !== targetKioskId.trim()) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: operador não possui autorização para operar em outro quiosque.',
      });
    }

    const isLogoutOrRevokeRoute =
      req.path === '/auth/operator/revoke' || req.path.endsWith('/attendants/logout');
    const isOwnerChangePasswordRoute =
      req.path === '/auth/operator/change-password' &&
      !check.payload.attendantId &&
      !check.payload.sessionId;
    const isChangePinRoute = req.path.endsWith('/change-pin');

    const securityBlock = await evaluateOperatorSessionSecurity(check.payload, {
      allowPendingPasswordChange: isOwnerChangePasswordRoute || isLogoutOrRevokeRoute,
      allowPendingPinChange: isChangePinRoute || isLogoutOrRevokeRoute,
      allowSuspendedLogout: isLogoutOrRevokeRoute,
      allowDelinquencyFinancialReadAccess: options?.allowDelinquencyFinancialReadAccess,
    });

    if (securityBlock) {
      return res.status(securityBlock.statusCode).json({
        success: false,
        errorMessage: securityBlock.errorMessage,
        ...(securityBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(securityBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }

    // Validação estrita de Aparelho Autorizado para Atendentes
    if (check.payload.role === 'atendente') {
      const devId = check.payload.deviceId;
      if (!devId) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: atendente sem identificador de aparelho autorizado.',
        });
      }

      const clientHeaderDeviceId = req.headers['x-device-id'];
      if (clientHeaderDeviceId && typeof clientHeaderDeviceId === 'string') {
        if (clientHeaderDeviceId.trim() !== devId.trim()) {
          return res.status(403).json({
            success: false,
            errorMessage: 'Acesso negado: divergência entre o aparelho da requisição e a sessão autorizada.',
          });
        }
      }

      const deviceRecord = await operationsStorage.getAuthorizedDevice(check.payload.kioskId, devId);
      if (!deviceRecord) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: este aparelho não está cadastrado neste quiosque.',
        });
      }

      if (deviceRecord.status !== 'ativo') {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: este aparelho foi desativado pelo quiosque.',
        });
      }

      if (deviceRecord.kioskId !== check.payload.kioskId) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: aparelho pertence a outro quiosque.',
        });
      }

      if (check.payload.attendantId && deviceRecord.attendantId && deviceRecord.attendantId !== check.payload.attendantId) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: este aparelho está vinculado a outro atendente.',
        });
      }
    } else {
      const clientHeaderDeviceId = req.headers['x-device-id'];
      if (check.payload.deviceId && clientHeaderDeviceId && typeof clientHeaderDeviceId === 'string') {
        if (clientHeaderDeviceId.trim() !== check.payload.deviceId.trim()) {
          return res.status(403).json({
            success: false,
            errorMessage: 'Acesso negado: divergência entre o aparelho da requisição e a sessão autorizada.',
          });
        }
      }
    }

    (req as any).operatorSession = check.payload;
    next();
  };
}

const requireOperatorAuth = createOperatorAuthMiddleware();
const requireOperatorFinancialReadAuth = createOperatorAuthMiddleware({
  allowDelinquencyFinancialReadAccess: true,
});

const OWNER_ONLY_SETTINGS_ERROR_MESSAGE = 'Acesso exclusivo ao proprietário do quiosque';

/**
 * Middleware: Exige sessão autenticada com perfil 'proprietario' vinculada ao mesmo kioskId.
 * Nunca confia em perfil, identidade ou kioskId enviados pelo frontend como prova de autorização.
 */
async function requireKioskOwnerAuth(req: Request, res: Response, next: NextFunction) {
  const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;
  if (!authSession) {
    return res.status(401).json({
      success: false,
      errorMessage: 'Autenticação de operador obrigatória. Forneça o token de sessão do quiosque.',
    });
  }

  if (authSession.role !== 'proprietario' || authSession.sessionId || authSession.attendantId) {
    return res.status(403).json({
      success: false,
      errorCode: 'OWNER_ONLY_SETTINGS_ACCESS',
      errorMessage: OWNER_ONLY_SETTINGS_ERROR_MESSAGE,
    });
  }

  const sessionKioskId = String(authSession.kioskId || '').trim();
  const paramKioskId = typeof req.params?.kioskId === 'string' ? req.params.kioskId.trim() : '';
  const bodyKioskId = typeof req.body?.kioskId === 'string' ? req.body.kioskId.trim() : '';
  const queryKioskId = typeof req.query?.kioskId === 'string' ? req.query.kioskId.trim() : '';

  if (
    !sessionKioskId ||
    (paramKioskId && paramKioskId !== sessionKioskId) ||
    (bodyKioskId && bodyKioskId !== sessionKioskId) ||
    (queryKioskId && queryKioskId !== sessionKioskId)
  ) {
    return res.status(403).json({
      success: false,
      errorCode: 'CROSS_KIOSK_FORBIDDEN',
      errorMessage: 'Acesso negado: proprietário não possui autorização para acessar as configurações de outro quiosque.',
    });
  }

  // Revalidação direta no banco (PostgreSQL/SQLite) para impedir bypass por rebaixamento/reatribuição
  const opState = await operationsStorage.getOperatorSecurityState(authSession.operatorId);
  if (opState.exists) {
    if (!opState.active) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Acesso negado: sessão revogada ou proprietário desativado.',
      });
    }
    if (opState.role !== 'proprietario') {
      return res.status(403).json({
        success: false,
        errorCode: 'OWNER_ONLY_SETTINGS_ACCESS',
        errorMessage: OWNER_ONLY_SETTINGS_ERROR_MESSAGE,
      });
    }
    if (opState.kioskId && opState.kioskId.trim() !== sessionKioskId) {
      return res.status(403).json({
        success: false,
        errorCode: 'CROSS_KIOSK_FORBIDDEN',
        errorMessage: 'Acesso negado: proprietário não possui autorização para acessar as configurações de outro quiosque.',
      });
    }
  }

  next();
}

// ============================================================================
// 0. AUTENTICAÇÃO DE OPERADOR DE QUIOSQUE
// ============================================================================

/**
 * POST /api/auth/operator/session
 * Autentica operador de quiosque via credenciais seguras (username + senha hash scrypt)
 * Rejeita qualquer tentativa sem credenciais ou com dados forjados no corpo
 */
operationsRouter.post('/auth/operator/session', async (req: Request, res: Response) => {
  try {
    const clientIp = getClientIp(req);
    if (
      await enforceOpsRateLimit(
        res,
        `rl:op_login:ip:${clientIp}`,
        20,
        60,
        'Muitas tentativas de login de operador deste endereço IP. Aguarde antes de tentar novamente.'
      )
    ) {
      return;
    }

    const { username, password, kioskId } = req.body || {};

    if (!username || typeof username !== 'string' || !password || typeof password !== 'string') {
      return res.status(401).json({
        success: false,
        errorMessage: 'Credenciais inválidas. Informe nome de usuário e senha do operador.',
      });
    }

    const authResult = await operationsStorage.authenticateOperator(
      username.trim(),
      password,
      kioskId ? String(kioskId).trim() : undefined
    );

    if (!authResult.success || !authResult.operator) {
      const statusCode = authResult.locked ? 403 : 401;
      return res.status(statusCode).json({
        success: false,
        locked: Boolean(authResult.locked),
        errorMessage: authResult.reason || 'Credenciais inválidas ou acesso temporariamente bloqueado.',
      });
    }

    const { operator } = authResult;
    const kiosk = await operationsStorage.getKiosk(operator.kioskId);
    if (!kiosk) {
      return res.status(404).json({ success: false, errorMessage: 'Quiosque do operador não encontrado.' });
    }

    // Emite token oficial assinado exclusivamente com base nos dados verificados no banco de dados
    const operatorToken = sessionService.createOperatorToken({
      kioskId: operator.kioskId,
      operatorId: operator.id,
      name: operator.name,
      role: operator.role,
      tokenVersion: operator.tokenVersion ?? 1,
    });

    const mustChangePin = await hasPendingManagerPinChangeForSession(operator.kioskId);

    return res.status(200).json({
      success: true,
      operatorToken,
      kioskId: operator.kioskId,
      kioskName: kiosk.name,
      kioskStatus: kiosk.status || 'ativo',
      billingStatus: kiosk.billingStatus || 'regular',
      financialReadOnlyMode: Boolean(authResult.financialReadOnlyMode),
      suspensionReason: authResult.suspensionReason || kiosk.suspensionReason || null,
      operatorId: operator.id,
      operatorName: operator.name,
      role: operator.role,
      mustChangePassword: Boolean(operator.mustChangePassword),
      mustChangePin,
    });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro interno ao autenticar operador.' });
  }
});

/**
 * POST /api/auth/operator/change-password
 * Troca autenticada de senha da conta de operador (operator_accounts)
 * - Acessível exclusivamente por sessão de operator_accounts (nunca sessão de atendente por PIN)
 * - Invalida imediatamente todos os tokens anteriores ao incrementar token_version
 * - Retorna novo operatorToken assinado com a nova tokenVersion
 */
operationsRouter.post('/auth/operator/change-password', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;
    if (!authSession) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Autenticação de operador obrigatória.',
      });
    }

    // Proíbe estritamente sessões autenticadas por PIN (attendant_members)
    if (authSession.attendantId || authSession.sessionId) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: sessões autenticadas por PIN não podem alterar a senha da conta de operador.',
      });
    }

    const clientIp = getClientIp(req);
    if (
      await enforceOpsRateLimit(
        res,
        `rl:op_pwd:ip:${clientIp}`,
        25,
        60,
        'Muitas tentativas de alteração de senha. Aguarde antes de tentar novamente.'
      )
    ) {
      return;
    }

    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || typeof currentPassword !== 'string' || !newPassword || typeof newPassword !== 'string') {
      return res.status(400).json({
        success: false,
        errorMessage: 'Informe a senha atual e a nova senha.',
      });
    }

    const result = await operationsStorage.changeOperatorPassword({
      operatorId: authSession.operatorId,
      kioskId: authSession.kioskId,
      currentPassword,
      newPassword,
      clientIp,
    });

    if (!result.success || !result.operator) {
      const isForbidden = Boolean(result.locked || result.errorMessage?.includes('Acesso negado'));
      return res.status(isForbidden ? 403 : 400).json({
        success: false,
        locked: Boolean(result.locked),
        errorMessage: result.errorMessage || 'Não foi possível alterar a senha.',
      });
    }

    const newOperatorToken = sessionService.createOperatorToken({
      kioskId: result.operator.kioskId,
      operatorId: result.operator.id,
      name: result.operator.name,
      role: result.operator.role,
      tokenVersion: result.operator.tokenVersion,
    });

    const mustChangePin = await hasPendingManagerPinChangeForSession(result.operator.kioskId);

    return res.status(200).json({
      success: true,
      message: 'Senha alterada com sucesso.',
      operatorToken: newOperatorToken,
      kioskId: result.operator.kioskId,
      operatorId: result.operator.id,
      operatorName: result.operator.name,
      role: result.operator.role,
      mustChangePassword: false,
      mustChangePin,
    });
  } catch (err: unknown) {
    return res.status(500).json({
      success: false,
      errorMessage: 'Erro interno ao processar a troca de senha do operador.',
    });
  }
});

/**
 * POST /api/operators
 * Cadastro de operador de equipe pelo proprietário autenticado
 * - Restrito a operadores com role === 'proprietario'
 * - Amarrado estritamente ao quiosque do proprietário (sem privilégio cruzado)
 * - Permite criar apenas "gerente" ou "atendente" (não permite auto-atribuição de proprietário via HTTP)
 */
operationsRouter.post('/operators', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession;
    if (!authSession || authSession.role !== 'proprietario') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: apenas proprietários podem cadastrar membros da equipe.',
      });
    }

    const { username, password, role, name } = req.body || {};
    if (!username || !password || !name) {
      return res.status(400).json({
        success: false,
        errorMessage: 'Campos username, password e name são obrigatórios.',
      });
    }

    if (role !== 'gerente' && role !== 'atendente') {
      return res.status(400).json({
        success: false,
        errorMessage: 'Função inválida. Apenas "gerente" ou "atendente" podem ser criados via interface de equipe.',
      });
    }

    const created = await operationsStorage.createOperatorAccount({
      kioskId: authSession.kioskId,
      username: String(username).trim(),
      password: String(password),
      role,
      name: String(name).trim(),
    });

    return res.status(201).json({
      success: true,
      operator: {
        id: created.id,
        kioskId: created.kioskId,
        username: created.username,
        role: created.role,
        name: created.name,
      },
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      errorMessage: sanitizeErrorMessage(err, 'Erro ao cadastrar operador.'),
    });
  }
});

/**
 * POST /api/auth/operator/revoke
 * Revoga a sessão de um operador desativando a conta no banco de dados
 */
operationsRouter.post('/auth/operator/revoke', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession;
    const { targetOperatorId } = req.body || {};
    const operatorIdToRevoke = targetOperatorId ? String(targetOperatorId).trim() : authSession.operatorId;

    // Apenas proprietário pode revogar outros operadores; atendente/gerente pode revogar apenas a si mesmo (logout seguro)
    if (operatorIdToRevoke !== authSession.operatorId && authSession.role !== 'proprietario') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: apenas o proprietário pode revogar outros operadores.',
      });
    }

    const revoked = await operationsStorage.revokeOperatorSession(operatorIdToRevoke);
    if (!revoked) {
      return res.status(404).json({ success: false, errorMessage: 'Operador não encontrado para revogação.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Sessão do operador revogada com sucesso.',
    });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro interno ao revogar operador.' });
  }
});

// ============================================================================
// 1. QUIOSQUES E CARDÁPIOS
// ============================================================================

/**
 * GET /api/kiosks
 * Lista pública de quiosques (DTO sanitizado sem pedidos, telefones ou métricas financeiras privadas)
 */
operationsRouter.get('/kiosks', async (req: Request, res: Response) => {
  try {
    const kiosks = await operationsStorage.getPublicKiosks();
    return res.status(200).json({ success: true, kiosks });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao listar quiosques.' });
  }
});

/**
 * POST /api/kiosks
 * Cadastro direto de quiosque no sistema (Restrito a Administrador da Plataforma autenticado)
 * Cadastros públicos devem utilizar o fluxo oficial de solicitação e aprovação administrativa (/api/admin/onboarding/request).
 */
operationsRouter.post('/kiosks', requirePlatformAdminForKioskCreation, async (req: Request, res: Response) => {
  try {
    const kioskData = req.body;
    if (!kioskData || !kioskData.id || !kioskData.name) {
      return res.status(400).json({ success: false, errorMessage: 'Dados do quiosque inválidos.' });
    }

    // Validação mandatória de campos obrigatórios (*)
    if (!kioskData.name?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Nome Fantasia do quiosque é obrigatório.' });
    }
    if (!kioskData.legalName?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Razão Social ou Nome do Titular é obrigatório.' });
    }
    if (!kioskData.documentNumber?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Documento de identificação (CPF ou CNPJ) é obrigatório.' });
    }
    if (!kioskData.beach?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Praia / Orla é obrigatória.' });
    }
    if (!kioskData.address?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Endereço / Posto de referência é obrigatório.' });
    }
    if (!kioskData.city?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Município é obrigatório.' });
    }
    if (!kioskData.state?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Estado (UF) é obrigatório.' });
    }
    if (!kioskData.managerName?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Nome completo do responsável legal é obrigatório.' });
    }
    if (!kioskData.phone?.trim() && !kioskData.whatsapp?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Telefone / WhatsApp do responsável é obrigatório.' });
    }
    if (!kioskData.email?.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'E-mail do responsável é obrigatório.' });
    }

    // PIN de gerente obrigatório (4 a 6 dígitos)
    const cleanPin = String(kioskData.managerPin || kioskData.pin || '').trim();
    if (!cleanPin || !/^\d{4,6}$/.test(cleanPin)) {
      return res.status(400).json({
        success: false,
        errorMessage: 'PIN de gerente obrigatório contendo de 4 a 6 dígitos numéricos.',
      });
    }

    // Validação criptográfica obrigatória de verificação de contato no servidor:
    // NUNCA aceita flags booleanas ou strings enviadas pelo navegador sem prova HMAC assinada pelo servidor.
    const rawPhoneDigits = String(kioskData.whatsapp || kioskData.phone || '').replace(/\D/g, '');
    const rawEmailLower = String(kioskData.email || '').trim().toLowerCase();
    const expectedPhoneHash = rawPhoneDigits
      ? crypto.createHash('sha256').update(rawPhoneDigits).digest('hex')
      : '';
    const expectedEmailHash = rawEmailLower
      ? crypto.createHash('sha256').update(rawEmailLower).digest('hex')
      : '';

    let isPhoneVerifiedByServer = false;
    if (kioskData.phoneVerificationProof && typeof kioskData.phoneVerificationProof === 'object') {
      const phoneCheck = serverVerificationService.validateServerToken(
        kioskData.phoneVerificationProof,
        'quiosque_responsavel'
      );
      if (
        phoneCheck.isValid &&
        phoneCheck.payload &&
        phoneCheck.payload.contactType === 'phone' &&
        expectedPhoneHash &&
        phoneCheck.payload.contactHash === expectedPhoneHash
      ) {
        isPhoneVerifiedByServer = true;
      }
    }

    let isEmailVerifiedByServer = false;
    if (kioskData.emailVerificationProof && typeof kioskData.emailVerificationProof === 'object') {
      const emailCheck = serverVerificationService.validateServerToken(
        kioskData.emailVerificationProof,
        'quiosque_responsavel'
      );
      if (
        emailCheck.isValid &&
        emailCheck.payload &&
        emailCheck.payload.contactType === 'email' &&
        expectedEmailHash &&
        emailCheck.payload.contactHash === expectedEmailHash
      ) {
        isEmailVerifiedByServer = true;
      }
    }

    if (!isPhoneVerifiedByServer && !isEmailVerifiedByServer) {
      return res.status(400).json({
        success: false,
        errorMessage: 'É obrigatório validar a titularidade do telefone ou e-mail por código de verificação antes de concluir o cadastro.',
      });
    }

    const sanitizedKioskData = {
      ...kioskData,
      phoneVerificationStatus: isPhoneVerifiedByServer ? ('verificado' as const) : ('pendente' as const),
      emailVerificationStatus: isEmailVerifiedByServer ? ('verificado' as const) : ('pendente' as const),
    };

    if (typeof operationsStorage.createKiosk === 'function') {
      await operationsStorage.createKiosk(sanitizedKioskData);
    }

    // Higienização de segurança: nunca expor PIN, provas OTP, hashes ou credenciais confidenciais
    const {
      managerPin,
      pin,
      phoneVerificationProof,
      emailVerificationProof,
      password,
      pinHash,
      passwordHash,
      ...safeKiosk
    } = sanitizedKioskData as any;
    if (Array.isArray(safeKiosk.umbrellas)) {
      safeKiosk.umbrellas = safeKiosk.umbrellas.map((u: UmbrellaSession) =>
        sanitizeUmbrellaForHttp(u, { includeDeviceId: false })
      );
    }
    return res.status(201).json({ success: true, kiosk: safeKiosk });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao cadastrar quiosque.' });
  }
});

/**
 * GET /api/kiosks/:kioskId
 * Detalhes do quiosque:
 * - Operador autenticado do quiosque: perfil administrativo completo
 * - Público / Cliente: DTO sanitizado público sem pedidos ou dados financeiros
 */
operationsRouter.get('/kiosks/:kioskId', async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const auth = await resolveAuthContext(req, { allowDelinquencyFinancialReadAccess: true });
    if (auth.operatorBlock && !auth.comandaSession) {
      return res.status(auth.operatorBlock.statusCode).json({
        success: false,
        errorMessage: auth.operatorBlock.errorMessage,
        ...(auth.operatorBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(auth.operatorBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }

    if (auth.operatorAuthInvalid && !auth.comandaSession) {
      return res.status(401).json({
        success: false,
        errorCode: auth.operatorAuthInvalid.reasonCode,
        sessionExpired: auth.operatorAuthInvalid.reasonCode === 'OPERATOR_SESSION_EXPIRED',
        errorMessage: auth.operatorAuthInvalid.errorMessage,
      });
    }

    if (auth.operatorSession && auth.operatorSession.kioskId === kioskId.trim()) {
      const kiosk = await operationsStorage.getKiosk(kioskId.trim());
      if (!kiosk) {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }
      const financialReadOnlyMode =
        kiosk.status === 'suspenso' && kiosk.billingStatus === 'suspenso_inadimplencia';
      const mustChangePin = await hasPendingManagerPinChangeForSession(
        auth.operatorSession.kioskId,
        auth.operatorSession.attendantId
      );
      const pendingAttendantCalls =
        typeof operationsStorage.getPendingAttendantCalls === 'function'
          ? await operationsStorage.getPendingAttendantCalls(kioskId.trim())
          : [];
      const rawInProgressCalls =
        typeof operationsStorage.getInProgressAttendantCalls === 'function'
          ? await operationsStorage.getInProgressAttendantCalls(kioskId.trim())
          : [];
      const currentActorId =
        auth.operatorSession.attendantId || auth.operatorSession.operatorId || 'operador';
      const canSeeAllAttendantCalls = ['proprietario', 'gerente', 'supervisor'].includes(
        auth.operatorSession.role
      );
      const inProgressAttendantCalls = canSeeAllAttendantCalls
        ? rawInProgressCalls
        : rawInProgressCalls.filter((c) => c.acceptedByAttendantId === currentActorId);
      return res.status(200).json({
        success: true,
        financialReadOnlyMode,
        mustChangePassword: false,
        mustChangePin,
        kiosk: {
          ...kiosk,
          pendingAttendantCalls,
          inProgressAttendantCalls,
          umbrellas: Array.isArray(kiosk.umbrellas)
            ? kiosk.umbrellas.map((u) => sanitizeUmbrellaForHttp(u, { includeDeviceId: false }))
            : [],
        },
      });
    }

    const publicKiosk = await operationsStorage.getPublicKiosk(kioskId.trim());
    if (!publicKiosk) {
      return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
    }
    return res.status(200).json({ success: true, kiosk: publicKiosk });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao carregar quiosque.' });
  }
});

/**
 * PATCH / PUT /api/kiosks/:kioskId
 * Bloqueado por política de segurança: proprietários e operadores não podem alterar
 * diretamente os dados cadastrais do quiosque via API. Qualquer alteração deve ser
 * solicitada pelo canal "Fale Conosco" e aprovada explicitamente por um superadmin.
 */
async function updateKioskProfileHandler(req: Request, res: Response) {
  const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;
  if (!authSession || authSession.role !== 'proprietario') {
    return res.status(403).json({
      success: false,
      errorCode: 'OWNER_ONLY_SETTINGS_ACCESS',
      errorMessage: OWNER_ONLY_SETTINGS_ERROR_MESSAGE,
    });
  }

  const targetKioskId = String(authSession.kioskId || req.params.kioskId || '').trim();
  const attemptedFields =
    req.body && typeof req.body === 'object' ? Object.keys(req.body).slice(0, 30) : [];

  try {
    if (targetKioskId && typeof operationsStorage.recordAuditLog === 'function') {
      await operationsStorage.recordAuditLog({
        kioskId: targetKioskId,
        action: 'blocked_direct_kiosk_profile_edit',
        performedById: authSession.operatorId || authSession.attendantId,
        performedByRole: authSession.role,
        deviceId: authSession.deviceId,
        clientIp: getClientIp(req),
        details: JSON.stringify({
          method: req.method,
          attemptedFields,
          reason: 'DIRECT_KIOSK_EDIT_FORBIDDEN',
        }),
      });
    }
  } catch {
    // Auditoria não deve transformar bloqueio 403 em erro 500
  }

  return res.status(403).json({
    success: false,
    errorCode: 'DIRECT_KIOSK_EDIT_FORBIDDEN',
    errorMessage:
      'Edição direta dos dados cadastrais do quiosque não é permitida. Envie uma solicitação na aba "Fale Conosco" para aprovação explícita da administração.',
  });
}

/**
 * GET /api/kiosks/:kioskId/settings/access
 * Endpoint autoritativo de autorização para a tela Configurações do AppQuiosque.
 * Somente usuário autenticado com perfil 'proprietario' vinculado ao mesmo kioskId recebe HTTP 200.
 */
operationsRouter.get(
  '/kiosks/:kioskId/settings/access',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    const authSession = (req as any).operatorSession as OperatorSessionPayload;
    return res.status(200).json({
      success: true,
      authorized: true,
      kioskId: authSession.kioskId,
      role: 'proprietario',
      operatorId: authSession.operatorId,
      operatorName: authSession.name || 'Proprietário',
    });
  }
);

operationsRouter.patch(
  '/kiosks/:kioskId',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  updateKioskProfileHandler
);
operationsRouter.put(
  '/kiosks/:kioskId',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  updateKioskProfileHandler
);

/**
 * Handlers "Fale Conosco" — Solicitações dos Proprietários de Quiosque à Administração.
 * Identidade, quiosque e papel vêm exclusivamente de authSession validada no servidor.
 */
async function createOwnerSupportRequestHandler(req: Request, res: Response) {
  try {
    const authSession = (req as any).operatorSession as OperatorSessionPayload;
    if (typeof operationsStorage.createKioskSupportRequest !== 'function') {
      return res.status(501).json({
        success: false,
        errorMessage: 'Canal Fale Conosco indisponível no adaptador atual.',
      });
    }

    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    const requestType =
      body.requestType === 'alteracao_cadastro' ? 'alteracao_cadastro' : 'geral';

    if (subject.length < 3 || subject.length > 160) {
      return res.status(400).json({
        success: false,
        errorMessage: 'Informe o assunto da solicitação (mínimo 3 e máximo 160 caracteres).',
      });
    }
    if (description.length < 10 || description.length > 4000) {
      return res.status(400).json({
        success: false,
        errorMessage: 'Informe uma descrição detalhada da solicitação (mínimo 10 caracteres).',
      });
    }

    const proposedChanges =
      requestType === 'alteracao_cadastro'
        ? sanitizeProposedKioskChanges(body.proposedChanges)
        : null;

    if (requestType === 'alteracao_cadastro' && !proposedChanges) {
      return res.status(400).json({
        success: false,
        errorMessage:
          'Informe ao menos um campo cadastral válido para a solicitação de alteração.',
      });
    }

    const created = await operationsStorage.createKioskSupportRequest({
      kioskId: authSession.kioskId,
      ownerOperatorId: authSession.operatorId,
      ownerName: authSession.name || 'Proprietário',
      requestType,
      subject,
      description,
      proposedChanges,
      clientIp: getClientIp(req),
    });

    return res.status(201).json({
      success: true,
      request: created,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'QUIOSQUE_NAO_ENCONTRADO') {
      return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
    }
    if (msg === 'ASSUNTO_INVALIDO') {
      return res.status(400).json({
        success: false,
        errorMessage: 'Informe o assunto da solicitação (mínimo 3 caracteres).',
      });
    }
    if (msg === 'DESCRICAO_INVALIDA') {
      return res.status(400).json({
        success: false,
        errorMessage: 'Informe uma descrição detalhada (mínimo 10 caracteres).',
      });
    }
    if (msg === 'ALTERACOES_PROPOSTAS_INVALIDAS') {
      return res.status(400).json({
        success: false,
        errorMessage: 'Campos cadastrais propostos inválidos.',
      });
    }
    const classified = classifyKioskSupportStorageError(
      err,
      'POST /api/kiosks/me/support-requests',
      'Erro ao enviar solicitação para a administração.'
    );
    return res.status(classified.statusCode).json({
      success: false,
      ...(classified.errorCode ? { errorCode: classified.errorCode } : {}),
      errorMessage: classified.errorMessage,
    });
  }
}

function classifyKioskSupportStorageError(
  err: unknown,
  context: string,
  fallbackMessage: string
): { statusCode: number; errorCode?: string; errorMessage: string } {
  const errObj = err as { code?: string; message?: string } | null | undefined;
  const pgCode = typeof errObj?.code === 'string' ? errObj.code : '';
  const rawMessage = err instanceof Error ? err.message : String(err || '');

  console.error(`[KIOSK_SUPPORT_ERROR] ${context}`, {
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
        'O canal Fale Conosco aguarda a aplicação da migração do banco de dados.',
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
        'Permissão de banco pendente para acessar as solicitações do quiosque.',
    };
  }

  return {
    statusCode: 500,
    errorMessage: fallbackMessage,
  };
}

async function listOwnerSupportRequestsHandler(req: Request, res: Response) {
  try {
    const authSession = (req as any).operatorSession as OperatorSessionPayload;
    if (typeof operationsStorage.listKioskSupportRequestsForKiosk !== 'function') {
      return res.status(501).json({
        success: false,
        errorMessage: 'Canal Fale Conosco indisponível no adaptador atual.',
      });
    }

    const requests = await operationsStorage.listKioskSupportRequestsForKiosk(authSession.kioskId);
    return res.status(200).json({
      success: true,
      kioskId: authSession.kioskId,
      count: requests.length,
      requests,
    });
  } catch (err: unknown) {
    const classified = classifyKioskSupportStorageError(
      err,
      'GET /api/kiosks/me/support-requests',
      'Erro ao carregar solicitações do quiosque.'
    );
    return res.status(classified.statusCode).json({
      success: false,
      ...(classified.errorCode ? { errorCode: classified.errorCode } : {}),
      errorMessage: classified.errorMessage,
    });
  }
}

operationsRouter.post(
  '/kiosks/me/support-requests',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  createOwnerSupportRequestHandler
);
operationsRouter.get(
  '/kiosks/me/support-requests',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  listOwnerSupportRequestsHandler
);
operationsRouter.post(
  '/kiosks/:kioskId/support-requests',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  createOwnerSupportRequestHandler
);
operationsRouter.get(
  '/kiosks/:kioskId/support-requests',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  listOwnerSupportRequestsHandler
);

/**
 * GET /api/kiosks/:kioskId/menu
 * Cardápio oficial do quiosque (Público para clientes e garçons)
 */
operationsRouter.get('/kiosks/:kioskId/menu', async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const menu = await operationsStorage.getMenu(kioskId);
    return res.status(200).json({ success: true, menu });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao carregar cardápio.' });
  }
});

/**
 * PATCH /api/kiosks/:kioskId/menu/:itemId/stock
 * Exige autorização de operador do quiosque
 */
operationsRouter.patch('/kiosks/:kioskId/menu/:itemId/stock', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, itemId } = req.params;
    const { inStock, stockQuantity } = req.body || {};

    if (typeof inStock !== 'boolean') {
      return res.status(400).json({ success: false, errorMessage: 'Campo "inStock" (boolean) é obrigatório.' });
    }

    const qty = typeof stockQuantity === 'number' ? Math.max(0, Math.floor(stockQuantity)) : undefined;
    await operationsStorage.updateMenuItemStock(kioskId, itemId, inStock, qty);

    return res.status(200).json({ success: true, message: 'Estoque atualizado com sucesso.' });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao atualizar estoque.' });
  }
});

/**
 * POST /api/kiosks/:kioskId/menu
 * Cadastra um novo produto (Exige autorização de operador do quiosque)
 */
operationsRouter.post('/kiosks/:kioskId/menu', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession;
    if (authSession?.role === 'atendente') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: atendentes não têm permissão para cadastrar ou alterar o cardápio.',
      });
    }

    const { kioskId } = req.params;
    const {
      id,
      name,
      category,
      description,
      price,
      prepTimeMinutes,
      inStock,
      stockQuantity,
      imageUrl,
      servingInfo,
      voiceKeywords,
    } = req.body || {};

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Nome do produto é obrigatório.' });
    }

    if (!category || typeof category !== 'string' || !category.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Categoria do produto é obrigatória.' });
    }

    const numPrice = Number(price);
    if (isNaN(numPrice) || numPrice <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'Preço de venda deve ser um número positivo.' });
    }

    const item = await operationsStorage.addMenuItem(kioskId, {
      id,
      name: name.trim(),
      category: category.trim(),
      description,
      price: numPrice,
      prepTimeMinutes,
      inStock,
      stockQuantity,
      imageUrl,
      servingInfo,
      voiceKeywords,
    });

    return res.status(201).json({ success: true, item });
  } catch (err: unknown) {
    const msg = sanitizeErrorMessage(err, 'Erro ao cadastrar produto.');
    return res.status(400).json({ success: false, errorMessage: msg });
  }
});

/**
 * PUT /api/kiosks/:kioskId/menu/:itemId
 * Atualiza produto (Exige autenticação de operador gestor + validação obrigatória de PIN do gerente)
 */
operationsRouter.put('/kiosks/:kioskId/menu/:itemId', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession;
    if (!authSession || !['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: atendentes não têm permissão para cadastrar ou alterar o cardápio.',
      });
    }

    const { kioskId, itemId } = req.params;

    // 1. Validação mandatória de PIN do Gerente
    const managerPin = (req.headers['x-manager-pin'] as string) || req.body?.managerPin;
    const pinAuth = await operationsStorage.validateManagerPinAction(kioskId, String(managerPin || ''));
    if (!pinAuth.success) {
      const status = pinAuth.locked ? 403 : 401;
      return res.status(status).json({
        success: false,
        errorMessage: pinAuth.errorMessage,
        locked: pinAuth.locked,
        lockedRemainingSeconds: pinAuth.lockedRemainingSeconds,
        remainingAttempts: pinAuth.remainingAttempts,
      });
    }

    const {
      name,
      category,
      description,
      price,
      prepTimeMinutes,
      inStock,
      stockQuantity,
      imageUrl,
      servingInfo,
      voiceKeywords,
    } = req.body || {};

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Nome do produto é obrigatório.' });
    }

    const numPrice = Number(price);
    if (isNaN(numPrice) || numPrice <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'Preço de venda deve ser um número positivo.' });
    }

    const item = await operationsStorage.updateMenuItem(kioskId, itemId, {
      name: name.trim(),
      category: category?.trim(),
      description,
      price: numPrice,
      prepTimeMinutes,
      inStock,
      stockQuantity,
      imageUrl,
      servingInfo,
      voiceKeywords,
    });

    return res.status(200).json({ success: true, item });
  } catch (err: unknown) {
    const msg = sanitizeErrorMessage(err, 'Erro ao atualizar produto.');
    const status = msg.includes('não encontrado') ? 404 : 400;
    return res.status(status).json({ success: false, errorMessage: msg });
  }
});

/**
 * DELETE /api/kiosks/:kioskId/menu/:itemId
 * Exclui produto (Exige autenticação de operador gestor + validação obrigatória de PIN do gerente)
 */
operationsRouter.delete('/kiosks/:kioskId/menu/:itemId', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession;
    if (!authSession || !['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: atendentes não têm permissão para excluir itens do cardápio.',
      });
    }

    const { kioskId, itemId } = req.params;

    // 1. Validação mandatória de PIN do Gerente
    const managerPin = (req.headers['x-manager-pin'] as string) || req.body?.managerPin;
    const pinAuth = await operationsStorage.validateManagerPinAction(kioskId, String(managerPin || ''));
    if (!pinAuth.success) {
      const status = pinAuth.locked ? 403 : 401;
      return res.status(status).json({
        success: false,
        errorMessage: pinAuth.errorMessage,
        locked: pinAuth.locked,
        lockedRemainingSeconds: pinAuth.lockedRemainingSeconds,
        remainingAttempts: pinAuth.remainingAttempts,
      });
    }

    const deleted = await operationsStorage.deleteMenuItem(kioskId, itemId);
    if (!deleted) {
      return res.status(404).json({ success: false, errorMessage: 'Produto não encontrado neste quiosque.' });
    }
    return res.status(200).json({ success: true, message: 'Produto excluído com sucesso.' });
  } catch (err: unknown) {
    const msg = sanitizeErrorMessage(err, 'Erro ao excluir produto.');
    const status = msg.includes('não encontrado') ? 404 : 400;
    return res.status(status).json({ success: false, errorMessage: msg });
  }
});

/**
 * POST /api/kiosks/:kioskId/menu/upload-image
 * Upload de imagem (Exige autorização de operador do quiosque)
 */
operationsRouter.post('/kiosks/:kioskId/menu/upload-image', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const { imageData, mimeType } = req.body || {};

    if (!imageData || typeof imageData !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'Dados da imagem (base64) são obrigatórios.' });
    }

    let cleanBase64 = imageData;
    if (cleanBase64.includes(';base64,')) {
      cleanBase64 = cleanBase64.split(';base64,')[1];
    }

    const buffer = Buffer.from(cleanBase64, 'base64');
    const validation = validateImageFile(buffer, mimeType || 'image/jpeg');

    if (!validation.isValid) {
      return res.status(400).json({ success: false, errorMessage: validation.error });
    }

    const imgStorage = ImageStorageFactory.getStorage();
    const result = await imgStorage.saveImage({
      kioskId,
      mimeType: validation.detectedMime,
      buffer,
    });

    return res.status(201).json({
      success: true,
      imageId: result.id,
      imageUrl: result.url,
    });
  } catch (err: unknown) {
    const msg = sanitizeErrorMessage(err, 'Erro ao salvar imagem.');
    return res.status(400).json({ success: false, errorMessage: msg });
  }
});

/**
 * GET /api/kiosks/:kioskId/images/:imageId
 * Entrega pública de imagens de produtos
 */
operationsRouter.get('/kiosks/:kioskId/images/:imageId', async (req: Request, res: Response) => {
  try {
    const { kioskId, imageId } = req.params;
    const imgStorage = ImageStorageFactory.getStorage();
    const img = await imgStorage.getImage(kioskId, imageId);

    if (!img) {
      return res.status(404).send('Imagem não encontrada.');
    }

    if (img.redirectUrl) {
      return res.redirect(img.redirectUrl);
    }

    if (img.data) {
      res.setHeader('Content-Type', img.mimeType);
      res.setHeader('Content-Length', img.data.length);
      res.setHeader('Cache-Control', img.cacheControl || 'public, max-age=86400');
      return res.status(200).send(img.data);
    }

    return res.status(500).send('Erro ao carregar imagem.');
  } catch (err: unknown) {
    return res.status(500).send('Erro ao carregar imagem.');
  }
});

// ============================================================================
// 2. GUARDA-SÓIS E COMANDAS
// ============================================================================

/**
 * GET /api/kiosks/:kioskId/umbrellas/availability
 * Consulta pública e segura de disponibilidade de guarda-sóis na praia (LGPD compliant).
 * Retorna exclusivamente umbrellaNumber e status (Livre/Ocupado), sem qualquer dado pessoal,
 * telefone, nome de cliente, token ou valor financeiro.
 */
operationsRouter.get('/kiosks/:kioskId/umbrellas/availability', async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const cleanKioskId = kioskId ? kioskId.trim() : '';
    if (!cleanKioskId) {
      return res.status(400).json({ success: false, errorMessage: 'ID do quiosque é obrigatório.' });
    }

    const kiosk = await operationsStorage.getKiosk(cleanKioskId);
    if (!kiosk) {
      return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
    }
    if ((kiosk as any).status !== 'ativo') {
      return res.status(403).json({
        success: false,
        reasonCode: 'KIOSK_INACTIVE',
        errorMessage: 'Este quiosque não está ativo no momento.',
      });
    }

    const umbrellas = await operationsStorage.getUmbrellas(cleanKioskId);
    const totalUmbrellas = kiosk.totalUmbrellas || umbrellas.length || 0;

    // Mapa sanitizado estritamente seguro: { umbrellaNumber, status }
    // Um guarda-sol com fechamento já concluído ('cobrado_concluido') é considerado livre
    const availability = umbrellas.map((u) => {
      const isFinalized = u.billClosing?.status === 'cobrado_concluido';
      return {
        umbrellaNumber: u.umbrellaNumber,
        status: u.status === 'Livre' || isFinalized ? ('Livre' as const) : ('Ocupado' as const),
      };
    });

    return res.status(200).json({
      success: true,
      kioskId: cleanKioskId,
      totalUmbrellas,
      availability,
    });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao consultar disponibilidade de guarda-sóis.' });
  }
});

/**
 * GET /api/kiosks/:kioskId/umbrellas
 * Lista de sessões de guarda-sol (Exige autenticação de operador do quiosque)
 */
operationsRouter.get('/kiosks/:kioskId/umbrellas', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const umbrellas = await operationsStorage.getUmbrellas(kioskId);
    return res.status(200).json({
      success: true,
      umbrellas: umbrellas.map((u) => sanitizeUmbrellaForHttp(u, { includeDeviceId: false })),
    });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao carregar guarda-sóis.' });
  }
});

/**
 * GET /api/kiosks/:kioskId/umbrellas/:umbrellaNumber
 * Detalhes de um guarda-sol (Exige operador do quiosque OU cliente daquela comanda)
 */
operationsRouter.get('/kiosks/:kioskId/umbrellas/:umbrellaNumber', async (req: Request, res: Response) => {
  try {
    const { kioskId, umbrellaNumber } = req.params;
    const num = Number(umbrellaNumber);
    if (isNaN(num)) {
      return res.status(400).json({ success: false, errorMessage: 'Número de guarda-sol inválido.' });
    }

    const auth = await resolveAuthContext(req);
    if (auth.operatorBlock && !auth.comandaSession) {
      return res.status(auth.operatorBlock.statusCode).json({
        success: false,
        errorMessage: auth.operatorBlock.errorMessage,
        ...(auth.operatorBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(auth.operatorBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }

    if (auth.operatorAuthInvalid && !auth.comandaSession) {
      return res.status(401).json({
        success: false,
        errorCode: auth.operatorAuthInvalid.reasonCode,
        sessionExpired: auth.operatorAuthInvalid.reasonCode === 'OPERATOR_SESSION_EXPIRED',
        errorMessage: auth.operatorAuthInvalid.errorMessage,
      });
    }

    const isAuthorizedOperator = auth.operatorSession && auth.operatorSession.kioskId === kioskId;
    const isAuthorizedClient = auth.comandaSession &&
      auth.comandaSession.kioskId === kioskId &&
      auth.comandaSession.umbrellaNumber === num;

    if (!isAuthorizedOperator && !isAuthorizedClient) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Acesso não autorizado. É necessário token de comanda ou de operador.',
      });
    }

    const umbrella = await operationsStorage.getUmbrella(kioskId, num);
    if (!umbrella) {
      return res.status(404).json({ success: false, errorMessage: 'Guarda-sol não encontrado.' });
    }
    return res.status(200).json({
      success: true,
      umbrella: sanitizeUmbrellaForHttp(umbrella, {
        includeDeviceId: Boolean(isAuthorizedClient && !isAuthorizedOperator),
      }),
    });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao carregar guarda-sol.' });
  }
});

/**
 * Handler compartilhado exclusivamente de validação pública (somente leitura) de QR Code de guarda-sol.
 * - Verifica assinatura HMAC-SHA256 com timingSafeEqual
 * - Verifica versão do protocolo e versão do QR no banco
 * - Verifica existência e status ativo do quiosque e existência/ativação do guarda-sol
 * - Nunca cria registros automaticamente e nunca expõe PII ou credenciais
 */
async function handlePublicQrValidation(req: Request, res: Response, rawToken: unknown) {
  try {
    const clientIp = getClientIp(req);
    if (
      await enforceOpsRateLimit(
        res,
        `rl:qr_validate:ip:${clientIp}`,
        30,
        60,
        'Muitas solicitações de validação de QR Code em um curto intervalo. Aguarde antes de tentar novamente.',
        { valid: false, reasonCode: 'RATE_LIMIT_EXCEEDED' }
      )
    ) {
      return;
    }

    const result = await qrCodeSecurityService.validateQrToken(rawToken, operationsStorage);
    if (!result.valid) {
      return res.status(result.statusCode).json({
        success: false,
        valid: false,
        reasonCode: result.reasonCode,
        errorMessage: result.errorMessage,
      });
    }

    return res.status(200).json({
      success: true,
      valid: true,
      protocolVersion: result.protocolVersion,
      kiosk: result.kiosk,
      umbrella: result.umbrella,
    });
  } catch (err: unknown) {
    return res.status(500).json({
      success: false,
      valid: false,
      errorMessage: 'Erro interno ao validar o QR Code do guarda-sol.',
    });
  }
}

/**
 * POST /api/qr/validate
 * Endpoint público dedicado exclusivamente à validação segura de token QR.
 */
operationsRouter.post('/qr/validate', async (req: Request, res: Response) => {
  const token = req.body?.token ?? req.body?.qrToken;
  return handlePublicQrValidation(req, res, token);
});

/**
 * GET /api/qr/validate?token=...
 * Endpoint público somente de validação de QR Code via querystring.
 */
operationsRouter.get('/qr/validate', async (req: Request, res: Response) => {
  const token = req.query?.token ?? req.query?.qr ?? req.query?.qrToken;
  return handlePublicQrValidation(req, res, token);
});

/**
 * GET /api/qr/validate/:token
 * Endpoint público somente de validação de QR Code via parâmetro de rota.
 */
operationsRouter.get('/qr/validate/:token', async (req: Request, res: Response) => {
  return handlePublicQrValidation(req, res, req.params.token);
});

/**
 * GET /api/kiosks/:kioskId/umbrellas/:umbrellaNumber/qr-token
 * Emite o token QR assinado com HMAC-SHA256 exclusivamente para operadores autenticados do quiosque.
 */
operationsRouter.get(
  '/kiosks/:kioskId/umbrellas/:umbrellaNumber/qr-token',
  requireOperatorAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;
      if (!authSession || !['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: apenas proprietário, gerente ou supervisor podem emitir QR Codes.',
        });
      }

      const { kioskId, umbrellaNumber } = req.params;
      const num = Number(umbrellaNumber);
      if (!Number.isInteger(num) || num <= 0) {
        return res.status(400).json({ success: false, errorMessage: 'Número de guarda-sol inválido.' });
      }

      const ctx = await operationsStorage.getQrValidationContext({
        kioskId,
        umbrellaNumber: num,
      });

      if (!ctx || !ctx.kioskExists || ctx.kioskDeleted) {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }
      if (ctx.kioskStatus !== 'ativo') {
        return res.status(403).json({ success: false, errorMessage: 'Quiosque não está ativo.' });
      }
      if (!ctx.umbrellaExists || !ctx.umbrellaId) {
        return res.status(404).json({ success: false, errorMessage: 'Guarda-sol não encontrado neste quiosque.' });
      }
      if (!ctx.qrActive) {
        return res.status(403).json({ success: false, errorMessage: 'QR Code deste guarda-sol está desativado.' });
      }

      const token = qrCodeSecurityService.signUmbrellaToken({
        kioskId: ctx.kioskId,
        umbrellaId: ctx.umbrellaId,
        umbrellaNumber: ctx.umbrellaNumber,
        qrVersion: ctx.qrVersion,
      });

      return res.status(200).json({
        success: true,
        token,
        kioskId: ctx.kioskId,
        umbrellaId: ctx.umbrellaId,
        umbrellaNumber: ctx.umbrellaNumber,
        qrVersion: ctx.qrVersion,
        qrActive: true,
      });
    } catch {
      return res.status(500).json({ success: false, errorMessage: 'Erro ao gerar token do QR Code.' });
    }
  }
);

/**
 * PATCH /api/kiosks/:kioskId/umbrellas/:umbrellaNumber/qr-security
 * Permite ao gestor ativar/desativar ou rotacionar a versão do QR Code de um guarda-sol existente.
 */
operationsRouter.patch(
  '/kiosks/:kioskId/umbrellas/:umbrellaNumber/qr-security',
  requireOperatorAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;
      if (!authSession || !['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: apenas proprietário, gerente ou supervisor podem gerenciar segurança do QR Code.',
        });
      }

      if (typeof operationsStorage.updateUmbrellaQrSecurity !== 'function') {
        return res.status(501).json({ success: false, errorMessage: 'Atualização de segurança QR não suportada.' });
      }

      const { kioskId, umbrellaNumber } = req.params;
      const num = Number(umbrellaNumber);
      if (!Number.isInteger(num) || num <= 0) {
        return res.status(400).json({ success: false, errorMessage: 'Número de guarda-sol inválido.' });
      }

      const { qrActive, rotateVersion } = req.body || {};
      const updated = await operationsStorage.updateUmbrellaQrSecurity({
        kioskId,
        umbrellaNumber: num,
        ...(typeof qrActive === 'boolean' ? { qrActive } : {}),
        ...(typeof rotateVersion === 'boolean' ? { rotateVersion } : {}),
      });

      if (!updated || !updated.umbrellaId) {
        return res.status(404).json({ success: false, errorMessage: 'Guarda-sol não encontrado neste quiosque.' });
      }

      const token =
        updated.qrActive !== false
          ? qrCodeSecurityService.signUmbrellaToken({
              kioskId,
              umbrellaId: updated.umbrellaId,
              umbrellaNumber: updated.umbrellaNumber,
              qrVersion: updated.qrVersion ?? 1,
            })
          : null;

      return res.status(200).json({
        success: true,
        umbrellaId: updated.umbrellaId,
        umbrellaNumber: updated.umbrellaNumber,
        qrVersion: updated.qrVersion ?? 1,
        qrActive: updated.qrActive !== false,
        ...(token ? { token } : {}),
      });
    } catch {
      return res.status(500).json({ success: false, errorMessage: 'Erro ao atualizar configuração de segurança do QR Code.' });
    }
  }
);

/**
 * PATCH /api/kiosks/:kioskId/umbrellas/total
 * Persiste a alteração da quantidade de guarda-sóis do quiosque de forma transacional:
 * - Exige sessão autenticada exclusiva de proprietário vinculada ao mesmo quiosque.
 * - Cria novos registros (com umbrella_id e QR v1 ativo) apenas para numerações inéditas.
 * - Preserva integralmente identificadores e QR Codes já existentes, sem duplicar nem invalidar.
 */
operationsRouter.patch(
  '/kiosks/:kioskId/umbrellas/total',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;
      if (!authSession || authSession.role !== 'proprietario') {
        return res.status(403).json({
          success: false,
          errorCode: 'OWNER_ONLY_SETTINGS_ACCESS',
          errorMessage: OWNER_ONLY_SETTINGS_ERROR_MESSAGE,
        });
      }

      if (typeof operationsStorage.updateTotalUmbrellas !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Persistência de quantidade de guarda-sóis não suportada pelo adaptador atual.',
        });
      }

      const { kioskId } = req.params;
      const cleanKioskId = String(kioskId || '').trim();
      const rawTotal = req.body?.totalUmbrellas;
      const totalUmbrellas = typeof rawTotal === 'number' ? rawTotal : Number(rawTotal);

      if (!Number.isInteger(totalUmbrellas) || totalUmbrellas < 1 || totalUmbrellas > 200) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Quantidade de guarda-sóis inválida. Informe um número inteiro entre 1 e 200.',
        });
      }

      const result = await operationsStorage.updateTotalUmbrellas({
        kioskId: cleanKioskId,
        totalUmbrellas,
        performedByOperatorId: authSession.operatorId || authSession.attendantId,
        performedByRole: authSession.role,
      });

      return res.status(200).json({
        success: true,
        kioskId: result.kioskId,
        totalUmbrellas: result.totalUmbrellas,
        createdCount: result.createdCount,
        umbrellas: result.umbrellas.map((u) => sanitizeUmbrellaForHttp(u, { includeDeviceId: false })),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '';
      if (message === 'QUIOSQUE_NAO_ENCONTRADO') {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }
      if (message === 'QUANTIDADE_GUARDA_SOIS_INVALIDA') {
        return res.status(400).json({
          success: false,
          errorMessage: 'Quantidade de guarda-sóis inválida. Informe um número inteiro entre 1 e 200.',
        });
      }
      if (message.startsWith('COMANDAS_ATIVAS_ACIMA_DO_LIMITE:')) {
        const highestNum = message.split(':')[1] || '';
        return res.status(409).json({
          success: false,
          errorMessage: `Não é possível reduzir a quantidade enquanto o Guarda-Sol #${highestNum} estiver com comanda aberta. Encerre ou libere a comanda primeiro.`,
        });
      }
      return res.status(500).json({
        success: false,
        errorMessage: 'Erro ao salvar a quantidade de guarda-sóis no servidor.',
      });
    }
  }
);

/**
 * GET /api/comandas/my-active
 * Retorna a comanda ativa associada ao dispositivo do cliente (por deviceId)
 * Permite que o app do cliente recupere com segurança sua comanda ativa no recarregamento sem expor dados públicos de outros clientes
 */
operationsRouter.get('/comandas/my-active', async (req: Request, res: Response) => {
  try {
    const rawToken = sessionService.extractBearerToken(req, 'x-comanda-token') ||
                     sessionService.extractBearerToken(req, 'x-operator-token');

    if (rawToken) {
      const opCheck = sessionService.verifyOperatorToken(rawToken);
      if (opCheck.isValid) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: token de operador não pode ser utilizado como token de cliente.',
        });
      }
    }

    const auth = await resolveAuthContext(req);

    // Caso 1: Token de operador fornecido (não permitido para consultar comanda de cliente)
    if (auth.operatorSession) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: token de operador não pode ser utilizado como token de cliente.',
      });
    }

    // Caso 2: Nenhuma comanda autenticada ou token inválido/expirado
    if (!auth.comandaSession) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Autenticação de comanda necessária. Faça o check-in no guarda-sol para obter o token de sessão.',
      });
    }

    // Caso 3: Token de comanda autêntico e assinado criptograficamente
    const { kioskId, umbrellaNumber, phoneHash } = auth.comandaSession;

    if (await respondIfCustomerRestricted(res, { phoneHash, kioskId, umbrellaNumber })) {
      return;
    }

    const umbrella = await operationsStorage.getUmbrella(kioskId, umbrellaNumber);
    if (!umbrella || umbrella.status === 'Livre') {
      const closedReceipt = operationsStorage.getLatestClosedReceipt
        ? await operationsStorage.getLatestClosedReceipt({ kioskId, umbrellaNumber, phoneHash })
        : null;

      return res.status(200).json({
        success: true,
        activeComanda: null,
        closedReceipt: sanitizeClosedReceiptForHttp(closedReceipt),
      });
    }

    // Validação do hash do telefone da comanda ativa contra o hash do token (sem expor telefone bruto)
    const currentPhoneHash =
      typeof operationsStorage.getUmbrellaPhoneHash === 'function'
        ? await operationsStorage.getUmbrellaPhoneHash(kioskId, umbrellaNumber)
        : umbrella.customerPhone && !umbrella.customerPhone.includes('*')
        ? crypto.createHash('sha256').update(umbrella.customerPhone.replace(/\D/g, '')).digest('hex')
        : null;

    if (currentPhoneHash && currentPhoneHash !== phoneHash) {
      // Se a comanda do guarda-sol agora pertence a outro cliente, confere se o chamador possui um extrato encerrado anterior
      const closedReceipt = operationsStorage.getLatestClosedReceipt
        ? await operationsStorage.getLatestClosedReceipt({ kioskId, umbrellaNumber, phoneHash })
        : null;
      if (closedReceipt) {
        return res.status(200).json({
          success: true,
          activeComanda: null,
          closedReceipt: sanitizeClosedReceiptForHttp(closedReceipt),
        });
      }
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: a comanda deste guarda-sol foi alterada ou pertence a outro cliente.',
      });
    }

    let closedReceipt = null;
    if (umbrella.billClosing?.status === 'cobrado_concluido' && operationsStorage.getLatestClosedReceipt) {
      closedReceipt = await operationsStorage.getLatestClosedReceipt({ kioskId, umbrellaNumber, phoneHash });
    }

    const attendantCall =
      typeof operationsStorage.getActiveComandaAttendantCall === 'function'
        ? await operationsStorage.getActiveComandaAttendantCall({
            kioskId,
            umbrellaNumber,
            activeSaleId: umbrella.activeSaleId || null,
            phoneHash: phoneHash || null,
          })
        : null;

    const sanitizedUmbrella = sanitizeUmbrellaForHttp(umbrella, { includeDeviceId: true });
    if (
      umbrella.billClosing?.status !== 'cobrado_concluido' &&
      typeof operationsStorage.getOwnerComandaPinIfHasOrder === 'function'
    ) {
      const ownerComandaPin = await operationsStorage.getOwnerComandaPinIfHasOrder({
        kioskId,
        umbrellaNumber,
        phoneHash,
        activeSaleId: umbrella.activeSaleId || null,
      });
      if (ownerComandaPin) {
        sanitizedUmbrella.securityCode = ownerComandaPin;
      }
    }

    const rawTokenCheck = rawToken ? sessionService.verifyComandaToken(rawToken) : null;
    const tokenUmbrellaNumber =
      rawTokenCheck && rawTokenCheck.isValid && rawTokenCheck.payload
        ? Number(rawTokenCheck.payload.umbrellaNumber)
        : umbrellaNumber;
    const wasTransferred = tokenUmbrellaNumber !== umbrellaNumber;
    const refreshedComandaToken = wasTransferred
      ? sessionService.createComandaToken({
          kioskId,
          umbrellaNumber,
          phoneHash,
          activeSaleId: umbrella.activeSaleId || auth.comandaSession.activeSaleId,
        })
      : undefined;

    return res.status(200).json({
      success: true,
      activeComanda: {
        kioskId,
        umbrella: sanitizedUmbrella,
        attendantCall,
        ...(wasTransferred ? { transferredFromUmbrellaNumber: tokenUmbrellaNumber } : {}),
      },
      ...(refreshedComandaToken ? { comandaToken: refreshedComandaToken } : {}),
      closedReceipt: sanitizeClosedReceiptForHttp(closedReceipt),
    });
  } catch (err) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao consultar comanda ativa autenticada.' });
  }
});

/**
 * POST /api/comandas/call-attendant
 * Cria chamado de presença ("Chamar atendente") vinculado exclusivamente aos dados autenticados no servidor
 * (comandaToken -> kioskId, umbrellaNumber, customer_name persistido no banco).
 * Impede chamados duplicados pendentes para o mesmo guarda-sol.
 */
operationsRouter.post('/comandas/call-attendant', async (req: Request, res: Response) => {
  try {
    const rawToken =
      sessionService.extractBearerToken(req, 'x-comanda-token') ||
      sessionService.extractBearerToken(req, 'x-operator-token');

    if (rawToken) {
      const opCheck = sessionService.verifyOperatorToken(rawToken);
      if (opCheck.isValid) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: token de operador não pode abrir chamado em nome do cliente.',
        });
      }
    }

    const auth = await resolveAuthContext(req);
    if (auth.operatorSession) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: token de operador não pode abrir chamado em nome do cliente.',
      });
    }

    if (!auth.comandaSession) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Autenticação de comanda obrigatória para chamar um atendente.',
      });
    }

    const { kioskId: sessionKioskId, umbrellaNumber: sessionUmbrellaNumber, phoneHash } = auth.comandaSession;

    if (
      await respondIfCustomerRestricted(res, {
        phoneHash,
        kioskId: sessionKioskId,
        umbrellaNumber: sessionUmbrellaNumber,
      })
    ) {
      return;
    }

    const requestedKioskId =
      typeof req.body?.kioskId === 'string' && req.body.kioskId.trim()
        ? req.body.kioskId.trim()
        : null;
    if (requestedKioskId && requestedKioskId !== sessionKioskId) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: comanda não pertence ao quiosque informado.',
      });
    }

    if (req.body?.umbrellaNumber !== undefined && req.body?.umbrellaNumber !== null && req.body?.umbrellaNumber !== '') {
      const requestedUmbrella = Number(req.body.umbrellaNumber);
      if (!Number.isInteger(requestedUmbrella) || requestedUmbrella !== sessionUmbrellaNumber) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: comanda não pertence ao guarda-sol informado.',
        });
      }
    }

    const activeCheck = await ensureKioskActiveForCommercialOperation(sessionKioskId);
    if (!activeCheck.allowed) {
      return res.status(activeCheck.statusCode).json({
        success: false,
        reasonCode: activeCheck.reasonCode,
        errorMessage: activeCheck.errorMessage,
      });
    }

    if (typeof operationsStorage.createAttendantCall !== 'function') {
      return res.status(501).json({
        success: false,
        errorMessage: 'Funcionalidade Chamar atendente indisponível no adaptador atual.',
      });
    }

    const result = await operationsStorage.createAttendantCall({
      kioskId: sessionKioskId,
      umbrellaNumber: sessionUmbrellaNumber,
      phoneHash,
    });

    if (result.alreadyInProgress) {
      return res.status(409).json({
        success: false,
        reasonCode: 'CALL_ALREADY_IN_PROGRESS',
        errorMessage: 'Já existe um atendimento em andamento para este guarda-sol. Aguarde o encerramento do chamado atual.',
        call: result.call,
      });
    }

    return res.status(result.alreadyPending ? 200 : 201).json({
      success: true,
      alreadyPending: result.alreadyPending,
      call: result.call,
    });
  } catch (err: any) {
    const rawMsg = String(err?.message || '');
    if (rawMsg.includes('COMANDA_PERTENCE_OUTRO_CLIENTE')) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: a comanda deste guarda-sol pertence a outro cliente.',
      });
    }
    if (rawMsg.includes('COMANDA_NAO_ATIVA')) {
      return res.status(409).json({
        success: false,
        errorMessage: 'Não há comanda ativa neste guarda-sol para chamar um atendente.',
      });
    }
    if (rawMsg.includes('QUIOSQUE_NAO_ENCONTRADO')) {
      return res.status(404).json({
        success: false,
        errorMessage: 'Quiosque não encontrado.',
      });
    }
    if (rawMsg.includes('QUIOSQUE_INATIVO')) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Este quiosque não está ativo no momento.',
      });
    }
    return res.status(400).json({
      success: false,
      errorMessage: sanitizeErrorMessage(err, 'Erro ao enviar chamado para o atendente.'),
    });
  }
});

/**
 * POST /api/kiosks/:kioskId/attendant-calls/:callId/accept
 * Aceite atômico de chamado de presença pelo primeiro atendente/operador ativo do quiosque.
 * Identificação do atendente é extraída exclusivamente do operatorSession autenticado.
 */
operationsRouter.post(
  '/kiosks/:kioskId/attendant-calls/:callId/accept',
  requireOperatorAuth,
  async (req: Request, res: Response) => {
    try {
      const cleanKioskId = String(req.params.kioskId || '').trim();
      const cleanCallId = String(req.params.callId || '').trim();
      const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;

      if (!authSession || authSession.kioskId !== cleanKioskId) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: operador não possui autorização para atender chamados de outro quiosque.',
        });
      }

      if (typeof operationsStorage.acceptAttendantCall !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Aceite de chamados indisponível no adaptador atual.',
        });
      }

      const attendantId = authSession.attendantId || authSession.operatorId || 'operador';
      const attendantName = String(authSession.name || '').trim() || 'Atendente';

      const outcome = await operationsStorage.acceptAttendantCall({
        kioskId: cleanKioskId,
        callId: cleanCallId,
        attendantId,
        attendantName,
      });

      if (!outcome.success) {
        return res.status(outcome.statusCode).json({
          success: false,
          errorCode: outcome.reasonCode,
          reasonCode: outcome.reasonCode,
          errorMessage: outcome.errorMessage || 'Chamado não disponível para aceite.',
          ...(outcome.oldestPendingCallId ? { oldestPendingCallId: outcome.oldestPendingCallId } : {}),
          ...(outcome.call ? { call: outcome.call } : {}),
        });
      }

      return res.status(200).json({
        success: true,
        call: outcome.call,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao aceitar chamado do cliente.'),
      });
    }
  }
);

/**
 * POST /api/kiosks/:kioskId/attendant-calls/:callId/close
 * Encerramento individual de chamado em andamento.
 * Somente o atendente responsável (ou proprietário/gerente do quiosque) pode encerrar.
 */
operationsRouter.post(
  '/kiosks/:kioskId/attendant-calls/:callId/close',
  requireOperatorAuth,
  async (req: Request, res: Response) => {
    try {
      const cleanKioskId = String(req.params.kioskId || '').trim();
      const cleanCallId = String(req.params.callId || '').trim();
      const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;

      if (!authSession || authSession.kioskId !== cleanKioskId) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: operador não possui autorização para encerrar chamados de outro quiosque.',
        });
      }

      if (typeof operationsStorage.closeAttendantCall !== 'function') {
        return res.status(501).json({
          success: false,
          errorMessage: 'Encerramento de chamados indisponível no adaptador atual.',
        });
      }

      const actorId = authSession.attendantId || authSession.operatorId || 'operador';
      const actorName = String(authSession.name || '').trim() || 'Atendente';
      const allowManagerOverride = ['proprietario', 'gerente'].includes(authSession.role);

      const outcome = await operationsStorage.closeAttendantCall({
        kioskId: cleanKioskId,
        callId: cleanCallId,
        closedByAttendantId: actorId,
        closedByName: actorName,
        allowManagerOverride,
      });

      if (!outcome.success) {
        return res.status(outcome.statusCode).json({
          success: false,
          errorCode: outcome.reasonCode,
          reasonCode: outcome.reasonCode,
          errorMessage: outcome.errorMessage || 'Não foi possível encerrar o chamado.',
          ...(outcome.call ? { call: outcome.call } : {}),
        });
      }

      return res.status(200).json({
        success: true,
        call: outcome.call,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao encerrar chamado do cliente.'),
      });
    }
  }
);

/**
 * GET /api/comandas/receipt/latest
 * Retorna o extrato imutável da conta encerrada e paga do cliente
 * - Somente leitura
 * - Vinculado exclusivamente à comanda e ao cliente autorizado via token/phoneHash
 * - Retorna 401 se não autenticado
 * - Retorna 403 se tentar acessar recibo de outro cliente ou quiosque
 * - Retorna 404 se não houver recibo encerrado para este cliente
 */
operationsRouter.get('/comandas/receipt/latest', async (req: Request, res: Response) => {
  try {
    const rawToken = sessionService.extractBearerToken(req, 'x-comanda-token') ||
                     sessionService.extractBearerToken(req, 'x-operator-token');

    if (rawToken) {
      const opCheck = sessionService.verifyOperatorToken(rawToken);
      if (opCheck.isValid) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: token de operador não pode ser utilizado como token de cliente.',
        });
      }
    }

    const auth = await resolveAuthContext(req);
    if (!auth.comandaSession) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Autenticação necessária para consultar o extrato da conta.',
      });
    }

    const { kioskId, umbrellaNumber, phoneHash } = auth.comandaSession;

    if (await respondIfCustomerRestricted(res, { phoneHash, kioskId, umbrellaNumber })) {
      return;
    }

    if (!operationsStorage.getLatestClosedReceipt) {
      return res.status(501).json({ success: false, errorMessage: 'Armazenamento de recibos não suportado.' });
    }

    const receipt = await operationsStorage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber,
      phoneHash,
    });

    if (!receipt) {
      return res.status(404).json({
        success: false,
        errorMessage: 'Nenhum extrato finalizado encontrado para esta sessão.',
      });
    }

    // Validação estrita de isolamento de titularidade
    if (receipt.phoneHash && receipt.phoneHash !== phoneHash) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: este extrato pertence a outro cliente.',
      });
    }

    return res.status(200).json({
      success: true,
      receipt: sanitizeClosedReceiptForHttp(receipt),
    });
  } catch (err) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao consultar extrato da comanda.' });
  }
});

/**
 * POST /api/comandas/checkin

 * Abre ou confirma a comanda de um guarda-sol com dados do cliente e verificação OTP obrigatória
 * - Valida prova de verificação exclusivamente com o serviço de segurança do servidor
 * - Confere que o telefone informado coincide com o telefone verificado no token
 * - Impede tomada indevida de guarda-sol ocupado (retorna 409 Conflict)
 * - NUNCA devolve o securityCode (PIN) no JSON de resposta
 * - Emite token assinado criptograficamente (comandaToken) para o cliente
 */
operationsRouter.post('/comandas/checkin', async (req: Request, res: Response) => {
  try {
    const clientIp = getClientIp(req);
    if (
      await enforceOpsRateLimit(
        res,
        `rl:comanda_checkin:ip:${clientIp}`,
        20,
        60,
        'Muitas tentativas de check-in em um curto intervalo. Aguarde antes de tentar novamente.'
      )
    ) {
      return;
    }

    const {
      kioskId,
      umbrellaNumber,
      qrToken,
      customerName,
      customerPhone,
      customerCpf,
      securityCode,
      peopleCount,
      limitMode,
      spendingLimit,
      customerPhoneProof,
      customerEmail,
      customerEmailProof,
      registeredDeviceId,
      registeredDeviceLabel,
    } = req.body || {};

    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'ID do quiosque é obrigatório.' });
    }

    const normalizedKioskId = kioskId.trim();
    const num = Number(umbrellaNumber);
    if (!Number.isInteger(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'Número do guarda-sol inválido.' });
    }

    // Se um token QR assinado foi informado (ou campo presente), valida criptograficamente contra o banco oficial
    const hasQrTokenField = req.body && Object.prototype.hasOwnProperty.call(req.body, 'qrToken') && qrToken !== undefined && qrToken !== null;
    if (hasQrTokenField) {
      const qrCheck = await qrCodeSecurityService.validateQrToken(qrToken, operationsStorage);
      if (!qrCheck.valid) {
        return res.status(qrCheck.statusCode).json({
          success: false,
          reasonCode: qrCheck.reasonCode,
          errorMessage: qrCheck.errorMessage,
        });
      }

      if (qrCheck.kiosk.id !== normalizedKioskId || qrCheck.umbrella.umbrellaNumber !== num) {
        return res.status(403).json({
          success: false,
          reasonCode: 'QR_CONTEXT_MISMATCH',
          errorMessage: 'Identificação do quiosque ou guarda-sol diverge do QR Code assinado.',
        });
      }
    } else {
      // Mesmo sem qrToken, verifica no banco oficial que o quiosque existe, está ativo e o guarda-sol está cadastrado (nunca cria automaticamente)
      const ctxRecord = await operationsStorage.getQrValidationContext({
        kioskId: normalizedKioskId,
        umbrellaNumber: num,
      });

      if (!ctxRecord || !ctxRecord.kioskExists || ctxRecord.kioskDeleted) {
        return res.status(404).json({
          success: false,
          reasonCode: 'KIOSK_NOT_FOUND',
          errorMessage: 'Quiosque não encontrado ou foi removido.',
        });
      }

      if (ctxRecord.kioskStatus !== 'ativo') {
        return res.status(403).json({
          success: false,
          reasonCode: 'KIOSK_INACTIVE',
          errorMessage: 'Este quiosque não está ativo no momento.',
        });
      }

      const maxUmbrellas = Number(ctxRecord.totalUmbrellas || 0);
      if (!ctxRecord.umbrellaExists && (maxUmbrellas <= 0 || num > maxUmbrellas)) {
        return res.status(404).json({
          success: false,
          reasonCode: 'UMBRELLA_NOT_FOUND',
          errorMessage: `Guarda-sol #${num} não está cadastrado neste quiosque.`,
        });
      }
    }

    if (!customerPhone || typeof customerPhone !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'Telefone do cliente é obrigatório para check-in.' });
    }

    const cleanCustomerPhone = customerPhone.replace(/\D/g, '');
    if (cleanCustomerPhone.length < 10 || cleanCustomerPhone.length > 11) {
      return res.status(400).json({ success: false, errorMessage: 'Número de telefone inválido. Informe DDD + 8 ou 9 dígitos.' });
    }
    const expectedPhoneHash = crypto.createHash('sha256').update(cleanCustomerPhone).digest('hex');

    // EXIGÊNCIA ESTRITA DE VERIFICAÇÃO DE TELEFONE
    if (!customerPhoneProof || typeof customerPhoneProof !== 'object' || !customerPhoneProof.serverSignature) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Acesso negado: prova de verificação de telefone (OTP) obrigatória.',
      });
    }

    // Validação estrita do token do servidor contra forjamento, expiração e desvio de contexto
    const check = serverVerificationService.validateServerToken(customerPhoneProof, 'cliente', String(num));
    if (!check.isValid || !check.payload) {
      return res.status(403).json({
        success: false,
        errorMessage: `Acesso negado: prova de verificação inválida (${check.reason || 'dados não conferem'}).`,
      });
    }

    // Confere se o telefone do token corresponde exatamente ao telefone do check-in
    if (check.payload.contactHash !== expectedPhoneHash) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: o telefone informado não corresponde ao número verificado no token.',
      });
    }

    // CPF opcional no check-in: se informado, valida formato e calcula hash SHA-256 (nunca armazena CPF bruto)
    let customerCpfHash: string | null = null;
    if (typeof customerCpf === 'string' && customerCpf.trim()) {
      if (!isValidCpfDigits(customerCpf)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'CPF informado inválido. Verifique os 11 dígitos.',
        });
      }
      customerCpfHash = hashIdentifier(normalizeCpfDigits(customerCpf));
    }

    // Bloqueio / Suspensão global (validação obrigatória no backend independente de quiosque, QR ou dispositivo)
    if (
      await respondIfCustomerRestricted(res, {
        phone: customerPhone.trim(),
        phoneHashes: [expectedPhoneHash, check.payload.contactHash],
        cpfHash: customerCpfHash,
      })
    ) {
      return;
    }

    // Se o cliente não forneceu PIN de 4 dígitos, gera um aleatório seguro (NUNCA usa 4321 fixo)
    const pin = securityCode && /^\d{4}$/.test(String(securityCode).trim())
      ? String(securityCode).trim()
      : crypto.randomInt(1000, 10000).toString();

    // Bloqueio definitivo: cliente com comanda ativa não pode trocar de guarda-sol,
    // mas pode retomar legitimamente a sua própria comanda no mesmo guarda-sol mediante OTP válido
    const ACTIVE_LOCK_MESSAGE =
      'Seu guarda-sol já está vinculado. Para mudar de lugar, solicite ajuda ao atendente.';
    const auth = await resolveAuthContext(req);
    if (
      auth.comandaSession &&
      auth.comandaSession.phoneHash &&
      auth.comandaSession.phoneHash === expectedPhoneHash &&
      auth.comandaSession.kioskId !== normalizedKioskId
    ) {
      const sessionKioskId = auth.comandaSession.kioskId;
      const sessionUmbrellaNumber = Number(auth.comandaSession.umbrellaNumber);
      const existingSessionUmbrella = await operationsStorage.getUmbrella(
        sessionKioskId,
        sessionUmbrellaNumber
      );
      const sessionPhoneHashDb =
        existingSessionUmbrella && typeof operationsStorage.getUmbrellaPhoneHash === 'function'
          ? await operationsStorage.getUmbrellaPhoneHash(sessionKioskId, sessionUmbrellaNumber)
          : null;
      const activeSaleMatches =
        !auth.comandaSession.activeSaleId ||
        !existingSessionUmbrella?.activeSaleId ||
        auth.comandaSession.activeSaleId === existingSessionUmbrella.activeSaleId;
      const dbOwnerMatches = !sessionPhoneHashDb || sessionPhoneHashDb === expectedPhoneHash;

      if (
        existingSessionUmbrella &&
        existingSessionUmbrella.status !== 'Livre' &&
        existingSessionUmbrella.billClosing?.status !== 'cobrado_concluido' &&
        activeSaleMatches &&
        dbOwnerMatches
      ) {
        return res.status(409).json({
          success: false,
          reasonCode: 'ACTIVE_COMANDA_LOCKED',
          currentUmbrellaNumber: existingSessionUmbrella.umbrellaNumber,
          errorMessage: ACTIVE_LOCK_MESSAGE,
        });
      }
    }

    let savedSession: UmbrellaSession;
    let resumed = false;
    try {
      const openParams = {
        kioskId: normalizedKioskId,
        umbrellaNumber: num,
        customerName: (customerName || 'Cliente').trim(),
        customerPhone: customerPhone.trim(),
        securityCode: pin,
        peopleCount: Number(peopleCount) || 2,
        limitMode: (limitMode === 'total' ? 'total' : 'per_person') as 'total' | 'per_person',
        spendingLimit: Number(spendingLimit) || 150,
        customerPhoneProof,
        customerEmail: customerEmail || undefined,
        customerEmailProof: customerEmailProof || undefined,
        registeredDeviceId: registeredDeviceId || undefined,
        registeredDeviceLabel: registeredDeviceLabel || undefined,
        isContinuationAuthorized: false,
        requireRegisteredContext: true,
        allowSamePhoneResumption: true,
        customerCpfHash,
      };

      if (typeof operationsStorage.openOrResumeComandaAtomic === 'function') {
        const atomicResult = await operationsStorage.openOrResumeComandaAtomic(openParams);
        savedSession = atomicResult.umbrella;
        resumed = atomicResult.resumed;
      } else {
        if (typeof operationsStorage.findActiveUmbrellaByPhoneHash === 'function') {
          const existingByPhone = await operationsStorage.findActiveUmbrellaByPhoneHash(
            normalizedKioskId,
            expectedPhoneHash,
            num
          );
          if (existingByPhone && Number(existingByPhone.umbrellaNumber) !== num) {
            return res.status(409).json({
              success: false,
              reasonCode: 'ACTIVE_COMANDA_LOCKED',
              currentUmbrellaNumber: existingByPhone.umbrellaNumber,
              errorMessage: ACTIVE_LOCK_MESSAGE,
            });
          }
        }
        savedSession = await operationsStorage.openComandaAtomic(openParams);
      }
    } catch (atomicErr: any) {
      if (atomicErr?.message === 'COMANDA_ATIVA_EXISTENTE') {
        return res.status(409).json({
          success: false,
          reasonCode: 'ACTIVE_COMANDA_LOCKED',
          currentUmbrellaNumber: atomicErr?.currentUmbrellaNumber,
          errorMessage: ACTIVE_LOCK_MESSAGE,
        });
      }
      if (atomicErr?.message === 'ESTE_GUARDA_SOL_JA_ESTA_OCUPADO') {
        return res.status(409).json({
          success: false,
          reasonCode: 'UMBRELLA_OCCUPIED',
          errorMessage: 'Este guarda-sol acabou de ser registrado por outro cliente.',
        });
      }
      if (atomicErr?.message === 'QUIOSQUE_NAO_ENCONTRADO') {
        return res.status(404).json({
          success: false,
          reasonCode: 'KIOSK_NOT_FOUND',
          errorMessage: 'Quiosque não encontrado ou foi removido.',
        });
      }
      if (atomicErr?.message === 'QUIOSQUE_INATIVO') {
        return res.status(403).json({
          success: false,
          reasonCode: 'KIOSK_INACTIVE',
          errorMessage: 'Este quiosque não está ativo no momento.',
        });
      }
      if (atomicErr?.message === 'GUARDA_SOL_NAO_CADASTRADO') {
        return res.status(404).json({
          success: false,
          reasonCode: 'UMBRELLA_NOT_FOUND',
          errorMessage: `Guarda-sol #${num} não está cadastrado neste quiosque.`,
        });
      }
      throw atomicErr;
    }

    // Emite token oficial assinado de sessão para o cliente desta comanda (preservando activeSaleId na retomada)
    const comandaToken = sessionService.createComandaToken({
      kioskId: normalizedKioskId,
      umbrellaNumber: num,
      phoneHash: expectedPhoneHash,
      activeSaleId: savedSession.activeSaleId,
    });

    // Mascaramento para proteção de privacidade (LGPD)
    const maskedPhone = maskPhone(cleanCustomerPhone);

    // DTO sanitizado: NUNCA inclui securityCode (exceto se retomada com pedido existente), qrCodeHash, provas OTP ou chaves internas
    const publicUmbrella: Record<string, any> = {
      umbrellaId: savedSession.umbrellaId,
      umbrellaNumber: num,
      qrVersion: savedSession.qrVersion,
      qrActive: savedSession.qrActive,
      status: savedSession.status,
      customerName: savedSession.customerName,
      customerPhone: maskedPhone,
      customerPhoneMasked: maskedPhone,
      registeredDeviceId: savedSession.registeredDeviceId,
      registeredDeviceLabel: savedSession.registeredDeviceLabel,
      peopleCount: savedSession.peopleCount,
      limitMode: savedSession.limitMode,
      spendingLimit: savedSession.spendingLimit,
      checkInTime: savedSession.checkInTime,
      customerPhoneVerified: true,
      ...(savedSession.billClosing ? { billClosing: savedSession.billClosing } : {}),
      activeSaleId: savedSession.activeSaleId,
    };

    if (
      resumed &&
      savedSession.billClosing?.status !== 'cobrado_concluido' &&
      typeof operationsStorage.getOwnerComandaPinIfHasOrder === 'function'
    ) {
      const ownerComandaPin = await operationsStorage.getOwnerComandaPinIfHasOrder({
        kioskId: normalizedKioskId,
        umbrellaNumber: num,
        phoneHash: expectedPhoneHash,
        activeSaleId: savedSession.activeSaleId || null,
      });
      if (ownerComandaPin) {
        publicUmbrella.securityCode = ownerComandaPin;
      }
    }

    return res.status(200).json({
      success: true,
      resumed,
      message: resumed ? 'Comanda retomada com sucesso.' : 'Comanda aberta com sucesso.',
      umbrella: publicUmbrella,
      comandaToken,
    });
  } catch (err: unknown) {
    console.error('[API Check-in Error]', sanitizeErrorMessage(err));
    return res.status(500).json({ success: false, errorMessage: 'Erro ao abrir comanda.' });
  }
});

// ============================================================================
// 3. PEDIDOS (AUTENTICAÇÃO RIGOROSA E ISOLAMENTO)
// ============================================================================

/**
 * GET /api/orders
 * Retorna pedidos protegidos:
 * - Operador do quiosque: vê todos os pedidos do seu quiosque
 * - Cliente: vê EXCLUSIVAMENTE os pedidos da sua própria comanda (não vaza outros guarda-sóis)
 * - Usuário não autenticado: HTTP 401
 */
operationsRouter.get('/orders', async (req: Request, res: Response) => {
  try {
    const kioskId = req.query.kioskId as string;
    if (!kioskId) {
      return res.status(400).json({ success: false, errorMessage: 'Parâmetro "kioskId" é obrigatório.' });
    }

    const auth = await resolveAuthContext(req, { allowDelinquencyFinancialReadAccess: true });
    if (auth.operatorBlock && !auth.comandaSession) {
      return res.status(auth.operatorBlock.statusCode).json({
        success: false,
        errorMessage: auth.operatorBlock.errorMessage,
        ...(auth.operatorBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(auth.operatorBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }

    // Caso 1: Operador do quiosque autenticado (NUNCA recebe deliveryPin)
    if (auth.operatorSession && auth.operatorSession.kioskId === kioskId.trim()) {
      const since = req.query.since ? Number(req.query.since) : undefined;
      const umbrellaQuery = req.query.umbrellaNumber ? Number(req.query.umbrellaNumber) : undefined;

      let orders = await operationsStorage.getOrders(kioskId.trim(), since, false);
      if (umbrellaQuery && !isNaN(umbrellaQuery)) {
        orders = orders.filter((o) => o.umbrellaNumber === umbrellaQuery);
      }

      return res.status(200).json({
        success: true,
        orders,
        serverTime: Date.now(),
      });
    }

    // Caso 2: Cliente com sessão de comanda válida (recebe deliveryPin EXCLUSIVAMENTE para seus próprios pedidos ativos)
    if (auth.comandaSession) {
      if (auth.comandaSession.kioskId !== kioskId.trim()) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: sua comanda pertence a outro quiosque.',
        });
      }

      if (
        await respondIfCustomerRestricted(res, {
          phoneHash: auth.comandaSession.phoneHash,
          kioskId: auth.comandaSession.kioskId,
          umbrellaNumber: auth.comandaSession.umbrellaNumber,
        })
      ) {
        return;
      }

      const since = req.query.since ? Number(req.query.since) : undefined;
      // FORÇA o umbrellaNumber para o número autorizado da sessão (ignora adulteração na query)
      const authorizedUmbrella = auth.comandaSession.umbrellaNumber;

      const clientOrders = await operationsStorage.getOrders(kioskId.trim(), since, true, authorizedUmbrella);

      return res.status(200).json({
        success: true,
        orders: clientOrders,
        serverTime: Date.now(),
      });
    }

    // Caso 3: Não autenticado
    return res.status(401).json({
      success: false,
      errorMessage: 'Acesso não autorizado. Forneça uma sessão válida de comanda ou de operador.',
    });
  } catch (err: unknown) {
    return res.status(500).json({ success: false, errorMessage: 'Erro ao buscar pedidos.' });
  }
});

/**
 * POST /api/orders
 * Criação atômica de pedido:
 * - Exige sessão válida de comanda de cliente
 * - Impede cliente de enviar pedido para guarda-sol alheio (amarra ao umbrella da sessão)
 */
operationsRouter.post('/orders', async (req: Request, res: Response) => {
  try {
    const clientIp = getClientIp(req);
    if (
      await enforceOpsRateLimit(
        res,
        `rl:orders_create:ip:${clientIp}`,
        60,
        60,
        'Limite de criação de pedidos excedido temporariamente. Aguarde alguns segundos antes de enviar novos pedidos.'
      )
    ) {
      return;
    }

    const {
      kioskId,
      umbrellaNumber,
      menuItemId,
      quantity,
      notes,
      orderedVia,
      clientRequestId,
    } = req.body || {};

    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    // Autenticação obrigatória da comanda
    const auth = await resolveAuthContext(req);
    if (auth.operatorBlock && !auth.comandaSession) {
      return res.status(auth.operatorBlock.statusCode).json({
        success: false,
        errorMessage: auth.operatorBlock.errorMessage,
        ...(auth.operatorBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(auth.operatorBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }
    if (!auth.comandaSession && !auth.operatorSession) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Acesso não autorizado: a comanda deste guarda-sol não está aberta ou autenticada.',
      });
    }

    // Se for cliente, amarra estritamente ao quiosque e guarda-sol da sessão
    let num = Number(umbrellaNumber);
    if (auth.comandaSession) {
      if (auth.comandaSession.kioskId !== kioskId.trim()) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: sua comanda não pertence a este quiosque.',
        });
      }
      // Sobrescreve com o guarda-sol legítimo do token criptográfico
      num = auth.comandaSession.umbrellaNumber;
      if (
        await respondIfCustomerRestricted(res, {
          phoneHash: auth.comandaSession.phoneHash,
          kioskId: auth.comandaSession.kioskId,
          umbrellaNumber: num,
        })
      ) {
        return;
      }
    } else if (auth.operatorSession) {
      if (auth.operatorSession.kioskId !== kioskId.trim()) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Operador não autorizado para este quiosque.',
        });
      }
    }

    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    if (!menuItemId || typeof menuItemId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'menuItemId é obrigatório.' });
    }

    const qty = Number(quantity);
    if (isNaN(qty) || qty <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'Quantidade deve ser no mínimo 1.' });
    }

    const via = orderedVia === 'Voz' ? 'Voz' : 'Teclado';

    let sanitizedNotes = '';
    if (notes !== undefined && notes !== null) {
      if (typeof notes !== 'string') {
        return res.status(400).json({ success: false, errorMessage: 'Observação do item inválida.' });
      }
      const trimmedNotes = notes.trim();
      if (trimmedNotes.length > 200) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Observação do item excede o limite máximo de 200 caracteres.',
        });
      }
      // Sanitização básica contra injeção de HTML / scripts
      sanitizedNotes = trimmedNotes
        .replace(/[<>]/g, '')
        .replace(/javascript:/gi, '')
        .trim();
    }

    let placedByOperatorId: string | undefined = undefined;
    let placedByOperatorName: string | undefined = undefined;
    let originDeviceId: string | undefined = undefined;

    if (auth.operatorSession) {
      placedByOperatorId = auth.operatorSession.attendantId || auth.operatorSession.operatorId;
      placedByOperatorName = auth.operatorSession.name || undefined;
      originDeviceId = auth.operatorSession.deviceId || undefined;
    }

    const activeCheck = await ensureKioskActiveForCommercialOperation(kioskId.trim());
    if (!activeCheck.allowed) {
      return res.status(activeCheck.statusCode).json({
        success: false,
        reasonCode: activeCheck.reasonCode,
        errorMessage: activeCheck.errorMessage,
      });
    }

    const result = await operationsStorage.placeOrder({
      kioskId: kioskId.trim(),
      umbrellaNumber: num,
      menuItemId: menuItemId.trim(),
      quantity: qty,
      notes: sanitizedNotes,
      orderedVia: via,
      clientRequestId: clientRequestId ? String(clientRequestId).trim() : undefined,
      placedByOperatorId,
      placedByOperatorName,
      originDeviceId,
    });

    const sanitizedOrder = auth.operatorSession
      ? { ...result.order, deliveryPin: undefined }
      : result.order;

    let comandaSecurityCode: string | undefined;
    if (
      auth.comandaSession &&
      !auth.operatorSession &&
      typeof operationsStorage.getOwnerComandaPinIfHasOrder === 'function'
    ) {
      const ownerPin = await operationsStorage.getOwnerComandaPinIfHasOrder({
        kioskId: auth.comandaSession.kioskId,
        umbrellaNumber: auth.comandaSession.umbrellaNumber,
        phoneHash: auth.comandaSession.phoneHash,
      });
      if (ownerPin) comandaSecurityCode = ownerPin;
    }

    return res.status(result.isDuplicate ? 200 : 201).json({
      success: true,
      order: sanitizedOrder,
      ...(comandaSecurityCode ? { comandaSecurityCode } : {}),
      isDuplicate: result.isDuplicate,
    });
  } catch (err: any) {
    const msg = sanitizeErrorMessage(err, 'Erro ao processar pedido.');
      const statusCode =
      msg.includes('não possui telefone verificado') ||
      msg.includes('não está aberta') ||
      msg.includes('temporariamente suspenso') ||
      msg.includes('não está mais disponível')
        ? 403
        : msg.includes('esgotado') ||
          msg.includes('insuficiente') ||
          msg.includes('fechamento de conta em andamento')
        ? 409
        : 400;

    return res.status(statusCode).json({
      success: false,
      errorMessage: msg,
    });
  }
});

/**
 * POST /api/orders/batch
 * Criação atômica de pedido com múltiplos produtos compartilhando 1 único orderGroupId e 1 único PIN de entrega.
 */
operationsRouter.post('/orders/batch', async (req: Request, res: Response) => {
  try {
    const clientIp = getClientIp(req);
    if (
      await enforceOpsRateLimit(
        res,
        `rl:orders_create:ip:${clientIp}`,
        60,
        60,
        'Limite de criação de pedidos excedido temporariamente. Aguarde alguns segundos antes de enviar novos pedidos.'
      )
    ) {
      return;
    }

    const {
      kioskId,
      umbrellaNumber,
      items,
      orderedVia,
      clientRequestId,
    } = req.body || {};

    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    const auth = await resolveAuthContext(req);
    if (auth.operatorBlock && !auth.comandaSession) {
      return res.status(auth.operatorBlock.statusCode).json({
        success: false,
        errorMessage: auth.operatorBlock.errorMessage,
        ...(auth.operatorBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(auth.operatorBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }
    if (!auth.comandaSession && !auth.operatorSession) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Acesso não autorizado: a comanda deste guarda-sol não está aberta ou autenticada.',
      });
    }

    let num = Number(umbrellaNumber);
    if (auth.comandaSession) {
      if (auth.comandaSession.kioskId !== kioskId.trim()) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: sua comanda não pertence a este quiosque.',
        });
      }
      num = auth.comandaSession.umbrellaNumber;
      if (
        await respondIfCustomerRestricted(res, {
          phoneHash: auth.comandaSession.phoneHash,
          kioskId: auth.comandaSession.kioskId,
          umbrellaNumber: num,
        })
      ) {
        return;
      }
    } else if (auth.operatorSession) {
      if (auth.operatorSession.kioskId !== kioskId.trim()) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Operador não autorizado para este quiosque.',
        });
      }
    }

    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, errorMessage: 'Selecione pelo menos um produto antes de enviar o pedido.' });
    }

    const sanitizedItems: Array<{ menuItemId: string; quantity: number; notes?: string; clientRequestId?: string }> = [];
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem.menuItemId !== 'string' || !rawItem.menuItemId.trim()) {
        return res.status(400).json({ success: false, errorMessage: 'menuItemId é obrigatório em todos os itens.' });
      }
      const qty = Number(rawItem.quantity);
      if (isNaN(qty) || qty <= 0) {
        return res.status(400).json({ success: false, errorMessage: 'Quantidade deve ser no mínimo 1.' });
      }
      let sanitizedNotes = '';
      if (rawItem.notes !== undefined && rawItem.notes !== null) {
        if (typeof rawItem.notes !== 'string') {
          return res.status(400).json({ success: false, errorMessage: 'Observação do item inválida.' });
        }
        const trimmedNotes = rawItem.notes.trim();
        if (trimmedNotes.length > 200) {
          return res.status(400).json({
            success: false,
            errorMessage: 'Observação do item excede o limite máximo de 200 caracteres.',
          });
        }
        sanitizedNotes = trimmedNotes
          .replace(/[<>]/g, '')
          .replace(/javascript:/gi, '')
          .trim();
      }
      sanitizedItems.push({
        menuItemId: rawItem.menuItemId.trim(),
        quantity: qty,
        notes: sanitizedNotes,
        clientRequestId: rawItem.clientRequestId ? String(rawItem.clientRequestId).trim() : undefined,
      });
    }

    const via = orderedVia === 'Voz' ? 'Voz' : 'Teclado';

    let placedByOperatorId: string | undefined = undefined;
    let placedByOperatorName: string | undefined = undefined;
    let originDeviceId: string | undefined = undefined;

    if (auth.operatorSession) {
      placedByOperatorId = auth.operatorSession.attendantId || auth.operatorSession.operatorId;
      placedByOperatorName = auth.operatorSession.name || undefined;
      originDeviceId = auth.operatorSession.deviceId || undefined;
    }

    const activeCheck = await ensureKioskActiveForCommercialOperation(kioskId.trim());
    if (!activeCheck.allowed) {
      return res.status(activeCheck.statusCode).json({
        success: false,
        reasonCode: activeCheck.reasonCode,
        errorMessage: activeCheck.errorMessage,
      });
    }

    if (!operationsStorage.placeOrderBatch) {
      return res.status(501).json({ success: false, errorMessage: 'Criação em lote não suportada pelo driver.' });
    }

    const result = await operationsStorage.placeOrderBatch({
      kioskId: kioskId.trim(),
      umbrellaNumber: num,
      items: sanitizedItems,
      orderedVia: via,
      clientRequestId: clientRequestId ? String(clientRequestId).trim() : undefined,
      placedByOperatorId,
      placedByOperatorName,
      originDeviceId,
    });

    const sanitizedOrders = auth.operatorSession
      ? result.orders.map((o) => ({ ...o, deliveryPin: undefined }))
      : result.orders;

    let comandaSecurityCode: string | undefined;
    if (
      auth.comandaSession &&
      !auth.operatorSession &&
      typeof operationsStorage.getOwnerComandaPinIfHasOrder === 'function'
    ) {
      const ownerPin = await operationsStorage.getOwnerComandaPinIfHasOrder({
        kioskId: auth.comandaSession.kioskId,
        umbrellaNumber: auth.comandaSession.umbrellaNumber,
        phoneHash: auth.comandaSession.phoneHash,
      });
      if (ownerPin) comandaSecurityCode = ownerPin;
    }

    return res.status(result.isDuplicate ? 200 : 201).json({
      success: true,
      orderGroupId: result.orderGroupId,
      orders: sanitizedOrders,
      deliveryPin: auth.operatorSession ? undefined : result.deliveryPin,
      ...(comandaSecurityCode ? { comandaSecurityCode } : {}),
      isDuplicate: result.isDuplicate,
    });
  } catch (err: any) {
    const msg = sanitizeErrorMessage(err, 'Erro ao processar pedido.');
    const statusCode =
      msg.includes('não possui telefone verificado') ||
      msg.includes('não está aberta') ||
      msg.includes('temporariamente suspenso') ||
      msg.includes('não está mais disponível')
        ? 403
        : msg.includes('esgotado') ||
          msg.includes('insuficiente') ||
          msg.includes('fechamento de conta em andamento')
        ? 409
        : 400;

    return res.status(statusCode).json({
      success: false,
      errorMessage: msg,
    });
  }
});

/**
 * PATCH /api/orders/:orderId/status
 * Quiosque atualiza o status do pedido (Exige operador autorizado do quiosque)
 * - Bloqueia terminantemente a transição direta para "Entregue no Guarda-Sol" por atendentes
 */
operationsRouter.patch('/orders/:orderId/status', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const { kioskId, newStatus, deniedReason, applyToGroup } = req.body || {};

    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    if (newStatus === 'Entregue no Guarda-Sol') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: a confirmação de entrega é exclusiva do cliente via aplicativo com PIN de segurança.',
      });
    }

    const validStatuses: OrderItemEntry['status'][] = [
      'Aguardando Aceite',
      'Aceite · Preparando',
      'Pronto para entrega',
      'Pronto para Entrega',
      'Negado · Produto Acabou',
    ];

    if (!validStatuses.includes(newStatus)) {
      return res.status(400).json({
        success: false,
        errorMessage: `Status inválido. Escolha um dos seguintes: Aguardando Aceite, Aceite · Preparando, Pronto para entrega, Negado · Produto Acabou`,
      });
    }

    const authSession = (req as any).operatorSession;
    const updated = await operationsStorage.updateOrderStatus({
      kioskId: kioskId.trim(),
      orderId: orderId.trim(),
      newStatus,
      deniedReason: deniedReason ? String(deniedReason).trim() : undefined,
      applyToGroup: Boolean(applyToGroup),
      performedByAttendantId: authSession?.attendantId || authSession?.operatorId,
      performedByAttendantName: authSession?.name,
      performedByDeviceId: authSession?.deviceId,
    });

    const groupId = updated.orderGroupId || updated.id;
    const groupOrders = operationsStorage.getOrdersByOrderGroup
      ? await operationsStorage.getOrdersByOrderGroup(kioskId.trim(), groupId, false)
      : [updated];

    return res.status(200).json({ success: true, order: updated, orders: groupOrders });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: sanitizeErrorMessage(err, 'Erro ao atualizar pedido.') });
  }
});

/**
 * POST /api/orders/:orderId/confirm-receipt
 * POST /api/comandas/confirm-delivery
 * Cliente confirma o recebimento do pedido digitando o PIN recebido no aplicativo
 * - Exige sessão de comanda válida do cliente (x-comanda-token)
 * - Valida se a comanda pertence ao mesmo guarda-sol do pedido
 * - Proteção contra força bruta (3 tentativas -> 5 min lockout)
 * - Invalidação imediata do PIN após uso
 */
const handleOrderDeliveryConfirmation = async (req: Request, res: Response) => {
  try {
    const orderId = req.params.orderId || req.body?.orderId;
    const { kioskId, pin, securityCode, umbrellaNumber } = req.body || {};
    const inputPin = pin || securityCode;

    if (!orderId || typeof orderId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'orderId é obrigatório.' });
    }

    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    if (!inputPin || typeof inputPin !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'Código PIN de entrega é obrigatório.' });
    }

    const auth = await resolveAuthContext(req);
    if (auth.operatorBlock && !auth.comandaSession) {
      return res.status(auth.operatorBlock.statusCode).json({
        success: false,
        errorMessage: auth.operatorBlock.errorMessage,
        ...(auth.operatorBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(auth.operatorBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }

    const activeCheck = await ensureKioskActiveForCommercialOperation(kioskId.trim());
    if (!activeCheck.allowed) {
      return res.status(activeCheck.statusCode).json({
        success: false,
        reasonCode: activeCheck.reasonCode,
        errorMessage: activeCheck.errorMessage,
      });
    }

    // Caso 1: Atendente / Operador do quiosque confirmando entrega com PIN verbal do cliente
    if (auth.operatorSession) {
      if (auth.operatorSession.kioskId !== kioskId.trim()) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: atendente não possui autorização para operar em outro quiosque.',
        });
      }

      const attendantId = auth.operatorSession.attendantId || auth.operatorSession.operatorId || 'atendente';
      const attendantName = auth.operatorSession.name || undefined;

      const updatedOrder = await operationsStorage.confirmOrderReceipt({
        kioskId: kioskId.trim(),
        orderId: String(orderId).trim(),
        pin: String(inputPin).trim(),
        umbrellaNumber: umbrellaNumber ? Number(umbrellaNumber) : undefined,
        confirmedByAttendantId: attendantId,
        confirmedByAttendantName: attendantName,
      });

      // Garante que o deliveryPin NUNCA seja devolvido na resposta ao atendente
      const sanitizedOrder = {
        ...updatedOrder,
        deliveryPin: undefined,
      };
      const groupId = updatedOrder.orderGroupId || updatedOrder.id;
      const groupOrders = operationsStorage.getOrdersByOrderGroup
        ? await operationsStorage.getOrdersByOrderGroup(kioskId.trim(), groupId, false)
        : [sanitizedOrder];
      const sanitizedGroupOrders = groupOrders.map((o) => ({ ...o, deliveryPin: undefined }));

      return res.status(200).json({ success: true, order: sanitizedOrder, orders: sanitizedGroupOrders });
    }

    // Caso 2: Cliente autenticado com comanda (compatibilidade)
    if (auth.comandaSession) {
      if (auth.comandaSession.kioskId !== kioskId.trim()) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: sua comanda não pertence a este quiosque.',
        });
      }
      if (
        await respondIfCustomerRestricted(res, {
          phoneHash: auth.comandaSession.phoneHash,
          kioskId: auth.comandaSession.kioskId,
          umbrellaNumber: auth.comandaSession.umbrellaNumber,
        })
      ) {
        return;
      }

      const updatedOrder = await operationsStorage.confirmOrderReceipt({
        kioskId: kioskId.trim(),
        orderId: String(orderId).trim(),
        pin: String(inputPin).trim(),
        clientUmbrellaNumber: auth.comandaSession.umbrellaNumber,
      });

      const groupId = updatedOrder.orderGroupId || updatedOrder.id;
      const groupOrders = operationsStorage.getOrdersByOrderGroup
        ? await operationsStorage.getOrdersByOrderGroup(kioskId.trim(), groupId, true, auth.comandaSession.umbrellaNumber)
        : [updatedOrder];

      return res.status(200).json({ success: true, order: updatedOrder, orders: groupOrders });
    }

    // Não autenticado
    return res.status(401).json({
      success: false,
      errorMessage: 'Acesso não autorizado: autenticação é obrigatória para confirmar a entrega.',
    });
  } catch (err: any) {
    const msg = sanitizeErrorMessage(err, 'Falha ao confirmar entrega do pedido.');
    const statusCode =
      msg.includes('PIN incorreto') ||
      msg.includes('bloqueada temporariamente') ||
      msg.includes('bloqueadas temporariamente') ||
      msg.includes('Bloqueio temporário') ||
      msg.includes('pertence a outro guarda-sol') ||
      msg.includes('cancelado') ||
      msg.includes('ainda não está pronto')
        ? 403
        : 400;

    return res.status(statusCode).json({ success: false, errorMessage: msg });
  }
};

operationsRouter.post('/orders/:orderId/confirm-receipt', handleOrderDeliveryConfirmation);
operationsRouter.post('/comandas/confirm-delivery', handleOrderDeliveryConfirmation);
operationsRouter.post('/orders/:orderId/deliver', handleOrderDeliveryConfirmation);

// ============================================================================
// 4. ENCERRAMENTO E CONCILIAÇÃO DE COMANDAS
// ============================================================================

/**
 * POST /api/comandas/request-closing
 * Solicita a conta (EXCLUSIVAMENTE cliente autenticado da própria comanda)
 */
operationsRouter.post('/comandas/request-closing', async (req: Request, res: Response) => {
  const {
    kioskId,
    umbrellaNumber,
    peopleCount,
    tipIncluded,
    paymentMethod,
    cashPct,
  } = req.body || {};

  try {
    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    const num = Number(umbrellaNumber);
    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    const cleanKioskId = kioskId.trim();
    const clientIp = getClientIp(req);
    const auth = await resolveAuthContext(req);
    if (auth.operatorBlock && !auth.comandaSession) {
      return res.status(auth.operatorBlock.statusCode).json({
        success: false,
        errorMessage: auth.operatorBlock.errorMessage,
        ...(auth.operatorBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(auth.operatorBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }

    const isAuthorizedClient = Boolean(
      auth.comandaSession &&
      auth.comandaSession.kioskId === cleanKioskId &&
      auth.comandaSession.umbrellaNumber === num
    );

    if (!isAuthorizedClient || !auth.comandaSession) {
      if (auth.operatorSession) {
        if (typeof operationsStorage.recordAuditLog === 'function') {
          await operationsStorage.recordAuditLog({
            kioskId: cleanKioskId,
            attendantId: auth.operatorSession.attendantId || null,
            action: 'unilateral_closing_request_blocked',
            performedById: auth.operatorSession.attendantId || auth.operatorSession.operatorId,
            performedByRole: auth.operatorSession.role,
            deviceId: auth.operatorSession.deviceId,
            clientIp,
            details: JSON.stringify({
              umbrellaNumber: num,
              reason: 'operator_cannot_request_closing',
              performedByRole: auth.operatorSession.role,
              performedByName: auth.operatorSession.name || null,
            }),
          });
        }
        return res.status(403).json({
          success: false,
          errorCode: 'CLIENT_CLOSING_REQUEST_REQUIRED',
          errorMessage: CLIENT_CLOSING_OPERATOR_REQUEST_BLOCKED_MESSAGE,
        });
      }
      return res.status(401).json({
        success: false,
        errorCode: 'CLIENT_CLOSING_REQUEST_REQUIRED',
        errorMessage: 'Acesso não autorizado. É necessário o token assinado da comanda do cliente para solicitar o fechamento.',
      });
    }

    if (
      await respondIfCustomerRestricted(res, {
        phoneHash: auth.comandaSession.phoneHash,
        kioskId: auth.comandaSession.kioskId,
        umbrellaNumber: auth.comandaSession.umbrellaNumber,
      })
    ) {
      return;
    }

    const activeCheck = await ensureKioskActiveForCommercialOperation(cleanKioskId);
    if (!activeCheck.allowed) {
      return res.status(activeCheck.statusCode).json({
        success: false,
        reasonCode: activeCheck.reasonCode,
        errorMessage: activeCheck.errorMessage,
      });
    }

    const validMethods = ['card_100', 'hybrid', 'cash_attempt'];
    if (!validMethods.includes(paymentMethod)) {
      return res.status(400).json({ success: false, errorMessage: 'paymentMethod inválido.' });
    }

    if (typeof tipIncluded !== 'boolean') {
      return res.status(400).json({
        success: false,
        errorMessage: 'Informe explicitamente sua decisão sobre a taxa de serviço (10%).',
      });
    }

    const requestDeviceId = (req.headers['x-device-id'] as string) || undefined;
    const requestedById =
      auth.comandaSession.phoneHash ||
      auth.comandaSession.activeSaleId ||
      `cliente_gs_${num}`;

    const updatedUmbrella = await operationsStorage.requestBillClosing({
      kioskId: cleanKioskId,
      umbrellaNumber: num,
      peopleCount: Number(peopleCount) || 1,
      tipIncluded,
      paymentMethod,
      cashPct: typeof cashPct === 'number' ? cashPct : undefined,
      origin: 'cliente',
      requestedByRole: 'cliente',
      requestedById,
      expectedActiveSaleId: auth.comandaSession.activeSaleId || null,
      expectedPhoneHash: auth.comandaSession.phoneHash || null,
      deviceId: requestDeviceId,
      clientIp,
    });

    return res.status(200).json({
      success: true,
      umbrella: sanitizeUmbrellaForHttp(updatedUmbrella, { includeDeviceId: true }),
    });
  } catch (err: any) {
    if (err instanceof ClientClosingRequestRequiredError || err?.name === 'ClientClosingRequestRequiredError' || err?.errorCode === 'CLIENT_CLOSING_REQUEST_REQUIRED') {
      return res.status(err?.statusCode || 403).json({
        success: false,
        errorCode: 'CLIENT_CLOSING_REQUEST_REQUIRED',
        errorMessage: sanitizeErrorMessage(err, CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE),
      });
    }
    if (err instanceof OpenOrdersExistError || err?.name === 'OpenOrdersExistError') {
      const openOrdersCount = Number((err as any)?.openOrdersCount) || 1;
      return res.status(409).json({
        success: false,
        errorCode: 'OPEN_ORDERS_EXIST',
        openOrdersCount,
        errorMessage: sanitizeErrorMessage(err, OPEN_ORDERS_BLOCKING_BASE_MESSAGE),
      });
    }
    if (err instanceof ClosingLockedError || err?.name === 'ClosingLockedError' || err?.errorCode === 'CLOSING_LOCKED') {
      return res.status(409).json({
        success: false,
        errorCode: 'CLOSING_LOCKED',
        errorMessage: sanitizeErrorMessage(err, 'O fechamento já foi aceito pelo quiosque e não pode ser alterado ou reaberto.'),
      });
    }
    return res.status(400).json({ success: false, errorMessage: sanitizeErrorMessage(err, 'Erro ao solicitar encerramento.') });
  }
});

/**
 * POST /api/comandas/request-zero-consumption-closing
 * Solicitação de encerramento de comanda sem consumo (EXCLUSIVAMENTE cliente autenticado)
 * Valida obrigatoriamente no backend se a comanda não possui nenhum pedido válido
 */
operationsRouter.post('/comandas/request-zero-consumption-closing', async (req: Request, res: Response) => {
  const { kioskId, umbrellaNumber, deviceId } = req.body || {};

  try {
    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    const num = Number(umbrellaNumber);
    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    const cleanKioskId = kioskId.trim();
    const clientIp = getClientIp(req);
    const auth = await resolveAuthContext(req);
    if (auth.operatorBlock && !auth.comandaSession) {
      return res.status(auth.operatorBlock.statusCode).json({
        success: false,
        errorMessage: auth.operatorBlock.errorMessage,
        ...(auth.operatorBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(auth.operatorBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }

    const isAuthorizedClient = Boolean(
      auth.comandaSession &&
      auth.comandaSession.kioskId === cleanKioskId &&
      auth.comandaSession.umbrellaNumber === num
    );

    if (!isAuthorizedClient || !auth.comandaSession) {
      if (auth.operatorSession) {
        if (typeof operationsStorage.recordAuditLog === 'function') {
          await operationsStorage.recordAuditLog({
            kioskId: cleanKioskId,
            attendantId: auth.operatorSession.attendantId || null,
            action: 'unilateral_zero_closing_request_blocked',
            performedById: auth.operatorSession.attendantId || auth.operatorSession.operatorId,
            performedByRole: auth.operatorSession.role,
            deviceId: auth.operatorSession.deviceId,
            clientIp,
            details: JSON.stringify({
              umbrellaNumber: num,
              reason: 'operator_cannot_request_zero_closing',
              performedByRole: auth.operatorSession.role,
              performedByName: auth.operatorSession.name || null,
            }),
          });
        }
        return res.status(403).json({
          success: false,
          errorCode: 'CLIENT_CLOSING_REQUEST_REQUIRED',
          errorMessage: CLIENT_CLOSING_OPERATOR_REQUEST_BLOCKED_MESSAGE,
        });
      }
      return res.status(401).json({
        success: false,
        errorCode: 'CLIENT_CLOSING_REQUEST_REQUIRED',
        errorMessage: 'Acesso não autorizado: é necessário token assinado da comanda do cliente para solicitar o encerramento sem consumo.',
      });
    }

    if (
      await respondIfCustomerRestricted(res, {
        phoneHash: auth.comandaSession.phoneHash,
        kioskId: auth.comandaSession.kioskId,
        umbrellaNumber: auth.comandaSession.umbrellaNumber,
      })
    ) {
      return;
    }

    const activeCheck = await ensureKioskActiveForCommercialOperation(cleanKioskId);
    if (!activeCheck.allowed) {
      return res.status(activeCheck.statusCode).json({
        success: false,
        reasonCode: activeCheck.reasonCode,
        errorMessage: activeCheck.errorMessage,
      });
    }

    const requestDeviceId = (req.headers['x-device-id'] as string) || (deviceId ? String(deviceId) : undefined);
    const requestedById =
      auth.comandaSession.phoneHash ||
      auth.comandaSession.activeSaleId ||
      `cliente_gs_${num}`;

    const updatedUmbrella = await operationsStorage.requestZeroConsumptionClosing({
      kioskId: cleanKioskId,
      umbrellaNumber: num,
      registeredDeviceId: requestDeviceId,
      origin: 'cliente',
      requestedByRole: 'cliente',
      requestedById,
      expectedActiveSaleId: auth.comandaSession.activeSaleId || null,
      expectedPhoneHash: auth.comandaSession.phoneHash || null,
      clientIp,
    });

    return res.status(200).json({
      success: true,
      umbrella: sanitizeUmbrellaForHttp(updatedUmbrella, { includeDeviceId: true }),
    });
  } catch (err: any) {
    if (err instanceof ClientClosingRequestRequiredError || err?.name === 'ClientClosingRequestRequiredError' || err?.errorCode === 'CLIENT_CLOSING_REQUEST_REQUIRED') {
      return res.status(err?.statusCode || 403).json({
        success: false,
        errorCode: 'CLIENT_CLOSING_REQUEST_REQUIRED',
        errorMessage: sanitizeErrorMessage(err, CLIENT_ZERO_CLOSING_REQUEST_REQUIRED_MESSAGE),
      });
    }
    if (err instanceof ClosingLockedError || err?.name === 'ClosingLockedError' || err?.errorCode === 'CLOSING_LOCKED') {
      return res.status(409).json({
        success: false,
        errorCode: 'CLOSING_LOCKED',
        errorMessage: sanitizeErrorMessage(err, 'O fechamento já foi aceito pelo quiosque e não pode ser alterado ou reaberto.'),
      });
    }
    return res.status(400).json({ success: false, errorMessage: sanitizeErrorMessage(err, 'Erro ao solicitar encerramento sem consumo.') });
  }
});

/**
 * POST /api/comandas/confirm-zero-consumption-closing
 * Quiosque confirma o encerramento de comanda sem consumo (Exige operador/atendente autenticado + solicitação válida do cliente)
 * A autoria é obtida EXCLUSIVAMENTE da sessão autenticada no servidor.
 */
operationsRouter.post('/comandas/confirm-zero-consumption-closing', requireOperatorAuth, async (req: Request, res: Response) => {
  const { kioskId, umbrellaNumber, closingRequestId } = req.body || {};
  const operatorSession = (req as any).operatorSession as OperatorSessionPayload | undefined;
  const cleanKioskId = typeof kioskId === 'string' ? kioskId.trim() : '';
  const num = Number(umbrellaNumber);
  const clientIp = getClientIp(req);

  try {
    if (!operatorSession) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Autenticação de operador obrigatória.',
      });
    }

    if (!cleanKioskId) {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    if (operatorSession.kioskId !== cleanKioskId) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: operador não pertence a este quiosque.',
      });
    }

    const sessionActorId = String(operatorSession.attendantId || operatorSession.operatorId || '').trim();
    const sessionActorName = String(operatorSession.name || 'Operador').trim();
    const sessionDeviceId = operatorSession.deviceId || undefined;

    const result = await operationsStorage.confirmZeroConsumptionClosing({
      kioskId: cleanKioskId,
      umbrellaNumber: num,
      attendantId: sessionActorId,
      attendantName: sessionActorName,
      performedByRole: operatorSession.role,
      deviceId: sessionDeviceId,
      clientIp,
      closingRequestId: typeof closingRequestId === 'string' ? closingRequestId.trim() : undefined,
    });

    return res.status(200).json({
      success: true,
      umbrella: sanitizeUmbrellaForHttp(result.umbrella, { includeDeviceId: false }),
      closingRecord: sanitizeZeroConsumptionForHttp(result.closingRecord),
    });
  } catch (err: any) {
    if (err instanceof ClientClosingRequestRequiredError || err?.name === 'ClientClosingRequestRequiredError' || err?.errorCode === 'CLIENT_CLOSING_REQUEST_REQUIRED') {
      return res.status(err?.statusCode || 403).json({
        success: false,
        errorCode: 'CLIENT_CLOSING_REQUEST_REQUIRED',
        errorMessage: sanitizeErrorMessage(err, CLIENT_ZERO_CLOSING_REQUEST_REQUIRED_MESSAGE),
      });
    }
    return res.status(400).json({ success: false, errorMessage: sanitizeErrorMessage(err, 'Erro ao confirmar encerramento sem consumo.') });
  }
});

/**
 * GET /api/comandas/zero-consumption-closings
 * Consulta histórico de encerramentos sem consumo (Exige operador autenticado vinculado ao quiosque)
 */
operationsRouter.get('/comandas/zero-consumption-closings', requireOperatorFinancialReadAuth, async (req: Request, res: Response) => {
  try {
    const kioskId = req.query.kioskId as string;
    const umbrellaNumber = req.query.umbrellaNumber ? Number(req.query.umbrellaNumber) : undefined;
    const phoneHash = req.query.phoneHash as string | undefined;

    if (!kioskId || typeof kioskId !== 'string' || !kioskId.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    const authSession = (req as any).operatorSession;
    if (!authSession || authSession.kioskId !== kioskId.trim()) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: operador não possui autorização para consultar encerramentos de outro quiosque.',
      });
    }

    const record = operationsStorage.getZeroConsumptionClosing
      ? await operationsStorage.getZeroConsumptionClosing({ kioskId: kioskId.trim(), umbrellaNumber, phoneHash })
      : null;

    return res.status(200).json({
      success: true,
      record: sanitizeZeroConsumptionForHttp(record),
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar encerramento sem consumo.') });
  }
});

/**
 * POST /api/comandas/accept-closing
 * Quiosque aceita a solicitação de fechamento do cliente e despacha o garçom para o guarda-sol
 * A autoria é obtida EXCLUSIVAMENTE da sessão autenticada no servidor.
 */
operationsRouter.post('/comandas/accept-closing', requireOperatorAuth, async (req: Request, res: Response) => {
  const { kioskId, umbrellaNumber, closingRequestId } = req.body || {};
  const operatorSession = (req as any).operatorSession as OperatorSessionPayload | undefined;
  const cleanKioskId = typeof kioskId === 'string' ? kioskId.trim() : '';
  const num = Number(umbrellaNumber);
  const clientIp = getClientIp(req);

  try {
    if (!operatorSession) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Autenticação de operador obrigatória.',
      });
    }

    if (!cleanKioskId) {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    if (operatorSession.kioskId !== cleanKioskId) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: operador não pertence a este quiosque.',
      });
    }

    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    const sessionActorId = String(operatorSession.attendantId || operatorSession.operatorId || '').trim();
    const sessionActorName = String(operatorSession.name || 'Operador').trim();

    const updatedUmbrella = await operationsStorage.acceptBillClosing({
      kioskId: cleanKioskId,
      umbrellaNumber: num,
      attendantId: sessionActorId,
      attendantName: sessionActorName,
      performedByRole: operatorSession.role,
      deviceId: operatorSession.deviceId,
      clientIp,
      closingRequestId: typeof closingRequestId === 'string' ? closingRequestId.trim() : undefined,
    });

    return res.status(200).json({
      success: true,
      umbrella: sanitizeUmbrellaForHttp(updatedUmbrella, { includeDeviceId: false }),
    });
  } catch (err: any) {
    if (err instanceof ClientClosingRequestRequiredError || err?.name === 'ClientClosingRequestRequiredError' || err?.errorCode === 'CLIENT_CLOSING_REQUEST_REQUIRED') {
      return res.status(err?.statusCode || 403).json({
        success: false,
        errorCode: 'CLIENT_CLOSING_REQUEST_REQUIRED',
        errorMessage: sanitizeErrorMessage(err, CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE),
      });
    }
    if (err instanceof OpenOrdersExistError || err?.name === 'OpenOrdersExistError') {
      const openOrdersCount = Number((err as any)?.openOrdersCount) || 1;
      return res.status(409).json({
        success: false,
        errorCode: 'OPEN_ORDERS_EXIST',
        openOrdersCount,
        errorMessage: sanitizeErrorMessage(err, OPEN_ORDERS_BLOCKING_BASE_MESSAGE),
      });
    }
    if (err instanceof ClosingLockedError || err?.name === 'ClosingLockedError' || err?.errorCode === 'CLOSING_LOCKED') {
      return res.status(409).json({
        success: false,
        errorCode: 'CLOSING_LOCKED',
        errorMessage: sanitizeErrorMessage(err, 'Esta comanda já foi encerrada definitivamente.'),
      });
    }
    return res.status(400).json({ success: false, errorMessage: sanitizeErrorMessage(err, 'Erro ao aceitar fechamento.') });
  }
});

/**
 * POST /api/comandas/cancel-closing
 * Cancela a solicitação de fechamento da conta (Cliente da comanda OU Operador do quiosque)
 */
operationsRouter.post('/comandas/cancel-closing', async (req: Request, res: Response) => {
  try {
    const { kioskId, umbrellaNumber } = req.body || {};

    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    const num = Number(umbrellaNumber);
    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    const auth = await resolveAuthContext(req);
    if (auth.operatorBlock && !auth.comandaSession) {
      return res.status(auth.operatorBlock.statusCode).json({
        success: false,
        errorMessage: auth.operatorBlock.errorMessage,
        ...(auth.operatorBlock.mustChangePassword ? { mustChangePassword: true } : {}),
        ...(auth.operatorBlock.mustChangePin ? { mustChangePin: true } : {}),
      });
    }
    const cleanKioskId = kioskId.trim();
    const isAuthorizedOperator = Boolean(auth.operatorSession && auth.operatorSession.kioskId === cleanKioskId);
    const isAuthorizedClient = Boolean(
      auth.comandaSession &&
      auth.comandaSession.kioskId === cleanKioskId &&
      auth.comandaSession.umbrellaNumber === num
    );

    if (!isAuthorizedOperator && !isAuthorizedClient) {
      if (auth.operatorSession || auth.comandaSession) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: o token informado não pertence a este quiosque ou guarda-sol.',
        });
      }
      return res.status(401).json({
        success: false,
        errorMessage: 'Acesso não autorizado. É necessário fornecer um comandaToken assinado ou sessão válida de operador.',
      });
    }

    if (!isAuthorizedOperator && isAuthorizedClient && auth.comandaSession) {
      if (
        await respondIfCustomerRestricted(res, {
          phoneHash: auth.comandaSession.phoneHash,
          kioskId: auth.comandaSession.kioskId,
          umbrellaNumber: auth.comandaSession.umbrellaNumber,
        })
      ) {
        return;
      }
    }

    const requestDeviceId =
      (req.headers['x-device-id'] as string) ||
      auth.operatorSession?.deviceId ||
      (typeof req.body?.deviceId === 'string' ? req.body.deviceId : undefined);
    const clientIp = getClientIp(req);

    const updatedUmbrella = await operationsStorage.cancelBillClosing({
      kioskId: cleanKioskId,
      umbrellaNumber: num,
      canceledByClient: !isAuthorizedOperator,
      performedByOperatorId: isAuthorizedOperator
        ? (auth.operatorSession?.attendantId || auth.operatorSession?.operatorId)
        : undefined,
      performedByRole: isAuthorizedOperator ? auth.operatorSession?.role : 'cliente',
      deviceId: requestDeviceId,
      clientIp,
    });

    return res.status(200).json({
      success: true,
      umbrella: sanitizeUmbrellaForHttp(updatedUmbrella, { includeDeviceId: Boolean(isAuthorizedClient && !isAuthorizedOperator) }),
    });
  } catch (err: any) {
    if (err instanceof ClosingLockedError || err?.name === 'ClosingLockedError' || err?.errorCode === 'CLOSING_LOCKED') {
      return res.status(409).json({
        success: false,
        errorCode: 'CLOSING_LOCKED',
        errorMessage: sanitizeErrorMessage(err, 'Esta comanda já foi encerrada definitivamente e não pode ser reaberta.'),
      });
    }
    const msg = sanitizeErrorMessage(err, 'Erro ao cancelar fechamento.');
    const statusCode = msg.includes('após o aceite do quiosque') ? 403 : 400;
    return res.status(statusCode).json({ success: false, errorMessage: msg });
  }
});

/**
 * POST /api/comandas/finalize
 * Quiosque finaliza a comanda após solicitação prévia válida do cliente e conferência na maquininha física
 */
operationsRouter.post('/comandas/finalize', requireOperatorAuth, async (req: Request, res: Response) => {
  const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;
  const {
    kioskId,
    umbrellaNumber,
    paymentEntries,
    posAmountReceived,
    posDifference,
    subtotal,
    tipAmount,
    totalAmount,
    closingRequestId,
  } = req.body || {};
  const cleanKioskId = typeof kioskId === 'string' ? kioskId.trim() : '';
  const num = Number(umbrellaNumber);
  const clientIp = getClientIp(req);

  try {
    if (!authSession) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Autenticação de operador obrigatória. Forneça o token de sessão do quiosque.',
      });
    }

    if (!cleanKioskId) {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    // Validação estrita de escopo: o token deve pertencer exatamente ao quiosque administrado
    if (authSession.kioskId !== cleanKioskId) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: o token informado não pertence ao quiosque que está sendo administrado.',
      });
    }

    // Operação permitida para gerência, proprietário, supervisão e atendentes com aparelho autorizado
    if (!['proprietario', 'gerente', 'supervisor', 'atendente'].includes(authSession.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: encerramento de comanda exige operador ou atendente autorizado.',
      });
    }

    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    if (!Array.isArray(paymentEntries)) {
      return res.status(400).json({
        success: false,
        errorMessage: POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE,
      });
    }

    if (posAmountReceived !== undefined && posAmountReceived !== null) {
      if (typeof posAmountReceived !== 'number' || !Number.isFinite(posAmountReceived) || posAmountReceived < 0) {
        return res.status(400).json({
          success: false,
          errorMessage: POS_UNDERPAYMENT_ERROR_MESSAGE,
        });
      }
    }

    if (posDifference !== undefined && posDifference !== null) {
      if (typeof posDifference !== 'number' || !Number.isFinite(posDifference)) {
        return res.status(400).json({
          success: false,
          errorMessage: POS_UNDERPAYMENT_ERROR_MESSAGE,
        });
      }
      const diffCents = toCents(posDifference);
      if (diffCents > 0) {
        return res.status(400).json({
          success: false,
          errorMessage: POS_UNDERPAYMENT_ERROR_MESSAGE,
        });
      }
      if (diffCents < 0) {
        return res.status(400).json({
          success: false,
          errorMessage: POS_OVERPAYMENT_ERROR_MESSAGE,
        });
      }
    }

    for (const [label, val] of [
      ['subtotal', subtotal],
      ['tipAmount', tipAmount],
      ['totalAmount', totalAmount],
    ] as const) {
      if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) {
        return res.status(400).json({
          success: false,
          errorMessage: `Campo ${label} inválido.`,
        });
      }
    }

    const result = await operationsStorage.finalizeBillClosing({
      kioskId: cleanKioskId,
      umbrellaNumber: num,
      paymentEntries,
      posAmountReceived: typeof posAmountReceived === 'number' ? posAmountReceived : undefined,
      posDifference: typeof posDifference === 'number' ? posDifference : undefined,
      providedSubtotal: typeof subtotal === 'number' ? subtotal : undefined,
      providedTipAmount: typeof tipAmount === 'number' ? tipAmount : undefined,
      providedTotalAmount: typeof totalAmount === 'number' ? totalAmount : undefined,
      closedByAttendantId: authSession.attendantId || authSession.operatorId,
      closedByAttendantName: authSession.name || 'Atendente',
      closedByRole: authSession.role,
      closedByDeviceId: authSession.deviceId,
      clientIp,
      closingRequestId: typeof closingRequestId === 'string' ? closingRequestId.trim() : undefined,
    });

    return res.status(200).json({
      success: true,
      alreadyFinalized: result.alreadyFinalized,
      umbrella: sanitizeUmbrellaForHttp(result.umbrella, { includeDeviceId: false }),
    });
  } catch (err: any) {
    if (err instanceof ClientClosingRequestRequiredError || err?.name === 'ClientClosingRequestRequiredError' || err?.errorCode === 'CLIENT_CLOSING_REQUEST_REQUIRED') {
      return res.status(err?.statusCode || 403).json({
        success: false,
        errorCode: 'CLIENT_CLOSING_REQUEST_REQUIRED',
        errorMessage: sanitizeErrorMessage(err, CLIENT_CLOSING_REQUEST_DETAIL_MESSAGE),
      });
    }
    if (err instanceof OpenOrdersExistError || err?.name === 'OpenOrdersExistError') {
      const openOrdersCount = Number((err as any)?.openOrdersCount) || 1;
      return res.status(409).json({
        success: false,
        errorCode: 'OPEN_ORDERS_EXIST',
        openOrdersCount,
        errorMessage: sanitizeErrorMessage(err, OPEN_ORDERS_BLOCKING_BASE_MESSAGE),
      });
    }
    if (err instanceof PosUnderpaymentError || err?.name === 'PosUnderpaymentError') {
      return res.status(400).json({
        success: false,
        errorMessage: POS_UNDERPAYMENT_ERROR_MESSAGE,
      });
    }
    if (err instanceof PosPaymentValidationError || err?.name === 'PosPaymentValidationError') {
      return res.status(400).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, POS_INVALID_PAYMENT_ENTRIES_ERROR_MESSAGE),
      });
    }
    const msg = sanitizeErrorMessage(err, 'Erro ao finalizar comanda.');
    const statusCode = msg.includes('não encontrado') ? 404 : 500;
    return res.status(statusCode).json({ success: false, errorMessage: msg });
  }
});

/**
 * POST /api/comandas/release
 * Quiosque libera o guarda-sol (Exige autorização de operador do quiosque)
 */
operationsRouter.post('/comandas/release', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, umbrellaNumber } = req.body || {};

    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'kioskId é obrigatório.' });
    }

    const num = Number(umbrellaNumber);
    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    const freedUmbrella = await operationsStorage.releaseUmbrella({
      kioskId: kioskId.trim(),
      umbrellaNumber: num,
    });

    return res.status(200).json({
      success: true,
      umbrella: sanitizeUmbrellaForHttp(freedUmbrella, { includeDeviceId: false }),
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      errorMessage: sanitizeErrorMessage(err, 'Erro ao liberar guarda-sol.'),
    });
  }
});

/**
 * POST /api/comandas/transfer-umbrella
 * Transfere atomicamente uma comanda ativa de um guarda-sol para outro preservando 100% do consumo, pedidos e PINs.
 * Acesso exclusivo de operadores/atendentes autenticados e autorizados do próprio quiosque.
 */
operationsRouter.post('/comandas/transfer-umbrella', requireOperatorAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const operator = req.operatorSession;
    if (!operator) {
      return res.status(401).json({
        success: false,
        errorMessage: 'Autenticação de operador ou atendente obrigatória.',
      });
    }

    const allowedRoles = ['proprietario', 'gerente', 'supervisor', 'atendente'];
    if (!allowedRoles.includes(operator.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Permissão negada: seu perfil não está autorizado a transferir clientes de guarda-sol.',
      });
    }

    const { kioskId, fromUmbrellaNumber, toUmbrellaNumber, reason } = req.body || {};
    if (!kioskId || typeof kioskId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'ID do quiosque é obrigatório.' });
    }

    const normalizedKioskId = kioskId.trim();
    if (operator.kioskId !== normalizedKioskId) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: você não pode transferir clientes de outro quiosque.',
      });
    }

    const fromNum = Number(fromUmbrellaNumber);
    const toNum = Number(toUmbrellaNumber);
    if (!Number.isInteger(fromNum) || fromNum <= 0 || !Number.isInteger(toNum) || toNum <= 0) {
      return res.status(400).json({
        success: false,
        errorMessage: 'Informe números válidos para o guarda-sol de origem e de destino.',
      });
    }
    if (fromNum === toNum) {
      return res.status(400).json({
        success: false,
        errorMessage: 'O guarda-sol de destino deve ser diferente do guarda-sol de origem.',
      });
    }

    if (typeof operationsStorage.transferUmbrellaAtomic !== 'function') {
      return res.status(501).json({
        success: false,
        errorMessage: 'Transferência de guarda-sol indisponível no mecanismo de armazenamento atual.',
      });
    }

    const result = await operationsStorage.transferUmbrellaAtomic({
      kioskId: normalizedKioskId,
      fromUmbrellaNumber: fromNum,
      toUmbrellaNumber: toNum,
      reason: typeof reason === 'string' ? reason : undefined,
      performedByOperatorId: operator.operatorId,
      performedByName: operator.name || operator.operatorId,
      performedByRole: operator.role,
      attendantId: operator.attendantId || null,
      deviceId: operator.deviceId,
      clientIp: getClientIp(req),
    });

    return res.status(200).json({
      success: true,
      message: `Cliente transferido do guarda-sol #${fromNum} para o guarda-sol #${toNum} com todo o consumo preservado.`,
      sourceUmbrella: sanitizeUmbrellaForHttp(result.sourceUmbrella, { includeDeviceId: false }),
      targetUmbrella: sanitizeUmbrellaForHttp(result.targetUmbrella, { includeDeviceId: false }),
      transfer: {
        fromUmbrellaNumber: result.fromUmbrellaNumber,
        toUmbrellaNumber: result.toUmbrellaNumber,
        activeSaleId: result.activeSaleId,
        ordersTransferred: result.ordersTransferred,
        transferredAt: result.transferredAt,
        reason: result.reason,
        performedByOperatorId: operator.operatorId,
        performedByName: operator.name || operator.operatorId,
      },
    });
  } catch (err: any) {
    const code = String(err?.message || '');
    if (code === 'TRANSFERENCIA_INVALIDA') {
      return res.status(400).json({
        success: false,
        reasonCode: 'INVALID_TRANSFER',
        errorMessage: 'Os números de guarda-sol de origem e destino são inválidos ou iguais.',
      });
    }
    if (code === 'QUIOSQUE_NAO_ENCONTRADO') {
      return res.status(404).json({
        success: false,
        reasonCode: 'KIOSK_NOT_FOUND',
        errorMessage: 'Quiosque não encontrado.',
      });
    }
    if (code === 'QUIOSQUE_INATIVO') {
      return res.status(403).json({
        success: false,
        reasonCode: 'KIOSK_INACTIVE',
        errorMessage: 'Este quiosque não está ativo para operações no momento.',
      });
    }
    if (code === 'ORIGEM_SEM_COMANDA_ATIVA') {
      return res.status(404).json({
        success: false,
        reasonCode: 'SOURCE_NOT_ACTIVE',
        errorMessage: 'O guarda-sol de origem não possui uma comanda ativa para transferir.',
      });
    }
    if (code === 'COMANDA_ORIGEM_ENCERRADA') {
      return res.status(409).json({
        success: false,
        reasonCode: 'SOURCE_ALREADY_CLOSED',
        errorMessage: 'Não é possível transferir uma comanda já encerrada ou finalizada.',
      });
    }
    if (code === 'DESTINO_NAO_ENCONTRADO') {
      return res.status(404).json({
        success: false,
        reasonCode: 'TARGET_NOT_FOUND',
        errorMessage: 'O guarda-sol de destino não está cadastrado neste quiosque.',
      });
    }
    if (code === 'DESTINO_BLOQUEADO_OU_INDISPONIVEL') {
      return res.status(409).json({
        success: false,
        reasonCode: 'TARGET_UNAVAILABLE',
        errorMessage: 'O guarda-sol de destino está bloqueado ou indisponível.',
      });
    }
    if (code === 'DESTINO_OCUPADO') {
      return res.status(409).json({
        success: false,
        reasonCode: 'TARGET_OCCUPIED',
        errorMessage: 'O guarda-sol de destino já está ocupado por outra comanda.',
      });
    }
    return res.status(500).json({
      success: false,
      errorMessage: sanitizeErrorMessage(err, 'Erro ao transferir cliente de guarda-sol.'),
    });
  }
});

// ============================================================================
// 5. MÓDULO DE ATENDENTES E ATRIBUIÇÕES DE GUARDA-SÓIS
// ============================================================================

operationsRouter.post('/kiosks/:kioskId/attendants/pin-login', async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const { attendantId, pin, deviceId } = req.body || {};

    if (!pin || typeof pin !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'PIN de 4 dígitos obrigatório.' });
    }
    if (!deviceId || typeof deviceId !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'ID do dispositivo obrigatório.' });
    }

    // Impede login por PIN se o quiosque estiver suspenso manualmente, ou se for inadimplência libera avaliação seletiva apenas para gerente
    const kioskRecord = await operationsStorage.getKiosk(kioskId.trim());
    const isDelinquencySuspended = Boolean(
      kioskRecord &&
        (kioskRecord as any).status === 'suspenso' &&
        (kioskRecord as any).billingStatus === 'suspenso_inadimplencia'
    );
    if (kioskRecord && (kioskRecord as any).status === 'suspenso' && !isDelinquencySuspended) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Operação bloqueada: o quiosque está temporariamente suspenso pela administração.',
      });
    }

    const pendingOwnerPassword = await operationsStorage.hasPendingOwnerPasswordChange(kioskId.trim());
    if (pendingOwnerPassword) {
      return res.status(403).json({
        success: false,
        mustChangePassword: true,
        errorMessage:
          'Troca obrigatória da senha inicial do proprietário pendente. O proprietário deve alterar a senha inicial antes da liberação do acesso por PIN.',
      });
    }

    let targetAttendantId = attendantId ? String(attendantId).trim() : '';
    let authResult: any = null;

    if (!targetAttendantId) {
      authResult = await operationsStorage.authenticateKioskPin({
        kioskId: kioskId.trim(),
        pin: pin.trim(),
        deviceId: deviceId.trim(),
        clientIp: getClientIp(req),
      });
    } else {
      authResult = await operationsStorage.authenticateAttendantPin({
        kioskId: kioskId.trim(),
        attendantId: targetAttendantId,
        pin: pin.trim(),
        deviceId: deviceId.trim(),
        clientIp: getClientIp(req),
      });
    }

    if (!authResult.success || !authResult.attendant) {
      const isOperationalBlock =
        authResult.locked ||
        (typeof authResult.reason === 'string' && authResult.reason.includes('Operação bloqueada'));
      const statusCode = isOperationalBlock ? 403 : 401;
      return res.status(statusCode).json({
        success: false,
        locked: Boolean(authResult.locked),
        errorMessage: authResult.reason || 'PIN inválido ou acesso bloqueado.',
      });
    }

    const attendant = authResult.attendant;
    const sessionId = authResult.sessionId || crypto.randomUUID();

    const operatorToken = sessionService.createOperatorToken({
      kioskId: kioskId.trim(),
      operatorId: attendant.id,
      role: attendant.role,
      name: attendant.name,
      sessionId,
      attendantId: attendant.id,
      deviceId: deviceId.trim(),
    });

    return res.status(200).json({
      success: true,
      operatorToken,
      sessionId,
      kioskStatus: kioskRecord?.status || 'ativo',
      billingStatus: kioskRecord?.billingStatus || 'regular',
      financialReadOnlyMode: isDelinquencySuspended,
      suspensionReason: isDelinquencySuspended ? (kioskRecord?.suspensionReason || null) : null,
      mustChangePin: Boolean(attendant.mustChangePin),
      attendant: {
        id: attendant.id,
        name: attendant.name,
        role: attendant.role,
        status: attendant.status,
        mustChangePin: Boolean(attendant.mustChangePin),
      },
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: sanitizeErrorMessage(err, 'Erro ao autenticar PIN.') });
  }
});

operationsRouter.post('/kiosks/:kioskId/attendants/logout', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession;
    if (authSession?.sessionId) {
      await operationsStorage.revokeDeviceSession(authSession.sessionId, authSession.attendantId || authSession.operatorId);
    }
    return res.status(200).json({ success: true, message: 'Logout realizado com sucesso.' });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao realizar logout.' });
  }
});

operationsRouter.get('/kiosks/:kioskId/attendants', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const attendants = await operationsStorage.getAttendants(kioskId.trim());
    return res.status(200).json({ success: true, attendants });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao listar atendentes.' });
  }
});

operationsRouter.post('/kiosks/:kioskId/attendants', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;
    if (!['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({ success: false, errorMessage: 'Acesso negado.' });
    }

    const { name, pin, role } = req.body || {};
    if (!name || !pin) {
      return res.status(400).json({ success: false, errorMessage: 'Nome e PIN são obrigatórios.' });
    }

    const created = await operationsStorage.createAttendant(kioskId.trim(), {
      name: String(name).trim(),
      pin: String(pin).trim(),
      role: role || 'atendente',
      performedByOperatorId: authSession.attendantId || authSession.operatorId,
    });

    return res.status(201).json({ success: true, attendant: created });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: sanitizeErrorMessage(err, 'Erro ao cadastrar atendente.') });
  }
});

operationsRouter.get('/kiosks/:kioskId/manager-auth/status', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession;
    if (!authSession || !['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: apenas gestores autorizados podem consultar o status de autenticação gerencial.',
      });
    }
    const { kioskId } = req.params;
    const status = await operationsStorage.getManagerLockoutStatus(kioskId.trim());
    return res.status(200).json({ success: true, ...status });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao consultar status de bloqueio.' });
  }
});

/**
 * PUT /api/kiosks/:kioskId/attendants/:attendantId
 * Edição de funcionário (Exige autenticação de operador gestor + PIN do gerente com bloqueio persistido de 5 minutos)
 */
operationsRouter.put('/kiosks/:kioskId/attendants/:attendantId', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession;
    if (!authSession || !['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: apenas gestores autorizados podem editar funcionários.',
      });
    }

    const { kioskId, attendantId } = req.params;

    // 1. Validação mandatória de PIN do Gerente
    const managerPin = (req.headers['x-manager-pin'] as string) || req.body?.managerPin;
    const pinAuth = await operationsStorage.validateManagerPinAction(kioskId, String(managerPin || ''));
    if (!pinAuth.success) {
      const status = pinAuth.locked ? 403 : 401;
      return res.status(status).json({
        success: false,
        errorMessage: pinAuth.errorMessage,
        locked: pinAuth.locked,
        lockedRemainingSeconds: pinAuth.lockedRemainingSeconds,
        remainingAttempts: pinAuth.remainingAttempts,
      });
    }

    const { name, role, status, pin } = req.body || {};

    const updated = await operationsStorage.updateAttendant(
      kioskId.trim(),
      attendantId.trim(),
      { name, role, status, pin },
      authSession.attendantId || authSession.operatorId
    );

    return res.status(200).json({ success: true, attendant: updated });
  } catch (err: any) {
    const msg = sanitizeErrorMessage(err, 'Erro ao editar funcionário.');
    const status = msg.includes('não encontrado') ? 404 : 400;
    return res.status(status).json({ success: false, errorMessage: msg });
  }
});

/**
 * DELETE /api/kiosks/:kioskId/attendants/:attendantId
 * Exclusão de funcionário (Exige autenticação de operador gestor + PIN do gerente com bloqueio persistido de 5 minutos)
 */
operationsRouter.delete('/kiosks/:kioskId/attendants/:attendantId', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const authSession = (req as any).operatorSession;
    if (!authSession || !['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: apenas gestores autorizados podem excluir funcionários.',
      });
    }

    const { kioskId, attendantId } = req.params;

    // 1. Validação mandatória de PIN do Gerente
    const managerPin = (req.headers['x-manager-pin'] as string) || req.body?.managerPin;
    const pinAuth = await operationsStorage.validateManagerPinAction(kioskId, String(managerPin || ''));
    if (!pinAuth.success) {
      const status = pinAuth.locked ? 403 : 401;
      return res.status(status).json({
        success: false,
        errorMessage: pinAuth.errorMessage,
        locked: pinAuth.locked,
        lockedRemainingSeconds: pinAuth.lockedRemainingSeconds,
        remainingAttempts: pinAuth.remainingAttempts,
      });
    }

    const deleted = await operationsStorage.deleteAttendant(
      kioskId.trim(),
      attendantId.trim(),
      authSession.attendantId || authSession.operatorId
    );

    if (!deleted) {
      return res.status(404).json({ success: false, errorMessage: 'Funcionário não encontrado.' });
    }

    return res.status(200).json({ success: true, message: 'Funcionário excluído com sucesso.' });
  } catch (err: any) {
    const msg = sanitizeErrorMessage(err, 'Erro ao excluir funcionário.');
    const status = msg.includes('não encontrado') ? 404 : 400;
    return res.status(status).json({ success: false, errorMessage: msg });
  }
});

operationsRouter.post('/kiosks/:kioskId/attendants/:attendantId/change-pin', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, attendantId } = req.params;
    const { currentPin, newPin } = req.body || {};
    const authSession = (req as any).operatorSession;
    const requestingAttendantId = authSession?.attendantId || authSession?.operatorId;

    if (typeof operationsStorage.changeAttendantPin !== 'function') {
      return res.status(500).json({
        success: false,
        errorMessage: 'Armazenamento não suporta alteração de PIN.',
      });
    }

    const result = await operationsStorage.changeAttendantPin({
      kioskId,
      attendantId,
      requestingAttendantId,
      currentPin: String(currentPin || ''),
      newPin: String(newPin || ''),
    });

    if (!result.success) {
      const isAccessDenied = result.locked || result.errorMessage?.includes('Acesso negado');
      const statusCode = isAccessDenied ? 403 : 400;
      return res.status(statusCode).json({
        success: false,
        errorMessage: result.errorMessage || 'Erro ao alterar o PIN do atendente.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'PIN do atendente alterado com sucesso.',
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      errorMessage: sanitizeErrorMessage(err, 'Erro ao alterar PIN do atendente.'),
    });
  }
});

operationsRouter.patch('/kiosks/:kioskId/attendants/:attendantId/status', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, attendantId } = req.params;
    const authSession = (req as any).operatorSession;
    if (!['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({ success: false, errorMessage: 'Acesso negado.' });
    }

    const { status, justification } = req.body || {};
    if (!['ativo', 'pausado', 'desativado'].includes(status)) {
      return res.status(400).json({ success: false, errorMessage: 'Status inválido.' });
    }

    await operationsStorage.updateAttendantStatus(
      kioskId.trim(),
      attendantId.trim(),
      status,
      authSession.attendantId || authSession.operatorId,
      justification ? String(justification) : undefined
    );
    return res.status(200).json({ success: true, message: 'Status atualizado com sucesso.' });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao atualizar status.' });
  }
});

operationsRouter.post('/kiosks/:kioskId/attendants/:attendantId/reset-pin', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, attendantId } = req.params;
    const authSession = (req as any).operatorSession;
    if (!['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({ success: false, errorMessage: 'Acesso negado.' });
    }

    const { newPin } = req.body || {};
    if (!newPin || typeof newPin !== 'string') {
      return res.status(400).json({ success: false, errorMessage: 'Novo PIN obrigatório.' });
    }

    await operationsStorage.resetAttendantPin(
      kioskId.trim(),
      attendantId.trim(),
      newPin.trim(),
      authSession.attendantId || authSession.operatorId
    );
    return res.status(200).json({ success: true, message: 'PIN redefinido com sucesso.' });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao redefinir PIN.' });
  }
});

operationsRouter.post('/kiosks/:kioskId/attendants/:attendantId/unlock', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, attendantId } = req.params;
    const authSession = (req as any).operatorSession;
    if (!['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({ success: false, errorMessage: 'Acesso negado.' });
    }

    await operationsStorage.unlockAttendantAccount(
      kioskId.trim(),
      attendantId.trim(),
      authSession.attendantId || authSession.operatorId
    );
    return res.status(200).json({ success: true, message: 'Conta desbloqueada com sucesso.' });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao desbloquear conta.' });
  }
});

operationsRouter.get('/kiosks/:kioskId/umbrellas/assignments', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const assignments = await operationsStorage.getUmbrellaAssignments(kioskId.trim());
    return res.status(200).json({ success: true, assignments });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao buscar atribuições.' });
  }
});

operationsRouter.post('/kiosks/:kioskId/umbrellas/assign', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;
    const { umbrellaNumber, attendantId, justification } = req.body || {};

    const num = Number(umbrellaNumber);
    if (isNaN(num) || num <= 0) {
      return res.status(400).json({ success: false, errorMessage: 'umbrellaNumber inválido.' });
    }

    await operationsStorage.assignUmbrellaAtomic({
      kioskId: kioskId.trim(),
      umbrellaNumber: num,
      newAttendantId: attendantId ? String(attendantId).trim() : null,
      performedByOperatorId: authSession.attendantId || authSession.operatorId,
      performedByName: authSession.name || 'Operador',
      justification: justification ? String(justification) : undefined,
    });

    return res.status(200).json({ success: true, message: 'Guarda-sol atribuído com sucesso.' });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao atribuir guarda-sol.' });
  }
});

operationsRouter.post('/kiosks/:kioskId/umbrellas/transfer/request', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;
    const { umbrellaNumber, targetAttendantId } = req.body || {};

    const num = Number(umbrellaNumber);
    if (isNaN(num) || num <= 0 || !targetAttendantId) {
      return res.status(400).json({ success: false, errorMessage: 'Parâmetros inválidos para transferência.' });
    }

    await operationsStorage.requestUmbrellaTransferAtomic({
      kioskId: kioskId.trim(),
      umbrellaNumber: num,
      targetAttendantId: String(targetAttendantId).trim(),
      requestedByOperatorId: authSession.attendantId || authSession.operatorId,
      requestedByName: authSession.name || 'Operador',
    });

    return res.status(200).json({ success: true, message: 'Solicitação de transferência enviada.' });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao solicitar transferência.' });
  }
});

operationsRouter.post('/kiosks/:kioskId/umbrellas/transfer/confirm', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;
    const { umbrellaNumber, accept } = req.body || {};

    const num = Number(umbrellaNumber);
    if (isNaN(num) || num <= 0 || typeof accept !== 'boolean') {
      return res.status(400).json({ success: false, errorMessage: 'Parâmetros inválidos.' });
    }

    await operationsStorage.confirmUmbrellaTransferAtomic({
      kioskId: kioskId.trim(),
      umbrellaNumber: num,
      accepted: accept,
      confirmedByOperatorId: authSession.attendantId || authSession.operatorId,
      confirmedByName: authSession.name || 'Operador',
    });

    return res.status(200).json({ success: true, message: accept ? 'Transferência confirmada.' : 'Transferência recusada.' });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao confirmar transferência.' });
  }
});

operationsRouter.post('/kiosks/:kioskId/umbrellas/transfer/direct', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;
    if (!['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({ success: false, errorMessage: 'Apenas gerentes ou supervisores podem fazer transferência direta.' });
    }

    const { umbrellaNumber, targetAttendantId, justification } = req.body || {};
    const num = Number(umbrellaNumber);
    if (isNaN(num) || num <= 0 || !justification || String(justification).trim().length < 5) {
      return res.status(400).json({ success: false, errorMessage: 'Justificativa obrigatória (mínimo de 5 caracteres).' });
    }

    await operationsStorage.directUmbrellaTransferAtomic({
      kioskId: kioskId.trim(),
      umbrellaNumber: num,
      newAttendantId: targetAttendantId ? String(targetAttendantId).trim() : '',
      performedByOperatorId: authSession.attendantId || authSession.operatorId,
      performedByName: authSession.name || 'Gerente',
      justification: String(justification).trim(),
    });

    return res.status(200).json({ success: true, message: 'Transferência direta realizada com sucesso.' });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao realizar transferência direta.' });
  }
});

operationsRouter.get('/kiosks/:kioskId/umbrellas/:umbrellaNumber/history', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, umbrellaNumber } = req.params;
    const num = Number(umbrellaNumber);
    if (isNaN(num)) {
      return res.status(400).json({ success: false, errorMessage: 'Número de guarda-sol inválido.' });
    }

    const history = await operationsStorage.getUmbrellaAssignmentHistory(kioskId.trim(), num);
    return res.status(200).json({ success: true, history });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao buscar histórico.' });
  }
});

operationsRouter.get('/kiosks/:kioskId/attendants/audit-log', requireOperatorFinancialReadAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;
    if (!['proprietario', 'gerente', 'supervisor'].includes(authSession.role)) {
      return res.status(403).json({ success: false, errorMessage: 'Acesso negado.' });
    }

    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const logs = await operationsStorage.getAuditLogs(kioskId.trim(), limit);
    return res.status(200).json({ success: true, logs });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao buscar logs de auditoria.' });
  }
});

// ============================================================================
// 6. GESTÃO DE CELULARES AUTORIZADOS E ROTEAMENTO DE NOTIFICAÇÕES (ETAPA 2)
// ============================================================================

/**
 * POST /api/kiosks/:kioskId/admin-action-ticket
 * Emite ticket de autorização administrativa temporária (máx 5 minutos)
 * Valida o PIN permanente no servidor e gera ticket de uso único para a operação específica
 * Nunca trafega o PIN repetidamente em headers HTTP e nunca o registra em logs
 */
operationsRouter.post('/kiosks/:kioskId/admin-action-ticket', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;

    if (authSession?.role === 'atendente') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: atendentes não possuem autorização administrativa.',
      });
    }

    if (!['proprietario', 'gerente'].includes(authSession?.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: somente o responsável pode solicitar autorização administrativa.',
      });
    }

    const { pin, action, ttlMinutes } = req.body || {};
    const validActions = ['manage_devices', 'transfer_manager', 'update_notifications'];

    if (!action || !validActions.includes(action)) {
      return res.status(400).json({
        success: false,
        errorMessage: `Finalidade da ação administrativa inválida. Escolha: ${validActions.join(', ')}`,
      });
    }

    // Validação mandatória de PIN do Gerente com proteção contra força bruta (5 min lockout)
    const pinAuth = await operationsStorage.validateManagerPinAction(kioskId, String(pin || ''));
    if (!pinAuth.success) {
      const status = pinAuth.locked ? 403 : 401;
      return res.status(status).json({
        success: false,
        errorMessage: pinAuth.errorMessage || 'PIN permanente incorreto.',
        locked: pinAuth.locked,
        lockedRemainingSeconds: pinAuth.lockedRemainingSeconds,
      });
    }

    const ttl = Math.min(5, Math.max(1, Number(ttlMinutes) || 5));
    const ticket = await operationsStorage.createAdminActionTicket({
      kioskId: kioskId.trim(),
      operatorId: authSession.operatorId,
      action: action as any,
      ttlMinutes: ttl,
    });

    return res.status(200).json({
      success: true,
      ticket: {
        ticketId: ticket.ticketId,
        kioskId: ticket.kioskId,
        action: ticket.action,
        expiresAt: ticket.expiresAt,
      },
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao gerar ticket administrativo.' });
  }
});

/**
 * POST /api/kiosks/:kioskId/devices/pairing-ticket
 * Gera código de pareamento temporário para autorização de novo celular
 * Exclusivo para o responsável pelo quiosque. Validade máxima de 10 minutos.
 */
operationsRouter.post('/kiosks/:kioskId/devices/pairing-ticket', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;

    if (authSession?.role === 'atendente') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: atendentes não têm permissão para gerar código de pareamento de celulares.',
      });
    }

    if (!['proprietario', 'gerente'].includes(authSession?.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: somente o responsável pode autorizar ou parear novos celulares.',
      });
    }

    const { attendantId, attendantName, isManagerDevice, deviceLabel, ttlMinutes } = req.body || {};
    const ttl = Math.min(10, Math.max(1, Number(ttlMinutes) || 10));

    const ticket = await operationsStorage.createPairingTicketAtomic({
      kioskId: kioskId.trim(),
      attendantId: attendantId ? String(attendantId).trim() : null,
      attendantName: attendantName ? String(attendantName).trim() : null,
      isManagerDevice: Boolean(isManagerDevice),
      deviceLabel: deviceLabel ? String(deviceLabel).trim() : null,
      ttlMinutes: ttl,
      createdByOperatorId: authSession.attendantId || authSession.operatorId,
    });

    return res.status(200).json({ success: true, ticket });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao criar ticket de pareamento.' });
  }
});

/**
 * POST /api/kiosks/:kioskId/devices/redeem-pairing
 * Resgata o código de pareamento no novo celular e cadastra o aparelho no quiosque
 * Uso único, com validação de expiração e vinculação estrita ao quiosque
 */
operationsRouter.post('/kiosks/:kioskId/devices/redeem-pairing', async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const { ticketCode, deviceId, deviceLabel } = req.body || {};

    if (!ticketCode || typeof ticketCode !== 'string' || !ticketCode.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Código de pareamento é obrigatório.' });
    }

    if (!deviceId || typeof deviceId !== 'string' || !deviceId.trim()) {
      return res.status(400).json({ success: false, errorMessage: 'Identificador do dispositivo (deviceId) é obrigatório.' });
    }

    const activeCheck = await ensureKioskActiveForCommercialOperation(kioskId.trim());
    if (!activeCheck.allowed) {
      return res.status(activeCheck.statusCode).json({
        success: false,
        reasonCode: activeCheck.reasonCode,
        errorMessage: activeCheck.errorMessage,
      });
    }

    const result = await operationsStorage.redeemPairingTicketAtomic({
      kioskId: kioskId.trim(),
      ticketCode: normalizePairingCode(ticketCode),
      deviceId: deviceId.trim(),
      deviceLabel: deviceLabel ? String(deviceLabel).trim() : undefined,
      clientIp: getClientIp(req),
    });

    if (!result.success || !result.device) {
      if (result.rateLimited || result.locked) {
        if (result.retryAfterSeconds) {
          res.setHeader('Retry-After', String(result.retryAfterSeconds));
        }
        return res.status(429).json({
          success: false,
          locked: Boolean(result.locked),
          rateLimited: Boolean(result.rateLimited),
          ...(result.retryAfterSeconds ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
          errorMessage: result.reason || 'Muitas tentativas de pareamento. Aguarde antes de tentar novamente.',
        });
      }
      return res.status(400).json({
        success: false,
        errorMessage: result.reason || 'Código de pareamento inválido ou expirado.',
      });
    }

    return res.status(200).json({
      success: true,
      device: result.device,
      message: 'Celular autorizado com sucesso no quiosque.',
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: sanitizeErrorMessage(err, 'Erro ao resgatar pareamento.') });
  }
});

/**
 * GET /api/kiosks/:kioskId/authorized-devices
 * Consulta lista de aparelhos celulares autorizados no quiosque
 */
operationsRouter.get('/kiosks/:kioskId/authorized-devices', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;

    if (authSession?.role === 'atendente') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: consulta de celulares restrita ao responsável pelo quiosque.',
      });
    }

    if (!['proprietario', 'gerente', 'supervisor'].includes(authSession?.role)) {
      return res.status(403).json({ success: false, errorMessage: 'Acesso negado.' });
    }

    const devices = await operationsStorage.getAuthorizedDevices(kioskId.trim());
    return res.status(200).json({ success: true, devices });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao buscar celulares autorizados.' });
  }
});

/**
 * PATCH /api/kiosks/:kioskId/authorized-devices/:deviceId/status
 * Ativa ou desativa um aparelho celular autorizado
 * Se desativado, revoga imediatamente as sessões ativas do aparelho
 */
operationsRouter.patch('/kiosks/:kioskId/authorized-devices/:deviceId/status', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, deviceId } = req.params;
    const authSession = (req as any).operatorSession;

    if (authSession?.role === 'atendente') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: atendentes não têm permissão para alterar status de celulares.',
      });
    }

    if (!['proprietario', 'gerente'].includes(authSession?.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: somente o responsável pode ativar ou desativar aparelhos.',
      });
    }

    const { status } = req.body || {};
    if (!status || !['ativo', 'desativado'].includes(status)) {
      return res.status(400).json({ success: false, errorMessage: 'Status inválido. Escolha "ativo" ou "desativado".' });
    }

    const updated = await operationsStorage.updateDeviceStatusAtomic(
      kioskId.trim(),
      deviceId.trim(),
      status,
      authSession.attendantId || authSession.operatorId
    );

    return res.status(200).json({ success: true, device: updated });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao atualizar status do aparelho.' });
  }
});

/**
 * DELETE /api/kiosks/:kioskId/authorized-devices/:deviceId
 * Remove definitivamente um aparelho celular autorizado do quiosque
 */
operationsRouter.delete('/kiosks/:kioskId/authorized-devices/:deviceId', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, deviceId } = req.params;
    const authSession = (req as any).operatorSession;

    if (authSession?.role === 'atendente') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: atendentes não têm permissão para remover celulares.',
      });
    }

    if (!['proprietario', 'gerente'].includes(authSession?.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: somente o responsável pode excluir aparelhos.',
      });
    }

    const removed = await operationsStorage.removeAuthorizedDeviceAtomic(
      kioskId.trim(),
      deviceId.trim(),
      authSession.attendantId || authSession.operatorId
    );

    if (!removed) {
      return res.status(404).json({ success: false, errorMessage: 'Aparelho não encontrado.' });
    }

    return res.status(200).json({ success: true, message: 'Aparelho removido com sucesso.' });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao remover aparelho.' });
  }
});

/**
 * POST /api/kiosks/:kioskId/authorized-devices/:deviceId/set-manager
 * Transfere a função de aparelho principal para outro celular ativo
 * Garante atomicamente e via índice único a unicidade do aparelho principal
 */
operationsRouter.post('/kiosks/:kioskId/authorized-devices/:deviceId/set-manager', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId, deviceId } = req.params;
    const authSession = (req as any).operatorSession;

    if (authSession?.role === 'atendente') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: atendentes não podem definir ou transferir o aparelho principal.',
      });
    }

    if (!['proprietario', 'gerente'].includes(authSession?.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: somente o responsável pode definir ou transferir o aparelho principal.',
      });
    }

    const updated = await operationsStorage.setManagerDeviceAtomic(
      kioskId.trim(),
      deviceId.trim(),
      authSession.attendantId || authSession.operatorId
    );

    return res.status(200).json({ success: true, device: updated });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao transferir aparelho principal.' });
  }
});

/**
 * GET /api/kiosks/:kioskId/notifications/config
 * Consulta a configuração de destino de notificações do quiosque
 */
operationsRouter.get('/kiosks/:kioskId/notifications/config', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const config = await operationsStorage.getNotificationConfig(kioskId.trim());
    return res.status(200).json({ success: true, config });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao consultar configuração de notificações.' });
  }
});

/**
 * PUT /api/kiosks/:kioskId/notifications/config
 * Atualiza o destino de notificações (todos vs responsavel_apenas)
 * Exclusivo para o responsável pelo quiosque
 */
operationsRouter.put('/kiosks/:kioskId/notifications/config', requireOperatorAuth, async (req: Request, res: Response) => {
  try {
    const { kioskId } = req.params;
    const authSession = (req as any).operatorSession;

    if (authSession?.role === 'atendente') {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: atendentes não têm permissão para alterar a configuração de notificações.',
      });
    }

    if (!['proprietario', 'gerente'].includes(authSession?.role)) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Acesso negado: somente o responsável pode alterar as configurações de notificações.',
      });
    }

    const { notificationTarget } = req.body || {};
    if (!notificationTarget || !['todos', 'responsavel_apenas'].includes(notificationTarget)) {
      return res.status(400).json({
        success: false,
        errorMessage: 'Destino de notificação inválido. Escolha "todos" ou "responsavel_apenas".',
      });
    }

    const config = await operationsStorage.updateNotificationConfig(
      kioskId.trim(),
      notificationTarget,
      authSession.attendantId || authSession.operatorId
    );

    return res.status(200).json({ success: true, config });
  } catch (err: any) {
    return res.status(400).json({ success: false, errorMessage: err?.message || 'Erro ao atualizar configuração de notificações.' });
  }
});

/**
 * GET /api/kiosks/:kioskId/daily-closing & GET /api/kiosks/:kioskId/daily-closings
 * Consulta resumo do dia (vendas, gorjetas, comissão de 2%, pendências) e histórico persistido
 * de fechamentos diários do caixa (Exclusivo para proprietário ou gerente do próprio quiosque)
 */
operationsRouter.get(
  ['/kiosks/:kioskId/daily-closing', '/kiosks/:kioskId/daily-closings'],
  requireOperatorFinancialReadAuth,
  async (req: Request, res: Response) => {
    try {
      const cleanKioskId = (req.params.kioskId || '').trim();
      const authSession = (req as any).operatorSession;

      if (!authSession || authSession.kioskId !== cleanKioskId) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: operador não possui autorização para consultar o caixa de outro quiosque.',
        });
      }

      if (!['proprietario', 'gerente'].includes(authSession.role)) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: consulta de fechamento diário é exclusiva do proprietário ou gerente do quiosque.',
        });
      }

      const dateParam = typeof req.query?.date === 'string' && req.query.date.trim() ? req.query.date.trim() : undefined;
      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 30;
      const safeLimit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(200, Math.floor(limitParam)) : 30;

      const summary = await operationsStorage.getDailyClosingSummary(cleanKioskId, dateParam);
      const closings = await operationsStorage.getDailyCashClosings(cleanKioskId, {
        date: dateParam,
        limit: safeLimit,
      });

      return res.status(200).json({
        success: true,
        summary,
        closings,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao consultar fechamento diário.');
      if (msg.includes('não encontrado')) {
        return res.status(404).json({ success: false, errorMessage: msg });
      }
      if (msg.includes('Data de fechamento')) {
        return res.status(400).json({ success: false, errorMessage: msg });
      }
      return res.status(500).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * POST /api/kiosks/:kioskId/daily-closing & POST /api/kiosks/:kioskId/daily-closings
 * Fechamento diário consolidado de caixa (Exclusivo para proprietário ou gerente do próprio quiosque).
 * Todos os totais financeiros e a comissão de 2% (excluindo gorjetas) são calculados no backend
 * exclusivamente a partir dos lançamentos reais persistidos no banco de dados.
 */
operationsRouter.post(
  ['/kiosks/:kioskId/daily-closing', '/kiosks/:kioskId/daily-closings'],
  requireOperatorAuth,
  async (req: Request, res: Response) => {
    try {
      const cleanKioskId = (req.params.kioskId || '').trim();
      const authSession = (req as any).operatorSession;

      if (!authSession || authSession.kioskId !== cleanKioskId) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: operador não possui autorização para fechar o caixa de outro quiosque.',
        });
      }

      if (authSession.role === 'atendente') {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: atendentes não têm permissão para realizar fechamento diário de caixa.',
        });
      }

      if (!['proprietario', 'gerente'].includes(authSession.role)) {
        return res.status(403).json({
          success: false,
          errorMessage: 'Acesso negado: fechamento diário de caixa é exclusivo do proprietário ou gerente do quiosque.',
        });
      }

      const rawDate = typeof req.body?.date === 'string' ? req.body.date : undefined;
      const rawNotes = typeof req.body?.notes === 'string' ? req.body.notes : undefined;

      const { closing, alreadyClosed } = await operationsStorage.recordDailyCashClosing({
        kioskId: cleanKioskId,
        closingDate: rawDate,
        closedByOperatorId: authSession.attendantId || authSession.operatorId,
        closedByOperatorName: authSession.name || 'Responsável pelo Quiosque',
        closedByRole: authSession.role,
        closedByDeviceId: authSession.deviceId,
        notes: rawNotes,
      });

      const summary = await operationsStorage.getDailyClosingSummary(cleanKioskId, closing.closingDate);
      const closings = await operationsStorage.getDailyCashClosings(cleanKioskId, { limit: 30 });

      return res.status(200).json({
        success: true,
        alreadyClosed,
        message: alreadyClosed
          ? 'Fechamento diário de caixa já havia sido registrado sem novas vendas pendentes no período.'
          : 'Fechamento diário de caixa registrado com sucesso.',
        kioskId: cleanKioskId,
        closing,
        summary,
        closings,
        closedAt: closing.closedAt,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao realizar fechamento diário.');
      if (msg.includes('não encontrado')) {
        return res.status(404).json({ success: false, errorMessage: msg });
      }
      if (msg.includes('Data de fechamento')) {
        return res.status(400).json({ success: false, errorMessage: msg });
      }
      if (msg.includes('Acesso negado')) {
        return res.status(403).json({ success: false, errorMessage: msg });
      }
      return res.status(500).json({ success: false, errorMessage: msg });
    }
  }
);

// ============================================================================
// MODO DE ACESSO FINANCEIRO E EXPORTAÇÃO DE DADOS (ETAPA C)
// ============================================================================

const ALLOWED_CYCLE_STATUSES: readonly BillingCycleStatus[] = [
  'aberto',
  'emitido',
  'parcialmente_pago',
  'pago',
  'vencido',
  'inadimplente_suspenso',
  'sem_movimento',
  'cancelado',
];

const ALLOWED_PAYMENT_STATUSES: readonly BillingPaymentStatus[] = ['confirmado', 'estornado'];

function validateKioskFinancialAccess(
  req: Request,
  res: Response
): { kioskId: string; authSession: OperatorSessionPayload } | null {
  const cleanKioskId = (req.params.kioskId || '').trim();
  const authSession = (req as any).operatorSession as OperatorSessionPayload | undefined;

  if (!authSession || !cleanKioskId || authSession.kioskId !== cleanKioskId) {
    res.status(403).json({
      success: false,
      errorMessage: 'Acesso negado: operador não possui autorização financeira para este quiosque.',
    });
    return null;
  }

  if (!['proprietario', 'gerente'].includes(authSession.role)) {
    res.status(403).json({
      success: false,
      errorMessage:
        'Acesso negado: demonstrativos, histórico financeiro e exportação de dados são exclusivos do proprietário ou gerente do quiosque.',
    });
    return null;
  }

  return { kioskId: cleanKioskId, authSession };
}

function isValidIsoDateString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

/**
 * GET /api/kiosks/:kioskId/billing/cycles
 * Lista demonstrativos e cobranças do quiosque (permitido inclusive em suspensão por inadimplência para proprietário/gerente).
 */
operationsRouter.get(
  '/kiosks/:kioskId/billing/cycles',
  requireOperatorFinancialReadAuth,
  async (req: Request, res: Response) => {
    try {
      const access = validateKioskFinancialAccess(req, res);
      if (!access) return;

      const kiosk = await operationsStorage.getKiosk(access.kioskId);
      if (!kiosk) {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }

      const rawStatus = typeof req.query?.status === 'string' ? req.query.status.trim() : undefined;
      if (rawStatus && !ALLOWED_CYCLE_STATUSES.includes(rawStatus as BillingCycleStatus)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Filtro de status de demonstrativo inválido.',
        });
      }

      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 100;
      const safeLimit =
        Number.isFinite(limitParam) && limitParam > 0 ? Math.min(300, Math.floor(limitParam)) : 100;

      const [cycles, billingMeta] = await Promise.all([
        operationsStorage.getBillingCycles({
          kioskId: access.kioskId,
          status: rawStatus as BillingCycleStatus | undefined,
          limit: safeLimit,
        }),
        operationsStorage.getKioskBillingMetadata
          ? operationsStorage.getKioskBillingMetadata(access.kioskId)
          : Promise.resolve(null),
      ]);

      const financialReadOnlyMode =
        kiosk.status === 'suspenso' && kiosk.billingStatus === 'suspenso_inadimplencia';

      return res.status(200).json({
        success: true,
        financialReadOnlyMode,
        kioskId: access.kioskId,
        kioskStatus: kiosk.status || 'ativo',
        billingStatus: kiosk.billingStatus || billingMeta?.billingStatus || 'regular',
        suspensionReason: kiosk.suspensionReason || null,
        cycles,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar demonstrativos financeiros do quiosque.'),
      });
    }
  }
);

/**
 * GET /api/kiosks/:kioskId/billing/cycles/:cycleId
 * Detalhamento de um demonstrativo específico com vendas vinculadas e pagamentos registrados.
 */
operationsRouter.get(
  '/kiosks/:kioskId/billing/cycles/:cycleId',
  requireOperatorFinancialReadAuth,
  async (req: Request, res: Response) => {
    try {
      const access = validateKioskFinancialAccess(req, res);
      if (!access) return;

      const cycleId = (req.params.cycleId || '').trim();
      if (!cycleId) {
        return res.status(400).json({ success: false, errorMessage: 'cycleId é obrigatório.' });
      }

      const [kiosk, cycle] = await Promise.all([
        operationsStorage.getKiosk(access.kioskId),
        operationsStorage.getBillingCycleById(cycleId),
      ]);

      if (!kiosk) {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }
      if (!cycle || cycle.kioskId !== access.kioskId) {
        return res.status(404).json({ success: false, errorMessage: 'Demonstrativo não encontrado para este quiosque.' });
      }

      const [closings, payments] = await Promise.all([
        operationsStorage.getBillingCycleClosings(cycleId),
        operationsStorage.getBillingPayments({ kioskId: access.kioskId, cycleId, limit: 200 }),
      ]);

      const financialReadOnlyMode =
        kiosk.status === 'suspenso' && kiosk.billingStatus === 'suspenso_inadimplencia';

      return res.status(200).json({
        success: true,
        financialReadOnlyMode,
        kioskStatus: kiosk.status || 'ativo',
        billingStatus: kiosk.billingStatus || 'regular',
        cycle,
        closings,
        payments,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar detalhes do demonstrativo.'),
      });
    }
  }
);

/**
 * GET /api/kiosks/:kioskId/billing/payments
 * Consulta de pagamentos registrados nos demonstrativos do quiosque.
 */
operationsRouter.get(
  '/kiosks/:kioskId/billing/payments',
  requireOperatorFinancialReadAuth,
  async (req: Request, res: Response) => {
    try {
      const access = validateKioskFinancialAccess(req, res);
      if (!access) return;

      const kiosk = await operationsStorage.getKiosk(access.kioskId);
      if (!kiosk) {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }

      const cycleId = typeof req.query?.cycleId === 'string' && req.query.cycleId.trim() ? req.query.cycleId.trim() : undefined;
      const rawStatus = typeof req.query?.status === 'string' && req.query.status.trim() ? req.query.status.trim() : undefined;
      if (rawStatus && !ALLOWED_PAYMENT_STATUSES.includes(rawStatus as BillingPaymentStatus)) {
        return res.status(400).json({ success: false, errorMessage: 'Filtro de status de pagamento inválido.' });
      }

      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 200;
      const safeLimit =
        Number.isFinite(limitParam) && limitParam > 0 ? Math.min(500, Math.floor(limitParam)) : 200;

      const payments = await operationsStorage.getBillingPayments({
        kioskId: access.kioskId,
        cycleId,
        status: rawStatus as BillingPaymentStatus | undefined,
        limit: safeLimit,
      });

      const financialReadOnlyMode =
        kiosk.status === 'suspenso' && kiosk.billingStatus === 'suspenso_inadimplencia';

      return res.status(200).json({
        success: true,
        financialReadOnlyMode,
        kioskId: access.kioskId,
        kioskStatus: kiosk.status || 'ativo',
        billingStatus: kiosk.billingStatus || 'regular',
        payments,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar pagamentos financeiros do quiosque.'),
      });
    }
  }
);

/**
 * GET /api/kiosks/:kioskId/billing/sales-history
 * Consulta histórico consolidado de vendas, comandas encerradas e fechamentos de caixa (somente leitura).
 */
operationsRouter.get(
  '/kiosks/:kioskId/billing/sales-history',
  requireOperatorFinancialReadAuth,
  async (req: Request, res: Response) => {
    try {
      const access = validateKioskFinancialAccess(req, res);
      if (!access) return;

      const startDate = typeof req.query?.startDate === 'string' && req.query.startDate.trim() ? req.query.startDate.trim() : undefined;
      const endDate = typeof req.query?.endDate === 'string' && req.query.endDate.trim() ? req.query.endDate.trim() : undefined;

      if ((startDate && !isValidIsoDateString(startDate)) || (endDate && !isValidIsoDateString(endDate))) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Formato de data inválido. Utilize YYYY-MM-DD.',
        });
      }

      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 300;
      const safeLimit =
        Number.isFinite(limitParam) && limitParam > 0 ? Math.min(500, Math.floor(limitParam)) : 300;

      const overview = await getKioskFinancialOverview(operationsStorage, {
        kioskId: access.kioskId,
        startDate,
        endDate,
        limit: safeLimit,
      });

      const financialReadOnlyMode =
        overview.kiosk.operationalStatus === 'suspenso' &&
        overview.kiosk.billingStatus === 'suspenso_inadimplencia';

      return res.status(200).json({
        success: true,
        financialReadOnlyMode,
        kiosk: overview.kiosk,
        summary: overview.summary,
        sales: overview.sales,
        closedReceipts: overview.closedReceipts,
        dailyCashClosings: overview.dailyCashClosings,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao consultar histórico financeiro de vendas e comandas.');
      if (msg.includes('não encontrado')) {
        return res.status(404).json({ success: false, errorMessage: msg });
      }
      return res.status(500).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * GET /api/kiosks/:kioskId/billing/export
 * Exportação segura (JSON ou CSV) de demonstrativos, pagamentos, vendas e comandas encerradas.
 */
operationsRouter.get(
  '/kiosks/:kioskId/billing/export',
  requireOperatorFinancialReadAuth,
  async (req: Request, res: Response) => {
    try {
      const access = validateKioskFinancialAccess(req, res);
      if (!access) return;

      const rawFormat = typeof req.query?.format === 'string' ? req.query.format.trim().toLowerCase() : 'json';
      if (!['json', 'csv'].includes(rawFormat)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Formato de exportação inválido. Utilize "json" ou "csv".',
        });
      }

      const startDate = typeof req.query?.startDate === 'string' && req.query.startDate.trim() ? req.query.startDate.trim() : undefined;
      const endDate = typeof req.query?.endDate === 'string' && req.query.endDate.trim() ? req.query.endDate.trim() : undefined;

      if ((startDate && !isValidIsoDateString(startDate)) || (endDate && !isValidIsoDateString(endDate))) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Formato de data inválido. Utilize YYYY-MM-DD.',
        });
      }

      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 500;
      const safeLimit =
        Number.isFinite(limitParam) && limitParam > 0 ? Math.min(1000, Math.floor(limitParam)) : 500;

      const exported = await buildKioskFinancialExport(operationsStorage, {
        kioskId: access.kioskId,
        format: rawFormat as 'json' | 'csv',
        startDate,
        endDate,
        limit: safeLimit,
      });

      const financialReadOnlyMode =
        exported.overview.kiosk.operationalStatus === 'suspenso' &&
        exported.overview.kiosk.billingStatus === 'suspenso_inadimplencia';

      if (exported.format === 'csv') {
        res.setHeader('Content-Type', exported.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
        return res.status(200).send(exported.csvContent || '');
      }

      return res.status(200).json({
        success: true,
        financialReadOnlyMode,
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

const ALLOWED_NOTICE_CHANNELS: readonly BillingNoticeChannel[] = ['in_app', 'email'];
const ALLOWED_NOTICE_DELIVERY_STATUSES: readonly BillingNoticeDeliveryStatus[] = [
  'pendente',
  'enviado',
  'falhou',
  'nao_configurado',
];

/**
 * GET /api/kiosks/:kioskId/billing/notices
 * Consulta os avisos de cobrança e inadimplência do quiosque (permitido inclusive em suspensão por
 * inadimplência para proprietário/gerente).
 */
operationsRouter.get(
  '/kiosks/:kioskId/billing/notices',
  requireOperatorFinancialReadAuth,
  async (req: Request, res: Response) => {
    try {
      const access = validateKioskFinancialAccess(req, res);
      if (!access) return;

      if (typeof operationsStorage.listKioskBillingNotices !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Consulta de avisos de cobrança não disponível no adaptador atual.',
        });
      }

      const kiosk = await operationsStorage.getKiosk(access.kioskId);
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
      const unreadOnly =
        typeof req.query?.unreadOnly === 'string' &&
        req.query.unreadOnly.trim().toLowerCase() === 'true';

      if (noticeType && !ALL_BILLING_NOTICE_TYPES.includes(noticeType as BillingNoticeType)) {
        return res.status(400).json({ success: false, errorMessage: 'Filtro noticeType inválido.' });
      }
      if (channel && !ALLOWED_NOTICE_CHANNELS.includes(channel as BillingNoticeChannel)) {
        return res.status(400).json({ success: false, errorMessage: 'Filtro channel inválido.' });
      }
      if (
        deliveryStatus &&
        !ALLOWED_NOTICE_DELIVERY_STATUSES.includes(deliveryStatus as BillingNoticeDeliveryStatus)
      ) {
        return res
          .status(400)
          .json({ success: false, errorMessage: 'Filtro deliveryStatus inválido.' });
      }

      const limitParam = req.query?.limit !== undefined ? Number(req.query.limit) : 100;
      const safeLimit =
        Number.isFinite(limitParam) && limitParam > 0
          ? Math.min(300, Math.floor(limitParam))
          : 100;

      const notices = await operationsStorage.listKioskBillingNotices({
        kioskId: access.kioskId,
        cycleId,
        noticeType: noticeType as BillingNoticeType | undefined,
        channel: channel as BillingNoticeChannel | undefined,
        deliveryStatus: deliveryStatus as BillingNoticeDeliveryStatus | undefined,
        unreadOnly,
        limit: safeLimit,
      });

      const financialReadOnlyMode =
        kiosk.status === 'suspenso' && kiosk.billingStatus === 'suspenso_inadimplencia';
      const unreadCount = notices.filter((n) => n.readAt === null).length;

      return res.status(200).json({
        success: true,
        financialReadOnlyMode,
        kioskId: access.kioskId,
        kioskStatus: kiosk.status || 'ativo',
        billingStatus: kiosk.billingStatus || 'regular',
        unreadCount,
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
 * POST /api/kiosks/:kioskId/billing/notices/:noticeId/read
 * Marca aviso de cobrança como lido de forma idempotente (proprietário/gerente, inclusive em
 * suspensão por inadimplência).
 */
operationsRouter.post(
  '/kiosks/:kioskId/billing/notices/:noticeId/read',
  requireOperatorFinancialReadAuth,
  async (req: Request, res: Response) => {
    try {
      const access = validateKioskFinancialAccess(req, res);
      if (!access) return;

      if (typeof operationsStorage.markBillingNoticeAsReadAtomic !== 'function') {
        return res.status(500).json({
          success: false,
          errorMessage: 'Marcação de leitura de avisos não disponível no adaptador atual.',
        });
      }

      const cleanNoticeId = (req.params.noticeId || '').trim();
      if (!cleanNoticeId) {
        return res.status(400).json({ success: false, errorMessage: 'noticeId é obrigatório.' });
      }

      const kiosk = await operationsStorage.getKiosk(access.kioskId);
      if (!kiosk) {
        return res.status(404).json({ success: false, errorMessage: 'Quiosque não encontrado.' });
      }

      const outcome = await operationsStorage.markBillingNoticeAsReadAtomic({
        kioskId: access.kioskId,
        noticeId: cleanNoticeId,
      });

      if (!outcome.found || !outcome.notice) {
        return res.status(404).json({
          success: false,
          errorMessage: 'Aviso de cobrança não encontrado para este quiosque.',
        });
      }

      const financialReadOnlyMode =
        kiosk.status === 'suspenso' && kiosk.billingStatus === 'suspenso_inadimplencia';

      return res.status(200).json({
        success: true,
        financialReadOnlyMode,
        alreadyRead: outcome.alreadyRead,
        notice: outcome.notice,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao marcar aviso de cobrança como lido.'),
      });
    }
  }
);

// ============================================================================
// MÓDULO FINANCEIRO COMPLETO — TAXAS, RELATÓRIOS, HISTÓRICO E EXPORTAÇÕES
// Exclusivo ao proprietário autenticado do respectivo quiosque (isolamento estrito).
// ============================================================================

function parseFinancialFilterQuery(query: Request['query']): {
  periodPreset: FinancialPeriodPreset;
  startDate: string | null;
  endDate: string | null;
  modality: PosPaymentModality | null;
  status: PaymentEntryStatus | null;
  search: string | null;
  limit: number;
} {
  const allowedPresets = new Set([
    'hoje',
    'ontem',
    'ultimos_7_dias',
    'ultimos_30_dias',
    'este_mes',
    'mes_anterior',
    'personalizado',
  ]);
  const rawPreset = typeof query.periodPreset === 'string' ? query.periodPreset.trim() : 'este_mes';
  const periodPreset = (
    allowedPresets.has(rawPreset) ? rawPreset : 'este_mes'
  ) as FinancialPeriodPreset;

  const startDate = typeof query.startDate === 'string' && query.startDate.trim() ? query.startDate.trim() : null;
  const endDate = typeof query.endDate === 'string' && query.endDate.trim() ? query.endDate.trim() : null;

  let modality: PosPaymentModality | null = null;
  if (typeof query.modality === 'string' && query.modality.trim() && query.modality.trim() !== 'todas') {
    const m = query.modality.trim();
    if (!isValidPosPaymentModality(m)) {
      throw new Error('Modalidade de pagamento inválida para filtro.');
    }
    modality = m;
  }

  let status: PaymentEntryStatus | null = null;
  if (typeof query.status === 'string' && query.status.trim() && query.status.trim() !== 'todos') {
    const s = query.status.trim();
    if (!isValidPaymentEntryStatus(s)) {
      throw new Error('Status de pagamento inválido para filtro.');
    }
    status = s;
  }

  const search =
    typeof query.search === 'string' && query.search.trim()
      ? query.search.trim().slice(0, 80)
      : null;

  const rawLimit = Number(query.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(2000, Math.floor(rawLimit)) : 500;

  return { periodPreset, startDate, endDate, modality, status, search, limit };
}

/**
 * GET /api/kiosks/:kioskId/finance/rates
 */
operationsRouter.get(
  '/kiosks/:kioskId/finance/rates',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload;
      const kioskId = authSession.kioskId;
      if (!operationsStorage.getKioskPaymentRates) {
        return res.status(501).json({ success: false, errorMessage: 'Módulo de taxas indisponível.' });
      }
      const [rates, history] = await Promise.all([
        operationsStorage.getKioskPaymentRates(kioskId),
        operationsStorage.getKioskPaymentRateHistory
          ? operationsStorage.getKioskPaymentRateHistory(kioskId, 50)
          : Promise.resolve([]),
      ]);
      return res.status(200).json({ success: true, kioskId, rates, history });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar taxas de pagamento.'),
      });
    }
  }
);

/**
 * PUT /api/kiosks/:kioskId/finance/rates
 */
operationsRouter.put(
  '/kiosks/:kioskId/finance/rates',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload;
      const kioskId = authSession.kioskId;
      if (!operationsStorage.updateKioskPaymentRates) {
        return res.status(501).json({ success: false, errorMessage: 'Módulo de taxas indisponível.' });
      }

      const body = req.body || {};
      const parsed: Record<PosPaymentModality, number> = {
        credito: 0,
        debito: 0,
        pix: 0,
        dinheiro: 0,
      };
      for (const mod of ['credito', 'debito', 'pix', 'dinheiro'] as const) {
        const check = validatePaymentFeePercentage(body[mod]);
        if (!check.valid || check.value === null) {
          return res.status(400).json({
            success: false,
            errorMessage: `Taxa inválida para ${mod}: ${check.error}`,
          });
        }
        parsed[mod] = check.value;
      }

      const result = await operationsStorage.updateKioskPaymentRates({
        kioskId,
        rates: parsed,
        updatedByOperatorId: authSession.operatorId,
        updatedByName: authSession.name || 'Proprietário',
        deviceId: authSession.deviceId,
        clientIp: getClientIp(req),
      });

      return res.status(200).json({
        success: true,
        kioskId,
        rates: result.rates,
        history: result.history,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao salvar taxas de pagamento.');
      const code = msg.includes('inválid') || msg.includes('Taxa') ? 400 : 500;
      return res.status(code).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * GET /api/kiosks/:kioskId/finance/summary
 */
operationsRouter.get(
  '/kiosks/:kioskId/finance/summary',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload;
      const kioskId = authSession.kioskId;
      if (!operationsStorage.getKioskFinancialReport) {
        return res.status(501).json({ success: false, errorMessage: 'Relatório financeiro indisponível.' });
      }
      const filters = parseFinancialFilterQuery(req.query);
      const report = await operationsStorage.getKioskFinancialReport({
        kioskId,
        ...filters,
      });
      return res.status(200).json({ success: true, report });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao gerar relatório financeiro.');
      const isBadRequest =
        msg.includes('inválid') ||
        msg.includes('data inicial') ||
        msg.includes('período personalizado') ||
        msg.includes('Modalidade') ||
        msg.includes('Status');
      return res.status(isBadRequest ? 400 : 500).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * GET /api/kiosks/:kioskId/finance/transactions
 */
operationsRouter.get(
  '/kiosks/:kioskId/finance/transactions',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload;
      const kioskId = authSession.kioskId;
      if (!operationsStorage.getKioskFinancialReport) {
        return res.status(501).json({ success: false, errorMessage: 'Histórico financeiro indisponível.' });
      }
      const filters = parseFinancialFilterQuery(req.query);
      const report = await operationsStorage.getKioskFinancialReport({
        kioskId,
        ...filters,
      });
      return res.status(200).json({
        success: true,
        kioskId,
        transactions: report.transactions,
        totalMatching: report.totalTransactionsMatching,
        startDate: report.startDate,
        endDate: report.endDate,
      });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao listar histórico de pagamentos.');
      const isBadRequest =
        msg.includes('inválid') || msg.includes('data inicial') || msg.includes('período');
      return res.status(isBadRequest ? 400 : 500).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * GET /api/kiosks/:kioskId/finance/transactions/:entryId
 */
operationsRouter.get(
  '/kiosks/:kioskId/finance/transactions/:entryId',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload;
      const kioskId = authSession.kioskId;
      const entryId = String(req.params.entryId || '').trim();
      if (!entryId) {
        return res.status(400).json({ success: false, errorMessage: 'ID do pagamento é obrigatório.' });
      }
      if (!operationsStorage.getKioskFinancialTransactionById) {
        return res.status(501).json({ success: false, errorMessage: 'Consulta de detalhe indisponível.' });
      }
      const transaction = await operationsStorage.getKioskFinancialTransactionById(kioskId, entryId);
      if (!transaction) {
        return res.status(404).json({
          success: false,
          errorMessage: 'Pagamento não encontrado neste quiosque.',
        });
      }
      return res.status(200).json({ success: true, transaction });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorMessage: sanitizeErrorMessage(err, 'Erro ao consultar detalhe do pagamento.'),
      });
    }
  }
);

/**
 * PATCH /api/kiosks/:kioskId/finance/transactions/:entryId/status
 */
operationsRouter.patch(
  '/kiosks/:kioskId/finance/transactions/:entryId/status',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload;
      const kioskId = authSession.kioskId;
      const entryId = String(req.params.entryId || '').trim();
      const newStatus = req.body?.status;
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : null;

      if (!entryId) {
        return res.status(400).json({ success: false, errorMessage: 'ID do pagamento é obrigatório.' });
      }
      if (!isValidPaymentEntryStatus(newStatus)) {
        return res.status(400).json({
          success: false,
          errorMessage: 'Status inválido. Use: confirmado, pendente, cancelado ou estornado.',
        });
      }
      if (!operationsStorage.updateFinancialTransactionStatus) {
        return res.status(501).json({ success: false, errorMessage: 'Atualização de status indisponível.' });
      }

      const transaction = await operationsStorage.updateFinancialTransactionStatus({
        kioskId,
        entryId,
        newStatus,
        reason,
        updatedByOperatorId: authSession.operatorId,
        updatedByName: authSession.name || 'Proprietário',
        deviceId: authSession.deviceId,
        clientIp: getClientIp(req),
      });

      return res.status(200).json({ success: true, transaction });
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao atualizar status do pagamento.');
      const code = msg.includes('não encontrado')
        ? 404
        : msg.includes('não permitida') || msg.includes('inválido')
        ? 409
        : 500;
      return res.status(code).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * GET /api/kiosks/:kioskId/finance/export/csv
 */
operationsRouter.get(
  '/kiosks/:kioskId/finance/export/csv',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload;
      const kioskId = authSession.kioskId;
      if (!operationsStorage.getKioskFinancialReport) {
        return res.status(501).json({ success: false, errorMessage: 'Exportação indisponível.' });
      }
      const filters = parseFinancialFilterQuery({ ...req.query, limit: '2000' });
      const report = await operationsStorage.getKioskFinancialReport({ kioskId, ...filters });
      const csv = buildFinancialCsv(report);
      const safeFileName = `praiapay-financeiro-${report.startDate}-a-${report.endDate}.csv`;

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.status(200).send(csv);
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao exportar relatório CSV.');
      const code = msg.includes('inválid') || msg.includes('data inicial') ? 400 : 500;
      return res.status(code).json({ success: false, errorMessage: msg });
    }
  }
);

/**
 * GET /api/kiosks/:kioskId/finance/export/pdf
 */
operationsRouter.get(
  '/kiosks/:kioskId/finance/export/pdf',
  requireOperatorAuth,
  requireKioskOwnerAuth,
  async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).operatorSession as OperatorSessionPayload;
      const kioskId = authSession.kioskId;
      if (!operationsStorage.getKioskFinancialReport) {
        return res.status(501).json({ success: false, errorMessage: 'Exportação indisponível.' });
      }
      const filters = parseFinancialFilterQuery({ ...req.query, limit: '500' });
      const report = await operationsStorage.getKioskFinancialReport({ kioskId, ...filters });
      const pdfBuffer = buildFinancialPdfBuffer(report);
      const safeFileName = `praiapay-financeiro-${report.startDate}-a-${report.endDate}.pdf`;

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Length', String(pdfBuffer.length));
      return res.status(200).send(pdfBuffer);
    } catch (err: any) {
      const msg = sanitizeErrorMessage(err, 'Erro ao exportar relatório PDF.');
      const code = msg.includes('inválid') || msg.includes('data inicial') ? 400 : 500;
      return res.status(code).json({ success: false, errorMessage: msg });
    }
  }
);

