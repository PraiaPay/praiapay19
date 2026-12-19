/**
 * PRAIAPAY — Testes de Padronização da Marca em Mensagens (WhatsApp e SMS)
 *
 * Valida:
 * 1. Todas as 6 categorias de SMS começam com `PraiaPay:` e preservam códigos, valores e links.
 * 2. Idempotência de `formatPraiaPaySms` (sem duplicar `PraiaPay: PraiaPay:`).
 * 3. Normalização de `appName` (`normalizePraiaPayAppName`).
 * 4. Metadados de WhatsApp Meta Business Manager e garantia de que nenhum campo de remetente
 *    não suportado seja injetado no payload da Graph API.
 * 5. `ServerVerificationService` envia `appName: 'PraiaPay'` para o provedor configurado.
 * 6. `SmsOtpProvider` permanece fail-closed (sem envio simulado e sem forçar Sender ID alfanumérico no Brasil).
 * 7. Varredura estática em `src/` garantindo que nenhuma chamada a `dispatchOtp` omita `PraiaPay`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BRAZIL_SMS_ALPHANUMERIC_SENDER_SUPPORTED,
  PRAIAPAY_BRAND_NAME,
  PRAIAPAY_SMS_PREFIX,
  SMS_BRANDING_CONFIG,
  WHATSAPP_BRANDING_CONFIG,
  buildSmsOperationalNoticeMessage,
  buildSmsOrderConfirmationMessage,
  buildSmsOrderUpdateMessage,
  buildSmsOtpMessage,
  buildSmsPinSecurityNoticeMessage,
  buildSmsRegistrationConfirmationMessage,
  formatPraiaPaySms,
  normalizePraiaPayAppName,
} from '../src/services/contactVerification/messageBranding.js';
import { SmsOtpProvider } from '../src/services/contactVerification/SmsOtpProvider.js';
import {
  MetaWhatsAppOtpProvider,
  type FetchLike,
} from '../src/server/metaWhatsAppOtpProvider.js';
import { MemoryVerificationStorage } from '../src/server/storage/MemoryVerificationStorage.js';
import { ServerVerificationService } from '../src/server/serverVerificationService.js';
import type { OtpDeliveryProvider, ProviderDeliveryPayload } from '../src/services/contactVerification/OtpDeliveryProvider.js';

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.includes('.bak')) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

async function run(): Promise<void> {
  console.log('=== TESTES DE PADRONIZAÇÃO DA MARCA PRAIAPAY (WHATSAPP E SMS) ===\n');

  // 1. Todas as 6 categorias de mensagens SMS começam com `PraiaPay:` e preservam conteúdo funcional
  {
    const otp = buildSmsOtpMessage({ code: '849201', ttlMinutes: 5 });
    assert.ok(otp.startsWith(`${PRAIAPAY_SMS_PREFIX} `), 'OTP deve iniciar com PraiaPay:');
    assert.ok(otp.includes('849201'), 'OTP deve preservar código');
    assert.ok(otp.includes('5 min'), 'OTP deve preservar validade');

    const reg = buildSmsRegistrationConfirmationMessage({
      customerName: 'Ana',
      umbrellaNumber: '12',
      link: 'https://praiapay.app/c/12',
    });
    assert.ok(reg.startsWith(`${PRAIAPAY_SMS_PREFIX} `), 'Cadastro deve iniciar com PraiaPay:');
    assert.ok(reg.includes('Ana') && reg.includes('12') && reg.includes('https://praiapay.app/c/12'));

    const orderConfirm = buildSmsOrderConfirmationMessage({
      orderCode: '#PED-104',
      totalFormatted: 'R$ 58,00',
      link: 'https://praiapay.app/p/104',
    });
    assert.ok(orderConfirm.startsWith(`${PRAIAPAY_SMS_PREFIX} `), 'Confirmação de pedido deve iniciar com PraiaPay:');
    assert.ok(orderConfirm.includes('#PED-104') && orderConfirm.includes('R$ 58,00') && orderConfirm.includes('https://praiapay.app/p/104'));

    const orderUpdate = buildSmsOrderUpdateMessage({
      orderCode: '#PED-104',
      statusLabel: 'Em preparo',
    });
    assert.ok(orderUpdate.startsWith(`${PRAIAPAY_SMS_PREFIX} `), 'Atualização de pedido deve iniciar com PraiaPay:');
    assert.ok(orderUpdate.includes('#PED-104') && orderUpdate.includes('Em preparo'));

    const comandaPin = buildSmsPinSecurityNoticeMessage({
      kind: 'comanda_pin',
      pinCode: '7394',
    });
    assert.ok(comandaPin.startsWith(`${PRAIAPAY_SMS_PREFIX} `), 'PIN da comanda deve iniciar com PraiaPay:');
    assert.ok(comandaPin.includes('7394'));

    const deliveryPin = buildSmsPinSecurityNoticeMessage({
      kind: 'delivery_pin',
      pinCode: '2918',
    });
    assert.ok(deliveryPin.startsWith(`${PRAIAPAY_SMS_PREFIX} `), 'PIN de entrega deve iniciar com PraiaPay:');
    assert.ok(deliveryPin.includes('2918'));

    const securityAlert = buildSmsPinSecurityNoticeMessage({
      kind: 'security_alert',
      detail: 'Novo acesso detectado.',
    });
    assert.ok(securityAlert.startsWith(`${PRAIAPAY_SMS_PREFIX} `), 'Alerta de segurança deve iniciar com PraiaPay:');
    assert.ok(securityAlert.includes('Novo acesso detectado.'));

    const opNotice = buildSmsOperationalNoticeMessage({
      notice: 'Quiosque fecha as 18h hoje.',
      link: 'https://praiapay.app/aviso',
    });
    assert.ok(opNotice.startsWith(`${PRAIAPAY_SMS_PREFIX} `), 'Aviso operacional deve iniciar com PraiaPay:');
    assert.ok(opNotice.includes('Quiosque fecha as 18h hoje.') && opNotice.includes('https://praiapay.app/aviso'));

    console.log('✅ 1. Todas as 6 categorias de mensagens SMS iniciam com "PraiaPay:" preservando conteúdo funcional.');
  }

  // 2. Idempotência de formatPraiaPaySms e normalização de appName
  {
    assert.equal(formatPraiaPaySms('Seu pedido saiu.'), 'PraiaPay: Seu pedido saiu.');
    assert.equal(formatPraiaPaySms('PraiaPay: Seu pedido saiu.'), 'PraiaPay: Seu pedido saiu.');
    assert.equal(formatPraiaPaySms('praiapay:   Seu pedido saiu.'), 'PraiaPay: Seu pedido saiu.');
    assert.equal(formatPraiaPaySms('   '), 'PraiaPay:');

    assert.equal(normalizePraiaPayAppName(undefined), 'PraiaPay');
    assert.equal(normalizePraiaPayAppName(''), 'PraiaPay');
    assert.equal(normalizePraiaPayAppName('praiapay'), 'PraiaPay');
    assert.equal(normalizePraiaPayAppName('Quiosque Sol'), 'PraiaPay - Quiosque Sol');
    assert.equal(normalizePraiaPayAppName('PraiaPay Quiosque'), 'PraiaPay Quiosque');
    console.log('✅ 2. Idempotência de formatPraiaPaySms e normalizePraiaPayAppName validadas.');
  }

  // 3. Configuração WhatsApp & compatibilidade com Meta Cloud API (sem campos proibidos de remetente)
  {
    assert.equal(WHATSAPP_BRANDING_CONFIG.displayName, 'PraiaPay');
    assert.equal(WHATSAPP_BRANDING_CONFIG.defaultTemplateName, 'praiapay_otp_code');
    assert.equal(WHATSAPP_BRANDING_CONFIG.defaultTemplateLanguage, 'pt_BR');
    assert.equal(WHATSAPP_BRANDING_CONFIG.senderNameControlledByMetaManager, true);
    assert.equal(WHATSAPP_BRANDING_CONFIG.apiAcceptsCustomSenderNameField, false);
    assert.equal(WHATSAPP_BRANDING_CONFIG.recommendedTemplates.length, 6);

    for (const tpl of WHATSAPP_BRANDING_CONFIG.recommendedTemplates) {
      assert.ok(
        tpl.referenceTextPtBr.includes('PraiaPay'),
        `Template de referência "${tpl.recommendedName}" deve identificar PraiaPay`
      );
      assert.ok(
        tpl.recommendedName.startsWith('praiapay_'),
        `Nome do template "${tpl.recommendedName}" deve seguir prefixo praiapay_`
      );
    }

    const activeTemplates = WHATSAPP_BRANDING_CONFIG.recommendedTemplates.filter(
      (t) => t.currentlyDispatchedByBackend
    );
    assert.equal(activeTemplates.length, 1);
    assert.equal(activeTemplates[0].flow, 'otp_verification');

    let sentPayload: Record<string, unknown> = {};
    const mockFetch: FetchLike = async (_url, init) => {
      sentPayload = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ messages: [{ id: 'wamid.brand.check.1' }] }),
        { status: 200 }
      );
    };
    const metaProvider = new MetaWhatsAppOtpProvider({
      env: {
        NODE_ENV: 'test',
        WHATSAPP_PROVIDER: 'meta_cloud_api',
        META_WHATSAPP_PHONE_NUMBER_ID: '105954558954427',
        META_WHATSAPP_SYSTEM_USER_ACCESS_TOKEN: 'EAATestSystemUserTokenValorSeguro1234567890',
        META_WHATSAPP_TEMPLATE_NAME: 'praiapay_otp_code',
        META_WHATSAPP_TEMPLATE_LANGUAGE: 'pt_BR',
      },
      fetchImpl: mockFetch,
    });
    const res = await metaProvider.dispatchOtp({
      destinationPhoneNumber: '(11) 98765-4321',
      code: '123456',
      ttlMinutes: 5,
      appName: PRAIAPAY_BRAND_NAME,
    });
    assert.equal(res.delivered, true);
    assert.equal('sender' in sentPayload, false, 'Payload Meta não deve conter campo não suportado sender');
    assert.equal('senderName' in sentPayload, false, 'Payload Meta não deve conter campo não suportado senderName');
    assert.equal('display_name' in sentPayload, false, 'Payload Meta não deve conter campo não suportado display_name');
    assert.equal('from' in sentPayload, false, 'Payload Meta não deve conter campo não suportado from');

    console.log('✅ 3. Metadados WhatsApp e payload Meta Cloud API compatíveis e padronizados.');
  }

  // 4. ServerVerificationService repassa appName === 'PraiaPay'
  {
    const prevSecret = process.env.BACKEND_SESSION_SECRET;
    process.env.BACKEND_SESSION_SECRET = 'segredo-teste-branding-praiapay-com-mais-de-32-caracteres';
    try {
      let capturedPayload: ProviderDeliveryPayload | null = null;
      const spyProvider: OtpDeliveryProvider = {
        channel: 'whatsapp',
        providerName: 'spy_meta',
        isAvailable: () => true,
        dispatchOtp: async (payload) => {
          capturedPayload = payload;
          return { delivered: true, providerName: 'spy_meta', externalMessageId: 'wamid.spy.1' };
        },
      };
      const storage = new MemoryVerificationStorage();
      const svc = new ServerVerificationService(storage, undefined, spyProvider);
      const sendRes = await svc.sendOtp({
        targetType: 'cliente',
        targetId: 'brand-test-1',
        phoneNumber: '(11) 99999-8888',
        channel: 'whatsapp',
      });
      assert.equal(sendRes.success, true);
      assert.ok(capturedPayload, 'dispatchOtp deve ter sido acionado');
      assert.equal((capturedPayload as ProviderDeliveryPayload).appName, 'PraiaPay');
      console.log('✅ 4. ServerVerificationService envia appName="PraiaPay" ao provedor.');
    } finally {
      process.env.BACKEND_SESSION_SECRET = prevSecret;
    }
  }

  // 5. SmsOtpProvider permanece fail-closed e sem Sender ID alfanumérico forçado no Brasil
  {
    assert.equal(BRAZIL_SMS_ALPHANUMERIC_SENDER_SUPPORTED, false);
    assert.equal(SMS_BRANDING_CONFIG.providerIntegrated, false);
    assert.equal(SMS_BRANDING_CONFIG.alphanumericSenderIdSupportedInBrazil, false);
    assert.equal(SMS_BRANDING_CONFIG.configuredAlphanumericSenderId, null);
    assert.equal(SMS_BRANDING_CONFIG.prefix, 'PraiaPay:');

    const prevSmsEnv = process.env.SMS_PROVIDER;
    const prevViteSmsEnv = process.env.VITE_SMS_PROVIDER;
    try {
      delete process.env.SMS_PROVIDER;
      delete process.env.VITE_SMS_PROVIDER;
      const smsUnconfigured = new SmsOtpProvider();
      assert.equal(smsUnconfigured.isAvailable(), false);
      assert.equal(smsUnconfigured.alphanumericSenderIdSupportedInBrazil, false);
      const formatted = smsUnconfigured.formatOtpMessage({
        destinationPhoneNumber: '11987654321',
        code: '554433',
        ttlMinutes: 5,
        appName: 'PraiaPay',
      });
      assert.ok(formatted.startsWith('PraiaPay: '));
      assert.ok(formatted.includes('554433'));
      const resUnconf = await smsUnconfigured.dispatchOtp({
        destinationPhoneNumber: '11987654321',
        code: '554433',
        ttlMinutes: 5,
        appName: 'PraiaPay',
      });
      assert.equal(resUnconf.delivered, false);
      assert.ok(resUnconf.errorMessage?.startsWith('PraiaPay:'));

      process.env.SMS_PROVIDER = 'twilio';
      const smsConfigured = new SmsOtpProvider();
      assert.equal(smsConfigured.isStructuralAdapter, true);
      const resConf = await smsConfigured.dispatchOtp({
        destinationPhoneNumber: '11987654321',
        code: '554433',
        ttlMinutes: 5,
        appName: 'PraiaPay',
      });
      assert.equal(resConf.delivered, false, 'Adaptador estrutural nunca deve simular entrega real');
      assert.ok(resConf.errorMessage?.startsWith('PraiaPay:'));
    } finally {
      if (prevSmsEnv === undefined) delete process.env.SMS_PROVIDER;
      else process.env.SMS_PROVIDER = prevSmsEnv;
      if (prevViteSmsEnv === undefined) delete process.env.VITE_SMS_PROVIDER;
      else process.env.VITE_SMS_PROVIDER = prevViteSmsEnv;
    }
    console.log('✅ 5. SmsOtpProvider permanece fail-closed e compatível com limitações do Brasil.');
  }

  // 6. Varredura estática: toda chamada real a `dispatchOtp(` em `src/` usa PraiaPay ou PRAIAPAY_BRAND_NAME
  {
    const srcFiles = collectSourceFiles(path.resolve(process.cwd(), 'src'));
    const dispatchCallSites: Array<{ file: string; snippet: string }> = [];

    for (const file of srcFiles) {
      const content = fs.readFileSync(file, 'utf-8');
      const regex = /\.dispatchOtp\(\{[\s\S]{0,300}?\}\)/g;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) {
        dispatchCallSites.push({
          file: path.relative(process.cwd(), file),
          snippet: match[0],
        });
      }
    }

    assert.ok(dispatchCallSites.length >= 2, 'Devem existir ao menos 2 pontos de despacho OTP em src/');
    for (const site of dispatchCallSites) {
      assert.ok(
        site.snippet.includes('PRAIAPAY_BRAND_NAME') || site.snippet.includes("'PraiaPay'"),
        `Chamada dispatchOtp em ${site.file} não identifica PraiaPay:\n${site.snippet}`
      );
    }
    console.log(
      `✅ 6. Varredura estática aprovada (${dispatchCallSites.length} pontos de despacho OTP auditados em src/).`
    );
  }

  console.log('\n🎉 TODOS OS TESTES DE PADRONIZAÇÃO DA MARCA PRAIAPAY PASSARAM!');
}

run().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE PADRONIZAÇÃO DE MENSAGENS:', err);
  process.exit(1);
});
