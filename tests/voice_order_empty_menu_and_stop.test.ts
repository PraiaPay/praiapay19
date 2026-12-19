import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  EMPTY_MENU_VOICE_MESSAGE,
  MENU_LOAD_ERROR_VOICE_MESSAGE,
  getAvailableMenuItems,
  collectSpeechRecognitionTranscript,
  parseVoiceOrder,
} from '../src/utils/voiceOrderParser.js';
import { MobileDigitalMenuVoice } from '../src/components/MobileDigitalMenuVoice.js';
import type { KioskProfile, MenuItem, UmbrellaSession } from '../src/data/kiosksData.js';

const ACTIVE_ITEM: MenuItem = {
  id: 'item-coco',
  name: 'Água de Coco',
  category: 'Coco & Sucos',
  description: 'Coco gelado.',
  price: 12,
  prepTimeMinutes: 2,
  inStock: true,
  imageUrl: '',
  servingInfo: 'Unidade',
  voiceKeywords: ['coco', 'agua de coco'],
};

const OUT_OF_STOCK_ITEM: MenuItem = {
  ...ACTIVE_ITEM,
  id: 'item-esgotado',
  name: 'Ceviche',
  inStock: false,
};

function makeKiosk(menu: unknown): KioskProfile {
  return {
    id: 'kiosk_voice_test',
    name: 'Quiosque Teste Voz',
    code: 'QTV-01',
    beach: 'Copacabana',
    city: 'Rio de Janeiro',
    region: 'RJ',
    rating: 4.9,
    avgWaitMinutes: 10,
    totalUmbrellas: 10,
    occupiedUmbrellas: 1,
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
    menu,
    orders: [],
    attendants: [],
    umbrellas: [],
  } as unknown as KioskProfile;
}

const OPEN_UMBRELLA: UmbrellaSession = {
  umbrellaNumber: 5,
  qrCodeHash: 'qr-test-5',
  status: 'Confirmado pelo Quiosque',
  customerName: 'Ana',
  customerPhone: '21999990000',
  customerPhoneVerified: true,
  securityCode: '1234',
  registeredDeviceId: 'dev_titular',
  locationEnabled: false,
  coordinates: '',
  peopleCount: 2,
  limitMode: 'total',
  spendingLimit: 200,
  checkInTime: '11:00',
};

function renderMenuComponent(kiosk: KioskProfile): string {
  return renderToStaticMarkup(
    React.createElement(MobileDigitalMenuVoice, {
      kiosk,
      activeUmbrella: OPEN_UMBRELLA,
      currentDeviceId: 'dev_titular',
      onPlaceOrder: () => {},
      onAcceptOrder: () => {},
      onToggleMenuStock: () => {},
    })
  );
}

