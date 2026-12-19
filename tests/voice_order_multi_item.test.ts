/**
 * PRAIAPAY — Testes Automatizados do Interpretador de Pedidos por Voz
 * 
 * Validação exaustiva dos 12 cenários mandatórios:
 * 1. Pedido com um produto.
 * 2. Pedido com vários produtos na mesma fala.
 * 3. Quantidades diferentes para cada produto.
 * 4. Números por extenso e em algarismos.
 * 5. Produtos com nomes compostos.
 * 6. Observações individuais por produto.
 * 7. Produto inexistente no cardápio.
 * 8. Pedido misturando produtos existentes e inexistentes.
 * 9. Produtos com nomes semelhantes.
 * 10. Produto repetido com observações diferentes.
 * 11. Frase com pronúncia ou escrita aproximada.
 * 12. Pedido sem correspondência segura.
 */

import { parseVoiceOrder } from '../src/utils/voiceOrderParser.js';
import type { MenuItem } from '../src/data/kiosksData.js';

// Cardápio de teste realista baseado no quiosque da praia
const TEST_MENU: MenuItem[] = [
  {
    id: 'item-suco-laranja',
    name: 'Suco de Laranja Natural',
    category: 'Coco & Sucos',
    description: 'Suco natural feito na hora com laranjas selecionadas.',
    price: 14.0,
    prepTimeMinutes: 5,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Copo 400ml',
    voiceKeywords: ['suco', 'suco de laranja', 'laranja', 'suco natural'],
  },
  {
    id: 'item-agua-mineral-sem-gas',
    name: 'Água Mineral sem Gás',
    category: 'Coco & Sucos',
    description: 'Água da fonte natural gelada.',
    price: 6.0,
    prepTimeMinutes: 2,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Garrafa 500ml',
    voiceKeywords: ['água', 'agua', 'água sem gás', 'agua sem gas', 'mineral'],
  },
  {
    id: 'item-agua-mineral-com-gas',
    name: 'Água Mineral com Gás',
    category: 'Coco & Sucos',
    description: 'Água gaseificada com gás leve.',
    price: 7.0,
    prepTimeMinutes: 2,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Garrafa 500ml',
    voiceKeywords: ['água com gás', 'agua com gas', 'gas'],
  },
  {
    id: 'item-agua-coco',
    name: 'Água de Coco Gelada',
    category: 'Coco & Sucos',
    description: 'Coco verde aberto na hora.',
    price: 12.0,
    prepTimeMinutes: 2,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Coco verde',
    voiceKeywords: ['coco', 'água de coco', 'agua de coco', 'coco verde'],
  },
  {
    id: 'item-batata-frita',
    name: 'Batata Frita Crocante',
    category: 'Petiscos',
    description: 'Porção generosa de batata palito crocante.',
    price: 45.0,
    prepTimeMinutes: 12,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Porção 500g',
    voiceKeywords: ['batata', 'batata frita', 'fritas', 'porção de batata'],
  },
  {
    id: 'item-refrigerante-lata',
    name: 'Refrigerante Lata',
    category: 'Bebidas',
    description: 'Refrigerante gelado em lata 350ml.',
    price: 8.0,
    prepTimeMinutes: 2,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Lata 350ml',
    voiceKeywords: ['refrigerante', 'refri', 'refrigerante lata', 'lata'],
  },
  {
    id: 'item-cerveja-lata',
    name: 'Cerveja Puro Malte Lata',
    category: 'Bebidas',
    description: 'Cerveja trincando de gelada.',
    price: 11.0,
    prepTimeMinutes: 2,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Lata 350ml',
    voiceKeywords: ['cerveja', 'breja', 'cerva', 'puro malte'],
  },
  {
    id: 'item-moqueca-camarao',
    name: 'Moqueca de Camarão e Peixe',
    category: 'Principais',
    description: 'Na panela de barro com leite de coco fresco.',
    price: 189.0,
    prepTimeMinutes: 25,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Serve 2 a 3 pessoas',
    voiceKeywords: ['moqueca', 'camarão', 'camarao', 'peixe', 'moqueca de camarão'],
  },
  {
    id: 'item-isca-peixe',
    name: 'Isca de Peixe Crocante com Molho Tártaro',
    category: 'Petiscos',
    description: 'Pescada amarela empanada na farinha panko.',
    price: 82.0,
    prepTimeMinutes: 15,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Porção 450g',
    voiceKeywords: ['isca', 'peixe', 'isca de peixe', 'peixe frito'],
  },
  {
    id: 'item-queijo-coalho',
    name: 'Queijo Coalho Grelhado com Melado',
    category: 'Petiscos',
    description: 'Espetos dourados na brasa com melado de cana.',
    price: 36.0,
    prepTimeMinutes: 8,
    inStock: true,
    imageUrl: '',
    servingInfo: '4 espetos',
    voiceKeywords: ['queijo', 'coalho', 'queijo coalho', 'espetinho'],
  },
  {
    id: 'item-caipirinha-caju',
    name: 'Caipirinha de Caju e Limão Cravo',
    category: 'Drinks',
    description: 'Cachaça artesanal, caju fresco macerado e limão cravo.',
    price: 38.0,
    prepTimeMinutes: 5,
    inStock: true,
    imageUrl: '',
    servingInfo: 'Copo 320ml',
    voiceKeywords: ['caipirinha', 'caju', 'limão cravo', 'drink'],
  },
  {
    id: 'item-pastel-siri',
    name: 'Quarteto de Pastéis de Siri',
    category: 'Petiscos',
    description: 'Massa crocante com siri temperado no coentro.',
    price: 58.0,
    prepTimeMinutes: 12,
    inStock: true,
    imageUrl: '',
    servingInfo: '4 unidades',
    voiceKeywords: ['pastel', 'pastéis', 'siri', 'pastel de siri'],
  },
  {
    id: 'item-ceviche-esgotado',
    name: 'Ceviche de Robalo',
    category: 'Petiscos',
    description: 'Peixe cru marinado no limão taiti.',
    price: 72.0,
    prepTimeMinutes: 10,
    inStock: false, // Produto esgotado para teste
    imageUrl: '',
    servingInfo: 'Individual',
    voiceKeywords: ['ceviche', 'robalo', 'peixe cru'],
  },
];

