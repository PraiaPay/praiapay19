/**
 * PRAIAPAY — Adaptador Exclusivo de Backend para Meta WhatsApp Cloud API (OTP)
 *
 * Implementa o contrato `OtpDeliveryProvider` utilizando exclusivamente variáveis
 * de ambiente do servidor (nunca variáveis `VITE_*` nem código cliente).
 *
 * Formato oficial Meta WhatsApp Cloud API (Authentication Template):
 * - Endpoint: POST https://graph.facebook.com/{api_version}/{phone_number_id}/messages
 * - Header: Authorization: Bearer <META_WHATSAPP_SYSTEM_USER_ACCESS_TOKEN>
 * - Payload: messaging_product="whatsapp", type="template",
 *   componente "body" com o código OTP e componente "button" (sub_type="url", index="0")
 *   para templates Authentication com botão Copy Code.
 *
 * Segurança:
 * - Sem credenciais válidas e completas no servidor, `isAvailable()` retorna `false`
 *   (preservando o modo de simulação em dev/Preview e bloqueando envio em produção).
 * - Nunca registra nem devolve tokens de acesso, códigos OTP ou telefones crus em erros/logs.
 */

import type {
  OtpDeliveryProvider,
  ProviderDeliveryPayload,
  ProviderDeliveryResult,
} from '../services/contactVerification/OtpDeliveryProvider.js';
import { sanitizeErrorMessage } from './utils/sensitiveRedaction.js';

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface MetaWhatsAppOtpProviderOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  graphApiBaseUrl?: string;
}

interface ResolvedMetaConfig {
  isConfigured: boolean;
  providerSelected: boolean;
  phoneNumberId: string | null;
  accessToken: string | null;
  templateName: string | null;
  templateLanguage: string;
  apiVersion: string;
  includeCopyButton: boolean;
  timeoutMs: number;
  reasonIfUnavailable?: string;
}

const DEFAULT_GRAPH_BASE_URL = 'https://graph.facebook.com';
const DEFAULT_API_VERSION = 'v21.0';
const DEFAULT_TEMPLATE_LANGUAGE = 'pt_BR';
const DEFAULT_TIMEOUT_MS = 10000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 30000;

function cleanNonPlaceholder(val: string | undefined): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'none' ||
    lower === 'disabled' ||
    lower === 'false' ||
    lower === 'mock' ||
    lower === 'simulated' ||
    lower === 'changeme' ||
    lower.includes('xxxxxxxx') ||
    lower.startsWith('your_') ||
    lower.startsWith('<') ||
    lower === 'my_api_key'
  ) {
    return null;
  }
  return trimmed;
}

export function normalizeWhatsAppRecipientPhone(rawPhone: string): string | null {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;

  // Padrão brasileiro local (DDD + 8 ou 9 dígitos) -> adiciona DDI 55
  if (digits.length === 10 || digits.length === 11) {
    return `55${digits}`;
  }

  // Já inclui DDI 55 + DDD + 8 ou 9 dígitos
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    return digits;
  }

  return null;
}

function clampTimeoutMs(rawValue: string | undefined, overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs)) {
    return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(overrideMs)));
  }
  const parsed = Number(rawValue);
  if (Number.isFinite(parsed) && parsed >= 1000 && parsed <= MAX_TIMEOUT_MS) {
    return Math.floor(parsed);
  }
  return DEFAULT_TIMEOUT_MS;
}

export class MetaWhatsAppOtpProvider implements OtpDeliveryProvider {
  readonly channel = 'whatsapp' as const;
  private readonly customEnv?: NodeJS.ProcessEnv;
  private readonly fetchImpl: FetchLike;
  private readonly overrideTimeoutMs?: number;
  private readonly graphApiBaseUrl: string;
  private warnedClientEnvLeak = false;

