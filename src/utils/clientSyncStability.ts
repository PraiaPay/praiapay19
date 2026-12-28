import type { KioskProfile, OrderItemEntry, UmbrellaSession } from '../data/kiosksData';
import type { QrEntryContext } from './pwaEntryContext';
import { isBillClosingLockedStatus } from '../server/utils/financialMath';
import { clearUmbrellaOrders, matchesUmbrellaNumber, mergePolledClientOrders } from './clientOrderSelectors';

/**
 * Comparação estrutural determinística e segura (sem depender da ordem das chaves)
 * para evitar atualizações de estado React quando o polling retorna dados idênticos.
 */
export function areJsonValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!areJsonValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);

  // Trata chaves com valor undefined como equivalentes a chaves ausentes
  let nonUndefinedCountA = 0;
  for (const key of keysA) {
    if (objA[key] !== undefined) {
      nonUndefinedCountA += 1;
      if (!areJsonValuesEqual(objA[key], objB[key])) return false;
    }
  }

  let nonUndefinedCountB = 0;
  for (const key of keysB) {
    if (objB[key] !== undefined) {
      nonUndefinedCountB += 1;
    }
  }

  return nonUndefinedCountA === nonUndefinedCountB;
}

/**
 * Compara o contexto de entrada de QR Code ignorando apenas `capturedAt`,
 * impedindo que eventos de focus/pageshow/visibilitychange gerem novos objetos
 * e re-renderizações globais desnecessárias.
 */
export function hasSameQrContext(
  a: QrEntryContext | null | undefined,
  b: QrEntryContext | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    (a.qrToken ?? '') === (b.qrToken ?? '') &&
    (a.kioskId ?? '') === (b.kioskId ?? '') &&
    (a.umbrellaNumber ?? 0) === (b.umbrellaNumber ?? 0) &&
    (a.sourcePath ?? '') === (b.sourcePath ?? '') &&
    (a.sourceSearch ?? '') === (b.sourceSearch ?? '')
  );
}

/**
 * Guarda monotônica para sincronização da comanda ativa e pedidos do cliente.
 * Impede que respostas atrasadas/fora de ordem de polls antigos sobrescrevam
 * dados mais recentes ou mutações recém-confirmadas (check-in, pedido, fechamento, PIN).
 */
export class MonotonicComandaSyncGuard {
  private seq = 0;
  private latestAppliedSeq = 0;
  private mutationBarrierSeq = 0;

  startSync(): number {
    this.seq += 1;
    return this.seq;
  }

  markMutation(): number {
    this.seq += 1;
    this.mutationBarrierSeq = this.seq;
    if (this.seq > this.latestAppliedSeq) {
      this.latestAppliedSeq = this.seq;
    }
    return this.seq;
  }

  canApply(syncSeq: number): boolean {
    if (syncSeq < this.mutationBarrierSeq) return false;
    return syncSeq > this.latestAppliedSeq;
  }

  commitIfLatest(syncSeq: number): boolean {
    if (!this.canApply(syncSeq)) return false;
    this.latestAppliedSeq = syncSeq;
    return true;
  }

  reset(): void {
    this.latestAppliedSeq = 0;
    this.mutationBarrierSeq = 0;
  }
}

const VALID_PIN_REGEX = /^\d{4}$/;

/**
 * Preserva campos sensíveis/exclusivos da sessão do cliente (PIN da comanda, vínculo do dispositivo,
 * provas de verificação e fechamento definitivo aceito) quando uma resposta parcial ou sanitizada
 * (ex.: GET /api/kiosks/:id autenticado como operador no modo split) chega para o mesmo guarda-sol.
 */
