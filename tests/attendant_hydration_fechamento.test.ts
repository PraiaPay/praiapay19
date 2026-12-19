/**
 * PRAIAPAY — Suíte de Testes: Hidratação de Atendentes (SQLite + PostgreSQL/PGlite + HTTP + UI)
 *
 * Valida a unificação da fonte de verdade de `attendant_members` para `KioskProfile.attendants`
 * (usada pela tela de Fechamentos) nos adaptadores SQLite e PostgreSQL:
 * 1. Novo atendente ativo cadastrado em `attendant_members` aparece em `kiosk.attendants`
 *    (com `id`, `kioskId`, `name`, `role`, `status`, `avatarInitials`, `isAvailable: true`)
 *    e fica selecionável em `KioskFechamentosScreen`.
 * 2. Atendente pausado (`pausado`) ou desativado (`desativado`) aparece com `isAvailable: false`
 *    e não é oferecido como disponível na seleção de fechamento.
 * 3. Atendente em deslocamento (`billClosing.status === 'aceito_em_deslocamento'`) aparece com
 *    `isAvailable: false` e `assignedUmbrella` associado, voltando a `isAvailable: true` e sem
 *    `assignedUmbrella` após cancelamento/finalização do fechamento.
 * 4. Compatibilidade com quiosques legados sem registros em `attendant_members` (fallback para `raw_attendants`),
 *    desativando o fallback assim que houver registro em `attendant_members`.
 * 5. Resposta pública (`getPublicKiosk`, `getPublicKiosks`, `GET /api/kiosks`, `GET /api/kiosks/:id` sem auth)
 *    NUNCA expõe funcionários.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { operationsRouter } from '../src/server/operationsRoutes.js';
import { sessionService } from '../src/server/sessionService.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { KioskFechamentosScreen } from '../src/components/kiosk/KioskFechamentosScreen.js';
import type { IOperationsStorage } from '../src/server/storage/IOperationsStorage.js';

async function verifyAdapterHydrationBehavior(params: {
  label: string;
  storage: IOperationsStorage;
}) {
  const { label, storage } = params;
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const kioskId = `kiosk_hydr_${label}_${suffix}`;
  const legacyKioskId = `kiosk_legacy_${label}_${suffix}`;

  console.log(`\n--- [${label}] Validando hidratação de atendentes ---`);

  // 1. Cria quiosque sem raw_attendants (cenário real de onboarding / novo quiosque)
  await storage.createKiosk!({
    id: kioskId,
    code: `HYD-${suffix.slice(0, 6)}`,
    name: `Quiosque Hidratação ${label}`,
    legalName: `Hidratação ${label} Ltda`,
    documentNumber: '12.345.678/0001-90',
    beach: 'Ipanema',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '(21) 99999-0001',
    totalUmbrellas: 15,
    attendants: [],
    menu: [],
    umbrellas: [],
    orders: [],
  } as any);

  const owner = await storage.createOperatorAccount({
    kioskId,
    username: `owner_${label}_${suffix}`,
    password: 'Password123#',
    role: 'proprietario',
    name: 'Gerente Teste',
  });

  // Cadastra atendente ativo, pausado e desativado em attendant_members
  const activeAttendant = await storage.createAttendant(kioskId, {
    name: 'Rafael Costa',
    role: 'atendente',
    pin: '1122',
    performedByOperatorId: owner.id,
  });

  const pausedAttendant = await storage.createAttendant(kioskId, {
    name: 'Beatriz Lima',
    role: 'supervisor',
    pin: '3344',
    performedByOperatorId: owner.id,
  });
  await storage.updateAttendantStatus(kioskId, pausedAttendant.id, 'pausado', owner.id);

  const disabledAttendant = await storage.createAttendant(kioskId, {
    name: 'Marcos Dias',
    role: 'atendente',
    pin: '5566',
    performedByOperatorId: owner.id,
  });
  await storage.updateAttendantStatus(kioskId, disabledAttendant.id, 'desativado', owner.id);

  // Verifica getKiosk e getKiosks
  const loadedKiosk = await storage.getKiosk(kioskId);
  assert.ok(loadedKiosk, `[${label}] getKiosk deve retornar o quiosque`);

  const allKiosks = await storage.getKiosks();
  const listedKiosk = allKiosks.find((k) => k.id === kioskId);
  assert.ok(listedKiosk, `[${label}] getKiosks deve incluir o quiosque`);

  for (const [sourceName, kioskObj] of [
    ['getKiosk', loadedKiosk],
    ['getKiosks', listedKiosk],
  ] as const) {
    const rafael = kioskObj.attendants.find((a) => a.id === activeAttendant.id);
    assert.ok(rafael, `[${label}][${sourceName}] Novo atendente ativo deve estar em kiosk.attendants`);
    assert.equal(rafael.name, 'Rafael Costa');
    assert.equal(rafael.kioskId, kioskId);
    assert.equal(rafael.role, 'atendente');
    assert.equal(rafael.status, 'ativo');
    assert.equal(rafael.avatarInitials, 'RC');
    assert.equal(rafael.isAvailable, true, `[${label}][${sourceName}] Atendente ativo deve ter isAvailable=true`);
    assert.equal(rafael.assignedUmbrella, undefined);

    const beatriz = kioskObj.attendants.find((a) => a.id === pausedAttendant.id);
    assert.ok(beatriz, `[${label}][${sourceName}] Atendente pausado deve constar com status pausado`);
    assert.equal(beatriz.status, 'pausado');
    assert.equal(beatriz.role, 'supervisor');
    assert.equal(beatriz.isAvailable, false, `[${label}][${sourceName}] Atendente pausado não pode ficar disponível`);

    const marcos = kioskObj.attendants.find((a) => a.id === disabledAttendant.id);
    assert.ok(marcos, `[${label}][${sourceName}] Atendente desativado deve constar com status desativado`);
    assert.equal(marcos.status, 'desativado');
    assert.equal(marcos.isAvailable, false, `[${label}][${sourceName}] Atendente desativado não pode ficar disponível`);
  }

  // 2. Abre comanda no guarda-sol 8, solicita fechamento e despacha Rafael
  await storage.openComandaAtomic({
    kioskId,
    umbrellaNumber: 8,
    customerName: 'Juliana Freitas',
    customerPhone: '21988887777',
    securityCode: '2026',
    peopleCount: 2,
    limitMode: 'total',
    spendingLimit: 400,
    registeredDeviceId: `dev_cli_${suffix}`,
    requireRegisteredContext: false,
  });

  await storage.requestBillClosing({
    kioskId,
    umbrellaNumber: 8,
    peopleCount: 2,
    tipIncluded: true,
    paymentMethod: 'card_100',
  });

  // Confirma que a UI de fechamento (KioskFechamentosScreen) exibe Rafael disponível e oculta Beatriz/Marcos
  const kioskSolicitado = await storage.getKiosk(kioskId);
  assert.ok(kioskSolicitado);
  const fechamentosMarkupBeforeAccept = renderToStaticMarkup(
    React.createElement(KioskFechamentosScreen, {
      activeKiosk: kioskSolicitado,
      onBack: () => {},
      onAcceptClosing: () => {},
      onStartConferencia: () => {},
    })
  );
  assert.ok(
    fechamentosMarkupBeforeAccept.includes('Rafael Costa (Disponível)'),
    `[${label}] KioskFechamentosScreen deve exibir Rafael Costa disponível`
  );
  assert.ok(
    !fechamentosMarkupBeforeAccept.includes('Beatriz Lima'),
    `[${label}] KioskFechamentosScreen não pode listar atendente pausado como disponível`
  );
  assert.ok(
    !fechamentosMarkupBeforeAccept.includes('Marcos Dias'),
    `[${label}] KioskFechamentosScreen não pode listar atendente desativado como disponível`
  );

  // Despacha Rafael (aceito_em_deslocamento)
  await storage.acceptBillClosing({
    kioskId,
    umbrellaNumber: 8,
    attendantId: activeAttendant.id,
  });

  const kioskEnRoute = await storage.getKiosk(kioskId);
  const allKiosksEnRoute = await storage.getKiosks();
  const listedEnRoute = allKiosksEnRoute.find((k) => k.id === kioskId);
  assert.ok(kioskEnRoute && listedEnRoute);

  for (const [sourceName, kioskObj] of [
    ['getKiosk', kioskEnRoute],
    ['getKiosks', listedEnRoute],
  ] as const) {
    const rafaelEnRoute = kioskObj.attendants.find((a) => a.id === activeAttendant.id);
    assert.ok(rafaelEnRoute);
    assert.equal(
      rafaelEnRoute.isAvailable,
      false,
      `[${label}][${sourceName}] Atendente em deslocamento deve ficar isAvailable=false`
    );
    assert.equal(
      rafaelEnRoute.assignedUmbrella,
      8,
      `[${label}][${sourceName}] Atendente em deslocamento deve preservar assignedUmbrella=8`
    );
  }

  // Cancela fechamento -> Rafael volta a ficar disponível e sem assignedUmbrella
  await storage.cancelBillClosing({
    kioskId,
    umbrellaNumber: 8,
    canceledByClient: false,
    performedByOperatorId: owner.id,
    performedByRole: 'proprietario',
  });

  const kioskAfterCancel = await storage.getKiosk(kioskId);
  assert.ok(kioskAfterCancel);
  const rafaelReleased = kioskAfterCancel.attendants.find((a) => a.id === activeAttendant.id);
  assert.ok(rafaelReleased);
  assert.equal(rafaelReleased.isAvailable, true, `[${label}] Após cancelar deslocamento, atendente deve voltar a isAvailable=true`);
  assert.equal(rafaelReleased.assignedUmbrella, undefined, `[${label}] Após cancelar deslocamento, assignedUmbrella deve ser limpo`);

  // 3. Compatibilidade com quiosques legados (raw_attendants preenchido e sem attendant_members)
  await storage.createKiosk!({
    id: legacyKioskId,
    code: `LEG-${suffix.slice(0, 6)}`,
    name: `Quiosque Legado ${label}`,
    legalName: `Legado ${label} Ltda`,
    documentNumber: '98.765.432/0001-10',
    beach: 'Leblon',
    city: 'Rio de Janeiro',
    state: 'RJ',
    phone: '(21) 99999-0002',
    totalUmbrellas: 10,
    attendants: [
      {
        id: 'legacy-att-1',
        name: 'Garçom Legado',
        role: 'Garçom de Areia',
        isAvailable: true,
        avatarInitials: 'GL',
      },
      {
        id: 'legacy-att-2',
        name: 'Garçom Ocupado Legado',
        role: 'Garçom de Areia',
        isAvailable: false,
        avatarInitials: 'GO',
        assignedUmbrella: 5,
      },
    ],
    menu: [],
    umbrellas: [],
    orders: [],
  } as any);

  const legacyKiosk = await storage.getKiosk(legacyKioskId);
  assert.ok(legacyKiosk);
  assert.equal(legacyKiosk.attendants.length, 2, `[${label}] Fallback raw_attendants deve funcionar sem attendant_members`);
  assert.equal(legacyKiosk.attendants[0].id, 'legacy-att-1');
  assert.equal(legacyKiosk.attendants[0].isAvailable, true);
  assert.equal(legacyKiosk.attendants[1].assignedUmbrella, 5);
  assert.equal(legacyKiosk.attendants[1].isAvailable, false);

  // Ao cadastrar 1 registro em attendant_members no quiosque legado, fallback deixa de ser usado
  const legacyOwner = await storage.createOperatorAccount({
    kioskId: legacyKioskId,
    username: `leg_owner_${label}_${suffix}`,
    password: 'Password123#',
    role: 'proprietario',
    name: 'Gerente Legado',
  });
  const officialAtt = await storage.createAttendant(legacyKioskId, {
    name: 'Atendente Oficial Novo',
    role: 'atendente',
    pin: '7788',
    performedByOperatorId: legacyOwner.id,
  });

  const migratedLegacyKiosk = await storage.getKiosk(legacyKioskId);
  assert.ok(migratedLegacyKiosk);
  assert.equal(
    migratedLegacyKiosk.attendants.length,
    1,
    `[${label}] Havendo attendant_members, raw_attendants não deve mais ser usado como fallback`
  );
  assert.equal(migratedLegacyKiosk.attendants[0].id, officialAtt.id);
  assert.equal(migratedLegacyKiosk.attendants[0].isAvailable, true);

  // 4. Resposta pública não expõe funcionários
  const publicKiosk = await storage.getPublicKiosk(kioskId);
  assert.ok(publicKiosk);
  assert.equal((publicKiosk as any).attendants, undefined, `[${label}] getPublicKiosk não pode expor attendants`);
  assert.equal('attendants' in (publicKiosk as any), false, `[${label}] Chave attendants ausente em getPublicKiosk`);

  const publicKiosks = await storage.getPublicKiosks();
  const publicEntry = publicKiosks.find((k) => k.id === kioskId);
  assert.ok(publicEntry);
  assert.equal((publicEntry as any).attendants, undefined, `[${label}] getPublicKiosks não pode expor attendants`);
  assert.equal('attendants' in (publicEntry as any), false);

  console.log(`✅ [${label}] Todos os cenários de hidratação passaram!`);

  return { kioskId, activeAttendant, owner };
}

async function runTests() {
  console.log('========================================================================');
  console.log('🧪 BATERIA DE TESTES — HIDRATAÇÃO DE ATENDENTES NO FECHAMENTO');
  console.log('========================================================================');

  // 1. SQLite + HTTP routes
  const sqliteRes = await verifyAdapterHydrationBehavior({
    label: 'SQLite',
    storage: sqliteOperationsStorage,
  });

  // Valida HTTP GET /api/kiosks e GET /api/kiosks/:kioskId (autenticado vs público)
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const ownerToken = sessionService.createOperatorToken({
      kioskId: sqliteRes.kioskId,
      operatorId: sqliteRes.owner.id,
      role: 'proprietario',
      name: sqliteRes.owner.name,
    });

    // POST /api/kiosks/:kioskId/attendants -> imediatamente visível em GET /api/kiosks/:kioskId autenticado
    const createRes = await fetch(`${baseUrl}/kiosks/${sqliteRes.kioskId}/attendants`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        name: 'Camila Ferreira',
        role: 'atendente',
        pin: '9090',
      }),
    });
    assert.equal(createRes.status, 201, 'HTTP POST /attendants deve criar novo atendente ativo');
    const createJson = (await createRes.json()) as any;
    assert.ok(createJson.success && createJson.attendant?.id);

    const authGetRes = await fetch(`${baseUrl}/kiosks/${sqliteRes.kioskId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(authGetRes.status, 200);
    const authGetJson = (await authGetRes.json()) as any;
    const camila = authGetJson.kiosk?.attendants?.find(
      (a: any) => a.id === createJson.attendant.id
    );
    assert.ok(camila, 'HTTP GET autenticado /api/kiosks/:kioskId deve retornar Camila Ferreira em attendants');
    assert.equal(camila.isAvailable, true);
    assert.equal(camila.status, 'ativo');
    assert.equal(camila.avatarInitials, 'CF');

    // Rotas públicas NÃO expõem attendants
    const pubDetailRes = await fetch(`${baseUrl}/kiosks/${sqliteRes.kioskId}`);
    assert.equal(pubDetailRes.status, 200);
    const pubDetailJson = (await pubDetailRes.json()) as any;
    assert.equal(pubDetailJson.kiosk?.attendants, undefined, 'HTTP GET público /api/kiosks/:kioskId não pode expor attendants');
    assert.equal(
      JSON.stringify(pubDetailJson).includes('Camila Ferreira'),
      false,
      'Resposta pública não pode vazar nome de funcionário'
    );

    const pubListRes = await fetch(`${baseUrl}/kiosks`);
    assert.equal(pubListRes.status, 200);
    const pubListJson = (await pubListRes.json()) as any;
    const pubListedKiosk = pubListJson.kiosks?.find((k: any) => k.id === sqliteRes.kioskId);
    assert.ok(pubListedKiosk);
    assert.equal(pubListedKiosk.attendants, undefined, 'HTTP GET público /api/kiosks não pode expor attendants');
    console.log('✅ [HTTP] Rotas autenticada e pública validadas com sucesso!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 2. PostgreSQL / PGlite
  const pgIsolated = await createIsolatedTempPostgresPool();
  try {
    await runPendingMigrations(pgIsolated.pool);
    const pgStorage = new PostgresOperationsStorage(pgIsolated.pool);
    await verifyAdapterHydrationBehavior({
      label: 'PostgreSQL',
      storage: pgStorage,
    });
  } finally {
    await pgIsolated.cleanup();
  }

  console.log('\n🎉 TODOS OS TESTES DE HIDRATAÇÃO DE ATENDENTES PASSARAM!\n');
}

runTests().catch((err) => {
  console.error('❌ Erro nos testes de hidratação de atendentes:', err);
  process.exit(1);
});
