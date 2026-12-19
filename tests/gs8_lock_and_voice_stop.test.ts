/**
 * PRAIAPAY — Testes de Regressão:
 * 1. Bloqueio de saída da sessão / tela inicial ao clicar no selo "GS #8"
 * 2. Bloqueio de troca de guarda-sol e não reexibição dos Termos de Uso durante sessão ativa
 * 3. Botão "Parar microfone", preservação de fala parcial/final para revisão, sem reinício automático,
 *    sem duplicidade de itens/pedidos e proteção de quiosque sem produtos disponíveis.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const testDbFilename = `test_gs8_voice_${Date.now()}_${Math.floor(Math.random() * 10000)}.sqlite`;
const testDbPath = path.resolve(process.cwd(), '.data', testDbFilename);
process.env.OPERATIONS_DB_PATH = testDbPath;

async function runTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTES — TRAVA GS #8 DA SESSÃO ATIVA & PARAR MICROFONE NOS PEDIDOS POR VOZ');
  console.log('========================================================================\n');

  const express = (await import('express')).default;
  const { SqliteOperationsStorage } = await import('../src/server/storage/SqliteOperationsStorage.js');
  const { operationsRouter } = await import('../src/server/operationsRoutes.js');
  const { serverVerificationService } = await import('../src/server/serverVerificationService.js');
  const { qrCodeSecurityService } = await import('../src/server/qrCodeSecurityService.js');
  const { AppPraiaPayCliente } = await import('../src/apps/AppPraiaPayCliente.js');
  const { MobileUmbrellaCheckIn } = await import('../src/components/MobileUmbrellaCheckIn.js');
  const { MobileDigitalMenuVoice } = await import('../src/components/MobileDigitalMenuVoice.js');
  const {
    EMPTY_MENU_VOICE_MESSAGE,
    MENU_LOAD_ERROR_VOICE_MESSAGE,
    collectSpeechRecognitionTranscript,
    getAvailableMenuItems,
    parseVoiceOrder,
  } = await import('../src/utils/voiceOrderParser.js');

  const storage = new SqliteOperationsStorage(testDbPath);
  await storage.assertSchemaReady();

  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Cria quiosque real com 10 guarda-sóis e cardápio com itens disponíveis
    const kioskId = `kiosk_gs8_${Date.now()}`;
    await storage.createKiosk({
      id: kioskId,
      code: 'GS8-TEST',
      name: 'Quiosque Praia Azul',
      legalName: 'Quiosque Praia Azul LTDA',
      documentNumber: '22.333.444/0001-55',
      beach: 'Ipanema',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '(21) 98888-1010',
      totalUmbrellas: 10,
      managerPin: '7788',
      umbrellas: Array.from({ length: 10 }, (_, idx) => ({
        umbrellaNumber: idx + 1,
        qrCodeHash: `QR-${kioskId}-${idx + 1}`,
        status: 'Livre' as const,
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 1,
        limitMode: 'total' as const,
        spendingLimit: 0,
        checkInTime: '',
      })),
    } as any);

    const cocoItem = await storage.addMenuItem(kioskId, {
      name: 'Água de Coco',
      category: 'Bebidas',
      description: 'Coco verde gelado',
      price: 12.0,
      inStock: true,
      stockQuantity: 20,
      prepTimeMinutes: 3,
      voiceKeywords: ['coco', 'agua de coco'],
    });

    const batataItem = await storage.addMenuItem(kioskId, {
      name: 'Batata Frita',
      category: 'Porções',
      description: 'Batata crocante',
      price: 38.0,
      inStock: true,
      stockQuantity: 15,
      prepTimeMinutes: 12,
      voiceKeywords: ['batata', 'batata frita'],
    });

    assert.ok(cocoItem.id && batataItem.id);

    const umbrellas = await storage.getUmbrellas(kioskId);
    const umb8 = umbrellas.find((u) => u.umbrellaNumber === 8)!;
    const umb3 = umbrellas.find((u) => u.umbrellaNumber === 3)!;
    assert.ok(umb8?.umbrellaId && umb3?.umbrellaId);

    const qrToken8 = qrCodeSecurityService.signUmbrellaToken({
      kioskId,
      umbrellaId: umb8.umbrellaId!,
      umbrellaNumber: 8,
      qrVersion: umb8.qrVersion || 1,
    });
    const qrToken3 = qrCodeSecurityService.signUmbrellaToken({
      kioskId,
      umbrellaId: umb3.umbrellaId!,
      umbrellaNumber: 3,
      qrVersion: umb3.qrVersion || 1,
    });

    const phone = '(21) 99988-7766';
    const cleanPhone = phone.replace(/\D/g, '');
    const phoneHash = crypto.createHash('sha256').update(cleanPhone).digest('hex');
    const phoneProof8 = serverVerificationService.generateServerToken(
      'cliente',
      '8',
      'phone',
      phoneHash,
      '(21) 9****-7766',
      Date.now()
    );

    const checkinRes = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 8,
        qrToken: qrToken8,
        customerName: 'Lucas Andrade',
        customerPhone: phone,
        customerPhoneProof: phoneProof8,
        registeredDeviceId: 'dev_iphone_lucas_gs8',
      }),
    });
    const checkinData = await checkinRes.json();
    assert.equal(checkinRes.status, 200);
    assert.equal(checkinData.success, true);

    const kioskProfile = (await storage.getKiosk(kioskId))!;
    const activeUmbrella8 = {
      ...checkinData.umbrella,
      securityCode: '7531',
    };

    // =========================================================================
    // TESTE 1 & 3: Clicar em "GS #8" não volta à tela inicial nem pede termos
    // =========================================================================
    console.log('1. Validando selo "GS #8" não navegável e permanência na sessão ativa...');
    const clientActiveHtml = renderToStaticMarkup(
      React.createElement(AppPraiaPayCliente, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: activeUmbrella8,
        currentDeviceId: 'dev_iphone_lucas_gs8',
        isRegistrationConfirmedByBackend: true,
        validatedQrLock: {
          token: qrToken8,
          kioskId,
          kioskName: kioskProfile.name,
          umbrellaId: umb8.umbrellaId!,
          umbrellaNumber: 8,
          qrVersion: umb8.qrVersion || 1,
          umbrellaStatus: 'Ocupado',
        },
        onUpdateUmbrella: () => {},
        onPlaceOrder: async () => true,
        externalActiveTab: 'menu',
      })
    );

    assert.ok(clientActiveHtml.includes('GS #8'), 'Cabeçalho deve exibir GS #8 na sessão ativa');
    assert.ok(
      clientActiveHtml.includes('data-testid="client-header-active-umbrella"'),
      'Badge GS #8 deve ser renderizado com testid dedicado'
    );
    // Garante que o badge GS #8 é um <div> informativo e não um <button> que altera showCheckIn
    assert.ok(
      /<div[^>]*data-testid="client-header-active-umbrella"/.test(clientActiveHtml),
      'GS #8 não deve ser um botão clicável de retorno ao check-in/tela inicial'
    );
    assert.equal(
      clientActiveHtml.includes('Ver dados da comanda e QR Code'),
      false,
      'Botão antigo que reabria tela inicial ao clicar em GS #8 não deve existir'
    );
    assert.equal(
      clientActiveHtml.includes('Concordo com os'),
      false,
      'Termos de uso não devem ser exibidos nem solicitados novamente na sessão ativa'
    );
    assert.equal(
      clientActiveHtml.includes('Ler QR Code do Guarda-Sol'),
      false,
      'Tela inicial com leitor de QR Code não pode reaparecer durante sessão ativa'
    );
    assert.ok(
      clientActiveHtml.includes('aria-label="Navegação principal do cliente"'),
      'Navegação principal da sessão ativa deve permanecer exibida'
    );

    // =========================================================================
    // TESTE 2 & 3 (defesa em profundidade): MobileUmbrellaCheckIn bloqueia welcome/troca se sessão ativa
    // =========================================================================
    console.log('2. Validando trava contra troca de guarda-sol e termos no MobileUmbrellaCheckIn e no backend...');
    const forcedWelcomeDuringActiveHtml = renderToStaticMarkup(
      React.createElement(MobileUmbrellaCheckIn, {
        kiosk: kioskProfile,
        kiosks: [kioskProfile],
        activeUmbrella: activeUmbrella8,
        currentDeviceId: 'dev_iphone_lucas_gs8',
        isRegistrationConfirmedByBackend: true,
        initialStep: 'welcome',
        onUpdateUmbrella: () => {},
        onConfirmByKiosk: () => {},
        onNavigateToMenu: () => {},
      })
    );
    assert.equal(
      forcedWelcomeDuringActiveHtml.includes('Concordo com os'),
      false,
      'Mesmo com initialStep="welcome", sessão ativa não pode exibir termo de aceite'
    );
    assert.equal(
      forcedWelcomeDuringActiveHtml.includes('Ler QR Code do Guarda-Sol'),
      false,
      'Sessão ativa não pode exibir botão para ler outro QR Code'
    );
    assert.equal(
      forcedWelcomeDuringActiveHtml.includes('Simular leitura de QR Code'),
      false,
      'Sessão ativa não pode exibir simulação para selecionar outro guarda-sol'
    );
    assert.equal(
      forcedWelcomeDuringActiveHtml.includes('Ver Apresentação do Quiosque'),
      false,
      'Sessão ativa não pode exibir atalho que volta para a tela inicial'
    );
    assert.equal(
      forcedWelcomeDuringActiveHtml.includes('Trocar Guarda-Sol'),
      false,
      'Cliente nunca pode ver opção de trocar guarda-sol durante sessão ativa'
    );
    assert.ok(
      forcedWelcomeDuringActiveHtml.includes('Guarda-Sol #8'),
      'Sessão permanece vinculada ao Guarda-Sol #8'
    );
    assert.ok(
      forcedWelcomeDuringActiveHtml.includes(
        'Seu guarda-sol já está vinculado. Para mudar de lugar, solicite ajuda ao atendente.'
      ),
      'Aviso de bloqueio antifraude de troca de guarda-sol deve ser preservado'
    );

    // Verifica no backend que tentar abrir outro guarda-sol (#3) com sessão ativa (#8) falha com 409 ACTIVE_COMANDA_LOCKED
    const phoneProof3 = serverVerificationService.generateServerToken(
      'cliente',
      '3',
      'phone',
      phoneHash,
      '(21) 9****-7766',
      Date.now()
    );
    const switchAttemptRes = await fetch(`${baseUrl}/api/comandas/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kioskId,
        umbrellaNumber: 3,
        qrToken: qrToken3,
        customerName: 'Lucas Andrade',
        customerPhone: phone,
        customerPhoneProof: phoneProof3,
        registeredDeviceId: 'dev_iphone_lucas_gs8',
      }),
    });
    const switchAttemptData = await switchAttemptRes.json();
    assert.equal(switchAttemptRes.status, 409);
    assert.equal(switchAttemptData.reasonCode, 'ACTIVE_COMANDA_LOCKED');

    // Auditoria de código-fonte de AppPraiaPayCliente e MobileUmbrellaCheckIn
    const appClienteSrc = fs.readFileSync(path.resolve('src/apps/AppPraiaPayCliente.tsx'), 'utf-8');
    assert.ok(
      appClienteSrc.includes('if (isRegistrationComplete) {\n      setShowCheckIn(false);') ||
        appClienteSrc.includes('showCheckIn && !isRegistrationComplete'),
      'AppPraiaPayCliente deve impedir reabertura de check-in/welcome após sessão confirmada'
    );
    assert.equal(
      appClienteSrc.includes('setShowCheckIn((prev) => !prev)'),
      false,
      'Toggle showCheckIn no clique do selo GS # deve estar removido'
    );

    const checkInSrc = fs.readFileSync(path.resolve('src/components/MobileUmbrellaCheckIn.tsx'), 'utf-8');
    assert.ok(
      checkInSrc.includes("isActiveComandaLocked ? 'active_comanda' : initialStep"),
      'MobileUmbrellaCheckIn deve iniciar travado em active_comanda quando sessão já está ativa'
    );

    // =========================================================================
    // TESTES 4, 5, 6, 7 e 8: Voz — "Parar microfone", revisão sem cancelar,
    // sem reinício automático, sem duplicidade e proteção de menu vazio
    // =========================================================================
    console.log('3. Validando botão "Parar microfone", revisão preservada, deduplicação e bloqueio de menu vazio...');

    // Teste 6: Agregação de texto final e intermediário (parcial) preservado para revisão
    const mixedSpeech = [
      { 0: { transcript: 'duas águas de coco' }, isFinal: true },
      { 0: { transcript: 'e uma batata frita' }, isFinal: false },
    ];
    const aggregatedTranscript = collectSpeechRecognitionTranscript(mixedSpeech);
    assert.equal(aggregatedTranscript, 'duas águas de coco e uma batata frita');
    const parsedMixed = parseVoiceOrder(aggregatedTranscript, kioskProfile.menu);
    assert.equal(parsedMixed.matchedItems.length, 2, 'Trechos finais e intermediários devem ser processados juntos para revisão');
    assert.equal(parsedMixed.matchedItems[0].quantity, 2);
    assert.equal(parsedMixed.matchedItems[1].quantity, 1);

    // Teste 8: Proteção com cardápio vazio / erro de carga
    const emptyMenuState = getAvailableMenuItems([]);
    assert.equal(emptyMenuState.availableItems.length, 0);
    assert.equal(emptyMenuState.hasLoadError, false);
    assert.equal(
      EMPTY_MENU_VOICE_MESSAGE,
      'Este quiosque ainda não possui produtos disponíveis para pedidos.'
    );
    const emptyVoiceParse = parseVoiceOrder('duas águas de coco', []);
    assert.equal(emptyVoiceParse.matchedItems.length, 0);

    const emptyMenuHtml = renderToStaticMarkup(
      React.createElement(MobileDigitalMenuVoice, {
        kiosk: { ...kioskProfile, menu: [] },
        activeUmbrella: activeUmbrella8,
        currentDeviceId: 'dev_iphone_lucas_gs8',
        onPlaceOrder: async () => true,
        onAcceptOrder: () => {},
        onToggleMenuStock: () => {},
      })
    );
    assert.ok(emptyMenuHtml.includes('Cardápio em Preparação'));
    assert.ok(emptyMenuHtml.includes('Nenhum produto disponível no momento'));

    // Testes 4, 5, 6, 7: Contratos de ciclo de vida do componente MobileDigitalMenuVoice
    const voiceSrc = fs.readFileSync(path.resolve('src/components/MobileDigitalMenuVoice.tsx'), 'utf-8');
    assert.ok(voiceSrc.includes('isListening && ('), 'Botão de parada é exibido condicionalmente durante captura');
    assert.ok(voiceSrc.includes('data-testid="stop-voice-btn"'), 'Botão de parar microfone possui testid estável');
    assert.ok(voiceSrc.includes('<span>Parar microfone</span>'), 'Botão exibe o rótulo exato "Parar microfone"');
    assert.ok(voiceSrc.includes('onClick={handleStopVoice}'), 'Botão Parar microfone aciona handleStopVoice');

    // Garante parada imediata, sem reinício automático e envio para revisão
    assert.ok(voiceSrc.includes('isStoppingRef.current = true'), 'Evita múltiplas paradas simultâneas');
    assert.ok(voiceSrc.includes('userStoppedRef.current = true'), 'Sinaliza parada manual para não reiniciar reconhecimento');
    assert.ok(voiceSrc.includes('recognition.stop()'), 'Interrompe instância SpeechRecognition imediatamente');
    assert.ok(
      voiceSrc.includes('finalizeVoiceSession(activeSessionId, { fromManualStop: true, forceAbort: true })'),
      'Fallback de parada força encerramento do microfone e envia transcrição para revisão sem cancelar'
    );
    assert.ok(
      voiceSrc.includes('applyRecognizedVoice(capturedTranscript)'),
      'Transcrição acumulada (final + intermediária) é enviada para tela de revisão'
    );

    // Garante não duplicidade
    assert.ok(voiceSrc.includes('processedSessionIdRef.current === sessionId'), 'Evita processar mesma sessão de voz mais de uma vez');
    assert.ok(voiceSrc.includes('confirmingReviewRef.current'), 'Evita duplicar itens no carrinho em clique duplo na revisão');
    assert.ok(voiceSrc.includes('if (isSubmitting) return;'), 'Evita envio duplicado de pedido ao backend');

    // Garante limpeza completa em unmount e troca de sessão/quiosque/guarda-sol
    assert.ok(voiceSrc.includes('detachAndClearRecognition(true)'), 'Limpa eventos e aborta captura ativa');
    assert.ok(
      voiceSrc.includes('[kiosk?.id, activeUmbrella?.umbrellaNumber, activeUmbrella?.activeSaleId, isComandaOpen]'),
      'Encerra captura e limpa estado ao trocar quiosque, guarda-sol ou encerrar sessão'
    );
    assert.ok(voiceSrc.includes('MENU_LOAD_ERROR_VOICE_MESSAGE'), 'Preserva proteção contra erro de carregamento do cardápio');
    assert.ok(voiceSrc.includes('EMPTY_MENU_VOICE_MESSAGE'), 'Preserva proteção de cardápio vazio');

    console.log('\n✅ TODOS OS 8 REQUISITOS DE BLOQUEIO GS #8 E PARAR MICROFONE FORAM VALIDADOS COM SUCESSO!\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      await storage.close();
    } catch {}
    for (const ext of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(testDbPath + ext)) fs.unlinkSync(testDbPath + ext);
      } catch {}
    }
  }
}

runTests().catch((err) => {
  console.error('\n❌ FALHA NOS TESTES DE REGRESSÃO GS #8 E VOZ:', err);
  process.exit(1);
});
