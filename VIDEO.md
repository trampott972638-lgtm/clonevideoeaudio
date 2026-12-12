# Criar vídeo — Kling Motion Control

O vídeo original fornece movimento e expressões; a imagem normal ou editada fornece aparência, roupa e cenário. O modelo recria o vídeo: não é uma simples colagem de rosto e não garante fidelidade perfeita, especialmente com animais, oclusões, perfis e movimentos rápidos. A imagem deve ter enquadramento semelhante ao vídeo. A edição da imagem é feita antes do envio. O painel recebe o vídeo, a imagem principal e, opcionalmente, referências faciais separadas.

## Fotos extras opcionais pela Replicate

Toda geração de vídeo usa a mesma conta, chave e saldo da Replicate. Sem ativar fotos extras, o pedido usa o modelo de movimento configurado em `KLING_MODEL` e `KLING_MODE`, como antes. As fotos extras são uma opção independente que seleciona Kling 4.0 para editar o vídeo original.

Configuração no Railway ou no ambiente do servidor:

```env
REPLICATE_API_TOKEN=sua_chave_da_replicate
KLING_MODEL=kwaivgi/kling-v3-motion-control
KLING_MODE=std
KLING_REFERENCE_MODEL=kwaivgi/kling-v4.0
```

A variável nova pode ficar ausente ou vazia: nesse caso, o bloco de fotos extras permanece indisponível e o caminho normal continua funcionando. Configurá-la não ativa o modelo caro automaticamente; o usuário precisa clicar em **Ativar referências**, no topo de Criar vídeo, e enviar as fotos extras. Os campos ficam ocultos quando desativados. Ao ativar, a tela informa o custo maior do Kling 4.0; a cobrança considera vídeo de entrada e saída. O modelo, o modo e o prompt são salvos no pedido: alterações posteriores das variáveis não mudam uma geração já enviada.

O bloco recebe frontal séria, frontal sorrindo, lado esquerdo e lado direito. Ao usá-lo, a frontal séria e pelo menos uma adicional são necessárias; o máximo é quatro fotos, JPG/PNG até 10 MB cada. A imagem principal do personagem no cenário permanece separada. O modelo 4.0 recebe `base_video` e `reference_images` em ordem fixa: imagem principal primeiro, seguida das fotos faciais. Não se envia `duration`, pois o modo de edição mantém a duração do vídeo-base. `std` corresponde a 720p e `pro` a 1080p, enviados em `resolution`.

A integração conserva o limite local de 100 MB. Com fotos extras, o vídeo precisa ter 3–30 segundos, lados de 700–4553 px e proporção entre 2:5 e 5:2; os limites são validados por FFprobe antes da geração. Sem fotos extras, continuam os limites anteriores do Motion Control, inclusive vídeos menores. Um vídeo incompatível com o 4.0 é recusado antes do envio pago; nunca é convertido automaticamente para outro modelo ou serviço.

O prompt interno em `server/video-reference.ts` separa funções: o vídeo-base define movimentos, câmera, cronologia e cenário; a imagem preparada fornece o alvo visual; as fotos extras fornecem identidade facial. Solicita preservar os traços, expressão, oclusões, luz e textura, com a menor edição necessária. A fidelidade visual ainda depende do modelo e deve ser avaliada em uma geração real.

O worker usa somente uploads, previsões, consultas e downloads da Replicate. A mesma chave de pedido, inclusive as fotos e suas posições, não cria nova cobrança em um reenvio. Falhas depois da criação retomam a previsão existente. Uma resposta de envio incerta nunca é reenviada automaticamente. O áudio original é restaurado localmente para edições 4.0 com duração compatível; a troca de voz opcional continua usando a mesma conversão existente. A montagem copia os pacotes de vídeo e não altera os frames. Resultados menores continuam disponíveis com aviso, conforme a política de entrega abaixo.

