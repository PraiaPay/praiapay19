/**
 * PRAIAPAY — Validação Centralizada de Segredos Criptográficos do Servidor
 *
 * Regras Obrigatórias:
 * 1. BACKEND_SESSION_SECRET e QR_TOKEN_SECRET devem ser configurados externamente via ambiente/Secret Manager.
 * 2. Em produção (NODE_ENV=production), ambos são estritamente obrigatórios (>= 32 chars, não-placeholder).
 * 3. Nenhum segredo é gravado em código, banco, logs ou respostas HTTP.
 * 4. Valores fracos, placeholders ou com baixa entropia são rejeitados explicitamente.
 */

export const MIN_SERVER_SECRET_LENGTH = 32;

export type ManagedServerSecretName = 'BACKEND_SESSION_SECRET' | 'QR_TOKEN_SECRET';

const PLACEHOLDER_MARKERS = [
  'coloque-uma-chave',
  'sua-chave',
  'change-me',
  'changeme',
  'replace-me',
  'placeholder',
  'safe_fallback',
  'default_secret',
  'xxxxxxxx',
];

export function isWeakOrPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('my_')) return true;
  if (PLACEHOLDER_MARKERS.some((marker) => lower.includes(marker))) return true;

  // Exige diversidade mínima de caracteres para bloquear sequências repetitivas triviais
  if (new Set(trimmed).size < 6) return true;

  return false;
}

export function validateServerSecretValue(
  secretName: ManagedServerSecretName,
  rawValue: string | undefined
): string {
  const trimmed = rawValue?.trim() || '';
  if (!trimmed) {
    throw new Error(
      `[FATAL_SECURITY_ERROR] Variável ${secretName} obrigatória não configurada (mínimo ${MIN_SERVER_SECRET_LENGTH} caracteres seguros).`
    );
  }
  if (trimmed.length < MIN_SERVER_SECRET_LENGTH) {
    throw new Error(
      `[FATAL_SECURITY_ERROR] ${secretName} configurada com tamanho insuficiente (mínimo ${MIN_SERVER_SECRET_LENGTH} caracteres seguros).`
    );
  }
  if (isWeakOrPlaceholderSecret(trimmed)) {
    throw new Error(
      `[FATAL_SECURITY_ERROR] ${secretName} contém valor placeholder ou de baixa entropia. Configure um segredo criptográfico forte externo.`
    );
  }
  return trimmed;
}

export function inspectStartupServerSecrets(env: NodeJS.ProcessEnv = process.env): {
  isProduction: boolean;
  configured: ManagedServerSecretName[];
  missingInDev: ManagedServerSecretName[];
  errors: string[];
} {
  const isProduction = env.NODE_ENV === 'production';
  const configured: ManagedServerSecretName[] = [];
  const missingInDev: ManagedServerSecretName[] = [];
  const errors: string[] = [];

  for (const name of ['BACKEND_SESSION_SECRET', 'QR_TOKEN_SECRET'] as const) {
    const raw = env[name];
    const trimmed = raw?.trim() || '';

    if (!trimmed) {
      if (isProduction) {
        errors.push(
          `[FATAL_SECURITY_ERROR] O servidor em produção exige a variável de ambiente ${name} configurada com pelo menos ${MIN_SERVER_SECRET_LENGTH} caracteres seguros. Inicialização interrompida.`
        );
      } else {
        missingInDev.push(name);
      }
      continue;
    }

    try {
      validateServerSecretValue(name, raw);
      configured.push(name);
    } catch (err: any) {
      errors.push(
        err?.message ||
          `[FATAL_SECURITY_ERROR] A variável de ambiente ${name} possui formato inválido.`
      );
    }
  }

  return { isProduction, configured, missingInDev, errors };
}
