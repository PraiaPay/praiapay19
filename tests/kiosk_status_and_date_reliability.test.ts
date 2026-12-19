/**
 * PRAIAPAY — Teste de Confiabilidade: Status e Data de Cadastro de Quiosques
 *
 * Valida rigorosamente:
 * 1. Quiosque ativo (status oficial 'ativo').
 * 2. Quiosque suspenso (status oficial 'suspenso').
 * 3. Quiosque reativado (transição para 'ativo').
 * 4. Quiosque antigo/legado sem solicitação de onboarding (dados lidos direto da tabela kiosks).
 * 5. Quiosque excluído por soft delete (deleted_at preenchido, excluído de getKiosks).
 * 6. Data de cadastro (created_at) preservada exatamente como timestamp Unix em milissegundos.
 * 7. Status NÃO deduzido de logs de auditoria (independência estrita de audit_logs).
 * 8. Status ausente ou inválido NÃO apresentado como ativo (resolvido estritamente como 'inconsistente').
 * 9. Compatibilidade de tipos no PostgreSQL (Date, BIGINT string, number, null).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { getBrazilDisplayDateStr } from '../src/utils/brazilTime.js';
import type { KioskProfile } from '../src/data/kiosksData.js';

// Função de resolução idêntica à de src/apps/AppPraiaPayAdmin.tsx
function resolveKioskStatus(
  kiosk: KioskProfile,
  statusOverrides: Record<string, 'ativo' | 'suspenso'> = {}
): 'ativo' | 'suspenso' | 'inconsistente' {
  if (statusOverrides[kiosk.id]) {
    return statusOverrides[kiosk.id];
  }
  if (kiosk.status === 'ativo') {
    return 'ativo';
  }
  if (kiosk.status === 'suspenso') {
    return 'suspenso';
  }
  return 'inconsistente';
}

function resolveKioskRegistrationDate(kiosk: KioskProfile): string {
  const rawCreatedAt = (kiosk as any).createdAt ?? (kiosk as any).created_at;
  if (typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt) && rawCreatedAt > 0) {
    const formatted = getBrazilDisplayDateStr(rawCreatedAt);
    if (formatted) return formatted;
  }
  return 'Data não informada';
}

async function runTests() {
  console.log('=== INICIANDO TESTES DE CONFIABILIDADE DE STATUS E DATA DE CADASTRO ===\n');

  const testDbPath = path.join(process.cwd(), '.data', `test_kiosk_reliability_${Date.now()}.sqlite`);
  const storage = new SqliteOperationsStorage(testDbPath);

  try {
    const rawDb = (storage as any).db;
    const now = 1731416400000; // 12/11/2024 10:00:00 BRT
    const oldTimestamp = 1704067200000; // 01/01/2024 00:00:00 BRT

    // =========================================================================
    // 1. Quiosque Ativo
    // =========================================================================
    console.log('--- Cenário 1: Quiosque ativo ---');
    rawDb.prepare(`
      INSERT INTO kiosks (
        id, code, name, beach, city, state, phone, region,
        total_umbrellas, manager_name, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'kiosk-test-ativo',
      'ORLA-TEST-001',
      'Quiosque Ativo Oficial',
      'Praia do Forte',
      'Cabo Frio',
      'RJ',
      '(22) 99999-0001',
      'Sudeste',
      30,
      'Gestor Ativo',
      'ativo',
      now,
      now
    );

    const kiosksList1 = await storage.getKiosks();
    const kioskAtivo = kiosksList1.find((k) => k.id === 'kiosk-test-ativo');
    assert.ok(kioskAtivo, 'Quiosque ativo deve constar na lista');
    assert.strictEqual(kioskAtivo.status, 'ativo', 'Status deve ser estritamente "ativo"');
    assert.strictEqual(kioskAtivo.createdAt, now, 'createdAt deve coincidir com row.created_at');
    assert.strictEqual(resolveKioskStatus(kioskAtivo), 'ativo', 'Resolver do frontend deve retornar "ativo"');
    console.log('✅ Cenário 1 passou: Quiosque ativo retornado com status "ativo" e createdAt oficial.');

    // =========================================================================
    // 2. Quiosque Suspenso
    // =========================================================================
    console.log('--- Cenário 2: Quiosque suspenso ---');
    rawDb.prepare(`
      INSERT INTO kiosks (
        id, code, name, beach, city, state, phone, region,
        total_umbrellas, manager_name, status, suspension_reason, suspended_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'kiosk-test-suspenso',
      'ORLA-TEST-002',
      'Quiosque Suspenso Oficial',
      'Praia de Copacabana',
      'Rio de Janeiro',
      'RJ',
      '(21) 99999-0002',
      'Sudeste',
      25,
      'Gestor Suspenso',
      'suspenso',
      'Inadimplência financeira',
      now,
      now - 86400000,
      now
    );

    const kiosksList2 = await storage.getKiosks();
    const kioskSuspenso = kiosksList2.find((k) => k.id === 'kiosk-test-suspenso');
    assert.ok(kioskSuspenso, 'Quiosque suspenso deve constar na lista');
    assert.strictEqual(kioskSuspenso.status, 'suspenso', 'Status deve ser estritamente "suspenso"');
    assert.strictEqual(kioskSuspenso.createdAt, now - 86400000, 'createdAt deve ser preservado');
    assert.strictEqual(resolveKioskStatus(kioskSuspenso), 'suspenso', 'Resolver do frontend deve retornar "suspenso"');
    console.log('✅ Cenário 2 passou: Quiosque suspenso retornado com status "suspenso" e data preservada.');

    // =========================================================================
    // 3. Quiosque Reativado
    // =========================================================================
    console.log('--- Cenário 3: Quiosque reativado ---');
    // Inserimos um admin para auditoria
    rawDb.prepare(`
      INSERT INTO admin_users (
        id, email, password_hash, name, role, active, failed_login_attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('admin-super', 'super@praiapay.local', 'hash', 'Super Admin', 'superadmin', 1, 0, now, now);

    const reactivatedKiosk = await storage.reactivateKiosk({
      kioskId: 'kiosk-test-suspenso',
      adminId: 'admin-super',
      justification: 'Regularização de pendências cadastrais',
    });
    assert.ok(reactivatedKiosk, 'reactivateKiosk deve retornar o perfil');
    assert.strictEqual(reactivatedKiosk.status, 'ativo', 'Status retornado por reactivateKiosk deve ser "ativo"');

    const kiosksList3 = await storage.getKiosks();
    const kioskReativado = kiosksList3.find((k) => k.id === 'kiosk-test-suspenso');
    assert.ok(kioskReativado, 'Quiosque reativado deve constar na lista');
    assert.strictEqual(kioskReativado.status, 'ativo', 'Status após reativação deve ser "ativo"');
    assert.strictEqual(resolveKioskStatus(kioskReativado), 'ativo', 'Resolver deve refletir reativação');
    console.log('✅ Cenário 3 passou: Quiosque reativado transiciona de "suspenso" para "ativo".');

    // =========================================================================
    // 4. Quiosque Antigo sem Solicitação de Onboarding
    // =========================================================================
    console.log('--- Cenário 4: Quiosque antigo sem solicitação de onboarding ---');
    rawDb.prepare(`
      INSERT INTO kiosks (
        id, code, name, beach, city, state, phone, region,
        total_umbrellas, manager_name, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'kiosk-legado-2023',
      'ORLA-LEG-999',
      'Quiosque Histórico Legado',
      'Praia do Gonzaga',
      'Santos',
      'SP',
      '(13) 99999-0999',
      'Sudeste',
      40,
      'Antônio Santos',
      'ativo',
      oldTimestamp,
      oldTimestamp
    );

    // Confirma que NÃO existe solicitação de onboarding para esse quiosque
    const reqCheck = rawDb.prepare('SELECT COUNT(*) as count FROM kiosk_onboarding_requests WHERE approved_kiosk_id = ?').get('kiosk-legado-2023') as { count: number };
    assert.strictEqual(reqCheck.count, 0, 'Não deve existir solicitação de onboarding para o quiosque legado');

    const kiosksList4 = await storage.getKiosks();
    const kioskLegado = kiosksList4.find((k) => k.id === 'kiosk-legado-2023');
    assert.ok(kioskLegado, 'Quiosque legado deve ser retornado por getKiosks()');
    assert.strictEqual(kioskLegado.status, 'ativo', 'Status do quiosque legado deve ser obtido diretamente da tabela kiosks');
    assert.strictEqual(kioskLegado.createdAt, oldTimestamp, 'createdAt deve ser lido do created_at oficial da tabela');
    assert.strictEqual(resolveKioskStatus(kioskLegado), 'ativo', 'Frontend deve resolver status como "ativo"');
    assert.strictEqual(resolveKioskRegistrationDate(kioskLegado), getBrazilDisplayDateStr(oldTimestamp), 'Data formatada deve ser a do timestamp oficial');
    console.log('✅ Cenário 4 passou: Quiosque antigo sem solicitação de onboarding funciona perfeitamente.');

    // =========================================================================
    // 5. Quiosque Excluído por Soft Delete
    // =========================================================================
    console.log('--- Cenário 5: Quiosque excluído por soft delete ---');
    rawDb.prepare(`
      INSERT INTO kiosks (
        id, code, name, beach, city, state, phone, region,
        total_umbrellas, manager_name, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'kiosk-to-delete',
      'ORLA-DEL-005',
      'Quiosque Para Excluir',
      'Praia Grande',
      'Ubatuba',
      'SP',
      '(12) 99999-0005',
      'Sudeste',
      10,
      'Excluído Silva',
      'ativo',
      now,
      now
    );

    const deletedSuccess = await storage.softDeleteKiosk('kiosk-to-delete');
    assert.strictEqual(deletedSuccess, true, 'softDeleteKiosk deve retornar true');

    const kiosksList5 = await storage.getKiosks();
    const deletedInList = kiosksList5.find((k) => k.id === 'kiosk-to-delete');
    assert.strictEqual(deletedInList, undefined, 'Quiosque com soft delete NÃO pode ser retornado em getKiosks()');

    const singleDeleted = await storage.getKiosk('kiosk-to-delete');
    assert.strictEqual(singleDeleted, null, 'getKiosk() deve retornar null para quiosque com soft delete');

    // Confirma que o registro físico ainda existe no banco com deleted_at preenchido
    const rawDeletedRow = rawDb.prepare('SELECT deleted_at FROM kiosks WHERE id = ?').get('kiosk-to-delete') as { deleted_at: number | null };
    assert.ok(rawDeletedRow && rawDeletedRow.deleted_at && rawDeletedRow.deleted_at > 0, 'deleted_at deve estar gravado no banco');
    console.log('✅ Cenário 5 passou: Soft delete verificado (excluído de getKiosks e preservado fisicamente com deleted_at).');

    // =========================================================================
    // 6. Data de Cadastro Preservada Corretamente
    // =========================================================================
    console.log('--- Cenário 6: Data de cadastro preservada como timestamp Unix ---');
    const exactCreatedTimestamp = 1715472000000; // 12/05/2024
    rawDb.prepare(`
      INSERT INTO kiosks (
        id, code, name, beach, city, state, phone, region,
        total_umbrellas, manager_name, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'kiosk-date-check',
      'ORLA-DATE-006',
      'Quiosque Data Exata',
      'Praia do Tombo',
      'Guarujá',
      'SP',
      '(13) 99999-0006',
      'Sudeste',
      20,
      'Gestor Data',
      'ativo',
      exactCreatedTimestamp,
      exactCreatedTimestamp
    );

    const kioskDateCheck = (await storage.getKiosks()).find((k) => k.id === 'kiosk-date-check');
    assert.ok(kioskDateCheck, 'Quiosque deve ser encontrado');
    assert.strictEqual(typeof kioskDateCheck.createdAt, 'number', 'createdAt deve ser retornado como number');
    assert.strictEqual(kioskDateCheck.createdAt, exactCreatedTimestamp, 'createdAt numérico deve ser idêntico ao gravado');
    assert.strictEqual(resolveKioskRegistrationDate(kioskDateCheck), getBrazilDisplayDateStr(exactCreatedTimestamp));
    console.log('✅ Cenário 6 passou: Timestamp Unix absoluto em ms preservado sem distorção.');

    // =========================================================================
    // 7. Status NÃO Sendo Deduzido de Logs de Auditoria
    // =========================================================================
    console.log('--- Cenário 7: Status não sendo deduzido de logs de auditoria ---');
    // Criamos um quiosque cujo banco diz que é 'ativo'
    rawDb.prepare(`
      INSERT INTO kiosks (
        id, code, name, beach, city, state, phone, region,
        total_umbrellas, manager_name, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'kiosk-audit-isolation',
      'ORLA-AUD-007',
      'Quiosque Isolado de Auditoria',
      'Praia Brava',
      'Itajaí',
      'SC',
      '(47) 99999-0007',
      'Sul',
      15,
      'Gestor Audit',
      'ativo',
      now,
      now
    );

    // Inserimos um log de auditoria divergente dizendo que ele foi suspenso
    rawDb.prepare(`
      INSERT INTO admin_audit_log (
        id, admin_id, admin_name, admin_email, action,
        target_type, target_id, justification, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'audit-fake-suspend',
      'admin-1',
      'Admin Test',
      'admin@praiapay.local',
      'suspend_kiosk',
      'kiosk',
      'kiosk-audit-isolation',
      'Divergência de teste',
      now + 1000
    );

    // getKiosks() deve retornar status 'ativo', ignorando o log de auditoria
    const kioskAuditCheck = (await storage.getKiosks()).find((k) => k.id === 'kiosk-audit-isolation');
    assert.ok(kioskAuditCheck, 'Quiosque deve ser encontrado');
    assert.strictEqual(kioskAuditCheck.status, 'ativo', 'O backend DEVE retornar o status da coluna oficial "ativo"');
    assert.strictEqual(resolveKioskStatus(kioskAuditCheck), 'ativo', 'O frontend NÃO deve deduzir status de audit logs');
    console.log('✅ Cenário 7 passou: Status é 100% independente de logs de auditoria.');

    // =========================================================================
    // 8. Status Ausente ou Inválido NÃO Sendo Apresentado como Ativo
    // =========================================================================
    console.log('--- Cenário 8: Status ausente ou inválido resolvido como "inconsistente" ---');
    // Inserimos quiosque com status string vazia
    rawDb.prepare(`
      INSERT INTO kiosks (
        id, code, name, beach, city, state, phone, region,
        total_umbrellas, manager_name, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'kiosk-empty-status',
      'ORLA-EMP-008',
      'Quiosque Status Vazio',
      'Praia da Enseada',
      'Guarujá',
      'SP',
      '(13) 99999-0008',
      'Sudeste',
      10,
      'Gestor Vazio',
      '',
      now,
      now
    );

    // Inserimos quiosque com status corrompido/inválido
    rawDb.prepare(`
      INSERT INTO kiosks (
        id, code, name, beach, city, state, phone, region,
        total_umbrellas, manager_name, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'kiosk-bad-status',
      'ORLA-BAD-009',
      'Quiosque Status Inválido',
      'Praia Vermelha',
      'Paraty',
      'RJ',
      '(24) 99999-0009',
      'Sudeste',
      10,
      'Gestor Invalido',
      'status_estranho_123',
      now,
      now
    );

    const kiosksList8 = await storage.getKiosks();
    const kioskEmpty = kiosksList8.find((k) => k.id === 'kiosk-empty-status');
    const kioskBad = kiosksList8.find((k) => k.id === 'kiosk-bad-status');

    assert.ok(kioskEmpty, 'Quiosque com status vazio deve ser listado');
    assert.strictEqual(resolveKioskStatus(kioskEmpty), 'inconsistente', 'Status vazio no frontend DEVE resolver como "inconsistente" (NÃO ativo)');

    assert.ok(kioskBad, 'Quiosque com status inválido deve ser listado');
    assert.strictEqual(kioskBad.status, 'status_estranho_123', 'Status original deve ser preservado');
    assert.strictEqual(resolveKioskStatus(kioskBad), 'inconsistente', 'Status inválido no frontend DEVE resolver como "inconsistente" (NÃO ativo)');

    // Teste com status null e undefined diretamente no resolver
    const kioskNullStatusObj = { ...kioskBad, status: null as any };
    const kioskUndefStatusObj = { ...kioskBad, status: undefined };
    assert.strictEqual(resolveKioskStatus(kioskNullStatusObj), 'inconsistente', 'Status null no objeto deve resolver como "inconsistente" (NÃO ativo)');
    assert.strictEqual(resolveKioskStatus(kioskUndefStatusObj), 'inconsistente', 'Status undefined no objeto deve resolver como "inconsistente" (NÃO ativo)');

    // Teste de data ausente
    const kioskNoDate: KioskProfile = {
      id: 'kiosk-no-date',
      code: 'TEST-NO-DATE',
      name: 'Sem Data',
      beach: 'Praia',
      city: 'Cidade',
      state: 'SP',
      phone: '11999999999',
      region: 'Sudeste',
      totalUmbrellas: 10,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 20,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2.0,
      managerName: 'Gestor',
      rating: 5,
      menu: [],
      umbrellas: [],
      orders: [],
      attendants: [],
      status: 'ativo',
    };
    assert.strictEqual(resolveKioskRegistrationDate(kioskNoDate), 'Data não informada', 'Data ausente deve retornar "Data não informada"');
    console.log('✅ Cenário 8 passou: Status ausente/inválido marcado estritamente como "inconsistente" e data ausente como "Data não informada".');

    // =========================================================================
    // 9. Compatibilidade de Tipos no PostgreSQL (Unit Test mapRowToKioskProfile)
    // =========================================================================
    console.log('--- Cenário 9: Compatibilidade do mapeamento PostgreSQL ---');
    const pgStorage = new PostgresOperationsStorage({} as any);
    const mapFn = (pgStorage as any).mapRowToKioskProfile.bind(pgStorage);

    // Subcenário 9A: created_at retornado como string BIGINT
    const pgRowBigintStr = {
      id: 'pg-kiosk-1',
      code: 'PG-001',
      name: 'Postgres Kiosk BigInt',
      beach: 'Praia PG',
      city: 'Santos',
      state: 'SP',
      phone: '13999999999',
      region: 'Sudeste',
      total_umbrellas: 20,
      avg_wait_minutes: 15,
      monthly_revenue: '50000',
      monthly_growth_percent: '10',
      target_growth_percent: '20',
      monetization_model: 'percentage',
      fixed_monthly_fee: '0',
      commission_percentage: '2.0',
      manager_name: 'Gestor PG',
      rating: '4.8',
      status: 'ativo',
      created_at: '1731416400000', // string de BIGINT
    };
    const mappedBigint = mapFn(pgRowBigintStr, [], [], []);
    assert.strictEqual(mappedBigint.status, 'ativo');
    assert.strictEqual(mappedBigint.createdAt, 1731416400000);
    assert.strictEqual(typeof mappedBigint.createdAt, 'number');

    // Subcenário 9B: created_at retornado como Date do driver pg
    const pgDateObj = new Date(1731416400000);
    const pgRowDate = {
      ...pgRowBigintStr,
      id: 'pg-kiosk-2',
      status: 'suspenso',
      created_at: pgDateObj,
    };
    const mappedDate = mapFn(pgRowDate, [], [], []);
    assert.strictEqual(mappedDate.status, 'suspenso');
    assert.strictEqual(mappedDate.createdAt, 1731416400000);

    // Subcenário 9C: status ausente e created_at nulo no Postgres
    const pgRowNulls = {
      ...pgRowBigintStr,
      id: 'pg-kiosk-3',
      status: null,
      created_at: null,
    };
    const mappedNulls = mapFn(pgRowNulls, [], [], []);
    assert.strictEqual(mappedNulls.status, undefined, 'Status nulo no Postgres não deve virar ativo');
    assert.strictEqual(mappedNulls.createdAt, undefined, 'createdAt nulo no Postgres deve ser undefined');
    assert.strictEqual(resolveKioskStatus(mappedNulls), 'inconsistente');
    assert.strictEqual(resolveKioskRegistrationDate(mappedNulls), 'Data não informada');
    console.log('✅ Cenário 9 passou: Conversão de datas e status no PostgreSQL validada para BIGINT string, Date e nulls.');

    console.log('\n🎉 TODOS OS 9 CENÁRIOS DE CONFIABILIDADE PASSARAM COM SUCESSO!');
  } finally {
    if (fs.existsSync(testDbPath)) {
      try {
        fs.unlinkSync(testDbPath);
      } catch {}
    }
  }
}

runTests().catch((err) => {
  console.error('❌ Falha nos testes de confiabilidade:', err);
  process.exit(1);
});
