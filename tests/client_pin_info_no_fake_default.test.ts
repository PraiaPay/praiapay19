import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MobileUmbrellaCheckIn } from '../src/components/MobileUmbrellaCheckIn.js';
import type { KioskProfile, UmbrellaSession } from '../src/data/kiosksData.js';

const EXPECTED_PIN_MESSAGE =
  'Seu PIN de acesso é gerado aleatoriamente pelo sistema. Ele não corresponde aos quatro últimos números do seu celular. Utilize o PIN que foi gerado e informado pelo PraiaPay.';

function makeKiosk(umbrella?: UmbrellaSession): KioskProfile {
  return {
    id: 'kiosk_pin_info_test',
    name: 'Quiosque Praia Teste',
    code: 'QPT-01',
    beach: 'Ipanema',
    city: 'Rio de Janeiro',
    region: 'RJ',
    rating: 4.8,
    avgWaitMinutes: 10,
    totalUmbrellas: 20,
    occupiedUmbrellas: umbrella && umbrella.status !== 'Livre' ? 1 : 0,
    activeOrdersCount: 0,
    commissionPercentage: 2,
    monthlyRevenue: 0,
    dailyClosing: {
      date: '15/12/2026',
      salesCount: 0,
      daySalesSubtotal: 0,
      dayTipsCollected: 0,
      commissionPercentage: 2,
      commissionDue: 0,
      status: 'aberto',
      isAccessBlockedNextDay: false,
    },
    menu: [],
    orders: [],
    attendants: [],
    umbrellas: umbrella ? [umbrella] : [],
  } as unknown as KioskProfile;
}

function makeUmbrella(phone: string, securityCode = '', status: UmbrellaSession['status'] = 'Livre'): UmbrellaSession {
  return {
    umbrellaNumber: 7,
    qrCodeHash: 'qr-pin-test-7',
    status,
    customerName: 'Carlos Teste',
    customerPhone: phone,
    securityCode,
    registeredDeviceId: 'dev_titular_test',
    locationEnabled: false,
    coordinates: '',
    peopleCount: 2,
    limitMode: 'total',
    spendingLimit: 200,
    checkInTime: '11:30',
  };
}

function renderCheckIn(umbrella: UmbrellaSession): string {
  return renderToStaticMarkup(
    React.createElement(MobileUmbrellaCheckIn, {
      kiosk: makeKiosk(umbrella),
      activeUmbrella: umbrella,
      currentDeviceId: 'dev_titular_test',
      onUpdateUmbrella: () => {},
      onConfirmByKiosk: () => {},
      onNavigateToMenu: () => {},
    })
  );
}

