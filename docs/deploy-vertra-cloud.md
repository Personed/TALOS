# TALOS na Vertra Cloud

## Imagens Docker com computadores isolados

No Pro 4, reserve 1.536 MB para o servidor e 512 MB para cada um dos cinco
computadores. São 4.096 MB alocados em seis aplicações com dois tipos de imagem.
O servidor recebe o acesso web. Cada computador tem disco próprio e inicia uma
conexão de saída para o servidor. Todo o conjunto cabe na cota sem fornecer ao
TALOS uma chave da Vertra ou acesso ao Docker do host.

| Aplicação | Imagem | Dockerfile em produção | Porta | Estado persistente |
| --- | --- | --- | --- | --- |
| talos | talos-server | `deploy/vertra/Dockerfile.server` | 3000, web | `/app/data` |
| talos-pc-01 a talos-pc-05 | talos-computer | `deploy/vertra/Dockerfile.computer` | publicação web desligada | `/app/runner`, `/app/home`, `/app/workspace` |

### Preparar as duas imagens

No painel da Vertra, vincule as imagens ao GitHub. A Vertra lê o `Dockerfile` da
raiz. As branches `deploy/vertra-server` e `deploy/vertra-computer` contêm o arquivo
correspondente da tabela nessa posição. O `Dockerfile` da branch principal continua
atendendo ao Compose. Para testar as imagens em um host Docker, na raiz do projeto:

```sh
docker build -f deploy/vertra/Dockerfile.server -t talos-server .
docker build -f deploy/vertra/Dockerfile.computer -t talos-computer .
sh scripts/test-vertra-computer.sh talos-computer
```

O teste usa uma aplicação temporária com 512 MiB, disco vazio e rede externa
desligada. Confere o usuário sem privilégios, as versões dos sete programas de IA,
a reconexão do runner sem iniciar nenhum deles, a recusa de cadastro por HTTP e
a leitura de um vídeo de dois segundos pelo `ffprobe`. O GitHub executa esse teste
em PRs que alteram a imagem do computador ou o runner.

Para atualizar, use uma revisão testada e dois checkouts separados. Em cada branch
de publicação, traga a revisão, copie o Dockerfile correspondente para a raiz e
revise o diff antes de publicar. Um push nessas branches pode causar um novo build
e reiniciar as aplicações vinculadas. Atualize o servidor primeiro e acompanhe
`/api/health` antes de atualizar os computadores. A branch `deploy/vertra` e o
template de runtime nativo descrito mais abaixo seguem outro fluxo.

### Programas de IA sob demanda

A imagem Linux x64 do computador inclui Claude Code, Codex, Cursor, OpenCode,
Grok Build, Antigravity CLI e Devin CLI. Os sete programas ocupam cerca de
2,3 GiB de disco na imagem descompactada. A montagem verifica os arquivos e
as versões. Para atualizar uma versão, revise a URL e o hash do pacote em
`deploy/vertra/clis.sh` e rode o teste da imagem antes da publicação.

Ao conectar o computador, o Talos usa o inventário verificado da imagem.
Escolha o provedor nas configurações de IA do agente. As opções de login, chave
e plano dependem do provedor. O OpenCode permite escolher modelos gratuitos.
Cada computador mantém suas próprias contas e sessões no disco persistente.
Ao atualizar, mantenha o disco e o vínculo de cada computador com seu agente.

O runner permanece conectado. Os programas de IA são chamados para uma tarefa,
login ou consulta solicitada. O computador aceita uma execução de modelo por vez,
sem pré-aquecer sessões. Quando há menos de 320 MiB livres, devolve `no_slot`.
Uma tarefa longa ou o navegador aberto junto com o programa ainda pode esgotar os
512 MiB. A cota da Vertra permanece reservada mesmo quando o agente está parado.

### Credenciais de instalação

Gere os valores uma única vez em um terminal privado. Este exemplo cria arquivos
com acesso restrito em uma pasta temporária fora do repositório. Substitua a URL
pela origem HTTPS da sua aplicação, sem barra final. Guarde uma cópia protegida
dos segredos e remova os arquivos locais após configurar as aplicações. Nunca
envie os arquivos ao GitHub, ao contexto Docker ou aos logs.

