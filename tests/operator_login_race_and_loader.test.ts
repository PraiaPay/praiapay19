import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MonotonicKioskSyncGuard } from '../src/utils/kioskSyncState';
import { MobileKiosksOperator } from '../src/components/MobileKiosksOperator';
import { operationsApiClient } from '../src/services/operationsApiClient';
import type { KioskProfile } from '../src/data/kiosksData';

function createStorageMock() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
  };
}

function makePartialKiosk(kioskId: string): KioskProfile {
  return {
    id: kioskId,
    name: 'Quiosque Teste Loader',
    beach: 'Copacabana',
    city: 'Rio de Janeiro',
    state: 'RJ',
    cnpj: '00.000.000/0001-00',
    phone: '21999999999',
    status: 'ativo',
    rating: 4.8,
    commissionPercentage: 2,
    totalUmbrellas: 10,
    occupiedUmbrellas: 1,
    activeOrdersCount: 0,
    averageWaitTime: '10 min',
    menu: [],
    orders: [],
    attendants: [],
    umbrellas: [
      {
        umbrellaNumber: 1,
        status: 'Ocupado',
        customerName: 'Cliente 1',
        customerPhone: '21988887777',
        securityCode: '1234',
        checkInTime: '10:00',
      },
    ],
  } as unknown as KioskProfile;
}

