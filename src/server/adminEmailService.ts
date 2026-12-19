/**
 * PRAIAPAY — Serviço Real de Envio de E-mail Administrativo (Backend Only)
 *
 * Regras Obrigatórias de Segurança:
 * 1. Credenciais (SENDGRID_API_KEY, RESEND_API_KEY, EMAIL_FROM_ADDRESS) residem exclusivamente no backend.
 * 2. Se nenhum serviço real de envio de e-mail estiver configurado no ambiente do servidor,
 *    NÃO simula envio bem-sucedido e informa explicitamente a indisponibilidade.
 * 3. Nunca envia senhas em texto aberto e nunca registra códigos OTP, tokens ou senhas em logs.
 */

export interface AdminPasswordResetOtpEmailParams {
  toEmail: string;
  recipientName: string;
  otpCode: string;
  ttlMinutes: number;
}

export interface BillingNoticeEmailParams {
  toEmail: string;
  recipientName: string;
  subject: string;
  textBody: string;
}

export interface AdminEmailDispatchResult {
  delivered: boolean;
  providerName: string | null;
  errorCode?: string;
  errorMessage?: string;
}

export interface AdminEmailDispatcher {
  isConfigured(): boolean;
  getProviderName(): string | null;
  sendPasswordResetOtp(params: AdminPasswordResetOtpEmailParams): Promise<AdminEmailDispatchResult>;
  sendBillingNoticeEmail?(params: BillingNoticeEmailParams): Promise<AdminEmailDispatchResult>;
}

function isRealEnvValue(val: string | undefined): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'none' ||
    lower === 'mock' ||
    lower === 'simulated' ||
    lower.includes('xxxxxxxx') ||
    lower === 'my_api_key'
  ) {
    return null;
  }
  return trimmed;
}

export class DefaultAdminEmailDispatcher implements AdminEmailDispatcher {
  private resolveConfig(): {
    provider: 'sendgrid' | 'resend' | null;
    apiKey: string | null;
    fromAddress: string | null;
    fromName: string;
  } {
    const fromAddress = isRealEnvValue(process.env.EMAIL_FROM_ADDRESS);
    const fromName = isRealEnvValue(process.env.EMAIL_FROM_NAME) || 'PraiaPay Governança';
    const sendgridKey = isRealEnvValue(process.env.SENDGRID_API_KEY);
    const resendKey = isRealEnvValue(process.env.RESEND_API_KEY);

    if (sendgridKey && fromAddress) {
      return { provider: 'sendgrid', apiKey: sendgridKey, fromAddress, fromName };
    }
    if (resendKey && fromAddress) {
      return { provider: 'resend', apiKey: resendKey, fromAddress, fromName };
    }
    return { provider: null, apiKey: null, fromAddress, fromName };
  }

  public isConfigured(): boolean {
    const cfg = this.resolveConfig();
    return Boolean(cfg.provider && cfg.apiKey && cfg.fromAddress);
  }

  public getProviderName(): string | null {
    return this.resolveConfig().provider;
  }

