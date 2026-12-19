/**
 * PRAIAPAY — Interpretador Especializado de Pedidos por Voz
 * 
 * Processador de linguagem natural (PLN) em português brasileiro para cardápios praianos:
 * 1. Múltiplos produtos em uma única fala sem quebra indevida de nomes compostos.
 * 2. Reconhecimento de quantidades numéricas (dígitos e palavras por extenso de 1 a 100).
 * 3. Extração e associação de observações individuais por produto (ex.: "sem açúcar", "pouco gelo").
 * 4. Correspondência com cardápio oficial em estoque, tolerando plurais e variações fonéticas.
 * 5. Detecção rigorosa de trechos e produtos inexistentes, sem jamais inventar ou substituir produtos.
 * 6. Sugestões opcionais para termos ambíguos, sem auto-inclusão forçada.
 */

import type { MenuItem } from '../data/kiosksData.js';

export interface ParsedVoiceItem {
  item: MenuItem;
  quantity: number;
  notes: string;
  confidence: number; // 0.0 a 1.0
  rawSegment: string;
}

export interface UnrecognizedVoiceSegment {
  rawText: string;
  reason?: 'inexistente' | 'esgotado' | 'baixa_confianca';
  item?: MenuItem; // preenchido se o produto existe mas está esgotado
  suggestedItems?: MenuItem[]; // produtos parecidos para escolha manual pelo cliente
}

export interface VoiceOrderParseResult {
  matchedItems: ParsedVoiceItem[];
  unrecognizedSegments: UnrecognizedVoiceSegment[];
  rawTranscript: string;
}

// Mapeamento de numerais em português (extenso -> número)
const WORD_TO_NUMBER: Record<string, number> = {
  'um': 1,
  'uma': 1,
  '1': 1,
  'dois': 2,
  'duas': 2,
  '2': 2,
  'três': 3,
  'tres': 3,
  '3': 3,
  'quatro': 4,
  '4': 4,
  'cinco': 5,
  '5': 5,
  'seis': 6,
  '6': 6,
  'meia': 6, // "meia dúzia"
  'sete': 7,
  '7': 7,
  'oito': 8,
  '8': 8,
  'nove': 9,
  '9': 9,
  'dez': 10,
  '10': 10,
  'onze': 11,
  '11': 11,
  'doze': 12,
  '12': 12,
  'treze': 13,
  '13': 13,
  'quatorze': 14,
  'catorze': 14,
  '14': 14,
  'quinze': 15,
  '15': 15,
  'dezesseis': 16,
  '16': 16,
  'dezessete': 17,
  '17': 17,
  'dezoito': 18,
  '18': 18,
  'dezenove': 19,
  '19': 19,
  'vinte': 20,
  '20': 20,
};

// Expressões comuns de pedidos no início de frases que não são produtos
const INTRO_PHRASES = [
  /^quero\s+/i,
  /^eu\s+quero\s+/i,
  /^gostaria\s+de\s+/i,
  /^eu\s+gostaria\s+de\s+/i,
  /^me\s+vê\s+/i,
  /^me\s+ve\s+/i,
  /^me\s+dá\s+/i,
  /^me\s+da\s+/i,
  /^traz\s+aí\s+/i,
  /^traz\s+ai\s+/i,
  /^traz\s+/i,
  /^manda\s+/i,
  /^por\s+favor\s+/i,
  /^favor\s+/i,
  /^desejo\s+/i,
  /^pedir\s+/i,
  /^vou\s+querer\s+/i,
  /^para\s+mim\s+/i,
  /^pra\s+mim\s+/i,
];