A migração 26 remove os campos específicos da integração anterior. Vídeos já salvos e as chaves de idempotência são preservados. Pedidos pendentes daquele serviço são marcados para conferência, sem reinterpretar seus IDs como previsões da Replicate e sem disparar nova geração. Os arquivos de entrada de pedidos encerrados são limpos pelo worker; a exclusão de vídeos e de contas usa somente os arquivos locais. Não existe mais rota pública assinada de entrada nem adaptador para uma segunda API de vídeo.

Testes: `npm test`, `npm run test:video:faces:ui` e `npm run test:video:ui`. Os serviços pagos são simulados. Os testes verificam ambos os modelos, payloads, validação, custos opcionais visíveis, autorização, idempotência, reinícios, áudio, download/exclusão e transição do banco.

Documentação: https://replicate.com/kwaivgi/kling-v4.0/readme · https://replicate.com/kwaivgi/kling-v3-motion-control

## Preparar ambiente

Menu independente, acima de Criar vídeo. Recebe uma foto de rosto nítido e um print do vídeo original com uma pessoa em destaque. Gera uma imagem PNG para baixar e enviar manualmente na criação de vídeo. Não altera o processamento Kling, as configurações de voz ou a seleção do modelo de texto.

Usa a variável existente `OPENROUTER_API_KEY`, com saldo e acesso ao modelo `openai/gpt-image-2.6-sunburst`. O modelo de imagem é fixado separadamente de `OPENROUTER_MODEL`. Não é necessária uma chave direta da OpenAI. Reinicie o servidor após configurar a chave; a migração aditiva 22 cria a fila própria de imagens.

O botão **Ativar referências** no topo revela um seletor múltiplo de até 10 fotos extras da mesma pessoa. É possível adicionar em etapas e remover fotos individualmente; desativar limpa todas as referências e volta ao formulário original com dois campos. O limite é validado na interface e no servidor, sem alterar os limites do Criar vídeo. Os avisos permanentes de formato, tamanho e quantidade foram removidos dos campos; arquivos incompatíveis recebem uma mensagem somente ao serem selecionados ou enviados. A migração aditiva 27 salva as referências em `environment_jobs.reference_paths`, com lista vazia nos pedidos existentes.

A integração usa `POST https://openrouter.ai/api/v1/images`, de duas a doze `input_references` identificadas no prompt (cenário primeiro, identidade principal depois, seguido das fotos extras em ordem), `quality=high`, uma imagem por chamada e retorno base64 PNG. O tamanho acompanha a proporção do print, com lado maior de 2048 px e arredondamento para múltiplos de 16. A validação final exige uma imagem compatível com Criar vídeo.

O prompt fica exclusivamente no servidor em `server/environment-image.ts`. Define explicitamente a identidade facial a preservar, a região mínima de edição, os elementos fixos do cenário e a integração de luz, textura, foco e oclusões. Mantém corpo, roupa, pose, expressão e cabelo do cenário; não transfere o fundo da foto do rosto. Quando há fotos extras, o prompt define uma hierarquia: cenário para pose/expressão/luz, retrato principal para identidade e vistas adicionais para resolver anatomia e perfis. Trata sorriso como evidência da mesma anatomia, sem copiar a expressão; orienta ignorar detalhes conflitantes de fotos ruins ou de outra identidade, considerar distorção e selfies espelhadas, evitar votação por fotos repetidas e preservar assimetria e textura natural. Não importa fundo, roupa ou iluminação dos retratos e inclui uma conferência final das proporções e da integração local. Sem extras, mantém o prompt e o envio originais. A edição generativa não garante identidade perfeita nem preservação de todos os pixels: confira o resultado antes de gerar o vídeo.

Os resultados ficam no volume persistente e reaparecem ao voltar ao menu. Listagem, imagem e download exigem a conta proprietária; uploads usam autenticação e CSRF existentes. A fila limita um pedido ativo por usuário e dez no total. A mesma chave de solicitação não gera outro pedido. Não há repetição automática de chamadas pagas. Uma resposta incerta ou um reinício durante a chamada exige conferir o histórico da OpenRouter; checkpoints locais válidos são recuperados. Fotos de entrada são removidas ao finalizar; a exclusão administrativa da conta remove os arquivos desse fluxo e aguarda gerações ativas.