let totalPassed = 0;
let totalFailed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✓ ${message}`);
    totalPassed++;
  } else {
    console.error(`  ✗ FALHA: ${message}`);
    totalFailed++;
  }
}

async function runAllTests() {
  console.log('\n======================================================');
  console.log('🧪 SUÍTE DE TESTES: INTERPRETADOR DE PEDIDOS POR VOZ');
  console.log('======================================================\n');

  // Cenário 1: Pedido com um produto simples
  console.log('CENÁRIO 1: Pedido com um produto simples');
  {
    const res = parseVoiceOrder('Quero uma água de coco', TEST_MENU);
    assert(res.matchedItems.length === 1, 'Deve retornar exatamente 1 produto');
    assert(res.matchedItems[0]?.item.id === 'item-agua-coco', 'Deve identificar Água de Coco Gelada');
    assert(res.matchedItems[0]?.quantity === 1, 'Quantidade deve ser 1');
    assert(res.unrecognizedSegments.length === 0, 'Não deve ter trechos desconhecidos');
  }

  // Cenário 2: Pedido com vários produtos na mesma fala
  console.log('\nCENÁRIO 2: Pedido com vários produtos na mesma fala');
  {
    const res = parseVoiceOrder('Uma porção de isca de peixe e duas caipirinhas', TEST_MENU);
    assert(res.matchedItems.length === 2, 'Deve identificar 2 produtos distintos');
    const isca = res.matchedItems.find(m => m.item.id === 'item-isca-peixe');
    const caip = res.matchedItems.find(m => m.item.id === 'item-caipirinha-caju');
    assert(Boolean(isca), 'Deve conter Isca de Peixe');
    assert(Boolean(caip), 'Deve conter Caipirinha');
  }

  // Cenário 3: Quantidades diferentes para cada produto
  console.log('\nCENÁRIO 3: Quantidades diferentes para cada produto');
  {
    const res = parseVoiceOrder(
      'Quero dois sucos de laranja, uma água sem gás, três batatas fritas e um refrigerante',
      TEST_MENU
    );
    assert(res.matchedItems.length === 4, 'Deve identificar os 4 produtos solicitados');
    const suco = res.matchedItems.find(m => m.item.id === 'item-suco-laranja');
    const agua = res.matchedItems.find(m => m.item.id === 'item-agua-mineral-sem-gas');
    const batata = res.matchedItems.find(m => m.item.id === 'item-batata-frita');
    const refri = res.matchedItems.find(m => m.item.id === 'item-refrigerante-lata');
    assert(suco?.quantity === 2, 'Suco deve ter quantidade 2');
    assert(agua?.quantity === 1, 'Água deve ter quantidade 1');
    assert(batata?.quantity === 3, 'Batata deve ter quantidade 3');
    assert(refri?.quantity === 1, 'Refrigerante deve ter quantidade 1');
  }

  // Cenário 4: Números por extenso e especiais
  console.log('\nCENÁRIO 4: Números por extenso ("dois", "quatro", "meia dúzia")');
  {
    const res = parseVoiceOrder('Quatro cervejas e meia dúzia de pastéis de siri', TEST_MENU);
    assert(res.matchedItems.length === 2, 'Deve identificar 2 produtos');
    const cerva = res.matchedItems.find(m => m.item.id === 'item-cerveja-lata');
    const pastel = res.matchedItems.find(m => m.item.id === 'item-pastel-siri');
    assert(cerva?.quantity === 4, 'Cerveja deve ter quantidade 4');
    assert(pastel?.quantity === 6, 'Pastel deve ter quantidade 6 (meia dúzia)');
  }

  // Cenário 5: Produtos com nomes compostos contendo conectivos
  console.log('\nCENÁRIO 5: Produtos com nomes compostos preservados');
  {
    const res = parseVoiceOrder(
      'Duas caipirinhas de caju e limão cravo e um queijo coalho grelhado com melado',
      TEST_MENU
    );
    assert(res.matchedItems.length === 2, 'Não deve quebrar Caipirinha nem Queijo Coalho pelo conectivo "e"');
    const caip = res.matchedItems.find(m => m.item.id === 'item-caipirinha-caju');
    const queijo = res.matchedItems.find(m => m.item.id === 'item-queijo-coalho');
    assert(caip?.quantity === 2, 'Caipirinha deve ter quantidade 2');
    assert(queijo?.quantity === 1, 'Queijo Coalho deve ter quantidade 1');
  }

  // Cenário 6: Observações individuais associadas ao produto correto
  console.log('\nCENÁRIO 6: Observações individuais associadas ao produto correto');
  {
    const res = parseVoiceOrder(
      'Dois sucos de laranja sem açúcar e uma cerveja bem gelada',
      TEST_MENU
    );
    assert(res.matchedItems.length === 2, 'Deve identificar 2 produtos');
    const suco = res.matchedItems.find(m => m.item.id === 'item-suco-laranja');
    const cerva = res.matchedItems.find(m => m.item.id === 'item-cerveja-lata');
    assert(suco?.notes.toLowerCase().includes('sem açúcar') === true, 'Observação do suco deve ser "sem açúcar"');
    assert(cerva?.notes.toLowerCase().includes('bem gelada') === true, 'Observação da cerveja deve ser "bem gelada"');
  }

  // Cenário 7: Produto inexistente no cardápio
  console.log('\nCENÁRIO 7: Produto inexistente no cardápio');
  {
    const res = parseVoiceOrder('Quero uma pizza de calabresa', TEST_MENU);
    assert(res.matchedItems.length === 0, 'Nenhum produto deve ser adicionado ao carrinho');
    assert(res.unrecognizedSegments.length >= 1, 'Deve reportar o trecho como não reconhecido');
    assert(res.unrecognizedSegments[0]?.rawText.toLowerCase().includes('pizza') === true, 'Deve conter pizza no texto desconhecido');
  }

  // Cenário 8: Pedido misturando produtos existentes e inexistentes
  console.log('\nCENÁRIO 8: Mistura de produtos existentes e inexistentes');
  {
    const res = parseVoiceOrder('Quero dois sucos de laranja e uma pizza', TEST_MENU);
    assert(res.matchedItems.length === 1, 'Deve adicionar apenas o suco de laranja existente');
    assert(res.matchedItems[0]?.item.id === 'item-suco-laranja', 'Item adicionado deve ser o suco');
    assert(res.matchedItems[0]?.quantity === 2, 'Quantidade do suco deve ser 2');
    assert(res.unrecognizedSegments.length === 1, 'Deve ter exatamente 1 trecho não reconhecido');
    assert(res.unrecognizedSegments[0]?.rawText.toLowerCase().includes('pizza') === true, 'Trecho não reconhecido deve conter pizza');
  }

  // Cenário 9: Produtos com nomes semelhantes diferenciados com precisão
  console.log('\nCENÁRIO 9: Produtos com nomes semelhantes ("Água de Coco" vs "Água Mineral")');
  {
    const res = parseVoiceOrder('Uma água mineral sem gás e duas águas de coco', TEST_MENU);
    assert(res.matchedItems.length === 2, 'Deve identificar ambos os produtos distintos');
    const aguaMineral = res.matchedItems.find(m => m.item.id === 'item-agua-mineral-sem-gas');
    const aguaCoco = res.matchedItems.find(m => m.item.id === 'item-agua-coco');
    assert(aguaMineral?.quantity === 1, 'Água mineral deve ter quantidade 1');
    assert(aguaCoco?.quantity === 2, 'Água de coco deve ter quantidade 2');
  }

  // Cenário 10: Produto repetido com observações diferentes
  console.log('\nCENÁRIO 10: Produto repetido com observações diferentes');
  {
    const res = parseVoiceOrder(
      'Um suco de laranja sem açúcar e um suco de laranja bem doce',
      TEST_MENU
    );
    assert(res.matchedItems.length === 2, 'Deve manter como 2 entradas separadas devido às observações distintas');
    const semAcucar = res.matchedItems.find(m => m.notes.toLowerCase().includes('sem açúcar'));
    const bemDoce = res.matchedItems.find(m => m.notes.toLowerCase().includes('bem doce'));
    assert(Boolean(semAcucar), 'Deve conter suco sem açúcar');
    assert(Boolean(bemDoce), 'Deve conter suco bem doce');
  }

  // Cenário 11: Frase com pronúncia ou escrita aproximada
  console.log('\nCENÁRIO 11: Frase com pronúncia aproximada');
  {
    const res = parseVoiceOrder('Quero uma moceca de camaraum', TEST_MENU);
    assert(res.matchedItems.length === 1, 'Deve identificar a Moqueca de Camarão por aproximação fonética segura');
    assert(res.matchedItems[0]?.item.id === 'item-moqueca-camarao', 'Item identificado deve ser Moqueca de Camarão');
  }

  // Cenário 12: Pedido sem correspondência segura (ruído ou termo desconexo)
  console.log('\nCENÁRIO 12: Pedido sem correspondência segura');
  {
    const res = parseVoiceOrder('Hoje o mar está muito agitado e com vento forte', TEST_MENU);
    assert(res.matchedItems.length === 0, 'Não deve inventar nenhum produto a partir de conversa aleatória');
    assert(res.unrecognizedSegments.length >= 1, 'Deve classificar como não reconhecido');
  }

  // Cenário Bônus: Produto existente porém esgotado
  console.log('\nCENÁRIO BÔNUS: Produto existente no cardápio porém com estoque esgotado');
  {
    const res = parseVoiceOrder('Quero um ceviche de robalo', TEST_MENU);
    assert(res.matchedItems.length === 0, 'Não deve adicionar produto esgotado aos matchedItems');
    assert(res.unrecognizedSegments.length === 1, 'Deve relatar no unrecognizedSegments');
    assert(res.unrecognizedSegments[0]?.reason === 'esgotado', 'Motivo deve ser explicitamente "esgotado"');
    assert(res.unrecognizedSegments[0]?.item?.id === 'item-ceviche-esgotado', 'Deve identificar o item esgotado');
  }

  console.log('\n======================================================');
  console.log(`TOTAL DE ASSERTIVAS: ${totalPassed + totalFailed}`);
  console.log(`APROVADAS: ${totalPassed}`);
  console.log(`FALHAS: ${totalFailed}`);
  console.log('======================================================\n');

  if (totalFailed > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Erro na execução dos testes:', err);
  process.exit(1);
});