async function runTests() {
  console.log('\n======================================================');
  console.log('🧪 TESTES — VOZ: CARDÁPIO VAZIO E PARAR MICROFONE');
  console.log('======================================================\n');

  // 1. Mensagem amigável exata
  assert.equal(
    EMPTY_MENU_VOICE_MESSAGE,
    'Este quiosque ainda não possui produtos disponíveis para pedidos.',
    'Mensagem de cardápio vazio deve corresponder exatamente ao texto solicitado'
  );

  // 2. Validação segura de disponibilidade do cardápio
  {
    const emptyRes = getAvailableMenuItems([]);
    assert.equal(emptyRes.hasLoadError, false);
    assert.equal(emptyRes.safeMenu.length, 0);
    assert.equal(emptyRes.availableItems.length, 0);

    const outOfStockRes = getAvailableMenuItems([OUT_OF_STOCK_ITEM]);
    assert.equal(outOfStockRes.hasLoadError, false);
    assert.equal(outOfStockRes.safeMenu.length, 1);
    assert.equal(outOfStockRes.availableItems.length, 0);

    const mixedRes = getAvailableMenuItems([OUT_OF_STOCK_ITEM, ACTIVE_ITEM]);
    assert.equal(mixedRes.hasLoadError, false);
    assert.equal(mixedRes.safeMenu.length, 2);
    assert.equal(mixedRes.availableItems.length, 1);
    assert.equal(mixedRes.availableItems[0].id, 'item-coco');

    const undefinedRes = getAvailableMenuItems(undefined);
    assert.equal(undefinedRes.hasLoadError, true);
    assert.equal(undefinedRes.safeMenu.length, 0);
    assert.equal(undefinedRes.availableItems.length, 0);

    const nullRes = getAvailableMenuItems(null);
    assert.equal(nullRes.hasLoadError, true);
    assert.equal(nullRes.availableItems.length, 0);

    const malformedRes = getAvailableMenuItems([null, {}, { id: 'x' }, ACTIVE_ITEM]);
    assert.equal(malformedRes.hasLoadError, false);
    assert.equal(malformedRes.safeMenu.length, 1);
    assert.equal(malformedRes.availableItems.length, 1);
    console.log('  ✓ getAvailableMenuItems valida vazio, esgotado, indefinido e malformado');
  }

  // 3. Nenhum pedido criado quando cardápio está vazio
  {
    const parseEmpty = parseVoiceOrder('Quero duas águas de coco', []);
    assert.equal(parseEmpty.matchedItems.length, 0);
    assert.equal(parseEmpty.unrecognizedSegments.length, 0);
    console.log('  ✓ parseVoiceOrder não cria itens com cardápio vazio');
  }

  // 4. Renderização segura sem travar em cardápio vazio, esgotado ou com erro de carregamento
  {
    const emptyHtml = renderMenuComponent(makeKiosk([]));
    assert.ok(emptyHtml.includes('Cardápio em Preparação'));
    assert.ok(emptyHtml.includes('Nenhum produto disponível no momento'));
    assert.ok(emptyHtml.includes('data-testid="voice-mic-btn"'));

    const allOutHtml = renderMenuComponent(makeKiosk([OUT_OF_STOCK_ITEM]));
    assert.ok(allOutHtml.includes('Nenhum produto disponível no momento'));
    assert.ok(allOutHtml.includes('data-testid="voice-mic-btn"'));

    const errorHtml = renderMenuComponent(makeKiosk(undefined));
    assert.ok(errorHtml.includes('data-testid="menu-load-error-card"'));
    assert.ok(errorHtml.includes(MENU_LOAD_ERROR_VOICE_MESSAGE));
    assert.ok(errorHtml.includes('data-testid="voice-mic-btn"'));
    console.log('  ✓ MobileDigitalMenuVoice renderiza sem travar em cardápio vazio, esgotado ou com erro');
  }

  // 5. Agregação de transcrições finais e intermediárias ao parar manualmente
  {
    assert.equal(collectSpeechRecognitionTranscript(null), '');
    assert.equal(collectSpeechRecognitionTranscript(undefined), '');
    assert.equal(collectSpeechRecognitionTranscript([]), '');

    const interimOnly = [{ 0: { transcript: '  quero duas   águas ' }, isFinal: false }];
    assert.equal(collectSpeechRecognitionTranscript(interimOnly), 'quero duas águas');

    const finalAndInterim = [
      { 0: { transcript: 'dois sucos de laranja' }, isFinal: true },
      { 0: { transcript: 'sem açúcar e uma água de coco' }, isFinal: false },
    ];
    assert.equal(
      collectSpeechRecognitionTranscript(finalAndInterim),
      'dois sucos de laranja sem açúcar e uma água de coco'
    );

    const parsedFromPartial = parseVoiceOrder(
      collectSpeechRecognitionTranscript(finalAndInterim),
      [
        ACTIVE_ITEM,
        {
          ...ACTIVE_ITEM,
          id: 'item-suco',
          name: 'Suco de Laranja',
          voiceKeywords: ['suco', 'laranja'],
        },
      ]
    );
    assert.equal(parsedFromPartial.matchedItems.length, 2);
    console.log('  ✓ collectSpeechRecognitionTranscript preserva texto parcial e final para revisão');
  }

  // 6. Garantias estruturais de bloqueio de menu vazio, botão "Parar microfone", limpeza e ausência de duplicidade
  {
    const src = fs.readFileSync(
      path.resolve('src/components/MobileDigitalMenuVoice.tsx'),
      'utf-8'
    );

    // Verifica que o bloqueio de menu ocorre ANTES de acessar SpeechRecognition e iniciar captura
    const startIdx = src.indexOf('const handleStartVoice = () =>');
    assert.ok(startIdx >= 0, 'handleStartVoice deve existir');
    const startBody = src.slice(startIdx, src.indexOf('const handleUpdateReviewQty'));
    const emptyCheckIdx = startBody.indexOf('if (inStockItems.length === 0)');
    const loadErrCheckIdx = startBody.indexOf('if (menuHasLoadError)');
    const speechApiIdx = startBody.indexOf('new SpeechRecognition()');
    assert.ok(loadErrCheckIdx >= 0 && loadErrCheckIdx < speechApiIdx, 'Erro de cardápio deve bloquear antes de SpeechRecognition');
    assert.ok(emptyCheckIdx >= 0 && emptyCheckIdx < speechApiIdx, 'Cardápio vazio deve bloquear antes de SpeechRecognition');
    assert.ok(startBody.includes('EMPTY_MENU_VOICE_MESSAGE'), 'Deve exibir EMPTY_MENU_VOICE_MESSAGE');
    assert.ok(startBody.includes('if (isListeningRef.current)'), 'Deve impedir iniciar nova gravação duplicada');
    assert.ok(startBody.includes('recognition.continuous = true'), 'Deve manter captura contínua até parada manual ou término');
    assert.ok(startBody.includes('recognition.interimResults = true'), 'Deve capturar texto parcial enquanto o cliente fala');
    assert.ok(startBody.includes("errType === 'aborted'"), 'Erro aborted após parada manual não deve exibir erro indevido');

    // Verifica botão visível "Parar microfone" enquanto isListening === true
    assert.ok(src.includes('data-testid="stop-voice-btn"'), 'Deve exibir botão stop-voice-btn enquanto escuta');
    assert.ok(src.includes('<span>Parar microfone</span>'), 'Botão deve exibir texto exato "Parar microfone"');

    // Verifica proteção contra duplicidade, auto-restart e limpeza
    assert.ok(src.includes('processedSessionIdRef.current === sessionId'), 'Deve impedir processamento duplicado da mesma sessão');
    assert.ok(src.includes('userStoppedRef.current = true'), 'Deve sinalizar parada manual para impedir reinício automático');
    assert.ok(src.includes('detachAndClearRecognition(true)'), 'Deve abortar e limpar listeners no unmount/troca de quiosque/erro');

    // Garante que handleStartVoice nunca reinicia dentro de onend
    const onEndMatch = startBody.match(/recognition\.onend\s*=\s*\(\)\s*=>\s*\{([\s\S]*?)\};/);
    assert.ok(onEndMatch, 'recognition.onend deve estar definido');
    assert.equal(onEndMatch[1].includes('.start()'), false, 'onend jamais deve reiniciar o reconhecimento automaticamente');

    // Garante que applyRecognizedVoice também valida menu vazio
    const applyIdx = src.indexOf('const applyRecognizedVoice = (text: string) =>');
    const applyBody = src.slice(applyIdx, src.indexOf('const finalizeVoiceSession'));
    assert.ok(applyBody.includes('EMPTY_MENU_VOICE_MESSAGE'));
    assert.ok(applyBody.includes('MENU_LOAD_ERROR_VOICE_MESSAGE'));

    console.log('  ✓ Contratos de ciclo de vida, bloqueio pré-captura, botão Parar microfone e limpeza validados');
  }

  console.log('\n======================================================');
  console.log('SUCESSO: TODOS OS TESTES DE VOZ PASSARAM!');
  console.log('======================================================\n');
}

runTests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE VOZ:', err);
  process.exit(1);
});