export function preserveClientUmbrellaFields(
  existing: UmbrellaSession | undefined,
  incoming: UmbrellaSession,
  currentDeviceId: string
): UmbrellaSession {
  if (!existing) return incoming;
  if (incoming.status === 'Livre') return incoming;

  const isSameActiveSession =
    existing.status !== 'Livre' &&
    existing.umbrellaNumber === incoming.umbrellaNumber &&
    (!existing.activeSaleId || !incoming.activeSaleId || existing.activeSaleId === incoming.activeSaleId);

  if (!isSameActiveSession) {
    return incoming;
  }

  const isExistingOwnedByClient = Boolean(
    existing.registeredDeviceId && existing.registeredDeviceId === currentDeviceId
  );

  // Nunca permite que um DTO sanitizado (securityCode: '') apague o PIN já liberado para esta comanda
  const existingPin = String(existing.securityCode || '').trim();
  const incomingPin = String(incoming.securityCode || '').trim();
  const preservedSecurityCode = VALID_PIN_REGEX.test(incomingPin)
    ? incomingPin
    : VALID_PIN_REGEX.test(existingPin) && (isExistingOwnedByClient || !incoming.registeredDeviceId)
      ? existingPin
      : incoming.securityCode;

  // Preserva vínculo do dispositivo titular quando o payload de operador omite registeredDeviceId
  const preservedDeviceId =
    incoming.registeredDeviceId || (isExistingOwnedByClient ? existing.registeredDeviceId : undefined);
  const preservedDeviceLabel =
    incoming.registeredDeviceLabel || (isExistingOwnedByClient ? existing.registeredDeviceLabel : undefined);

  // Preserva provas locais de verificação omitidas por sanitização HTTP
  const preservedPhoneProof =
    incoming.customerPhoneVerificationProof || existing.customerPhoneVerificationProof;
  const preservedEmailProof =
    incoming.customerEmailVerificationProof || existing.customerEmailVerificationProof;

  // Nunca deixa um fechamento já aceito/bloqueado regredir para um estado anterior ou vazio
  const existingClosingLocked = isBillClosingLockedStatus(existing.billClosing?.status);
  const incomingClosingLocked = isBillClosingLockedStatus(incoming.billClosing?.status);
  const preservedBillClosing =
    existingClosingLocked && !incomingClosingLocked
      ? existing.billClosing
      : incoming.billClosing;

  const merged: UmbrellaSession = {
    ...incoming,
    securityCode: preservedSecurityCode,
    ...(preservedDeviceId ? { registeredDeviceId: preservedDeviceId } : {}),
    ...(preservedDeviceLabel ? { registeredDeviceLabel: preservedDeviceLabel } : {}),
    ...(preservedPhoneProof ? { customerPhoneVerificationProof: preservedPhoneProof } : {}),
    ...(preservedEmailProof ? { customerEmailVerificationProof: preservedEmailProof } : {}),
    ...(preservedBillClosing !== undefined ? { billClosing: preservedBillClosing } : {}),
  };

  return areJsonValuesEqual(existing, merged) ? existing : merged;
}

/**
 * Preserva `deliveryPin` nos pedidos ativos do cliente quando um polling de operador
 * (que nunca recebe `deliveryPin` do servidor) atualiza a lista de pedidos no modo split.
 * Mantém a referência exata do array/itens quando nada mudou.
 */
export function preserveClientOrderPins(
  existingOrders: OrderItemEntry[],
  incomingOrders: OrderItemEntry[]
): OrderItemEntry[] {
  if (incomingOrders.length === 0 && existingOrders.length === 0) {
    return existingOrders;
  }

  const existingById = new Map<string, OrderItemEntry>();
  for (const ord of existingOrders) {
    if (ord?.id) existingById.set(ord.id, ord);
  }

  let anyChanged = incomingOrders.length !== existingOrders.length;
  const nextOrders = incomingOrders.map((incoming, idx) => {
    const prev = incoming?.id ? existingById.get(incoming.id) : undefined;
    const prevSaleId = (prev as (OrderItemEntry & { activeSaleId?: string }) | undefined)?.activeSaleId;
    const incomingSaleId = (incoming as OrderItemEntry & { activeSaleId?: string }).activeSaleId;
    const isSameSale =
      !prev ||
      ((!prevSaleId || !incomingSaleId || prevSaleId === incomingSaleId) &&
        (!prev.orderGroupId || !incoming.orderGroupId || prev.orderGroupId === incoming.orderGroupId));
    const shouldKeepPin =
      prev &&
      isSameSale &&
      !incoming.deliveryPin &&
      Boolean(prev.deliveryPin) &&
      incoming.status !== 'Entregue no Guarda-Sol' &&
      incoming.status !== 'Negado · Produto Acabou' &&
      incoming.status !== 'Arquivado';

    const candidate = shouldKeepPin ? { ...incoming, deliveryPin: prev.deliveryPin } : incoming;

    if (prev && areJsonValuesEqual(prev, candidate)) {
      if (existingOrders[idx] !== prev) anyChanged = true;
      return prev;
    }

    anyChanged = true;
    return candidate;
  });

  return anyChanged ? nextOrders : existingOrders;
}

/**
 * Atualiza um quiosque com o retorno público de GET /api/kiosks/:id (sem token de operador),
 * preservando integralmente comandas, pedidos, atendentes e chamados da sessão do cliente.
 * Retorna exatamente a mesma referência se nenhum campo público mudou.
 */
export function mergeKioskPublicMetadata(
  existingKiosk: KioskProfile,
  publicKiosk: KioskProfile
): KioskProfile {
  const nextMenu =
    Array.isArray(publicKiosk.menu) && publicKiosk.menu.length > 0
      ? areJsonValuesEqual(existingKiosk.menu ?? [], publicKiosk.menu)
        ? (existingKiosk.menu ?? [])
        : publicKiosk.menu
      : (existingKiosk.menu ?? []);

  const merged: KioskProfile = {
    ...existingKiosk,
    ...publicKiosk,
    menu: nextMenu,
    umbrellas: existingKiosk.umbrellas ?? [],
    orders: existingKiosk.orders ?? [],
    attendants: existingKiosk.attendants ?? [],
    pendingAttendantCalls: existingKiosk.pendingAttendantCalls ?? [],
    inProgressAttendantCalls: existingKiosk.inProgressAttendantCalls ?? [],
  };

  return areJsonValuesEqual(existingKiosk, merged) ? existingKiosk : merged;
}

