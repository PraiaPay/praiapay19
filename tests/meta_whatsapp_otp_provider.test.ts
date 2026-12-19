/**
 * PRAIAPAY — Testes Unitários da Integração Backend Meta WhatsApp Cloud API
 *
 * Executa 100% offline com HTTP mockado (`fetchImpl`), `MemoryVerificationStorage`
 * e zero chamadas externas ou alterações em dados reais.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  MetaWhatsAppOtpProvider,
  normalizeWhatsAppRecipientPhone,
  type FetchLike,
} from '../src/server/metaWhatsAppOtpProvider.js';
import { MemoryVerificationStorage } from '../src/server/storage/MemoryVerificationStorage.js';
import { ServerVerificationService } from '../src/server/serverVerificationService.js';
import { redactSensitiveText } from '../src/server/utils/sensitiveRedaction.js';

const FAKE_TOKEN = 'EAATestSystemUserTokenValorSeguro1234567890';
const FAKE_PHONE_ID = '105954558954427';
const FAKE_TEMPLATE = 'praiapay_otp_code';

function buildValidMetaEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    WHATSAPP_PROVIDER: 'meta_cloud_api',
    META_WHATSAPP_PHONE_NUMBER_ID: FAKE_PHONE_ID,
    META_WHATSAPP_SYSTEM_USER_ACCESS_TOKEN: FAKE_TOKEN,
    META_WHATSAPP_TEMPLATE_NAME: FAKE_TEMPLATE,
    META_WHATSAPP_TEMPLATE_LANGUAGE: 'pt_BR',
    META_WHATSAPP_API_VERSION: 'v21.0',
    ...overrides,
  };
}

async function run(): Promise<void> {
  console.log('=== TESTES UNITÁRIOS META WHATSAPP CLOUD API (HTTP MOCKADO) ===\n');

  // 1. Validação estrita de credenciais e fail-closed sem credenciais completas
  {
    const emptyProvider = new MetaWhatsAppOtpProvider({ env: {} });
    assert.equal(emptyProvider.isAvailable(), false);
    assert.equal(emptyProvider.providerName, 'Não Configurado');

    const placeholderProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv({
        META_WHATSAPP_SYSTEM_USER_ACCESS_TOKEN: 'EAAxxxxxxxxxxxxxxxxxxxxxxxx',
      }),
    });
    assert.equal(placeholderProvider.isAvailable(), false, 'Placeholder deve ser rejeitado');

    const invalidPhoneIdProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv({
        META_WHATSAPP_PHONE_NUMBER_ID: 'id-invalido-com-path/..',
      }),
    });
    assert.equal(invalidPhoneIdProvider.isAvailable(), false, 'Phone Number ID não numérico deve ser rejeitado');

    const invalidTemplateProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv({
        META_WHATSAPP_TEMPLATE_NAME: 'Template Invalido!',
      }),
    });
    assert.equal(invalidTemplateProvider.isAvailable(), false, 'Nome de template fora do padrão Meta deve falhar');

    const otherSelectedProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv({ WHATSAPP_PROVIDER: 'twilio' }),
    });
    assert.equal(otherSelectedProvider.isAvailable(), false, 'Outro WHATSAPP_PROVIDER desativa Meta');

    const viteOnlyProvider = new MetaWhatsAppOtpProvider({
      env: {
        VITE_WHATSAPP_PROVIDER: 'meta_cloud_api',
        VITE_WHATSAPP_TOKEN: FAKE_TOKEN,
      } as NodeJS.ProcessEnv,
    });
    assert.equal(viteOnlyProvider.isAvailable(), false, 'Variáveis VITE_ nunca habilitam credencial no backend');

    const validProvider = new MetaWhatsAppOtpProvider({ env: buildValidMetaEnv() });
    assert.equal(validProvider.isAvailable(), true);
    assert.equal(validProvider.providerName, 'meta_cloud_api');
    console.log('✅ 1. Validação estrita de credenciais e isolamento contra variáveis VITE_ aprovada.');
  }

  // 2. Normalização de telefone brasileiro para E.164 (sem '+')
  {
    assert.equal(normalizeWhatsAppRecipientPhone('(11) 98765-4321'), '5511987654321');
    assert.equal(normalizeWhatsAppRecipientPhone('2133334444'), '552133334444');
    assert.equal(normalizeWhatsAppRecipientPhone('5511987654321'), '5511987654321');
    assert.equal(normalizeWhatsAppRecipientPhone('123'), null);
    console.log('✅ 2. Normalização E.164 (DDI 55) para Meta Cloud API aprovada.');
  }

  // 3. Payload oficial Meta Authentication Template (body + botão copy_code url index "0")
  {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const mockFetch: FetchLike = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          messaging_product: 'whatsapp',
          contacts: [{ input: '5511987654321', wa_id: '5511987654321' }],
          messages: [{ id: 'wamid.HBgNNTUxMTk4NzY1NDMyMBUCABEYEjI1RkI1MzQ4' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const provider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv(),
      fetchImpl: mockFetch,
    });

    const result = await provider.dispatchOtp({
      destinationPhoneNumber: '(11) 98765-4321',
      code: '739104',
      ttlMinutes: 5,
      appName: 'PraiaPay',
    });

    assert.equal(result.delivered, true);
    assert.equal(result.providerName, 'meta_cloud_api');
    assert.equal(result.externalMessageId, 'wamid.HBgNNTUxMTk4NzY1NDMyMBUCABEYEjI1RkI1MzQ4');
    assert.equal(
      capturedUrl,
      `https://graph.facebook.com/v21.0/${FAKE_PHONE_ID}/messages`
    );
    assert.equal(capturedInit?.method, 'POST');
    const headers = capturedInit?.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Bearer ${FAKE_TOKEN}`);
    assert.equal(headers['Content-Type'], 'application/json');

    const sentBody = JSON.parse(String(capturedInit?.body));
    assert.deepEqual(sentBody, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '5511987654321',
      type: 'template',
      template: {
        name: FAKE_TEMPLATE,
        language: { code: 'pt_BR' },
        components: [
          {
            type: 'body',
            parameters: [{ type: 'text', text: '739104' }],
          },
          {
            type: 'button',
            sub_type: 'url',
            index: '0',
            parameters: [{ type: 'text', text: '739104' }],
          },
        ],
      },
    });

    // Opção sem botão Copy Code (ex.: zero-tap / body-only)
    let capturedNoButtonBody: any = null;
    const providerNoBtn = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv({ META_WHATSAPP_INCLUDE_COPY_BUTTON: 'false' }),
      fetchImpl: async (_url, init) => {
        capturedNoButtonBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ messages: [{ id: 'wamid.nobtn.1' }] }), { status: 200 });
      },
    });
    const noBtnRes = await providerNoBtn.dispatchOtp({
      destinationPhoneNumber: '21999990000',
      code: '654321',
      ttlMinutes: 5,
      appName: 'PraiaPay',
    });
    assert.equal(noBtnRes.delivered, true);
    assert.equal(capturedNoButtonBody.template.components.length, 1);
    assert.equal(capturedNoButtonBody.template.components[0].type, 'body');
    console.log('✅ 3. Formato oficial de template Authentication (Meta Graph API) validado.');
  }

  // 4. Tratamento de erros HTTP da Meta, resposta sem ID, falha de rede e timeout (sem vazar segredos)
  {
    const otpSecretCode = '918273';
    const rawPhone = '11988887777';

    // 4A. Erro 401 OAuthException (código 190)
    const authErrProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv(),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: `Invalid OAuth access token ${FAKE_TOKEN} for ${otpSecretCode}`,
              type: 'OAuthException',
              code: 190,
            },
          }),
          { status: 401 }
        ),
    });
    const authErrRes = await authErrProvider.dispatchOtp({
      destinationPhoneNumber: rawPhone,
      code: otpSecretCode,
      ttlMinutes: 5,
      appName: 'PraiaPay',
    });
    assert.equal(authErrRes.delivered, false);
    assert.match(authErrRes.errorMessage || '', /autenticação/i);
    assert.equal(authErrRes.errorMessage!.includes(FAKE_TOKEN), false);
    assert.equal(authErrRes.errorMessage!.includes(otpSecretCode), false);

    // 4B. Rate limit HTTP 429
    const rateLimitProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv(),
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { code: 130429, message: 'Rate limit hit' } }), {
          status: 429,
        }),
    });
    const rlRes = await rateLimitProvider.dispatchOtp({
      destinationPhoneNumber: rawPhone,
      code: otpSecretCode,
      ttlMinutes: 5,
      appName: 'PraiaPay',
    });
    assert.equal(rlRes.delivered, false);
    assert.match(rlRes.errorMessage || '', /Limite de requisições/i);

    // 4C. Template inválido / não aprovado (132001)
    const tplErrProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv(),
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { code: 132001, message: 'Template name does not exist' } }), {
          status: 400,
        }),
    });
    const tplRes = await tplErrProvider.dispatchOtp({
      destinationPhoneNumber: rawPhone,
      code: otpSecretCode,
      ttlMinutes: 5,
      appName: 'PraiaPay',
    });
    assert.equal(tplRes.delivered, false);
    assert.match(tplRes.errorMessage || '', /Template de autenticação/i);

    // 4D. HTTP 200 sem messages[0].id
    const missingIdProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv(),
      fetchImpl: async () => new Response(JSON.stringify({ messaging_product: 'whatsapp' }), { status: 200 }),
    });
    const missingIdRes = await missingIdProvider.dispatchOtp({
      destinationPhoneNumber: rawPhone,
      code: otpSecretCode,
      ttlMinutes: 5,
      appName: 'PraiaPay',
    });
    assert.equal(missingIdRes.delivered, false);
    assert.match(missingIdRes.errorMessage || '', /identificador/i);

    // 4E. Timeout real via AbortController
    const timeoutProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv(),
      timeoutMs: 60,
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('The operation was aborted.');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        }),
    });
    const timeoutRes = await timeoutProvider.dispatchOtp({
      destinationPhoneNumber: rawPhone,
      code: otpSecretCode,
      ttlMinutes: 5,
      appName: 'PraiaPay',
    });
    assert.equal(timeoutRes.delivered, false);
    assert.match(timeoutRes.errorMessage || '', /Tempo limite/i);

    // 4F. Redação defensiva para token Meta
    assert.equal(redactSensitiveText(`Token=${FAKE_TOKEN}`).includes(FAKE_TOKEN), false);
    console.log('✅ 4. Tratamento de erros HTTP, timeout e proteção contra vazamento de segredos aprovados.');
  }

  // 5. Preservação da simulação sem credenciais vs envio real e regras de OTP com ServerVerificationService
  {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSecret = process.env.BACKEND_SESSION_SECRET;
    process.env.BACKEND_SESSION_SECRET = 'segredo-teste-meta-whatsapp-com-mais-de-32-caracteres-seguros';

    try {
      // 5A. Sem credenciais em Preview/dev -> mantém simulação
      process.env.NODE_ENV = 'development';
      const simStorage = new MemoryVerificationStorage();
      const simWpp = new MetaWhatsAppOtpProvider({ env: { NODE_ENV: 'development' } });
      const simSvc = new ServerVerificationService(simStorage, undefined, simWpp);

      assert.equal(simSvc.isWhatsAppAvailable(), false);
      const simRes = await simSvc.sendOtp({
        targetType: 'cliente',
        targetId: '1',
        phoneNumber: '(11) 98765-4321',
        channel: 'whatsapp',
      });
      assert.equal(simRes.success, true);
      assert.equal(simRes.isSimulated, true);
      assert.match(simRes.devTestCode || '', /^\d{6}$/);

      // 5B. Sem credenciais em produção -> bloqueado (PROVIDER_NOT_CONFIGURED)
      process.env.NODE_ENV = 'production';
      const prodStorage = new MemoryVerificationStorage();
      const prodNoCredsWpp = new MetaWhatsAppOtpProvider({ env: { NODE_ENV: 'production' } });
      const prodNoCredsSvc = new ServerVerificationService(prodStorage, undefined, prodNoCredsWpp);
      assert.equal(prodNoCredsSvc.isWhatsAppAvailable(), false);
      const prodBlocked = await prodNoCredsSvc.sendOtp({
        targetType: 'cliente',
        targetId: '2',
        phoneNumber: '(11) 98765-4321',
        channel: 'whatsapp',
      });
      assert.equal(prodBlocked.success, false);
      assert.equal(prodBlocked.errorCode, 'PROVIDER_NOT_CONFIGURED');
      assert.equal(prodBlocked.devTestCode, undefined);

      // 5C. Com credenciais Meta válidas + HTTP mockado -> envio real sem devTestCode + regras OTP intactas
      let dispatchedCode = '';
      const realStorage = new MemoryVerificationStorage();
      const realWpp = new MetaWhatsAppOtpProvider({
        env: buildValidMetaEnv({ NODE_ENV: 'production' }),
        fetchImpl: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body));
          dispatchedCode = parsed.template.components[0].parameters[0].text;
          return new Response(JSON.stringify({ messages: [{ id: 'wamid.real.mock.1' }] }), { status: 200 });
        },
      });
      const realSvc = new ServerVerificationService(realStorage, undefined, realWpp);
      assert.equal(realSvc.isWhatsAppAvailable(), true);

      const sendRealRes = await realSvc.sendOtp({
        targetType: 'cliente',
        targetId: '3',
        phoneNumber: '(21) 99123-4567',
        channel: 'whatsapp',
      });
      assert.equal(sendRealRes.success, true);
      assert.equal(sendRealRes.isSimulated, false);
      assert.equal(sendRealRes.devTestCode, undefined, 'Código OTP nunca deve vazar na resposta quando provedor real está ativo');
      assert.match(dispatchedCode, /^\d{6}$/);

      // Cooldown de 60s preservado
      const resendEarly = await realSvc.sendOtp({
        targetType: 'cliente',
        targetId: '3',
        phoneNumber: '(21) 99123-4567',
        channel: 'whatsapp',
      });
      assert.equal(resendEarly.success, false);
      assert.equal(resendEarly.errorCode, 'RESEND_COOLDOWN_ACTIVE');

      // Tentativas incorretas + validação correta + uso único preservados
      const wrong1 = await realSvc.verifyOtp({
        targetType: 'cliente',
        targetId: '3',
        verificationId: sendRealRes.verificationId,
        code: dispatchedCode === '000000' ? '111111' : '000000',
      });
      assert.equal(wrong1.verified, false);
      assert.equal(wrong1.remainingAttempts, 2);

      const validVerify = await realSvc.verifyOtp({
        targetType: 'cliente',
        targetId: '3',
        verificationId: sendRealRes.verificationId,
        code: dispatchedCode,
      });
      assert.equal(validVerify.success, true);
      assert.equal(validVerify.verified, true);
      assert.ok(validVerify.serverToken?.serverSignature);

      const reuseVerify = await realSvc.verifyOtp({
        targetType: 'cliente',
        targetId: '3',
        verificationId: sendRealRes.verificationId,
        code: dispatchedCode,
      });
      assert.equal(reuseVerify.verified, false);
      assert.equal(reuseVerify.errorCode, 'CODE_ALREADY_USED');

      // 5D. Falha da API Meta não grava sessão nem aprova envio
      const failWpp = new MetaWhatsAppOtpProvider({
        env: buildValidMetaEnv({ NODE_ENV: 'production' }),
        fetchImpl: async () => new Response(JSON.stringify({ error: { code: 500 } }), { status: 500 }),
      });
      const failSvc = new ServerVerificationService(realStorage, undefined, failWpp);
      const failSend = await failSvc.sendOtp({
        targetType: 'cliente',
        targetId: '4',
        phoneNumber: '(21) 99123-9999',
        channel: 'whatsapp',
      });
      assert.equal(failSend.success, false);
      assert.equal(failSend.errorCode, 'PROVIDER_UNAVAILABLE');
      const storedAfterFail = await realStorage.getActiveRecord('cliente', '4', 'whatsapp');
      assert.equal(storedAfterFail, null);
      console.log('✅ 5. Integração com ServerVerificationService, simulação sem credenciais e regras de segurança OTP aprovadas.');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      process.env.BACKEND_SESSION_SECRET = prevSecret;
    }
  }

  // 6. Rota HTTP GET /api/verification/channels sem credenciais reais mantém modo homologação em Preview
  {
    const { verificationRouter } = await import('../src/server/verificationRoutes.js');
    const app = express();
    app.use(express.json());
    app.use('/api/verification', verificationRouter);

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const address = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${address.port}/api/verification/channels`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.isDevHomologationMode, true);
      assert.equal(body.availableOtpChannels.includes('whatsapp'), true);
      console.log('✅ 6. GET /api/verification/channels mantém simulação no Preview sem credenciais.');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  console.log('\n🎉 TODOS OS TESTES UNITÁRIOS META WHATSAPP CLOUD API PASSARAM!');
}

run().catch((err) => {
  console.error('❌ FALHA NOS TESTES META WHATSAPP CLOUD API:', err);
  process.exit(1);
});