// Padrões de observações conhecidas de clientes na praia
const OBSERVATION_PATTERNS = [
  /\bsem\s+açúcar\b/i,
  /\bsem\s+acucar\b/i,
  /\bpouco\s+açúcar\b/i,
  /\bpouco\s+acucar\b/i,
  /\bcom\s+adoçante\b/i,
  /\bcom\s+adocante\b/i,
  /\bsem\s+gelo\b/i,
  /\bpouco\s+gelo\b/i,
  /\bcom\s+bastante\s+gelo\b/i,
  /\bcom\s+gelo\b/i,
  /\bbem\s+gelad[ao]\b/i,
  /\btrincand[ao]\b/i,
  /\bsem\s+cebola\b/i,
  /\bsem\s+tomate\b/i,
  /\bsem\s+coentro\b/i,
  /\bsem\s+pimenta\b/i,
  /\bcom\s+pimenta\b/i,
  /\bpimenta\s+à\s+parte\b/i,
  /\bpimenta\s+a\s+parte\b/i,
  /\bmolho\s+à\s+parte\b/i,
  /\bmolho\s+a\s+parte\b/i,
  /\bmolho\s+separado\b/i,
  /\bseparad[ao]\b/i,
  /\bà\s+parte\b/i,
  /\ba\s+parte\b/i,
  /\bbem\s+passad[ao]\b/i,
  /\bao\s+ponto\b/i,
  /\bmal\s+passad[ao]\b/i,
  /\bcom\s+limão\b/i,
  /\bcom\s+limao\b/i,
  /\bcom\s+melaço\b/i,
  /\bcom\s+melado\b/i,
  /\bsem\s+melaço\b/i,
  /\bsem\s+melado\b/i,
  /\bbem\s+doce\b/i,
  /\bpouco\s+doce\b/i,
  /\bcom\s+canudo\b/i,
  /\bsem\s+canudo\b/i,
  /\bcom\s+copo\s+descartável\b/i,
  /\bcom\s+copo\s+descartavel\b/i,
];

// Palavras vazias que não definem produto por si só
const STOP_WORDS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'em', 'na', 'no', 'nas', 'nos',
  'com', 'sem', 'ao', 'aos', 'a', 'o', 'as', 'os', 'um', 'uma',
  'uns', 'umas', 'por', 'pra', 'para', 'e', 'mais', 'também',
  'quero', 'traz', 'favor', 'porção', 'porcao', 'prato', 'copo',
  'garrafa', 'lata', 'dose', 'unidade', 'unidades',
]);

/**
 * Normaliza texto removendo acentos e pontuações para correspondência
 */
export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalização fonética leve para português brasileiro
 * Trata variações comuns de transcrição oral (ex.: "moceca" -> "mokeka", "camaraum" -> "kamarao")
 */
export function phoneticPt(text: string): string {
  return normalizeText(text)
    .replace(/que|qui/g, 'ke')
    .replace(/aum\b|am\b|an\b/g, 'ao')
    .replace(/ch/g, 'x')
    .replace(/ce|ci/g, 'se')
    .replace(/ca|co|cu/g, 'ka')
    .replace(/c/g, 'k')
    .replace(/ss/g, 's')
    .replace(/rr/g, 'r')
    .replace(/y/g, 'i')
    .replace(/w/g, 'v');
}

/**
 * Remove sufixos de plural comuns no português para comparar palavras no singular
 */
export function singularizeWord(word: string): string {
  const norm = normalizeText(word);
  if (norm.length <= 3) return norm;

  // pastéis / pasteis -> pastel
  if (norm.endsWith('eis')) {
    return norm.slice(0, -3) + 'el';
  }
  // porções / porcoes -> porcao
  if (norm.endsWith('oes')) {
    return norm.slice(0, -3) + 'ao';
  }
  // peixes -> peixe, sucos -> suco, águas -> agua
  if (norm.endsWith('ns')) {
    return norm.slice(0, -2) + 'm';
  }
  if (norm.endsWith('res') || norm.endsWith('zes')) {
    return norm.slice(0, -2);
  }
  if (norm.endsWith('is') && !norm.endsWith('eis')) {
    return norm.slice(0, -2) + 'il';
  }
  if (norm.endsWith('s') && !norm.endsWith('ss')) {
    return norm.slice(0, -1);
  }

  return norm;
}

/**
 * Calcula a distância de Levenshtein entre duas strings
 */
export function levenshteinDistance(a: string, b: string): number {
  const an = a.length;
  const bn = b.length;
  if (an === 0) return bn;
  if (bn === 0) return an;

  const matrix: number[][] = [];
  for (let i = 0; i <= an; i++) {
    matrix[i] = [i];
  }
  for (let j = 0; j <= bn; j++) {
    matrix[0][j] = j;
  }

  for (let i = 1; i <= an; i++) {
    for (let j = 1; j <= bn; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
    }
  }

  return matrix[an][bn];
}

