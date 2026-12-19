import { OrderItemEntry, UmbrellaSession } from '../data/kiosksData';

export const IN_PROGRESS_ORDER_STATUSES: ReadonlySet<OrderItemEntry['status']> = new Set([
  'Aguardando Aceite',
  'Aceite · Preparando',
  'Pronto para entrega',
  'Pronto para Entrega',
]);

/**
 * Deduplica pedidos pelo ID oficial do pedido, preservando a versão mais recente
 * recebida via polling ou atualização otimista.
 */
export function deduplicateOrders(orders: OrderItemEntry[] | undefined | null): OrderItemEntry[] {
  if (!Array.isArray(orders) || orders.length === 0) return [];
  const byId = new Map<string, OrderItemEntry>();
  for (const order of orders) {
    if (!order || !order.id) continue;
    byId.set(order.id, order);
  }
  return Array.from(byId.values());
}

/**
 * Verifica correspondência exata do número do guarda-sol (evitando falso positivo de #1 em #10).
 */
export function matchesUmbrellaNumber(order: OrderItemEntry, umbrellaNumber: number): boolean {
  if (typeof order.umbrellaNumber === 'number' && !Number.isNaN(order.umbrellaNumber)) {
    return order.umbrellaNumber === umbrellaNumber;
  }
  if (!order.orderedBy) return false;
  const regex = new RegExp(`#${umbrellaNumber}(?!\\d)`);
  return regex.test(order.orderedBy);
}

/**
 * Filtra pedidos pertencentes exclusivamente à comanda atualmente aberta no guarda-sol.
 */
export function getSessionScopedOrders(
  orders: OrderItemEntry[] | undefined | null,
  activeUmbrella: UmbrellaSession
): OrderItemEntry[] {
  if (!activeUmbrella || activeUmbrella.status === 'Livre') {
    return [];
  }

  const deduped = deduplicateOrders(orders);
  return deduped.filter((order) => {
    if (order.status === 'Arquivado') return false;
    if (!matchesUmbrellaNumber(order, activeUmbrella.umbrellaNumber)) return false;

    const orderSaleId = (order as OrderItemEntry & { activeSaleId?: string }).activeSaleId;
    if (activeUmbrella.activeSaleId && orderSaleId && orderSaleId !== activeUmbrella.activeSaleId) {
      return false;
    }

    return true;
  });
}

export function isOrderInProgressStatus(status: OrderItemEntry['status']): boolean {
  return IN_PROGRESS_ORDER_STATUSES.has(status);
}

/**
 * Retorna exclusivamente os pedidos em andamento da comanda atual (Aba Pedidos).
 * Exclui pedidos já entregues com PIN ('Entregue no Guarda-Sol'), negados ou arquivados.
 */
export function getClientInProgressOrders(
  orders: OrderItemEntry[] | undefined | null,
  activeUmbrella: UmbrellaSession
): OrderItemEntry[] {
  return getSessionScopedOrders(orders, activeUmbrella).filter((order) =>
    isOrderInProgressStatus(order.status)
  );
}

/**
 * Retorna exclusivamente os produtos efetivamente entregues e confirmados pelo PIN de 4 dígitos (Aba Comanda).
 * Não inclui pedidos aguardando aceite, em preparação, prontos para entrega, negados ou arquivados.
 */
export function getClientDeliveredOrders(
  orders: OrderItemEntry[] | undefined | null,
  activeUmbrella: UmbrellaSession
): OrderItemEntry[] {
  return getSessionScopedOrders(orders, activeUmbrella).filter(
    (order) => order.status === 'Entregue no Guarda-Sol'
  );
}

/**
 * Indica se a comanda ativa já possui ao menos um pedido confirmado no servidor
 * (não arquivado e não negado).
 */
export function hasConfirmedOrderForUmbrella(
  orders: OrderItemEntry[] | undefined | null,
  activeUmbrella: UmbrellaSession
): boolean {
  if (!activeUmbrella || activeUmbrella.status === 'Livre') return false;
  if (activeUmbrella.billClosing?.status === 'cobrado_concluido') return false;
  return getSessionScopedOrders(orders, activeUmbrella).some(
    (order) => order.status !== 'Arquivado' && order.status !== 'Negado · Produto Acabou'
  );
}

/**
 * Retorna o PIN aleatório da comanda somente se:
 * 1. A comanda estiver ativa e não finalizada;
 * 2. O código for um PIN numérico válido de 4 dígitos (nunca padrão/fictício);
 * 3. Houver ao menos um pedido confirmado para esta comanda.
 */
export function getDisplayableComandaPin(
  orders: OrderItemEntry[] | undefined | null,
  activeUmbrella: UmbrellaSession
): string | null {
  if (!hasConfirmedOrderForUmbrella(orders, activeUmbrella)) return null;
  const rawPin = String(activeUmbrella.securityCode || '').trim();
  return /^\d{4}$/.test(rawPin) ? rawPin : null;
}

/**
 * Mescla pedidos sincronizados do backend para um guarda-sol sem duplicação
 * e removendo pedidos obsoletos da sessão anterior deste guarda-sol.
 */
