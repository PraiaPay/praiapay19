/**
 * PRAIAPAY — Guarda Global de Restrição de Clientes (Backend)
 *
 * Centraliza a verificação obrigatória de bloqueio e suspensão global de clientes
 * por CPF e/ou telefone em todos os pontos de entrada do App Cliente e OTP,
 * garantindo retorno padronizado sem vazar dados sensíveis (LGPD).
 */

import type { Response } from 'express';
import { operationsStorage } from './storage/storageFactory.js';
import type { CheckCustomerRestrictionParams, CheckCustomerRestrictionResult } from './storage/IOperationsStorage.js';

export function buildCustomerRestrictionMessage(status: 'bloqueado' | 'suspenso'): string {
  if (status === 'bloqueado') {
    return 'Seu acesso ao PraiaPay está bloqueado. Entre em contato com o suporte para mais informações.';
  }
  return 'Seu acesso ao PraiaPay está temporariamente suspenso. Entre em contato com o suporte para mais informações.';
}

export async function checkGlobalCustomerRestriction(
  params: CheckCustomerRestrictionParams
): Promise<CheckCustomerRestrictionResult> {
  if (typeof operationsStorage.checkCustomerRestriction !== 'function') {
    return { restricted: false };
  }
  return operationsStorage.checkCustomerRestriction(params);
}

/**
 * Responde HTTP 403 e retorna `true` se o cliente estiver bloqueado ou suspenso globalmente.
 * Caso contrário retorna `false`.
 */
export async function respondIfCustomerRestricted(
  res: Response,
  params: CheckCustomerRestrictionParams
): Promise<boolean> {
  const check = await checkGlobalCustomerRestriction(params);
  if (!check.restricted || !check.status) {
    return false;
  }

  const reasonCode = check.status === 'bloqueado' ? 'CUSTOMER_BLOCKED' : 'CUSTOMER_SUSPENDED';
  res.status(403).json({
    success: false,
    restricted: true,
    restrictionStatus: check.status,
    reasonCode,
    errorCode: reasonCode,
    errorMessage: buildCustomerRestrictionMessage(check.status),
  });
  return true;
}
