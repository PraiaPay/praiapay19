/**
 * PRAIAPAY — Suíte de Testes: Impressão em Lote de 45 QR Codes e Paginação A4
 *
 * Executa exclusivamente em banco SQLite temporário isolado (nunca altera o banco oficial):
 * 1. Emite tokens assinados e QR Codes para 45 guarda-sóis ativos (1 a 45).
 * 2. Garante que a folha oficial de impressão (`visibleOnScreen=false`) renderiza 12 páginas
 *    no formato 2x2 (11 páginas com 4 plaquetas + última página com 1 plaqueta #45).
 * 3. Garante que os guarda-sóis #1 a #45 aparecem exatamente 1 vez cada (sem omissões ou duplicações).
 * 4. Garante que a última página não possui quebra de página posterior (`qr-print-page-break`), evitando página em branco.
 * 5. Garante ausência de ID duplicado entre pré-visualização no modal (`visibleOnScreen=true`) e folha oficial (`#praiapay-qr-print-sheet`).
 * 6. Verifica que a folha oficial usa `createPortal(..., document.body)` e que `handlePrintBatch` ignora filtros de busca/status na tela.
 * 7. Valida regras `@page` (A4 portrait, 10mm) e `@media print` sem `position: fixed` em `src/index.css`.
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
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    },
    innerWidth: 1280,
    localStorage: storageMock,
    sessionStorage: storageMock,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

async function runBatchPrint45Tests() {
  console.log('\n========================================================================');
  console.log('🖨️  TESTE — IMPRESSÃO EM LOTE (45 QR CODES) E PAGINAÇÃO A4 2x2');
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
    buildUmbrellaQrScanUrl,
    generateQrCodePngDataUrl,
  } = await import('../src/utils/qrCodeExport.js');
  const {
    KioskQrPrintableSheet,
  } = await import('../src/components/kiosk/KioskQrCodesManagementScreen.js');

  const activeDbPath = path.resolve((sqliteOperationsStorage as any).dbPath || '');
  assert.notEqual(
    activeDbPath,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'ERRO CRÍTICO: Teste não pode usar o banco oficial!'
  );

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
    const kioskId = 'quiosque-print-45-test';
    const createdKiosk = await sqliteOperationsStorage.createKiosk!({
      id: kioskId,
      code: 'QP45',
      name: 'Quiosque Teste 45 Guarda-Sóis',
      beach: 'Guarujá',
      city: 'Guarujá',
      state: 'SP',
      phone: '(13) 99999-4545',
      email: 'print45@praiapay.test',
      region: 'Sudeste',
      totalUmbrellas: 45,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 10,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2,
      managerName: 'Gestor Teste',
      managerPin: '4321',
      rating: 5,
      menu: [],
      umbrellas: Array.from({ length: 45 }, (_, idx) => ({
        umbrellaNumber: idx + 1,
        qrCodeHash: `QR-${kioskId}-${idx + 1}`,
        status: 'Livre' as const,
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 1,
        limitMode: 'per_person' as const,
        spendingLimit: 100,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    });

    const ownerOp = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: 'owner_print_45',
      password: 'Print45Password!2026',
      role: 'proprietario',
      name: 'Operador Print 45',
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

    console.log('1. Gerando todos os 45 tokens e imagens QR...');
    const all45Items = [];
    for (let num = 1; num <= 45; num++) {
      const tokenRes = await apiClient.getUmbrellaQrToken(kioskId, num);
      assert.equal(tokenRes.success, true, `Token deve ser emitido para guarda-sol #${num}`);
      const scanUrl = buildUmbrellaQrScanUrl(origin, tokenRes.data!.token);
      const qrDataUrl = await generateQrCodePngDataUrl(scanUrl, 512);
      all45Items.push({
        umbrellaNumber: num,
        umbrellaId: tokenRes.data!.umbrellaId,
        qrVersion: tokenRes.data!.qrVersion,
        qrActive: tokenRes.data!.qrActive,
        qrDataUrl,
      });
    }
    assert.equal(all45Items.length, 45);

    console.log('2. Validando folha oficial de impressão (`visibleOnScreen=false`) para 1..45...');
    const printSheetHtml = renderToStaticMarkup(
      React.createElement(KioskQrPrintableSheet, {
        kioskName: createdKiosk.name,
        kioskBeach: createdKiosk.beach,
        kioskCity: createdKiosk.city,
        items: all45Items,
        visibleOnScreen: false,
      })
    );

    assert.ok(printSheetHtml.includes('id="praiapay-qr-print-sheet"'));
    assert.ok(printSheetHtml.includes('data-testid="qr-print-sheet"'));
    assert.equal(
      printSheetHtml.match(/id="praiapay-qr-print-sheet"/g)?.length,
      1,
      'Deve haver exatamente um #praiapay-qr-print-sheet'
    );

    // Verifica exatamente 12 páginas (11 páginas de 4 + página 12 com 1 plaqueta)
    for (let page = 1; page <= 12; page++) {
      assert.ok(
        printSheetHtml.includes(`data-testid="qr-print-page-${page}"`),
        `Página ${page} deve existir na folha de impressão`
      );
    }
    assert.equal(
      printSheetHtml.includes('data-testid="qr-print-page-13"'),
      false,
      'Não deve criar 13ª página vazia'
    );

    const pageBreakCount = printSheetHtml.match(/qr-print-page-break/g)?.length ?? 0;
    assert.equal(
      pageBreakCount,
      11,
      'Apenas páginas 1 a 11 devem ter quebra de página posterior; última página (12) não pode gerar folha vazia'
    );

    // Confirma que última página contém apenas #45 e não tem class qr-print-page-break
    const page12Start = printSheetHtml.indexOf('data-testid="qr-print-page-12"');
    const page12Snippet = printSheetHtml.slice(page12Start);
    assert.equal(page12Snippet.includes('qr-print-page-break'), false);
    assert.ok(page12Snippet.includes('GUARDA-SOL #45'));
    assert.equal(page12Snippet.includes('GUARDA-SOL #44'), false);

    // Confirma todos os números 1 a 45 exatamente uma vez cada (sem omissões ou duplicações)
    for (let num = 1; num <= 45; num++) {
      const cardMatches = printSheetHtml.match(
        new RegExp(`data-testid="qr-print-card-${num}"`, 'g')
      );
      assert.equal(cardMatches?.length, 1, `Guarda-sol #${num} deve aparecer exatamente 1 vez`);

      const labelMatches = printSheetHtml.match(
        new RegExp(`GUARDA-SOL #${num}<`, 'g')
      );
      assert.equal(labelMatches?.length, 1, `Texto GUARDA-SOL #${num} deve aparecer exatamente 1 vez`);
    }

    console.log('3. Validando separação de IDs com o modal de pré-visualização (`visibleOnScreen=true`)...');
    const modalPreviewHtml = renderToStaticMarkup(
      React.createElement(KioskQrPrintableSheet, {
        kioskName: createdKiosk.name,
        kioskBeach: createdKiosk.beach,
        kioskCity: createdKiosk.city,
        items: all45Items,
        visibleOnScreen: true,
      })
    );
    assert.equal(
      modalPreviewHtml.includes('id="praiapay-qr-print-sheet"'),
      false,
      'Pré-visualização do modal não pode duplicar id="praiapay-qr-print-sheet"'
    );
    assert.ok(modalPreviewHtml.includes('data-testid="qr-print-preview-sheet"'));
    assert.equal(modalPreviewHtml.match(/data-testid="qr-print-card-\d+"/g)?.length, 45);

    console.log('4. Auditando createPortal, independência de filtro e regras CSS @page / @media print...');
    const mgmtSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/kiosk/KioskQrCodesManagementScreen.tsx'),
      'utf-8'
    );
    assert.ok(mgmtSource.includes("import { createPortal } from 'react-dom'"));
    assert.ok(mgmtSource.includes('createPortal('));
    assert.ok(mgmtSource.includes('document.body'));
    assert.ok(mgmtSource.includes('print:hidden'));
    assert.ok(
      /const activeUmbrellas = umbrellas\.filter\(\(u\) => u\.qrActive !== false\)/.test(mgmtSource),
      'Impressão em lote deve usar todos os guarda-sóis ativos, independente de searchTerm/statusFilter'
    );

    const indexCss = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf-8');
    assert.ok(indexCss.includes('@page'));
    assert.ok(indexCss.includes('size: A4 portrait'));
    assert.ok(indexCss.includes('margin: 10mm'));
    assert.ok(indexCss.includes('#root'));
    assert.ok(indexCss.includes('display: none !important'));
    assert.ok(indexCss.includes('position: static !important'));
    assert.equal(
      indexCss.includes('position: fixed !important'),
      false,
      'Não pode manter position: fixed !important na folha de impressão'
    );
    assert.ok(indexCss.includes('overflow: visible !important'));
    assert.ok(indexCss.includes('height: auto !important'));
    assert.ok(indexCss.includes('grid-template-columns: repeat(2, minmax(0, 1fr))'));
    assert.ok(indexCss.includes('break-after: page'));
    assert.ok(indexCss.includes('break-inside: avoid'));

    console.log('\n✅ Todos os testes de impressão em lote (45 QR Codes + paginação A4) passaram!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runBatchPrint45Tests().catch((err) => {
  console.error('❌ Falha nos testes de impressão em lote (45 QR Codes):', err);
  process.exit(1);
});