export interface MergeClientComandaSyncParams {
  kiosk: KioskProfile;
  umbrella: UmbrellaSession;
  currentDeviceId: string;
  transferredFromUmbrellaNumber?: number | null;
  fetchedOrders?: OrderItemEntry[] | null;
  saleChanged?: boolean;
}

/**
 * Aplica de forma atômica o estado da comanda ativa e os pedidos sincronizados do cliente
 * dentro do KioskProfile correspondente.
 * Se nenhum dado mudou estruturalmente, retorna a MESMA referência de `kiosk` para impedir
 * re-renderizações e piscadas na tela do cliente.
 */
export function mergeClientUmbrellaAndOrdersIntoKiosk(
  params: MergeClientComandaSyncParams
): KioskProfile {
  const {
    kiosk,
    umbrella,
    currentDeviceId,
    transferredFromUmbrellaNumber,
    fetchedOrders,
    saleChanged = false,
  } = params;

  const umbNum = umbrella.umbrellaNumber;
  const prevUmbrellaNum =
    transferredFromUmbrellaNumber && transferredFromUmbrellaNumber !== umbNum
      ? transferredFromUmbrellaNumber
      : null;

  const umbrellas = kiosk.umbrellas ?? [];
  const exists = umbrellas.some((u) => u.umbrellaNumber === umbNum);

  let umbrellasChanged = !exists;
  const updatedUmbrellas = exists
    ? umbrellas.map((u) => {
        if (u.umbrellaNumber === umbNum) {
          const next = preserveClientUmbrellaFields(u, umbrella, currentDeviceId);
          if (next !== u) umbrellasChanged = true;
          return next;
        }
        if (prevUmbrellaNum && u.umbrellaNumber === prevUmbrellaNum && u.status !== 'Livre') {
          umbrellasChanged = true;
          return {
            ...u,
            status: 'Livre' as const,
            customerName: '',
            customerPhone: '',
            securityCode: '',
            activeSaleId: undefined,
            billClosing: undefined,
          };
        }
        return u;
      })
    : [
        umbrella,
        ...umbrellas.map((u) => {
          if (prevUmbrellaNum && u.umbrellaNumber === prevUmbrellaNum && u.status !== 'Livre') {
            umbrellasChanged = true;
            return {
              ...u,
              status: 'Livre' as const,
              customerName: '',
              customerPhone: '',
              securityCode: '',
              activeSaleId: undefined,
              billClosing: undefined,
            };
          }
          return u;
        }),
      ];

  const currentOrders = kiosk.orders ?? [];
  let nextOrders = currentOrders;

  if (prevUmbrellaNum) {
    let transferredAny = false;
    const mapped = currentOrders.map((o) => {
      const orderSaleId = (o as { activeSaleId?: string }).activeSaleId;
      if (
        o.umbrellaNumber === prevUmbrellaNum &&
        o.status !== 'Arquivado' &&
        (!umbrella.activeSaleId || !orderSaleId || orderSaleId === umbrella.activeSaleId)
      ) {
        transferredAny = true;
        return { ...o, umbrellaNumber: umbNum };
      }
      return o;
    });
    if (transferredAny) nextOrders = mapped;
  }

  if (umbrella.status === 'Livre') {
    const cleared = clearUmbrellaOrders(nextOrders, umbNum);
    if (!areJsonValuesEqual(currentOrders, cleared)) {
      nextOrders = cleared;
    } else {
      nextOrders = currentOrders;
    }
  } else if (Array.isArray(fetchedOrders)) {
    const baseOrders = saleChanged ? clearUmbrellaOrders(nextOrders, umbNum) : nextOrders;
    const cleanFetched = fetchedOrders.filter((o) => o.status !== 'Arquivado');
    const mergedOrders = mergePolledClientOrders(baseOrders, cleanFetched, umbNum);
    if (!areJsonValuesEqual(currentOrders, mergedOrders)) {
      nextOrders = mergedOrders;
    } else {
      nextOrders = currentOrders;
    }
  }

  const ordersChanged = nextOrders !== currentOrders;
  if (!umbrellasChanged && !ordersChanged) {
    return kiosk;
  }

  return {
    ...kiosk,
    umbrellas: umbrellasChanged ? updatedUmbrellas : umbrellas,
    orders: ordersChanged ? nextOrders : currentOrders,
  };
}
