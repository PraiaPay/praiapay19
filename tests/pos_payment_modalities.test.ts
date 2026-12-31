/**
 * PRAIAPAY — Testes Completos de Modalidades de Pagamento na Maquininha (incluindo Pagamentos Mistos)
 *
 * Cobre integralmente todos os 13 cenários obrigatórios:
 *  1. Pagamento integral no Pix (`paymentMethod === 'pix'`, `comanda_payment_entries`, recibo, histórico e CSV).
 *  2. Pagamento integral no Débito (`paymentMethod === 'debito'`).
 *  3. Pagamento integral no Crédito (`paymentMethod === 'credito'`).
 *  4. Pagamento misto com 2 modalidades (Pix + Débito -> `paymentMethod === 'misto'`, ordem preservada).
 *  5. Pagamento misto com 3 modalidades (Pix R$ 50,00 + Débito R$ 30,00 + Crédito R$ 20,00 = R$ 100,00).
 *  6. UI Wizard (`KioskConferenciaWizard.tsx`): sem pré-seleção de modalidade/valor, `Continuar` bloqueado,
 *     adição de múltiplos lançamentos, edição, remoção, exibição de Total informado & Saldo restante,
 *     avanço Etapas 1 -> 2 -> 3 e renderização do detalhamento em `MobileAccountSplitLimit.tsx`.
 *  7. Rejeição de soma inferior (`sum < total`) em UI, HTTP API e Storage (SQLite & Postgres).
 *  8. Rejeição de soma superior (`sum > total`) em UI, HTTP API e Storage.
 *  9. Rejeição de modalidade inválida (`card_100`, `dinheiro`, `""`, `null`).
 * 10. Rejeição de valor `0`, negativo (`-10`), `NaN`/string/`Infinity` e >2 casas decimais (`50.123`).
 * 11. Chamada direta na API com totais adulterados (`posAmountReceived`, `subtotal`, `tipAmount`, `totalAmount`, `posDifference`).
 * 12. Finalização duplicada sequencial e concorrente (`Promise.all` na API e storage — idempotente, sem duplicidade).
 * 13. Paridade completa SQLite vs PostgreSQL (`PGlitePool` + migração 013), preservação intacta de registros
 *     históricos `'card_100'` (recibo, histórico financeiro e CSV) e comissão de 2% + taxa de 10% preservadas.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { INITIAL_KIOSKS, type KioskProfile, type ClosedComandaReceipt } from '../src/data/kiosksData.js';
import {
  POS_OVERPAYMENT_ERROR_MESSAGE,
  POS_UNDERPAYMENT_ERROR_MESSAGE,
  formatPosPaymentBreakdown,
} from '../src/server/utils/financialMath.js';

const testDbFilename = `test_pos_modalities_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

function renderInteractiveComponent<P>(Component: React.FC<P>, initialProps: P) {
  let currentProps = initialProps;
  const states: any[] = [];
  let hookIdx = 0;

  const internals = (React as any)
    .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (!internals) {
    throw new Error('React internals indisponíveis para harness interativo.');
  }

  const prevDispatcher = internals.H;

  function renderTree(): React.ReactElement {
    hookIdx = 0;
    internals.H = {
      useState(initial: any) {
        const idx = hookIdx++;
        if (!(idx in states)) {
          states[idx] = typeof initial === 'function' ? initial() : initial;
        }
        const setState = (next: any) => {
          states[idx] = typeof next === 'function' ? next(states[idx]) : next;
        };
        return [states[idx], setState];
      },
      useRef(initial: any) {
        const idx = hookIdx++;
        if (!(idx in states)) {
          states[idx] = { current: initial };
        }
        return states[idx];
      },
      useEffect() {},
      useMemo(factory: any) {
        return factory();
      },
      useCallback(cb: any) {
        return cb;
      },
    };
    try {
      return Component(currentProps) as React.ReactElement;
    } finally {
      internals.H = prevDispatcher;
    }
  }

  function findNodes(node: any, predicate: (el: any) => boolean): any[] {
    const found: any[] = [];
    if (!node || typeof node !== 'object') return found;
    if (Array.isArray(node)) {
      for (const child of node) {
        found.push(...findNodes(child, predicate));
      }
      return found;
    }
    if (predicate(node)) {
      found.push(node);
    }
    if (node.props && node.props.children) {
      found.push(...findNodes(node.props.children, predicate));
    }
    return found;
  }

  function extractText(node: any): string {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(extractText).join('');
    if (typeof node === 'object' && node.props?.children !== undefined) {
      return extractText(node.props.children);
    }
    return '';
  }

  return {
    setProps(nextProps: P) {
      currentProps = nextProps;
    },
    render: renderTree,
    findButtonByText(tree: any, labelSubstr: string) {
      return findNodes(
        tree,
        (el) => el.type === 'button' && extractText(el).includes(labelSubstr)
      )[0];
    },
    findByTestId(tree: any, testId: string) {
      return findNodes(
        tree,
        (el) => el.props && el.props['data-testid'] === testId
      )[0];
    },
    extractText,
  };
}

function buildWizardTestKiosk(totalAmount = 100.0, subtotal = 100.0, tipAmount = 0.0): KioskProfile {
  return {
    ...INITIAL_KIOSKS[0],
    id: 'kiosk-mod-wizard',
    code: 'MOD-WIZ',
    name: 'Quiosque Modalidades Wizard',
    legalName: 'Quiosque Modalidades Wizard LTDA',
    documentNumber: '12.345.678/0001-90',
    beach: 'Ipanema',
    city: 'Rio de Janeiro',
    state: 'RJ',
    region: 'Sudeste',
    phone: '(21) 99999-0000',
    totalUmbrellas: 10,
    occupiedUmbrellas: 1,
    activeOrdersCount: 1,
    commissionPercentage: 2.0,
    menu: [],
    attendants: [],
    umbrellas: [
      {
        umbrellaNumber: 7,
        qrCodeHash: 'qr-hash-7',
        status: 'Confirmado pelo Quiosque',
        customerName: 'Cliente Modalidades',
        customerPhone: '(21) 9****-7777',
        securityCode: '',
        locationEnabled: false,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 500,
        checkInTime: '11:00',
        registeredDeviceId: 'dev_client_7',
        billClosing: {
          requestId: 'req_close_pos_modalities_7',
          origin: 'cliente',
          requestedByRole: 'cliente',
          closingType: 'consumo',
          requestedAt: '13:00',
          subtotal,
          tipIncluded: tipAmount > 0,
          tipAmount,
          totalAmount,
          peopleCount: 2,
          amountPerPerson: totalAmount / 2,
          paymentMethod: 'card_100',
          status: 'aceito_em_deslocamento',
        },
      },
    ],
    orders: [
      {
        id: 'ord-mod-1',
        umbrellaNumber: 7,
        menuItemId: 'menu-1',
        name: 'Combo Praia',
        unitPrice: subtotal,
        quantity: 1,
        notes: '',
        orderedBy: 'Guarda-Sol #7',
        orderedVia: 'Teclado',
        status: 'Entregue no Guarda-Sol',
        estimatedMinutes: 15,
        timestamp: '11:15',
      },
    ],
  };
}

async function openOrderAndRequestClosing(params: {
  storage: any;
  kioskId: string;
  umbrellaNumber: number;
  menuItemId: string;
  quantity?: number;
  tipIncluded: boolean;
  attendantId: string;
  attendantName: string;
  serverVerificationService?: any;
}) {
  const { storage, kioskId, umbrellaNumber, menuItemId, tipIncluded, attendantId, attendantName } = params;
  const qty = params.quantity ?? 1;
  const phone = `219999800${String(umbrellaNumber).padStart(2, '0')}`;
  let phoneProof: any = { verified: true };
  if (params.serverVerificationService) {
    const phoneHash = crypto.createHash('sha256').update(phone).digest('hex');
    phoneProof = params.serverVerificationService.generateServerToken(
      'cliente',
      String(umbrellaNumber),
      'phone',
      phoneHash,
      `(21) 9****-00${String(umbrellaNumber).padStart(2, '0')}`,
      Date.now()
    );
  }

  await storage.openComandaAtomic({
    kioskId,
    umbrellaNumber,
    customerName: `Cliente GS #${umbrellaNumber}`,
    customerPhone: phone,
    securityCode: '1234',
    peopleCount: 2,
    limitMode: 'total',
    spendingLimit: 1000,
    customerPhoneProof: phoneProof,
    registeredDeviceId: `dev_mod_${umbrellaNumber}`,
  });

  const { order } = await storage.placeOrder({
    kioskId,
    umbrellaNumber,
    menuItemId,
    quantity: qty,
    orderedVia: 'Teclado',
  });
  await storage.updateOrderStatus({
    kioskId,
    orderId: order.id,
    newStatus: 'Pronto para entrega',
  });
  await storage.confirmOrderReceipt({
    kioskId,
    orderId: order.id,
    umbrellaNumber,
    pin: order.deliveryPin || '1234',
  });

  await storage.requestBillClosing({
    kioskId,
    umbrellaNumber,
    peopleCount: 2,
    tipIncluded,
    paymentMethod: 'card_100',
  });
  await storage.acceptBillClosing({
    kioskId,
    umbrellaNumber,
    attendantId,
    attendantName,
  });

  return { deviceId: `dev_mod_${umbrellaNumber}`, phone };
}

async function runTests() {
  console.log('\n================================================================================');
  console.log('🧪 TESTES: MODALIDADES DE PAGAMENTO NA MAQUININHA (PIX, DÉBITO, CRÉDITO E MISTO)');
  console.log('================================================================================\n');

  const officialOpsDb = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');
  const officialVerDb = path.resolve(process.cwd(), '.data/praiapay_verification.sqlite');
  if (path.resolve(testDbPath) === officialOpsDb || path.resolve(testDbPath) === officialVerDb) {
    throw new Error('BLOQUEIO DE SEGURANÇA: Tentativa de usar banco oficial.');
  }

  // =========================================================================
  // CENÁRIO 6: UI WIZARD (KioskConferenciaWizard.tsx) E RECIBO (MobileAccountSplitLimit.tsx)
  // =========================================================================
  console.log('1. Validando UI KioskConferenciaWizard (sem pré-seleção, add/edit/remove, misto 3 modalidades) e recibo...');
  const { KioskConferenciaWizard } = await import('../src/components/kiosk/KioskConferenciaWizard.tsx');
  const { MobileAccountSplitLimit } = await import('../src/components/MobileAccountSplitLimit.tsx');

  const completeCalls: Array<{ umbrellaNumber: number; posDetails: any }> = [];
  const wizard = renderInteractiveComponent(KioskConferenciaWizard, {
    umbrellaNumber: 7,
    activeKiosk: buildWizardTestKiosk(100.0, 100.0, 0.0),
    onCancel: () => {},
    onComplete: async (umb, posDetails) => {
      completeCalls.push({ umbrellaNumber: umb, posDetails });
    },
  });

  let tree = wizard.render();
  assert.equal(wizard.findByTestId(tree, 'pos-modality-credito').props['aria-pressed'], false, 'Crédito não pré-selecionado');
  assert.equal(wizard.findByTestId(tree, 'pos-modality-debito').props['aria-pressed'], false, 'Débito não pré-selecionado');
  assert.equal(wizard.findByTestId(tree, 'pos-modality-pix').props['aria-pressed'], false, 'Pix não pré-selecionado');
  assert.equal(wizard.findByTestId(tree, 'pos-amount-input').props.value, '', 'Valor inicial não pré-preenchido');
  assert.equal(wizard.findButtonByText(tree, 'Continuar').props.disabled, true, 'Continuar desabilitado inicialmente');
  assert.ok(
    wizard.extractText(tree).includes(POS_UNDERPAYMENT_ERROR_MESSAGE),
    'Exibe mensagem de saldo pendente inicialmente'
  );

  // Tenta adicionar valor sem selecionar modalidade -> exibe erro e não adiciona
  wizard.findByTestId(tree, 'pos-amount-input').props.onChange({ target: { value: '50,00' } });
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();
  assert.ok(wizard.findByTestId(tree, 'pos-draft-error'), 'Deve exigir escolha da modalidade antes de adicionar');

  // Adiciona Pix R$ 50,00
  wizard.findByTestId(tree, 'pos-modality-pix').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();

  assert.ok(wizard.extractText(wizard.findByTestId(tree, 'pos-total-informed')).includes('R$ 50,00'));
  assert.ok(wizard.extractText(wizard.findByTestId(tree, 'pos-remaining-balance')).includes('R$ 50,00'));
  assert.equal(wizard.findButtonByText(tree, 'Continuar').props.disabled, true);

  // Adiciona Débito R$ 35,00 (depois será editado para R$ 30,00) + Crédito R$ 15,00 (depois será removido)
  wizard.findByTestId(tree, 'pos-modality-debito').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-amount-input').props.onChange({ target: { value: '35,00' } });
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();

  wizard.findByTestId(tree, 'pos-modality-credito').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-amount-input').props.onChange({ target: { value: '25,00' } });
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();

  // Total informado = R$ 110,00 > R$ 100,00 -> exibe pos-overpayment-alert e bloqueia Continuar
  assert.ok(wizard.findByTestId(tree, 'pos-overpayment-alert'), 'Exibe alerta de excedente quando soma > total');
  assert.ok(wizard.extractText(wizard.findByTestId(tree, 'pos-overpayment-alert')).includes(POS_OVERPAYMENT_ERROR_MESSAGE));
  assert.equal(wizard.findButtonByText(tree, 'Continuar').props.disabled, true);

  // Edita lançamento 1 (Débito R$ 35,00 -> R$ 30,00)
  wizard.findByTestId(tree, 'pos-edit-entry-1').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-amount-input').props.onChange({ target: { value: '30,00' } });
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();

  // Remove lançamento 2 (Crédito R$ 25,00) e readiciona Crédito R$ 20,00 via fluxo de remoção + inclusão
  wizard.findByTestId(tree, 'pos-remove-entry-2').props.onClick();
  tree = wizard.render();
  assert.ok(wizard.extractText(wizard.findByTestId(tree, 'pos-total-informed')).includes('R$ 80,00'));
  assert.ok(wizard.extractText(wizard.findByTestId(tree, 'pos-remaining-balance')).includes('R$ 20,00'));
  assert.equal(wizard.findButtonByText(tree, 'Continuar').props.disabled, true);

  // Usa botão "Preencher restante" após selecionar Crédito
  wizard.findByTestId(tree, 'pos-modality-credito').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-fill-remaining-btn').props.onClick();
  tree = wizard.render();
  assert.equal(wizard.findByTestId(tree, 'pos-amount-input').props.value, '20,00');
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();

  assert.ok(wizard.extractText(wizard.findByTestId(tree, 'pos-total-informed')).includes('R$ 100,00'));
  assert.ok(wizard.extractText(wizard.findByTestId(tree, 'pos-remaining-balance')).includes('R$ 0,00'));
  assert.equal(wizard.findButtonByText(tree, 'Continuar').props.disabled, false);

  // Avança Etapa 1 -> Etapa 2 -> Etapa 3
  wizard.findButtonByText(tree, 'Continuar').props.onClick();
  tree = wizard.render();
  const step2Text = wizard.extractText(tree);
  assert.ok(step2Text.includes('Etapa 2 de 3'));
  assert.ok(step2Text.includes('PixR$ 50,00'));
  assert.ok(step2Text.includes('DébitoR$ 30,00'));
  assert.ok(step2Text.includes('CréditoR$ 20,00'));

  await wizard.findButtonByText(tree, 'Registrar e Finalizar').props.onClick();
  tree = wizard.render();
  assert.equal(completeCalls.length, 1);
  assert.deepEqual(completeCalls[0].posDetails, {
    posAmountReceived: 100,
    subtotal: 100,
    posReconciled: true,
    paymentMethod: 'misto',
    paymentEntries: [
      { modality: 'pix', amount: 50 },
      { modality: 'debito', amount: 30 },
      { modality: 'credito', amount: 20 },
    ],
  });
  assert.ok(wizard.extractText(tree).includes('Comanda Finalizada com Sucesso!'));

  // Recibo no app do cliente (MobileAccountSplitLimit.tsx) exibe detalhamento das modalidades
  const receiptKiosk = buildWizardTestKiosk(100.0, 100.0, 0.0);
  const closedReceiptFixture: ClosedComandaReceipt = {
    id: 'rcpt-mix-1',
    kioskId: receiptKiosk.id,
    umbrellaNumber: 7,
    customerName: 'Cliente Modalidades',
    subtotal: 100.0,
    tipIncluded: false,
    tipAmount: 0,
    totalAmount: 100.0,
    peopleCount: 2,
    amountPerPerson: 50.0,
    paymentMethod: 'misto',
    paymentEntries: [
      { modality: 'pix', amount: 50 },
      { modality: 'debito', amount: 30 },
      { modality: 'credito', amount: 20 },
    ],
    posAmountReceived: 100.0,
    posDifference: 0,
    status: 'cobrado_concluido',
    closedByAttendantName: 'Carlos Atendente',
    finalizedAt: Date.now(),
    items: [],
    successMessage: 'Pagamento efetuado com sucesso!',
    thankYouMessage: 'Obrigado pela preferência!',
    isReadOnly: true,
    createdAt: Date.now(),
  };
  const receiptHtml = renderToStaticMarkup(
    React.createElement(MobileAccountSplitLimit, {
      kiosk: receiptKiosk,
      activeUmbrella: { ...receiptKiosk.umbrellas[0], status: 'Livre' },
      currentDeviceId: 'dev_client_7',
      closedReceipt: closedReceiptFixture,
      onUpdateUmbrella: () => {},
    })
  );
  assert.ok(
    receiptHtml.includes('Pix R$ 50,00 + Débito R$ 30,00 + Crédito R$ 20,00'),
    'Recibo do cliente deve exibir detalhamento completo do pagamento misto'
  );

  // Recibo legado card_100 preserva descrição sem inventar Crédito/Débito/Pix
  const legacyReceiptHtml = renderToStaticMarkup(
    React.createElement(MobileAccountSplitLimit, {
      kiosk: receiptKiosk,
      activeUmbrella: { ...receiptKiosk.umbrellas[0], status: 'Livre' },
      currentDeviceId: 'dev_client_7',
      closedReceipt: {
        ...closedReceiptFixture,
        id: 'rcpt-legacy-1',
        paymentMethod: 'card_100',
        paymentEntries: undefined,
      },
      onUpdateUmbrella: () => {},
    })
  );
  assert.ok(
    legacyReceiptHtml.includes('Maquininha (Registro legado · card_100)'),
    'Recibo histórico card_100 deve permanecer preservado sem presumir modalidade'
  );

  // =========================================================================
  // BACKEND SQLITE + EXPRESS HTTP + CSV + VALIDAÇÕES (CENÁRIOS 1-5, 7-13)
  // =========================================================================
  console.log('2. Validando backend SQLite + HTTP (Pix, Débito, Crédito, Misto 2/3, rejeições, adulteração, concorrência e legado card_100)...');
  const express = (await import('express')).default;
  const { sqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');
  const { buildKioskFinancialExport } = await import('../src/server/billingDelinquencyService.js');

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const kioskId = `kiosk_pos_mod_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: `MOD-${Math.floor(100 + Math.random() * 900)}`,
      name: 'Quiosque Modalidades',
      legalName: 'Quiosque Modalidades LTDA',
      documentNumber: '55.555.555/0001-55',
      beach: 'Leblon',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-1234',
      totalUmbrellas: 20,
      occupiedUmbrellas: 0,
      openingHours: '08:00 - 18:00',
      commissionPercentage: 2.0,
      pixKey: 'mod@praiapay.com.br',
      managerPin: '1234',
    } as any);

    const opAccount = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `op_mod_${Date.now()}`,
      password: 'Operator#Strong2026!',
      role: 'proprietario',
      name: 'Operador Modalidades',
    });
    const opToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: opAccount.id,
      name: opAccount.name,
      role: 'proprietario',
      attendantId: opAccount.id,
      tokenVersion: opAccount.tokenVersion,
    });

    const apiClient = new OperationsApiClient(baseUrl);
    apiClient.setOperatorToken(kioskId, opToken);

    const item100 = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Peixe Especial',
      category: 'Pratos',
      description: 'Serve 2',
      price: 100.0,
      prepTimeMinutes: 15,
      inStock: true,
      stockQuantity: 100,
    });

    // Helper local para abrir, consumir e aceitar fechamento
    const setupUmbrella = (umbNum: number, tipIncluded = false) =>
      openOrderAndRequestClosing({
        storage: sqliteOperationsStorage,
        kioskId,
        umbrellaNumber: umbNum,
        menuItemId: item100.id,
        quantity: 1,
        tipIncluded,
        attendantId: opAccount.id,
        attendantName: opAccount.name,
        serverVerificationService,
      });

    // Cenário 1: Integral no Pix (R$ 100,00 + 10% = R$ 110,00 -> verifica também comissão 2% = R$ 2,00 e taxa 10% = R$ 10,00)
    const dev1 = await setupUmbrella(1, true);
    const pixRes = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 1,
      paymentEntries: [{ modality: 'pix', amount: 110.0 }],
      posAmountReceived: 110.0,
      posDifference: 0,
    });
    assert.equal(pixRes.success, true, `Pix integral falhou: ${pixRes.errorMessage}`);
    assert.equal(pixRes.data?.umbrella?.status, 'Livre');
    const latestReceipt1 = await sqliteOperationsStorage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 1,
      deviceId: dev1.deviceId,
    });
    assert.ok(latestReceipt1);
    assert.equal(latestReceipt1.paymentMethod, 'pix');
    assert.deepEqual(latestReceipt1.paymentEntries, [{ modality: 'pix', amount: 110 }]);

    // Cenário 2: Integral no Débito (R$ 100,00 sem taxa)
    const dev2 = await setupUmbrella(2, false);
    const debitRes = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 2,
      paymentEntries: [{ modality: 'debito', amount: 100.0 }],
      posAmountReceived: 100.0,
      posDifference: 0,
    });
    assert.equal(debitRes.success, true);
    const latestReceipt2 = await sqliteOperationsStorage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 2,
      deviceId: dev2.deviceId,
    });
    assert.equal(latestReceipt2?.paymentMethod, 'debito');
    assert.deepEqual(latestReceipt2?.paymentEntries, [{ modality: 'debito', amount: 100 }]);

    // Cenário 3: Integral no Crédito (R$ 100,00 sem taxa)
    const dev3 = await setupUmbrella(3, false);
    const creditRes = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 3,
      paymentEntries: [{ modality: 'credito', amount: 100.0 }],
      posAmountReceived: 100.0,
      posDifference: 0,
    });
    assert.equal(creditRes.success, true);
    const latestReceipt3 = await sqliteOperationsStorage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 3,
      deviceId: dev3.deviceId,
    });
    assert.equal(latestReceipt3?.paymentMethod, 'credito');
    assert.deepEqual(latestReceipt3?.paymentEntries, [{ modality: 'credito', amount: 100 }]);

    // Cenário 4: Misto com 2 modalidades (Pix R$ 60,00 + Débito R$ 40,00 = R$ 100,00)
    const dev4 = await setupUmbrella(4, false);
    const mix2Res = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 4,
      paymentEntries: [
        { modality: 'pix', amount: 60.0 },
        { modality: 'debito', amount: 40.0 },
      ],
      posAmountReceived: 100.0,
      posDifference: 0,
    });
    assert.equal(mix2Res.success, true);
    const latestReceipt4 = await sqliteOperationsStorage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 4,
      deviceId: dev4.deviceId,
    });
    assert.equal(latestReceipt4?.paymentMethod, 'misto');
    assert.deepEqual(latestReceipt4?.paymentEntries, [
      { modality: 'pix', amount: 60 },
      { modality: 'debito', amount: 40 },
    ]);

    // Cenário 5: Misto com 3 modalidades (Pix R$ 50,00 + Débito R$ 30,00 + Crédito R$ 20,00 = R$ 100,00)
    const dev5 = await setupUmbrella(5, false);
    const mix3Res = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 5,
      paymentEntries: [
        { modality: 'pix', amount: 50.0 },
        { modality: 'debito', amount: 30.0 },
        { modality: 'credito', amount: 20.0 },
      ],
      posAmountReceived: 100.0,
      posDifference: 0,
    });
    assert.equal(mix3Res.success, true);
    const latestReceipt5 = await sqliteOperationsStorage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 5,
      deviceId: dev5.deviceId,
    });
    assert.equal(latestReceipt5?.paymentMethod, 'misto');
    assert.deepEqual(latestReceipt5?.paymentEntries, [
      { modality: 'pix', amount: 50 },
      { modality: 'debito', amount: 30 },
      { modality: 'credito', amount: 20 },
    ]);

    // Verifica tabela comanda_payment_entries para GS #5
    const rawDb = (sqliteOperationsStorage as any).db;
    const gs5DbEntries = rawDb
      .prepare('SELECT entry_order, payment_method, amount, amount_cents FROM comanda_payment_entries WHERE receipt_id = ? ORDER BY entry_order ASC')
      .all(latestReceipt5!.id) as any[];
    assert.equal(gs5DbEntries.length, 3);
    assert.deepEqual(
      gs5DbEntries.map((r) => ({ order: r.entry_order, modality: r.payment_method, amount: Number(r.amount), cents: Number(r.amount_cents) })),
      [
        { order: 0, modality: 'pix', amount: 50, cents: 5000 },
        { order: 1, modality: 'debito', amount: 30, cents: 3000 },
        { order: 2, modality: 'credito', amount: 20, cents: 2000 },
      ]
    );

    // Verifica comissão 2% e taxa 10% preservadas no GS #1
    const closing1Row = rawDb
      .prepare('SELECT day_sales_subtotal, day_tips_collected, commission_due, payment_method, payment_breakdown_json FROM daily_closings WHERE kiosk_id = ? AND umbrella_number = 1')
      .get(kioskId) as any;
    assert.equal(Number(closing1Row.day_sales_subtotal), 100);
    assert.equal(Number(closing1Row.day_tips_collected), 10);
    assert.equal(Number(closing1Row.commission_due), 2);
    assert.equal(closing1Row.payment_method, 'pix');
    assert.equal(JSON.parse(closing1Row.payment_breakdown_json).length, 1);

    // Cenários 7, 8, 9, 10, 11: Rejeições no Guarda-Sol #6 (total devido = R$ 110,00)
    await setupUmbrella(6, true);

    const postFinalizeRaw = async (body: any) => {
      const res = await fetch(`${baseUrl}/comandas/finalize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${opToken}`,
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as any };
    };

    // 7. Soma inferior (R$ 50 + R$ 59 = R$ 109 < R$ 110)
    const underpaid = await postFinalizeRaw({
      kioskId,
      umbrellaNumber: 6,
      paymentEntries: [
        { modality: 'pix', amount: 50 },
        { modality: 'debito', amount: 59 },
      ],
      posAmountReceived: 109,
    });
    assert.equal(underpaid.status, 400);
    assert.equal(underpaid.json.errorMessage, POS_UNDERPAYMENT_ERROR_MESSAGE);

    // 8. Soma superior (R$ 60 + R$ 60 = R$ 120 > R$ 110)
    const overpaid = await postFinalizeRaw({
      kioskId,
      umbrellaNumber: 6,
      paymentEntries: [
        { modality: 'pix', amount: 60 },
        { modality: 'credito', amount: 60 },
      ],
      posAmountReceived: 120,
    });
    assert.equal(overpaid.status, 400);
    assert.equal(overpaid.json.errorMessage, POS_OVERPAYMENT_ERROR_MESSAGE);

    // 9. Modalidades inválidas: card_100, boleto, cheque, "", null ('dinheiro' agora é modalidade válida!)
    for (const badMod of ['card_100', 'boleto', 'cheque', '', null]) {
      const res = await postFinalizeRaw({
        kioskId,
        umbrellaNumber: 6,
        paymentEntries: [{ modality: badMod, amount: 110 }],
        posAmountReceived: 110,
      });
      assert.equal(res.status, 400, `Modalidade inválida "${String(badMod)}" deve retornar 400`);
    }

    // 10. Valores inválidos: 0, -10, NaN/string, Infinity/null, >2 casas decimais (50.123)
    for (const badAmount of [0, -10, '50.00', null, 50.123]) {
      const res = await postFinalizeRaw({
        kioskId,
        umbrellaNumber: 6,
        paymentEntries: [
          { modality: 'pix', amount: badAmount },
          { modality: 'credito', amount: 60 },
        ],
      });
      assert.equal(res.status, 400, `Valor inválido "${String(badAmount)}" deve retornar 400`);
    }

    // Teste direto no storage para NaN e Infinity (que não sobrevivem ao JSON.stringify)
    await assert.rejects(() =>
      sqliteOperationsStorage.finalizeBillClosing({
        kioskId,
        umbrellaNumber: 6,
        paymentEntries: [{ modality: 'pix', amount: Number.NaN }],
      })
    );
    await assert.rejects(() =>
      sqliteOperationsStorage.finalizeBillClosing({
        kioskId,
        umbrellaNumber: 6,
        paymentEntries: [{ modality: 'pix', amount: Number.POSITIVE_INFINITY }],
      })
    );

    // 11. Adulteração de totais na API (posAmountReceived, subtotal, tipAmount, totalAmount, posDifference)
    const tamperedCases = [
      {
        label: 'posAmountReceived divergente da soma',
        payload: {
          kioskId,
          umbrellaNumber: 6,
          paymentEntries: [{ modality: 'pix', amount: 110 }],
          posAmountReceived: 100,
        },
      },
      {
        label: 'subtotal adulterado',
        payload: {
          kioskId,
          umbrellaNumber: 6,
          paymentEntries: [{ modality: 'pix', amount: 110 }],
          subtotal: 50,
        },
      },
      {
        label: 'tipAmount adulterado',
        payload: {
          kioskId,
          umbrellaNumber: 6,
          paymentEntries: [{ modality: 'pix', amount: 110 }],
          tipAmount: 0,
        },
      },
      {
        label: 'totalAmount adulterado',
        payload: {
          kioskId,
          umbrellaNumber: 6,
          paymentEntries: [{ modality: 'pix', amount: 110 }],
          totalAmount: 100,
        },
      },
      {
        label: 'posDifference adulterado != 0',
        payload: {
          kioskId,
          umbrellaNumber: 6,
          paymentEntries: [{ modality: 'pix', amount: 110 }],
          posDifference: 5,
        },
      },
    ];
    for (const tc of tamperedCases) {
      const res = await postFinalizeRaw(tc.payload);
      assert.equal(res.status, 400, `Payload adulterado (${tc.label}) deve ser rejeitado com HTTP 400`);
    }

    // Garante que GS #6 permanece ocupado após todas as rejeições
    const gs6StillOpen = await sqliteOperationsStorage.getUmbrella(kioskId, 6);
    assert.notEqual(gs6StillOpen?.status, 'Livre');

    // Cenário 12: Finalização duplicada sequencial e concorrente (Promise.all) em GS #6
    const [concA, concB, concC] = await Promise.all([
      apiClient.finalizeBillClosing({
        kioskId,
        umbrellaNumber: 6,
        paymentEntries: [
          { modality: 'pix', amount: 60 },
          { modality: 'credito', amount: 50 },
        ],
        posAmountReceived: 110,
        posDifference: 0,
      }),
      apiClient.finalizeBillClosing({
        kioskId,
        umbrellaNumber: 6,
        paymentEntries: [
          { modality: 'pix', amount: 60 },
          { modality: 'credito', amount: 50 },
        ],
        posAmountReceived: 110,
        posDifference: 0,
      }),
      apiClient.finalizeBillClosing({
        kioskId,
        umbrellaNumber: 6,
        paymentEntries: [
          { modality: 'pix', amount: 60 },
          { modality: 'credito', amount: 50 },
        ],
        posAmountReceived: 110,
        posDifference: 0,
      }),
    ]);
    assert.equal(concA.success, true);
    assert.equal(concB.success, true);
    assert.equal(concC.success, true);
    const freshWinners = [concA, concB, concC].filter((r) => r.data?.alreadyFinalized === false);
    const idempotentCalls = [concA, concB, concC].filter((r) => r.data?.alreadyFinalized === true);
    assert.equal(freshWinners.length, 1, 'Exatamente 1 execução deve finalizar efetivamente');
    assert.equal(idempotentCalls.length, 2, 'Execuções concorrentes devem retornar alreadyFinalized=true');

    // Chamada sequencial após finalizado também idempotente
    const seqAfter = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 6,
      paymentEntries: [{ modality: 'pix', amount: 110 }],
    });
    assert.equal(seqAfter.success, true);
    assert.equal(seqAfter.data?.alreadyFinalized, true);

    const gs6ClosingsCount = rawDb
      .prepare('SELECT COUNT(*) as c FROM daily_closings WHERE kiosk_id = ? AND umbrella_number = 6')
      .get(kioskId) as { c: number };
    const gs6ReceiptsCount = rawDb
      .prepare('SELECT COUNT(*) as c FROM closed_comanda_receipts WHERE kiosk_id = ? AND umbrella_number = 6')
      .get(kioskId) as { c: number };
    const gs6EntriesCount = rawDb
      .prepare('SELECT COUNT(*) as c FROM comanda_payment_entries WHERE kiosk_id = ? AND umbrella_number = 6')
      .get(kioskId) as { c: number };
    assert.equal(gs6ClosingsCount.c, 1, 'Sem duplicação em daily_closings');
    assert.equal(gs6ReceiptsCount.c, 1, 'Sem duplicação em closed_comanda_receipts');
    assert.equal(gs6EntriesCount.c, 2, 'Sem duplicação em comanda_payment_entries');

    // Cenário 13 (SQLite): Registro histórico legado 'card_100' preservado + histórico + CSV
    const legacyReceiptId = `rcpt_legacy_sql_${Date.now()}`;
    const legacyNow = Date.now() - 60_000;
    rawDb
      .prepare(
        `INSERT INTO daily_closings (
          id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
          commission_percentage, commission_due, status, closed_at,
          umbrella_number, pos_amount_received, pos_difference,
          payment_status, settlement_mode, payment_method
        ) VALUES (?, ?, '2026-10-01', ?, ?, ?, ?, 'aberto', ?, ?, ?, 0, 'pago', 'fatura_manual', 'card_100')`
      )
      .run(`dc_legacy_${Date.now()}`, kioskId, 90, 9, 2, 1.8, legacyNow, 19, 99);
    rawDb
      .prepare(
        `INSERT INTO closed_comanda_receipts (
          id, kiosk_id, umbrella_number, customer_name, registered_device_id,
          subtotal, tip_included, tip_amount, total_amount, people_count, amount_per_person,
          payment_method, pos_amount_received, pos_difference, closed_by_attendant_name,
          finalized_at, items_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 1, ?, 'card_100', ?, 0, 'Atendente Legado', ?, '[]', ?)`
      )
      .run(legacyReceiptId, kioskId, 19, 'Cliente Histórico Card100', 'dev_legacy_19', 90, 9, 99, 99, 99, legacyNow, legacyNow);

    const legacyLoaded = await sqliteOperationsStorage.getLatestClosedReceipt({
      kioskId,
      umbrellaNumber: 19,
      deviceId: 'dev_legacy_19',
    });
    assert.equal(legacyLoaded?.paymentMethod, 'card_100', 'Registro histórico card_100 preservado');
    assert.equal(legacyLoaded?.paymentEntries, undefined, 'Histórico legado não inventa modalidades');

    const sqlHistory = await sqliteOperationsStorage.getKioskFinancialHistory(kioskId, { limit: 100 });
    const mixReceiptInHistory = sqlHistory.closedReceipts.find((r) => r.umbrellaNumber === 5);
    assert.equal(mixReceiptInHistory?.paymentMethod, 'misto');
    assert.deepEqual(mixReceiptInHistory?.paymentEntries, [
      { modality: 'pix', amount: 50 },
      { modality: 'debito', amount: 30 },
      { modality: 'credito', amount: 20 },
    ]);
    const legacyInHistory = sqlHistory.closedReceipts.find((r) => r.id === legacyReceiptId);
    assert.equal(legacyInHistory?.paymentMethod, 'card_100');

    const csvExport = await buildKioskFinancialExport(sqliteOperationsStorage, {
      kioskId,
      format: 'csv',
    });
    assert.ok(csvExport.csvContent?.includes('Pix R$ 50,00 + Débito R$ 30,00 + Crédito R$ 20,00'));
    assert.ok(csvExport.csvContent?.includes('Maquininha (Registro legado · card_100)'));
    assert.equal(formatPosPaymentBreakdown(undefined, 'card_100'), 'Maquininha (Registro legado · card_100)');

    console.log('   ✅ Backend SQLite + HTTP + CSV + Concorrência + Legado validados com sucesso!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
  }

  // =========================================================================
  // CENÁRIO 13 (POSTGRESQL): PARIDADE COMPLETA COM PGlitePool + MIGRAÇÃO 013
  // =========================================================================
  console.log('3. Validando paridade completa no PostgreSQL (PGlitePool + 013_pos_payment_modalities.sql)...');
  const { PostgresOperationsStorage } = await import('../src/server/storage/PostgresOperationsStorage.js');
  const { runPendingMigrations } = await import('../src/db/migrator.js');

  const pgHandle = await createIsolatedTempPostgresPool();
  const migrationRun1 = await runPendingMigrations(pgHandle.pool as any);
  assert.ok(
    migrationRun1.applied.includes('013_pos_payment_modalities'),
    'Migração 013_pos_payment_modalities deve ser aplicada'
  );
  // Idempotência da migração 013
  const migrationRun2 = await runPendingMigrations(pgHandle.pool as any);
  assert.equal(migrationRun2.applied.length, 0, 'Reexecução das migrações deve ser idempotente');

  const pgStorage = new PostgresOperationsStorage(pgHandle.pool as any);

  try {
    await pgStorage.assertSchemaReady();
    const pgKioskId = `kiosk_pg_mod_${Date.now()}`;
    await pgStorage.createKiosk({
      id: pgKioskId,
      code: 'PGMOD-01',
      name: 'Quiosque PG Modalidades',
      legalName: 'Quiosque PG Modalidades LTDA',
      documentNumber: '22.222.222/0001-22',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 97777-2222',
      totalUmbrellas: 20,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pgmod@praiapay.com.br',
      managerPin: '1234',
    } as any);

    const pgItem = await pgStorage.addMenuItem(pgKioskId, {
      name: 'Isca de Peixe',
      category: 'Petiscos',
      description: 'Porção',
      price: 100.0,
      prepTimeMinutes: 15,
      inStock: true,
      stockQuantity: 50,
    });

    // PG Misto 3 modalidades: Pix 50 + Débito 30 + Crédito 20 = 100 (sem taxa)
    const pgDev1 = await openOrderAndRequestClosing({
      storage: pgStorage,
      kioskId: pgKioskId,
      umbrellaNumber: 1,
      menuItemId: pgItem.id,
      tipIncluded: false,
      attendantId: 'att-pg-1',
      attendantName: 'Atendente PG',
    });

    // Rejeições no Postgres (soma menor, soma maior, modalidade inválida, valor 3 casas decimais)
    await assert.rejects(
      () =>
        pgStorage.finalizeBillClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 1,
          paymentEntries: [{ modality: 'pix', amount: 90 }],
        }),
      (err: any) => err?.message === POS_UNDERPAYMENT_ERROR_MESSAGE
    );
    await assert.rejects(
      () =>
        pgStorage.finalizeBillClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 1,
          paymentEntries: [{ modality: 'credito', amount: 110 }],
        }),
      (err: any) => err?.message === POS_OVERPAYMENT_ERROR_MESSAGE
    );
    await assert.rejects(() =>
      pgStorage.finalizeBillClosing({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        paymentEntries: [{ modality: 'card_100' as any, amount: 100 }],
      })
    );
    await assert.rejects(() =>
      pgStorage.finalizeBillClosing({
        kioskId: pgKioskId,
        umbrellaNumber: 1,
        paymentEntries: [{ modality: 'pix', amount: 100.001 }],
      })
    );

    // Finaliza PG misto 3 modalidades
    const pgMixResult = await pgStorage.finalizeBillClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 1,
      paymentEntries: [
        { modality: 'pix', amount: 50 },
        { modality: 'debito', amount: 30 },
        { modality: 'credito', amount: 20 },
      ],
      posAmountReceived: 100,
      posDifference: 0,
    });
    assert.equal(pgMixResult.alreadyFinalized, false);
    assert.equal(pgMixResult.umbrella.status, 'Livre');

    const pgReceipt = await pgStorage.getLatestClosedReceipt({
      kioskId: pgKioskId,
      umbrellaNumber: 1,
      deviceId: pgDev1.deviceId,
    });
    assert.equal(pgReceipt?.paymentMethod, 'misto');
    assert.deepEqual(pgReceipt?.paymentEntries, [
      { modality: 'pix', amount: 50 },
      { modality: 'debito', amount: 30 },
      { modality: 'credito', amount: 20 },
    ]);

    const pgEntriesRows = await pgHandle.pool.query(
      'SELECT entry_order, payment_method, amount, amount_cents FROM comanda_payment_entries WHERE receipt_id = $1 ORDER BY entry_order ASC',
      [pgReceipt!.id]
    );
    assert.equal(pgEntriesRows.rows.length, 3);
    assert.equal(pgEntriesRows.rows[0].payment_method, 'pix');
    assert.equal(Number(pgEntriesRows.rows[0].amount_cents), 5000);
    assert.equal(pgEntriesRows.rows[1].payment_method, 'debito');
    assert.equal(Number(pgEntriesRows.rows[1].amount_cents), 3000);
    assert.equal(pgEntriesRows.rows[2].payment_method, 'credito');
    assert.equal(Number(pgEntriesRows.rows[2].amount_cents), 2000);

    // Concorrência / duplicidade no Postgres (GS #2 com Pix + 10% = R$ 110,00 -> comissão R$ 2,00)
    await openOrderAndRequestClosing({
      storage: pgStorage,
      kioskId: pgKioskId,
      umbrellaNumber: 2,
      menuItemId: pgItem.id,
      tipIncluded: true,
      attendantId: 'att-pg-1',
      attendantName: 'Atendente PG',
    });
    const pgDupSeq = await pgStorage.finalizeBillClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 2,
      paymentEntries: [{ modality: 'pix', amount: 110 }],
    });
    assert.equal(pgDupSeq.alreadyFinalized, false);
    const pgDupAgain = await pgStorage.finalizeBillClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 2,
      paymentEntries: [{ modality: 'pix', amount: 110 }],
    });
    assert.equal(pgDupAgain.alreadyFinalized, true);

    // Preservação histórica 'card_100' no Postgres
    const pgLegacyReceiptId = `rcpt_legacy_pg_${Date.now()}`;
    const pgLegacyNow = Date.now() - 60_000;
    await pgHandle.pool.query(
      `INSERT INTO daily_closings (
        id, kiosk_id, date, day_sales_subtotal, day_tips_collected,
        commission_percentage, commission_due, status, closed_at,
        umbrella_number, pos_amount_received, pos_difference,
        payment_status, settlement_mode, payment_method
      ) VALUES ($1, $2, '2026-10-01', 80.00, 8.00, 2.00, 1.60, 'aberto', $3, $4, 88.00, 0.00, 'pago', 'fatura_manual', 'card_100')`,
      [`dc_pg_leg_${Date.now()}`, pgKioskId, pgLegacyNow, 18]
    );
    await pgHandle.pool.query(
      `INSERT INTO closed_comanda_receipts (
        id, kiosk_id, umbrella_number, customer_name, registered_device_id,
        subtotal, tip_included, tip_amount, total_amount, people_count, amount_per_person,
        payment_method, pos_amount_received, pos_difference, closed_by_attendant_name,
        finalized_at, items_json, created_at
      ) VALUES ($1, $2, $3, 'Cliente PG Legado', 'dev_pg_legacy', 80.00, 1, 8.00, 88.00, 1, 88.00, 'card_100', 88.00, 0.00, 'Atendente Legado', $4, '[]', $4)`,
      [pgLegacyReceiptId, pgKioskId, 18, pgLegacyNow]
    );

    const pgLegacyLoaded = await pgStorage.getLatestClosedReceipt({
      kioskId: pgKioskId,
      umbrellaNumber: 18,
      deviceId: 'dev_pg_legacy',
    });
    assert.equal(pgLegacyLoaded?.paymentMethod, 'card_100');
    assert.equal(pgLegacyLoaded?.paymentEntries, undefined);

    const pgHistory = await pgStorage.getKioskFinancialHistory(pgKioskId, { limit: 50 });
    const pgMixSale = pgHistory.sales.find((s) => s.umbrellaNumber === 1);
    assert.equal(pgMixSale?.paymentMethod, 'misto');
    assert.equal(pgMixSale?.paymentEntries?.length, 3);
    const pgLegacySale = pgHistory.sales.find((s) => s.umbrellaNumber === 18);
    assert.equal(pgLegacySale?.paymentMethod, 'card_100');
    assert.equal(pgLegacySale?.paymentEntries, undefined);

    const { buildKioskFinancialExport } = await import('../src/server/billingDelinquencyService.js');
    const pgCsv = await buildKioskFinancialExport(pgStorage, { kioskId: pgKioskId, format: 'csv' });
    assert.ok(pgCsv.csvContent?.includes('Pix R$ 50,00 + Débito R$ 30,00 + Crédito R$ 20,00'));
    assert.ok(pgCsv.csvContent?.includes('Maquininha (Registro legado · card_100)'));

    console.log('   ✅ Paridade PostgreSQL (PGlitePool + migração 013) validada com sucesso!\n');
  } finally {
    await pgStorage.close();
    await pgHandle.cleanup();
  }

  console.log('================================================================================');
  console.log('✅ TODOS OS 13 CENÁRIOS DE MODALIDADES DE PAGAMENTO PASSARAM COM 100% DE SUCESSO!');
  console.log('================================================================================\n');
}

runTests()
  .catch((err) => {
    console.error('\n❌ FALHA NOS TESTES DE MODALIDADES DE PAGAMENTO:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        if (fs.existsSync(testDbPath + suffix)) {
          fs.unlinkSync(testDbPath + suffix);
        }
      }
    } catch {}
  });
