/**
 * PRAIAPAY — Ponto de Entrada do Servidor Full-Stack (Express + Vite)
 * 
 * Regras Obrigatórias do Ambiente:
 * 1. O servidor deve escutar obrigatoriamente na porta 3000 e host 0.0.0.0.
 * 2. Em desenvolvimento (`NODE_ENV !== 'production'`), monta `vite.middlewares` no Express.
 * 3. Rotas de API são montadas em `/api/*` antes dos middlewares do Vite.
 * 4. Em produção (`NODE_ENV === 'production'`), serve o build estático de `dist/`.
 * 5. Nenhum segredo ou chave privada é exposta ao cliente.
 */

// Define o fuso horário padrão do processo Node.js para o horário de Brasília
process.env.TZ = 'America/Sao_Paulo';

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { sanitizeErrorMessage } from './src/server/utils/sensitiveRedaction.js';
import { inspectStartupServerSecrets } from './src/server/utils/serverSecrets.js';

export function applyManagedPostgresBootstrapDefault(
  env: NodeJS.ProcessEnv = process.env
): 'explicit' | 'auto_postgres' | 'default' {
  const explicitAdapter = env.FORCE_STORAGE_ADAPTER?.trim();
  if (explicitAdapter) {
    return 'explicit';
  }
  if (env.SQL_HOST?.trim()) {
    env.FORCE_STORAGE_ADAPTER = 'postgres';
    return 'auto_postgres';
  }
  return 'default';
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveServerBindConfig(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): { port: number; host: string } {
  let cliPort: number | undefined;
  let cliHost: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        cliPort = parsed;
      }
      i += 1;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        cliPort = parsed;
      }
    } else if (arg === '--host' && argv[i + 1]) {
      cliHost = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--host=')) {
      cliHost = arg.slice('--host='.length).trim();
    }
  }

  const envPort = Number(env.PORT);
  const port =
    cliPort ??
    (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 3000);
  const host = cliHost || '0.0.0.0';
  return { port, host };
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  const { port: PORT, host: HOST } = resolveServerBindConfig();
  const isProduction = process.env.NODE_ENV === 'production';

  // Validação mandatória dos segredos criptográficos do servidor (BACKEND_SESSION_SECRET e QR_TOKEN_SECRET)
  const secretDiagnostics = inspectStartupServerSecrets(process.env);
  if (secretDiagnostics.errors.length > 0) {
    for (const errMsg of secretDiagnostics.errors) {
      console.error(errMsg);
    }
    process.exit(1);
  }
  if (secretDiagnostics.missingInDev.length > 0) {
    console.warn(
      `[SECURITY_WARNING] Variáveis ausentes em desenvolvimento/preview (${secretDiagnostics.missingInDev.join(', ')}). ` +
        `Chaves efêmeras em memória estão ativas nesta execução — sessões e/ou QR Codes emitidos não persistirão após reinício ou entre múltiplas instâncias até que essas variáveis sejam configuradas externamente.`
    );
  }

  // Parser de JSON com limite seguro e captura de rawBody para validação HMAC-SHA256 de webhooks
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as any).rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  // Política explícita de origens CORS autorizadas (antes das rotas de API e preflight OPTIONS)
  const { createCorsMiddleware } = await import('./src/server/corsConfig.js');
  app.use(createCorsMiddleware());

  // Cabeçalhos de segurança (Zero Telemetria, isolamento)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    next();
  });

  // Bloqueio rigoroso de segurança contra exposição de arquivos confidenciais do servidor (.data, .sqlite, .db, .env, dotfiles)
  app.use((req, res, next) => {
    let normalizedUrl = '';
    try {
      normalizedUrl = decodeURIComponent(req.path).toLowerCase();
    } catch {
      return res.status(400).send('Bad Request');
    }

    // Permitir explicitamente arquivos de bundling do Vite em desenvolvimento (/node_modules/.vite/...)
    if (normalizedUrl.includes('/node_modules/.vite/') || normalizedUrl.includes('/.vite/')) {
      return next();
    }

    if (
      normalizedUrl.startsWith('/.data') ||
      normalizedUrl.includes('/.data/') ||
      normalizedUrl.includes('.sqlite') ||
      normalizedUrl.includes('.db') ||
      normalizedUrl.includes('.env') ||
      normalizedUrl.startsWith('/.git') ||
      normalizedUrl.startsWith('/.env')
    ) {
      return res.status(403).json({
        error: 'Forbidden',
        message: 'Acesso negado: recurso confidencial do servidor.',
      });
    }
    next();
  });

  // Healthcheck
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      service: 'PraiaPay Full-Stack Server',
      timestamp: new Date().toISOString(),
      environment: isProduction ? 'production' : 'development',
    });
  });

  // Ativação condicional de PostgreSQL no bootstrap HTTP quando Cloud SQL gerenciado (SQL_HOST) estiver presente
  // e FORCE_STORAGE_ADAPTER não tiver sido explicitamente definida (respeita FORCE_STORAGE_ADAPTER=sqlite/postgres).
  const adapterBootstrapMode = applyManagedPostgresBootstrapDefault(process.env);

  // Validação explícita de adaptador e caminho antes da abertura do banco
  const { OperationsStorageFactory } = await import('./src/server/storage/storageFactory.js');
  const { VerificationStorageFactory } = await import('./src/server/storage/verificationStorageFactory.js');
  const selectedAdapter = OperationsStorageFactory.getSelectedAdapterName();

  if (selectedAdapter === 'sqlite') {
    const {
      OFFICIAL_OPERATIONS_DB_PATH,
      OFFICIAL_VERIFICATION_DB_PATH,
      resolveSqliteDbPath,
      validateSqlitePathForServerStartup,
    } = await import('./src/server/storage/dbPaths.js');

    try {
      const resolvedOps = resolveSqliteDbPath({
        envVarName: 'OPERATIONS_DB_PATH',
        defaultPath: OFFICIAL_OPERATIONS_DB_PATH,
      });
      validateSqlitePathForServerStartup({
        resolved: resolvedOps,
        officialPath: OFFICIAL_OPERATIONS_DB_PATH,
        envVarName: 'OPERATIONS_DB_PATH',
      });

      const resolvedVerif = resolveSqliteDbPath({
        envVarName: 'VERIFICATION_DB_PATH',
        defaultPath: OFFICIAL_VERIFICATION_DB_PATH,
      });
      validateSqlitePathForServerStartup({
        resolved: resolvedVerif,
        officialPath: OFFICIAL_VERIFICATION_DB_PATH,
        envVarName: 'VERIFICATION_DB_PATH',
      });
    } catch (err: any) {
      console.error(
        `[FATAL_STORAGE_ERROR] Inicialização do servidor abortada antes da abertura do banco: ${sanitizeErrorMessage(err)}`
      );
      process.exit(1);
    }
  }

  // Abertura e validação mandatória de prontidão do esquema antes de aceitar tráfego
  let storage: Awaited<ReturnType<typeof OperationsStorageFactory.getStorage>>;
  try {
    storage = OperationsStorageFactory.getStorage();
    if (typeof (storage as any).assertSchemaReady === 'function') {
      await (storage as any).assertSchemaReady();
    }
  } catch (err: any) {
    console.error(
      `[FATAL_STORAGE_ERROR] Inicialização do servidor abortada: ${sanitizeErrorMessage(err, 'Esquema de dados pendente ou inacessível.')}`
    );
    process.exit(1);
  }

  let verifStorage: Awaited<ReturnType<typeof VerificationStorageFactory.getStorage>>;
  try {
    verifStorage = VerificationStorageFactory.getStorage();
    if (typeof (verifStorage as any).assertSchemaReady === 'function') {
      await (verifStorage as any).assertSchemaReady();
    }
  } catch (err: any) {
    console.error(
      `[FATAL_STORAGE_ERROR] Inicialização do servidor abortada: ${sanitizeErrorMessage(err, 'Esquema de verificação pendente ou inacessível.')}`
    );
    await storage.close().catch(() => {});
    process.exit(1);
  }

  // Registro claro de diagnóstico de persistência na inicialização (sem dados sensíveis)
  console.log(
    `[STORAGE] Adaptador selecionado: ${selectedAdapter}${
      adapterBootstrapMode === 'auto_postgres'
        ? ' (ativado automaticamente no bootstrap via SQL_HOST)'
        : !isProduction && selectedAdapter === 'sqlite'
          ? ' (explícito em desenvolvimento)'
          : ''
    }`
  );
  if (selectedAdapter === 'postgres') {
    const { inspectPostgresPoolConfig } = await import('./src/server/storage/postgresConfig.js');
    const pgDiag = inspectPostgresPoolConfig(undefined, process.env);
    console.log(
      `[STORAGE] OperationsStorage: ${storage.constructor.name} | VerificationStorage: ${verifStorage.constructor.name} | Origem: ${pgDiag.source} | Modo: ${pgDiag.mode} | assertSchemaReady: OK`
    );
  }
  if (typeof (storage as any).getStartupDiagnostics === 'function') {
    const opsDiag = (storage as any).getStartupDiagnostics();
    console.log(`[STORAGE] Banco de Operações — Caminho absoluto: ${opsDiag.dbPath}`);
    console.log(
      `[STORAGE] Banco de Operações — Aberto: ${opsDiag.isOpen ? 'SIM' : 'NÃO'} | Modo WAL: ${opsDiag.journalMode} | Tabelas existentes: ${opsDiag.tableCount}`
    );
  }
  if (typeof (verifStorage as any).getStartupDiagnostics === 'function') {
    const verifDiag = (verifStorage as any).getStartupDiagnostics();
    console.log(`[STORAGE] Banco de Verificação — Caminho absoluto: ${verifDiag.dbPath}`);
    console.log(
      `[STORAGE] Banco de Verificação — Aberto: ${verifDiag.isOpen ? 'SIM' : 'NÃO'} | Modo WAL: ${verifDiag.journalMode} | Tabelas existentes: ${verifDiag.tableCount}`
    );
  }

  // Rotas de Verificação de Contatos (Backend Seguro 100% no servidor)
  const { verificationRouter } = await import('./src/server/verificationRoutes');
  app.use('/api/verification', verificationRouter);

  // Rotas de Operações Centralizadas (Quiosques, Comandas, Pedidos, Estoque)
  const { operationsRouter } = await import('./src/server/operationsRoutes');
  app.use('/api', operationsRouter);

  // Rotas de Administração da Plataforma (PraiaPay Admin)
  const { adminRouter } = await import('./src/server/adminRoutes');
  app.use('/api/admin', adminRouter);

  // Agendador automático de ciclos de cobrança (quinzenal e mensal)
  const { startBillingScheduler } = await import('./src/server/billingScheduler');
  const billingScheduler =
    process.env.PRAIAPAY_DISABLE_BILLING_SCHEDULER === '1'
      ? null
      : startBillingScheduler({ storage });

  // Integração com Vite
  if (!isProduction) {
    // Modo Desenvolvimento: Conecta os middlewares do Vite para HMR e compilação em tempo real
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, host: HOST, port: PORT },
      appType: 'spa',
    });

    app.use(vite.middlewares);

    // Fallback SPA para desenvolvimento: renderiza index.html via Vite
    app.use('*', async (req, res, next) => {
      const url = req.originalUrl;
      if (url.startsWith('/api')) {
        return next();
      }
      try {
        const indexPath = path.resolve(__dirname, 'index.html');
        let template = await fs.promises.readFile(indexPath, 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e) {
        vite.ssrFixStacktrace(e as Error);
        next(e);
      }
    });

    console.log('[PraiaPay Server] Modo Desenvolvimento: Vite middlewares montados com sucesso.');
  } else {
    // Modo Produção: Serve arquivos compilados de dist/
    const distPath =
      [
        path.resolve(__dirname, 'dist'),
        path.resolve(__dirname, '..', 'dist'),
        path.resolve(process.cwd(), 'dist'),
      ].find((candidate) => fs.existsSync(path.join(candidate, 'index.html'))) ||
      path.resolve(__dirname, '..', 'dist');

    const indexHtmlPath = path.resolve(distPath, 'index.html');
    if (!fs.existsSync(indexHtmlPath)) {
      console.error(
        `[FATAL_BUILD_ERROR] Build de produção do frontend não encontrado em "${distPath}". Execute "npm run build" antes de iniciar o servidor.`
      );
      process.exit(1);
    }

    app.use(express.static(distPath, { dotfiles: 'ignore' }));

    app.get('*', (req, res) => {
      if (req.path.startsWith('/api')) {
        return res.status(404).json({ error: 'Not Found' });
      }
      res.sendFile(indexHtmlPath);
    });
    console.log(`[PraiaPay Server] Modo Produção: Servindo arquivos estáticos de ${distPath}.`);
  }

  // Inicialização do servidor
  const httpServer = app.listen(PORT, HOST, () => {
    console.log(`\n======================================================`);
    console.log(`🏖️  PRAIAPAY SERVER INICIADO NA PORTA ${PORT}`);
    console.log(`🔒  API de Verificação Segura: http://${HOST}:${PORT}/api/verification`);
    console.log(`⚡  Frontend: http://${HOST}:${PORT}`);
    console.log(`======================================================\n`);
  });

  // Encerramento controlado com checkpoint WAL e fechamento limpo das conexões
  let isShuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[STORAGE] Sinal ${signal} recebido. Encerrando servidor HTTP e conexões SQLite...`);

    await new Promise<void>((resolve) => {
      const forceTimeout = setTimeout(() => resolve(), 5000);
      httpServer.close(() => {
        clearTimeout(forceTimeout);
        resolve();
      });
    });

    try {
      if (billingScheduler) {
        await billingScheduler.stop();
        console.log('[BillingScheduler] Agendador de cobrança interrompido com segurança.');
      }
    } catch (err: any) {
      console.error('[BillingScheduler] Erro ao interromper agendador de cobrança:', sanitizeErrorMessage(err));
    }

    try {
      await storage.close();
      console.log('[STORAGE] Conexão principal de operações fechada com checkpoint WAL.');
    } catch (err: any) {
      console.error('[STORAGE] Erro ao fechar armazenamento de operações:', sanitizeErrorMessage(err));
    }

    try {
      if (typeof (verifStorage as any).close === 'function') {
        await Promise.resolve((verifStorage as any).close());
        console.log('[STORAGE] Conexão de verificação fechada com checkpoint WAL.');
      }
    } catch (err: any) {
      console.error('[STORAGE] Erro ao fechar armazenamento de verificação:', sanitizeErrorMessage(err));
    }

    process.exit(0);
  };

  process.on('SIGINT', () => {
    void gracefulShutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
  });
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  // Execução autônoma com suporte a node server.ts (dev) ou node dist-server/server.js (prod sem tsx)
  const needsTsxBootstrap =
    __filename.endsWith('.ts') &&
    !process.execArgv.some((arg) => arg.includes('tsx')) &&
    !process.env.PRAIAPAY_TSX_BOOTSTRAPPED;

  if (needsTsxBootstrap) {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', __filename, ...process.argv.slice(2)],
      {
        stdio: 'inherit',
        env: { ...process.env, PRAIAPAY_TSX_BOOTSTRAPPED: '1' },
      }
    );

    const forwardSignal = (sig: NodeJS.Signals) => {
      if (!child.killed) {
        child.kill(sig);
      }
    };
    process.on('SIGINT', () => forwardSignal('SIGINT'));
    process.on('SIGTERM', () => forwardSignal('SIGTERM'));

    child.on('exit', (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
      } else {
        process.exit(code ?? 0);
      }
    });
  } else {
    startServer().catch((err) => {
      console.error('[PraiaPay Server] Falha fatal ao iniciar o servidor:', sanitizeErrorMessage(err));
      process.exit(1);
    });
  }
}
