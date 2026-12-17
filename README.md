# CHOKITO PKS · Estúdio de voz, áudio e vídeo

Painel privado para clonagem instantânea de voz e geração de áudio com ElevenLabs. Interface em português, escura e responsiva. Backend Node.js/TypeScript, PostgreSQL e arquivos em volume persistente do Railway.

## Funcionalidades

- Visão geral, biblioteca de vozes e geração de áudio.
- Em Gerar áudio, escolha Texto ou Enviar áudio. Arquivos do WhatsApp (OGG/Opus), MP3, WAV e outros formatos reconhecidos são convertidos diretamente com a voz clonada usando o mesmo `eleven_multilingual_sts_v2` do Foto falante/Zap. Até 20 MB e 5 minutos, sem corte, transcrição ou ajuste de texto. O resultado aparece em Seus áudios, com reprodução, download e exclusão. Usa a `ELEVENLABS_API_KEY` existente; sem novas variáveis ou conexão com WhatsApp. A interpretação é preservada conforme a capacidade do provedor.
- Upload de uma ou várias amostras, ou gravação pelo microfone do navegador.
- Validação do conteúdo com FFprobe e conversão para MP3 com FFmpeg.
- Vozes persistentes vinculadas ao `voice_id` da ElevenLabs; sem reclonagem para cada geração.
- Todas as amostras ficam salvas separadamente, com nome, duração e reprodução individual.
- Reprodução, duração, download em OGG/Opus e exclusão dos áudios gerados.
- Exclusão de voz na ElevenLabs e no painel, com confirmação. Os áudios já gerados permanecem disponíveis.
- Administração de acessos, login individual, bibliotecas isoladas, senhas com hash scrypt, sessões no PostgreSQL, CSRF e limitação de requisições.
- No admin, **Ver usuário** mostra as vozes clonadas atuais, minutos históricos de amostras usadas na clonagem e minutos/quantidade de áudios gerados no Gerar áudio. É possível selecionar vozes e confirmar a exclusão pela fila existente, removendo da ElevenLabs e do painel. Áudios gerados e totais históricos são preservados; vozes ocupadas ou com operações incertas aguardam resolução. Não requer novas variáveis.
- Fila persistente, proteção contra duplicação por chave de idempotência e tratamento de operações de resultado incerto.
- Atualização de vozes para conferir disponibilidade e verificação na ElevenLabs.

## Executar localmente

Requisitos: Node.js 20.19+ (22 recomendado), npm, PostgreSQL 16+ e FFmpeg/FFprobe no PATH. Docker é opcional para iniciar o PostgreSQL.

```sh
npm ci
docker compose up -d postgres
```

Copie `.env.example` para `.env` e preencha `DATABASE_URL`, `ELEVENLABS_API_KEY` e `ADMIN_PASSWORD`. Em `ADMIN_PASSWORD`, escreva diretamente a senha do painel administrativo, em `/admin`. São aceitos de 1 a 256 caracteres, sem alteração dos espaços ou caracteres especiais. Em arquivos `.env`, coloque o valor entre aspas se contiver `#` ou espaços.

O servidor gera o hash scrypt automaticamente ao iniciar; não é preciso executar um comando para gerar a senha. A senha permanece somente na configuração secreta do servidor e não é enviada ao frontend. Para instalações antigas, `ADMIN_PASSWORD_HASH` continua aceito. Quando as duas variáveis estiverem definidas, `ADMIN_PASSWORD` tem prioridade.

```sh
npm run dev
```

Abra **http://localhost:5173/admin**, entre com `ADMIN_PASSWORD` e crie um acesso. Depois entre no site normal, **http://localhost:5173**, com o usuário e a senha criados. Mantenha `APP_ORIGIN=http://localhost:5173` (sem barra final). A API local fica na porta 3001. As migrações são executadas na inicialização. O frontend não recebe a chave da ElevenLabs.

Para executar a versão de produção localmente:

```sh
npm run build
npm start
```

Nesse caso use `APP_ORIGIN=http://localhost:3001` com `NODE_ENV=development`. Em produção, `APP_ORIGIN` deve ser HTTPS e os cookies serão `Secure`.

## Publicar no Railway

1. Publique este projeto em um repositório GitHub privado e conecte-o a um serviço Railway. O `Dockerfile` faz o build e instala FFmpeg/FFprobe.
2. Adicione um serviço PostgreSQL no mesmo projeto/ambiente. No serviço da aplicação, defina `DATABASE_URL=${{Postgres.DATABASE_URL}}`, adaptando `Postgres` ao nome real do serviço. Use a conexão privada. Para essa rede privada, mantenha `PG_SSL=false`; para um banco que exija TLS, use `PG_SSL=true` com certificado confiável.
3. **Anexe um volume persistente ao serviço da aplicação em `/data`** e mantenha `DATA_DIR=/data`. Não use o disco efêmero para os áudios. O PostgreSQL deve ter seu próprio volume e backup.
4. Gere um domínio público HTTPS e configure as variáveis abaixo.
5. Faça o deploy com **uma réplica**. O processo executa migrações, inicia a fila e responde ao healthcheck `/health`.