async function runTests() {
  const localStorageMock = createStorageMock();
  const sessionStorageMock = createStorageMock();
  (globalThis as any).window = {
    localStorage: localStorageMock,
    sessionStorage: sessionStorageMock,
    location: { origin: 'http://localhost:3000', href: 'http://localhost:3000/?app=quiosque' },
  };
  (globalThis as any).localStorage = localStorageMock;
  (globalThis as any).sessionStorage = sessionStorageMock;

  const kioskId = 'k_race_loader_test';
  const oldToken = 'tok_old_expired';
  const newToken = 'tok_new_valid';

  // 1. Garante que markMutationApplied no login invalida GET antigo (ex.: polling 401 atrasado)
  {
    const guard = new MonotonicKioskSyncGuard();
    const stalePollSeq = guard.startGet(kioskId);
    guard.markMutationApplied(kioskId);
    const postLoginSeq = guard.startGet(kioskId);

    assert.equal(
      guard.canApplyGet(kioskId, stalePollSeq),
      false,
      'GET iniciado antes do login deve ser invalidado após markMutationApplied'
    );
    assert.equal(
      guard.commitGetIfLatest(kioskId, stalePollSeq),
      false,
      'Polling antigo 401 não pode fazer commit após novo login'
    );
    assert.equal(
      guard.commitGetIfLatest(kioskId, postLoginSeq),
      true,
      'GET iniciado após o login deve ser aceito'
    );
  }

  // 2. Garante que operações de UI não travam em loader infinito com lista parcial após carga autenticada
  {
    const partialKiosk = makePartialKiosk(kioskId);
    operationsApiClient.setOperatorToken(kioskId, newToken);
    operationsApiClient.setOperatorSessionMeta(kioskId, {
      kioskId,
      operatorId: 'op_1',
      operatorName: 'Dono Teste',
      role: 'proprietario',
      authType: 'operator_account',
      mustChangePassword: false,
      mustChangePin: false,
    });

    // 2a. Ainda não carregou e tem lista parcial -> exibe loader seguro (não expõe resumo incompleto)
    const loadingHtml = renderToStaticMarkup(
      React.createElement(MobileKiosksOperator, {
        kiosks: [partialKiosk],
        activeKiosk: partialKiosk,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onReleaseUmbrella: () => {},
        onAcceptOrder: () => {},
        onDenyOrder: () => {},
        onReadyOrder: () => {},
        onDeliverOrder: () => {},
        enforceOperatorAuth: true,
        operatorKioskLoaded: false,
        operatorKioskLoadError: null,
      })
    );
    assert.ok(loadingHtml.includes('data-testid="operator-kiosk-loading"'));

    // 2b. Carregamento autenticado concluído mesmo com umbrellas.length < totalUmbrellas -> abre painel
    const loadedPartialHtml = renderToStaticMarkup(
      React.createElement(MobileKiosksOperator, {
        kiosks: [partialKiosk],
        activeKiosk: partialKiosk,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onReleaseUmbrella: () => {},
        onAcceptOrder: () => {},
        onDenyOrder: () => {},
        onReadyOrder: () => {},
        onDeliverOrder: () => {},
        enforceOperatorAuth: true,
        operatorKioskLoaded: true,
        operatorKioskLoadError: null,
      })
    );
    assert.equal(
      loadedPartialHtml.includes('data-testid="operator-kiosk-loading"'),
      false,
      'Não pode travar no loader após carga autenticada com lista parcial de guarda-sóis'
    );
    assert.ok(
      loadedPartialHtml.includes('data-testid="kiosk-top-nav"'),
      'Deve abrir o painel do quiosque quando operatorKioskLoaded=true'
    );

    // 2c. Erro na atualização -> exibe tela clara de erro com retry e relogin
    const errorMsg = 'Operação bloqueada: quiosque suspenso pela administração.';
    const errorHtml = renderToStaticMarkup(
      React.createElement(MobileKiosksOperator, {
        kiosks: [partialKiosk],
        activeKiosk: partialKiosk,
        onSelectKiosk: () => {},
        onConfirmUmbrella: () => {},
        onReleaseUmbrella: () => {},
        onAcceptOrder: () => {},
        onDenyOrder: () => {},
        onReadyOrder: () => {},
        onDeliverOrder: () => {},
        enforceOperatorAuth: true,
        operatorKioskLoaded: false,
        operatorKioskLoadError: errorMsg,
      })
    );
    assert.equal(errorHtml.includes('data-testid="operator-kiosk-loading"'), false);
    assert.ok(errorHtml.includes('data-testid="operator-kiosk-load-error"'));
    assert.ok(errorHtml.includes(errorMsg));
    assert.ok(errorHtml.includes('data-testid="operator-kiosk-retry-btn"'));
    assert.ok(errorHtml.includes('data-testid="operator-kiosk-relogin-btn"'));

    // Cleanup
    operationsApiClient.clearOperatorToken(kioskId, { expired: false });
  }

  // 3. Verifica que request() não apaga novo token quando requisição antiga volta 401
  {
    const originalFetch = globalThis.fetch;
    try {
      let resolveOld!: (res: Response) => void;
      globalThis.fetch = (() =>
        new Promise<Response>((resolve) => {
          resolveOld = resolve;
        })) as typeof fetch;

      operationsApiClient.setOperatorToken(kioskId, oldToken);
      const oldGetPromise = operationsApiClient.getKiosk(kioskId);

      // Novo login troca o token enquanto o GET antigo ainda está em voo
      operationsApiClient.setOperatorToken(kioskId, newToken);

      resolveOld(
        new Response(JSON.stringify({ success: false, errorMessage: 'Sessão revogada.' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      );
      await oldGetPromise;

      assert.equal(
        operationsApiClient.getOperatorToken(kioskId),
        newToken,
        '401 do token antigo não pode apagar o novo token salvo após o login'
      );
      assert.equal(operationsApiClient.isOperatorSessionExpired(kioskId), false);
    } finally {
      globalThis.fetch = originalFetch;
      operationsApiClient.clearOperatorToken(kioskId, { expired: false });
    }
  }

  // 4. Checagem estrutural das correções em App.tsx e MobileKiosksOperator.tsx
  {
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf-8');
    assert.ok(
      appSrc.includes('if (!requestToken || currentToken !== requestToken)'),
      'App.tsx deve proteger a limpeza do token no 401 comparando requestToken com o token atual'
    );
    assert.ok(
      appSrc.includes('kioskSyncGuardRef.current.markMutationApplied(kId);'),
      'App.tsx deve invalidar GETs antigos com markMutationApplied ao confirmar novo login de operador'
    );

    const operatorSrc = fs.readFileSync(
      path.resolve('src/components/MobileKiosksOperator.tsx'),
      'utf-8'
    );
    const gateMatch = operatorSrc.match(
      /const handleGateOwnerLogin[\s\S]*?loginOperator\(\{([\s\S]*?)\}\)/
    );
    assert.ok(gateMatch, 'handleGateOwnerLogin deve existir em MobileKiosksOperator.tsx');
    assert.equal(
      gateMatch[1].includes('kioskId'),
      false,
      'handleGateOwnerLogin não deve enviar kioskId: activeKiosk.id'
    );

    assert.ok(
      appSrc.includes('mustChangePassword: true, errorMessage: res.errorMessage') &&
        appSrc.includes('mustChangePin: true, errorMessage: res.errorMessage'),
      'App.tsx deve sinalizar mustChangePassword/mustChangePin no retorno de refreshActiveKiosk'
    );
    assert.ok(
      operatorSrc.includes('!result.mustChangePassword &&') &&
        operatorSrc.includes('!result.mustChangePin &&'),
      'triggerImmediateKioskRefresh não deve gravar erro local para mustChangePassword ou mustChangePin'
    );
    assert.ok(
      operatorSrc.includes('lastOperatorTokenByKioskRef.current.delete(kioskId);') &&
        operatorSrc.includes('if (currentToken && currentToken !== previousToken)'),
      'MobileKiosksOperator.tsx deve limpar estados locais no logout e ao confirmar novo token'
    );
  }

  console.log('✅ TODOS OS TESTES DE CORRIDA DE LOGIN E LOADER DO OPERADOR PASSARAM!');
}

runTests().catch((err) => {
  console.error('❌ FALHA:', err);
  process.exit(1);
});