```sh
export PUBLIC_URL=https://talos.seudominio.com
python3 - <<'PY'
import hashlib, os, pathlib, secrets, tempfile, time
os.umask(0o077)
folder = pathlib.Path(tempfile.mkdtemp(prefix="talos-vertra-"))
origin = os.environ["PUBLIC_URL"].rstrip("/")
deadline = int((time.time() + 180 * 86400) * 1000)
digests = []
for i in range(1, 6):
    ticket = f"tdk1_{deadline}_{secrets.token_hex(32)}"
    digests.append(hashlib.sha256(ticket.encode()).hexdigest())
    (folder / f"pc-{i:02}.env").write_text(f"PUBLIC_URL={origin}\nDOCKER_ENROLL_CODE={ticket}\n")
(folder / "server.env").write_text(
    f"PUBLIC_URL={origin}\nTALOS_SECRET={secrets.token_hex(48)}\n"
    f"WHATSAPP_GATEWAY_KEY={secrets.token_hex(32)}\n"
    f"MACHINE_PROVISIONING=docker\nDOCKER_ENROLLMENT_SHA256={','.join(digests)}\n"
)
print(folder)
PY
```

### Subir e verificar

1. Crie o servidor com as variáveis de `server.env`. Configure `SOURCE_URL` com
   o link para o código da revisão publicada, `DOUG_COMMIT` com o SHA e
   `APP_VERSION` com uma versão identificável. Selecione São Paulo, ative a web
   na porta 3000 e confira se o domínio final coincide com `PUBLIC_URL`.
2. Verifique se `GET /api/health` retorna `status` e `database` iguais a `ok`.
   O gateway do WhatsApp escuta em loopback na porta 18081. O cadastro é fechado.
   Use o link privado de dono impresso no console de inicialização do servidor
   para criar a primeira conta. Guarde o link em sigilo até concluir o cadastro.
3. Crie cinco aplicações da imagem de computador, com reinício automático e
   publicação web desligada. Cada uma recebe apenas o respectivo `pc-NN.env`.
   A mensagem `Waiting for an unassigned TALOS agent` é esperada enquanto a vaga
   está livre. Não use o mesmo código ou disco em dois computadores.
4. Crie o espaço e configure o provedor de IA. O assistente criado com o espaço
   ocupa uma vaga. Os demais agentes recebem as vagas livres em ordem de criação,
   nos espaços criados e ainda administrados pelo dono da instalação. Confira a
   atribuição nas configurações dos dispositivos. Com as vagas ocupadas, nenhum
   computador extra será provisionado ou faturado.

A primeira consulta ocorre após 20 segundos. O código só é consumido ao ser
atribuído e vale por até 180 dias neste exemplo. Um computador já vinculado usa
a configuração persistida após um reinício. O prazo afeta apenas vagas livres.
Se o agente for removido, o disco fica reservado. Para substituir a vaga,
retire o computador antigo, faça backup dos dados necessários, remova o hash
antigo do servidor e adicione o de um código novo. Suba uma aplicação com disco
limpo e esse novo código. Mantenha o segredo principal, a chave do gateway e os
demais hashes. Faça snapshots separados do servidor e dos computadores antes de
qualquer troca. Consulte a [decisão de arquitetura](adr/9015-vertra-docker-computers.md).

### Arquivos privados do espaço no Blob Storage

Cada computador mantém seu disco em `/app`. A conexão S3 abaixo serve aos arquivos
do espaço no TALOS. O SQLite, o pareamento e as pastas de trabalho locais continuam
nos discos atuais.

