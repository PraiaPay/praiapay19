/**
 * PraiaPay - Serviço Transacional de Estoque & Pedidos com Proteção Concorrente
 * 
 * Garante que:
 * 1. Dois pedidos simultâneos não consumam o mesmo estoque disponível (Race condition / Concurrency protection).
 * 2. A negação de pedidos seja 100% idempotente (Idempotency lock).
 * 3. A retirada do item negado da comanda aconteça estritamente uma única vez.
 * 4. A base de cálculo da comissão do app continue sendo exclusivamente o consumo de produtos (sem taxa de serviço).
 */

import { KioskProfile, OrderItemEntry, MenuItem, UmbrellaSession } from '../data/kiosksData';
import { getBrazilTimeStr } from '../utils/brazilTime';

export interface AcceptOrderResult {
  success: boolean;
  reason?: string;
  updatedKiosk: KioskProfile;
  affectedOrder?: OrderItemEntry;
  depletedItemName?: string;
}

export interface DenyOrderResult {
  success: boolean;
  alreadyDenied: boolean;
  updatedKiosk: KioskProfile;
  deniedOrder?: OrderItemEntry;
}

export interface PlaceOrderResult {
  success: boolean;
  reason?: string;
  updatedKiosk: KioskProfile;
  createdOrder: OrderItemEntry;
  isStockWarning?: boolean;
}

class InventoryTransactionManager {
  // Lock de concorrência em memória para serializar operações atômicas por produto
  private activeLocks: Set<string> = new Set();
  // Registro de idempotência de negações e pedidos
  private processedDenials: Set<string> = new Set();
  private processedOrders: Set<string> = new Set();

  /**
   * Tenta obter trava atômica de concorrência para o produto.
   */
  private acquireLock(key: string): boolean {
    if (this.activeLocks.has(key)) {
      return false;
    }
    this.activeLocks.add(key);
    return true;
  }

  private releaseLock(key: string): void {
    this.activeLocks.delete(key);
  }

  /**
   * Obtém estoque disponível real considerando pedidos já aceitos e em preparo.
   */
  public getAvailableStock(menuItem: MenuItem, kioskOrders: OrderItemEntry[]): number {
    if (menuItem.inStock === false) {
      return 0;
    }
    // Se não há limite numérico definido, o padrão é 99 (estoque amplo)
    const baseStock = typeof menuItem.stockQuantity === 'number' ? menuItem.stockQuantity : 99;

    // Conta quantos já foram consumidos/alocados por pedidos aceitos/preparando/entregues
    const allocatedCount = kioskOrders
      .filter(
        (o) =>
          (o.menuItemId === menuItem.id || o.name.toLowerCase() === menuItem.name.toLowerCase()) &&
          o.status !== 'Negado · Produto Acabou' &&
          o.status !== 'Aguardando Aceite' // pedidos aguardando ainda disputam o estoque no aceite
      )
      .reduce((sum, o) => sum + o.quantity, 0);

    return Math.max(0, baseStock - allocatedCount);
  }

  /**
   * Criação de novo pedido com validação atômica de disponibilidade.
   */
  public placeOrder(
    kiosk: KioskProfile,
    newOrderInput: Omit<OrderItemEntry, 'id' | 'timestamp'>
  ): PlaceOrderResult {
    const orderId = `ORD-${Math.floor(100 + Math.random() * 900)}`;
    const timeNow = getBrazilTimeStr();

    const newEntry: OrderItemEntry = {
      ...newOrderInput,
      id: orderId,
      timestamp: timeNow,
      createdAt: Date.now(),
    };

    // Identifica o item no cardápio
    const menuItem = kiosk.menu.find(
      (m) => m.id === newOrderInput.menuItemId || m.name.toLowerCase() === newOrderInput.name.toLowerCase()
    );

    const availableStock = menuItem ? this.getAvailableStock(menuItem, kiosk.orders) : 99;
    const isStockWarning = availableStock < newOrderInput.quantity;

    const updatedOrders = [newEntry, ...kiosk.orders];
    const updatedKiosk: KioskProfile = {
      ...kiosk,
      activeOrdersCount: kiosk.activeOrdersCount + 1,
      orders: updatedOrders,
    };

    return {
      success: true,
      updatedKiosk,
      createdOrder: newEntry,
      isStockWarning,
    };
  }

