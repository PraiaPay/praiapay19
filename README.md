# PraiaPay — Guia de Execução Local e Teste Entre Dois Celulares (Windows)

Este guia orienta como executar o **PraiaPay** diretamente no seu computador com Windows e realizar o teste completo do sistema utilizando dois celulares conectados à mesma rede Wi-Fi, sem custos de nuvem e sem serviços pagos.

---

## 1. Pré-requisitos no Windows

1. **Node.js 22.5.0 ou superior (Recomendado: Node.js 22 LTS)**
   - O PraiaPay utiliza o módulo embutido `node:sqlite` do Node.js 22+.
   - **Vantagem:** Não requer compilação de código nativo C++ (`node-gyp` ou Visual Studio C++), funcionando direto em qualquer máquina Windows.
   - Baixe o instalador oficial em: [nodejs.org](https://nodejs.org).
   - Verifique no Prompt de Comando (`cmd`) ou PowerShell:
     ```cmd
     node -v
     npm -v
     ```
     *(A versão retornada pelo `node -v` deve ser `v22.5.0` ou superior).*

2. **Mesma Rede Wi-Fi**
   - O computador e os dois celulares devem estar conectados no mesmo roteador Wi-Fi (mesma faixa de IP local).

---

## 2. Passo a Passo de Instalação e Execução

### Passo 1: Instalar as Dependências
Abra o **Prompt de Comando** (cmd) ou **PowerShell** na pasta do projeto e execute:
```cmd
npm install
```

### Passo 2: Iniciar o Servidor Integrado
Execute o comando de desenvolvimento:
```cmd
npm run dev
```

O terminal exibirá que o backend Express e o frontend Vite estão ativos, escutando em todas as interfaces de rede (`0.0.0.0:3000`):
```text
Porta configurada: 3000 (bind 0.0.0.0)
API PraiaPay pronta em http://localhost:3000/api
```

> **Aviso do Firewall do Windows:** Na primeira execução, o Windows Defender Firewall poderá abrir uma janela pop-up perguntando se permite que o `Node.js` se comunique na rede. Marque a opção **Redes Privadas** (sua rede doméstica) e clique em **Permitir Acesso**.

---

## 3. Como Descobrir o IP do Computador no Windows

1. Abra uma nova janela do Prompt de Comando ou PowerShell.
2. Digite:
   ```cmd
   ipconfig
   ```
3. Localize o adaptador de rede ativo (ex.: **Adaptador de Rede Sem Fio Wi-Fi**).
4. Anote o valor do **Endereço IPv4** (exemplo: `192.168.1.25`).

---

## 4. Conectando os Dois Celulares

Com o servidor rodando no computador, abra o navegador (Chrome, Safari, Edge, etc.) em cada celular:

### Celular 1 — Aplicativo do Cliente
Acesse a URL:
```text
http://<SEU-IP-IPV4>:3000/?app=cliente
```
*(Exemplo: `http://192.168.1.25:3000/?app=cliente`)*

* **O que fazer:**
  1. O aplicativo do cliente abrirá em tela cheia otimizada para smartphone.
  2. Faça o check-in selecionando o Quiosque (ex: `Quiosque Estrela do Mar`) e o número do seu Guarda-sol/Mesa (ex: `Guarda-sol 04`).
  3. Navegue pelas categorias (Bebidas, Porções, etc.) e adicione itens à comanda.

### Celular 2 — Aplicativo do Quiosque (Terminal Operador)
Acesse a URL:
```text
http://<SEU-IP-IPV4>:3000/?app=quiosque
```
*(Exemplo: `http://192.168.1.25:3000/?app=quiosque`)*

* **O que fazer:**
  1. O terminal de pedidos do quiosque abrirá em tela cheia.
  2. Caso solicite, selecione o mesmo quiosque configurado no Celular 1 (`Quiosque Estrela do Mar`).
  3. A tela exibirá a fila de pedidos em tempo real.

---

## 5. Como Realizar o Teste de Ponta a Ponta

1. **No Celular 1 (Cliente):**
   - Acesse o carrinho e confirme o envio do pedido.
2. **No Celular 2 (Quiosque):**
   - Em até 2,5 segundos (polling automático), o quiosque emitirá um alerta sonoro e exibirá o novo pedido na coluna de **Pendentes**, indicando os itens e o número do guarda-sol do Celular 1.
3. **No Celular 2 (Quiosque):**
   - Clique em **Aceitar / Em Preparo**, e depois em **Pronto / Entregue**.
4. **No Celular 1 (Cliente):**
   - Abra a aba da sua comanda para verificar a atualização do status e o extrato da conta com o total acumulado.

---

## 6. Persistência de Dados e Banco SQLite

* **Criação Automática:** Na primeira execução local, o sistema cria automaticamente a pasta `.data/` e o banco `praiapay_operations.sqlite` com quiosques e cardápios iniciais de demonstração.
* **Isolamento e Segurança:** Não há necessidade de configurar PostgreSQL, Cloud SQL ou chaves de nuvem para este teste local.
* **Reinicialização:** Se quiser reiniciar o banco e zerar pedidos de teste, basta parar o servidor (`Ctrl + C`) e apagar os arquivos da pasta `.data/`.

---

## 7. Scripts Úteis Disponíveis

* `npm run dev`: Inicia o servidor full-stack (Express + Vite) em `0.0.0.0:3000`.
* `npm test`: Executa os testes de regressão dos cenários críticos de negócio (idempotência, concorrência e integridade).
* `npm run lint`: Valida tipos e regras do TypeScript sem emitir arquivos.
* `npm run build`: Compila o frontend para produção.

---

## 8. Registro e Checklist de Auditoria — Concorrência Multi-Processo PostgreSQL (Preview)

### Validação Real Concluída em 01/12/2026

- [x] **Suíte executada:** `tests/postgres_multiprocess_concurrency.test.ts` (`ALLOW_PREVIEW_PG_CONCURRENCY_TESTS=true npx tsx tests/postgres_multiprocess_concurrency.test.ts`)
- [x] **Ambiente alvo:** PostgreSQL real do Preview (`NODE_ENV=development`, banco `cloud_sql_development_database`, usuário `ai_studio_app_user`, socket `/app/cloudsql/gen-lang-client-0851285273:us-west2:ai-studio-257f5a0c`)
- [x] **Resultado:** **8/8 cenários aprovados** no PostgreSQL real do Preview
- [x] **Exit code:** `0`
- [x] **RunId:** `1796168764070_a996ad`
- [x] **Limpeza transacional:** `8` quiosques sintéticos removidos com sucesso (`kiosks removidos: 8`)
- [x] **Integridade pós-execução:** snapshot pré-existente íntegro e `0` resíduos sintéticos
- [x] **Preservação de dados reais:** quiosque `TESTE 26/11` (`kiosk-1795721460028`) preservado intacto
- [x] **Escopo controlado:** nenhuma alteração em produção, regras de negócio ou deploy

#### Cenários validados com múltiplos processos OS independentes
1. `finalizeBillClosing` concorrente sem duplicidade.
2. Corrida `cancelBillClosing` vs `acceptBillClosing` e `finalizeBillClosing`.
3. `recordDailyCashClosing` concorrente sem duplicidade.
4. Replay idempotente, pagamentos parciais simultâneos e teto de saldo em cobranças.
5. Corrida suspensão por inadimplência vs quitação integral.
6. Lock distribuído (`pg_try_advisory_lock`) do scheduler e geração simultânea de ciclos.
7. Avisos de cobrança idempotentes (`upsertBillingNoticeIdempotentAtomic`).
8. `openComandaAtomic` concorrente, `placeOrder` idempotente e disputa atômica de estoque limitado.