async function runTests() {
  console.log('\n======================================================');
  console.log('🧪 TESTES — ORIENTAÇÃO E AUSÊNCIA DE PIN FICTÍCIO (4321)');
  console.log('======================================================\n');

  const checkInSrc = fs.readFileSync(
    path.resolve('src/components/MobileUmbrellaCheckIn.tsx'),
    'utf-8'
  );
  const menuVoiceSrc = fs.readFileSync(
    path.resolve('src/components/MobileDigitalMenuVoice.tsx'),
    'utf-8'
  );

  // 1. Garante remoção de derivedSecurityCode, '4321' e textos antigos de dígitos do celular
  assert.equal(checkInSrc.includes('derivedSecurityCode'), false, 'derivedSecurityCode deve ter sido removido');
  assert.equal(checkInSrc.includes('4321'), false, 'PIN fictício 4321 não deve existir em MobileUmbrellaCheckIn.tsx');
  assert.equal(
    checkInSrc.includes('phoneDigits.slice(-4)'),
    false,
    'Não deve derivar PIN a partir dos 4 últimos dígitos do celular'
  );
  assert.equal(
    checkInSrc.includes('4 últimos dígitos do seu celular'),
    false,
    'Texto antigo "4 últimos dígitos do seu celular" deve ter sido removido'
  );
  assert.equal(
    checkInSrc.includes('4 dígitos finais do celular'),
    false,
    'Termos de uso não devem mais afirmar que o PIN são os 4 dígitos finais do celular'
  );
  assert.equal(
    menuVoiceSrc.includes('final do celular'),
    false,
    'MobileDigitalMenuVoice não deve mais rotular securityCode como final do celular'
  );
  console.log('  ✓ Nenhum PIN fictício 4321 ou derivação do telefone permanece nas telas do cliente');

  // 2. Garante que o check-in não envia securityCode derivado do telefone
  const payloadStart = checkInSrc.indexOf('const checkInPayload = {');
  assert.ok(payloadStart >= 0, 'checkInPayload deve existir');
  const payloadEnd = checkInSrc.indexOf('};', payloadStart);
  const payloadBlock = checkInSrc.slice(payloadStart, payloadEnd);
  assert.equal(
    payloadBlock.includes('securityCode'),
    false,
    'checkInPayload não deve enviar securityCode fictício/derivado do telefone; backend gera aleatório via crypto.randomInt'
  );
  const confirmedStart = checkInSrc.indexOf('const confirmedUmbrella: UmbrellaSession = {');
  assert.ok(confirmedStart >= 0, 'confirmedUmbrella deve existir em MobileUmbrellaCheckIn.tsx');
  const confirmedBlock = checkInSrc.slice(confirmedStart, checkInSrc.indexOf('};', confirmedStart));
  const confirmedSecurityCodeMatch = confirmedBlock.match(
    /securityCode:\s*([\s\S]*?),\s*registeredDeviceId:/
  );
  assert.ok(
    confirmedSecurityCodeMatch,
    'Atribuição de securityCode no estado confirmado deve existir em MobileUmbrellaCheckIn.tsx'
  );
  const confirmedSecurityCodeExpr = confirmedSecurityCodeMatch[1].replace(/\s+/g, ' ').trim();
  assert.equal(
    confirmedSecurityCodeExpr,
    "confirmedData.securityCode || (wasResumed && isOwnedByCurrentDevice ? targetUmbrella.securityCode : '') || ''",
    'Estado confirmado deve usar apenas securityCode do backend (ou manter o existente exclusivamente em retomada do titular) e fallback vazio'
  );
  assert.equal(
    confirmedSecurityCodeExpr.includes('4321') ||
      confirmedSecurityCodeExpr.includes('Phone') ||
      confirmedSecurityCodeExpr.includes('slice'),
    false,
    'Estado confirmado não deve usar PIN fictício nem derivar do telefone'
  );
  console.log('  ✓ Payload de check-in delega geração aleatória do PIN ao backend sem fallback local');

  // 3. Garante que a mensagem exata está presente na tela de cadastro e na comanda ativa
  assert.ok(
    checkInSrc.includes('data-testid="checkin-pin-info"'),
    'Card informativo de PIN deve existir no formulário de cadastro'
  );
  assert.ok(
    checkInSrc.includes('data-testid="active-comanda-pin-info"'),
    'Card informativo de PIN deve existir na visualização de comanda ativa'
  );
  const occurrences = checkInSrc.split(EXPECTED_PIN_MESSAGE).length - 1;
  assert.ok(
    occurrences >= 2,
    `Mensagem exata deve aparecer no cadastro e na comanda ativa (encontradas: ${occurrences})`
  );
  console.log('  ✓ Orientação exata presente na tela de cadastro, comanda ativa e termos de uso');

  // 4. Testa renderização com diferentes números de celular (vazio e preenchidos)
  const testPhones = ['', '(21) 98765-4321', '(11) 91234-5678', '(85) 99999-0011'];
  for (const phone of testPhones) {
    const html = renderCheckIn(makeUmbrella(phone, '', 'Livre'));
    assert.equal(
      html.includes('>4321<'),
      false,
      `Não deve exibir PIN fictício 4321 para telefone "${phone}"`
    );
    const digits = phone.replace(/\D/g, '');
    if (digits.length >= 4) {
      const last4 = digits.slice(-4);
      assert.equal(
        html.includes(`>${last4}<`),
        false,
        `Não deve exibir os últimos 4 dígitos (${last4}) como PIN para telefone "${phone}"`
      );
    }
  }
  console.log('  ✓ Renderização segura com diferentes números de celular sem exibir PIN fictício ou sufixo do telefone');

  // 5. Confirma que o backend continua gerando PIN aleatório via crypto.randomInt
  const opsRoutesSrc = fs.readFileSync(path.resolve('src/server/operationsRoutes.ts'), 'utf-8');
  assert.ok(
    opsRoutesSrc.includes('crypto.randomInt(1000, 10000).toString()'),
    'Backend deve continuar gerando PIN de comanda aleatoriamente via crypto.randomInt'
  );
  const pgStorageSrc = fs.readFileSync(path.resolve('src/server/storage/PostgresOperationsStorage.ts'), 'utf-8');
  assert.ok(
    pgStorageSrc.includes('crypto.randomInt(0, 10000)'),
    'PostgresOperationsStorage deve continuar gerando PIN de pedido aleatoriamente via crypto.randomInt'
  );
  console.log('  ✓ Geração aleatória no backend preservada sem alterações');

  console.log('\n======================================================');
  console.log('SUCESSO: TODOS OS TESTES DE ORIENTAÇÃO DO PIN PASSARAM!');
  console.log('======================================================\n');
}

runTests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE PIN:', err);
  process.exit(1);
});