  constructor(options: MetaWhatsAppOtpProviderOptions = {}) {
    this.customEnv = options.env;
    this.fetchImpl = options.fetchImpl || globalThis.fetch.bind(globalThis);
    this.overrideTimeoutMs = options.timeoutMs;
    const base = (options.graphApiBaseUrl || DEFAULT_GRAPH_BASE_URL).trim().replace(/\/+$/, '');
    this.graphApiBaseUrl = base || DEFAULT_GRAPH_BASE_URL;
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.customEnv ?? process.env;
  }

  private auditServerEnvForFrontendExposure(env: NodeJS.ProcessEnv): void {
    if (this.warnedClientEnvLeak) return;
    for (const key of Object.keys(env)) {
      if (
        key.startsWith('VITE_WHATSAPP_') &&
        (key.includes('KEY') ||
          key.includes('SECRET') ||
          key.includes('TOKEN') ||
          key.includes('PASS')) &&
        Boolean(env[key] && String(env[key]).trim())
      ) {
        this.warnedClientEnvLeak = true;
        console.error(
          `[Segurança PraiaPay] VIOLAÇÃO CRÍTICA: Credencial de WhatsApp detectada em variável de frontend (${key}). Use exclusivamente variáveis server-only sem prefixo VITE_.`
        );
      }
    }
  }

  private resolveConfig(): ResolvedMetaConfig {
    const env = this.getEnv();
    this.auditServerEnvForFrontendExposure(env);

    const rawSelector = (env.WHATSAPP_PROVIDER || '').trim().toLowerCase();
    const isProviderExplicitlyOther =
      rawSelector !== '' && rawSelector !== 'meta_cloud_api' && rawSelector !== 'meta';

    const timeoutMs = clampTimeoutMs(env.META_WHATSAPP_TIMEOUT_MS, this.overrideTimeoutMs);
    const rawVersion = (env.META_WHATSAPP_API_VERSION || DEFAULT_API_VERSION).trim();
    const rawLanguage = (env.META_WHATSAPP_TEMPLATE_LANGUAGE || DEFAULT_TEMPLATE_LANGUAGE).trim();
    const includeCopyButton =
      (env.META_WHATSAPP_INCLUDE_COPY_BUTTON || 'true').trim().toLowerCase() !== 'false';

    if (isProviderExplicitlyOther) {
      return {
        isConfigured: false,
        providerSelected: false,
        phoneNumberId: null,
        accessToken: null,
        templateName: null,
        templateLanguage: DEFAULT_TEMPLATE_LANGUAGE,
        apiVersion: DEFAULT_API_VERSION,
        includeCopyButton,
        timeoutMs,
        reasonIfUnavailable: 'Provedor Meta WhatsApp não selecionado no ambiente do servidor.',
      };
    }

    const phoneNumberId = cleanNonPlaceholder(env.META_WHATSAPP_PHONE_NUMBER_ID);
    const accessToken = cleanNonPlaceholder(env.META_WHATSAPP_SYSTEM_USER_ACCESS_TOKEN);
    const templateName = cleanNonPlaceholder(env.META_WHATSAPP_TEMPLATE_NAME);

    if (!phoneNumberId || !accessToken || !templateName) {
      return {
        isConfigured: false,
        providerSelected: rawSelector === 'meta_cloud_api' || rawSelector === 'meta',
        phoneNumberId: null,
        accessToken: null,
        templateName: null,
        templateLanguage: DEFAULT_TEMPLATE_LANGUAGE,
        apiVersion: DEFAULT_API_VERSION,
        includeCopyButton,
        timeoutMs,
        reasonIfUnavailable:
          'Credenciais da Meta WhatsApp Cloud API não configuradas completamente no servidor.',
      };
    }

    if (!/^\d{6,30}$/.test(phoneNumberId)) {
      return {
        isConfigured: false,
        providerSelected: true,
        phoneNumberId: null,
        accessToken: null,
        templateName: null,
        templateLanguage: DEFAULT_TEMPLATE_LANGUAGE,
        apiVersion: DEFAULT_API_VERSION,
        includeCopyButton,
        timeoutMs,
        reasonIfUnavailable: 'META_WHATSAPP_PHONE_NUMBER_ID inválido no servidor.',
      };
    }

    if (!/^\S{20,}$/.test(accessToken)) {
      return {
        isConfigured: false,
        providerSelected: true,
        phoneNumberId: null,
        accessToken: null,
        templateName: null,
        templateLanguage: DEFAULT_TEMPLATE_LANGUAGE,
        apiVersion: DEFAULT_API_VERSION,
        includeCopyButton,
        timeoutMs,
        reasonIfUnavailable: 'META_WHATSAPP_SYSTEM_USER_ACCESS_TOKEN inválido no servidor.',
      };
    }

    if (!/^[a-z0-9_]{1,512}$/.test(templateName)) {
      return {
        isConfigured: false,
        providerSelected: true,
        phoneNumberId: null,
        accessToken: null,
        templateName: null,
        templateLanguage: DEFAULT_TEMPLATE_LANGUAGE,
        apiVersion: DEFAULT_API_VERSION,
        includeCopyButton,
        timeoutMs,
        reasonIfUnavailable: 'META_WHATSAPP_TEMPLATE_NAME inválido no servidor.',
      };
    }

    if (!/^v\d+\.\d+$/.test(rawVersion)) {
      return {
        isConfigured: false,
        providerSelected: true,
        phoneNumberId: null,
        accessToken: null,
        templateName: null,
        templateLanguage: DEFAULT_TEMPLATE_LANGUAGE,
        apiVersion: DEFAULT_API_VERSION,
        includeCopyButton,
        timeoutMs,
        reasonIfUnavailable: 'META_WHATSAPP_API_VERSION inválida no servidor.',
      };
    }

    if (!/^[a-z]{2,3}(?:_[A-Za-z0-9]{2,4})?$/.test(rawLanguage)) {
      return {
        isConfigured: false,
        providerSelected: true,
        phoneNumberId: null,
        accessToken: null,
        templateName: null,
        templateLanguage: DEFAULT_TEMPLATE_LANGUAGE,
        apiVersion: rawVersion,
        includeCopyButton,
        timeoutMs,
        reasonIfUnavailable: 'META_WHATSAPP_TEMPLATE_LANGUAGE inválida no servidor.',
      };
    }

    return {
      isConfigured: true,
      providerSelected: true,
      phoneNumberId,
      accessToken,
      templateName,
      templateLanguage: rawLanguage,
      apiVersion: rawVersion,
      includeCopyButton,
      timeoutMs,
    };
  }