  public async sendPasswordResetOtp(
    params: AdminPasswordResetOtpEmailParams
  ): Promise<AdminEmailDispatchResult> {
    const cfg = this.resolveConfig();
    if (!cfg.provider || !cfg.apiKey || !cfg.fromAddress) {
      return {
        delivered: false,
        providerName: null,
        errorCode: 'EMAIL_SERVICE_NOT_CONFIGURED',
        errorMessage:
          'Serviço real de envio de e-mail não está configurado no servidor. Não é possível enviar códigos de recuperação por e-mail neste ambiente; solicite intervenção via console administrativo restrito do servidor ou configure um provedor transacional.',
      };
    }

    const safeRecipient = (params.recipientName || 'Administrador').replace(/[\r\n<>]/g, '').trim() || 'Administrador';
    const subject = 'PraiaPay Governança — Código de uso único para redefinição de senha';
    const textBody = [
      `Olá, ${safeRecipient}.`,
      '',
      'Recebemos uma solicitação de redefinição de senha para a sua conta no Painel Administrativo PraiaPay.',
      `Seu código OTP de verificação (uso único, válido por ${params.ttlMinutes} minutos): ${params.otpCode}`,
      '',
      'Por segurança, nunca compartilhamos senhas por e-mail. Se você não solicitou esta alteração, ignore esta mensagem e revise suas sessões administrativas.',
    ].join('\n');

    try {
      if (cfg.provider === 'sendgrid') {
        const resp = await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            personalizations: [{ to: [{ email: params.toEmail, name: safeRecipient }] }],
            from: { email: cfg.fromAddress, name: cfg.fromName },
            subject,
            content: [{ type: 'text/plain', value: textBody }],
          }),
        });

        if (!resp.ok) {
          return {
            delivered: false,
            providerName: 'sendgrid',
            errorCode: 'EMAIL_DISPATCH_FAILED',
            errorMessage: 'Não foi possível entregar o código OTP pelo provedor de e-mail configurado.',
          };
        }

        return { delivered: true, providerName: 'sendgrid' };
      }

      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: `${cfg.fromName} <${cfg.fromAddress}>`,
          to: [params.toEmail],
          subject,
          text: textBody,
        }),
      });

      if (!resp.ok) {
        return {
          delivered: false,
          providerName: 'resend',
          errorCode: 'EMAIL_DISPATCH_FAILED',
          errorMessage: 'Não foi possível entregar o código OTP pelo provedor de e-mail configurado.',
        };
      }

      return { delivered: true, providerName: 'resend' };
    } catch {
      return {
        delivered: false,
        providerName: cfg.provider,
        errorCode: 'EMAIL_DISPATCH_FAILED',
        errorMessage: 'Falha de comunicação com o serviço de e-mail ao enviar o código OTP.',
      };
    }
  }

  public async sendBillingNoticeEmail(
    params: BillingNoticeEmailParams
  ): Promise<AdminEmailDispatchResult> {
    if (process.env.PRAIAPAY_BILLING_EMAIL_ENABLED !== 'true') {
      return {
        delivered: false,
        providerName: null,
        errorCode: 'BILLING_EMAIL_DISABLED',
        errorMessage:
          'Integração externa de e-mail de cobrança desativada até autorização explícita (PRAIAPAY_BILLING_EMAIL_ENABLED).',
      };
    }

    const cfg = this.resolveConfig();
    if (!cfg.provider || !cfg.apiKey || !cfg.fromAddress) {
      return {
        delivered: false,
        providerName: null,
        errorCode: 'EMAIL_SERVICE_NOT_CONFIGURED',
        errorMessage: 'Serviço real de envio de e-mail não está configurado no servidor.',
      };
    }

    const cleanTo = String(params.toEmail || '').replace(/[\r\n]/g, '').trim();
    if (!cleanTo || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanTo)) {
      return {
        delivered: false,
        providerName: cfg.provider,
        errorCode: 'INVALID_RECIPIENT_EMAIL',
        errorMessage: 'Destinatário de e-mail do quiosque ausente ou inválido.',
      };
    }

    const safeRecipient =
      (params.recipientName || 'Quiosque').replace(/[\r\n<>]/g, '').trim() || 'Quiosque';
    const safeSubject =
      String(params.subject || 'PraiaPay — Aviso de Cobrança').replace(/[\r\n]/g, ' ').trim();
    const textBody = String(params.textBody || '').trim();

    try {
      if (cfg.provider === 'sendgrid') {
        const resp = await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            personalizations: [{ to: [{ email: cleanTo, name: safeRecipient }] }],
            from: { email: cfg.fromAddress, name: cfg.fromName },
            subject: safeSubject,
            content: [{ type: 'text/plain', value: textBody }],
          }),
        });

        if (!resp.ok) {
          return {
            delivered: false,
            providerName: 'sendgrid',
            errorCode: 'EMAIL_DISPATCH_FAILED',
            errorMessage: `Provedor sendgrid retornou status HTTP ${resp.status}.`,
          };
        }

        return { delivered: true, providerName: 'sendgrid' };
      }

      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: `${cfg.fromName} <${cfg.fromAddress}>`,
          to: [cleanTo],
          subject: safeSubject,
          text: textBody,
        }),
      });

      if (!resp.ok) {
        return {
          delivered: false,
          providerName: 'resend',
          errorCode: 'EMAIL_DISPATCH_FAILED',
          errorMessage: `Provedor resend retornou status HTTP ${resp.status}.`,
        };
      }

      return { delivered: true, providerName: 'resend' };
    } catch {
      return {
        delivered: false,
        providerName: cfg.provider,
        errorCode: 'EMAIL_DISPATCH_FAILED',
        errorMessage: 'Falha de comunicação com o serviço de e-mail ao enviar aviso de cobrança.',
      };
    }
  }
}

class AdminEmailServiceRegistry {
  private readonly defaultDispatcher = new DefaultAdminEmailDispatcher();
  private customDispatcher: AdminEmailDispatcher | null = null;

  public setCustomDispatcher(dispatcher: AdminEmailDispatcher | null): void {
    this.customDispatcher = dispatcher;
  }

  public hasCustomDispatcher(): boolean {
    return this.customDispatcher !== null;
  }

  public getDispatcher(): AdminEmailDispatcher {
    return this.customDispatcher || this.defaultDispatcher;
  }

  public isConfigured(): boolean {
    return this.getDispatcher().isConfigured();
  }

  public isBillingExternalDeliveryEnabled(): boolean {
    if (this.customDispatcher) {
      return this.customDispatcher.isConfigured() && typeof this.customDispatcher.sendBillingNoticeEmail === 'function';
    }
    return process.env.PRAIAPAY_BILLING_EMAIL_ENABLED === 'true' && this.defaultDispatcher.isConfigured();
  }

  public getProviderName(): string | null {
    return this.getDispatcher().getProviderName();
  }

  public sendPasswordResetOtp(
    params: AdminPasswordResetOtpEmailParams
  ): Promise<AdminEmailDispatchResult> {
    return this.getDispatcher().sendPasswordResetOtp(params);
  }

  public async sendBillingNoticeEmail(
    params: BillingNoticeEmailParams
  ): Promise<AdminEmailDispatchResult> {
    const dispatcher = this.getDispatcher();
    if (typeof dispatcher.sendBillingNoticeEmail !== 'function') {
      return {
        delivered: false,
        providerName: dispatcher.getProviderName(),
        errorCode: 'EMAIL_SERVICE_NOT_CONFIGURED',
        errorMessage: 'Dispatcher configurado não suporta envio de avisos de cobrança.',
      };
    }
    return dispatcher.sendBillingNoticeEmail(params);
  }
}

export const adminEmailService = new AdminEmailServiceRegistry();
