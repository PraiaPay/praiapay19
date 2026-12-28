/**
 * PRAIAPAY — Testes Automatizados:
 * Botão "+ Adicionar" no Cardápio do App Cliente
 *
 * Verifica:
 * 1. Todos os produtos disponíveis em diferentes categorias exibem "+ Adicionar" (ícone Plus + "Adicionar") e nunca "Pedir".
 * 2. O texto orientativo de carrinho vazio instrui a tocar em "+ Adicionar".
 * 3. Clicar no botão abre o modal de adição ao carrinho (handleOpenAddModal), sem enviar pedido à cozinha automaticamente.
 * 4. O botão de envio "Enviar Pedido para Cozinha" e os cálculos de quantidade/total permanecem intactos.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MobileDigitalMenuVoice } from '../src/components/MobileDigitalMenuVoice.js';
import { INITIAL_KIOSKS, type KioskProfile, type UmbrellaSession } from '../src/data/kiosksData.js';

async function run() {
  console.log('\n================================================================');
  console.log('🧪 TESTES — BOTÃO "+ ADICIONAR" NO CARDÁPIO DO CLIENTE');
  console.log('================================================================\n');

  const source = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/MobileDigitalMenuVoice.tsx'),
    'utf-8'
  );

  // 1. Invariantes estruturais: ação do botão continua adicionando ao carrinho, nunca envia direto para a cozinha
  assert.ok(
    source.includes("<span>{isSelected ? '+ Adicionar mais' : 'Adicionar'}</span>"),
    'Botão deve renderizar "Adicionar" (com ícone Plus) quando não selecionado e "+ Adicionar mais" quando selecionado'
  );
  assert.equal(
    source.includes("<span>{isSelected ? '+ Adicionar mais' : 'Pedir'}</span>"),
    false,
    'Rótulo antigo "Pedir" não deve mais existir no botão do produto'
  );
  assert.ok(
    source.includes('handleOpenAddModal(item);'),
    'Clique no botão "+ Adicionar" deve continuar abrindo o modal de adição ao carrinho'
  );
  assert.ok(
    source.includes('onSubmit={handleSendOrder}'),
    'Envio para a cozinha deve permanecer vinculado exclusivamente ao formulário "Enviar Pedido para Cozinha"'
  );
  assert.ok(
    source.includes('Enviar Pedido para Cozinha'),
    'Botão de envio para a cozinha deve ser preservado integralmente'
  );
  assert.ok(
    source.includes('Toque em <strong>+ Adicionar</strong> nos pratos acima'),
    'Texto orientativo do carrinho vazio deve referenciar "+ Adicionar"'
  );
  console.log('  ✓ [1] Rótulos e fluxo carrinho → envio explícito preservados no código');

  // 2. Renderização SSR com múltiplas categorias
  let orderPlacedCount = 0;
  const umbrella: UmbrellaSession = {
    umbrellaNumber: 4,
    qrCodeHash: 'qr-menu-btn-4',
    status: 'Confirmado pelo Quiosque',
    customerName: 'Ana Teste',
    customerPhone: '21999990004',
    securityCode: '4821',
    registeredDeviceId: 'dev_btn_1',
    locationEnabled: false,
    coordinates: '',
    peopleCount: 2,
    limitMode: 'total',
    spendingLimit: 300,
    checkInTime: '11:30',
  };

  const kiosk: KioskProfile = {
    ...INITIAL_KIOSKS[0],
    id: 'kiosk_btn_test',
    umbrellas: [umbrella],
    orders: [],
    menu: [
      {
        id: 'm1',
        name: 'Água de Coco',
        category: 'Bebidas',
        price: 12.5,
        prepTimeMinutes: 3,
        servingInfo: '300 ml',
        description: 'Gelada na hora',
        imageUrl: '',
        inStock: true,
        voiceKeywords: ['agua de coco'],
      },
      {
        id: 'm2',
        name: 'Porção de Lula',
        category: 'Petiscos',
        price: 68.0,
        prepTimeMinutes: 18,
        servingInfo: '400 g',
        description: 'Crocante com limão',
        imageUrl: '',
        inStock: true,
        voiceKeywords: ['lula'],
      },
      {
        id: 'm3',
        name: 'Moqueca Individual',
        category: 'Pratos',
        price: 89.9,
        prepTimeMinutes: 25,
        servingInfo: '1 pessoa',
        description: 'Com arroz e farofa',
        imageUrl: '',
        inStock: true,
        voiceKeywords: ['moqueca'],
      },
    ],
  };

  const html = renderToStaticMarkup(
    React.createElement(MobileDigitalMenuVoice, {
      kiosk,
      activeUmbrella: umbrella,
      currentDeviceId: 'dev_btn_1',
      onPlaceOrder: async () => {
        orderPlacedCount += 1;
        return true;
      },
      onAcceptOrder: () => {},
      onToggleMenuStock: () => {},
    })
  );

  // Todos os 3 itens devem exibir <span>Adicionar</span> com o ícone Plus (svg) imediatamente antes
  const addButtonMatches = html.match(/lucide-plus[\s\S]*?<\/svg><span>Adicionar<\/span>/g) || [];
  assert.equal(
    addButtonMatches.length,
    3,
    `Esperado 3 botões "+ Adicionar" (um por produto/categoria), encontrado ${addButtonMatches.length}`
  );
  assert.equal(html.includes('>Pedir<'), false, 'HTML renderizado não deve conter botão "Pedir"');
  assert.ok(
    html.includes('Toque em <strong>+ Adicionar</strong> nos pratos acima'),
    'HTML renderizado deve orientar a tocar em "+ Adicionar"'
  );
  assert.equal(orderPlacedCount, 0, 'Renderizar o cardápio não pode disparar envio à cozinha');
  console.log('  ✓ [2] Renderização exibe "+ Adicionar" nas 3 categorias sem nenhum botão "Pedir"');

  // 3. Verifica cálculo de total no código (sem regressão de preço/quantidade)
  assert.ok(
    source.includes('ci.item.price * ci.quantity'),
    'Cálculo do valor total (preço * quantidade) deve permanecer intacto'
  );
  assert.ok(
    source.includes('handleUpdateQuantity'),
    'Controles de atualização de quantidade devem permanecer intactos'
  );
  console.log('  ✓ [3] Cálculo de quantidades, preços e totais preservado');

  console.log('\n🎉 TODOS OS TESTES DO BOTÃO "+ ADICIONAR" PASSARAM!\n');
}

run().catch((err) => {
  console.error('❌ Falha nos testes do botão "+ Adicionar":', err);
  process.exit(1);
});