1. No painel da Vertra, crie uma chave com apenas `blob:read` e `blob:write`.
   Restrinja a chave a uma pasta exclusiva do espaço, como `talos/equipe/`.
   Obtenha o [par S3 da Vertra](https://docs.vertracloud.app/blob/s3-compatibility)
   com essa chave em um ambiente privado. Não repasse a chave aos agentes.
2. No TALOS, abra Configurações → Avançado → Armazenamento → Seu próprio
   armazenamento → Conectar um armazenamento → Outro. Use o endpoint
   `https://s3.vertracloud.dev`, a região `auto`, o bucket `private`, o prefixo
   exato da chave e o estilo de caminho. Informe somente o par S3.
3. Teste a conexão e ative somente depois de passar por escrita, leitura, listagem
   e exclusão. Confira a leitura de um arquivo de teste no espaço.
4. Os arquivos anteriores continuam acessíveis na origem. Se houver arquivos
   para migrar, faça um snapshot do servidor antes da cópia. O TALOS remove os
   objetos do armazenamento local à medida que a transferência avança.
   Mantenha a chave ativa enquanto houver arquivos nessa pasta.

## Outros modos de instalação

Este guia cobre o compose de produção validado localmente e o deploy nativo na Vertra Cloud.

Em um host Docker a stack tem apenas dois containers:

- `talos`: app TALOS em Bun, com SQLite em `/app/data/talos.db` e arquivos em `/app/data/files`.
- `whatsmeow`: gateway WhatsApp em Go, com sessão em `/app/data/whatsapp.db`.

Na Vertra Cloud os dois processos rodam dentro de um único serviço `talos`, compartilhando `/app/data` e comunicando-se por loopback. Não há PostgreSQL, Redis, Evolution API, worker Python de áudio, sidecar de backup, updater, serviço de embeddings, meeting bot nem proxy obrigatório.

## Validação local executada

Comando executado em uma cópia limpa desta branch:

```sh
docker compose -f docker-compose.prod.yml --env-file .env up -d --build
```

Resultado em 2026-12-11, após boot completo em volume novo e uma recriação sem apagar o volume:

| Verificação | Resultado |
| --- | --- |
| `GET http://127.0.0.1:3000/api/health` | HTTP 200, `database: ok` |
| `GET http://127.0.0.1:18080/health` | HTTP 200 |
| `GET http://127.0.0.1:18080/status` com `apikey` | HTTP 200, `state: disconnected` |
| `GET http://127.0.0.1:18080/qr` com `apikey` | HTTP 200, `state: disconnected` |
| Log do app | `applying database migrations`, depois `listening`, sem erro de migração |
| Banco SQLite | `/app/data/talos.db` criado; 290 tabelas |
| Banco do WhatsApp | `/app/data/whatsapp.db` criado |
| Persistência | após `down` + `up` sem `-v`, `talos.db` e `whatsapp.db` continuaram presentes; `/api/health` e `/status` responderam 200 |
| Memória total (`VmRSS` dos processos app+gateway) | 202.739.712 bytes (193,3 MiB; 138.059.776 bytes/131,7 MiB anônimos) após recriação |
| Memória exibida por `docker stats` após recriação | 128,6 MiB app + 6,3 MiB gateway = 134,9 MiB |

A medida de RSS total e a leitura de `docker stats` ficaram abaixo da meta de 200 MiB. O boot foi testado com os dois containers rodando como UID/GID `1000:1000`, root filesystem read-only, `no-new-privileges` e capabilities removidas.

## Boot local ou em um host Docker

Em uma checkout limpo:

```sh
cp .env.example .env
{
  echo "TALOS_SECRET=$(openssl rand -base64 48)"
  echo "WHATSAPP_GATEWAY_KEY=$(openssl rand -hex 32)"
  echo "PUBLIC_URL=http://localhost:3000"
} >> .env
chmod 600 .env

docker compose -f docker-compose.prod.yml --env-file .env up -d --build
```

Para uma instalação pública, ajuste antes do boot:

```sh
sed -i 's|^PUBLIC_URL=.*|PUBLIC_URL=https://talos.seudominio.com|' .env
```

O compose publica o app em `127.0.0.1:3000` e o gateway em `127.0.0.1:18080` por padrão. Em um host com proxy/TLS próprio, mantenha esses bindings em loopback. Para exposição direta do app (sem proxy; não recomendado para produção), use `BIND_ADDRESS=0.0.0.0` no ambiente do Compose.

Validação manual depois do boot:

```sh
KEY=$(sed -n 's/^WHATSAPP_GATEWAY_KEY=//p' .env)
curl -i http://127.0.0.1:3000/api/health
curl -i -H "apikey: $KEY" http://127.0.0.1:18080/status
curl -i -H "apikey: $KEY" http://127.0.0.1:18080/qr
docker compose -f docker-compose.prod.yml --env-file .env logs talos | grep -E 'applying database migrations|listening'
docker stats --no-stream $(docker compose -f docker-compose.prod.yml --env-file .env ps -q)
```

Os dados sobrevivem a recriações no volume nomeado do projeto Compose. Como o projeto não fixa `name` nem um nome externo de volume, duas instalações em diretórios diferentes não compartilham bancos nem sessões por acidente. Para apagar intencionalmente sessão, histórico e arquivos:

```sh
docker compose -f docker-compose.prod.yml --env-file .env down -v
```

## Deploy nativo na Vertra Cloud

A Vertra Cloud não executa `docker-compose.yml` como um stack nem compartilha um volume entre apps independentes. O arquivo `vertracloud.template.yaml` desta branch é o manifesto nativo (decisão em `docs/adr/9010-vertra-unified-service.md`): ele cria **um único serviço `talos`** como app Vertra, rodando como UID 1000, sem root, com `/app` como disco persistente e os dados em `/app/data`.

Decisões do manifesto:

- O serviço é um runtime Bun nativo (`source.type: code`), não uma imagem Docker customizada. Isso evita depender de `VOLUME` em Dockerfile, que a Vertra ignora, e mantém o runtime próximo ao medido no compose.
- O build da Vertra não compila o servidor nem o gateway na instância: `TALOS_PREBUILT_URL` aponta para um tarball linux-x64 publicado pelo GitHub Actions. `scripts/vertra-build.sh` baixa esse tarball, baixa o companheiro `<url>.sha256`, valida o digest, rejeita links/arquivos especiais, instala `/app/talos-server`, `/app/whatsmeow-gateway` e `apps/web/dist`, e termina sem executar Vite, `bun build --compile` ou link Go localmente. O binário Go é estático e usa SQLite em Go puro.
- Em runtime, apenas o servidor TALOS é publicado. Ele escuta na porta 80 porque a Vertra exige essa porta para apps web; `PORT=80` é definido no próprio comando `start`.
- O servidor inicia e supervisiona o gateway como processo filho porque `WHATSAPP_GATEWAY_EXECUTABLE=/app/whatsmeow-gateway`. O gateway escuta somente em `127.0.0.1:18081`; não existe um segundo app Vertra nem uma URL pública do gateway. O boot do app não espera o gateway ficar saudável: uma migração grande ou criptografia inicial do `whatsapp.db` deixa apenas o WhatsApp temporariamente indisponível, sem derrubar o workspace inteiro, e a migração de criptografia é feita em lotes retomáveis.
- Core e gateway compartilham o mesmo `/app/data`: `talos.db`, `whatsapp.db` e `files/` ficam no mesmo filesystem persistente. O manifesto não precisa declarar volume: `/app/data` é uma pasta dentro de `/app`, que é o disco persistente documentado da plataforma.
- `WHATSAPP_GATEWAY_URL=http://127.0.0.1:18081` e `WHATSAPP_HOOK_URL=http://127.0.0.1:80` mantêm a comunicação interna em loopback. O gateway nunca depende da URL pública para devolver eventos ao core.
- `PORT`, `HOST`, `NODE_ENV`, `HOME`, `USER` e `PATH` não são declarados em `env` porque a plataforma controla esses nomes. O gateway recebe apenas as variáveis necessárias no ambiente explícito criado pelo supervisor.
- `zero_downtime` fica travado em `off`: duas cópias simultâneas poderiam abrir duas sessões do mesmo número de WhatsApp e dois escritores sobre os mesmos SQLite. `rollback.with_data: required` faz o rollback restaurar código e `/app` juntos, evitando código antigo sobre um schema SQLite mais novo.

### Pacote de código e `ARCHIVE_TOO_LARGE`

A base de erros da Vertra define `ARCHIVE_TOO_LARGE` como excesso do **conteúdo descompactado** do ZIP, não do tamanho comprimido. Por isso o arquivo comprimido do repositório pode parecer pequeno e ainda assim ser recusado.

A primeira correção com `.vertraignore` deixou a fronteira pequena para o caminho de CLI/editor, mas a importação vinculada ao GitHub continuou falhando. A evidência operacional é consistente com a hipótese de que esse caminho baixa o tarball/codeload da branch antes de aplicar qualquer ignore. Mesmo que esse detalhe interno mude na plataforma, a solução abaixo não depende dele: a própria árvore da branch de deploy já é enxuta.

Medidas desta branch em 2026-12-11:

| Medida | Resultado |
| --- | --- |
| Arquivos rastreados pelo git na `main` | 312.873.818 bytes (298,4 MiB), 9.912 arquivos |
| Histórico git local | `size-pack` 271,40 MiB; não entra no tarball de uma branch |
| `git archive` completo da `main`, tar sem compressão | 320.870.400 bytes (306,0 MiB) |
| `git archive` completo da `main`, zip comprimido | 67.295.650 bytes (64,2 MiB), ainda assim sujeito ao erro porque o limite é do conteúdo descompactado |
| Árvore `deploy/vertra` gerada | 83.926.881 bytes (80,0 MiB) de conteúdo, 4.148 arquivos |
| `git archive` da `deploy/vertra`, tar sem compressão | 87.275.520 bytes (83,2 MiB) |
| `git archive` da `deploy/vertra`, tar.gz estilo codeload | 27.174.288 bytes (25,9 MiB) |

O fluxo definitivo é:

1. `.vertraignore` continua na `main` como a fonte declarativa da fronteira do serviço. Ele repete as exclusões básicas de dependências/segredos/build e marca como fora do pacote apps mobile/desktop/extensão, testes/fixtures/evals, histórico PostgreSQL em `packages/db/migrations`, snapshots do Drizzle em `packages/db/migrations-sqlite/meta` (o migrador lê só o `_journal.json` e os SQL), snapshots `*.source.json` e documentação fora de `docs/legal`.
2. `.github/workflows/vertra-deploy.yml` roda a cada push na `main`. O job `build` instala as dependências no runner do GitHub, compila `talos-server`, `whatsmeow-gateway` e `apps/web/dist`, empacota os três em `talos-vertra-prebuilt-<commit>-linux-x64.tar.gz`, gera `<asset>.sha256` e publica ambos como assets da release `vertra-latest`.
3. O workflow ainda verifica que a URL pública do asset publicado responde e que o conteúdo baixado tem o mesmo SHA-256. Como cada tarball carrega o runtime Bun (114.180.607 bytes comprimidos nesta revisão), a release guarda apenas o par do commit atual e os quatro pares anteriores; assets mais antigos são removidos. Somente depois disso o job `sync` executa `scripts/sync-vertra-deploy-branch.sh`; uma falha de build/upload não publica uma branch nova apontando para binários ausentes.
4. O script calcula exatamente os arquivos aceitos por `.vertraignore` com `git ls-files -c -i --exclude-from`, valida arquivos obrigatórios/proibidos e publica a branch gerada `deploy/vertra` **sem force-push**. Se nada mudou, ele sai sem commit. O primeiro commit da branch inicia um histórico próprio porque o checkout do Actions é raso; commits seguintes ficam sobre o commit anterior da própria `deploy/vertra`.
5. Durante a geração, o workflow passa `TALOS_PREBUILT_URL` com o nome do asset específico do commit e o script substitui esse valor no `vertracloud.template.yaml` copiado. Ele também gera `scripts/vertra-build-prebuilt.sh`, um wrapper pequeno que exporta a mesma URL antes de delegar para `scripts/vertra-build.sh`, porque a Vertra documenta `env` como configuração injetada no startup do container, não como contrato de build. Assim cada commit da branch `deploy/vertra` aponta para os binários compilados do mesmo commit da `main`, sem depender de um asset mutável nem arriscar cair no build local pesado.
6. A árvore de `deploy/vertra` contém apenas o pacote necessário: workspace raiz, `bun.lock`, patches, server/web/packages usados pelo build, `packages/db/migrations-sqlite`, gateway Go, scripts de build e `docs/legal`. Ela não contém `.github`, testes nem os apps mobile/desktop/extensão.

`deploy/vertra-template.test.ts` mede essa fronteira e falha se o conteúdo passar de 95.000.000 bytes; `deploy/vertra-deploy-branch.test.ts` executa o sincronizador contra um remote local temporário e verifica a árvore publicada, inclusive a substituição da URL pré-compilada e o wrapper gerado; `deploy/vertra-prebuilt.test.ts` executa o caminho `TALOS_PREBUILT_URL` com um tarball local fake, valida instalação/permissões e rejeita digest incorreto, entrada `../` e symlink. O teto de 95.000.000 bytes é um guarda-chuva conservador: a Vertra documenta 100 MB por ZIP de serviço e o erro `ARCHIVE_TOO_LARGE` fala de conteúdo descompactado, mas a documentação pública não expõe um número separado para esse conteúdo.

O manifesto `vertracloud.template.yaml` **não tem campo de branch**: o schema da Vertra rejeita campos desconhecidos e a branch é uma configuração da vinculação GitHub do template, não do YAML. Por isso a configuração obrigatória no painel é vincular `Personed/TALOS` usando a branch `deploy/vertra`, não `main`. O workflow mantém essa branch atualizada; cada nova versão pública ainda precisa aumentar `version` no manifesto, porque a Vertra ignora pushes com versão igual ou menor (`VERSION_NOT_NEWER`).

A compilação local continua existindo como fallback para desenvolvimento, forks e builds manuais fora da Vertra: basta não definir `TALOS_PREBUILT_URL`. Na Vertra ela não deve ser usada em planos de 2 GB, porque Vite, `bun build --compile` e o link Go juntos excedem essa memória.

### Assets web e HTTP 429 no navegador

A Vertra Shield aplica limite de requisições por IP de visitante antes que o tráfego chegue ao app. O build web normal era otimizado para carregar rotas o mais rápido possível: a tabela inline de rotas e o preload helper do Vite abriam a árvore transitiva de dependências JavaScript em paralelo. No shell do workspace essa lista chegou a 257 arquivos, então o edge podia responder `429` em `/assets/*` e os dynamic imports quebravam com erros de React em cascata.

A primeira mitigação (remover apenas os preloads) ainda deixou **141 requests de assets no primeiro segundo** em uma rota profunda do workspace: o grafo nativo de módulos descobre as dependências em gerações, mas a fanout de centenas de chunks pequenos continua alta. Por isso o build `--mode vertra` também consolida o pacote, sem alterar a aplicação em outros ambientes:

- a tabela `ROUTE_FILES` permanece vazia, sem preload paralelo da rota no HTML;
- `build.modulePreload.resolveDependencies` remove as dependências JavaScript de dynamic imports, em vez de abrir a árvore transitiva em paralelo;
- o auto code splitting das rotas do TanStack é desligado: as rotas entram no chunk inicial da aplicação em vez de virarem dezenas de URLs pequenas;
- `cssCodeSplit` é desligado: o app usa o par `app-critical`/`app-deferred` em vez de dezenas de stylesheets por feature.

O custo é propositalmente de bytes, não de requests: nesta revisão `app-initial` tem 10,3 MiB minificados (2,4 MiB brotli) e o CSS diferido 1,9 MiB (247 KiB brotli). Em troca, a mesma rota profunda passou a abrir **35 assets em ~1,5s** e renderizou o workspace/chat localmente sem erros de console. Builds normais de web/desktop/mobile continuam usando code splitting e preloads rápidos.

`scripts/vertra-build.sh` executa `check-dist` com a guarda da Vertra. O build falha se a tabela de rotas não estiver vazia ou se algum `__vite__mapDeps` ainda contiver arquivo `.js` ou `.css`.

### Validação do serviço unificado executada

A validação acumulada do serviço unificado usou um diretório temporário no lugar de `/app/data` e portas loopback altas. Nesta revisão, os binários compilados por `scripts/vertra-build.sh` foram empacotados como no workflow, instalados de volta pelo caminho `TALOS_PREBUILT_URL` e inicializados; as linhas de restart/persistência vêm da validação anterior do mesmo serviço unificado:

| Verificação | Resultado |
| --- | --- |
| Build completo | exit 0; `talos-server` 128.596.144 bytes e `whatsmeow-gateway` 19.128.480 bytes |
| Tarball pré-compilado | 114.180.607 bytes comprimidos, com `.sha256`; extração via `TALOS_PREBUILT_URL` exit 0 |
| Build sem Go no `PATH` | toolchain Go 1.27.5 baixado, SHA-256 verificado e build completo exit 0 |
| Boot inicial | migrations SQLite aplicadas; servidor e gateway embutido entraram em execução |
| `GET /api/health` do core | HTTP 200, `database: ok` |
| `GET /health` do gateway loopback | HTTP 200 |
| `GET /status` com `apikey` | HTTP 200, `state: disconnected` |
| `GET /qr` com `apikey` | HTTP 200 |
| Stop do core | gateway filho também encerrou; nenhum processo ficou escutando |
| Restart no mesmo diretório | `talos.db` e `whatsapp.db` continuaram presentes; core, `/status` e `/qr` voltaram com HTTP 200 |
| Memória após boot do artefato pré-compilado | 199.983.104 bytes de RSS total (190,8 MiB) para core + gateway antes do runner de computador; o runner some quando o computador dorme |

### Variáveis obrigatórias

| Variável | Como é definida | Uso |
| --- | --- | --- |
| `TALOS_SECRET` | Segredo `talos_secret` gerado pela plataforma | Segredo mestre do TALOS. Nunca commitar um valor literal. |
| `WHATSAPP_GATEWAY_KEY` | Segredo `whatsapp_gateway_key` gerado pela plataforma | Chave compartilhada entre core e gateway dentro do serviço. |
| `PORT` | Não declarada no template; o `start` usa `PORT=80 ./talos-server` | Porta pública exigida pela Vertra. Nome reservado pela plataforma. |
| `TALOS_PREBUILT_URL` | Substituída na branch gerada pelo workflow, apontando para o asset do commit em `vertra-latest` | Faz o build instalar binários verificados em vez de compilar na instância. |

As demais variáveis do serviço já vêm no manifesto. `PUBLIC_URL` usa `{{app.url}}`; `DATABASE_URL`, `FILES_DIR`, `WHATSAPP_GATEWAY_URL`, `WHATSAPP_HOOK_URL` e `WHATSAPP_GATEWAY_DATA_DIR` apontam para os caminhos internos corretos.

### Computadores dos agentes

Desde o template `1.6.0`, `MACHINE_PROVISIONING=server` faz o próprio serviço provisionar o computador da workspace: nenhum pareamento manual é necessário. O runner usa o bundle já incluído no artefato pré-compilado e guarda seu estado em `/app/data/sandboxes`, portanto sobrevive a restarts no mesmo volume.

Quando os agentes ficam ociosos, o servidor marca o computador como `standby` e encerra o processo do runner, zerando seu consumo de CPU/RAM. Um computador que terminou o primeiro hello e nunca foi usado dorme já no primeiro ciclo; depois de uso, o limite é 5 minutos sem runs, tasks, holds, handoffs ou visualizações do computador. Ao receber uma nova mensagem/tarefa ou abrir a tela do computador, o servidor inicia novamente o runner já pareado; o estado `standby` só sai quando o runner realmente reconecta. Processos que precisam permanecer vivos precisam estar registrados como task/hold do computador; processos soltos deixados por uma execução terminada não impedem o sono.

### Passo a passo no painel da Vertra

Pré-requisitos: conta com permissão para criar templates privados (plano que inclua imagens Docker personalizadas, conforme a regra atual da Vertra), o GitHub App da Vertra instalado com acesso ao repositório `Personed/TALOS` e um plano com pelo menos 2 GB de RAM máxima por serviço. O template recomenda 1024 MB e pode ser reduzido para 512 MB depois de observado o runtime; nenhum aumento temporário é necessário para build.

1. Na área **Templates** do painel, crie um template privado a partir do repositório `Personed/TALOS` ou vincule esse repositório a um template já criado. O manifesto está na raiz como `vertracloud.template.yaml`; na vinculação GitHub, selecione explicitamente a branch **`deploy/vertra`**, não `main`. Essa branch é gerada pelo workflow depois que este PR entra na `main`.
2. Confirme que a versão exibida é `1.6.0` ou superior e que o template contém apenas o serviço `talos`. Se uma versão antiga mostrar `talos` + `whatsmeow` como apps independentes, estiver vinculada à `main`, falhar com `ARCHIVE_TOO_LARGE` ou tentar compilar localmente, corrija a branch e publique/adicione uma nova versão antes de fazer deploy.
3. Clique em usar/fazer deploy do template e nomeie a instalação, por exemplo `talos`.
4. No serviço `talos`, mantenha os **1024 MB** recomendados. Esse envelope já cabe no plano Starter 2 de 2 GB e não existe mais pico de compilação na instância.
5. Deixe `talos_secret` e `whatsapp_gateway_key` serem gerados pela plataforma. Se o painel pedir valores, gere segredos novos e longos; não reutilize senhas nem cole esses valores no código.
6. Confirme o deploy e acompanhe os eventos até o serviço ficar verde. O build baixa o tarball pré-compilado do commit, valida o SHA-256, instala os binários e os assets web e sai sem compilar localmente.
7. Quando o primeiro boot terminar com sucesso, você pode reduzir a RAM para **512 MB** se quiser operar no envelope mínimo medido. Isso é opcional e não precisa ser revertido em atualizações, porque o build continuará sendo feito no GitHub Actions.
8. Abra a URL pública do serviço `talos` exibida nos outputs/painel, crie a primeira conta e conecte o número em **Canais → WhatsApp**. O QR Code, status e logout aparecem na própria interface; como o gateway é loopback-only, não há endpoint público separado de `/status` ou `/qr` na Vertra.

Validação externa mínima depois do deploy:

```sh
curl -i https://<endereco-do-app>/api/health
```

O resultado deve ser HTTP 200. O status do WhatsApp deve ser verificado autenticado na interface do TALOS, não por uma URL pública do gateway.

### Comando exato de deploy pela API

O painel é o caminho recomendado. Para automação, depois que o template `talos-whatsapp` existir na conta:

```sh
curl -X POST "https://api.vertracloud.app/v1/templates/talos-whatsapp/deploy" \
  -H "Authorization: Bearer $VERTRA_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(cat /proc/sys/kernel/random/uuid)" \
  -d '{
    "name": "talos",
    "services": {
      "talos": { "ram": 1024 }
    }
  }'
```

A resposta `202` contém o `id` do job. Para acompanhar em tempo real:

```sh
curl -N "https://api.vertracloud.app/v1/template-deploys/<job-id>/events" \
  -H "Authorization: Bearer $VERTRA_API_KEY" \
  -H "Accept: text/event-stream"
```

Quando o job terminar com `succeeded`, a redução para 512 MB é opcional. Ela só é necessária se você quiser operar no envelope mínimo; o build remoto não exige aumentar a RAM novamente em atualizações futuras:

```sh
curl -fsSL "https://api.vertracloud.app/v1/template-deploys/<job-id>" \
  -H "Authorization: Bearer $VERTRA_API_KEY" -o /tmp/talos-deploy.json
APP_ID=$(jq -r '.response.resources[] | select(.resource_type == "application" and .service_id == "talos") | .resource_id' /tmp/talos-deploy.json)
curl -X PATCH "https://api.vertracloud.app/v1/apps/$APP_ID/config" \
  -H "Authorization: Bearer $VERTRA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"ram":512}'
```

Sem `jq`, copie o `resource_id` do recurso `service_id=talos` no painel ou na resposta do job. O deploy com o template 1.6.0 não precisa de mais de 1024 MB para build; o runtime medido fica abaixo de 200 MiB, mas 512 MB é o mínimo da Vertra para um app publicado na web.

### Criar ou atualizar o template pela CLI

Como alternativa ao painel, instale a CLI e autentique-se com uma API key da Vertra com escopos `templates:read`, `templates:write`, `templates:deploy` e, se quiser automatizar a redução opcional para 512 MB, `apps:write`:

```sh
curl -fsSL https://cli.vertracloud.app/install | sh
export VERTRA_API_KEY='cole-sua-api-key-aqui'
```

Na raiz desta branch/repositório:

```sh
vertra template validate .
vertra template create . --changelog "TALOS SQLite + whatsmeow unificado"
```

Depois, para atualizações do mesmo template:

```sh
vertra template create . --template talos-whatsapp --changelog "Atualização do TALOS"
```

## Limites conhecidos desta validação

- O boot compose foi validado de ponta a ponta nesta branch.
- O manifesto Vertra foi validado contra o JSON Schema oficial (`/templates/schema/v1.json`), mas o template não foi deployado em uma conta Vertra real nesta sessão.
- O tarball pré-compilado é linux-x64. Se a Vertra mover o serviço para uma máquina arm64, será preciso publicar uma variante arm64 e selecionar a URL correspondente; sem `TALOS_PREBUILT_URL` o fallback de compilação local continua existindo, mas não cabe no plano Starter 2.
- O Dockerfile principal continua sendo o caminho do compose/host Docker. O deploy nativo Vertra usa os artefatos pré-compilados do GitHub Actions e não esse Dockerfile.
