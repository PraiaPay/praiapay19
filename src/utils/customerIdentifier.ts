/**
 * PRAIAPAY — Normalização, Hash e Mascaramento LGPD de Identificadores de Cliente (CPF / Telefone)
 *
 * Centraliza a normalização de CPF e telefone para garantir consistência absoluta
 * entre pesquisa administrativa, restrições globais, OTP, check-in e pedidos,
 * sem expor dados sensíveis em texto claro em logs ou respostas.
 */

import crypto from 'node:crypto';
import { validateCPF, cleanDocument } from './documentValidator.js';

export function normalizeCpfDigits(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  return cleanDocument(raw);
}

export function isValidCpfDigits(raw?: string | null): boolean {
  const digits = normalizeCpfDigits(raw);
  return digits.length === 11 && validateCPF(digits);
}

/**
 * Normaliza telefone brasileiro para comparação e hash canônicos.
 * Remove tudo que não for dígito e remove DDI 55 quando houver 12 ou 13 dígitos.
 */
export function normalizePhoneDigits(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    return digits.slice(2);
  }
  return digits;
}

export function isValidPhoneDigits(raw?: string | null): boolean {
  const digits = normalizePhoneDigits(raw);
  return digits.length >= 10 && digits.length <= 11;
}

export function hashIdentifier(normalizedDigits: string): string {
  return crypto.createHash('sha256').update(normalizedDigits.trim()).digest('hex').toLowerCase();
}

export function isValidSha256Hex(value?: string | null): boolean {
  if (!value || typeof value !== 'string') return false;
  return /^[a-f0-9]{64}$/i.test(value.trim());
}

/**
 * Retorna hashes candidatos para um telefone (canônico sem DDI 55 + com DDI 55 se aplicável),
 * garantindo que variações de formatação (+55, espaços, parênteses, hífens) nunca burlem restrições.
 */
export function getPhoneHashCandidates(raw?: string | null): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const rawDigits = raw.replace(/\D/g, '');
  if (!rawDigits) return [];

  const set = new Set<string>();
  const canonical = normalizePhoneDigits(rawDigits);
  if (canonical) {
    set.add(hashIdentifier(canonical));
  }
  if (rawDigits.length >= 10) {
    set.add(hashIdentifier(rawDigits));
  }
  if (canonical.length === 10 || canonical.length === 11) {
    set.add(hashIdentifier(`55${canonical}`));
  }
  return Array.from(set);
}

/**
 * Mascara CPF no padrão LGPD: `***.456.789-**` (idempotente).
 */
export function maskCpfLGPD(cpf?: string | null): string {
  if (!cpf || typeof cpf !== 'string') return '';
  const trimmed = cpf.trim();
  if (!trimmed) return '';
  if (trimmed.includes('*')) return trimmed;

  const digits = cleanDocument(trimmed);
  if (digits.length !== 11) return '***.***.***-**';
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}

/**
 * Mascara telefone no padrão LGPD: `(21) 9****-1234` (idempotente).
 */
export function maskPhoneLGPD(phone?: string | null): string {
  if (!phone || typeof phone !== 'string') return '';
  const trimmed = phone.trim();
  if (!trimmed) return '';
  if (trimmed.includes('*')) return trimmed;

  const digits = normalizePhoneDigits(trimmed);
  if (!digits) return '';
  if (digits.length === 11) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 3)}****-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 2)}) ****-${digits.slice(6)}`;
  }
  if (digits.length >= 4) {
    return `****-${digits.slice(-4)}`;
  }
  return '****';
}