| Variável             | Valor                                                    |
| -------------------- | -------------------------------------------------------- |
| `NODE_ENV`           | `production`                                             |
| `APP_ORIGIN`         | `https://seu-dominio.up.railway.app`, sem barra final    |
| `DATABASE_URL`       | Referência privada ao PostgreSQL                         |
| `ELEVENLABS_API_KEY` | Chave secreta da conta ElevenLabs                        |
| `ADMIN_PASSWORD`     | A senha que você escolheu para entrar no painel          |
| `DATA_DIR`           | `/data`                                                  |
| `PG_SSL`             | `false` na rede privada, ou `true` se exigido pelo banco |

### Login no Railway: “Origem inválida” ou erro de proxy

No serviço da aplicação, em **Variables**, configure `NODE_ENV=production` e `APP_ORIGIN` com o endereço HTTPS exato usado no navegador. Por exemplo: `APP_ORIGIN=https://clonevoz-production.up.railway.app`. Depois aplique as variáveis e faça o redeploy. A mensagem “Origem inválida” é uma recusa da origem da requisição, antes de verificar a senha.

O código também detecta o ambiente Railway e ativa as configurações de produção mesmo se uma variável antiga ainda disser `development`. O domínio de `RAILWAY_PUBLIC_DOMAIN` é aceito como origem adicional confiável; se `APP_ORIGIN` estiver vazio ou ainda apontar para localhost, esse domínio público será usado. Um domínio personalizado deve ser definido em `APP_ORIGIN`. Nenhuma origem é autorizada a partir dos cabeçalhos `Host` ou `X-Forwarded-Host` enviados pelo cliente.

O Express confia em um proxy por padrão no Railway/produção, permitindo que o limitador identifique o cliente via `X-Forwarded-For`. `TRUST_PROXY_HOPS=1` pode ser definido explicitamente. Só altere essa quantidade se houver outros proxies conhecidos na frente do serviço; não use confiança irrestrita nem desative a validação do limitador para esconder o erro. Localmente o padrão continua sendo zero proxies.

O Railway fornece `PORT`; o servidor respeita essa variável. Não configure comando de pré-deploy que dependa do volume: ele só é montado na execução. O entrypoint inicializa os diretórios do volume e troca para o usuário `node` antes de iniciar a aplicação e processar áudio.

Ative backups do PostgreSQL e do volume de áudio no Railway. Eles formam um conjunto: o banco guarda os vínculos e o volume guarda as amostras e MP3. Restaurar somente um dos dois pode deixar referências sem arquivo. Mantenha uma réplica, sem sobreposição de workers. Uma futura expansão para várias réplicas exige armazenamento de objetos compartilhado e revisão da estratégia de locks.

## ElevenLabs: contrato e limites

O levantamento está em [docs/elevenlabs.md](docs/elevenlabs.md). Foi consultada a documentação oficial em 22/11/2026.

- Clonagem: `POST /v1/voices/add`, multipart com `name`, `files` repetidos e uma descrição de identificação do registro.
- Geração: `POST /v1/text-to-speech/{voice_id}` com `model_id=eleven_multilingual_v2`, recebendo `mp3_44100_128` e convertendo no backend para OGG/Opus.
- Opção V4: `POST /v1/text-to-dialogue`, com um único item `inputs` contendo texto e a voz selecionada, `model_id=eleven_v4` e o mesmo formato intermediário MP3. A saída continua OGG/Opus.
- Consulta: `GET /v2/voices`, paginada.
- Exclusão: `DELETE /v1/voices/{voice_id}`.
- Autenticação por `xi-api-key`, somente no backend.

O plano precisa permitir Instant Voice Cloning (a documentação informa Starter ou superior), ter slots livres e créditos para gerar áudio. A qualidade depende das amostras; não é garantida uma reprodução perfeita. A clonagem profissional, que envolve outro fluxo e verificação, não faz parte desta versão.

Por padrão, esta aplicação aceita **10 arquivos, 20 MB por arquivo, 50 MB por envio e 600 segundos totais**. Esses são limites de proteção da aplicação, **não são apresentados como limites oficiais da API**. Podem ser ajustados pelas variáveis `MAX_FILES`, `MAX_FILE_MB`, `MAX_TOTAL_MB` e `MAX_SAMPLE_SECONDS`, dentro das faixas validadas em `server/config.ts`. A ElevenLabs ainda pode recusar um envio por limites próprios, plano ou conteúdo. Não é feito corte silencioso de amostras longas: um envio acima da duração permitida falha antes da chamada de clonagem.

Os formatos de entrada suportados pelo processamento são MP3, WAV, FLAC, OGG, AAC, M4A/MP4, WebM e AIFF. A extensão/MIME declarados não são considerados prova do conteúdo. Arquivos precisam conter áudio decodificável. As amostras são convertidas para MP3 mono, 44,1 kHz, 192 kbps; isso torna compatíveis as gravações dos navegadores sem prometer melhoria de qualidade por conversão.

Recomenda-se 1–2 minutos de fala limpa, uma pessoa e desempenho consistente. A documentação informa que mais de 2–3 minutos pode trazer pouco ganho ou piorar a estabilidade. Os mínimos descritos para o aplicativo ElevenLabs não são tratados como um contrato numérico do endpoint REST.