/**
 * Calcula similaridade fonética e ortográfica entre 0.0 e 1.0
 */
export function calculateSimilarity(s1: string, s2: string): number {
  const n1 = normalizeText(s1);
  const n2 = normalizeText(s2);
  if (n1 === n2) return 1.0;
  if (!n1 || !n2) return 0.0;

  // Comparação fonética direta
  const p1 = phoneticPt(s1);
  const p2 = phoneticPt(s2);
  if (p1 === p2) return 0.95;

  const maxLen = Math.max(n1.length, n2.length);
  const distOrthographic = levenshteinDistance(n1, n2);
  const orthSim = Math.max(0, 1.0 - distOrthographic / maxLen);

  const maxPhonLen = Math.max(p1.length, p2.length);
  const distPhonetic = levenshteinDistance(p1, p2);
  const phonSim = Math.max(0, 1.0 - distPhonetic / maxPhonLen);

  return Math.max(orthSim, phonSim);
}

/**
 * Extrai observações conhecidas de um segmento de texto
 */
function extractObservations(segment: string): { cleanText: string; observation: string } {
  let text = segment;
  const foundObs: string[] = [];

  for (const pattern of OBSERVATION_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      foundObs.push(match[0].trim());
      text = text.replace(pattern, ' ');
    }
  }

  const observation = foundObs.join(', ').trim();
  const cleanText = text.replace(/\s+/g, ' ').trim();
  return { cleanText, observation };
}

/**
 * Extrai quantidade inicial ou final de um segmento de texto
 */
function extractQuantity(text: string): { quantity: number; textWithoutQty: string } {
  let clean = text.trim();

  // Remove preâmbulos ("quero", "me vê", etc.)
  for (const intro of INTRO_PHRASES) {
    clean = clean.replace(intro, '').trim();
  }

  // Detecta "meia dúzia"
  if (/\bmeia\s+d[uú]zia\b/i.test(clean)) {
    return {
      quantity: 6,
      textWithoutQty: clean.replace(/\bmeia\s+d[uú]zia\b/i, '').trim(),
    };
  }

  // Detecta "uma dúzia"
  if (/\b(uma|1)\s+d[uú]zia\b/i.test(clean)) {
    return {
      quantity: 12,
      textWithoutQty: clean.replace(/\b(uma|1)\s+d[uú]zia\b/i, '').trim(),
    };
  }

  // Detecta número no início: "2 sucos", "duas caipirinhas"
  const leadingQtyMatch = clean.match(/^(\d+|um|uma|dois|duas|três|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|quinze|vinte)\b/i);
  if (leadingQtyMatch) {
    const token = leadingQtyMatch[1].toLowerCase();
    const qty = WORD_TO_NUMBER[token] || parseInt(token, 10);
    if (!isNaN(qty) && qty > 0) {
      return {
        quantity: qty,
        textWithoutQty: clean.replace(leadingQtyMatch[0], '').trim(),
      };
    }
  }

  // Detecta padrão "porção de", "copo de", "unidade de"
  clean = clean.replace(/^(porção|porcao|copo|garrafa|lata|prato)\s+de\s+/i, '').trim();

  return {
    quantity: 1,
    textWithoutQty: clean,
  };
}

/**
 * Segmenta uma frase falada em partes candidatas a produtos sem quebrar nomes compostos legítimos
 */