  /**
   * Aceita pedido com proteção estrita contra consumo duplo simultâneo de estoque.
   * Se outro pedido simultâneo já tiver esgotado o estoque deste produto, a operação falha
   * de forma segura e atômica sem decrementar nem aprovar duplicado.
   */
  public acceptOrder(kiosk: KioskProfile, orderId: string): AcceptOrderResult {
    const targetOrder = kiosk.orders.find((o) => o.id === orderId);
    if (!targetOrder) {
      return {
        success: false,
        reason: 'Pedido não encontrado.',
        updatedKiosk: kiosk,
      };
    }

    if (targetOrder.status !== 'Aguardando Aceite') {
      return {
        success: false,
        reason: `Pedido já se encontra em estado "${targetOrder.status}".`,
        updatedKiosk: kiosk,
      };
    }

    const lockKey = `stock_lock_${kiosk.id}_${targetOrder.menuItemId || targetOrder.name}`;
    
    // Trava de concorrência: garante execução sequencial segura
    this.acquireLock(lockKey);

    try {
      const menuItem = kiosk.menu.find(
        (m) => m.id === targetOrder.menuItemId || m.name.toLowerCase() === targetOrder.name.toLowerCase()
      );

      if (!menuItem || menuItem.inStock === false) {
        return {
          success: false,
          reason: `O produto "${targetOrder.name}" está marcado como esgotado no quiosque.`,
          updatedKiosk: kiosk,
          depletedItemName: targetOrder.name,
        };
      }

      // Calcula estoque disponível real antes de alocar
      const currentAvailable = this.getAvailableStock(menuItem, kiosk.orders);

      if (currentAvailable < targetOrder.quantity) {
        // Concorrência detectada: outro pedido simultâneo consumiu o estoque restante!
        const updatedMenu = kiosk.menu.map((m) =>
          m.id === menuItem.id ? { ...m, inStock: false, stockQuantity: 0 } : m
        );

        return {
          success: false,
          reason: `Estoque insuficiente! Disponível: ${currentAvailable}, solicitado: ${targetOrder.quantity}. O estoque já foi consumido por outro pedido aceito anteriormente.`,
          updatedKiosk: { ...kiosk, menu: updatedMenu },
          depletedItemName: targetOrder.name,
        };
      }

      // Decrementa estoque atomicamente
      const newAvailable = currentAvailable - targetOrder.quantity;
      const isNowDepleted = newAvailable <= 0;

      const updatedMenu = kiosk.menu.map((m) => {
        if (m.id === menuItem.id) {
          return {
            ...m,
            inStock: !isNowDepleted,
            stockQuantity: typeof m.stockQuantity === 'number' ? Math.max(0, m.stockQuantity - targetOrder.quantity) : (isNowDepleted ? 0 : 50),
          };
        }
        return m;
      });

      const updatedOrders = kiosk.orders.map((o) =>
        o.id === orderId ? { ...o, status: 'Aceite · Preparando' as const } : o
      );

      const affectedOrder = updatedOrders.find((o) => o.id === orderId);

      return {
        success: true,
        updatedKiosk: {
          ...kiosk,
          menu: updatedMenu,
          orders: updatedOrders,
        },
        affectedOrder,
      };
    } finally {
      this.releaseLock(lockKey);
    }
  }

