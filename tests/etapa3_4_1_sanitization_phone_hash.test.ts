/**
 * PRAIAPAY — Testes Automatizados da Etapa 3.4.1
 * Saneamento de Dados Residuais e Identificação Segura do Titular por phone_hash
 *
 * Escopo validado (SQLite + PostgreSQL isolados):
 * 1. finalizeBillClosing limpa integralmente todos os dados pessoais e residuais em umbrellas,
 *    remove delivery_pin_attempts e limpa delivery_pin_code/delivery_pin_hash dos pedidos encerrados
 *    sem afetar pedidos ativos de outros guarda-sóis e preservando registros financeiros.
 * 2. confirmZeroConsumptionClosing limpa todos os dados residuais em umbrellas,
 *    remove delivery_pin_attempts e limpa PINs residuais dos pedidos negados/cancelados.
 * 3. releaseUmbrella limpa coordinates, e-mail, provas, dispositivo, códigos, card_token/card_brand,
 *    phone_hash e delivery_pin_attempts/delivery_pin_code.
 * 4. Pedidos ativos preservam fluxo normal de entrega por PIN até confirmação ou encerramento.
 * 5. phone_hash é gravado em umbrellas (enquanto ocupada) e em orders (preservado no histórico)
 *    para identificação segura do titular sem exposição nas respostas HTTP.
 * 6. Migração 010 (PostgreSQL) e atualização de esquema SQLite são 100% idempotentes,
 *    sem perda de dados, fazendo backfill e saneamento retroativo sem comprometer pedidos ativos.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { serverVerificationService } from '../src/server/serverVerificationService.js';
import { sanitizeUmbrellaForHttp } from '../src/server/utils/sensitiveRedaction.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { runPendingMigrations, resolveDefaultMigrationsDirectory } from '../src/db/migrator.js';

function hashPhoneDigits(phone: string): string {
  return crypto.createHash('sha256').update(phone.replace(/\D/g, '')).digest('hex');
}

function assertUmbrellaRowSanitized(row: any, contextLabel: string) {
  assert.ok(row, `${contextLabel}: linha do guarda-sol deve existir`);
  assert.equal(row.status, 'Livre', `${contextLabel}: status deve ser Livre`);
  assert.equal(row.customer_name, null, `${contextLabel}: customer_name deve ser NULL`);
  assert.equal(row.customer_phone, null, `${contextLabel}: customer_phone deve ser NULL`);
  assert.equal(row.phone_hash, null, `${contextLabel}: phone_hash deve ser NULL quando Livre`);
  assert.equal(row.security_code, null, `${contextLabel}: security_code deve ser NULL`);
  assert.equal(row.registered_device_id, null, `${contextLabel}: registered_device_id deve ser NULL`);
  assert.equal(row.registered_device_label, null, `${contextLabel}: registered_device_label deve ser NULL`);
  assert.equal(row.card_brand, null, `${contextLabel}: card_brand deve ser NULL`);
  assert.equal(row.card_last4, '', `${contextLabel}: card_last4 deve ser vazio`);
  assert.equal(row.card_token, null, `${contextLabel}: card_token deve ser NULL`);
  assert.equal(Number(row.card_token_verified || 0), 0, `${contextLabel}: card_token_verified deve ser 0`);
  assert.equal(Number(row.location_enabled || 0), 0, `${contextLabel}: location_enabled deve ser 0`);
  assert.equal(row.coordinates, null, `${contextLabel}: coordinates deve ser NULL`);
  assert.equal(row.check_in_time, null, `${contextLabel}: check_in_time deve ser NULL`);
  assert.equal(Number(row.customer_phone_verified || 0), 0, `${contextLabel}: customer_phone_verified deve ser 0`);
  assert.equal(row.customer_phone_proof, null, `${contextLabel}: customer_phone_proof deve ser NULL`);
  assert.equal(row.customer_email, null, `${contextLabel}: customer_email deve ser NULL`);
  assert.equal(Number(row.customer_email_verified || 0), 0, `${contextLabel}: customer_email_verified deve ser 0`);
  assert.equal(row.customer_email_proof, null, `${contextLabel}: customer_email_proof deve ser NULL`);
  assert.equal(row.bill_closing, null, `${contextLabel}: bill_closing deve ser NULL`);
  assert.equal(row.active_sale_id, null, `${contextLabel}: active_sale_id deve ser NULL`);
  assert.ok(row.umbrella_id, `${contextLabel}: umbrella_id permanente deve ser preservado`);
  assert.ok(row.qr_code_hash, `${contextLabel}: qr_code_hash permanente deve ser preservado`);
}

async function seedKioskAndMenu(storage: SqliteOperationsStorage | PostgresOperationsStorage, kioskId: string) {
  await storage.createKiosk({
    id: kioskId,
    code: 'SAN-01',
    name: 'Quiosque Saneamento LGPD',
    legalName: 'Saneamento LTDA',
    documentNumber: '12.345.678/0001-90',
    beach: 'Praia do Futuro',
    city: 'Fortaleza',
    state: 'CE',
    region: 'Nordeste',
    phone: '(85) 99999-0000',
    managerName: 'Gerente LGPD',
    totalUmbrellas: 10,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    avgWaitMinutes: 10,
    monthlyRevenue: 0,
    monthlyGrowthPercent: 0,
    targetGrowthPercent: 10,
    monetizationModel: 'percentage',
    fixedMonthlyFee: 0,
    commissionPercentage: 2.0,
    rating: 5.0,
    managerPin: '1234',
  } as any);

  const item = await storage.addMenuItem(kioskId, {
    name: 'Água de Coco Gelada',
    category: 'Bebidas',
    description: 'Coco verde natural',
    price: 12.0,
    prepTimeMinutes: 5,
    inStock: true,
    stockQuantity: 50,
  });

  return { item };
}

async function runAdapterTests(
  adapterName: 'SQLite' | 'PostgreSQL',
  storage: SqliteOperationsStorage | PostgresOperationsStorage,
  rawQuery: {
    getUmbrellaRow: (kioskId: string, umbrellaNumber: number) => Promise<any>;
    getOrdersByUmbrella: (kioskId: string, umbrellaNumber: number) => Promise<any[]>;
    getOrderById: (orderId: string) => Promise<any>;
    getPinAttemptsCount: (kioskId: string, umbrellaNumber: number) => Promise<number>;
    seedPinAttempt: (kioskId: string, umbrellaNumber: number) => Promise<void>;
    seedUmbrellaExtras: (kioskId: string, umbrellaNumber: number) => Promise<void>;
    getDailyClosingsCount: (kioskId: string) => Promise<number>;
  }
) {
  console.log(`\n▶ Executando suíte Etapa 3.4.1 no adaptador ${adapterName}...`);
  const kioskId = `kiosk_san_${adapterName.toLowerCase()}_${Date.now()}`;
  const { item } = await seedKioskAndMenu(storage, kioskId);

  const phone1 = '(21) 98888-1111';
  const hash1 = hashPhoneDigits(phone1);
  const phoneProof1 = serverVerificationService.generateServerToken('cliente', '1', 'phone', hash1, '(21) 9****-1111', Date.now());
  const emailProof1 = serverVerificationService.generateServerToken('cliente', '1', 'email', 'emailhash1', 'c***@praia.com', Date.now());

  const phone2 = '(21) 97777-2222';
  const hash2 = hashPhoneDigits(phone2);
  const phoneProof2 = serverVerificationService.generateServerToken('cliente', '2', 'phone', hash2, '(21) 9****-2222', Date.now());

  // -------------------------------------------------------------------------
  // CENÁRIO A: Guarda-sol #1 com comanda paga (finalizeBillClosing) + Guarda-sol #2 ativo
  // -------------------------------------------------------------------------
  await storage.openComandaAtomic({
    kioskId,
    umbrellaNumber: 1,
    customerName: 'Maria Titular',
    customerPhone: phone1,
    securityCode: '4567',
    peopleCount: 3,
    limitMode: 'total',
    spendingLimit: 400,
    customerPhoneProof: phoneProof1,
    customerEmail: 'maria@exemplo.com.br',
    customerEmailProof: emailProof1,
    registeredDeviceId: 'dev_maria_iphone',
    registeredDeviceLabel: 'iPhone de Maria',
  });
  await rawQuery.seedUmbrellaExtras(kioskId, 1);

  // Guarda-sol #2 permanece ativo durante o encerramento do #1
  await storage.openComandaAtomic({
    kioskId,
    umbrellaNumber: 2,
    customerName: 'João Ativo',
    customerPhone: phone2,
    securityCode: '1122',
    peopleCount: 2,
    limitMode: 'per_person',
    spendingLimit: 150,
    customerPhoneProof: phoneProof2,
    registeredDeviceId: 'dev_joao_android',
    registeredDeviceLabel: 'Android de João',
  });

  // Verifica phone_hash persistido em umbrellas enquanto ocupada e ausente nos DTOs HTTP
  const umb1Occupied = await rawQuery.getUmbrellaRow(kioskId, 1);
  assert.equal(umb1Occupied.phone_hash, hash1, `${adapterName}: umbrellas.phone_hash deve ser gravado no check-in`);
  assert.equal(await storage.getUmbrellaPhoneHash(kioskId, 1), hash1, `${adapterName}: getUmbrellaPhoneHash consistente`);
  const umb1Dto = await storage.getUmbrella(kioskId, 1);
  assert.ok(umb1Dto);
  assert.equal((umb1Dto as any).phoneHash, undefined, `${adapterName}: DTO de umbrella não expõe phoneHash`);
  assert.equal((sanitizeUmbrellaForHttp(umb1Dto) as any).phoneHash, undefined, `${adapterName}: sanitizeUmbrellaForHttp não expõe phoneHash`);

  // Cria 2 pedidos no Guarda-sol #1 (1 entregue com PIN, 1 pendente/pronto sem confirmar entrega ainda) e 1 ativo no #2
  const ord1Delivered = (await storage.placeOrder({
    kioskId,
    umbrellaNumber: 1,
    menuItemId: item.id,
    quantity: 1,
    orderedVia: 'Teclado',
    clientRequestId: `req_1a_${Date.now()}`,
  })).order;

  const ord1PendingPin = (await storage.placeOrder({
    kioskId,
    umbrellaNumber: 1,
    menuItemId: item.id,
    quantity: 1,
    orderedVia: 'Voz',
    clientRequestId: `req_1b_${Date.now()}`,
  })).order;

  const ord2Active = (await storage.placeOrder({
    kioskId,
    umbrellaNumber: 2,
    menuItemId: item.id,
    quantity: 2,
    orderedVia: 'Teclado',
    clientRequestId: `req_2a_${Date.now()}`,
  })).order;

  // Verifica que orders gravou phone_hash sem expor no DTO
  const ord1DbBefore = await rawQuery.getOrderById(ord1Delivered.id);
  assert.equal(ord1DbBefore.phone_hash, hash1, `${adapterName}: orders.phone_hash deve ser gravado em placeOrder`);
  assert.equal((ord1Delivered as any).phoneHash, undefined, `${adapterName}: Order DTO não expõe phoneHash`);

  // Avança pedido #1a para Pronto e confirma recebimento com PIN (fluxo legítimo ativo)
  await storage.updateOrderStatus({ kioskId, orderId: ord1Delivered.id, newStatus: 'Pronto para entrega' });
  const deliveredRes = await storage.confirmOrderReceipt({
    kioskId,
    orderId: ord1Delivered.id,
    pin: ord1Delivered.deliveryPin!,
    clientUmbrellaNumber: 1,
  });
  assert.equal(deliveredRes.status, 'Entregue no Guarda-Sol');
  const ord1DeliveredDb = await rawQuery.getOrderById(ord1Delivered.id);
  assert.equal(ord1DeliveredDb.delivery_pin_code, null, `${adapterName}: PIN limpo após entrega`);

  // Conclui entrega do segundo pedido do GS #1 antes de solicitar fechamento (regra: sem pedidos em aberto)
  await storage.updateOrderStatus({ kioskId, orderId: ord1PendingPin.id, newStatus: 'Pronto para entrega' });
  await storage.confirmOrderReceipt({
    kioskId,
    orderId: ord1PendingPin.id,
    pin: ord1PendingPin.deliveryPin!,
    clientUmbrellaNumber: 1,
  });

  // Simula tentativa residual em delivery_pin_attempts para #1 e #2
  await rawQuery.seedPinAttempt(kioskId, 1);
  await rawQuery.seedPinAttempt(kioskId, 2);

  // Finaliza conta do Guarda-sol #1
  await storage.requestBillClosing({
    kioskId,
    umbrellaNumber: 1,
    peopleCount: 2,
    tipIncluded: true,
    paymentMethod: 'card_100',
  });
  await storage.finalizeBillClosing({
    kioskId,
    umbrellaNumber: 1,
    paymentEntries: [{ modality: 'pix', amount: 26.4 }],
    posAmountReceived: 26.4,
    posDifference: 0,
    closedByAttendantId: 'att_1',
    closedByAttendantName: 'Carlos',
  });

  // Valida saneamento completo do Guarda-sol #1
  const umb1Freed = await rawQuery.getUmbrellaRow(kioskId, 1);
  assertUmbrellaRowSanitized(umb1Freed, `${adapterName} finalizeBillClosing GS1`);
  assert.equal(await rawQuery.getPinAttemptsCount(kioskId, 1), 0, `${adapterName}: delivery_pin_attempts do GS1 deve ser removido`);

  // Valida pedidos do GS1: arquivados, sem delivery_pin_code/hash, mas phone_hash preservado!
  const gs1Orders = await rawQuery.getOrdersByUmbrella(kioskId, 1);
  assert.equal(gs1Orders.length, 2);
  for (const o of gs1Orders) {
    assert.equal(o.status, 'Arquivado', `${adapterName}: pedido ${o.id} deve estar Arquivado`);
    assert.equal(o.delivery_pin_code, null, `${adapterName}: delivery_pin_code do pedido encerrado deve ser NULL`);
    assert.equal(o.delivery_pin_hash, null, `${adapterName}: delivery_pin_hash do pedido encerrado deve ser NULL`);
    assert.equal(Number(o.failed_delivery_pin_attempts || 0), 0);
    assert.equal(Number(o.delivery_pin_locked_until || 0), 0);
    assert.equal(o.phone_hash, hash1, `${adapterName}: orders.phone_hash preservado para identificação LGPD`);
  }

  // Valida integridade financeira e que GS2 ativo NÃO foi afetado
  assert.equal(await rawQuery.getDailyClosingsCount(kioskId), 1, `${adapterName}: daily_closings preservado`);
  const receipt1 = await storage.getLatestClosedReceipt({ kioskId, umbrellaNumber: 1, phoneHash: hash1 });
  assert.ok(receipt1, `${adapterName}: recibo fechado preservado`);
  const ord2After = await rawQuery.getOrderById(ord2Active.id);
  assert.equal(ord2After.status, 'Aguardando Aceite', `${adapterName}: pedido ativo de outro guarda-sol preservado`);
  assert.equal(ord2After.delivery_pin_code, ord2Active.deliveryPin, `${adapterName}: PIN do pedido ativo do GS2 preservado`);
  assert.equal(await rawQuery.getPinAttemptsCount(kioskId, 2), 1, `${adapterName}: delivery_pin_attempts do GS2 não foi removido`);

  // Nova abertura no GS1 não herda dispositivo/label/e-mail anterior
  const phone3 = '(21) 96666-3333';
  const hash3 = hashPhoneDigits(phone3);
  const phoneProof3 = serverVerificationService.generateServerToken('cliente', '1', 'phone', hash3, '(21) 9****-3333', Date.now());
  const umb1Reopened = await storage.openComandaAtomic({
    kioskId,
    umbrellaNumber: 1,
    customerName: 'Novo Ocupante',
    customerPhone: phone3,
    securityCode: '7788',
    peopleCount: 1,
    limitMode: 'total',
    spendingLimit: 100,
    customerPhoneProof: phoneProof3,
    // Sem registeredDeviceId nem customerEmail
  });
  assert.equal(umb1Reopened.registeredDeviceId, undefined, `${adapterName}: não herda deviceId anterior após liberação`);
  assert.equal(umb1Reopened.registeredDeviceLabel, undefined, `${adapterName}: não herda deviceLabel anterior após liberação`);

  // -------------------------------------------------------------------------
  // CENÁRIO B: releaseUmbrella limpa coordinates, e-mail, device, provas e PINs
  // -------------------------------------------------------------------------
  const ord3Denied = (await storage.placeOrder({
    kioskId,
    umbrellaNumber: 1,
    menuItemId: item.id,
    quantity: 1,
    orderedVia: 'Teclado',
    clientRequestId: `req_denied_${Date.now()}`,
  })).order;

  await storage.updateOrderStatus({
    kioskId,
    orderId: ord3Denied.id,
    newStatus: 'Negado · Produto Acabou',
    deniedReason: 'Esgotado',
  });
  const ord3DeniedDb = await rawQuery.getOrderById(ord3Denied.id);
  assert.equal(ord3DeniedDb.delivery_pin_code, null, `${adapterName}: pedido negado limpa delivery_pin_code`);
  assert.equal(ord3DeniedDb.delivery_pin_hash, null, `${adapterName}: pedido negado limpa delivery_pin_hash`);

  await rawQuery.seedUmbrellaExtras(kioskId, 1);
  await rawQuery.seedPinAttempt(kioskId, 1);

  await storage.releaseUmbrella({ kioskId, umbrellaNumber: 1 });
  const umb1AfterRelease = await rawQuery.getUmbrellaRow(kioskId, 1);
  assertUmbrellaRowSanitized(umb1AfterRelease, `${adapterName} releaseUmbrella GS1`);
  assert.equal(await rawQuery.getPinAttemptsCount(kioskId, 1), 0, `${adapterName}: releaseUmbrella remove delivery_pin_attempts`);

  // -------------------------------------------------------------------------
  // CENÁRIO C: confirmZeroConsumptionClosing limpa todos os resíduos e PINs
  // -------------------------------------------------------------------------
  const phone4 = '(21) 95555-4444';
  const hash4 = hashPhoneDigits(phone4);
  const phoneProof4 = serverVerificationService.generateServerToken('cliente', '4', 'phone', hash4, '(21) 9****-4444', Date.now());
  const emailProof4 = serverVerificationService.generateServerToken('cliente', '4', 'email', 'emailhash4', 'z***@praia.com', Date.now());

  await storage.openComandaAtomic({
    kioskId,
    umbrellaNumber: 4,
    customerName: 'Cliente Zero Consumo',
    customerPhone: phone4,
    securityCode: '3344',
    peopleCount: 2,
    limitMode: 'per_person',
    spendingLimit: 120,
    customerPhoneProof: phoneProof4,
    customerEmail: 'zero@exemplo.com.br',
    customerEmailProof: emailProof4,
    registeredDeviceId: 'dev_zero_4',
    registeredDeviceLabel: 'Galaxy Zero',
  });
  await rawQuery.seedUmbrellaExtras(kioskId, 4);
  await rawQuery.seedPinAttempt(kioskId, 4);

  // Pedido negado no GS4 (permite encerramento sem consumo, mas possui delivery_pin se criado antes)
  const ord4Denied = (await storage.placeOrder({
    kioskId,
    umbrellaNumber: 4,
    menuItemId: item.id,
    quantity: 1,
    orderedVia: 'Teclado',
    clientRequestId: `req_4_denied_${Date.now()}`,
  })).order;
  await storage.updateOrderStatus({ kioskId, orderId: ord4Denied.id, newStatus: 'Negado · Produto Acabou' });

  await storage.requestZeroConsumptionClosing({
    kioskId,
    umbrellaNumber: 4,
    registeredDeviceId: 'dev_zero_4',
  });

  const att = await storage.createAttendant(kioskId, {
    name: 'Atendente Zero',
    role: 'atendente',
    pin: '2222',
    performedByOperatorId: 'mgr',
  });
  await storage.confirmZeroConsumptionClosing({
    kioskId,
    umbrellaNumber: 4,
    attendantId: att.id,
    attendantName: att.name,
    deviceId: 'pos_1',
  });

  const umb4AfterZero = await rawQuery.getUmbrellaRow(kioskId, 4);
  assertUmbrellaRowSanitized(umb4AfterZero, `${adapterName} confirmZeroConsumptionClosing GS4`);
  assert.equal(await rawQuery.getPinAttemptsCount(kioskId, 4), 0, `${adapterName}: delivery_pin_attempts do GS4 removido`);
  const ord4Db = await rawQuery.getOrderById(ord4Denied.id);
  assert.equal(ord4Db.status, 'Arquivado');
  assert.equal(ord4Db.delivery_pin_code, null);
  assert.equal(ord4Db.phone_hash, hash4);

  // Verifica que GS2 pedido ativo continua entregável com seu PIN original após todos os encerramentos de #1 e #4!
  await storage.updateOrderStatus({ kioskId, orderId: ord2Active.id, newStatus: 'Pronto para entrega' });
  const ord2Delivered = await storage.confirmOrderReceipt({
    kioskId,
    orderId: ord2Active.id,
    pin: ord2Active.deliveryPin!,
    clientUmbrellaNumber: 2,
  });
  assert.equal(ord2Delivered.status, 'Entregue no Guarda-Sol', `${adapterName}: pedido ativo de outro guarda-sol conclui entrega normalmente`);

  console.log(`✔ Adaptador ${adapterName}: todos os cenários funcionais e de saneamento aprovados.`);
}

async function testSqliteAdapterAndUpgrade() {
  const testDbPath = path.resolve(os.tmpdir(), `praiapay_341_sqlite_${Date.now()}.sqlite`);

  try {
    // Parte 1: Testa upgrade não-destrutivo de um SQLite pré-Etapa 3.4.1 (sem coluna phone_hash e com resíduos)
    const legacyDb = new DatabaseSync(testDbPath);
    legacyDb.exec(`
      CREATE TABLE kiosks (
        id TEXT PRIMARY KEY, code TEXT NOT NULL, name TEXT NOT NULL, legal_name TEXT,
        document_type TEXT, document_number TEXT, beach TEXT NOT NULL, address TEXT,
        cep TEXT, street TEXT, number TEXT, neighborhood TEXT, complement TEXT, reference_point TEXT,
        city TEXT NOT NULL, state TEXT NOT NULL, phone TEXT NOT NULL, whatsapp TEXT, email TEXT,
        region TEXT NOT NULL, total_umbrellas INTEGER NOT NULL, occupied_umbrellas INTEGER NOT NULL DEFAULT 0,
        active_orders_count INTEGER NOT NULL DEFAULT 0, avg_wait_minutes INTEGER NOT NULL DEFAULT 15,
        monthly_revenue REAL NOT NULL DEFAULT 0, monthly_growth_percent REAL NOT NULL DEFAULT 0,
        target_growth_percent REAL NOT NULL DEFAULT 20, monetization_model TEXT NOT NULL DEFAULT 'percentage',
        fixed_monthly_fee REAL NOT NULL DEFAULT 0, commission_percentage REAL NOT NULL DEFAULT 2.0,
        manager_name TEXT NOT NULL, rating REAL NOT NULL DEFAULT 5.0, raw_attendants TEXT, raw_rewards TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE umbrellas (
        kiosk_id TEXT NOT NULL, umbrella_number INTEGER NOT NULL, umbrella_id TEXT, qr_code_hash TEXT NOT NULL,
        qr_version INTEGER NOT NULL DEFAULT 1, qr_active INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'Livre', customer_name TEXT, customer_phone TEXT, security_code TEXT,
        registered_device_id TEXT, registered_device_label TEXT, card_brand TEXT, card_last4 TEXT, card_token TEXT,
        card_token_verified INTEGER DEFAULT 0, location_enabled INTEGER DEFAULT 1, coordinates TEXT,
        people_count INTEGER DEFAULT 2, limit_mode TEXT DEFAULT 'per_person', spending_limit REAL DEFAULT 150,
        check_in_time TEXT, customer_phone_verified INTEGER DEFAULT 0, customer_phone_proof TEXT,
        customer_email TEXT, customer_email_verified INTEGER DEFAULT 0, customer_email_proof TEXT,
        bill_closing TEXT, active_sale_id TEXT, updated_at INTEGER NOT NULL,
        PRIMARY KEY (kiosk_id, umbrella_number)
      );
      CREATE TABLE orders (
        id TEXT PRIMARY KEY, kiosk_id TEXT NOT NULL, umbrella_number INTEGER NOT NULL, menu_item_id TEXT NOT NULL,
        name TEXT NOT NULL, unit_price REAL NOT NULL, quantity INTEGER NOT NULL, notes TEXT,
        ordered_by TEXT NOT NULL, ordered_via TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'Aguardando Aceite',
        estimated_minutes INTEGER NOT NULL, timestamp TEXT NOT NULL, created_at INTEGER NOT NULL,
        accepted_at TEXT, ready_at TEXT, delivered_at TEXT, verified_security_code TEXT, denied_reason TEXT,
        denied_at TEXT, client_request_id TEXT, delivery_pin_hash TEXT, delivery_pin_code TEXT,
        failed_delivery_pin_attempts INTEGER DEFAULT 0, delivery_pin_locked_until INTEGER DEFAULT 0, active_sale_id TEXT
      );
      CREATE TABLE delivery_pin_attempts (
        kiosk_id TEXT NOT NULL, umbrella_number INTEGER NOT NULL, failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
        PRIMARY KEY (kiosk_id, umbrella_number)
      );
    `);

    const now = Date.now();
    legacyDb.prepare("INSERT INTO kiosks (id, code, name, beach, city, state, phone, region, total_umbrellas, manager_name, created_at, updated_at) VALUES ('k_leg', 'LEG', 'Legado', 'Praia', 'Rio', 'RJ', '21999990000', 'Sudeste', 5, 'Mgr', ?, ?)").run(now, now);
    // GS 1: Livre mas com resíduos históricos
    legacyDb.prepare("INSERT INTO umbrellas (kiosk_id, umbrella_number, umbrella_id, qr_code_hash, status, customer_email, coordinates, registered_device_label, check_in_time, customer_email_proof, card_token, updated_at) VALUES ('k_leg', 1, 'umb_leg_1', 'qr1', 'Livre', 'vazado@teste.com', '-22.9,-43.1', 'iPhone Antigo', '10:00', '{\"tok\":1}', 'tok_123', ?)").run(now);
    // GS 2: Ocupado sem phone_hash
    legacyDb.prepare("INSERT INTO umbrellas (kiosk_id, umbrella_number, umbrella_id, qr_code_hash, status, customer_name, customer_phone, customer_phone_verified, updated_at) VALUES ('k_leg', 2, 'umb_leg_2', 'qr2', 'Confirmado pelo Quiosque', 'Ana Legada', '(21) 91234-5678', 1, ?)").run(now);
    // Pedido arquivado com PIN residual + Pedido ativo preservado
    legacyDb.prepare("INSERT INTO orders (id, kiosk_id, umbrella_number, menu_item_id, name, unit_price, quantity, ordered_by, ordered_via, status, estimated_minutes, timestamp, created_at, delivery_pin_code, delivery_pin_hash) VALUES ('ord_arch', 'k_leg', 1, 'm1', 'Item A', 10, 1, 'GS1', 'Teclado', 'Arquivado', 5, '10:00', ?, '9999', 'hash9999')").run(now);
    legacyDb.prepare("INSERT INTO orders (id, kiosk_id, umbrella_number, menu_item_id, name, unit_price, quantity, ordered_by, ordered_via, status, estimated_minutes, timestamp, created_at, delivery_pin_code, delivery_pin_hash) VALUES ('ord_act', 'k_leg', 2, 'm1', 'Item B', 15, 1, 'GS2', 'Teclado', 'Pronto para entrega', 5, '10:15', ?, '4321', 'hash4321')").run(now);
    legacyDb.prepare("INSERT INTO delivery_pin_attempts (kiosk_id, umbrella_number, failed_attempts, locked_until, updated_at) VALUES ('k_leg', 1, 2, 9999999999999, ?)").run(now);
    legacyDb.close();

    // Abre via SqliteOperationsStorage para aplicar atualização compatível do esquema
    const storage = new SqliteOperationsStorage(testDbPath);
    await storage.assertSchemaReady();
    const db = (storage as any).db as DatabaseSync;

    // Verifica que coluna e índices existem e dados legados foram saneados/backfilled sem perda
    const expectedAnaHash = hashPhoneDigits('21912345678');
    const umb1Leg = db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = 1').get('k_leg') as any;
    assertUmbrellaRowSanitized(umb1Leg, 'SQLite upgrade retroativo GS1');

    const umb2Leg = db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = 2').get('k_leg') as any;
    assert.equal(umb2Leg.customer_name, 'Ana Legada');
    assert.equal(umb2Leg.phone_hash, expectedAnaHash, 'SQLite backfill preencheu phone_hash em umbrella ocupada');

    const ordArch = db.prepare('SELECT * FROM orders WHERE id = ?').get('ord_arch') as any;
    assert.equal(ordArch.delivery_pin_code, null, 'SQLite backfill limpou delivery_pin_code de pedido arquivado');
    assert.equal(ordArch.delivery_pin_hash, null, 'SQLite backfill limpou delivery_pin_hash de pedido arquivado');

    const ordAct = db.prepare('SELECT * FROM orders WHERE id = ?').get('ord_act') as any;
    assert.equal(ordAct.delivery_pin_code, '4321', 'SQLite backfill preservou PIN de pedido ativo');
    assert.equal(ordAct.phone_hash, expectedAnaHash, 'SQLite backfill preencheu phone_hash de pedido ativo');

    const attCountLeg = (db.prepare('SELECT COUNT(*) as c FROM delivery_pin_attempts WHERE kiosk_id = ? AND umbrella_number = 1').get('k_leg') as any).c;
    assert.equal(Number(attCountLeg), 0, 'SQLite limpou delivery_pin_attempts órfão de guarda-sol Livre');

    // Parte 2: Executa suíte funcional completa em SQLite
    await runAdapterTests('SQLite', storage, {
      getUmbrellaRow: async (kioskId, umbrellaNumber) =>
        db.prepare('SELECT * FROM umbrellas WHERE kiosk_id = ? AND umbrella_number = ?').get(kioskId, umbrellaNumber),
      getOrdersByUmbrella: async (kioskId, umbrellaNumber) =>
        db.prepare('SELECT * FROM orders WHERE kiosk_id = ? AND umbrella_number = ? ORDER BY created_at ASC').all(kioskId, umbrellaNumber) as any[],
      getOrderById: async (orderId) =>
        db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId),
      getPinAttemptsCount: async (kioskId, umbrellaNumber) =>
        Number((db.prepare('SELECT COUNT(*) as c FROM delivery_pin_attempts WHERE kiosk_id = ? AND umbrella_number = ?').get(kioskId, umbrellaNumber) as any).c),
      seedPinAttempt: async (kioskId, umbrellaNumber) => {
        db.prepare('INSERT OR REPLACE INTO delivery_pin_attempts (kiosk_id, umbrella_number, failed_attempts, locked_until, updated_at) VALUES (?, ?, 2, ?, ?)').run(kioskId, umbrellaNumber, Date.now() + 60000, Date.now());
      },
      seedUmbrellaExtras: async (kioskId, umbrellaNumber) => {
        db.prepare("UPDATE umbrellas SET card_token = 'tok_sec_test', coordinates = '-22.98,-43.19', customer_email = 'vaz@teste.com', customer_email_verified = 1, customer_email_proof = '{\"ok\":true}', registered_device_label = 'Device Label Teste' WHERE kiosk_id = ? AND umbrella_number = ?").run(kioskId, umbrellaNumber);
      },
      getDailyClosingsCount: async (kioskId) =>
        Number((db.prepare('SELECT COUNT(*) as c FROM daily_closings WHERE kiosk_id = ?').get(kioskId) as any).c),
    });

    await storage.close();
  } finally {
    try { fs.unlinkSync(testDbPath); } catch {}
    try { fs.unlinkSync(`${testDbPath}-wal`); } catch {}
    try { fs.unlinkSync(`${testDbPath}-shm`); } catch {}
  }
}

async function testPostgresAdapterAndMigration010() {
  const { pool, cleanup } = await createIsolatedTempPostgresPool();

  try {
    const migrationsDir = resolveDefaultMigrationsDirectory();
    const pre010Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-mig-pre010-'));
    try {
      const allSqlFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
      for (const f of allSqlFiles) {
        if (!f.startsWith('010_')) {
          fs.copyFileSync(path.join(migrationsDir, f), path.join(pre010Dir, f));
        }
      }

      // 1. Aplica migrações 001..009 simulando banco existente pré-010
      await runPendingMigrations(pool, pre010Dir);

      // Verifica que phone_hash ainda não existe antes da 010
      const colBefore = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'phone_hash'"
      );
      assert.equal(colBefore.rows.length, 0, 'Antes da migração 010, orders.phone_hash não existe');

      // Insere registros pré-existentes (GS1 Livre sujo, GS2 Ocupado, pedidos ativo e arquivado, tentativa PIN órfã)
      const now = Date.now();
      await pool.query(
        "INSERT INTO kiosks (id, code, name, beach, city, state, phone, region, total_umbrellas, manager_name, created_at, updated_at) VALUES ('k_pg_leg', 'PGL', 'PG Legado', 'Praia', 'Recife', 'PE', '81999990000', 'Nordeste', 5, 'Mgr', $1, $2)",
        [now, now]
      );
      await pool.query(
        "INSERT INTO umbrellas (kiosk_id, umbrella_number, umbrella_id, qr_code_hash, status, customer_email, coordinates, registered_device_label, check_in_time, customer_email_proof, card_token, updated_at) VALUES ('k_pg_leg', 1, 'umb_pg_1', 'qrpg1', 'Livre', 'pgvaz@teste.com', '-8.05,-34.88', 'iPhone Antigo', '11:00', '{\"tok\":1}'::jsonb, 'tok_pg_123', $1)",
        [now]
      );
      await pool.query(
        "INSERT INTO umbrellas (kiosk_id, umbrella_number, umbrella_id, qr_code_hash, status, customer_name, customer_phone, customer_phone_verified, updated_at) VALUES ('k_pg_leg', 2, 'umb_pg_2', 'qrpg2', 'Confirmado pelo Quiosque', 'Bruno PG', '(81) 98765-4321', 1, $1)",
        [now]
      );
      await pool.query(
        "INSERT INTO orders (id, kiosk_id, umbrella_number, menu_item_id, name, unit_price, quantity, ordered_by, ordered_via, status, estimated_minutes, timestamp, created_at, delivery_pin_code, delivery_pin_hash) VALUES ('ord_pg_arch', 'k_pg_leg', 1, 'm1', 'Item PG A', 10, 1, 'GS1', 'Teclado', 'Arquivado', 5, '10:00', $1, '8888', 'hash8888')",
        [now]
      );
      await pool.query(
        "INSERT INTO orders (id, kiosk_id, umbrella_number, menu_item_id, name, unit_price, quantity, ordered_by, ordered_via, status, estimated_minutes, timestamp, created_at, delivery_pin_code, delivery_pin_hash) VALUES ('ord_pg_act', 'k_pg_leg', 2, 'm1', 'Item PG B', 18, 1, 'GS2', 'Teclado', 'Pronto para entrega', 5, '10:20', $1, '2468', 'hash2468')",
        [now]
      );
      await pool.query(
        "INSERT INTO delivery_pin_attempts (kiosk_id, umbrella_number, failed_attempts, locked_until, updated_at) VALUES ('k_pg_leg', 1, 3, $1, $2)",
        [now + 60000, now]
      );

      // 2. Aplica migração 010 e testa idempotência executando SQL novamente
      const migResult = await runPendingMigrations(pool, migrationsDir);
      assert.ok(migResult.applied.some((v) => v.startsWith('010_')), 'Migração 010 deve ser aplicada');
      const migSql010 = fs.readFileSync(
        path.join(migrationsDir, allSqlFiles.find((f) => f.startsWith('010_'))!),
        'utf-8'
      );
      // Reexecução direta do SQL 010 garante idempotência mesmo sem schema_migrations
      await pool.query(migSql010);

      // Valida backfill e saneamento retroativo no PostgreSQL
      const expectedBrunoHash = hashPhoneDigits('81987654321');
      const umb1Pg = (await pool.query('SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = 1', ['k_pg_leg'])).rows[0];
      assertUmbrellaRowSanitized(umb1Pg, 'PG migração 010 retroativo GS1');

      const umb2Pg = (await pool.query('SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = 2', ['k_pg_leg'])).rows[0];
      assert.equal(umb2Pg.customer_name, 'Bruno PG');
      assert.equal(umb2Pg.phone_hash, expectedBrunoHash, 'PG migração 010 backfilled phone_hash em umbrella ocupada');

      const ordPgArch = (await pool.query('SELECT * FROM orders WHERE id = $1', ['ord_pg_arch'])).rows[0];
      assert.equal(ordPgArch.delivery_pin_code, null, 'PG migração 010 limpou PIN de pedido arquivado');
      assert.equal(ordPgArch.delivery_pin_hash, null);

      const ordPgAct = (await pool.query('SELECT * FROM orders WHERE id = $1', ['ord_pg_act'])).rows[0];
      assert.equal(ordPgAct.delivery_pin_code, '2468', 'PG migração 010 preservou PIN de pedido ativo');
      assert.equal(ordPgAct.phone_hash, expectedBrunoHash, 'PG migração 010 backfilled orders.phone_hash');

      const pinAttPg = (await pool.query('SELECT COUNT(*) as c FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = 1', ['k_pg_leg'])).rows[0];
      assert.equal(Number(pinAttPg.c), 0, 'PG migração 010 removeu delivery_pin_attempts órfão');

      // 3. Executa suíte funcional completa no PostgresOperationsStorage
      const pgStorage = new PostgresOperationsStorage(pool);
      await pgStorage.assertSchemaReady();

      await runAdapterTests('PostgreSQL', pgStorage, {
        getUmbrellaRow: async (kioskId, umbrellaNumber) =>
          (await pool.query('SELECT * FROM umbrellas WHERE kiosk_id = $1 AND umbrella_number = $2', [kioskId, umbrellaNumber])).rows[0],
        getOrdersByUmbrella: async (kioskId, umbrellaNumber) =>
          (await pool.query('SELECT * FROM orders WHERE kiosk_id = $1 AND umbrella_number = $2 ORDER BY created_at ASC', [kioskId, umbrellaNumber])).rows,
        getOrderById: async (orderId) =>
          (await pool.query('SELECT * FROM orders WHERE id = $1', [orderId])).rows[0],
        getPinAttemptsCount: async (kioskId, umbrellaNumber) =>
          Number((await pool.query('SELECT COUNT(*) as c FROM delivery_pin_attempts WHERE kiosk_id = $1 AND umbrella_number = $2', [kioskId, umbrellaNumber])).rows[0].c),
        seedPinAttempt: async (kioskId, umbrellaNumber) => {
          await pool.query(
            `INSERT INTO delivery_pin_attempts (kiosk_id, umbrella_number, failed_attempts, locked_until, updated_at)
             VALUES ($1, $2, 2, $3, $4)
             ON CONFLICT (kiosk_id, umbrella_number) DO UPDATE SET failed_attempts = 2, locked_until = $3, updated_at = $4`,
            [kioskId, umbrellaNumber, Date.now() + 60000, Date.now()]
          );
        },
        seedUmbrellaExtras: async (kioskId, umbrellaNumber) => {
          await pool.query(
            `UPDATE umbrellas
             SET card_token = 'tok_pg_sec',
                 coordinates = '-8.05,-34.88',
                 customer_email = 'pgvaz@teste.com',
                 customer_email_verified = 1,
                 customer_email_proof = '{"ok":true}'::jsonb,
                 registered_device_label = 'PG Device Label'
             WHERE kiosk_id = $1 AND umbrella_number = $2`,
            [kioskId, umbrellaNumber]
          );
        },
        getDailyClosingsCount: async (kioskId) =>
          Number((await pool.query('SELECT COUNT(*) as c FROM daily_closings WHERE kiosk_id = $1', [kioskId])).rows[0].c),
      });
    } finally {
      try { fs.rmSync(pre010Dir, { recursive: true, force: true }); } catch {}
    }
  } finally {
    await cleanup();
  }
}

async function main() {
  console.log('\n🧹 INICIANDO TESTES — ETAPA 3.4.1 (SANEAMENTO LGPD E PHONE_HASH)\n');
  await testSqliteAdapterAndUpgrade();
  await testPostgresAdapterAndMigration010();
  console.log('\n🎉 TODOS OS TESTES DA ETAPA 3.4.1 PASSARAM EM SQLITE E POSTGRESQL!\n');
}

main().catch((err) => {
  console.error('\n❌ FALHA NOS TESTES DA ETAPA 3.4.1:', err);
  process.exit(1);
});