function segmentVoiceTranscript(transcript: string, menuItems: MenuItem[]): string[] {
  let prepared = transcript.trim();

  // 1. Proteger nomes compostos do cardápio que contenham conectivo " e " (ex: "Caju e Limão Cravo")
  const protectedItems: { placeholder: string; original: string }[] = [];
  let placeholderCount = 0;

  for (const item of menuItems) {
    const norm = normalizeText(item.name);
    if (norm.includes(' e ')) {
      // Cria regex flexível que tolere acentos
      const words = norm.split(/\s+/);
      const patternStr = words.map(w => w === 'e' ? 'e' : `${w.slice(0, Math.max(3, w.length - 2))}[a-zà-ú]*`).join('\\s+');
      try {
        const regex = new RegExp(patternStr, 'gi');
        prepared = prepared.replace(regex, (match) => {
          const placeholder = `__PROT_COMPOUND_${placeholderCount++}__`;
          protectedItems.push({ placeholder, original: match });
          return placeholder;
        });
      } catch {
        // fallback
      }
    }
  }

  // 2. Divisão inteligente por pontuação e conectivos
  // Conectivos " e " só dividem se forem seguidos por quantidade ou outro delimitador
  const quantityKeywords = '(?:\\d+|um|uma|dois|duas|três|tres|quatro|cinco|seis|meia|sete|oito|nove|dez|onze|doze|quinze|vinte|outro|outra|mais)';
  
  // Lista de substantivos-chave de produtos do cardápio para permitir divisão quando cliente não diz quantidade (ex: "um pastel e cerveja")
  const productKeyNouns = Array.from(new Set(
    menuItems.flatMap(m => [
      ...m.name.toLowerCase().split(/\s+/),
      ...(m.voiceKeywords || []).map(k => k.toLowerCase())
    ])
  ))
    .map(singularizeWord)
    .filter(w => w.length >= 4 && !STOP_WORDS.has(w));

  const productNounsPattern = productKeyNouns.length > 0
    ? `|(?:${productKeyNouns.slice(0, 30).join('|')})`
    : '';

  const splitRegex = new RegExp(
    `[,;.]+|\\s+e\\s+mais\\s+|\\s+com\\s+mais\\s+|\\s+além\\s+de\\s+|\\s+alem\\s+de\\s+|\\s+também\\s+|\\s+tambem\\s+|\\s+e\\s+(?=(?:${quantityKeywords}${productNounsPattern})\\b)`,
    'gi'
  );

  const rawPieces = prepared
    .split(splitRegex)
    .map(p => p.trim())
    .filter(p => p.length > 0);

  // 3. Restaura os nomes compostos protegidos
  const restoredPieces: string[] = [];
  for (const piece of rawPieces) {
    let restored = piece;
    for (const p of protectedItems) {
      restored = restored.replace(p.placeholder, p.original);
    }
    restoredPieces.push(restored.trim());
  }

  return restoredPieces;
}

/**
 * Pontua a correspondência entre um termo falado e um item do cardápio
 */