A geração V2 é limitada a 10.000 caracteres por solicitação. A opção V4 aceita até 2.000 caracteres nesta aplicação, seguindo a recomendação de confiabilidade do endpoint de diálogo, em vez de assumir os limites de outras interfaces. O contador e o botão acompanham a opção escolhida, e o backend também valida o limite. Textos maiores devem ser divididos pelo usuário; não há divisão automática com múltiplas cobranças.

Na tela **Gerar áudio**, abaixo da opção de IA, **Versão da voz** permite selecionar **V2** ou **V4**, sem o nome do fornecedor. É uma seleção única, com V2 como padrão. A escolha é salva em cada tarefa (`speech_version`), inclusive na fila, e é independente da caixa de ajuste de texto. A migração 5 mantém as tarefas anteriores em V2. Uma chave de idempotência não pode ser reutilizada para gerar outra versão. Falhas do V4 não provocam uma segunda geração nem troca automática para V2.

Os áudios gerados são salvos e baixados em `.ogg`, com contêiner OGG e codec Opus, mono, 48 kHz, 64 kbps VBR. O FFmpeg faz uma conversão real, sem cortes, filtros de velocidade ou alteração de tom. A transferência da ElevenLabs permanece em MP3; a conversão local não gera uma nova cobrança de síntese. Áudios antigos em MP3 são convertidos no primeiro acesso, com atualização do caminho no banco e exclusão do original somente após o sucesso. A recuperação do histórico também converte o resultado para Opus quando a tarefa usa OGG. As amostras de referência para clonagem continuam sendo processadas separadamente em MP3. Baixar OGG não garante que aplicativos de mensagem o apresentem como uma gravação nativa de microfone.

## Gravação e verificação

O gravador usa `getUserMedia` e `MediaRecorder`, escolhe um formato suportado pelo navegador e libera o microfone ao parar ou fechar a janela. Exige HTTPS ou localhost. A gravação para automaticamente no limite de duração ou tamanho por amostra. O backend calcula a duração após converter WebM, que pode não ter metadados de duração.

Gravações feitas no navegador, tanto no Zap quanto em **Gravar agora**, têm preparo local de volume antes da prévia: ganho de até 12 dB baseado no nível da fala, remoção de graves abaixo de 60 Hz e proteção de picos. A captura mantém os filtros automáticos de chamada desligados e solicita 256 kbps. O arquivo preparado em WAV é usado na prévia e no upload, sem cobrança de API pelo ajuste local. Arquivos escolhidos pelo usuário e áudios gerados pela ElevenLabs seguem seu fluxo existente. Veja o método, limites, fontes e verificações em [docs/captura-audio.md](docs/captura-audio.md).

Se a ElevenLabs devolver `requires_verification=true`, a voz é salva como **Verificação pendente** e a geração fica bloqueada. Conclua a verificação no serviço oficial e clique em **Atualizar vozes**. A atualização considera `voice_verification.requires_verification` e `is_verified`; não implementa nem tenta contornar a verificação do provedor.

### Gravar e trocar a voz no Zap

**Reinício dos avisos antigos:** a migração 19 reinicia uma única vez os contadores de mensagens anteriores à aplicação da migração 18, conforme autorizado. Ela altera somente `viewed_at` de mensagens recebidas que ainda estavam marcadas como não vistas. Histórico, contatos, arquivos, voz e status de envio são preservados; mensagens datadas no instante da correção ou depois dele continuam contando normalmente. O reinício também remove o aviso de eventual mensagem antiga realmente não lida. Não depende de novas confirmações do celular e não marca conversas como lidas no WhatsApp.

**Correção de leitura do celular:** a migração 18 guarda o limite de leitura recebido do WhatsApp por contato. Confirmações `read-self` de mensagens recebidas, mensagens repetidas com status `READ` e snapshots com zero omitido passam a corrigir o contador. Ao abrir o Zap conectado, uma consulta autenticada de `regular_low` recupera as leituras anteriores para reparar contagens antigas. Essa recuperação é separada do sincronizador do Baileys: não reseta credenciais ou versões de sincronização, não marca conversas como lidas no aparelho e não envia mensagens. Somente confirmações reais de leitura removem mensagens anteriores ao limite; mensagens posteriores e outras contas são preservadas. Falhas de consulta mantêm os dados e permitem nova tentativa.

**Não lidas e fotos:** o contador verde considera somente mensagens recebidas ainda não visualizadas. Leituras sincronizadas do celular e respostas próprias ao vivo removem a contagem anterior; mensagens novas e outros usuários permanecem separados. Atualizações positivas de conversa ao vivo não são tratadas como totais, pois podem ser incrementos. A migração 17 corrige uma única vez mensagens antigas já seguidas de resposta enviada. As fotos priorizam a miniatura e reutilizam a cópia privada do navegador por até seis horas, com `Vary: Cookie` e endereço versionado para invalidar mudanças. A gravação da conversa termina pelo botão verde **Pronto**, mantendo a prévia e a conversão existentes.

**Espelhamento e desconexão:** a lista de conversas só aparece com o WhatsApp conectado. Ao desconectar ou perder a conexão, a conversa espelhada é fechada, a consulta de mensagens é interrompida e respostas atrasadas não reabrem o histórico. O painel continua verificando o estado da conexão para detectar a reconexão. Contatos e mensagens permanecem salvos no banco e voltam a aparecer ao conectar novamente.

