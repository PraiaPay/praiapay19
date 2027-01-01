/**
 * PRAIAPAY — Testes de Bloqueio de Fechamento com Pagamento Inferior na Maquininha
 *
 * Comprova que:
 * 1. A interface (`KioskConferenciaWizard.tsx`) exibe a mensagem obrigatória e bloqueia
 *    completamente o botão e a ação de finalizar quando `posDifference > 0`.
 * 2. Chamadas diretas ao backend (`POST /api/comandas/finalize` e `storage.finalizeBillClosing`)
 *    rejeitam qualquer pagamento inferior ao total devido, `posDifference > 0` ou ausência de
 *    confirmação quando há saldo a pagar.
 * 3. O guarda-sol NÃO é liberado e nenhum fechamento/recibo/auditoria de conclusão é gravado
 *    enquanto existir diferença pendente.
 * 4. Pagamentos iguais ou superiores ao total devido continuam concluindo normalmente,
 *    preservando cálculo de comissão (2% sobre produtos, 10% fora da base), recibos e histórico.
 * 5. Paridade completa entre SQLite e PostgreSQL (`PGlitePool`).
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
import { INITIAL_KIOSKS, type KioskProfile } from '../src/data/kiosksData.js';
import { POS_UNDERPAYMENT_ERROR_MESSAGE } from '../src/server/utils/financialMath.js';

const testDbFilename = `test_pos_underpayment_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

const EXPECTED_ERROR_MESSAGE = POS_UNDERPAYMENT_ERROR_MESSAGE;

/**
 * Harness minimalista e determinístico para exercitar hooks React (useState/useRef)
 * de um componente funcional em Node, permitindo simular eventos reais de onChange/onClick.
 */
function renderInteractiveComponent<P>(
  Component: React.FC<P>,
  initialProps: P
) {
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
    findInput(tree: any) {
      return findNodes(tree, (el) => el.type === 'input')[0];
    },
    extractText,
  };
}

function buildTestKioskForWizard(overrides?: Partial<KioskProfile>): KioskProfile {
  return {
    ...INITIAL_KIOSKS[0],
    id: 'kiosk-wizard-test',
    code: 'WIZ-01',
    name: 'Quiosque Teste Wizard',
    legalName: 'Quiosque Teste Wizard LTDA',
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
        umbrellaNumber: 5,
        qrCodeHash: 'qr-hash-5',
        status: 'Confirmado pelo Quiosque',
        customerName: 'Cliente Conferência',
        customerPhone: '(21) 9****-1111',
        securityCode: '',
        locationEnabled: false,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 500,
        checkInTime: '11:00',
        billClosing: {
          requestId: 'req_close_pos_wizard_5',
          origin: 'cliente',
          requestedByRole: 'cliente',
          closingType: 'consumo',
          requestedAt: '13:00',
          subtotal: 100.0,
          tipIncluded: true,
          tipAmount: 10.0,
          totalAmount: 110.0,
          peopleCount: 2,
          amountPerPerson: 55.0,
          paymentMethod: 'card_100',
          status: 'aceito_em_deslocamento',
        },
      },
    ],
    orders: [
      {
        id: 'ord-w-1',
        umbrellaNumber: 5,
        menuItemId: 'menu-1',
        name: 'Peixe Grelhado',
        unitPrice: 100.0,
        quantity: 1,
        notes: '',
        orderedBy: 'Guarda-Sol #5',
        orderedVia: 'Teclado',
        status: 'Entregue no Guarda-Sol',
        estimatedMinutes: 15,
        timestamp: '11:15',
      },
    ],
    ...overrides,
  };
}