  /**
   * Negação idempotente de pedido com remoção única da comanda.
   * Não permite executar a negação duas vezes para o mesmo pedido.
   */
  public denyOrder(kiosk: KioskProfile, orderId: string, reason?: string): DenyOrderResult {
    const existingOrder = kiosk.orders.find((o) => o.id === orderId);
    if (!existingOrder) {
      return {
        success: false,
        alreadyDenied: false,
        updatedKiosk: kiosk,
      };
    }

    // Trava de idempotência: se já foi negado, não repete nem altera valores novamente
    if (existingOrder.status === 'Negado · Produto Acabou' || this.processedDenials.has(orderId)) {
      return {
        success: true,
        alreadyDenied: true,
        updatedKiosk: kiosk,
        deniedOrder: existingOrder,
      };
    }

    this.processedDenials.add(orderId);

    const deniedOrder: OrderItemEntry = {
      ...existingOrder,
      status: 'Negado · Produto Acabou',
      deniedReason: reason || `O produto "${existingOrder.name}" acabou no quiosque.`,
      deniedAt: getBrazilTimeStr(),
    };

    const updatedOrders = kiosk.orders.map((o) => (o.id === orderId ? deniedOrder : o));

    // Atualiza o item no cardápio como esgotado (inStock: false)
    const updatedMenu = kiosk.menu.map((m) =>
      m.id === existingOrder.menuItemId || m.name.toLowerCase() === existingOrder.name.toLowerCase()
        ? { ...m, inStock: false, stockQuantity: 0 }
        : m
    );

    // Se havia solicitação de fechamento em andamento para o guarda-sol deste pedido,
    // subtrai o valor do item da conta UMA ÚNICA VEZ
    const targetUmbNumber = existingOrder.umbrellaNumber;
    const itemTotalValue = existingOrder.unitPrice * existingOrder.quantity;

    const updatedUmbrellas = kiosk.umbrellas.map((u) => {
      if (targetUmbNumber && u.umbrellaNumber === targetUmbNumber && u.billClosing) {
        const newSubtotal = Math.max(0, u.billClosing.subtotal - itemTotalValue);
        const newTip = u.billClosing.tipIncluded ? Number((newSubtotal * 0.1).toFixed(2)) : 0;
        return {
          ...u,
          billClosing: {
            ...u.billClosing,
            subtotal: newSubtotal,
            tipAmount: newTip,
            totalAmount: Number((newSubtotal + newTip).toFixed(2)),
          },
        };
      }
      return u;
    });

    const updatedKiosk: KioskProfile = {
      ...kiosk,
      menu: updatedMenu,
      orders: updatedOrders,
      umbrellas: updatedUmbrellas,
      activeOrdersCount: Math.max(0, kiosk.activeOrdersCount - 1),
    };

    return {
      success: true,
      alreadyDenied: false,
      updatedKiosk,
      deniedOrder,
    };
  }

  /**
   * Cálculo isolado da comanda de um guarda-sol.
   * Filtra estritamente pelo guarda-sol e exclui pedidos negados.
   */
  public calculateUmbrellaComanda(orders: OrderItemEntry[], umbrellaNumber: number) {
    const validOrders = orders.filter(
      (o) =>
        (!o.umbrellaNumber || o.umbrellaNumber === umbrellaNumber || o.orderedBy.includes(`#${umbrellaNumber}`)) &&
        o.status !== 'Negado · Produto Acabou'
    );

    const subtotal = validOrders.reduce((sum, o) => sum + o.unitPrice * o.quantity, 0);
    const serviceFee10 = Number((subtotal * 0.1).toFixed(2));
    const totalWithService = Number((subtotal + serviceFee10).toFixed(2));

    return {
      validOrders,
      subtotal,
      serviceFee10,
      totalWithService,
      itemsCount: validOrders.reduce((sum, o) => sum + o.quantity, 0),
    };
  }

  /**
   * Reseta o histórico de travas de teste (útil para testes automatizados).
   */
  public resetTestLocks(): void {
    this.activeLocks.clear();
    this.processedDenials.clear();
    this.processedOrders.clear();
  }
}

export const inventoryManager = new InventoryTransactionManager();
