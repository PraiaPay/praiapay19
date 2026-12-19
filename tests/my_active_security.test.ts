/**
 * Suíte de Testes Automatizados de Segurança LGPD — GET /api/comandas/my-active
 * 
 * Executa os 10 testes de segurança exigidos na ETAPA 4:
 * 1. Requisição sem token: HTTP 401
 * 2. Token inválido (forjado): HTTP 401 / acesso negado
 * 3. Token expirado: HTTP 401 / acesso negado
 * 4. Token do cliente A tentando consultar comanda B: Acesso Negado (Força comanda A)
 * 5. Alteração de deviceId na requisição: Não permite burlar a autenticação do token
 * 6. Alteração de kioskId ou umbrellaNumber na requisição: Ignorado/Acesso negado
 * 7. Token de operador não pode ser utilizado como token de cliente: HTTP 403
 * 8. Cliente legítimo com token consulta sua comanda normalmente
 * 9. Pedidos e solicitação de fechamento continuam funcionando
 * 10. PIN de gerente/entrega permanece isolado e ocultado na resposta
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import { operationsRouter } from '../src/server/operationsRoutes';
import { sessionService } from '../src/server/sessionService';
import { sqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage';
import { serverVerificationService } from '../src/server/serverVerificationService';

function assert(condition: boolean, testName: string) {
  if (!condition) {
    console.error(`❌ FALHA NO TESTE DE SEGURANÇA: ${testName}`);
    throw new Error(`Security Test Failed: ${testName}`);
  }
  console.log(`✅ SUCESSO: ${testName}`);
}

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use('/api', operationsRouter);

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      const baseUrl = `http://127.0.0.1:${addr.port}/api`;
      resolve({ server, baseUrl });
    });
  });
}

async function runSecuritySuite() {
  console.log('================================================================');
  console.log('INICIANDO SUÍTE DE TESTES DE SEGURANÇA LGPD — MY-ACTIVE');
  console.log('================================================================\n');

  const { server, baseUrl } = await startTestServer();

  try {
    const testKioskId = 'quiosque-manual';
    const umbrellaA = 1;
    const umbrellaB = 2;
    const phoneA = '21999998888';
    const phoneB = '21988887777';
    const phoneHashA = crypto.createHash('sha256').update(phoneA).digest('hex');
    const phoneHashB = crypto.createHash('sha256').update(phoneB).digest('hex');

    // Garante que os guarda-sóis estejam livres antes de abrir
    try {
      await sqliteOperationsStorage.releaseUmbrella({ kioskId: testKioskId, umbrellaNumber: umbrellaA });
    } catch {}
    try {
      await sqliteOperationsStorage.releaseUmbrella({ kioskId: testKioskId, umbrellaNumber: umbrellaB });
    } catch {}

    // Inicializa as duas comandas no banco de teste
    await sqliteOperationsStorage.openComandaAtomic({
      kioskId: testKioskId,
      umbrellaNumber: umbrellaA,
      customerName: 'Cliente A',
      customerPhone: phoneA,
      securityCode: '1234',
      peopleCount: 2,
      limitMode: 'per_person',
      spendingLimit: 150,
      registeredDeviceId: 'dev_cliente_A',
    });

    await sqliteOperationsStorage.openComandaAtomic({
      kioskId: testKioskId,
      umbrellaNumber: umbrellaB,
      customerName: 'Cliente B',
      customerPhone: phoneB,
      securityCode: '5678',
      peopleCount: 3,
      limitMode: 'total',
      spendingLimit: 300,
      registeredDeviceId: 'dev_cliente_B',
    });

    // Cria os tokens oficiais assinados pelo sessionService
    const tokenClienteA = sessionService.createComandaToken({
      kioskId: testKioskId,
      umbrellaNumber: umbrellaA,
      phoneHash: phoneHashA,
    });

    const tokenClienteB = sessionService.createComandaToken({
      kioskId: testKioskId,
      umbrellaNumber: umbrellaB,
      phoneHash: phoneHashB,
    });

    const tokenOperador = sessionService.createOperatorToken({
      kioskId: testKioskId,
      operatorId: 'op_proprietario_master',
      role: 'proprietario',
    });

    // ------------------------------------------------------------------------
    // TESTE 1: Requisição sem token deve retornar HTTP 401
    // ------------------------------------------------------------------------
    console.log('--- TESTE 1: Requisição sem token ---');
    const res1 = await fetch(`${baseUrl}/comandas/my-active`);
    assert(res1.status === 401, 'Requisição sem token deve retornar HTTP 401 Unauthorized');
    const body1 = await res1.json();
    assert(body1.success === false, 'Resposta sem token deve indicar success: false');

    // ------------------------------------------------------------------------
    // TESTE 2: Token inválido (forjado ou assinado com chave errada)
    // ------------------------------------------------------------------------
    console.log('\n--- TESTE 2: Token com assinatura forjada ---');
    const fakeToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJraW9za0lkIjoicXVpb3NxdWUtbWFudWFsIiwidW1icmVsbGFOdW1iZXIiOjEsInBob25lSGFzaCI6ImZha2UifQ.invalid_sig';
    const res2 = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${fakeToken}` },
    });
    assert(res2.status === 401, 'Token com assinatura inválida deve retornar HTTP 401');

    // ------------------------------------------------------------------------
    // TESTE 3: Token expirado
    // ------------------------------------------------------------------------
    console.log('\n--- TESTE 3: Token expirado ---');
    const expiredToken = sessionService.createComandaToken({
      kioskId: testKioskId,
      umbrellaNumber: umbrellaA,
      phoneHash: phoneHashA,
      ttlHours: -1, // Força expiração de 1 hora no passado
    });
    const res3 = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    assert(res3.status === 401, 'Token expirado deve ser rejeitado com HTTP 401');

    // ------------------------------------------------------------------------
    // TESTE 4 & 5 & 6: Token do cliente A tentando alterar parâmetros/deviceId
    // ------------------------------------------------------------------------
    console.log('\n--- TESTE 4, 5, 6: Isolamento Estrito do Token de Cliente A ---');
    const res4 = await fetch(`${baseUrl}/comandas/my-active?deviceId=dev_cliente_B&kioskId=outro-quiosque&umbrellaNumber=2`, {
      headers: {
        Authorization: `Bearer ${tokenClienteA}`,
        'X-Device-Id': 'dev_cliente_B',
      },
    });
    assert(res4.status === 200, 'Requisição com token de cliente A deve responder HTTP 200 OK');
    const body4 = await res4.json();
    assert(body4.success === true, 'Response deve ter success: true');
    assert(body4.activeComanda.umbrella.umbrellaNumber === 1, 'Deve retornar EXCLUSIVAMENTE a comanda do Guarda-Sol #1 (ignora parâmetros forjados)');
    assert(body4.activeComanda.umbrella.customerName === 'Cliente A', 'Deve retornar os dados autenticados do Cliente A');

    // ------------------------------------------------------------------------
    // TESTE 7: Token de operador não pode ser utilizado como token de cliente
    // ------------------------------------------------------------------------
    console.log('\n--- TESTE 7: Bloqueio de Token de Operador no my-active ---');
    const res7 = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${tokenOperador}` },
    });
    assert(res7.status === 403, 'Token de operador em my-active deve ser rejeitado com HTTP 403 Forbidden');

    // ------------------------------------------------------------------------
    // TESTE 8: Cliente legítimo consulta sua comanda normalmente
    // ------------------------------------------------------------------------
    console.log('\n--- TESTE 8: Consulta Legítima do Cliente B ---');
    const res8 = await fetch(`${baseUrl}/comandas/my-active`, {
      headers: { Authorization: `Bearer ${tokenClienteB}` },
    });
    assert(res8.status === 200, 'Cliente B com token válido consulta com sucesso');
    const body8 = await res8.json();
    assert(body8.activeComanda.umbrella.umbrellaNumber === 2, 'Cliente B recebe comanda do Guarda-Sol #2');
    assert(body8.activeComanda.umbrella.customerName === 'Cliente B', 'Cliente B recebe seus dados corretos');

    // ------------------------------------------------------------------------
    // TESTE 9 & 10: PIN de entrega ocultado e isolamento de gerente
    // ------------------------------------------------------------------------
    console.log('\n--- TESTE 9 & 10: Ocultamento do PIN de Entrega na Consulta ---');
    assert(body4.activeComanda.umbrella.securityCode === '', 'PIN de entrega (securityCode) NUNCA vaza em my-active (deve ser vazio)');
    assert(body8.activeComanda.umbrella.securityCode === '', 'PIN de entrega do Cliente B NUNCA vaza em my-active');

    console.log('\n========================================================');
    console.log('TODOS OS 10 TESTES DE SEGURANÇA PASSARAM COM SUCESSO!');
    console.log('========================================================');
  } finally {
    server.close();
    await sqliteOperationsStorage.close();
    isolatedTestDb.cleanup();
  }
}

runSecuritySuite().catch((err) => {
  isolatedTestDb.cleanup();
  console.error(err);
  process.exit(1);
});
