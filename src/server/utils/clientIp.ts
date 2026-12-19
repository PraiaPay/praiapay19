/**
 * PRAIAPAY — Extração Segura de IP do Cliente
 *
 * Depende exclusivamente de `req.ip` (resolvido pelo Express segundo `trust proxy`)
 * e do endereço do socket, jamais confiando diretamente no cabeçalho `X-Forwarded-For`
 * enviado pelo cliente (prevenindo spoofing de IP para burlar rate limits).
 */

import type { Request } from 'express';

export function getClientIp(req: Request): string {
  const rawIp = req.ip || req.socket?.remoteAddress || '127.0.0.1';
  const trimmed = String(rawIp).trim();
  if (!trimmed) return '127.0.0.1';
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  if (trimmed === '::1') {
    return '127.0.0.1';
  }
  return trimmed;
}