  get providerName(): string {
    return this.isAvailable() ? 'meta_cloud_api' : 'Não Configurado';
  }

  isAvailable(): boolean {
    return this.resolveConfig().isConfigured;
  }

  private sanitizeMetaError(
    status: number,
    body: any,
    secretsToStrip: string[]
  ): string {
    const metaErr = body && typeof body === 'object' ? (body as any).error : null;
    const metaCode = typeof metaErr?.code === 'number' ? metaErr.code : null;
    const metaType = typeof metaErr?.type === 'string' ? metaErr.type : '';

    if (status === 401 || status === 403 || metaCode === 190 || metaType === 'OAuthException') {
      return 'Falha de autenticação na Meta WhatsApp Cloud API. Verifique as credenciais configuradas no servidor.';
    }
    if (status === 429 || metaCode === 130429 || metaCode === 80007 || metaCode === 4) {
      return 'Limite de requisições excedido na Meta WhatsApp Cloud API. Tente novamente em instantes.';
    }
    if (
      metaCode === 132000 ||
      metaCode === 132001 ||
      metaCode === 132005 ||
      metaCode === 132012 ||
      metaCode === 132015
    ) {
      return 'Template de autenticação WhatsApp inválido, não aprovado ou incompatível com os parâmetros configurados.';
    }
    if (metaCode === 131026 || metaCode === 131030 || metaCode === 131047) {
      return 'Não foi possível entregar a mensagem WhatsApp para o número informado.';
    }

    const baseMessage = `A Meta WhatsApp Cloud API recusou o envio (HTTP ${status}${
      metaCode !== null ? `, código ${metaCode}` : ''
    }).`;

    let sanitized = sanitizeErrorMessage(baseMessage, baseMessage);
    for (const secret of secretsToStrip) {
      if (secret && secret.length >= 4) {
        sanitized = sanitized.split(secret).join('[REDACTED]');
      }
    }
    return sanitized;
  }