Validação: `npm run build`, `npm test` e `npm run test:environment:ui`. Os testes simulam o provedor pago; verificar semelhança facial e qualidade visual exige uma edição real com saldo.

Referências consultadas: https://openrouter.ai/openai/gpt-image-2.6-sunburst · https://openrouter.ai/docs/guides/overview/multimodal/image-generation · https://developers.openai.com/api/docs/guides/image-prompting

## Diagnóstico de falhas de vídeo

Falhas finais exibem o motivo retornado em `prediction.error`, com modelo, modo, duração original e ID da previsão. Respostas HTTP recusadas incluem código HTTP, etapa (upload, início ou consulta) e campos de erro conhecidos, inclusive validação estruturada. Os detalhes têm tamanho limitado e removem credenciais conhecidas, tokens, URLs de arquivos e caminhos locais; logs, cabeçalhos e entradas completas do provedor não são exibidos. Quando não existe motivo, a tela informa essa ausência sem atribuir a falha a saldo ou chave.

O botão **Atualizar motivo do erro** consulta o ID original de um pedido encerrado. Usa `POST /api/videos/:id/diagnostic` com autenticação, proprietário e CSRF, e apenas `GET /v1/predictions/:id` na Replicate. Não envia arquivos, cria geração ou muda o status. Isso permite recuperar detalhes de pedidos antigos com mensagem genérica enquanto a Replicate mantiver o diagnóstico. Erros da chave do provedor nessa consulta não encerram a sessão do usuário no site. Não há novas variáveis nem migração de banco para esse diagnóstico.

## Ativação

Na configuração secreta do servidor (Railway Variables ou `.env` local):

```env
REPLICATE_API_TOKEN=seu_token
KLING_MODEL=kwaivgi/kling-v3-motion-control
KLING_MODE=pro
KLING_ORIENTATION=video
MAX_VIDEO_JOBS=10
```

Crie o token em https://replicate.com/account/api-tokens e adicione saldo em https://replicate.com/account/billing. Não envie o token pelo chat, não o coloque no frontend e não o publique no repositório. Sem token, apenas a criação de vídeos fica indisponível. Nenhuma chamada paga é feita ao iniciar o servidor.

Modelos suportados: `kwaivgi/kling-v3-motion-control` e `kwaivgi/kling-v2.6-motion-control`. Modos: `pro` (1080p) ou `std` (720p). Reinicie o servidor após alterar variáveis. Cada solicitação salva modelo, modo, orientação e instrução: trabalhos já enviados continuam usando a configuração original.

`KLING_ORIENTATION=video` acompanha a orientação do vídeo e aceita 3–30 segundos; `image` acompanha a imagem e aceita 3–10 segundos. Vídeo MP4/MOV até 100 MB, lado menor de pelo menos 340 px e maior até 3850 px. Imagem JPG/PNG até 10 MB, lados entre 340 e 3850 px e proporção entre 1:2,5 e 2,5:1. O áudio original é solicitado com `keep_original_sound=true`; isso não assegura sincronia labial perfeita. `KLING_PROMPT` permite personalizar a instrução interna sem adicionar controles à tela.

## Operação

### Entrega do resultado e duração

O worker mede a duração da faixa de imagem e compara com a duração original salva no pedido. Diferenças acima de 120 ms geram um aviso com as duas durações em Criar vídeo e na biblioteca. A duração do áudio ou do contêiner não mascara uma faixa de vídeo menor.

Se, por exemplo, o original tiver 16 s e o Kling devolver 13 s, o vídeo recebido é salvo, concluído e disponibilizado para assistir, baixar e apagar, acompanhado do aviso. Não há nova geração automática. O sistema não estica, repete nem inventa os frames ausentes. A troca de voz é pulada quando a duração difere: não se presume qual trecho foi extraído pelo modelo, portanto o áudio recebido do Kling é mantido. Falhas locais ao aplicar uma voz também entregam o vídeo recebido com aviso, em vez de descartar a geração paga.