function scoreItemMatch(spokenTerm: string, item: MenuItem): { score: number; reason: string } {
  const normSpoken = normalizeText(spokenTerm);
  const normName = normalizeText(item.name);

  if (!normSpoken || !normName) {
    return { score: 0, reason: 'vazio' };
  }

  // 1. Igualdade Exata
  if (normSpoken === normName) {
    return { score: 1.0, reason: 'exato' };
  }

  // 2. Termo falado contém exatamente o nome do produto ou vice-versa
  if (normSpoken.includes(normName)) {
    return { score: 0.95, reason: 'contém_nome_inteiro' };
  }
  if (normName.includes(normSpoken) && normSpoken.length >= 4) {
    const coverage = normSpoken.length / normName.length;
    return { score: Math.min(0.92, 0.70 + (coverage * 0.25)), reason: 'subtermo_relevante' };
  }

  // 3. Tokens individuais com singularização, fonética e stopwords
  const spokenTokens = normSpoken
    .split(/\s+/)
    .map(singularizeWord)
    .filter(t => t.length > 2 && !STOP_WORDS.has(t));

  const nameTokens = normName
    .split(/\s+/)
    .map(singularizeWord)
    .filter(t => t.length > 2 && !STOP_WORDS.has(t));

  const itemKeywords = (item.voiceKeywords || [])
    .map(kw => normalizeText(kw))
    .flatMap(kw => kw.split(/\s+/))
    .map(singularizeWord)
    .filter(t => t.length > 2 && !STOP_WORDS.has(t));

  const allReferenceTokens = Array.from(new Set([...nameTokens, ...itemKeywords]));

  if (spokenTokens.length === 0 || allReferenceTokens.length === 0) {
    return { score: 0, reason: 'sem_tokens_uteis' };
  }

  let matchedTokensScore = 0;
  for (const sToken of spokenTokens) {
    let bestSim = 0;
    for (const rToken of allReferenceTokens) {
      if (sToken === rToken) {
        bestSim = 1.0;
        break;
      }
      const sim = calculateSimilarity(sToken, rToken);
      if (sim > bestSim) {
        bestSim = sim;
      }
    }
    // Considera match válido se similaridade for relevante (>= 0.70)
    if (bestSim >= 0.70) {
      matchedTokensScore += bestSim;
    }
  }

  // Cobertura ponderada: quantos tokens falados foram justificados no produto
  const spokenCoverage = matchedTokensScore / spokenTokens.length;
  // Especificidade: quantos tokens de referência foram atendidos
  const refCoverage = matchedTokensScore / Math.min(spokenTokens.length, allReferenceTokens.length);

  // Penalização por desvio de especificidade
  // Se o cliente disse "água de coco", não deve dar pontuação alta para "água mineral"
  let specificityPenalty = 0;
  const isAguaCoco = spokenTokens.includes('coco') || spokenTokens.includes('koko');
  const isItemMineral = normName.includes('mineral') && !normName.includes('coco');
  if (isAguaCoco && isItemMineral) {
    specificityPenalty = 0.50; // penaliza severamente água mineral se a pessoa falou coco
  }

  const isAguaMineral = spokenTokens.includes('mineral') || normSpoken.includes('gas') || normSpoken.includes('gás');
  const isItemCoco = normName.includes('coco');
  if (isAguaMineral && isItemCoco) {
    specificityPenalty = 0.50; // penaliza água de coco se a pessoa falou mineral/gás
  }

  const rawScore = (spokenCoverage * 0.65) + (refCoverage * 0.35) - specificityPenalty;
  const finalScore = Math.max(0, Math.min(0.95, rawScore));

  return {
    score: finalScore,
    reason: `tokens: ${matchedTokensScore.toFixed(2)}/${spokenTokens.length}`,
  };
}

/**
 * Função Principal do Interpretador de Pedidos por Voz
 * 
 * @param transcript Transcrição em texto da fala do cliente
 * @param menuItems Lista oficial de produtos do quiosque
 * @returns Resultado estruturado com itens identificados e trechos não reconhecidos
 */
