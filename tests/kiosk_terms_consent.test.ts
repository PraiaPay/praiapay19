/**
 * PRAIAPAY — Testes: Leitura Obrigatória e Consentimento dos Termos de Adesão do Quiosque
 *
 * Valida sem alterar o banco oficial SQLite:
 * 1. Estado inicial seguro: acceptedTerms=false, hasViewedTerms=false e sem pré-marcação automática
 *    (incluindo handlePreFillDemo).
 * 2. Etapa 5 de KioskNovoCadastroWizard exibe botão/link explícito para abrir os termos e inicia
 *    com checkbox e botão de envio desabilitados.
 * 3. Bloqueio de marcação do checkbox e bloqueio do envio sem leitura prévia e sem aceite consciente.
 * 4. Modal responsivo (desktop e iPhone/mobile), com rolagem própria, Portal para escapar de
 *    containers overflow-hidden e identificação clara de documento provisório
 *    (PENDENTE DE APROVAÇÃO JURÍDICA), sem se apresentar como termo oficial aprovado.
 * 5. Concluir a leitura habilita o checkbox sem marcar acceptedTerms automaticamente.
 * 6. Preservação da inicialização padrão do wizard (Passo 1 de 5).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

async function runKioskTermsConsentTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTE — LEITURA E ACEITE DOS TERMOS DE ADESÃO DO QUIOSQUE');
  console.log('========================================================================\n');

  const {
    KIOSK_ADESAO_PROVISIONAL_SECTIONS,
    KIOSK_ADESAO_TERMS_BANNER,
    KIOSK_ADESAO_TERMS_STATUS,
    KioskAdesaoTermsModal,
    canEnableKioskTermsCheckbox,
    canSubmitKioskWithTerms,
    createInitialKioskTermsConsentState,
    markKioskTermsViewed,
    toggleKioskTermsAccepted,
  } = await import('../src/components/kiosk/KioskAdesaoTermsModal.js');
  const { KioskNovoCadastroWizard } = await import(
    '../src/components/kiosk/KioskNovoCadastroWizard.js'
  );

  // 1. Auditoria estática do código-fonte (sem aceite automático, com Portal, sem conteúdo jurídico oficial inventado)
  console.log('1. Validando regras de consentimento e ausência de auto-aceite no código-fonte...');
  const wizardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/kiosk/KioskNovoCadastroWizard.tsx'),
    'utf-8'
  );
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/kiosk/KioskAdesaoTermsModal.tsx'),
    'utf-8'
  );

  assert.equal(
    /setAcceptedTerms\s*\(\s*true\s*\)/.test(wizardSrc),
    false,
    'Wizard não pode conter setAcceptedTerms(true) automático'
  );
  assert.equal(
    /useState(?:<boolean>)?\s*\(\s*true\s*\)/.test(wizardSrc.split('acceptedTerms')[0] || ''),
    false,
    'Wizard não pode inicializar aceite como true'
  );
  assert.ok(
    wizardSrc.includes('handlePreFillDemo') &&
      wizardSrc.includes('createInitialKioskTermsConsentState()'),
    'handlePreFillDemo e estado inicial devem usar createInitialKioskTermsConsentState() com aceite false'
  );
  assert.ok(
    modalSrc.includes('createPortal('),
    'Modal deve usar createPortal para document.body para não ser cortado por containers overflow-hidden'
  );
  assert.equal(
    /style=\{\{/.test(modalSrc),
    false,
    'Modal deve usar apenas classes Tailwind (sem estilos inline)'
  );
  assert.equal(
    /window\.(alert|open)\s*\(/i.test(modalSrc),
    false,
    'Modal não pode usar window.alert ou window.open'
  );

  // 2. Máquina de estados de leitura e aceite consciente
  console.log('2. Testando máquina de estados: leitura obrigatória -> habilita checkbox -> aceite consciente...');
  const initialState = createInitialKioskTermsConsentState();
  assert.equal(initialState.hasViewedTerms, false);
  assert.equal(initialState.acceptedTerms, false);
  assert.equal(initialState.isTermsModalOpen, false);
  assert.equal(canEnableKioskTermsCheckbox(initialState), false, 'Checkbox deve iniciar bloqueado');
  assert.equal(canSubmitKioskWithTerms(initialState), false, 'Envio deve iniciar bloqueado');

  // Tentativa de marcar antes de ler deve falhar e manter false
  const attemptBeforeRead = toggleKioskTermsAccepted(initialState, true);
  assert.equal(attemptBeforeRead.acceptedTerms, false, 'Não deve permitir aceite antes da leitura');
  assert.equal(canSubmitKioskWithTerms(attemptBeforeRead), false);

  // Defesa contra estado inconsistente (acceptedTerms=true sem hasViewedTerms=true)
  assert.equal(
    canSubmitKioskWithTerms({
      hasViewedTerms: false,
      acceptedTerms: true,
      isTermsModalOpen: false,
    }),
    false,
    'Envio deve permanecer bloqueado sem visualização prévia'
  );

  // Usuário abre e conclui leitura do modal -> habilita checkbox, MAS NÃO aceita automaticamente
  const afterOpen = { ...initialState, isTermsModalOpen: true };
  const afterRead = markKioskTermsViewed(afterOpen);
  assert.equal(afterRead.hasViewedTerms, true, 'Leitura deve ficar marcada como concluída');
  assert.equal(afterRead.isTermsModalOpen, false, 'Modal fecha após concluir leitura');
  assert.equal(
    afterRead.acceptedTerms,
    false,
    'Concluir leitura NÃO pode marcar acceptedTerms=true automaticamente'
  );
  assert.equal(
    canEnableKioskTermsCheckbox(afterRead),
    true,
    'Checkbox deve ser habilitado após visualização do documento'
  );
  assert.equal(
    canSubmitKioskWithTerms(afterRead),
    false,
    'Envio continua bloqueado até o usuário marcar o checkbox conscientemente'
  );

  // Usuário marca o checkbox conscientemente
  const afterConsent = toggleKioskTermsAccepted(afterRead, true);
  assert.equal(afterConsent.acceptedTerms, true);
  assert.equal(canSubmitKioskWithTerms(afterConsent), true, 'Envio liberado apenas após leitura + aceite');

  // Usuário desmarca o checkbox -> bloqueia envio novamente
  const afterUncheck = toggleKioskTermsAccepted(afterConsent, false);
  assert.equal(afterUncheck.acceptedTerms, false);
  assert.equal(canSubmitKioskWithTerms(afterUncheck), false);

  // 3. Renderização da Etapa 5 do KioskNovoCadastroWizard (checkbox & envio desabilitados, botão de abertura visível)
  console.log('3. Validando renderização da Etapa 5 do KioskNovoCadastroWizard...');
  const step5Html = renderToStaticMarkup(
    React.createElement(KioskNovoCadastroWizard, {
      initialStep: 5,
      onCancel: () => {},
      onSuccess: () => {},
    })
  );

  assert.ok(step5Html.includes('Passo 5 de 5'), 'Deve renderizar a Etapa 5');
  assert.ok(
    step5Html.includes('data-testid="open-kiosk-terms-btn"'),
    'Etapa 5 deve exibir botão explícito para abrir os termos'
  );
  assert.ok(
    step5Html.includes('data-testid="open-kiosk-terms-inline-link"'),
    'Etapa 5 deve exibir link clicável explícito no texto do checkbox'
  );
  assert.ok(
    step5Html.includes(KIOSK_ADESAO_TERMS_STATUS),
    'Etapa 5 deve indicar claramente que os termos estão PENDENTES DE APROVAÇÃO JURÍDICA'
  );
  assert.ok(
    step5Html.includes('overflow-y-auto'),
    'Etapa 5 deve permitir rolagem interna para não cortar conteúdo em telas pequenas'
  );

  // Verifica que o checkbox está desabilitado e desmarcado inicialmente
  const checkboxMatch = step5Html.match(/<input[^>]*id="terms-check"[^>]*>/);
  assert.ok(checkboxMatch, 'Checkbox #terms-check deve existir na Etapa 5');
  assert.ok(
    checkboxMatch[0].includes('disabled'),
    'Checkbox #terms-check deve estar desabilitado antes da leitura dos termos'
  );
  assert.equal(
    /\schecked(?:=|\s|>)/.test(checkboxMatch[0]),
    false,
    'Checkbox #terms-check deve iniciar desmarcado (acceptedTerms=false)'
  );

  // Verifica que o botão de envio está desabilitado inicialmente
  const submitBtnMatch = step5Html.match(/<button[^>]*data-testid="kiosk-wizard-submit-btn"[^>]*>/);
  assert.ok(submitBtnMatch, 'Botão de envio da Etapa 5 deve existir');
  assert.ok(
    submitBtnMatch[0].includes('disabled'),
    'Botão de envio deve permanecer desabilitado sem leitura e aceite'
  );

  // 4. Renderização do Modal de Termos Provisórios (Desktop + iPhone/Mobile, legibilidade, rolagem, aviso jurídico)
  console.log('4. Validando modal KioskAdesaoTermsModal (aviso provisório, rolagem, iPhone/desktop)...');
  const closedModalHtml = renderToStaticMarkup(
    React.createElement(KioskAdesaoTermsModal, {
      isOpen: false,
      onClose: () => {},
      onConfirmRead: () => {},
    })
  );
  assert.equal(closedModalHtml, '', 'Modal fechado não deve renderizar conteúdo');

  const openModalHtml = renderToStaticMarkup(
    React.createElement(KioskAdesaoTermsModal, {
      isOpen: true,
      hasViewed: false,
      onClose: () => {},
      onConfirmRead: () => {},
    })
  );

  assert.ok(openModalHtml.includes('role="dialog"'), 'Modal deve possuir role="dialog"');
  assert.ok(openModalHtml.includes('aria-modal="true"'), 'Modal deve possuir aria-modal="true"');
  assert.ok(
    openModalHtml.includes(KIOSK_ADESAO_TERMS_STATUS),
    'Modal deve exibir selo PENDENTE DE APROVAÇÃO JURÍDICA'
  );
  assert.ok(
    openModalHtml.includes(KIOSK_ADESAO_TERMS_BANNER),
    'Modal deve exibir banner de documento provisório'
  );
  assert.ok(
    openModalHtml.includes('Não constitui termo jurídico oficial aprovado'),
    'Modal deve informar explicitamente que não é termo oficial aprovado'
  );
  assert.ok(
    openModalHtml.includes('data-testid="kiosk-terms-scroll-area"') &&
      openModalHtml.includes('overflow-y-auto') &&
      openModalHtml.includes('overscroll-contain'),
    'Modal deve ter área de rolagem própria para documentos longos'
  );
  assert.ok(
    openModalHtml.includes('max-h-[92dvh]') &&
      openModalHtml.includes('sm:max-h-[85dvh]') &&
      openModalHtml.includes('env(safe-area-inset-bottom)'),
    'Modal deve possuir layout responsivo com suporte a iPhone (dvh + safe-area) e desktop'
  );
  for (const section of KIOSK_ADESAO_PROVISIONAL_SECTIONS) {
    assert.ok(
      openModalHtml.includes(section.title) && openModalHtml.includes(section.body),
      `Seção provisória ausente no modal: ${section.id}`
    );
  }

  // 5. Preservação do fluxo padrão do Wizard (Passo 1 de 5)
  console.log('5. Validando preservação da inicialização padrão do Wizard (Passo 1 de 5)...');
  const step1Html = renderToStaticMarkup(
    React.createElement(KioskNovoCadastroWizard, {
      onCancel: () => {},
      onSuccess: () => {},
    })
  );
  assert.ok(step1Html.includes('Passo 1 de 5'), 'Wizard deve continuar iniciando no Passo 1 por padrão');
  assert.ok(
    step1Html.includes('Identificação do Estabelecimento'),
    'Conteúdo do Passo 1 preservado integralmente'
  );

  console.log('\n✅ Todos os testes de leitura e consentimento dos Termos de Adesão passaram!\n');
}

runKioskTermsConsentTests().catch((err) => {
  console.error('❌ Falha nos testes de Termos de Adesão:', err);
  process.exit(1);
});