Isso detecta geração truncada, mas não recupera movimentos que o modelo deixou de gerar. O Kling Motion Control pode extrair somente parte das ações mesmo em vídeos dentro do limite. Continuam valendo os limites do provedor: 3–30 s em orientação vídeo e 3–10 s em orientação imagem. Não há suporte a duração arbitrária nem divisão automática em várias gerações nesta integração. Referência: https://kling.ai/quickstart/motion-control-user-guide

Na inicialização, pedidos recusados pela política anterior de duração são retomados somente para baixar o resultado já gerado, se a URL persistida ainda funcionar. Não há reenvio ao Kling nem reconversão de voz. Outras falhas e vídeos apagados não são reabertos. A migração aditiva 24 salva o aviso e a duração de saída separadamente da original.

Regressão: `tests/video-duration.test.ts` usa entrada real de 16 s, saída de 13 s, vídeo de 13 s com áudio de 16 s e montagem com voz. Confere a entrega com aviso, a recuperação do resultado antigo sem os uploads originais, a preservação dos frames e a ausência de nova chamada paga.

### Vídeos salvos

O menu **Vídeos** mostra automaticamente os trabalhos concluídos da conta, incluindo os vídeos criados antes da atualização. Reutiliza os arquivos já salvos em `DATA_DIR/outputs`, sem nova geração ou cópia. Reprodução e download usam o mesmo componente da tela Criar vídeo. A lista atualiza a cada cinco segundos quando aberta e permite carregar todos os vídeos antigos em páginas de 12, sem o limite de 20 da lista de tarefas recentes. O catálogo e os arquivos continuam isolados por usuário e funcionam mesmo sem saldo ou chave de geração configurada.

### Apagar vídeos prontos

Os vídeos prontos oferecem **Apagar vídeo**, com confirmação, tanto na biblioteca quanto no resultado da criação. A exclusão remove os arquivos locais e oculta o item das listas e dos endereços de reprodução/download. Somente a conta proprietária pode apagar um vídeo concluído; pedidos em andamento são preservados. A migração aditiva 23 mantém uma marca de exclusão e a chave original do pedido para impedir que repetir um upload antigo gere outra cobrança. Falhas na remoção física podem ser repetidas sem perder as referências dos arquivos. A paginação continua funcionando quando seu vídeo de referência é apagado.

### Troca opcional de voz

O botão **Ativar troca de voz / Desativar troca de voz** começa desligado. **Trocar voz** utiliza o mesmo componente roxo, catálogo, abas e demonstrações salvas do Zap. A seleção e o botão são salvos por usuário, separadamente da preferência do Zap; a primeira abertura pode aproveitar a voz já selecionada no Zap.

Quando ativado e o vídeo tem áudio, a extração em FLAC mono/48 kHz segue a preparação das gravações do Zap. Não há recompressão Opus antes da IA. O worker chama o mesmo `ElevenLabs.convertVoice` (`eleven_multilingual_sts_v2`, velocidade 1), sem transcrição, ajuste de texto ou TTS. Mantém as pausas do áudio de entrada, sem `atempo`, mudança de tom ou filtros de volume. A voz convertida é persistida antes do envio ao Kling e depois substitui a faixa de áudio inteira no MP4 final; os pacotes de vídeo são copiados sem recodificação. Pequenas sobras de codificação são limitadas à duração do vídeo com silêncio no final, sem esticar fala. Divergências grandes de duração interrompem a finalização para evitar cortes e dessincronia.

Quando desativado, o fluxo anterior permanece e nenhuma chamada de conversão é feita. Vídeos sem faixa de áudio seguem sem conversão mesmo com a opção ligada. Quando ligado, há consumo adicional de créditos na ElevenLabs, usando a chave já configurada; nenhuma variável nova é necessária. Música e ruídos misturados à voz continuam sujeitos ao comportamento do mesmo conversor do Zap; não há separação nova de voz e fundo.