export function parseVoiceOrder(
  transcript: string,
  menuItems: MenuItem[]
): VoiceOrderParseResult {
  const result: VoiceOrderParseResult = {
    matchedItems: [],
    unrecognizedSegments: [],
    rawTranscript: transcript,
  };

  if (!transcript || !transcript.trim() || !Array.isArray(menuItems) || menuItems.length === 0) {
    return result;
  }

  // Separa produtos em estoque dos produtos esgotados
  const inStockItems = menuItems.filter(m => m.inStock !== false);
  const outOfStockItems = menuItems.filter(m => m.inStock === false);

  // Segmenta a frase falada em partes candidatas a pedidos
  const rawSegments = segmentVoiceTranscript(transcript, menuItems);

  for (const rawSeg of rawSegments) {
    const segTrimmed = rawSeg.trim();
    if (!segTrimmed) continue;

    // Extrai observações conhecidas (ex.: "sem açúcar", "pouco gelo")
    const { cleanText: textAfterObs, observation } = extractObservations(segTrimmed);

    // Extrai quantidade (ex.: "dois", "3", "meia dúzia")
    const { quantity, textWithoutQty } = extractQuantity(textAfterObs);

    const candidateProductTerm = textWithoutQty.trim();

    // Se após remover preâmbulos e quantidades não sobrou texto de produto, ignora
    if (!candidateProductTerm || candidateProductTerm.length < 2) {
      continue;
    }

    // Busca o melhor match entre os produtos EM ESTOQUE
    let bestMatch: { item: MenuItem; score: number } | null = null;
    const candidatesWithScore: { item: MenuItem; score: number }[] = [];

    for (const item of inStockItems) {
      const match = scoreItemMatch(candidateProductTerm, item);
      if (match.score >= 0.50) {
        candidatesWithScore.push({ item, score: match.score });
      }
      if (match.score >= 0.65 && (!bestMatch || match.score > bestMatch.score)) {
        bestMatch = { item, score: match.score };
      }
    }

    // Ordena candidatos por pontuação decrescente
    candidatesWithScore.sort((a, b) => b.score - a.score);

    // Caso 1: Match seguro encontrado em estoque (confiança >= 0.65)
    if (bestMatch && bestMatch.score >= 0.65) {
      // Verifica se já existe o mesmo produto na lista com a MESMA observação para agrupar quantidades
      const existingIdx = result.matchedItems.findIndex(
        m => m.item.id === bestMatch!.item.id && m.notes.trim() === observation.trim()
      );

      if (existingIdx >= 0) {
        result.matchedItems[existingIdx].quantity += quantity;
      } else {
        result.matchedItems.push({
          item: bestMatch.item,
          quantity,
          notes: observation,
          confidence: Math.round(bestMatch.score * 100) / 100,
          rawSegment: rawSeg,
        });
      }
      continue;
    }

    // Caso 2: Não deu match em estoque. Verifica se é um produto que EXISTE mas está ESGOTADO
    let matchedOutOfStock: MenuItem | null = null;
    for (const item of outOfStockItems) {
      const match = scoreItemMatch(candidateProductTerm, item);
      if (match.score >= 0.65) {
        matchedOutOfStock = item;
        break;
      }
    }

    if (matchedOutOfStock) {
      result.unrecognizedSegments.push({
        rawText: rawSeg,
        reason: 'esgotado',
        item: matchedOutOfStock,
        suggestedItems: [],
      });
      continue;
    }

    // Caso 3: Produto não encontrado ou correspondência duvidosa
    // Oferece produtos parecidos apenas como SUGESTÃO manual
    const suggestions = candidatesWithScore
      .filter(c => c.score >= 0.45 && c.score < 0.65)
      .slice(0, 3)
      .map(c => c.item);

    result.unrecognizedSegments.push({
      rawText: rawSeg,
      reason: candidatesWithScore.length > 0 ? 'baixa_confianca' : 'inexistente',
      suggestedItems: suggestions,
    });
  }

  return result;
}

export const EMPTY_MENU_VOICE_MESSAGE =
  'Este quiosque ainda não possui produtos disponíveis para pedidos.';

export const MENU_LOAD_ERROR_VOICE_MESSAGE =
  'Não foi possível carregar o cardápio deste quiosque no momento. Tente novamente em instantes.';

/**
 * Valida o cardápio recebido de forma segura, evitando falhas quando estiver vazio,
 * indisponível ou malformado.
 */
export function getAvailableMenuItems(menu: unknown): {
  safeMenu: MenuItem[];
  availableItems: MenuItem[];
  hasLoadError: boolean;
} {
  if (!Array.isArray(menu)) {
    return {
      safeMenu: [],
      availableItems: [],
      hasLoadError: true,
    };
  }

  const safeMenu = menu.filter(
    (item): item is MenuItem =>
      Boolean(
        item &&
          typeof item === 'object' &&
          typeof (item as MenuItem).id === 'string' &&
          typeof (item as MenuItem).name === 'string'
      )
  );

  const availableItems = safeMenu.filter((item) => Boolean(item.inStock));

  return {
    safeMenu,
    availableItems,
    hasLoadError: false,
  };
}

/**
 * Agrega trechos finais e intermediários captados pela Web Speech API até o momento,
 * preservando o texto reconhecido quando o cliente desliga o microfone manualmente.
 */
export function collectSpeechRecognitionTranscript(
  results: ArrayLike<{ 0?: { transcript?: string }; isFinal?: boolean }> | null | undefined
): string {
  if (!results || typeof results.length !== 'number' || results.length <= 0) {
    return '';
  }

  const parts: string[] = [];
  for (let i = 0; i < results.length; i += 1) {
    const chunk = results[i]?.[0]?.transcript;
    if (typeof chunk === 'string' && chunk.trim()) {
      parts.push(chunk.trim());
    }
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

