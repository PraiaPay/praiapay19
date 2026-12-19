/**
 * PRAIAPAY — Módulo Centralizado de Data e Hora Brasileira (Fuso Horário Oficial: America/Sao_Paulo)
 * 
 * Este utilitário padroniza a formatação e extração de data e hora em todo o ecossistema PraiaPay,
 * garantindo alinhamento estrito com o horário de Brasília (UTC-3), tanto no frontend quanto no backend.
 */

export const BRAZIL_TIMEZONE = 'America/Sao_Paulo';

/**
 * Retorna o horário formatado em "HH:mm" (24h) no fuso America/Sao_Paulo.
 * Aceita Date, timestamp numérico em milissegundos ou assume o momento atual.
 */
export function getBrazilTimeStr(input: Date | number = new Date()): string {
  const d = typeof input === 'number' ? new Date(input) : input;
  if (isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('pt-BR', {
    timeZone: BRAZIL_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * Retorna o horário com segundos "HH:mm:ss" no fuso America/Sao_Paulo.
 */
export function getBrazilTimeWithSecondsStr(input: Date | number = new Date()): string {
  const d = typeof input === 'number' ? new Date(input) : input;
  if (isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('pt-BR', {
    timeZone: BRAZIL_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/**
 * Retorna a data no formato ISO brasileiro "YYYY-MM-DD" considerando estritamente
 * o fuso America/Sao_Paulo (evita virada antecipada às 21h que o toISOString UTC causa).
 */
export function getBrazilDateStr(input: Date | number = new Date()): string {
  const d = typeof input === 'number' ? new Date(input) : input;
  if (isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BRAZIL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * Retorna a data no formato brasileiro visual "DD/MM/YYYY".
 */
export function getBrazilDisplayDateStr(input: Date | number = new Date()): string {
  const d = typeof input === 'number' ? new Date(input) : input;
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('pt-BR', {
    timeZone: BRAZIL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

/**
 * Retorna data e hora completas no formato "DD/MM/YYYY HH:mm" no fuso America/Sao_Paulo.
 */
export function getBrazilDateTimeStr(input: Date | number = new Date()): string {
  const d = typeof input === 'number' ? new Date(input) : input;
  if (isNaN(d.getTime())) return '';
  const dateStr = getBrazilDisplayDateStr(d);
  const timeStr = getBrazilTimeStr(d);
  return `${dateStr} às ${timeStr}`;
}

/**
 * Converte de forma resiliente um timestamp ou string legada para o horário de São Paulo "HH:mm".
 * - Se `createdAt` numérico estiver disponível e válido, converte no fuso America/Sao_Paulo.
 * - Caso contrário, utiliza a string prévia como fallback seguro, sem corromper dados antigos.
 */
export function formatOrderTime(createdAt?: number | string | null, fallbackStr?: string | null): string {
  if (typeof createdAt === 'number' && !isNaN(createdAt) && createdAt > 0) {
    return getBrazilTimeStr(createdAt);
  }
  if (typeof createdAt === 'string') {
    const parsed = Number(createdAt);
    if (!isNaN(parsed) && parsed > 1000000000) {
      return getBrazilTimeStr(parsed);
    }
  }
  return fallbackStr || '';
}

/**
 * Formata data e hora para registros e comprovantes (ex.: finalização de comanda).
 */
export function formatReceiptDateTime(finalizedAt?: number | string | null, fallbackDateStr?: string | null): string {
  if (typeof finalizedAt === 'number' && !isNaN(finalizedAt) && finalizedAt > 0) {
    return getBrazilDateTimeStr(finalizedAt);
  }
  if (typeof finalizedAt === 'string') {
    const parsed = Number(finalizedAt);
    if (!isNaN(parsed) && parsed > 1000000000) {
      return getBrazilDateTimeStr(parsed);
    }
  }
  return fallbackDateStr || '';
}
