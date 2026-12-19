/**
 * PRAIAPAY — Suíte de Testes: Exibição Sob Demanda da Obrigatoriedade do WhatsApp no App Cliente
 *
 * Executa exclusivamente em banco SQLite temporário isolado (nunca altera o banco oficial):
 * 1. Garante que, ao entrar na tela de cadastro do App Cliente (sem tentar abrir comanda),
 *    NÃO é exibida antecipadamente a mensagem/alerta de obrigatoriedade do WhatsApp.
 * 2. Garante que a mensagem de obrigatoriedade e orientação para validar o WhatsApp aparece
 *    apenas após tentativa de abrir comanda sem validação concluída.
 * 3. Garante que o código de submissão bloqueia a abertura quando `!isPhoneOk` e ativa o alerta.
 * 4. Garante que o backend continua rejeitando abertura de comanda sem prova criptográfica OTP (401).
 * 5. Garante que após a verificação real via WhatsApp OTP, a abertura da comanda funciona normalmente (200).
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

function installBrowserMocks(baseOrigin: string) {
  const store = new Map<string, string>();
  const storageMock = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  (globalThis as any).localStorage = storageMock;
  (globalThis as any).sessionStorage = storageMock;
  (globalThis as any).window = {
    location: {
      origin: baseOrigin,
      search: '?app=cliente',
      pathname: '/',
      href: `${baseOrigin}/?app=cliente`,
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    },
    innerWidth: 390,
    localStorage: storageMock,
    sessionStorage: storageMock,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

async function runClientWhatsAppVerificationTimingTests() {
  console.log('\n========================================================================');
  console.log('📱 TESTE — APP CLIENTE: AVISO WHATSAPP SOMENTE AO TENTAR ABRIR COMANDA');
  console.log('========================================================================\n');

  const testSecret = crypto.randomBytes(32).toString('hex');
  process.env.QR_TOKEN_SECRET = testSecret;
  process.env.BACKEND_SESSION_SECRET = testSecret;

  const express = (await import('express')).default;
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { verificationRouter } = await import('../src/server/verificationRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const { qrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');
  const { MobileUmbrellaCheckIn } = await import('../src/components/MobileUmbrellaCheckIn.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');

  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste não pode usar o banco oficial!'
  );

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);
  app.use('/api/verification', verificationRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;
  const apiBase = `${origin}/api`;

  installBrowserMocks(origin);

  try {
    const kioskId = 'quiosque-whatsapp-timing-1';
    const createdKiosk = await sqliteOperationsStorage.createKiosk!({
      id: kioskId,
      code: 'QWTP1',
      name: 'Quiosque Praia Limpa',
      beach: 'Leblon',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-1111',
      email: 'leblon@praiapay.test',
      region: 'Sudeste',
      totalUmbrellas: 5,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 8,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 10,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Gestor Leblon',
      managerPin: '4321',
      rating: 5,
      menu: [],
      umbrellas: [1, 2, 3, 4, 5].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-${kioskId}-${n}`,
        status: 'Livre' as const,
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: false,
        coordinates: '',
        peopleCount: 1,
        limitMode: 'total' as const,
        spendingLimit: 300,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    const persistedUmbrellas = await sqliteOperationsStorage.getUmbrellas(kioskId);
    const umb1 = persistedUmbrellas[0];
    const qrToken1 = qrCodeSecurityService.signUmbrellaToken({
      kioskId,
      umbrellaId: umb1.umbrellaId!,
      umbrellaNumber: 1,
      qrVersion: 1,
    });
    const qrLock1 = {
      token: qrToken1,
      kioskId,
      kioskName: createdKiosk.name,
      umbrellaId: umb1.umbrellaId!,
      umbrellaNumber: 1,
      qrVersion: 1,
      umbrellaStatus: 'Livre' as const,
    };

    console.log('1. Verificando ausência da mensagem antecipada antes de clicar em "Abrir Comanda"...');
    const preSubmitHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: createdKiosk,
        kiosks: [createdKiosk],
        activeUmbrella: { ...umb1, customerPhone: '(21) 98765-4321' },
        validatedQrLock: qrLock1,
        currentDeviceId: 'dev_cliente_timing_1',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
        initialStep: 'registration',
        initialShowPhoneVerificationError: false,
      })
    );
    assert.ok(preSubmitHtml.includes('Abrir Comanda no Guarda-Sol'));
    assert.ok(preSubmitHtml.includes('Verificar (SMS/WhatsApp)'));
    assert.equal(
      preSubmitHtml.includes('phone-verification-required-alert'),
      false,
      'Não pode exibir alerta de verificação obrigatória antes da tentativa de abrir comanda'
    );
    assert.equal(
      preSubmitHtml.includes('É obrigatório verificar a titularidade do WhatsApp'),
      false,
      'Mensagem de obrigatoriedade do WhatsApp não pode aparecer antecipadamente'
    );

    console.log('2. Verificando exibição da mensagem e orientação após clicar em "Abrir Comanda" sem validar...');
    const postSubmitErrorHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: createdKiosk,
        kiosks: [createdKiosk],
        activeUmbrella: { ...umb1, customerPhone: '(21) 98765-4321' },
        validatedQrLock: qrLock1,
        currentDeviceId: 'dev_cliente_timing_1',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
        initialStep: 'registration',
        initialShowPhoneVerificationError: true,
      })
    );
    assert.ok(
      postSubmitErrorHtml.includes('phone-verification-required-alert'),
      'Deve exibir o alerta ao tentar abrir comanda sem celular validado'
    );
    assert.ok(
      postSubmitErrorHtml.includes(
        'É obrigatório verificar a titularidade do WhatsApp por código de confirmação antes de abrir a comanda.'
      )
    );
    assert.ok(postSubmitErrorHtml.includes('Verificar (SMS/WhatsApp)'));

    console.log('3. Auditando lógica de submissão e reset de erro em MobileUmbrellaCheckIn.tsx...');
    const checkInSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/MobileUmbrellaCheckIn.tsx'),
      'utf-8'
    );
    assert.ok(
      /if\s*\(!isPhoneOk\)\s*\{\s*setShowPhoneVerificationError\(true\);[\s\S]*?return;\s*\}/.test(
        checkInSource
      ),
      'performCheckInAndOpenComanda deve ativar showPhoneVerificationError e bloquear a abertura quando !isPhoneOk'
    );
    assert.ok(
      /setShowPhoneVerificationError\(false\)/.test(checkInSource),
      'Erro deve ser limpo ao editar celular ou concluir validação'
    );

    console.log('4. Confirmando bloqueio real no backend sem validação do WhatsApp e liberação após validação...');
    const clientApi = new OperationsApiClient(apiBase);

    const blockedNoProof = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 1,
      qrToken: qrToken1,
      customerName: 'Cliente Sem Validacao',
      customerPhone: '(21) 98765-4321',
      registeredDeviceId: 'dev_cliente_timing_1',
    });
    assert.equal(blockedNoProof.success, false);
    assert.equal(blockedNoProof.statusCode, 401);

    const blockedForgedProof = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 1,
      qrToken: qrToken1,
      customerName: 'Cliente Prova Falsa',
      customerPhone: '(21) 98765-4321',
      customerPhoneProof: {
        version: 'v1',
        targetType: 'cliente',
        targetId: '1',
        contactType: 'phone',
        contactMasked: '(21) 9****-4321',
        contactHash: 'forged',
        verifiedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        signature: 'forged',
        serverSignature: 'forged',
        isServerVerified: true,
      },
      registeredDeviceId: 'dev_cliente_timing_1',
    });
    assert.equal(blockedForgedProof.success, false);
    assert.equal(blockedForgedProof.statusCode, 403);

    // Simula validação real emitindo token assinado pelo servidor após verificação WhatsApp OTP
    const rawPhone = '(21) 98765-4321';
    const sendOtp = await serverVerificationService.sendOtp({
      targetType: 'cliente',
      targetId: '1',
      phoneNumber: rawPhone,
      channel: 'whatsapp',
    });
    assert.equal(sendOtp.success, true);
    assert.ok(sendOtp.devTestCode, 'Ambiente de teste deve retornar OTP para validação no backend');

    const verifyOtp = await serverVerificationService.verifyOtp({
      targetType: 'cliente',
      targetId: '1',
      verificationId: sendOtp.verificationId,
      code: sendOtp.devTestCode!,
    });
    assert.equal(verifyOtp.verified, true);
    assert.ok(verifyOtp.serverToken);

    const allowedWithProof = await clientApi.checkinComanda({
      kioskId,
      umbrellaNumber: 1,
      qrToken: qrToken1,
      customerName: 'Cliente Validado WhatsApp',
      customerPhone: rawPhone,
      securityCode: '4321',
      customerPhoneProof: {
        version: verifyOtp.serverToken!.version,
        targetType: verifyOtp.serverToken!.targetType,
        targetId: verifyOtp.serverToken!.targetId,
        contactType: verifyOtp.serverToken!.contactType,
        contactMasked: verifyOtp.serverToken!.contactMasked,
        contactHash: verifyOtp.serverToken!.contactHash,
        verifiedAt: verifyOtp.serverToken!.verifiedAt,
        expiresAt: verifyOtp.serverToken!.expiresAt,
        signature: verifyOtp.serverToken!.serverSignature,
        serverSignature: verifyOtp.serverToken!.serverSignature,
        isServerVerified: true,
      },
      registeredDeviceId: 'dev_cliente_timing_1',
    });
    assert.equal(
      allowedWithProof.success,
      true,
      `Check-in após validação WhatsApp falhou: ${allowedWithProof.errorMessage}`
    );
    assert.equal(allowedWithProof.data?.umbrellaNumber, 1);

    console.log('\n✅ Todos os testes do App Cliente e validação WhatsApp passaram!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runClientWhatsAppVerificationTimingTests().catch((err) => {
  console.error('❌ Falha nos testes de exibição sob demanda do WhatsApp:', err);
  process.exit(1);
});
