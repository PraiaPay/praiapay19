/**
 * PRAIAPAY — Adaptador Estrutural de Provedor de E-mail
 * 
 * Configurado via variável de ambiente (VITE_EMAIL_PROVIDER ou EMAIL_PROVIDER).
 * 
 * Regras Estritas de Segurança e Arquitetura:
 * 1. Provedor Preparado vs Envio Real:
 *    Este adaptador define o contrato para e-mail transacional (SendGrid, AWS SES, Resend, Postmark).
 *    Sem uma conexão real com o gateway autenticado no backend, ele NÃO simula envio e NÃO
 *    retorna 'delivered: true' falsamente.
 * 2. Segredo e Credenciais:
 *    Chaves de API SMTP/HTTP (ex: SendGrid API Key, SES Secret) NUNCA devem ter o prefixo VITE_.
 *    Apenas o identificador público da estratégia (ex: "sendgrid", "resend") pode constar no frontend.
 */

export interface EmailDeliveryPayload {
  destinationEmail: string;
  code?: string;
  verificationLink?: string;
  recipientName?: string;
  ttlMinutes: number;
}

export interface EmailDeliveryResult {
  delivered: boolean;
  externalMessageId?: string;
  providerName: string;
  errorMessage?: string;
}

export interface EmailVerificationProviderInterface {
  readonly providerName: string;
  readonly isStructuralAdapter?: boolean;
  isAvailable(): boolean;
  dispatchEmail(payload: EmailDeliveryPayload): Promise<EmailDeliveryResult>;
}

export class EmailVerificationProvider implements EmailVerificationProviderInterface {
  readonly providerName: string;
  readonly isStructuralAdapter = true;

  constructor() {
    const envProvider =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env.VITE_EMAIL_PROVIDER as string | undefined)
        : typeof process !== 'undefined' && process.env
        ? process.env.VITE_EMAIL_PROVIDER || process.env.EMAIL_PROVIDER
        : undefined;

    this.providerName = (envProvider && envProvider.trim() !== '' && envProvider.trim().toLowerCase() !== 'none')
      ? envProvider.trim()
      : 'Não Configurado';

    this.auditClientEnvSecurity();
  }

  private auditClientEnvSecurity() {
    if (typeof import.meta !== 'undefined' && import.meta.env) {
      for (const key of Object.keys(import.meta.env)) {
        if (key.startsWith('VITE_EMAIL_') && (key.includes('KEY') || key.includes('SECRET') || key.includes('TOKEN') || key.includes('PASS'))) {
          console.error(`[Segurança PraiaPay] VIOLAÇÃO CRÍTICA: Credencial de E-mail exposta em variável de frontend (${key}). Segredos devem residir exclusivamente no backend seguro.`);
        }
      }
    }
  }

  isAvailable(): boolean {
    return this.providerName !== 'Não Configurado';
  }

  async dispatchEmail(payload: EmailDeliveryPayload): Promise<EmailDeliveryResult> {
    if (!this.isAvailable()) {
      return {
        delivered: false,
        providerName: this.providerName,
        errorMessage: 'Provedor de E-mail não configurado no ambiente. O envio está suspenso.',
      };
    }

    // Regra estrita: O adaptador é uma estrutura preparada.
    // Sem backend real e credenciais de gateway integradas, não simula envio falso.
    return {
      delivered: false,
      providerName: this.providerName,
      errorMessage: `O provedor de E-mail (${this.providerName}) é uma estrutura preparada, mas o gateway real ainda não está integrado no backend. Envios simulados não são permitidos por segurança.`,
    };
  }
}
