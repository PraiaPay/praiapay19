/**
 * PRAIAPAY — Exportador de Relatórios Financeiros (CSV RFC-4180 e PDF 1.4 Nativo)
 *
 * - Zero dependências externas (mantém package-lock.json intacto e auditável).
 * - CSV UTF-8 com BOM para abertura direta no Excel PT-BR e neutralização de fórmulas.
 * - PDF 1.4 estruturado multi-página com codificação WinAnsi (suporte a acentos PT-BR e R$).
 * - Respeita integralmente os filtros aplicados na tela e identifica valores líquidos como estimativas.
 */

import type { FinancialReportSummary } from '../../data/kiosksData.js';
import {
  escapeCsvCell,
  formatPosModalityLabel,
  formatPaymentStatusLabel,
} from './financialMath.js';

function formatBrl(value: number): string {
  return `R$ ${Number(value || 0).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatPct(value: number): string {
  return `${Number(value || 0).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}%`;
}

function formatIsoDatePtBr(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || '').trim());
  if (!m) return String(isoDate || '');
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function formatTimestampPtBr(ms: number): string {
  try {
    return new Date(ms).toLocaleString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

export function buildFinancialCsv(report: FinancialReportSummary): string {
  const rows: string[] = [];
  const pushRow = (cells: unknown[]) => rows.push(cells.map(escapeCsvCell).join(';'));

  pushRow(['PRAIAPAY — RELATORIO FINANCEIRO DO QUIOSQUE']);
  pushRow(['Quiosque', `${report.kioskName} (${report.kioskId})`]);
  pushRow([
    'Periodo Consultado',
    `${formatIsoDatePtBr(report.startDate)} a ${formatIsoDatePtBr(report.endDate)}`,
  ]);
  pushRow(['Data de Geracao', formatTimestampPtBr(report.generatedAt)]);
  pushRow([
    'Filtros Ativos',
    `Modalidade: ${
      report.filters.modality ? formatPosModalityLabel(report.filters.modality) : 'Todas'
    } | Status: ${
      report.filters.status ? formatPaymentStatusLabel(report.filters.status) : 'Todos'
    }${report.filters.search ? ` | Comanda: ${report.filters.search}` : ''}`,
  ]);
  pushRow([]);

  pushRow(['TOTAIS CONSOLIDADOS (SOMENTE PAGAMENTOS CONFIRMADOS)']);
  pushRow(['Indicador', 'Valor']);
  pushRow(['Faturamento Bruto Recebido', formatBrl(report.totals.grossRevenue)]);
  pushRow(['Total de Taxas Estimadas das Operadoras', formatBrl(report.totals.estimatedFees)]);
  pushRow(['Faturamento Liquido Estimado', formatBrl(report.totals.estimatedNetRevenue)]);
  const commPctLabel = `${Number(report.totals.platformCommissionPercentage || 2).toLocaleString('pt-BR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}%`;
  pushRow([
    `Comissao do PraiaPay (${commPctLabel} sobre produtos)`,
    formatBrl(report.totals.platformCommissionAmount),
  ]);
  pushRow([
    'Base da Comissao do PraiaPay (Subtotal de Produtos)',
    formatBrl(report.totals.platformCommissionBaseSubtotal),
  ]);
  pushRow(['Quantidade de Pagamentos Confirmados', report.totals.transactionsCount]);
  pushRow(['Ticket Medio', formatBrl(report.totals.averageTicket)]);
  pushRow(['Pagamentos Pendentes (Qtd / Valor)', `${report.totals.pendingCount} / ${formatBrl(report.totals.pendingAmount)}`]);
  pushRow(['Pagamentos Cancelados (Qtd / Valor)', `${report.totals.cancelledCount} / ${formatBrl(report.totals.cancelledAmount)}`]);
  pushRow(['Pagamentos Estornados (Qtd / Valor)', `${report.totals.refundedCount} / ${formatBrl(report.totals.refundedAmount)}`]);
  pushRow([]);

  pushRow(['RESUMO POR MODALIDADE DE PAGAMENTO']);
  pushRow([
    'Modalidade',
    'Qtd Confirmados',
    'Valor Bruto',
    'Taxa Configurada (%)',
    'Taxa Media Aplicada (%)',
    'Taxas Estimadas',
    'Valor Liquido Estimado',
    'Participacao (%)',
    'Pendentes (Valor)',
    'Cancelados (Valor)',
    'Estornados (Valor)',
  ]);
  for (const m of report.byModality) {
    pushRow([
      m.label,
      m.confirmedCount,
      formatBrl(m.grossAmount),
      formatPct(m.configuredFeePercentage),
      formatPct(m.averageFeePercentage),
      formatBrl(m.feeAmount),
      formatBrl(m.netAmount),
      formatPct(m.sharePercent),
      formatBrl(m.pendingAmount),
      formatBrl(m.cancelledAmount),
      formatBrl(m.refundedAmount),
    ]);
  }
  pushRow([
    'TOTAL CONSOLIDADO',
    report.totals.transactionsCount,
    formatBrl(report.totals.grossRevenue),
    '-',
    '-',
    formatBrl(report.totals.estimatedFees),
    formatBrl(report.totals.estimatedNetRevenue),
    report.totals.grossRevenue > 0 ? formatPct(100) : formatPct(0),
    formatBrl(report.totals.pendingAmount),
    formatBrl(report.totals.cancelledAmount),
    formatBrl(report.totals.refundedAmount),
  ]);
  pushRow([]);

  pushRow(['HISTORICO DETALHADO DE PAGAMENTOS']);
  pushRow([
    'Data/Hora',
    'Comanda / Guarda-Sol',
    'Cliente',
    'Modalidade',
    'Status',
    'Valor Bruto',
    'Taxa Aplicada (%)',
    'Taxa Estimada',
    'Valor Liquido Estimado',
    'ID Transacao',
    'ID Recibo',
  ]);
  for (const tx of report.transactions) {
    pushRow([
      formatTimestampPtBr(tx.createdAt),
      `GS #${tx.umbrellaNumber}`,
      tx.customerName || 'Cliente',
      formatPosModalityLabel(tx.modality),
      formatPaymentStatusLabel(tx.status),
      formatBrl(tx.grossAmount),
      formatPct(tx.feePercentage),
      formatBrl(tx.feeAmount),
      formatBrl(tx.netAmount),
      tx.transactionRef || tx.id,
      tx.receiptId,
    ]);
  }
  pushRow([]);
  pushRow(['OBSERVACOES IMPORTANTES']);
  pushRow([
    'Valores liquidos sao estimativas calculadas com base nas taxas cadastradas no quiosque na data de cada pagamento.',
  ]);
  pushRow([report.totals.platformCommissionNote]);
  pushRow([report.totals.serviceFeeNote]);

  return `\uFEFF${rows.join('\r\n')}`;
}

/**
 * Converte string Unicode para bytes compatíveis com WinAnsiEncoding (ISO-8859-1 / cp1252 subset)
 * escapando caracteres reservados de strings PDF (`\`, `(`, `)`).
 */
function encodePdfWinAnsi(text: string): string {
  const sanitized = String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[–—]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/•/g, '-')
    .replace(/·/g, '-')
    .replace(/…/g, '...');

  let out = '';
  for (let i = 0; i < sanitized.length; i++) {
    const code = sanitized.charCodeAt(i);
    if (code === 0x5c) {
      out += '\\\\';
    } else if (code === 0x28) {
      out += '\\(';
    } else if (code === 0x29) {
      out += '\\)';
    } else if (code >= 0x20 && code <= 0x7e) {
      out += sanitized[i];
    } else if (code >= 0xa0 && code <= 0xff) {
      out += `\\${code.toString(8).padStart(3, '0')}`;
    } else {
      out += ' ';
    }
  }
  return out;
}

function truncateText(text: string, maxLen: number): string {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 2))}..`;
}

export function buildFinancialPdfBuffer(report: FinancialReportSummary): Buffer {
  // Página A4 retrato: 595 x 842 pt
  const pageWidth = 595;
  const pageHeight = 842;
  const marginX = 36;
  const contentWidth = pageWidth - marginX * 2;

  const pageStreams: string[] = [];
  let cmds: string[] = [];
  let y = pageHeight - 40;

  const flushPage = () => {
    if (cmds.length > 0) {
      pageStreams.push(cmds.join('\n'));
      cmds = [];
    }
    y = pageHeight - 48;
  };

  const ensureSpace = (needed: number) => {
    if (y - needed < 48) {
      flushPage();
    }
  };

  const drawText = (
    text: string,
    x: number,
    yPos: number,
    size: number,
    bold = false,
    r = 0.06,
    g = 0.09,
    b = 0.16
  ) => {
    const fontKey = bold ? '/F2' : '/F1';
    cmds.push(
      `BT ${fontKey} ${size} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg ${x.toFixed(1)} ${yPos.toFixed(1)} Td (${encodePdfWinAnsi(text)}) Tj ET`
    );
  };

  const drawRect = (
    x: number,
    yBottom: number,
    w: number,
    h: number,
    fillRgb: [number, number, number],
    strokeRgb?: [number, number, number]
  ) => {
    cmds.push(
      `${fillRgb[0].toFixed(3)} ${fillRgb[1].toFixed(3)} ${fillRgb[2].toFixed(3)} rg ${x.toFixed(1)} ${yBottom.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re ${strokeRgb ? 'B' : 'f'}`
    );
    if (strokeRgb) {
      cmds.push(
        `0.6 w ${strokeRgb[0].toFixed(3)} ${strokeRgb[1].toFixed(3)} ${strokeRgb[2].toFixed(3)} RG ${x.toFixed(1)} ${yBottom.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re S`
      );
    }
  };

  const drawLine = (x1: number, y1: number, x2: number, y2: number) => {
    cmds.push(`0.5 w 0.800 0.835 0.880 RG ${x1.toFixed(1)} ${y1.toFixed(1)} m ${x2.toFixed(1)} ${y2.toFixed(1)} l S`);
  };

  // Cabeçalho institucional
  drawRect(marginX, y - 54, contentWidth, 56, [0.059, 0.090, 0.165]);
  drawText('PRAIAPAY - RELATÓRIO FINANCEIRO', marginX + 14, y - 20, 14, true, 1, 1, 1);
  drawText(
    `Quiosque: ${truncateText(report.kioskName, 44)} (${report.kioskId})`,
    marginX + 14,
    y - 35,
    9,
    false,
    0.85,
    0.90,
    0.96
  );
  drawText(
    `Período: ${formatIsoDatePtBr(report.startDate)} a ${formatIsoDatePtBr(report.endDate)}   |   Gerado em: ${formatTimestampPtBr(report.generatedAt)}`,
    marginX + 14,
    y - 47,
    8,
    false,
    0.72,
    0.80,
    0.90
  );
  y -= 68;

  // Linha de filtros
  const filterText = `Filtros: Modalidade=${
    report.filters.modality ? formatPosModalityLabel(report.filters.modality) : 'Todas'
  } | Status=${
    report.filters.status ? formatPaymentStatusLabel(report.filters.status) : 'Todos'
  }${report.filters.search ? ` | Comanda=${report.filters.search}` : ''}`;
  drawText(filterText, marginX, y, 8, false, 0.30, 0.35, 0.42);
  y -= 18;

  // Cards consolidados (3 + 2 colunas simples)
  const cardW = (contentWidth - 16) / 3;
  const kpisTop = [
    { label: 'FATURAMENTO BRUTO', value: formatBrl(report.totals.grossRevenue), rgb: [0.94, 0.97, 1] as [number, number, number] },
    { label: 'TAXAS ESTIMADAS', value: formatBrl(report.totals.estimatedFees), rgb: [1, 0.97, 0.92] as [number, number, number] },
    { label: 'LÍQUIDO ESTIMADO', value: formatBrl(report.totals.estimatedNetRevenue), rgb: [0.93, 0.99, 0.96] as [number, number, number] },
  ];
  kpisTop.forEach((kpi, idx) => {
    const x = marginX + idx * (cardW + 8);
    drawRect(x, y - 40, cardW, 42, kpi.rgb, [0.80, 0.84, 0.88]);
    drawText(kpi.label, x + 8, y - 14, 7, true, 0.30, 0.35, 0.42);
    drawText(kpi.value, x + 8, y - 31, 12, true, 0.06, 0.09, 0.16);
  });
  y -= 50;

  const commPctLabelPdf = `${Number(report.totals.platformCommissionPercentage || 2).toLocaleString('pt-BR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}%`;
  const cardW2 = (contentWidth - 24) / 4;
  const kpisSub = [
    {
      label: `COMISSÃO DO PRAIAPAY (${commPctLabelPdf})`,
      value: formatBrl(report.totals.platformCommissionAmount),
      sub: `Base produtos: ${formatBrl(report.totals.platformCommissionBaseSubtotal)}`,
      rgb: [0.93, 0.95, 1.0] as [number, number, number],
      stroke: [0.65, 0.72, 0.92] as [number, number, number],
    },
    {
      label: 'PAGAMENTOS CONFIRMADOS',
      value: String(report.totals.transactionsCount),
      rgb: [0.97, 0.98, 0.99] as [number, number, number],
      stroke: [0.85, 0.87, 0.90] as [number, number, number],
    },
    {
      label: 'TICKET MÉDIO',
      value: formatBrl(report.totals.averageTicket),
      rgb: [0.97, 0.98, 0.99] as [number, number, number],
      stroke: [0.85, 0.87, 0.90] as [number, number, number],
    },
    {
      label: 'PEND. / CANC. / EST.',
      value: `${report.totals.pendingCount} / ${report.totals.cancelledCount} / ${report.totals.refundedCount}`,
      rgb: [0.97, 0.98, 0.99] as [number, number, number],
      stroke: [0.85, 0.87, 0.90] as [number, number, number],
    },
  ];
  kpisSub.forEach((kpi, idx) => {
    const x = marginX + idx * (cardW2 + 8);
    drawRect(x, y - 38, cardW2, 38, kpi.rgb, kpi.stroke);
    drawText(kpi.label, x + 7, y - 11, 5.8, true, 0.30, 0.35, 0.44);
    drawText(kpi.value, x + 7, y - 25, 9.5, true, 0.06, 0.09, 0.16);
    if (kpi.sub) {
      drawText(kpi.sub, x + 7, y - 34, 5.8, false, 0.32, 0.38, 0.50);
    }
  });
  y -= 50;

  // Tabela por modalidade
  drawText('RESUMO POR MODALIDADE DE PAGAMENTO', marginX, y, 9.5, true);
  y -= 10;
  drawRect(marginX, y - 16, contentWidth, 17, [0.91, 0.94, 0.97]);
  drawText('Modalidade', marginX + 6, y - 11, 7.5, true);
  drawText('Qtd', marginX + 100, y - 11, 7.5, true);
  drawText('Bruto', marginX + 135, y - 11, 7.5, true);
  drawText('Taxa %', marginX + 218, y - 11, 7.5, true);
  drawText('Taxas Est.', marginX + 268, y - 11, 7.5, true);
  drawText('Líquido Est.', marginX + 350, y - 11, 7.5, true);
  drawText('Partic.', marginX + 440, y - 11, 7.5, true);
  drawText('Canc/Est', marginX + 485, y - 11, 7.5, true);
  y -= 19;

  for (const m of report.byModality) {
    ensureSpace(18);
    drawText(m.label, marginX + 6, y - 10, 7.5, true);
    drawText(String(m.confirmedCount), marginX + 100, y - 10, 7.5);
    drawText(formatBrl(m.grossAmount), marginX + 135, y - 10, 7.5);
    drawText(formatPct(m.configuredFeePercentage), marginX + 218, y - 10, 7.5);
    drawText(formatBrl(m.feeAmount), marginX + 268, y - 10, 7.5);
    drawText(formatBrl(m.netAmount), marginX + 350, y - 10, 7.5);
    drawText(formatPct(m.sharePercent), marginX + 440, y - 10, 7.5);
    drawText(
      `${m.cancelledCount}/${m.refundedCount}`,
      marginX + 485,
      y - 10,
      7.5
    );
    drawLine(marginX, y - 14, marginX + contentWidth, y - 14);
    y -= 16;
  }

  // Linha de total consolidado
  drawRect(marginX, y - 15, contentWidth, 17, [0.93, 0.96, 0.99]);
  drawText('TOTAL CONSOLIDADO', marginX + 6, y - 10, 7.5, true);
  drawText(String(report.totals.transactionsCount), marginX + 100, y - 10, 7.5, true);
  drawText(formatBrl(report.totals.grossRevenue), marginX + 135, y - 10, 7.5, true);
  drawText('-', marginX + 218, y - 10, 7.5, true);
  drawText(formatBrl(report.totals.estimatedFees), marginX + 268, y - 10, 7.5, true);
  drawText(formatBrl(report.totals.estimatedNetRevenue), marginX + 350, y - 10, 7.5, true);
  drawText(report.totals.grossRevenue > 0 ? '100,00%' : '0,00%', marginX + 440, y - 10, 7.5, true);
  drawText(
    `${report.totals.cancelledCount}/${report.totals.refundedCount}`,
    marginX + 485,
    y - 10,
    7.5,
    true
  );
  y -= 28;

  // Nota de independência financeira
  drawText(
    '* Valores líquidos são estimativas com base nas taxas configuradas no quiosque no momento de cada pagamento.',
    marginX,
    y,
    7,
    false,
    0.35,
    0.40,
    0.47
  );
  y -= 10;
  drawText(
    `* Comissão do PraiaPay (${commPctLabelPdf} sobre ${formatBrl(report.totals.platformCommissionBaseSubtotal)} em produtos = ${formatBrl(report.totals.platformCommissionAmount)}) e taxa opcional de serviço (10%) permanecem independentes.`,
    marginX,
    y,
    6.8,
    false,
    0.35,
    0.40,
    0.47
  );
  y -= 22;

  // Histórico detalhado
  ensureSpace(40);
  drawText(
    `HISTÓRICO DETALHADO DE PAGAMENTOS (${report.transactions.length} registro(s))`,
    marginX,
    y,
    9.5,
    true
  );
  y -= 10;

  const drawTxHeader = () => {
    drawRect(marginX, y - 15, contentWidth, 16, [0.91, 0.94, 0.97]);
    drawText('Data/Hora', marginX + 4, y - 10, 7, true);
    drawText('Comanda', marginX + 86, y - 10, 7, true);
    drawText('Modalidade', marginX + 132, y - 10, 7, true);
    drawText('Status', marginX + 195, y - 10, 7, true);
    drawText('Bruto', marginX + 258, y - 10, 7, true);
    drawText('Taxa%', marginX + 324, y - 10, 7, true);
    drawText('Taxa Est.', marginX + 368, y - 10, 7, true);
    drawText('Líquido Est.', marginX + 432, y - 10, 7, true);
    y -= 18;
  };

  drawTxHeader();

  if (report.transactions.length === 0) {
    drawText(
      'Nenhum pagamento encontrado para os filtros selecionados.',
      marginX + 6,
      y - 10,
      8,
      false,
      0.40,
      0.45,
      0.52
    );
    y -= 18;
  } else {
    for (const tx of report.transactions) {
      if (y - 18 < 48) {
        flushPage();
        drawTxHeader();
      }
      drawText(truncateText(formatTimestampPtBr(tx.createdAt), 16), marginX + 4, y - 9, 6.8);
      drawText(`GS #${tx.umbrellaNumber}`, marginX + 86, y - 9, 6.8, true);
      drawText(truncateText(formatPosModalityLabel(tx.modality), 12), marginX + 132, y - 9, 6.8);
      drawText(truncateText(formatPaymentStatusLabel(tx.status), 11), marginX + 195, y - 9, 6.8);
      drawText(formatBrl(tx.grossAmount), marginX + 258, y - 9, 6.8);
      drawText(formatPct(tx.feePercentage), marginX + 324, y - 9, 6.8);
      drawText(formatBrl(tx.feeAmount), marginX + 368, y - 9, 6.8);
      drawText(formatBrl(tx.netAmount), marginX + 432, y - 9, 6.8);
      drawLine(marginX, y - 13, marginX + contentWidth, y - 13);
      y -= 14.5;
    }
  }

  flushPage();

  // Adiciona rodapé de paginação em cada página
  const totalPages = pageStreams.length;
  const finalizedStreams = pageStreams.map((stream, index) => {
    const footer = `BT /F1 7 Tf 0.450 0.490 0.550 rg ${marginX.toFixed(1)} 24.0 Td (${encodePdfWinAnsi(
      `PraiaPay · ${truncateText(report.kioskName, 40)} · Página ${index + 1} de ${totalPages}`
    )}) Tj ET`;
    return `${stream}\n${footer}`;
  });

  // Monta objetos PDF 1.4
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const catalogObjId = addObj(''); // preenchido após criar pages
  const pagesObjId = addObj(''); // preenchido após criar page objects
  const fontRegularId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  const pageIds: number[] = [];
  for (const stream of finalizedStreams) {
    const byteLen = Buffer.byteLength(stream, 'latin1');
    const contentId = addObj(`<< /Length ${byteLen} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesObjId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogObjId - 1] = `<< /Type /Catalog /Pages ${pagesObjId} 0 R >>`;
  objects[pagesObjId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogObjId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'latin1');
}
