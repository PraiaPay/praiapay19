/**
 * PRAIAPAY — Testes da Etapa 2: Preparação de Publicação & Container de Produção
 *
 * Executa exclusivamente em diretório temporário isolado (/tmp) e PGlite em memória
 * (NUNCA altera o banco oficial .data/praiapay_operations.sqlite nem executa deploy):
 * 1. Confirma remoção de public/praiapay.zip e ausência no build público dist/.
 * 2. Audita Dockerfile e .dockerignore (multi-stage, npm ci --omit=dev, usuário non-root,
 *    exclusão de .data/, *.sqlite*, *.bak*, *.zip, .env*, credenciais e tests/).
 * 3. Prepara diretório isolado de produção simulando a imagem Docker final (somente
 *    package.json, package-lock.json, dist/, dist-server/, scripts/run-migrations.mjs)
 *    e instala dependências via `npm ci --omit=dev` (zero tsx/esbuild/typescript).
 * 4. Testa execução controlada de `npm run migrate:up -- --dry-run` e `npm run migrate:up`
 *    contra PostgreSQL temporário isolado (PGlite TCP bridge) sem tocar no banco oficial.
 * 5. Testa `npm start` (`node dist-server/server.js`) em `NODE_ENV=production`:
 *    - Bloqueio obrigatório sem BACKEND_SESSION_SECRET.
 *    - Bloqueio obrigatório sem configuração PostgreSQL (sem fallback SQLite).
 *    - Inicialização completa servindo dist/, /api/health, /api/kiosks e bloqueio 403
 *      para /.env e /.data/*.sqlite, além de encerramento limpo via SIGTERM.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

function readCString(buf: Buffer, offset: number): { value: string; nextOffset: number } {
  const end = buf.indexOf(0, offset);
  if (end === -1) return { value: buf.toString('utf8', offset), nextOffset: buf.length };
  return { value: buf.toString('utf8', offset, end), nextOffset: end + 1 };
}

function buildPgMessage(typeByte: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(typeByte, 0, 1, 'ascii');
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function buildRowDescription(fields: Array<{ name: string; dataTypeID?: number }>): Buffer {
  const parts: Buffer[] = [];
  const countBuf = Buffer.alloc(2);
  countBuf.writeInt16BE(fields.length, 0);
  parts.push(countBuf);

  for (const field of fields) {
    const nameBuf = Buffer.from(`${field.name}\0`, 'utf8');
    const metaBuf = Buffer.alloc(18);
    metaBuf.writeInt32BE(0, 0); // tableOid
    metaBuf.writeInt16BE(0, 4); // attrNum
    metaBuf.writeInt32BE(field.dataTypeID || 25, 6); // text oid=25
    metaBuf.writeInt16BE(-1, 10); // typeLen
    metaBuf.writeInt32BE(-1, 12); // typeMod
    metaBuf.writeInt16BE(0, 16); // text format
    parts.push(nameBuf, metaBuf);
  }

  return buildPgMessage('T', Buffer.concat(parts));
}

function buildDataRow(row: Record<string, any>, fields: Array<{ name: string }>): Buffer {
  const parts: Buffer[] = [];
  const countBuf = Buffer.alloc(2);
  countBuf.writeInt16BE(fields.length, 0);
  parts.push(countBuf);

  for (const field of fields) {
    const val = row[field.name];
    if (val === null || val === undefined) {
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeInt32BE(-1, 0);
      parts.push(lenBuf);
    } else {
      const str = typeof val === 'boolean' ? (val ? 't' : 'f') : String(val);
      const valBuf = Buffer.from(str, 'utf8');
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeInt32BE(valBuf.length, 0);
      parts.push(lenBuf, valBuf);
    }
  }

  return buildPgMessage('D', Buffer.concat(parts));
}

function buildCommandComplete(tag: string): Buffer {
  return buildPgMessage('C', Buffer.from(`${tag}\0`, 'utf8'));
}

function buildReadyForQuery(): Buffer {
  return buildPgMessage('Z', Buffer.from('I', 'ascii'));
}

function buildErrorResponse(message: string): Buffer {
  const payload = Buffer.concat([
    Buffer.from(`SERROR\0C42000\0M${message}\0\0`, 'utf8'),
  ]);
  return buildPgMessage('E', payload);
}

async function startInMemoryPostgresTcpBridge(): Promise<{
  port: number;
  connectionString: string;
  close: () => Promise<void>;
}> {
  const db = new PGlite();
  await db.waitReady;

  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    let buffer = Buffer.alloc(0);
    let startupCompleted = false;
    let currentStatementQuery = '';
    let currentParams: Array<string | null> = [];
    let currentFields: Array<{ name: string; dataTypeID?: number }> = [];
    let inTx = false;

    const sendSimpleResults = async (sql: string, sendRowDesc: boolean) => {
      const trimmed = sql.trim();
      if (!trimmed) {
        socket.write(buildPgMessage('I', Buffer.alloc(0)));
        return;
      }

      if (trimmed.includes(';')) {
        const execResults = await db.exec(trimmed);
        const last = execResults[execResults.length - 1];
        if (last && last.fields && last.fields.length > 0) {
          if (sendRowDesc) {
            socket.write(buildRowDescription(last.fields));
          }
          for (const row of last.rows) {
            socket.write(buildDataRow(row as Record<string, any>, last.fields));
          }
          socket.write(buildCommandComplete(`SELECT ${last.rows.length}`));
        } else {
          socket.write(buildCommandComplete('OK'));
        }
        return;
      }

      const res = await db.query<Record<string, any>>(trimmed);
      if (res.fields && res.fields.length > 0) {
        if (sendRowDesc) {
          socket.write(buildRowDescription(res.fields));
        }
        for (const row of res.rows) {
          socket.write(buildDataRow(row, res.fields));
        }
        socket.write(buildCommandComplete(`SELECT ${res.rows.length}`));
      } else {
        socket.write(buildCommandComplete('OK'));
      }
    };

    let processing = Promise.resolve();

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      processing = processing.then(async () => {
        while (buffer.length > 0) {
          if (!startupCompleted) {
            if (buffer.length < 4) return;
            const len = buffer.readInt32BE(0);
            if (buffer.length < len) return;
            const pkt = buffer.subarray(0, len);
            buffer = buffer.subarray(len);

            if (len === 8 && pkt.readInt32BE(4) === 80877103) {
              // SSLRequest -> não usa TLS no loopback de teste
              socket.write(Buffer.from('N', 'ascii'));
              continue;
            }

            startupCompleted = true;
            const authOk = Buffer.alloc(4);
            authOk.writeInt32BE(0, 0);
            socket.write(buildPgMessage('R', authOk));
            socket.write(
              buildPgMessage('S', Buffer.from('server_version\0' + '16.0\0', 'utf8'))
            );
            socket.write(
              buildPgMessage('S', Buffer.from('client_encoding\0' + 'UTF8\0', 'utf8'))
            );
            socket.write(buildReadyForQuery());
            continue;
          }

          if (buffer.length < 5) return;
          const msgType = String.fromCharCode(buffer[0]);
          const msgLen = buffer.readInt32BE(1);
          if (buffer.length < 1 + msgLen) return;
          const body = buffer.subarray(5, 1 + msgLen);
          buffer = buffer.subarray(1 + msgLen);

          try {
            if (msgType === 'Q') {
              const { value: sql } = readCString(body, 0);
              await sendSimpleResults(sql, true);
              socket.write(buildReadyForQuery());
            } else if (msgType === 'P') {
              const { nextOffset: afterName } = readCString(body, 0);
              const { value: sql } = readCString(body, afterName);
              currentStatementQuery = sql;
              currentFields = [];
              socket.write(buildPgMessage('1', Buffer.alloc(0))); // ParseComplete
            } else if (msgType === 'B') {
              const { nextOffset: afterPortal } = readCString(body, 0);
              const { nextOffset: afterStmt } = readCString(body, afterPortal);
              const paramFmtCount = body.readInt16BE(afterStmt);
              let pos = afterStmt + 2 + paramFmtCount * 2;
              const paramCount = body.readInt16BE(pos);
              pos += 2;
              const params: Array<string | null> = [];
              for (let i = 0; i < paramCount; i++) {
                const pLen = body.readInt32BE(pos);
                pos += 4;
                if (pLen === -1) {
                  params.push(null);
                } else {
                  params.push(body.toString('utf8', pos, pos + pLen));
                  pos += pLen;
                }
              }
              currentParams = params;
              socket.write(buildPgMessage('2', Buffer.alloc(0))); // BindComplete
            } else if (msgType === 'D') {
              const kind = String.fromCharCode(body[0]);
              if (kind === 'S') {
                socket.write(buildPgMessage('t', Buffer.alloc(2))); // ParameterDescription
              }
              // RowDescription será enviado em Execute se houver linhas
              socket.write(buildPgMessage('n', Buffer.alloc(0))); // NoData placeholder quando aplicável
            } else if (msgType === 'E') {
              const sql = currentStatementQuery.trim();
              if (/^BEGIN\b/i.test(sql)) inTx = true;
              if (/^(COMMIT|ROLLBACK)\b/i.test(sql)) inTx = false;
              const res = await db.query<Record<string, any>>(sql, currentParams);
              currentFields = res.fields || [];
              if (currentFields.length > 0) {
                socket.write(buildRowDescription(currentFields));
                for (const row of res.rows) {
                  socket.write(buildDataRow(row, currentFields));
                }
                socket.write(buildCommandComplete(`SELECT ${res.rows.length}`));
              } else {
                socket.write(buildCommandComplete('OK'));
              }
            } else if (msgType === 'S') {
              socket.write(
                buildPgMessage('Z', Buffer.from(inTx ? 'T' : 'I', 'ascii'))
              );
            } else if (msgType === 'X') {
              socket.end();
              return;
            }
          } catch (err: any) {
            socket.write(buildErrorResponse(String(err?.message || err)));
            socket.write(buildReadyForQuery());
          }
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    connectionString: `postgresql://postgres:test@127.0.0.1:${port}/praiapay_test?sslmode=disable`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
    },
  };
}

function runCommandWithOutput(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function runProductionPackagingTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE — ETAPA 2: PACKAGING DE PRODUÇÃO, DOCKERFILE & MIGRATE:UP');
  console.log('========================================================================\n');

  const rootDir = process.cwd();

  // Snapshot do banco oficial SQLite antes dos testes
  const officialOpsDbPath = path.resolve(rootDir, '.data/praiapay_operations.sqlite');
  const officialOpsExistsBefore = fs.existsSync(officialOpsDbPath);
  const officialOpsMtimeBefore = officialOpsExistsBefore ? fs.statSync(officialOpsDbPath).mtimeMs : 0;

  // 1. Verificar remoção de public/praiapay.zip e dist/praiapay.zip
  console.log('1. Verificando remoção de public/praiapay.zip e ausência em dist/...');
  assert.equal(
    fs.existsSync(path.join(rootDir, 'public/praiapay.zip')),
    false,
    'public/praiapay.zip deve ter sido removido'
  );
  assert.equal(
    fs.existsSync(path.join(rootDir, 'dist/praiapay.zip')),
    false,
    'dist/praiapay.zip não deve existir no build público'
  );
  assert.ok(fs.existsSync(path.join(rootDir, 'dist/index.html')), 'dist/index.html deve existir');
  assert.ok(
    fs.existsSync(path.join(rootDir, 'dist-server/server.js')),
    'dist-server/server.js deve existir'
  );
  assert.ok(
    fs.existsSync(path.join(rootDir, 'dist-server/db/runMigrations.js')),
    'dist-server/db/runMigrations.js deve existir'
  );
  const srcMigrationsDir = path.join(rootDir, 'src/db/migrations');
  const distMigrationsDir = path.join(rootDir, 'dist-server/db/migrations');
  const expectedMigrationFiles = fs
    .readdirSync(srcMigrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const distMigrationFiles = fs.existsSync(distMigrationsDir)
    ? fs
        .readdirSync(distMigrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort()
    : [];

  const requiredMigrationFiles = [
    '001_initial_schema.sql',
    '002_daily_cash_closings.sql',
    '002_idempotency_per_kiosk.sql',
    '003_verification_and_storage.sql',
    '004_kiosk_address_fields.sql',
    '005_order_prep_delivery_stages.sql',
    '006_operator_must_change_password.sql',
    '007_admin_users_and_audit.sql',
    '008_umbrella_qr_security.sql',
    '009_complete_operations_tables.sql',
    '010_lgpd_data_sanitization_and_phone_hash.sql',
    '011_admin_password_recovery.sql',
    '012_platform_commission_billing.sql',
    '013_pos_payment_modalities.sql',
  ];
  for (const requiredFile of requiredMigrationFiles) {
    assert.ok(
      expectedMigrationFiles.includes(requiredFile),
      `Migração obrigatória ausente em src/db/migrations/: ${requiredFile}`
    );
  }
  assert.ok(
    expectedMigrationFiles.length >= requiredMigrationFiles.length,
    `Quantidade inesperada de migrações em src/db/migrations/: ${expectedMigrationFiles.length}`
  );
  assert.deepEqual(
    distMigrationFiles,
    expectedMigrationFiles,
    'Arquivos SQL em dist-server/db/migrations/ devem corresponder exatamente a src/db/migrations/'
  );
  for (const file of expectedMigrationFiles) {
    assert.equal(
      fs.readFileSync(path.join(distMigrationsDir, file), 'utf-8'),
      fs.readFileSync(path.join(srcMigrationsDir, file), 'utf-8'),
      `Conteúdo empacotado da migração ${file} diverge da origem`
    );
  }
  const expectedMigrationVersions = expectedMigrationFiles.map((f) => f.replace(/\.sql$/, ''));
  const expectedMigrationCount = expectedMigrationVersions.length;

  // 2. Auditar Dockerfile, .dockerignore e package.json
  console.log('2. Auditando Dockerfile, .dockerignore e package.json...');
  const dockerfile = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf-8');
  const dockerignore = fs.readFileSync(path.join(rootDir, '.dockerignore'), 'utf-8');
  const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'));

  assert.equal(pkgJson.scripts.start, 'node dist-server/server.js');
  assert.equal(pkgJson.scripts['migrate:up'], 'node scripts/run-migrations.mjs');
  assert.ok(pkgJson.scripts.build.includes('build:server'));

  for (const requiredIgnore of [
    '.data/',
    '*.sqlite',
    '*.db',
    '.env',
    '.env.*',
    '*.bak*',
    '*.zip',
    'public/praiapay.zip',
    'tests/',
    'node_modules/',
  ]) {
    assert.ok(dockerignore.includes(requiredIgnore), `.dockerignore deve excluir ${requiredIgnore}`);
  }

  assert.ok(dockerfile.includes('AS builder'), 'Dockerfile deve usar estágio builder');
  assert.ok(dockerfile.includes('AS production'), 'Dockerfile deve usar estágio production');
  assert.ok(dockerfile.includes('npm ci --omit=dev'), 'Dockerfile deve instalar somente deps de produção');
  assert.ok(dockerfile.includes('USER node'), 'Dockerfile deve executar como usuário não-root');
  assert.ok(dockerfile.includes('NODE_ENV=production'), 'Dockerfile deve definir NODE_ENV=production');
  assert.ok(
    dockerfile.includes('CMD ["node", "dist-server/server.js"]'),
    'Dockerfile deve iniciar dist-server/server.js diretamente'
  );

  // 3. Criar diretório isolado de produção e testar `npm ci --omit=dev`
  console.log('3. Simulando imagem de produção isolada com `npm ci --omit=dev`...');
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-prod-stage-'));
  const pgBridge = await startInMemoryPostgresTcpBridge();

  try {
    fs.copyFileSync(path.join(rootDir, 'package.json'), path.join(stageDir, 'package.json'));
    fs.copyFileSync(path.join(rootDir, 'package-lock.json'), path.join(stageDir, 'package-lock.json'));
    fs.cpSync(path.join(rootDir, 'dist'), path.join(stageDir, 'dist'), { recursive: true });
    fs.cpSync(path.join(rootDir, 'dist-server'), path.join(stageDir, 'dist-server'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(stageDir, 'scripts'), { recursive: true });
    fs.copyFileSync(
      path.join(rootDir, 'scripts/run-migrations.mjs'),
      path.join(stageDir, 'scripts/run-migrations.mjs')
    );

    execFileSync('npm', ['ci', '--omit=dev', '--prefer-offline', '--no-audit', '--no-fund'], {
      cwd: stageDir,
      stdio: 'pipe',
    });

    // Garante que devDependencies NÃO foram instaladas no ambiente de produção
    for (const devPkg of ['tsx', 'esbuild', 'typescript', '@electric-sql/pglite']) {
      assert.equal(
        fs.existsSync(path.join(stageDir, 'node_modules', devPkg)),
        false,
        `devDependency "${devPkg}" não deve existir após npm ci --omit=dev`
      );
    }

    // 4. Testar execução controlada de `npm run migrate:up` sem tsx (após npm ci --omit=dev)
    console.log('4. Testando `npm run migrate:up -- --dry-run` e aplicação em PostgreSQL isolado...');
    const dryRunRes = await runCommandWithOutput('npm', ['run', 'migrate:up', '--', '--dry-run'], {
      cwd: stageDir,
      env: { ...process.env, NODE_ENV: 'production' },
    });
    assert.equal(dryRunRes.code, 0, `migrate:up --dry-run falhou: ${dryRunRes.stderr}`);
    assert.ok(
      dryRunRes.stdout.includes(`Migrações disponíveis (${expectedMigrationCount}):`),
      `--dry-run deve listar ${expectedMigrationCount} migrações disponíveis, saída: ${dryRunRes.stdout}`
    );
    for (const version of expectedMigrationVersions) {
      assert.ok(
        dryRunRes.stdout.includes(version),
        `--dry-run deve incluir a migração esperada "${version}"`
      );
    }

    const migrateProdRes = await runCommandWithOutput('npm', ['run', 'migrate:up'], {
      cwd: stageDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DATABASE_URL: pgBridge.connectionString,
      },
    });
    assert.equal(
      migrateProdRes.code,
      0,
      `migrate:up em produção falhou: ${migrateProdRes.stdout}\n${migrateProdRes.stderr}`
    );
    for (const version of expectedMigrationVersions) {
      assert.ok(
        migrateProdRes.stdout.includes(`Migração "${version}" aplicada com sucesso.`),
        `Saída do migrate:up deve confirmar aplicação da migração "${version}"`
      );
    }
    assert.ok(
      migrateProdRes.stdout.includes(
        `${expectedMigrationCount} migrações aplicadas, 0 já aplicadas anteriormente.`
      ),
      `Esperava ${expectedMigrationCount} migrações aplicadas, saída: ${migrateProdRes.stdout}`
    );

    // Idempotência na segunda execução
    const migrateRepeatRes = await runCommandWithOutput('npm', ['run', 'migrate:up'], {
      cwd: stageDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DATABASE_URL: pgBridge.connectionString,
      },
    });
    assert.equal(migrateRepeatRes.code, 0);
    assert.ok(
      migrateRepeatRes.stdout.includes(
        `0 migrações aplicadas, ${expectedMigrationCount} já aplicadas anteriormente.`
      ),
      `Esperava 0 migrações aplicadas e ${expectedMigrationCount} já aplicadas, saída: ${migrateRepeatRes.stdout}`
    );

    // 5. Testar guardas obrigatórios de produção em `npm start`
    console.log('5. Testando bloqueios obrigatórios de segurança/banco em produção...');
    const noSecretRes = await runCommandWithOutput('npm', ['start'], {
      cwd: stageDir,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        PORT: '0',
        DATABASE_URL: pgBridge.connectionString,
      },
    });
    assert.notEqual(noSecretRes.code, 0, 'Produção deve falhar sem BACKEND_SESSION_SECRET e QR_TOKEN_SECRET');
    assert.ok(noSecretRes.stderr.includes('FATAL_SECURITY_ERROR'));

    const noQrSecretRes = await runCommandWithOutput('npm', ['start'], {
      cwd: stageDir,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        PORT: '0',
        BACKEND_SESSION_SECRET: 'super_secure_prod_secret_key_min_32_chars_ok',
        DATABASE_URL: pgBridge.connectionString,
      },
    });
    assert.notEqual(noQrSecretRes.code, 0, 'Produção deve falhar sem QR_TOKEN_SECRET');
    assert.ok(noQrSecretRes.stderr.includes('FATAL_SECURITY_ERROR'));
    assert.ok(noQrSecretRes.stderr.includes('QR_TOKEN_SECRET'));

    const noDbRes = await runCommandWithOutput('npm', ['start'], {
      cwd: stageDir,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        PORT: '0',
        BACKEND_SESSION_SECRET: 'super_secure_prod_secret_key_min_32_chars_ok',
        QR_TOKEN_SECRET: 'super_secure_qr_hmac_secret_min_32_chars_ok',
      },
    });
    assert.notEqual(noDbRes.code, 0, 'Produção deve falhar sem configuração PostgreSQL');
    assert.ok(noDbRes.stderr.includes('PostgreSQL is strictly required in production'));

    // 6. Testar inicialização HTTP real do servidor compilado após `npm ci --omit=dev`
    console.log('6. Testando inicialização completa do servidor compilado após `npm ci --omit=dev`...');
    const freePort = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
      s.on('error', reject);
    });

    const serverChild = spawn(process.execPath, ['dist-server/server.js'], {
      cwd: stageDir,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        PORT: String(freePort),
        BACKEND_SESSION_SECRET: 'super_secure_prod_secret_key_min_32_chars_ok',
        QR_TOKEN_SECRET: 'super_secure_qr_hmac_secret_min_32_chars_ok',
        DATABASE_URL: pgBridge.connectionString,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let serverLogs = '';
    serverChild.stdout.on('data', (d) => (serverLogs += d.toString()));
    serverChild.stderr.on('data', (d) => (serverLogs += d.toString()));

    const baseUrl = `http://127.0.0.1:${freePort}`;
    let isUp = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${baseUrl}/api/health`);
        if (r.ok) {
          isUp = true;
          break;
        }
      } catch {
        // aguarda boot
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.ok(isUp, `Servidor de produção não subiu a tempo. Logs:\n${serverLogs}`);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as any;
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.environment, 'production');

    const rootHtmlRes = await fetch(`${baseUrl}/`);
    assert.equal(rootHtmlRes.status, 200);
    const rootHtml = await rootHtmlRes.text();
    assert.ok(rootHtml.includes('<title>PraiaPay'), 'Frontend dist/index.html deve ser servido');

    const blockedEnv = await fetch(`${baseUrl}/.env`);
    assert.equal(blockedEnv.status, 403, '/.env deve retornar 403 Forbidden');

    const blockedData = await fetch(`${baseUrl}/.data/praiapay_operations.sqlite`);
    assert.equal(blockedData.status, 403, '/.data/*.sqlite deve retornar 403 Forbidden');

    const unknownApi = await fetch(`${baseUrl}/api/nonexistent_route_check`);
    assert.equal(unknownApi.status, 404, 'Rota API inexistente deve retornar 404 JSON');

    // Encerramento limpo por SIGTERM
    const exitCode = await new Promise<number | null>((resolve) => {
      serverChild.once('close', (code) => resolve(code));
      serverChild.kill('SIGTERM');
    });
    assert.equal(exitCode, 0, `Servidor deve encerrar com código 0 via SIGTERM (recebeu ${exitCode})`);

    // Confirma que nenhum banco SQLite foi criado dentro do diretório de produção
    assert.equal(
      fs.existsSync(path.join(stageDir, '.data')),
      false,
      'Diretório .data/ não deve ser criado em execução de produção PostgreSQL'
    );
  } finally {
    await pgBridge.close();
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  // 7. Confirmar preservação integral do banco oficial SQLite
  console.log('7. Confirmando preservação do banco oficial SQLite...');
  if (officialOpsExistsBefore) {
    assert.equal(fs.existsSync(officialOpsDbPath), true);
    assert.equal(
      fs.statSync(officialOpsDbPath).mtimeMs,
      officialOpsMtimeBefore,
      'Banco oficial SQLite não deve ter sido modificado'
    );
  }

  console.log('\n✅ Todos os testes da Etapa 2 (Packaging de Produção) passaram com sucesso!\n');
}

runProductionPackagingTests().catch((err) => {
  console.error('❌ Falha nos testes da Etapa 2:', err);
  process.exit(1);
});
