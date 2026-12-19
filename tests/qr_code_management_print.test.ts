/**
 * PRAIAPAY — Suíte de Testes: Etapa 2.2 (Gerenciamento Visual e Impressão dos QR Codes)
 *
 * Executa exclusivamente em banco SQLite temporário isolado (nunca altera o banco oficial):
 * 1. Garante que a seção principal do Painel do Quiosque não foi sobrecarregada e que a gestão fica em seção própria.
 * 2. Garante que nenhum quiosque ou guarda-sol é criado automaticamente quando o cadastro está vazio.
 * 3. Testa geração sob demanda de QR Codes individuais via endpoint seguro e geração de PNG válido.
 * 4. Testa empacotamento em arquivo ZIP único contendo todos os QR Codes ativos com integridade CRC-32 e PNGs válidos.
 * 5. Testa impressão individual e em lote com identificação clara do quiosque e número do guarda-sol (sem window.open/alert).
 * 6. Testa desativação, reativação e rotação com aviso explícito de que o QR anterior não é mais válido.
 * 7. Garante ausência de segredo HMAC ou credenciais expostas no cliente/exports.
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
      search: '?app=quiosque',
      pathname: '/',
      href: `${baseOrigin}/?app=quiosque`,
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

async function runQrCodeManagementTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE — ETAPA 2.2: GERENCIAMENTO E IMPRESSÃO DE QR CODES (TEMP DB)');
  console.log('========================================================================\n');

  const testSecret = crypto.randomBytes(32).toString('hex');
  process.env.QR_TOKEN_SECRET = testSecret;

  const express = (await import('express')).default;
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { OFFICIAL_OPERATIONS_DB_PATH } = await import('../src/server/storage/dbPaths.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');
  const {
    buildQrPngFilename,
    buildQrZipFilename,
    buildUmbrellaQrScanUrl,
    buildZipArchive,
    computeCrc32,
    dataUrlToUint8Array,
    generateQrCodePngDataUrl,
    isPngBytes,
    parseZipArchiveEntries,
    renderPrintableBadgePngDataUrl,
  } = await import('../src/utils/qrCodeExport.js');
  const { KioskDashboardScreen } = await import('../src/components/kiosk/KioskDashboardScreen.js');
  const { KioskConfiguracoesScreen } = await import('../src/components/kiosk/KioskConfiguracoesScreen.js');
  const {
    KioskQrCodesManagementScreen,
    KioskQrPrintableSheet,
  } = await import('../src/components/kiosk/KioskQrCodesManagementScreen.js');

  // 1. Confirma isolamento do banco oficial
  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste não pode usar o banco oficial!'
  );

  // 2. Auditoria de segurança e restrições no código-fonte dos novos módulos
  console.log('1. Validando isolamento de UI, ausência de segredos e zero window.open/alert...');
  const mgmtSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/kiosk/KioskQrCodesManagementScreen.tsx'),
    'utf-8'
  );
  const exportSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/utils/qrCodeExport.ts'),
    'utf-8'
  );
  for (const src of [mgmtSource, exportSource]) {
    assert.equal(/window\.open\s*\(/i.test(src), false, 'Não pode usar window.open');
    assert.equal(/window\.alert\s*\(/i.test(src), false, 'Não pode usar window.alert');
    assert.equal(/QR_TOKEN_SECRET|BACKEND_SESSION_SECRET/.test(src), false, 'Não pode referenciar segredos no client');
  }

  // 3. Inicia servidor HTTP isolado
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;
  const apiBase = `${origin}/api`;

  installBrowserMocks(origin);

  try {
    // 4. Cria quiosque de teste com 4 guarda-sóis no banco temporário
    console.log('2. Criando quiosque de teste no banco isolado e verificando organização da UI...');
    const kioskId = 'quiosque-qr-mgmt-1';
    const createdKiosk = await sqliteOperationsStorage.createKiosk!({
      id: kioskId,
      code: 'QQRM1',
      name: 'Quiosque Sol de Copacabana',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 99999-2222',
      email: 'copa@praiapay.test',
      region: 'Sudeste',
      totalUmbrellas: 4,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 10,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Gestor Copa',
      managerPin: '4321',
      rating: 5,
      menu: [],
      umbrellas: [4, 2, 1, 3].map((n) => ({
        umbrellaNumber: n,
        qrCodeHash: `QR-${kioskId}-${n}`,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 120,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    const ownerOp = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: 'owner_copa_qr',
      password: 'CopaQrPassword!2026',
      role: 'proprietario',
      name: 'Carlos Copa',
      mustChangePassword: false,
    });
    const opToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: ownerOp.id,
      name: ownerOp.name,
      role: 'proprietario',
      tokenVersion: 1,
    });

    const apiClient = new OperationsApiClient(apiBase);
    apiClient.setOperatorToken(kioskId, opToken);

    // Verifica que Painel Principal não foi sobrecarregado com botões de gestão QR
    const dashboardHtml = renderToStaticMarkup(
      React.createElement(KioskDashboardScreen, {
        activeKiosk: createdKiosk,
        onNavigate: () => {},
        onSelectUmbrella: () => {},
      })
    );
    assert.equal(
      dashboardHtml.includes('Baixar Todos em ZIP'),
      false,
      'Tela principal do Quiosque não deve ser sobrecarregada com gestão de QR Codes'
    );

    // Verifica que Configurações & Gestão possui entrada própria para QR Codes
    const configMenuHtml = renderToStaticMarkup(
      React.createElement(KioskConfiguracoesScreen, {
        kiosks: [createdKiosk],
        activeKiosk: createdKiosk,
        onBack: () => {},
        onSelectKiosk: () => {},
        onUpdateKiosk: () => {},
        onUpdateMenu: () => {},
        onUpdateTotalUmbrellas: () => {},
        onToggleMenuStock: () => {},
      })
    );
    assert.ok(configMenuHtml.includes('config-qr-codes-btn'));
    assert.ok(configMenuHtml.includes('QR Codes dos Guarda-Sóis'));

    // Verifica estado vazio quando não há guarda-sóis cadastrados (sem criar automaticamente)
    const emptyUmbrellasHtml = renderToStaticMarkup(
      React.createElement(KioskQrCodesManagementScreen, {
        activeKiosk: { ...createdKiosk, totalUmbrellas: 0, umbrellas: [] },
      })
    );
    assert.ok(emptyUmbrellasHtml.includes('qr-empty-umbrellas'));
    assert.ok(emptyUmbrellasHtml.includes('Nenhum guarda-sol cadastrado'));

    // Verifica ordenação ascendente por número do guarda-sol (1, 2, 3, 4 mesmo se recebido 4,2,1,3)
    const orderedHtml = renderToStaticMarkup(
      React.createElement(KioskQrCodesManagementScreen, {
        activeKiosk: createdKiosk,
      })
    );
    const idx1 = orderedHtml.indexOf('qr-umbrella-card-1');
    const idx2 = orderedHtml.indexOf('qr-umbrella-card-2');
    const idx3 = orderedHtml.indexOf('qr-umbrella-card-3');
    const idx4 = orderedHtml.indexOf('qr-umbrella-card-4');
    assert.ok(idx1 > 0 && idx1 < idx2 && idx2 < idx3 && idx3 < idx4, 'Cards devem ser ordenados por número do guarda-sol');

    // 5. Testa geração sob demanda e geração de PNG para todos os guarda-sóis
    console.log('3. Testando geração sob demanda de QR Codes e exportação PNG individual...');
    const generatedPreviews: Array<{
      umbrellaNumber: number;
      umbrellaId: string;
      qrVersion: number;
      qrActive: boolean;
      qrDataUrl: string;
      pngBytes: Uint8Array;
      token: string;
    }> = [];

    for (const num of [1, 2, 3, 4]) {
      const tokenRes = await apiClient.getUmbrellaQrToken(kioskId, num);
      assert.equal(tokenRes.success, true, `Falha ao emitir token para guarda-sol ${num}`);
      assert.ok(tokenRes.data?.token.startsWith('ppqr.v1.'));
      assert.equal(tokenRes.data?.qrVersion, 1);
      assert.equal(tokenRes.data?.qrActive, true);

      const scanUrl = buildUmbrellaQrScanUrl(origin, tokenRes.data!.token);
      assert.ok(scanUrl.startsWith(`${origin}/?app=cliente&qr=`));

      const qrDataUrl = await generateQrCodePngDataUrl(scanUrl, 512);
      assert.ok(qrDataUrl.startsWith('data:image/png;base64,'));

      const badgeDataUrl = await renderPrintableBadgePngDataUrl({
        kioskName: createdKiosk.name,
        kioskBeach: createdKiosk.beach,
        kioskCity: createdKiosk.city,
        umbrellaNumber: num,
        qrVersion: tokenRes.data!.qrVersion,
        qrDataUrl,
      });
      const pngBytes = dataUrlToUint8Array(badgeDataUrl);
      assert.equal(isPngBytes(pngBytes), true, `Arquivo PNG do guarda-sol #${num} deve conter assinatura PNG válida`);

      generatedPreviews.push({
        umbrellaNumber: num,
        umbrellaId: tokenRes.data!.umbrellaId,
        qrVersion: tokenRes.data!.qrVersion,
        qrActive: true,
        qrDataUrl,
        pngBytes,
        token: tokenRes.data!.token,
      });
    }

    // 6. Testa geração do arquivo ZIP em lote com todos os QR Codes
    console.log('4. Testando geração e integridade CRC-32 do arquivo ZIP em lote...');
    const zipFilename = buildQrZipFilename(createdKiosk.name);
    assert.equal(zipFilename, 'qrcodes-quiosque-sol-de-copacabana.zip');

    const zipBytes = buildZipArchive(
      generatedPreviews.map((g) => ({
        name: buildQrPngFilename(createdKiosk.name, g.umbrellaNumber, g.qrVersion),
        data: g.pngBytes,
      }))
    );

    const parsedZip = parseZipArchiveEntries(zipBytes);
    assert.equal(parsedZip.length, 4, 'ZIP deve conter exatamente 4 PNGs (um por guarda-sol)');
    for (let i = 0; i < 4; i++) {
      const entry = parsedZip[i];
      const expectedName = `qr-quiosque-sol-de-copacabana-guarda-sol-00${i + 1}-v1.png`;
      assert.equal(entry.name, expectedName);
      assert.equal(entry.crc32, computeCrc32(entry.data), 'CRC-32 do ZIP deve conferir com o PNG extraído');
      assert.equal(isPngBytes(entry.data), true, 'Cada arquivo extraído do ZIP deve ser PNG válido');
    }

    // 7. Testa impressão individual e em lote
    console.log('5. Testando layout de impressão individual e em lote...');
    const singlePrintHtml = renderToStaticMarkup(
      React.createElement(KioskQrPrintableSheet, {
        kioskName: createdKiosk.name,
        kioskBeach: createdKiosk.beach,
        kioskCity: createdKiosk.city,
        items: [generatedPreviews[0]],
        visibleOnScreen: true,
      })
    );
    assert.ok(singlePrintHtml.includes('Quiosque Sol de Copacabana'));
    assert.ok(singlePrintHtml.includes('GUARDA-SOL #1'));
    assert.ok(singlePrintHtml.includes('Versão v1'));
    assert.equal(singlePrintHtml.includes('GUARDA-SOL #2'), false);
    assert.equal(singlePrintHtml.includes(testSecret), false, 'Segredo nunca pode aparecer na impressão');

    const batchPrintHtml = renderToStaticMarkup(
      React.createElement(KioskQrPrintableSheet, {
        kioskName: createdKiosk.name,
        kioskBeach: createdKiosk.beach,
        kioskCity: createdKiosk.city,
        items: generatedPreviews,
        visibleOnScreen: true,
      })
    );
    for (const num of [1, 2, 3, 4]) {
      assert.ok(batchPrintHtml.includes(`GUARDA-SOL #${num}`));
      assert.ok(batchPrintHtml.includes(`qr-print-card-${num}`));
    }

    // 8. Testa desativação de QR Code via endpoint existente e reflexo na UI/API/ZIP
    console.log('6. Testando desativação de QR Code e bloqueio de emissão/validação...');
    const deactivateRes = await apiClient.updateUmbrellaQrSecurity(kioskId, 3, {
      qrActive: false,
    });
    assert.equal(deactivateRes.success, true);
    assert.equal(deactivateRes.data?.qrActive, false);

    // Tentativa de gerar token para guarda-sol desativado deve falhar com 403
    const blockedIssue = await apiClient.getUmbrellaQrToken(kioskId, 3);
    assert.equal(blockedIssue.success, false);
    assert.equal(blockedIssue.statusCode, 403);

    // Validação pública do token antigo do #3 deve falhar com 403 QR_DEACTIVATED
    const validateDeactivated = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: generatedPreviews[2].token }),
    });
    assert.equal(validateDeactivated.status, 403);
    const validateDeactivatedJson = (await validateDeactivated.json()) as any;
    assert.equal(validateDeactivatedJson.reasonCode, 'QR_DEACTIVATED');

    // UI deve refletir 3 Ativos, 1 Desativado e status "Desativado" no #3
    const syncedAfterDeactivate = await sqliteOperationsStorage.getKiosk(kioskId);
    assert.ok(syncedAfterDeactivate);
    const deactivatedUiHtml = renderToStaticMarkup(
      React.createElement(KioskQrCodesManagementScreen, {
        activeKiosk: syncedAfterDeactivate!,
      })
    );
    assert.ok(deactivatedUiHtml.includes('Desativado'));
    assert.ok(deactivatedUiHtml.includes('Baixar Todos em ZIP (3)'));

    // 9. Testa reativação
    console.log('7. Testando reativação do QR Code...');
    const reactivateRes = await apiClient.updateUmbrellaQrSecurity(kioskId, 3, {
      qrActive: true,
    });
    assert.equal(reactivateRes.success, true);
    assert.equal(reactivateRes.data?.qrActive, true);
    assert.ok(reactivateRes.data?.token);

    const revalidatedRes = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: reactivateRes.data!.token }),
    });
    assert.equal(revalidatedRes.status, 200);

    // 10. Testa rotação do QR Code e aviso explícito de invalidação do QR anterior
    console.log('8. Testando rotação do QR Code, invalidação do anterior e aviso explícito na UI...');
    const oldTokenUmb2 = generatedPreviews[1].token;
    const rotateRes = await apiClient.updateUmbrellaQrSecurity(kioskId, 2, {
      rotateVersion: true,
    });
    assert.equal(rotateRes.success, true);
    assert.equal(rotateRes.data?.qrVersion, 2);
    assert.equal(rotateRes.data?.qrActive, true);
    assert.ok(rotateRes.data?.token);
    assert.notEqual(rotateRes.data?.token, oldTokenUmb2);

    // Token v1 anterior não é mais aceito
    const oldTokenCheck = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: oldTokenUmb2 }),
    });
    assert.equal(oldTokenCheck.status, 403);
    const oldTokenJson = (await oldTokenCheck.json()) as any;
    assert.equal(oldTokenJson.reasonCode, 'INCOMPATIBLE_VERSION');

    // Novo token v2 é aceito normalmente
    const newTokenCheck = await fetch(`${apiBase}/qr/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rotateRes.data!.token }),
    });
    assert.equal(newTokenCheck.status, 200);

    // UI após rotação deve exibir v2 e deixar claro que o QR anterior não é mais válido
    const syncedAfterRotate = await sqliteOperationsStorage.getKiosk(kioskId);
    assert.ok(syncedAfterRotate);
    const rotatedUiHtml = renderToStaticMarkup(
      React.createElement(KioskQrCodesManagementScreen, {
        activeKiosk: syncedAfterRotate!,
        initialRotationNotices: {
          2: { umbrellaNumber: 2, previousVersion: 1, newVersion: 2 },
        },
      })
    );
    assert.ok(rotatedUiHtml.includes('qr-rotation-warning-2'));
    assert.ok(
      rotatedUiHtml.includes('O QR anterior (v1) não é mais válido'),
      'Deve informar claramente após rotação que o QR anterior não é mais válido'
    );

    // 11. Garante que fluxo normal de comandas não foi afetado
    console.log('9. Verificando integridade do fluxo normal de abertura de comanda...');
    const openedComanda = await sqliteOperationsStorage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 2,
      customerName: 'Cliente Copa',
      customerPhone: '(21) 98888-3333',
      securityCode: '9999',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 120,
      registeredDeviceId: 'dev_qr_mgmt_client',
    });
    assert.equal(openedComanda.umbrellaNumber, 2);
    assert.equal(openedComanda.qrVersion, 2);

    console.log('\n✅ Todos os testes da Etapa 2.2 passaram com sucesso em banco temporário isolado!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runQrCodeManagementTests().catch((err) => {
  console.error('❌ Falha nos testes da Etapa 2.2:', err);
  process.exit(1);
});