**Contatos e histórico:** a migração 16 acrescenta metadados de sincronização e cache privado de fotos. A lista usa a data real da última mensagem, com desempate pela sequência; a sequência de recebimento continua sendo usada apenas no controle de leitura. Mensagens antigas importadas não sobem acima de conversas recentes e não viram uma nova sequência de notificações. São persistidos contatos da agenda, conversas e mensagens individuais recebidos por `messaging-history.set`, `contacts.*`, `chats.*` e mapeamentos LID/telefone, sem apagar a base a cada sincronização. A conexão mantém o perfil Chrome (`WEB_BROWSER`) com `syncFullHistory=true`, preservando a recepção do histórico disponível e a busca sob demanda. O perfil Desktop/DARWIN foi retirado por ser associado ao fechamento 428 antes da autenticação ([relato no Baileys](https://github.com/WhiskeySockets/Baileys/issues/2677)). Isso pode limitar o histórico inicial devolvido pelo WhatsApp. A quantidade efetiva depende do que o WhatsApp e o aparelho principal disponibilizarem; a aplicação não consegue reconstruir conteúdo que não recebeu. Imagens, vídeos, documentos e outras mídias são identificados no texto da conversa; os reprodutores existentes continuam disponíveis para áudio. Grupos, chamadas e status não são espelhados por esta caixa de atendimento individual.

Ao abrir uma conversa com pouco histórico local, o sistema tenta buscar mensagens anteriores no aparelho; **Buscar histórico no WhatsApp** permite solicitar mais. O pedido usa a mensagem mais antiga conhecida como referência, tem intervalo mínimo de 30 segundos por contato e não altera as rotas de envio. As datas da lista mostram horário no mesmo dia, **Ontem**, dia da semana e data para mensagens mais antigas. Fotos são consultadas somente para o usuário conectado, usando a privacidade do WhatsApp, e entregues por uma rota autenticada. Downloads têm limite de tamanho, timeout, verificação do domínio e concorrência limitada; indisponibilidade ou ausência de foto mostra o ícone de pessoa. Uma atualização da foto invalida a cópia anterior. Falhas temporárias de consulta ou download têm nova tentativa após cerca de 30 segundos e preservam uma foto válida já salva; ausência ou privacidade é armazenada por dez minutos. Registros antigos sem imagem são reavaliados, em vez de manter seis horas de falha. A interface tenta carregar novamente após reconectar. A consulta prefere o número conhecido e pode tentar o LID e a miniatura; downloads aceitam redirecionamentos somente entre domínios de imagem permitidos e validam o formato pelos bytes. As verificações focadas estão em `tests/zap-mirror.test.ts` e `tests/zap-mirror-browser.ts`.

**Conexão WhatsApp:** o servidor consulta a versão atual do WhatsApp Web com `fetchLatestWaWebVersion`, usando cache compartilhado de dez minutos e atualização após rejeição 405. Uma falha temporária de consulta permite usar uma versão conhecida, desde que ela não tenha sido rejeitada; a consulta tem timeout e intervalo de nova tentativa. Nas quedas transitórias, a sessão do PostgreSQL é preservada e a reconexão usa espera crescente de aproximadamente 5 segundos até cinco minutos. O reinício 515 após parear tem primeira tentativa rápida. Uma conexão curta não zera essa espera: é preciso permanecer conectado por pelo menos um minuto. Logout 401 limpa a autenticação; conflito 440, recusa 403 e incompatibilidade 411 interrompem as tentativas e apresentam um erro. Os logs `whatsapp_web_version_selected`, `whatsapp_connection_closed` e `whatsapp_reconnect_scheduled` mostram versão, código e intervalo sem imprimir credenciais. Referência do problema de versão: [relato no repositório do Baileys](https://github.com/WhiskeySockets/Baileys/issues/2679).

Na conversa, o botão de microfone permite gravar até 5 minutos, ouvir a gravação original e tocar em **Converter voz**. A conversão utiliza a voz salva em **Trocar voz**, incluindo as vozes do próprio usuário. Depois de ouvir a prévia convertida, **Enviar áudio** envia esse mesmo arquivo pelo WhatsApp. É possível descartar a gravação antes do envio. O microfone é liberado ao parar, sair da página ou colocar o navegador em segundo plano.

Este modo envia a gravação diretamente ao [Voice Changer da ElevenLabs](https://elevenlabs.io/docs/api-reference/speech-to-speech/convert), com `eleven_multilingual_sts_v2`. Não transcreve nem reescreve a fala, e não usa o ajuste de pontuação do OpenRouter. O modelo procura preservar a interpretação e as pausas; o resultado depende da voz e da qualidade da gravação. A geração por texto existente continua usando V4 + IA.

Gravar e ouvir o original não consome créditos de conversão. **Converter voz** é uma operação paga na ElevenLabs; ouvir a prévia pronta e enviá-la reutiliza os bytes salvos no PostgreSQL, sem uma segunda conversão. Gravações preparadas são privadas, voltam a aparecer ao reabrir a conversa e mantêm a voz usada na conversão, mesmo que a preferência seja alterada depois. Há limite de 20 MB por upload e cinco gravações não utilizadas por usuário. O backend valida o áudio e sua duração antes da chamada paga.

A migração 15 acrescenta os rascunhos privados e o vínculo entre gravação e mensagem. Chaves de idempotência impedem conversões e envios duplicados; falhas de resultado desconhecido e interrupções não repetem a operação paga automaticamente. Um resultado local completo pode ser recuperado após falha temporária de gravação no banco, sem nova chamada à ElevenLabs. A disponibilidade do Voice Changer depende da conta, voz, créditos e permissões da chave do provedor.

## Falhas e consistência

Cada operação tem um UUID de idempotência e um hash dos dados. Repetir a mesma solicitação devolve o mesmo job; reutilizar a chave com outros dados retorna conflito. A fila processa uma operação por vez para este estúdio privado. `MAX_PENDING_JOBS` limita a fila (20 por padrão).

Não existe uma transação distribuída entre PostgreSQL e ElevenLabs. Timeout, falha de rede ou interrupção durante uma operação podem deixar o resultado desconhecido. Nesse caso o job recebe **Conferir na ElevenLabs** e **não é repetido automaticamente**. O início do serviço também marca jobs interrompidos como incertos.

Para uma clonagem incerta, confira a conta ElevenLabs e use **Atualizar vozes**: a descrição exclusiva permite vincular um clone criado antes de uma queda. O vínculo depende de essa descrição não ter sido alterada. Se nenhuma correspondência for encontrada, o registro continua incerto para evitar uma reclonagem involuntária. O administrador pode resolver o registro após conferir o provedor. Para geração incerta, confira o histórico/consumo na ElevenLabs antes de solicitar uma nova geração; a recuperação automática descrita abaixo se aplica somente a gerações anteriormente concluídas.

Uploads originais são removidos após o processamento normal. Todas as amostras convertidas são mantidas e listadas como Áudio 1, Áudio 2 etc., com duração e reprodução individual. Todas são enviadas juntas na mesma requisição de clonagem; não é necessário concatená-las em um único arquivo. Uploads órfãos de operações interrompidas são removidos após 24 horas. Os áudios gerados permanecem no volume até serem excluídos pelo usuário e têm reprodução e download privados. A exclusão bloqueia imediatamente o acesso ao resultado e remove o arquivo; se a limpeza física falhar, o worker a repete posteriormente. Excluir um áudio gerado não remove a voz nem suas referências. Exclusões de voz são bloqueadas enquanto houver trabalho ativo para ela.

O envio no navegador mostra progresso real dos bytes transmitidos ao backend. Chegar a 100% indica somente o fim desse envio. A biblioteca mostra separadamente o preparo de cada arquivo e a etapa de clonagem com a quantidade de amostras. A aplicação não inventa uma porcentagem nem prolonga artificialmente o tempo da ElevenLabs. Os eventos `clone_samples_submitting` e `clone_samples_accepted` registram contagem e duração; o segundo significa que a API aceitou a requisição multipart completa, sem afirmar como o modelo ponderou cada amostra. A tarefa concluída mantém um recibo com `sample_count` e `duration_seconds`, sem caminhos dos uploads. O teste de cinco gravações distintas confere quantidade, ordem e igualdade dos bytes de cada arquivo convertido no multipart enviado.

A migração preserva os previews das vozes antigas. Como versões anteriores mantinham só uma amostra local, **Atualizar vozes** tenta recuperar todas as referências antigas ainda disponíveis na ElevenLabs, usando apenas consultas e downloads (sem reclonar). São processadas até três vozes antigas por atualização; se necessário, atualize novamente. Se o provedor não disponibilizar as amostras, o preview local existente é preservado.

### Arquivos ausentes após troca da pasta de armazenamento

No Railway, um `DATA_DIR` relativo, como `./data`, é corrigido para `RAILWAY_VOLUME_MOUNT_PATH` ou `/data`, evitando gravar no disco efêmero por engano. Um caminho absoluto explicitamente configurado continua respeitado. O log `audio_storage_ready` mostra a pasta efetiva. Mantenha `DATA_DIR=/data` e o volume montado nesse caminho; essa proteção não cria nem configura volumes na plataforma.

Se um arquivo estiver ausente, a reprodução ou download tenta recuperá-lo automaticamente. Primeiro verifica se a cópia antiga ainda existe em `./data`; depois consulta as amostras da voz ou o histórico oficial. As amostras também podem ser restauradas em **Atualizar vozes**, inclusive para vozes recentes. As referências são validadas e convertidas antes da gravação, mantendo os identificadores das amostras recentes.

A recuperação de gerações usa [GET /v1/history](https://elevenlabs.io/docs/api-reference/history/list) e [GET /v1/history/{history_item_id}/audio](https://elevenlabs.io/docs/api-reference/history/get-audio). Requer **Histórico → Ler** na chave ElevenLabs, além das permissões de voz e geração. A recuperação somente baixa arquivos existentes; não chama clonagem, síntese ou OpenRouter, nem repete uma geração cobrada. Procura uma correspondência única de voz, texto integral efetivamente enviado, modelo e intervalo de horário da tarefa. Se houver ambiguidade, falta de permissão, histórico removido ou indisponibilidade, informa o problema e preserva o registro. Não há garantia de recuperar arquivos que o provedor já não disponibiliza.

Downloads simultâneos são agrupados por voz/tarefa e falhas têm um intervalo mínimo de 30 segundos entre tentativas. Uma tarefa excluída não pode ser restaurada por um download remoto que ainda esteja em andamento. Arquivos presentes são servidos diretamente, sem consulta ao provedor. Os testes simulam arquivos perdidos, recuperação por consultas autenticadas, reprodução parcial, concorrência, histórico ambíguo, falta de permissão e exclusão durante a recuperação.

Se a síntese terminar e apenas a conversão local para OGG falhar, o MP3 original é validado e preservado na tarefa concluída. A reprodução tenta novamente somente a conversão local, sem chamar a geração paga. O servidor registra `ogg_conversion_pending` nesse caso. Se a atualização da lista falhar após um envio aceito, a interface mantém a confirmação do envio para evitar uma repetição desnecessária.

Este painel privado pressupõe a autorização previamente declarada pelo administrador do projeto para todas as vozes cadastradas. Não há checkbox de autorização por clonagem. As verificações exigidas pela própria ElevenLabs continuam sendo respeitadas.

Sessões duram 12 horas. A aplicação tem um painel administrativo e acessos individuais criados exclusivamente pelo administrador. Não há cadastro público nem cobrança para outros usuários. Erros e respostas do provedor não expõem corpos que possam conter texto ou áudio do usuário.

## Painel admin e acessos individuais

Após publicar a atualização, abra **`https://seu-site/admin`** e entre com `ADMIN_PASSWORD`. Essa variável existente passa a ser exclusiva do administrador: não é necessário renomeá-la ou adicionar outra variável. Para trocar a senha administrativa, altere seu valor no Railway e faça o redeploy. A compatibilidade com `ADMIN_PASSWORD_HASH` permanece, com prioridade para `ADMIN_PASSWORD` quando ambas estiverem definidas.

Em **Novo acesso**, informe usuário e senha, selecione os menus disponíveis e clique em **Criar acesso**. **Clone de voz** exibe Clonar voz e Gerar áudio; **Zap** exibe o espelhamento; **Vídeo** exibe Preparar ambiente, Criar vídeo, Foto falante e Vídeos. O botão **Menus**, em cada acesso criado, permite alterar essa seleção. A alteração aparece para o usuário ao entrar ou recarregar a página. A migração 28 mantém todos os menus habilitados para contas existentes. Essa seleção controla a navegação e as telas do frontend; não adiciona restrições às APIs nem altera o funcionamento dos serviços. O campo Nome foi removido; novos acessos usam o próprio usuário como identificação interna, preservando os registros anteriores. O usuário aceita de 3 a 64 caracteres, com letras sem acento, números, ponto, hífen e sublinhado; não diferencia maiúsculas e minúsculas. A senha mantém os caracteres e espaços exatamente como foram cadastrados. O login normal, em **`https://seu-site/`**, exige usuário e senha cadastrados no admin. A senha administrativa sozinha não abre o estúdio.

Cada acesso enxerga e utiliza somente suas próprias vozes e áudios. A propriedade fica no PostgreSQL e é verificada nas listas, geração, reprodução, downloads, exclusões, sincronização e recuperação de arquivos. A chave de idempotência de outra pessoa não pode devolver identificadores de tarefas ou vozes. O painel administrativo gerencia acessos e contagens; uma sessão administrativa não dá entrada direta nas rotas do estúdio. A chave ElevenLabs continua no servidor e a conta do provedor continua sendo a mesma; esta mudança não cria contas separadas na ElevenLabs nem modifica os modelos, o preparo de áudio, o OGG ou o ajuste opcional de texto.

**Excluir** pede confirmação e remove o usuário e seus dados: sessões, conexão WhatsApp, contatos, conversas, preferências, demonstrações, vozes clonadas e áudios. As vozes clonadas pertencentes a esse usuário também são removidas da ElevenLabs; vozes prontas e dados de outros usuários são preservados. O acesso é encerrado antes da limpeza, e tarefas na fila são canceladas. Se houver uma operação em andamento ou falha no provedor/armazenamento, o acesso permanece encerrado com exclusão pendente; aguarde a operação ou corrija a falha e clique em Excluir novamente para concluir. Não existe botão de administração no site do usuário; o admin acessa diretamente `/admin`. **Alterar senha** também encerra todas as sessões desse acesso. As senhas não aparecem na listagem e não podem ser recuperadas em texto; o admin define uma nova senha quando necessário.

As sessões continuam com prazo de 12 horas e persistência no PostgreSQL. Admin e usuário têm cookies HttpOnly independentes, portanto entrar ou sair em uma aba não encerra o outro tipo de acesso. O frontend administrativo usa `/api/admin/session` e `/api/admin/logout`. A sessão do admin agora conserva uma identificação estável entre reinícios com a mesma senha e banco; trocar a senha administrativa revoga as sessões administrativas anteriores. Na primeira atualização desta correção, pode ser necessário entrar novamente no admin uma vez. O verificador de senha continua usando scrypt com salt aleatório e a chave de sessão administrativa não é exposta ao navegador. Documentos HTML não são armazenados em cache, e arquivos de versões anteriores que não existem mais em `/assets` retornam 404 em vez de HTML. A interface tem uma tela de recuperação para erros de renderização e bloqueia tradução automática que poderia modificar os nós controlados pelo React.

### Biblioteca anterior à atualização

A migração 4 preserva as vozes, os áudios, os caminhos e os vínculos ElevenLabs existentes. Eles ficam inicialmente sem proprietário, invisíveis para todos os acessos normais. As sessões do antigo login único são invalidadas na migração. Não há criação automática de usuário nem atribuição ao primeiro acesso.

Para entregar a biblioteca anterior a uma pessoa, crie o acesso, clique em **Receber biblioteca anterior** e confirme o usuário de destino. Todas as vozes e os áudios anteriores passam a pertencer somente a esse acesso, sem cópia e sem reclonagem. A atribuição não transfere dados que já pertencem a outro usuário. Mantenha os backups de banco e volume existentes antes de publicar a atualização, como nas demais migrações.

Os testes com dois usuários exercitam identificadores adivinhados, listas, reprodução, download, geração, exclusão, sincronização, idempotência, bloqueio, troca de senha e atribuição explícita da biblioteca antiga. Os testes de voz existentes continuam cobrindo a integração com respostas simuladas do provedor.

## Ajuste opcional de texto

Na tela **Gerar áudio**, a opção **Usar IA para ajustar texto** começa desmarcada e vale para cada geração enviada. Ela pode ser marcada ou desmarcada para qualquer voz, inclusive vozes já cadastradas. O formulário **Clonar voz** não tem essa opção. Preferências antigas salvas nas vozes não ativam a IA; a geração usa somente a escolha explícita enviada no formulário.

Para habilitar o recurso, configure `OPENROUTER_API_KEY` nas variáveis secretas do servidor Railway. O modelo padrão é `openai/gpt-4.1`; pode ser definido em `OPENROUTER_MODEL`. `OPENROUTER_TIMEOUT_MS` controla o tempo limite (15.000 ms por padrão). Não use prefixo `VITE_` nem coloque a chave no frontend. Configurar a chave não ativa o recurso quando a caixa está desmarcada.

Com a opção desmarcada, o texto segue diretamente para ElevenLabs, sem nenhuma chamada ao OpenRouter nem aplicação do perfil opcional de interpretação. Quando marcada, o backend solicita um plano de pontuação e pausas por contexto. A resposta não pode substituir as palavras: em V2 a IA propõe posições de inserção; em V4 propõe uma mensagem pontuada em formato simples. O servidor alinha cada token ao original, extrai somente inserções permitidas e reconstrói o resultado na string original, preservando palavras, ordem, acentos e os espaços originais. No V4 com IA, apenas a primeira letra no início de cada frase pode virar maiúscula; as demais letras mantêm a escrita original. Não há correção de vocabulário nem inclusão de palavras. Reticências, travessões e pausas têm regras para evitar uma leitura entrecortada.

Em V2, pausas são construídas exclusivamente pelo backend com `<break time="...s" />`, recurso documentado para esse modelo; a IA só retorna índices e durações da lista 150/250/350/500 ms. Textos com menos de 18 tokens não recebem pausas explícitas. O orçamento permite no máximo uma pausa por 18 tokens, até oito, com distância mínima de oito tokens, sem pausas no início/final, sem combinação com reticências/travessão ou excesso de silêncio total. Esses limites são escolhas conservadoras da aplicação, não limites oficiais da ElevenLabs. Em V4, um prompt separado solicita pontuação e controles discretos de interpretação. O JSON contém `text` e `delivery`: a mensagem pontuada pode incluir somente `[short pause]`, e a direção é `calm_conversational` ou `neutral`. O servidor converte a proposta em inserções validadas, sem usar o texto gerado como substituição; o backend monta a instrução fixa `[Calm, conversational delivery, relaxed pace]` somente quando escolhida. Não aceita tags livres, risadas, suspiros, mudanças de sotaque ou palavras novas. O campo de pausas SSML continua obrigatoriamente vazio. Pausas curtas em V4 só podem coincidir com pontuação adequada, após pelo menos quatro tokens e com quatro tokens restantes, espaçadas em pelo menos oito tokens: no máximo uma por 12 tokens, até quatro. Textos com comandos entre colchetes ou marcação não recebem novas instruções automáticas. Os limites são conservadores da aplicação e não cotas a preencher. O comprimento final inclui os controles e continua limitado a 2.000 caracteres; um plano inválido ou grande demais é descartado sem nova chamada à IA.

Somente com a opção marcada, V2 usa `voice_settings` com `stability=0.45`, `similarity_boost=0.75`, `style=0`, `use_speaker_boost=true` e `speed=1`. V4 usa `settings` com `stability=0.45` e `similarity=0.75`, sem os campos incompatíveis de velocidade, estilo ou speaker boost. São pontos de partida de engenharia, não configurações universalmente ideais. Desmarcada, a opção não chama o OpenRouter e não acrescenta esses perfis; o texto original segue para a versão escolhida. As configurações salvas da voz não são modificadas. O levantamento e as limitações estão em [docs/naturalidade.md](docs/naturalidade.md).

A recuperação do histórico usa o modelo salvo na tarefa. Em V4 também valida `dialogue`, exigindo uma única fala com exatamente a voz e o texto da geração antes de baixar o arquivo; não recupera uma conversa de várias falas por aproximação. A autenticação e o isolamento entre acessos continuam sendo aplicados antes das consultas e downloads.

Contratos oficiais: [Create dialogue](https://elevenlabs.io/docs/api-reference/text-to-dialogue/convert), [histórico](https://elevenlabs.io/docs/api-reference/history/list) e [boas práticas por modelo](https://elevenlabs.io/docs/overview/capabilities/text-to-speech/best-practices). A disponibilidade efetiva do V4 e da voz depende da conta e das permissões do provedor. Os testes usam respostas simuladas, sem gerar áudio pago na conta real.

Para conferir o envio no Railway, cada tentativa de síntese registra `speech_generation_submitting` com identificador da tarefa, versão, identificador do modelo e opção de ajuste de texto. `speech_generation_received` confirma que a transferência da resposta de áudio terminou. Esses registros não incluem texto, senha ou chave. Não comprovam faturamento ou processamento interno do provedor; o consumo efetivo deve ser conferido no histórico da conta.

Respostas inválidas, truncadas ou fora das regras são descartadas e o texto original é utilizado. Falhas de conexão, autenticação, créditos ou limite do OpenRouter encerram a tarefa com erro antes de chamar a geração de áudio. A escolha é copiada para cada tarefa no momento do envio. O banco registra o texto original, o texto processado, o modelo e o resultado da validação para auditoria; esses dados técnicos não são exibidos na interface. A pontuação pode influenciar pausas e entonação; não garante uma reprodução idêntica da interpretação da pessoa.

Integração baseada no [endpoint oficial de chat completions](https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request), na documentação de [saídas estruturadas](https://openrouter.ai/docs/guides/features/structured-outputs) e no [modelo GPT-4.1](https://openrouter.ai/openai/gpt-4.1).

## Validação

```sh
npm run build
npm test
npm run test:ui
```

Os testes de integração usam PostgreSQL via PGlite, FFmpeg real e respostas simuladas da ElevenLabs, sem consumir créditos. Cobrem autenticação, CSRF, idempotência, upload, conversão, persistência, geração, download, exclusão, verificação e recuperação de falhas. PGlite não implementa advisory locks: o adaptador de testes substitui somente essas chamadas; os locks de produção precisam ser verificados com PostgreSQL nativo no ambiente de implantação.

O teste de navegador usa Chrome/Chromium instalado, abre desktop e celular, envia uma amostra, gera um áudio e exercita a gravação com um microfone sintético. Capturas temporárias ficam em `test-results`. Instale um navegador do Playwright com `npx playwright install chromium` se necessário, ou defina `CHROME_PATH`.

Uma validação real com a sua chave, plano ElevenLabs, PostgreSQL nativo, imagem Docker e volume Railway continua necessária antes de disponibilizar o serviço para uso definitivo. Nenhuma chamada real ou implantação é feita pelos testes automáticos padrão.

### Teste opcional com OpenRouter real

`npm run test:ai:live` executa quatro solicitações reais de ajuste de texto em V4, usando o mesmo serviço e prompt do aplicativo. Consome créditos de texto no OpenRouter e nunca chama ElevenLabs. Usa `OPENROUTER_API_KEY` do ambiente ou do `.env` local, e `OPENROUTER_MODEL` quando definido (padrão `openai/gpt-4.1`). Não altera dados da aplicação.

Para informar a chave temporariamente sem exibi-la ou salvá-la em arquivo, execute no PowerShell, na pasta do projeto:

```powershell
$senhaTemporaria = Read-Host 'Chave OpenRouter' -AsSecureString
$chaveAnterior = $env:OPENROUTER_API_KEY
try {
  $env:OPENROUTER_API_KEY = [System.Net.NetworkCredential]::new('', $senhaTemporaria).Password
  npm run test:ai:live
} finally {
  if ($null -eq $chaveAnterior) { Remove-Item Env:OPENROUTER_API_KEY -ErrorAction SilentlyContinue }
  else { $env:OPENROUTER_API_KEY = $chaveAnterior }
  Remove-Variable senhaTemporaria, chaveAnterior
}
```

O relatório `test-results/openrouter-live.json` registra o texto original, o texto processado, o modelo informado pelo provedor, custo quando informado, preservação de palavras, direção de fala e quantidade de chamadas. O exemplo do Fernando também exige uma pausa curta. A chave não é incluída no relatório. Uma resposta rejeitada, ausência dos controles esperados ou divergência no modelo informado resulta em falha; erros de serviço ou rede interrompem a sequência sem repetir a solicitação. Isso valida o preparo real do texto, não a qualidade sonora do clone nem o processamento interno do provedor.

## Foto falante

Menu separado para animar uma foto com uma voz clonada: texto, gravação no microfone ou arquivo de áudio. Limite de fala: 30 segundos. Usa as chaves existentes ElevenLabs e Replicate, sem variável nova. Veja modelos, cobranças, validação, recuperação e testes em [TALKING-PHOTO.md](TALKING-PHOTO.md).
