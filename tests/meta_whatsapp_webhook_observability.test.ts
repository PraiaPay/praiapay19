/**
 * PRAIAPAY — Testes Automatizados de Observabilidade Meta WhatsApp (wamid + Webhooks)
 *
 * Cobre em ambiente 100% isolado (Memória, SQLite temporário e PostgreSQL/PGlite):
 * 1. Aceite pela Meta (HTTP 2xx + wamid) grava `accepted_by_provider` (nunca `delivered`).
 * 2. Handshake GET do webhook Meta (challenge válido vs token inválido).
 * 3. Validação estrita de assinatura `X-Hub-Signature-256` (fail-closed contra webhook inválido).
 * 4. Processamento de eventos `sent` -> `delivered` -> `read` associados por `wamid`.
 * 5. Evento `failed` registra código/erro sanitizado sem expor telefone/OTP/token e sem bloquear `verifyOtp`.
 * 6. Deduplicação de eventos idênticos e proteção monotônica contra eventos fora de ordem.
 * 7. Paridade completa entre MemoryVerificationStorage, SqliteVerificationStorage (com migração de tabela legada)
 *    e PostgresVerificationStorage (PGlite + migrações 001..017).
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { MetaWhatsAppOtpProvider } from '../src/server/metaWhatsAppOtpProvider.js';
import { ServerVerificationService } from '../src/server/serverVerificationService.js';
import { MemoryVerificationStorage } from '../src/server/storage/MemoryVerificationStorage.js';
import { SqliteVerificationStorage } from '../src/server/storage/SqliteVerificationStorage.js';
import { PostgresVerificationStorage } from '../src/server/storage/PostgresVerificationStorage.js';
import { createMetaWhatsAppWebhookRouter } from '../src/server/metaWhatsAppWebhook.js';
import { runPendingMigrations } from '../src/db/migrator.js';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import type { IVerificationStorage } from '../src/server/storage/IVerificationStorage.js';

const FAKE_TOKEN = 'EAATestSystemUserTokenValorSeguro1234567890';
const FAKE_PHONE_ID = '1580074651844424';
const FAKE_TEMPLATE = 'praiapay_otp';
const FAKE_APP_SECRET = 'meta-app-secret-para-testes-hmac-sha256-seguro';
const FAKE_VERIFY_TOKEN = 'praiapay-verify-token-webhook-seguro';

function buildValidMetaEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    WHATSAPP_PROVIDER: 'meta',
    META_WHATSAPP_PHONE_NUMBER_ID: FAKE_PHONE_ID,
    META_WHATSAPP_SYSTEM_USER_ACCESS_TOKEN: FAKE_TOKEN,
    META_WHATSAPP_TEMPLATE_NAME: FAKE_TEMPLATE,
    META_WHATSAPP_TEMPLATE_LANGUAGE: 'pt_BR',
    META_WHATSAPP_API_VERSION: 'v21.0',
    META_WHATSAPP_APP_SECRET: FAKE_APP_SECRET,
    META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: FAKE_VERIFY_TOKEN,
    ...overrides,
  };
}

function signMetaPayload(rawJson: string, secret = FAKE_APP_SECRET): string {
  const digest = crypto.createHmac('sha256', secret).update(Buffer.from(rawJson, 'utf-8')).digest('hex');
  return `sha256=${digest}`;
}

function buildStatusWebhookPayload(params: {
  wamid: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestampSec: number;
  recipientPhone?: string;
  errors?: Array<{ code?: number; title?: string; message?: string }>;
}) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '1189561734009431',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '5511900000000',
                phone_number_id: FAKE_PHONE_ID,
              },
              statuses: [
                {
                  id: params.wamid,
                  status: params.status,
                  timestamp: String(params.timestampSec),
                  recipient_id: params.recipientPhone || '5511987654321',
                  ...(params.errors ? { errors: params.errors } : {}),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

async function startWebhookServer(
  storage: IVerificationStorage,
  env: NodeJS.ProcessEnv
): Promise<{ server: http.Server; baseUrl: string }> {
  const app = express();
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as any).rawBody = buf;
      },
    })
  );
  app.use('/api/verification/webhooks/meta', createMetaWhatsAppWebhookRouter({ storage, env }));

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as { port: number };
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}/api/verification/webhooks/meta`,
  };
}

async function runObservabilityScenarioSuite(
  label: string,
  storage: IVerificationStorage
): Promise<void> {
  const capturedLogs: string[] = [];
  const originalConsoleLog = console.log;
  console.log = (...args: any[]) => {
    const formatted = args
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ');
    capturedLogs.push(formatted);
    originalConsoleLog(...args);
  };

  let server: http.Server | null = null;

  try {
    let nextWamid = 'wamid.HBgNNTUxMTk4NzY1NDMyMBUCABEYEjAwMDAwMQ';
    let lastDispatchedCode = '';
    const rawTargetPhone = '(11) 98765-4321';
    const rawTargetPhoneDigits = '5511987654321';

    const wppProvider = new MetaWhatsAppOtpProvider({
      env: buildValidMetaEnv(),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        lastDispatchedCode = body.template.components[0].parameters[0].text;
        return new Response(
          JSON.stringify({
            messaging_product: 'whatsapp',
            contacts: [{ input: body.to, wa_id: body.to }],
            messages: [{ id: nextWamid }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    const svc = new ServerVerificationService(storage, undefined, wppProvider);
    const started = await startWebhookServer(storage, buildValidMetaEnv());
    server = started.server;
    const webhookUrl = started.baseUrl;

    // 1. Aceite pela Meta (HTTP 2xx + wamid) -> accepted_by_provider (NUNCA delivered)
    const send1 = await svc.sendOtp({
      targetType: 'cliente',
      targetId: `${label}-u1`,
      phoneNumber: rawTargetPhone,
      channel: 'whatsapp',
    });
    assert.equal(send1.success, true);
    assert.equal(send1.isSimulated, false);
    assert.equal(send1.deliveryStatus, 'accepted_by_provider');
    assert.equal(send1.devTestCode, undefined);

    const stored1 = await storage.getRecord(send1.verificationId);
    assert.ok(stored1, `[${label}] Registro OTP deve existir`);
    assert.equal(stored1.externalMessageId, nextWamid);
    assert.equal(stored1.providerName, 'meta_cloud_api');
    assert.equal(stored1.deliveryStatus, 'accepted_by_provider');

    const byWamid1 = await storage.getRecordByExternalMessageId(nextWamid);
    assert.equal(byWamid1?.id, send1.verificationId);

    // 2. Validação OTP funciona imediatamente sem esperar webhook (não-bloqueante)
    const verifyBeforeWebhook = await svc.verifyOtp({
      targetType: 'cliente',
      targetId: `${label}-u1`,
      verificationId: send1.verificationId,
      code: lastDispatchedCode,
    });
    assert.equal(verifyBeforeWebhook.success, true);
    assert.equal(verifyBeforeWebhook.verified, true);

    // 3. Handshake GET do Webhook Meta
    const badVerifyGet = await fetch(
      `${webhookUrl}?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=123456`
    );
    assert.equal(badVerifyGet.status, 403);

    const okVerifyGet = await fetch(
      `${webhookUrl}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(FAKE_VERIFY_TOKEN)}&hub.challenge=challenge_ok_99`
    );
    assert.equal(okVerifyGet.status, 200);
    assert.equal(await okVerifyGet.text(), 'challenge_ok_99');

    // 4. Webhooks inválidos (sem assinatura, assinatura adulterada, segredo ausente)
    const sentRaw = JSON.stringify(
      buildStatusWebhookPayload({
        wamid: nextWamid,
        status: 'sent',
        timestampSec: 1796840001,
        recipientPhone: rawTargetPhoneDigits,
      })
    );

    const missingSigRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: sentRaw,
    });
    assert.equal(missingSigRes.status, 401);

    const badSigRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': signMetaPayload(sentRaw, 'segredo-incorreto'),
      },
      body: sentRaw,
    });
    assert.equal(badSigRes.status, 401);

    const stillAccepted = await storage.getRecord(send1.verificationId);
    assert.equal(stillAccepted?.deliveryStatus, 'accepted_by_provider');

    // 5. Progressão sent -> delivered -> read com assinatura válida
    const sentOkRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': signMetaPayload(sentRaw),
      },
      body: sentRaw,
    });
    assert.equal(sentOkRes.status, 200);
    assert.deepEqual(await sentOkRes.json(), {
      success: true,
      processed: 1,
      applied: 1,
      duplicates: 0,
    });
    assert.equal((await storage.getRecord(send1.verificationId))?.deliveryStatus, 'sent');

    const deliveredRaw = JSON.stringify(
      buildStatusWebhookPayload({
        wamid: nextWamid,
        status: 'delivered',
        timestampSec: 1796840005,
        recipientPhone: rawTargetPhoneDigits,
      })
    );
    const deliveredRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': signMetaPayload(deliveredRaw),
      },
      body: deliveredRaw,
    });
    assert.equal(deliveredRes.status, 200);
    assert.equal((await storage.getRecord(send1.verificationId))?.deliveryStatus, 'delivered');

    // 6. Evento duplicado (`delivered` repetido) e evento atrasado (`sent` com timestamp novo após `delivered`)
    const dupDeliveredRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': signMetaPayload(deliveredRaw),
      },
      body: deliveredRaw,
    });
    assert.equal(dupDeliveredRes.status, 200);
    assert.deepEqual(await dupDeliveredRes.json(), {
      success: true,
      processed: 1,
      applied: 0,
      duplicates: 1,
    });
    assert.equal((await storage.getRecord(send1.verificationId))?.deliveryStatus, 'delivered');

    const lateSentRaw = JSON.stringify(
      buildStatusWebhookPayload({
        wamid: nextWamid,
        status: 'sent',
        timestampSec: 1796840099,
        recipientPhone: rawTargetPhoneDigits,
      })
    );
    const lateSentRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': signMetaPayload(lateSentRaw),
      },
      body: lateSentRaw,
    });
    assert.equal(lateSentRes.status, 200);
    assert.deepEqual(await lateSentRes.json(), {
      success: true,
      processed: 1,
      applied: 0,
      duplicates: 0,
    });
    assert.equal(
      (await storage.getRecord(send1.verificationId))?.deliveryStatus,
      'delivered',
      'Evento sent atrasado nunca pode regredir status delivered'
    );

    const readRaw = JSON.stringify(
      buildStatusWebhookPayload({
        wamid: nextWamid,
        status: 'read',
        timestampSec: 1796840110,
        recipientPhone: rawTargetPhoneDigits,
      })
    );
    const readRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': signMetaPayload(readRaw),
      },
      body: readRaw,
    });
    assert.equal(readRes.status, 200);
    assert.equal((await storage.getRecord(send1.verificationId))?.deliveryStatus, 'read');

    // 7. Falha de entrega (`failed`) associada por wamid + validação de OTP continua livre
    nextWamid = 'wamid.HBgNNTUxMTk5OTk5ODg4OBUCABEYEjAwMDAwMg';
    const send2 = await svc.sendOtp({
      targetType: 'cliente',
      targetId: `${label}-u2`,
      phoneNumber: '(11) 99999-8888',
      channel: 'whatsapp',
    });
    assert.equal(send2.success, true);
    assert.equal(send2.deliveryStatus, 'accepted_by_provider');
    const otpCode2 = lastDispatchedCode;

    const failedRaw = JSON.stringify(
      buildStatusWebhookPayload({
        wamid: nextWamid,
        status: 'failed',
        timestampSec: 1796840200,
        recipientPhone: '5511999998888',
        errors: [
          {
            code: 141006,
            title: `Payment method error sending to 11999998888 with token ${FAKE_TOKEN}`,
          },
        ],
      })
    );
    const failedRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': signMetaPayload(failedRaw),
      },
      body: failedRaw,
    });
    assert.equal(failedRes.status, 200);
    assert.deepEqual(await failedRes.json(), {
      success: true,
      processed: 1,
      applied: 1,
      duplicates: 0,
    });

    const stored2AfterFail = await storage.getRecord(send2.verificationId);
    assert.equal(stored2AfterFail?.deliveryStatus, 'failed');
    assert.equal(stored2AfterFail?.deliveryErrorCode, '141006');
    assert.equal(stored2AfterFail?.deliveryErrorMessage?.includes(FAKE_TOKEN), false);
    assert.equal(stored2AfterFail?.deliveryErrorMessage?.includes('11999998888'), false);

    // Webhook failed NÃO interfere na validação de OTP caso o código válido seja informado
    const verifyAfterFailWebhook = await svc.verifyOtp({
      targetType: 'cliente',
      targetId: `${label}-u2`,
      verificationId: send2.verificationId,
      code: otpCode2,
    });
    assert.equal(verifyAfterFailWebhook.success, true);
    assert.equal(verifyAfterFailWebhook.verified, true);

    // 8. Auditoria de logs: nunca contém OTP, token de acesso ou telefone completo
    const combinedLogs = capturedLogs.join('\n');
    assert.equal(combinedLogs.includes(FAKE_TOKEN), false, 'Logs não podem expor Access Token');
    assert.equal(combinedLogs.includes(FAKE_APP_SECRET), false, 'Logs não podem expor App Secret');
    assert.equal(combinedLogs.includes(rawTargetPhoneDigits), false, 'Logs não podem expor telefone completo');
    assert.equal(combinedLogs.includes('11999998888'), false, 'Logs não podem expor telefone completo');
    assert.equal(combinedLogs.includes(lastDispatchedCode), false, 'Logs não podem expor código OTP');

    // 9. Router sem App Secret configurado rejeita POST (fail-closed)
    const noSecretStarted = await startWebhookServer(storage, {});
    try {
      const noSecretRes = await fetch(noSecretStarted.baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signMetaPayload(sentRaw),
        },
        body: sentRaw,
      });
      assert.equal(noSecretRes.status, 403);
    } finally {
      await new Promise<void>((resolve) => noSecretStarted.server.close(() => resolve()));
    }
  } finally {
    console.log = originalConsoleLog;
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  }
}

async function run(): Promise<void> {
  console.log('=== TESTES DE OBSERVABILIDADE META WHATSAPP (WAMID + WEBHOOKS) ===\n');

  const prevNodeEnv = process.env.NODE_ENV;
  const prevSecret = process.env.BACKEND_SESSION_SECRET;
  process.env.BACKEND_SESSION_SECRET = 'segredo-teste-observabilidade-meta-whatsapp-32chars';
  process.env.NODE_ENV = 'production';

  try {
    // 1. MemoryVerificationStorage
    await runObservabilityScenarioSuite('mem', new MemoryVerificationStorage());
    console.log('✅ 1. Fluxo completo aprovado em MemoryVerificationStorage.');

    // 2. SqliteVerificationStorage (simulando upgrade automático de tabela legada sem colunas novas)
    const legacySqlitePath = path.join(
      os.tmpdir(),
      `praiapay-verif-legacy-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.sqlite`
    );
    try {
      const legacyDb = new DatabaseSync(legacySqlitePath);
      legacyDb.exec(`
        CREATE TABLE verification_records (
          id TEXT PRIMARY KEY,
          target_type TEXT NOT NULL,
          target_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          destination_hash TEXT NOT NULL,
          destination_masked TEXT NOT NULL,
          code_hash TEXT NOT NULL,
          salt TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          consumed INTEGER NOT NULL DEFAULT 0,
          consumed_at INTEGER,
          attempts_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          resend_count INTEGER NOT NULL DEFAULT 0,
          last_sent_at INTEGER NOT NULL,
          cooldown_seconds INTEGER NOT NULL DEFAULT 60
        );
      `);
      legacyDb.close();

      const sqliteStorage = new SqliteVerificationStorage(legacySqlitePath);
      try {
        await sqliteStorage.assertSchemaReady();
        await runObservabilityScenarioSuite('sqlite', sqliteStorage);
      } finally {
        sqliteStorage.close();
      }
      console.log('✅ 2. Upgrade de esquema legado + fluxo completo aprovados em SqliteVerificationStorage.');
    } finally {
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.rmSync(`${legacySqlitePath}${suffix}`, { force: true });
        } catch {
          // ignore
        }
      }
    }

    // 3. PostgresVerificationStorage + Migração 017 em PGlite isolado
    const pgHandle = await createIsolatedTempPostgresPool();
    try {
      const migRes = await runPendingMigrations(pgHandle.pool);
      assert.ok(
        migRes.applied.includes('017_whatsapp_delivery_observability'),
        'Migração 017 deve ser aplicada no PostgreSQL'
      );

      const pgStorage = new PostgresVerificationStorage(pgHandle.pool);
      await pgStorage.assertSchemaReady();
      await runObservabilityScenarioSuite('pg', pgStorage);
      console.log('✅ 3. Migração 017 + PostgresVerificationStorage (PGlite) aprovados.');
    } finally {
      await pgHandle.cleanup();
    }

    console.log('\n🎉 TODOS OS TESTES DE OBSERVABILIDADE META WHATSAPP PASSARAM!');
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    process.env.BACKEND_SESSION_SECRET = prevSecret;
  }
}

run().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE OBSERVABILIDADE META WHATSAPP:', err);
  process.exit(1);
});
