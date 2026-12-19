/**
 * PRAIAPAY — Configuração Explícita de Política CORS (Lista de Origens Autorizadas)
 *
 * Regras de Segurança:
 * 1. Nunca utiliza wildcard `*` em `Access-Control-Allow-Origin`.
 * 2. Monta lista explícita de origens permitidas a partir de `CORS_ALLOWED_ORIGINS`,
 *    `APP_URL`, `VITE_APP_URL` e, fora de produção, origens locais de desenvolvimento.
 * 3. Permite requisições sem cabeçalho `Origin` (curl, servidor-para-servidor, healthcheck)
 *    e requisições estritamente same-origin quando `Origin` corresponde ao host servido.
 * 4. Bloqueia qualquer origem cruzada não autorizada com HTTP 403 e sem emitir
 *    `Access-Control-Allow-Origin`.
 */

import type { Request, Response, NextFunction } from 'express';

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://localhost:3000',
  'https://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

const ALLOWED_CORS_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
const ALLOWED_CORS_HEADERS = [
  'Content-Type',
  'Accept',
  'Authorization',
  'X-Admin-Token',
  'X-Operator-Token',
  'X-Comanda-Token',
  'X-Device-Id',
  'X-Manager-Pin',
  'X-Action-Ticket',
].join(', ');

export function normalizeOrigin(rawOrigin: unknown): string | null {
  if (typeof rawOrigin !== 'string') return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed === '*' || trimmed === 'null' || trimmed === 'MY_APP_URL') {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function resolveAllowedCorsOrigins(options?: {
  env?: NodeJS.ProcessEnv;
  isProduction?: boolean;
}): Set<string> {
  const env = options?.env ?? process.env;
  const isProd = options?.isProduction ?? env.NODE_ENV === 'production';
  const origins = new Set<string>();

  const configuredList = env.CORS_ALLOWED_ORIGINS || '';
  for (const candidate of configuredList.split(',')) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) {
      origins.add(normalized);
    }
  }

  for (const singleEnv of [env.APP_URL, env.VITE_APP_URL]) {
    const normalized = normalizeOrigin(singleEnv);
    if (normalized) {
      origins.add(normalized);
    }
  }

  if (!isProd) {
    for (const devOrigin of DEFAULT_DEV_ORIGINS) {
      const normalized = normalizeOrigin(devOrigin);
      if (normalized) {
        origins.add(normalized);
      }
    }
  }

  return origins;
}

function isExactSameOriginRequest(req: Request, normalizedOrigin: string): boolean {
  const hostHeader = req.get('host');
  if (!hostHeader || typeof hostHeader !== 'string') {
    return false;
  }
  const cleanHost = hostHeader.trim().toLowerCase();
  if (!cleanHost) return false;
  const proto = (req.protocol || 'http').toLowerCase();
  return normalizedOrigin === `${proto}://${cleanHost}`;
}

export function createCorsMiddleware(options?: {
  allowedOrigins?: string[];
  env?: NodeJS.ProcessEnv;
  isProduction?: boolean;
}) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Vary', 'Origin');

    const rawOrigin = req.headers.origin;
    if (rawOrigin === undefined) {
      return next();
    }

    const normalizedOrigin = normalizeOrigin(Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin);
    if (!normalizedOrigin) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Origem não autorizada pela política CORS.',
      });
    }

    const allowlist = options?.allowedOrigins
      ? new Set(
          options.allowedOrigins
            .map((entry) => normalizeOrigin(entry))
            .filter((entry): entry is string => Boolean(entry))
        )
      : resolveAllowedCorsOrigins({
          env: options?.env,
          isProduction: options?.isProduction,
        });

    const isAllowed =
      allowlist.has(normalizedOrigin) ||
      isExactSameOriginRequest(req, normalizedOrigin);

    if (!isAllowed) {
      return res.status(403).json({
        success: false,
        errorMessage: 'Origem não autorizada pela política CORS.',
      });
    }

    res.setHeader('Access-Control-Allow-Origin', normalizedOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', ALLOWED_CORS_METHODS);
    res.setHeader('Access-Control-Allow-Headers', ALLOWED_CORS_HEADERS);
    res.setHeader('Access-Control-Max-Age', '600');

    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }

    return next();
  };
}