A migração aditiva 21 acrescenta preferências e checkpoints de conversão. Modelo, voz e opção são fotografados no envio: mudar a seleção depois não altera trabalhos em andamento. Falhas posteriores de upload, consulta ou montagem reutilizam o áudio já pago. Uma resposta incerta da conversão nunca é reenviada automaticamente; após reinício, somente o MP3 validado e confirmado no disco é reutilizado.

Os testes de ritmo usam faixas sintéticas com trechos sonoros e silêncios conhecidos, conversão simulada para outra frequência e extração do áudio final, comparando duração, posições das pausas e integridade dos frames de vídeo. Isso verifica o encadeamento e a montagem; a fidelidade perceptiva da ElevenLabs/Kling exige uma geração real com credenciais e saldo.

### Clareza da conversão

A preparação compartilhada em `server/voice-input.ts` envia FLAC com tipo e nome corretos, preservando as amostras PCM mono de 16 bits/48 kHz sem uma nova geração Opus de 64 kbps. WAV e trabalhos Opus já enfileirados continuam aceitos. A entrega no WhatsApp permanece em OGG/Opus; o vídeo continua em MP4/AAC. O menu Gerar áudio não foi alterado.

Os eventos `voice_conversion_submitting` e `voice_conversion_received` incluem identificador local, formato, tamanho, hash da entrada e identificador da resposta da ElevenLabs quando disponível. Não contêm gravação, transcrição ou credenciais. Não há repetição automática de pedidos pagos. Essa correção remove uma degradação evitável na entrada; não comprova que uma troca de palavra específica veio do codec. Para investigar erros semânticos da IA, compare um original com sua conversão e correlacione o identificador da chamada.

- Migração aditiva 20 e fila própria `video_jobs`; fila de áudio permanece independente.
- Sessão, CSRF e isolamento por proprietário em listagem, envio, reprodução e download. Um trabalho ativo por usuário, até `MAX_VIDEO_JOBS` no total.
- Upload em disco, validação real com FFprobe, envio autenticado à Files API e criação assíncrona. Nenhum arquivo de entrada precisa ficar público no seu site.
- Idempotência por usuário e impressão digital dos dois arquivos. Falhas de consulta/download retomam a mesma previsão; o servidor não recria automaticamente uma geração paga.
- Um worker por banco, protegido por advisory lock. Reinícios retomam previsões com ID conhecido. Se o envio pago foi interrompido antes da confirmação, o estado fica incerto e orienta conferir o histórico na Replicate.
- Resultado baixado para `DATA_DIR/outputs`, validado e servido pela própria aplicação, com suporte a Range e download. O volume persistente existente deve continuar montado. Não depende da validade do link remoto depois de salvo.
- Arquivos de entrada são removidos ao finalizar; os vídeos finais ficam no volume. A exclusão administrativa da conta aguarda trabalhos remotos ativos e remove também seus arquivos de vídeo.
- A Replicate guarda uploads/resultados conforme sua política própria. Custos são cobrados por geração; um resultado visualmente insatisfatório pode ainda ser cobrado. Resultados locais não são apagados automaticamente por idade.

## Verificação

```sh
npm run build
npm test
npm run test:video:ui
```

Os testes usam mídia real, FFmpeg/FFprobe, PostgreSQL em PGlite, HTTP e navegador real, com o provedor de IA simulado. Não comprovam qualidade visual do Kling nem uma chamada autenticada com saldo. Para validar a conta e o realismo, configure o token e gere um trecho curto no painel; isso consome créditos.

Documentação: https://replicate.com/kwaivgi/kling-v3-motion-control · https://replicate.com/kwaivgi/kling-v2.6-motion-control · https://replicate.com/docs/reference/http · https://kling.ai/quickstart/motion-control-user-guide