  async dispatchOtp(payload: ProviderDeliveryPayload): Promise<ProviderDeliveryResult> {
    const cfg = this.resolveConfig();
    if (!cfg.isConfigured || !cfg.phoneNumberId || !cfg.accessToken || !cfg.templateName) {
      return {
        delivered: false,
        providerName: 'Não Configurado',
        errorMessage:
          cfg.reasonIfUnavailable ||
          'Provedor de WhatsApp não configurado no servidor. O envio real está suspenso.',
      };
    }

    const normalizedTo = normalizeWhatsAppRecipientPhone(payload.destinationPhoneNumber);
    if (!normalizedTo) {
      return {
        delivered: false,
        providerName: 'meta_cloud_api',
        errorMessage: 'Número de telefone inválido para envio via WhatsApp.',
      };
    }

    const cleanCode = String(payload.code || '').trim();
    if (!/^[A-Za-z0-9]{4,15}$/.test(cleanCode)) {
      return {
        delivered: false,
        providerName: 'meta_cloud_api',
        errorMessage: 'Código OTP inválido para envio via template Authentication.',
      };
    }

    const endpointUrl = `${this.graphApiBaseUrl}/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`;

    // Conforme documentação oficial da Meta para templates Authentication:
    // componente "body" com o código OTP e componente "button" (sub_type="url", index="0") para Copy Code.
    const components: Array<Record<string, unknown>> = [
      {
        type: 'body',
        parameters: [
          {
            type: 'text',
            text: cleanCode,
          },
        ],
      },
    ];

    if (cfg.includeCopyButton) {
      components.push({
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [
          {
            type: 'text',
            text: cleanCode,
          },
        ],
      });
    }

    const requestBody = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalizedTo,
      type: 'template',
      template: {
        name: cfg.templateName,
        language: {
          code: cfg.templateLanguage,
        },
        components,
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, cfg.timeoutMs);

    try {
      const response = await this.fetchImpl(endpointUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      const responseData = await response.json().catch(() => null);

      if (!response.ok) {
        return {
          delivered: false,
          providerName: 'meta_cloud_api',
          errorMessage: this.sanitizeMetaError(response.status, responseData, [
            cfg.accessToken,
            cleanCode,
            normalizedTo,
          ]),
        };
      }

      const externalMessageId =
        responseData &&
        typeof responseData === 'object' &&
        Array.isArray((responseData as any).messages) &&
        typeof (responseData as any).messages[0]?.id === 'string'
          ? String((responseData as any).messages[0].id).trim()
          : '';

      if (!externalMessageId) {
        return {
          delivered: false,
          providerName: 'meta_cloud_api',
          errorMessage:
            'Resposta inesperada da Meta WhatsApp Cloud API sem identificador da mensagem.',
        };
      }

      return {
        delivered: true,
        externalMessageId,
        providerName: 'meta_cloud_api',
      };
    } catch (err: unknown) {
      const isAbort =
        err instanceof Error &&
        (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'));
      if (isAbort) {
        return {
          delivered: false,
          providerName: 'meta_cloud_api',
          errorMessage: 'Tempo limite excedido ao comunicar com a Meta WhatsApp Cloud API.',
        };
      }

      return {
        delivered: false,
        providerName: 'meta_cloud_api',
        errorMessage: 'Falha de comunicação com a Meta WhatsApp Cloud API.',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