async function runTests() {
  console.log('\n================================================================================');
  console.log('🧪 TESTES: BLOQUEIO DE FECHAMENTO COM PAGAMENTO INFERIOR NA MAQUININHA');
  console.log('================================================================================\n');

  const operationalDbPath = path.resolve(process.cwd(), '.data/praiapay_operations.sqlite');
  if (path.resolve(testDbPath) === operationalDbPath) {
    throw new Error('BLOQUEIO DE SEGURANÇA: Tentativa de rodar teste contra banco oficial.');
  }

  // =========================================================================
  // 1. TESTES DA INTERFACE (KioskConferenciaWizard.tsx)
  // =========================================================================
  console.log('1. Validando bloqueio completo na interface (KioskConferenciaWizard.tsx)...');
  const { KioskConferenciaWizard } = await import(
    '../src/components/kiosk/KioskConferenciaWizard.tsx'
  );

  // 1.1 Renderização inicial (sem modalidade nem valor pré-selecionados)
  const initialHtml = renderToStaticMarkup(
    React.createElement(KioskConferenciaWizard, {
      umbrellaNumber: 5,
      activeKiosk: buildTestKioskForWizard(),
      onCancel: () => {},
      onComplete: async () => {},
    })
  );
  assert.ok(
    !initialHtml.includes('Pagamento Conferido sem Divergência!'),
    'UI inicial não deve pré-preencher valor nem considerar pagamento conferido automaticamente'
  );
  assert.ok(
    initialHtml.includes(EXPECTED_ERROR_MESSAGE),
    'UI inicial sem lançamentos exibe bloqueio por saldo pendente'
  );

  // 1.2 Simulação interativa: adicionar valor inferior (R$ 100,00 vs R$ 110,00 devidos)
  const completeCalls: Array<{ umbrellaNumber: number; posDetails: any }> = [];
  const wizard = renderInteractiveComponent(KioskConferenciaWizard, {
    umbrellaNumber: 5,
    activeKiosk: buildTestKioskForWizard(),
    onCancel: () => {},
    onComplete: async (umb, posDetails) => {
      completeCalls.push({ umbrellaNumber: umb, posDetails });
    },
  });

  let tree = wizard.render();
  let input = wizard.findByTestId(tree, 'pos-amount-input');
  assert.ok(input, 'Campo de valor recebido na maquininha deve existir na Etapa 1');
  assert.equal(input.props.value, '', 'Valor inicial não deve vir pré-preenchido');
  assert.equal(wizard.findByTestId(tree, 'pos-modality-credito').props['aria-pressed'], false);
  assert.equal(wizard.findByTestId(tree, 'pos-modality-debito').props['aria-pressed'], false);
  assert.equal(wizard.findByTestId(tree, 'pos-modality-pix').props['aria-pressed'], false);

  // Usuário seleciona Pix e adiciona R$ 100,00 (inferior aos R$ 110,00 devidos)
  wizard.findByTestId(tree, 'pos-modality-pix').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-amount-input').props.onChange({ target: { value: '100,00' } });
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();

  const textUnderpaid = wizard.extractText(tree);
  assert.ok(
    textUnderpaid.includes(EXPECTED_ERROR_MESSAGE),
    'UI deve exibir exatamente a mensagem obrigatória quando pagamento for inferior'
  );
  assert.ok(
    textUnderpaid.includes('Diferença de R$ 10,00'),
    'UI deve informar a diferença pendente de R$ 10,00'
  );

  const continueBtnUnderpaid = wizard.findButtonByText(tree, 'Continuar');
  assert.ok(continueBtnUnderpaid, 'Botão Continuar deve existir na Etapa 1');
  assert.equal(
    continueBtnUnderpaid.props.disabled,
    true,
    'Botão Continuar deve ficar completamente desabilitado quando houver saldo pendente'
  );

  // Mesmo forçando onClick no botão Continuar, não pode avançar para Etapa 2
  continueBtnUnderpaid.props.onClick?.();
  tree = wizard.render();
  assert.ok(
    wizard.extractText(tree).includes('Etapa 1 de 3'),
    'Ação de avançar para Etapa 2 deve permanecer bloqueada enquanto houver diferença pendente'
  );

  // Usuário adiciona os R$ 10,00 restantes no Débito -> total exato R$ 110,00 e avança para Etapa 2
  wizard.findByTestId(tree, 'pos-modality-debito').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-amount-input').props.onChange({ target: { value: '10,00' } });
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();

  assert.equal(
    wizard.findButtonByText(tree, 'Continuar').props.disabled,
    false,
    'Ao regularizar soma exata para R$ 110,00, botão Continuar é habilitado'
  );
  wizard.findButtonByText(tree, 'Continuar').props.onClick();
  tree = wizard.render();
  assert.ok(
    wizard.extractText(tree).includes('Etapa 2 de 3'),
    'Deve avançar para Etapa 2 após regularização do valor'
  );

  // Edge case na Etapa 2: conta sofre acréscimo (novo pedido/total passa para R$ 150,00)
  // enquanto operador está na Etapa 2 com R$ 110,00 informados
  const updatedKioskMoreOrders = buildTestKioskForWizard();
  updatedKioskMoreOrders.umbrellas![0].billClosing!.subtotal = 140.0;
  updatedKioskMoreOrders.umbrellas![0].billClosing!.tipAmount = 10.0;
  updatedKioskMoreOrders.umbrellas![0].billClosing!.totalAmount = 150.0;
  wizard.setProps({
    umbrellaNumber: 5,
    activeKiosk: updatedKioskMoreOrders,
    onCancel: () => {},
    onComplete: async (umb, posDetails) => {
      completeCalls.push({ umbrellaNumber: umb, posDetails });
    },
  });
  tree = wizard.render();

  const finalizeBtnBlocked = wizard.findButtonByText(tree, 'Registrar e Finalizar');
  assert.ok(finalizeBtnBlocked, 'Botão Registrar e Finalizar deve existir na Etapa 2');
  assert.equal(
    finalizeBtnBlocked.props.disabled,
    true,
    'Botão Registrar e Finalizar deve ficar completamente bloqueado quando posDifference > 0'
  );
  assert.ok(
    wizard.extractText(tree).includes(EXPECTED_ERROR_MESSAGE),
    'Etapa 2 deve exibir a mensagem obrigatória caso exista diferença pendente'
  );

  // Força disparo direto do onClick de finalizar mesmo bloqueado -> NÃO pode chamar onComplete
  await finalizeBtnBlocked.props.onClick?.();
  tree = wizard.render();
  assert.equal(
    completeCalls.length,
    0,
    'onComplete NÃO pode ser acionado enquanto houver diferença pendente'
  );
  assert.ok(
    !wizard.extractText(tree).includes('Comanda Finalizada com Sucesso!'),
    'Wizard NÃO pode avançar para Etapa 3 enquanto houver diferença pendente'
  );

  // Volta para Etapa 1 e tenta informar valor SUPERIOR (mais R$ 50,00 no Crédito -> R$ 160,00 para R$ 150,00)
  wizard.findButtonByText(tree, 'Voltar').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-modality-credito').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-amount-input').props.onChange({ target: { value: '50,00' } });
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();
  assert.equal(
    wizard.findButtonByText(tree, 'Continuar').props.disabled,
    true,
    'Valor superior ao total devido (R$ 160,00 > R$ 150,00) também deve bloquear o botão Continuar'
  );

  // Edita o último lançamento de R$ 50,00 para R$ 40,00 -> soma exata R$ 150,00
  wizard.findByTestId(tree, 'pos-edit-entry-2').props.onClick();
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-amount-input').props.onChange({ target: { value: '40,00' } });
  tree = wizard.render();
  wizard.findByTestId(tree, 'pos-add-entry-btn').props.onClick();
  tree = wizard.render();
  assert.equal(
    wizard.findButtonByText(tree, 'Continuar').props.disabled,
    false,
    'Soma exata de R$ 150,00 após edição deve habilitar Continuar'
  );

  wizard.findButtonByText(tree, 'Continuar').props.onClick();
  tree = wizard.render();
  const finalizeBtnAllowed = wizard.findButtonByText(tree, 'Registrar e Finalizar');
  assert.equal(
    finalizeBtnAllowed.props.disabled,
    false,
    'Botão Registrar e Finalizar deve ficar habilitado quando soma corresponder exatamente ao total devido'
  );
  await finalizeBtnAllowed.props.onClick();
  tree = wizard.render();
  assert.equal(completeCalls.length, 1, 'onComplete deve ser chamado uma vez após regularização');
  assert.equal(completeCalls[0].posDetails.posAmountReceived, 150);
  assert.equal(completeCalls[0].posDetails.posReconciled, true);
  assert.equal(completeCalls[0].posDetails.paymentMethod, 'misto');
  assert.deepEqual(completeCalls[0].posDetails.paymentEntries, [
    { modality: 'pix', amount: 100 },
    { modality: 'debito', amount: 10 },
    { modality: 'credito', amount: 40 },
  ]);
  assert.ok(
    wizard.extractText(tree).includes('Comanda Finalizada com Sucesso!'),
    'Avança para Etapa 3 somente após confirmação do backend'
  );

  console.log('   ✅ Interface (Etapas 1 e 2, botões, modalidades e mensagens) validada com sucesso!\n');

  // =========================================================================
  // 2. TESTES DIRETOS NO BACKEND SQLITE + EXPRESS (POST /api/comandas/finalize)
  // =========================================================================
  console.log('2. Validando bloqueio direto no backend (HTTP + SqliteOperationsStorage)...');
  const express = (await import('express')).default;
  const { sqliteOperationsStorage } = await import(
    '../src/server/storage/SqliteOperationsStorage.js'
  );
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { sessionService } = await import('../src/server/sessionService.js');
  const { OperationsApiClient } = await import('../src/services/operationsApiClient.js');

  await sqliteOperationsStorage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const kioskId = `kiosk_pos_block_${Date.now()}`;
    await sqliteOperationsStorage.createKiosk({
      id: kioskId,
      code: `POS-${Math.floor(100 + Math.random() * 900)}`,
      name: 'Quiosque Teste POS Integral',
      legalName: 'Teste POS Integral LTDA',
      documentNumber: '98.765.432/0001-10',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-0001',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      openingHours: '08:00 - 18:00',
      commissionPercentage: 2.0,
      pixKey: 'pos@praiapay.com.br',
      managerPin: '1234',
    } as any);

    const opAccount = await sqliteOperationsStorage.createOperatorAccount({
      kioskId,
      username: `op_pos_${Date.now()}`,
      password: 'Operator#Strong2026!',
      role: 'proprietario',
      name: 'Proprietário POS',
    });
    const opToken = sessionService.createOperatorToken({
      kioskId,
      operatorId: opAccount.id,
      name: opAccount.name,
      role: 'proprietario',
      attendantId: opAccount.id,
      tokenVersion: opAccount.tokenVersion,
    });

    const menuItem = await sqliteOperationsStorage.addMenuItem(kioskId, {
      name: 'Moqueca Completa',
      category: 'Pratos',
      description: 'Serve 2 pessoas',
      price: 100.0,
      prepTimeMinutes: 20,
      inStock: true,
      stockQuantity: 20,
    });

    const phone = '21999990005';
    const phoneHash = crypto.createHash('sha256').update(phone).digest('hex');
    const phoneProof = serverVerificationService.generateServerToken(
      'cliente',
      '5',
      'phone',
      phoneHash,
      '(21) 9****-0005',
      Date.now()
    );

    await sqliteOperationsStorage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 5,
      customerName: 'Cliente Pagamento Parcial',
      customerPhone: phone,
      securityCode: '0005',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 500,
      customerPhoneProof: phoneProof,
      registeredDeviceId: 'dev-pos-5',
    });

    const { order } = await sqliteOperationsStorage.placeOrder({
      kioskId,
      umbrellaNumber: 5,
      menuItemId: menuItem.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: order.id,
      newStatus: 'Pronto para entrega',
    });
    await sqliteOperationsStorage.confirmOrderReceipt({
      kioskId,
      orderId: order.id,
      umbrellaNumber: 5,
      pin: order.deliveryPin || '0005',
    });

    await sqliteOperationsStorage.requestBillClosing({
      kioskId,
      umbrellaNumber: 5,
      peopleCount: 2,
      tipIncluded: true, // Subtotal 100 + 10% = 110,00
      paymentMethod: 'card_100',
    });
    await sqliteOperationsStorage.acceptBillClosing({
      kioskId,
      umbrellaNumber: 5,
      attendantId: opAccount.id,
      attendantName: opAccount.name,
    });

    // 2.1 Chamada HTTP direta com pagamento inferior (R$ 100,00 vs R$ 110,00)
    const underpaidRes = await fetch(`${baseUrl}/comandas/finalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 5,
        paymentEntries: [{ modality: 'credito', amount: 100.0 }],
        posAmountReceived: 100.0,
        posDifference: 10.0,
      }),
    });
    assert.equal(underpaidRes.status, 400, 'HTTP deve retornar 400 para pagamento inferior');
    const underpaidJson: any = await underpaidRes.json();
    assert.equal(underpaidJson.success, false);
    assert.equal(underpaidJson.errorMessage, EXPECTED_ERROR_MESSAGE);

    // 2.2 Chamada HTTP direta com 1 centavo a menos (R$ 109,99 vs R$ 110,00)
    const oneCentShortRes = await fetch(`${baseUrl}/comandas/finalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 5,
        paymentEntries: [{ modality: 'debito', amount: 109.99 }],
        posAmountReceived: 109.99,
      }),
    });
    assert.equal(oneCentShortRes.status, 400, 'HTTP deve rejeitar diferença de 1 centavo');
    const oneCentShortJson: any = await oneCentShortRes.json();
    assert.equal(oneCentShortJson.errorMessage, EXPECTED_ERROR_MESSAGE);

    // 2.3 Chamada HTTP direta tentando forçar posDifference > 0 mesmo com valor alto
    const forcedDiffRes = await fetch(`${baseUrl}/comandas/finalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 5,
        paymentEntries: [{ modality: 'pix', amount: 110.0 }],
        posAmountReceived: 110.0,
        posDifference: 5.0,
      }),
    });
    assert.equal(forcedDiffRes.status, 400, 'HTTP deve rejeitar quando posDifference > 0 for informado');
    const forcedDiffJson: any = await forcedDiffRes.json();
    assert.equal(forcedDiffJson.errorMessage, EXPECTED_ERROR_MESSAGE);

    // 2.4 Chamada HTTP omitindo paymentEntries/posAmountReceived quando há total devido (R$ 110,00)
    const missingPosRes = await fetch(`${baseUrl}/comandas/finalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 5,
      }),
    });
    assert.equal(missingPosRes.status, 400, 'HTTP deve rejeitar finalização sem confirmação das modalidades e valores');

    // 2.5 Chamada via OperationsApiClient com valor inferior
    const apiClient = new OperationsApiClient(baseUrl);
    apiClient.setOperatorToken(kioskId, opToken);
    const clientUnderpaidRes = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 5,
      paymentEntries: [{ modality: 'credito', amount: 90.0 }],
      posAmountReceived: 90.0,
      posDifference: 20.0,
    });
    assert.equal(clientUnderpaidRes.success, false);
    assert.equal(clientUnderpaidRes.statusCode, 400);
    assert.equal(clientUnderpaidRes.errorMessage, EXPECTED_ERROR_MESSAGE);

    // 2.6 Chamada direta ao método de storage com valor inferior
    await assert.rejects(
      () =>
        sqliteOperationsStorage.finalizeBillClosing({
          kioskId,
          umbrellaNumber: 5,
          paymentEntries: [{ modality: 'pix', amount: 50.0 }],
          posAmountReceived: 50.0,
          posDifference: 60.0,
        }),
      (err: any) => err?.message === EXPECTED_ERROR_MESSAGE
    );

    // 2.7 Verifica no banco que NADA foi concluído e o guarda-sol NÃO foi liberado
    const umbAfterRejected = await sqliteOperationsStorage.getUmbrella(kioskId, 5);
    assert.ok(umbAfterRejected, 'Guarda-sol #5 deve existir');
    assert.notEqual(
      umbAfterRejected.status,
      'Livre',
      'Guarda-sol NÃO pode ser liberado enquanto existir diferença pendente'
    );
    assert.equal(
      umbAfterRejected.billClosing?.status,
      'aceito_em_deslocamento',
      'Status do fechamento deve permanecer em andamento após rejeição'
    );

    const rawDb = (sqliteOperationsStorage as any).db;
    const closingsBefore = rawDb
      .prepare('SELECT COUNT(*) as c FROM daily_closings WHERE kiosk_id = ?')
      .get(kioskId) as { c: number };
    const receiptsBefore = rawDb
      .prepare('SELECT COUNT(*) as c FROM closed_comanda_receipts WHERE kiosk_id = ?')
      .get(kioskId) as { c: number };
    const activeOrdersBefore = await sqliteOperationsStorage.getOrders(kioskId);
    assert.equal(closingsBefore.c, 0, 'Nenhum daily_closing pode ser registrado enquanto houver diferença');
    assert.equal(receiptsBefore.c, 0, 'Nenhum recibo pode ser emitido enquanto houver diferença');
    assert.equal(activeOrdersBefore.length, 1, 'Pedidos permanecem ativos enquanto conta não for liquidada');

    // Tentativa de liberar manualmente via /comandas/release também deve ser bloqueada
    const releaseBlockedRes = await fetch(`${baseUrl}/comandas/release`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
      },
      body: JSON.stringify({ kioskId, umbrellaNumber: 5 }),
    });
    assert.equal(releaseBlockedRes.status, 400, 'Liberação manual também permanece bloqueada');
    assert.notEqual(
      (await sqliteOperationsStorage.getUmbrella(kioskId, 5))?.status,
      'Livre',
      'Guarda-sol permanece ocupado após tentativa de release'
    );

    // 2.8 Regularização na maquininha com valor EXATO (R$ 110,00) -> conclui e libera
    const exactPaidRes = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 5,
      paymentEntries: [{ modality: 'credito', amount: 110.0 }],
      posAmountReceived: 110.0,
      posDifference: 0,
    });
    assert.equal(exactPaidRes.success, true, `Pagamento integral deve concluir: ${exactPaidRes.errorMessage}`);
    assert.equal(
      exactPaidRes.data?.umbrella?.status,
      'Livre',
      'Guarda-sol deve ser liberado após pagamento integral confirmado'
    );

    const closingRow = rawDb
      .prepare(
        'SELECT day_sales_subtotal, day_tips_collected, commission_due, pos_amount_received, pos_difference FROM daily_closings WHERE kiosk_id = ?'
      )
      .get(kioskId) as any;
    assert.equal(Number(closingRow.day_sales_subtotal), 100.0);
    assert.equal(Number(closingRow.day_tips_collected), 10.0);
    assert.equal(Number(closingRow.commission_due), 2.0, 'Comissão 2% preservada sobre produtos (sem 10%)');
    assert.equal(Number(closingRow.pos_amount_received), 110.0);
    assert.equal(Number(closingRow.pos_difference), 0);

    const receiptRow = rawDb
      .prepare(
        'SELECT total_amount, pos_amount_received, pos_difference FROM closed_comanda_receipts WHERE kiosk_id = ?'
      )
      .get(kioskId) as any;
    assert.equal(Number(receiptRow.total_amount), 110.0);
    assert.equal(Number(receiptRow.pos_amount_received), 110.0);
    assert.equal(Number(receiptRow.pos_difference), 0);

    // 2.9 Guarda-sol #6 com pagamento SUPERIOR ao total devido (R$ 125,00 >= R$ 110,00)
    const phone6 = '21999990006';
    const phoneHash6 = crypto.createHash('sha256').update(phone6).digest('hex');
    const phoneProof6 = serverVerificationService.generateServerToken(
      'cliente',
      '6',
      'phone',
      phoneHash6,
      '(21) 9****-0006',
      Date.now()
    );
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId,
      umbrellaNumber: 6,
      customerName: 'Cliente Pagamento Superior',
      customerPhone: phone6,
      securityCode: '0006',
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 500,
      customerPhoneProof: phoneProof6,
      registeredDeviceId: 'dev-pos-6',
    });
    const placed6 = await sqliteOperationsStorage.placeOrder({
      kioskId,
      umbrellaNumber: 6,
      menuItemId: menuItem.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    await sqliteOperationsStorage.updateOrderStatus({
      kioskId,
      orderId: placed6.order.id,
      newStatus: 'Pronto para entrega',
    });
    await sqliteOperationsStorage.confirmOrderReceipt({
      kioskId,
      orderId: placed6.order.id,
      umbrellaNumber: 6,
      pin: placed6.order.deliveryPin!,
    });
    await sqliteOperationsStorage.requestBillClosing({
      kioskId,
      umbrellaNumber: 6,
      peopleCount: 1,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });

    const overpaidRes = await apiClient.finalizeBillClosing({
      kioskId,
      umbrellaNumber: 6,
      paymentEntries: [{ modality: 'credito', amount: 125.0 }],
      posAmountReceived: 125.0,
      posDifference: 0,
    });
    assert.equal(overpaidRes.success, false, 'Pagamento superior ao total devido deve ser rejeitado (soma exata obrigatória)');
    assert.equal(overpaidRes.statusCode, 400);
    assert.notEqual(
      (await sqliteOperationsStorage.getUmbrella(kioskId, 6))?.status,
      'Livre',
      'Guarda-sol #6 permanece ocupado quando valor informado supera o total da conta'
    );

    console.log('   ✅ Backend SQLite + HTTP POST /api/comandas/finalize validado com sucesso!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sqliteOperationsStorage.close();
  }

  // =========================================================================
  // 3. PARIDADE POSTGRESQL (PostgresOperationsStorage + createIsolatedTempPostgresPool)
  // =========================================================================
  console.log('3. Validando paridade no adaptador PostgreSQL (PGlitePool)...');
  const { PostgresOperationsStorage } = await import(
    '../src/server/storage/PostgresOperationsStorage.js'
  );
  const { runPendingMigrations } = await import('../src/db/migrator.js');
  const pgHandle = await createIsolatedTempPostgresPool();
  await runPendingMigrations(pgHandle.pool as any);
  const pgStorage = new PostgresOperationsStorage(pgHandle.pool as any);

  try {
    await pgStorage.assertSchemaReady();
    const pgKioskId = `kiosk_pg_pos_${Date.now()}`;
    await pgStorage.createKiosk({
      id: pgKioskId,
      code: 'PGPOS-01',
      name: 'Quiosque PG POS',
      legalName: 'Quiosque PG POS LTDA',
      documentNumber: '11.111.111/0001-11',
      beach: 'Leblon',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 97777-0001',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      commissionPercentage: 2.0,
      pixKey: 'pgpos@praiapay.com.br',
      managerPin: '1234',
    } as any);

    const pgItem = await pgStorage.addMenuItem(pgKioskId, {
      name: 'Camarão PG',
      category: 'Pratos',
      description: 'Porção',
      price: 80.0,
      prepTimeMinutes: 15,
      inStock: true,
      stockQuantity: 10,
    });

    await pgStorage.openComandaAtomic({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      customerName: 'Cliente PG',
      customerPhone: '21999993333',
      securityCode: '3333',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
      customerPhoneProof: { verified: true },
    });
    const pgPlaced3 = await pgStorage.placeOrder({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      menuItemId: pgItem.id,
      quantity: 1,
      orderedVia: 'Teclado',
    });
    await pgStorage.updateOrderStatus({
      kioskId: pgKioskId,
      orderId: pgPlaced3.order.id,
      newStatus: 'Pronto para entrega',
    });
    await pgStorage.confirmOrderReceipt({
      kioskId: pgKioskId,
      orderId: pgPlaced3.order.id,
      umbrellaNumber: 3,
      pin: pgPlaced3.order.deliveryPin!,
    });
    await pgStorage.requestBillClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      peopleCount: 2,
      tipIncluded: true, // Total = 88.00
      paymentMethod: 'card_100',
    });

    // Tentativa com pagamento inferior no PostgreSQL (R$ 80,00 vs R$ 88,00)
    await assert.rejects(
      () =>
        pgStorage.finalizeBillClosing({
          kioskId: pgKioskId,
          umbrellaNumber: 3,
          paymentEntries: [{ modality: 'debito', amount: 80.0 }],
          posAmountReceived: 80.0,
          posDifference: 8.0,
        }),
      (err: any) => err?.message === EXPECTED_ERROR_MESSAGE
    );

    const pgUmbBlocked = await pgStorage.getUmbrella(pgKioskId, 3);
    assert.notEqual(
      pgUmbBlocked?.status,
      'Livre',
      'Postgres: Guarda-sol não pode ser liberado com pagamento inferior'
    );
    const pgClosingsCountRes = await pgHandle.pool.query(
      'SELECT COUNT(*) as c FROM daily_closings WHERE kiosk_id = $1',
      [pgKioskId]
    );
    assert.equal(Number(pgClosingsCountRes.rows[0].c), 0, 'Postgres: Nenhum daily_closing gravado após rejeição');

    // Pagamento integral no PostgreSQL (R$ 88,00) -> conclui e libera
    const pgFinalized = await pgStorage.finalizeBillClosing({
      kioskId: pgKioskId,
      umbrellaNumber: 3,
      paymentEntries: [{ modality: 'pix', amount: 88.0 }],
      posAmountReceived: 88.0,
      posDifference: 0,
    });
    assert.equal(pgFinalized.umbrella.status, 'Livre', 'Postgres: Guarda-sol liberado após pagamento integral');

    const pgClosingAfter = await pgHandle.pool.query(
      'SELECT commission_due, pos_amount_received, pos_difference FROM daily_closings WHERE kiosk_id = $1',
      [pgKioskId]
    );
    assert.equal(Number(pgClosingAfter.rows[0].commission_due), 1.6);
    assert.equal(Number(pgClosingAfter.rows[0].pos_amount_received), 88.0);
    assert.equal(Number(pgClosingAfter.rows[0].pos_difference), 0);

    console.log('   ✅ Paridade PostgreSQL (PGlitePool) validada com sucesso!\n');
  } finally {
    await pgStorage.close();
    await pgHandle.cleanup();
  }

  console.log('================================================================================');
  console.log('✅ TODOS OS TESTES DE BLOQUEIO DE PAGAMENTO INFERIOR PASSARAM COM 100% DE SUCESSO!');
  console.log('================================================================================\n');
}

runTests()
  .catch((err) => {
    console.error('\n❌ FALHA NOS TESTES DE BLOQUEIO DE PAGAMENTO INFERIOR:', err);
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
