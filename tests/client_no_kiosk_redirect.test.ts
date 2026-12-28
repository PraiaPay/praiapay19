/**
 * PRAIAPAY — Testes Automatizados:
 * Isolamento do App Cliente — Nenhuma Direção ao App Quiosque após Fechamento/Pagamento
 *
 * Valida:
 * 1. Confirmação de fechamento e pagamento exibidas dentro do próprio App Cliente.
 * 2. Nenhum botão, link ou alerta no modo cliente direciona ao App Quiosque.
 * 3. Cliente visualiza comprovante/resumo retornado pelo servidor (com e sem 10% de serviço).
 * 4. Operador continua recebendo alertas e acessando o fechamento no App Quiosque.
 * 5. Regra de fechamento aceito definitivo permanece preservada.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  INITIAL_KIOSKS,
  type ClosedComandaReceipt,
  type KioskProfile,
  type UmbrellaSession,
} from '../src/data/kiosksData.js';
import { MobileAccountSplitLimit } from '../src/components/MobileAccountSplitLimit.js';

async function run() {
  console.log('\n====================================================================');
  console.log('🛡️  TESTES — CLIENTE NÃO É DIRECIONADO AO APP QUIOSQUE');
  console.log('====================================================================\n');

  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf-8');

  // 1 & 2. Garantias estruturais no App.tsx para isolamento completo do modo 'cliente'
  assert.ok(
    appSource.includes("if (appMode === 'cliente') {\n          setGlobalAlert({") &&
      appSource.includes("title: 'Solicitação de Fechamento Enviada!'") &&
      appSource.includes("actionLabel: 'Ver Resumo na Comanda'"),
    'Ao solicitar fechamento no App Cliente, alerta deve ficar dentro do próprio App Cliente'
  );
  assert.ok(
    appSource.includes("actionTargetApp: 'quiosque'") &&
      appSource.includes("actionLabel: 'Ver no appPraiaPay_Quiosque'"),
    'Operador no App Quiosque/Split deve continuar recebendo o alerta de fechamento'
  );
  assert.ok(
    appSource.includes("appMode === 'cliente' &&") &&
      appSource.includes("(globalAlert.actionTargetApp === 'quiosque' ||"),
    'Renderizador de alertas deve bloquear qualquer notificação/ação do App Quiosque no modo cliente'
  );
  assert.ok(
    appSource.includes("if (appMode === 'cliente' && globalAlert.actionTargetApp === 'quiosque') {\n                        setGlobalAlert(null);\n                        return;\n                      }"),
    'Handler do botão de alerta deve impedir redirecionamento do cliente ao App Quiosque'
  );
  assert.ok(
    appSource.includes("if (globalAlert.actionTargetApp && appMode !== 'split' && appMode !== 'cliente')"),
    'Troca de modo de aplicativo nunca pode ocorrer a partir de alerta no modo cliente'
  );
  assert.ok(
    appSource.includes("actionLabel: 'Acompanhar Pedido'"),
    'Alertas de envio de pedido no App Cliente devem permanecer na aba Pedidos do Cliente'
  );
  console.log('  ✓ [1,2,4] Alertas e botões do modo cliente isolados do App Quiosque (operador preservado)');

  // 3 & 5. Renderização do comprovante do cliente (com e sem 10% de serviço)
  const buildReceipt = (tipIncluded: boolean): { umbrella: UmbrellaSession; receipt: ClosedComandaReceipt } => {
    const subtotal = 100;
    const tipAmount = tipIncluded ? 10 : 0;
    const totalAmount = subtotal + tipAmount;
    const umbrella: UmbrellaSession = {
      umbrellaNumber: 7,
      qrCodeHash: 'qr-receipt-7',
      status: 'Confirmado pelo Quiosque',
      customerName: 'Juliana Praia',
      customerPhone: '(21) 9****-7777',
      securityCode: '7741',
      registeredDeviceId: 'dev_client_7',
      locationEnabled: false,
      coordinates: '',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 400,
      checkInTime: '10:30',
      billClosing: {
        requestedAt: '12:00',
        subtotal,
        tipIncluded,
        tipAmount,
        totalAmount,
        peopleCount: 2,
        amountPerPerson: totalAmount / 2,
        paymentMethod: 'pix',
        status: 'cobrado_concluido',
        locked: true,
        lockedAt: '12:02',
        attendantName: 'Carlos Garçom',
        finalizedAt: '12:05',
      },
    };
    const receipt: ClosedComandaReceipt = {
      id: `rcpt_${tipIncluded ? 'with' : 'no'}_tip`,
      kioskId: 'kiosk_rcpt_test',
      umbrellaNumber: 7,
      customerName: 'Juliana Praia',
      subtotal,
      tipIncluded,
      tipAmount,
      totalAmount,
      peopleCount: 2,
      amountPerPerson: totalAmount / 2,
      paymentMethod: 'pix',
      paymentEntries: [{ modality: 'pix', amount: totalAmount }],
      posAmountReceived: totalAmount,
      posDifference: 0,
      closedByAttendantName: 'Carlos Garçom',
      finalizedAt: Date.now(),
      status: 'cobrado_concluido',
      successMessage: 'Pagamento efetuado com sucesso!',
      thankYouMessage: 'Obrigado pela preferência!',
      isReadOnly: true,
      createdAt: Date.now(),
      items: [
        {
          id: 'item_1',
          name: 'Camarão na Moranga',
          quantity: 1,
          unitPrice: 100,
          totalPrice: 100,
          status: 'Entregue no Guarda-Sol',
          orderedVia: 'Teclado',
          timestamp: '11:00',
        },
      ],
    };
    return { umbrella, receipt };
  };

  for (const tipIncluded of [true, false]) {
    const { umbrella, receipt } = buildReceipt(tipIncluded);
    const kiosk: KioskProfile = {
      ...INITIAL_KIOSKS[0],
      id: 'kiosk_rcpt_test',
      umbrellas: [umbrella],
      orders: [],
    };
    const html = renderToStaticMarkup(
      React.createElement(MobileAccountSplitLimit, {
        kiosk,
        activeUmbrella: umbrella,
        currentDeviceId: 'dev_client_7',
        closedReceipt: receipt,
        onUpdateUmbrella: () => {},
      })
    );

    assert.ok(html.includes('Pagamento efetuado com sucesso!'), 'Deve confirmar pagamento dentro do App Cliente');
    assert.ok(html.includes('Extrato Finalizado · Somente Leitura'), 'Extrato pós-pagamento deve ser somente leitura');
    assert.ok(html.includes('Camarão na Moranga'), 'Comprovante deve exibir os itens consumidos');
    assert.ok(
      html.includes(tipIncluded ? 'R$ 110,00' : 'R$ 100,00'),
      `Total pago deve refletir corretamente tipIncluded=${tipIncluded}`
    );
    assert.ok(
      html.includes(tipIncluded ? '+ R$ 10,00' : 'Não inclusa (R$ 0,00)'),
      `Taxa de serviço deve refletir tipIncluded=${tipIncluded}`
    );
    assert.equal(html.includes('appPraiaPay_Quiosque'), false, 'Comprovante do cliente não pode mencionar appPraiaPay_Quiosque');
    assert.equal(html.includes('Ver no Quiosque'), false, 'Comprovante do cliente não pode ter link para App Quiosque');
    assert.equal(html.includes('service-fee-quick-toggle'), false, 'Toggle dos 10% não pode existir após pagamento');
  }
  console.log('  ✓ [3,5] Comprovante e confirmação no App Cliente validados com e sem 10% (zero links ao Quiosque)');

  // 6. Confirma que a regra de fechamento aceito definitivo continua presente
  const splitSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/MobileAccountSplitLimit.tsx'), 'utf-8');
  assert.ok(splitSrc.includes('isBillClosingLockedStatus(closingRecord?.status)'));
  assert.ok(appSource.includes('isCurrentClosingLocked && updatedSession.billClosing?.status === \'solicitado\''));
  console.log('  ✓ [6] Regra de fechamento aceito definitivo preservada');

  console.log('\n🎉 TODOS OS TESTES DE ISOLAMENTO DO APP CLIENTE PASSARAM!\n');
}

run().catch((err) => {
  console.error('❌ Falha nos testes de isolamento do App Cliente:', err);
  process.exit(1);
});