export function mergePolledClientOrders(
  currentKioskOrders: OrderItemEntry[],
  fetchedOrders: OrderItemEntry[],
  umbrellaNumber: number
): OrderItemEntry[] {
  const orderMap = new Map<string, OrderItemEntry>();

  for (const existing of currentKioskOrders) {
    if (!matchesUmbrellaNumber(existing, umbrellaNumber) && existing.status !== 'Arquivado') {
      orderMap.set(existing.id, existing);
    }
  }

  for (const fetched of fetchedOrders) {
    if (fetched.status === 'Arquivado') continue;
    const previousSame = currentKioskOrders.find(
      (cur) => cur.id === fetched.id && matchesUmbrellaNumber(cur, umbrellaNumber)
    );
    orderMap.set(fetched.id, {
      ...fetched,
      deliveryPin: fetched.deliveryPin || previousSame?.deliveryPin,
    });
  }

  return Array.from(orderMap.values());
}

/**
 * Remove pedidos locais de um guarda-sol quando a comanda é encerrada/liberada,
 * garantindo isolamento estrito caso uma nova comanda seja aberta depois.
 */
export function clearUmbrellaOrders(
  currentKioskOrders: OrderItemEntry[],
  umbrellaNumber: number
): OrderItemEntry[] {
  return deduplicateOrders(currentKioskOrders).filter(
    (order) => !matchesUmbrellaNumber(order, umbrellaNumber) && order.status !== 'Arquivado'
  );
}

export interface OrderGroupSummary {
  orderGroupId: string;
  primaryOrder: OrderItemEntry;
  items: OrderItemEntry[];
  activeItems: OrderItemEntry[];
  umbrellaNumber?: number;
  orderedBy: string;
  status: OrderItemEntry['status'];
  deliveryPin?: string;
  totalPrice: number;
  totalQuantity: number;
  estimatedMinutes: number;
  timestamp: string;
  createdAt?: number;
  acceptedAt?: string;
  readyAt?: string;
  deliveredAt?: string;
}

export function getOrderGroupKey(order: OrderItemEntry): string {
  return order.orderGroupId && order.orderGroupId.trim() ? order.orderGroupId.trim() : order.id;
}

function resolveGroupAggregateStatus(items: OrderItemEntry[]): OrderItemEntry['status'] {
  const nonDenied = items.filter((item) => item.status !== 'Negado · Produto Acabou');
  const pool = nonDenied.length > 0 ? nonDenied : items;

  if (pool.some((item) => item.status === 'Aguardando Aceite')) {
    return 'Aguardando Aceite';
  }
  if (pool.some((item) => item.status === 'Aceite · Preparando')) {
    return 'Aceite · Preparando';
  }
  if (
    pool.some(
      (item) => item.status === 'Pronto para entrega' || item.status === 'Pronto para Entrega'
    )
  ) {
    return 'Pronto para entrega';
  }
  if (pool.every((item) => item.status === 'Entregue no Guarda-Sol')) {
    return 'Entregue no Guarda-Sol';
  }
  if (items.every((item) => item.status === 'Negado · Produto Acabou')) {
    return 'Negado · Produto Acabou';
  }
  return pool[0]?.status || 'Aguardando Aceite';
}

export function groupOrdersByOrderGroup(orders: OrderItemEntry[]): OrderGroupSummary[] {
  const groups = new Map<string, OrderItemEntry[]>();
  const orderedKeys: string[] = [];

  for (const ord of deduplicateOrders(orders)) {
    const key = getOrderGroupKey(ord);
    const list = groups.get(key);
    if (list) {
      list.push(ord);
    } else {
      groups.set(key, [ord]);
      orderedKeys.push(key);
    }
  }

  return orderedKeys.map((key) => {
    const items = groups.get(key)!;
    const activeItems = items.filter((item) => item.status !== 'Negado · Produto Acabou');
    const billablePool = activeItems.length > 0 ? activeItems : items;
    const primaryOrder = activeItems[0] || items[0];
    const deliveryPin = activeItems.find((i) => i.deliveryPin)?.deliveryPin;
    const totalPrice = activeItems.reduce(
      (sum, item) => sum + Number(item.unitPrice || 0) * Number(item.quantity || 0),
      0
    );
    const totalQuantity = activeItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    const estimatedMinutes = billablePool.reduce(
      (maxMin, item) => Math.max(maxMin, Number(item.estimatedMinutes || 0)),
      0
    );

    let umbrellaNumber = primaryOrder.umbrellaNumber;
    if (!umbrellaNumber && primaryOrder.orderedBy) {
      const m = primaryOrder.orderedBy.match(/#(\d+)/);
      if (m) umbrellaNumber = parseInt(m[1], 10);
    }

    return {
      orderGroupId: key,
      primaryOrder,
      items,
      activeItems,
      umbrellaNumber,
      orderedBy: primaryOrder.orderedBy,
      status: resolveGroupAggregateStatus(items),
      deliveryPin,
      totalPrice,
      totalQuantity,
      estimatedMinutes,
      timestamp: primaryOrder.timestamp,
      createdAt: primaryOrder.createdAt,
      acceptedAt: billablePool.find((i) => i.acceptedAt)?.acceptedAt,
      readyAt: billablePool.find((i) => i.readyAt)?.readyAt,
      deliveredAt: billablePool.find((i) => i.deliveredAt)?.deliveredAt,
    };
  });
}
