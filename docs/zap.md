# Zap

O menu Zap recebe mensagens de texto e áudio e permite responder em voz ou texto pelo WhatsApp usando a sessão Baileys do usuário autenticado. O fluxo de clonagem e a tela Gerar Áudio mantêm suas configurações anteriores.

## Uso

1. No Zap, clique em Conectar WhatsApp, informe seu número com DDI e DDD e gere o código.
2. No celular, abra Aparelhos conectados e escolha a conexão com número de telefone. Digite o código mostrado no painel.
3. Clique em Trocar voz, ouça uma amostra e salve a voz padrão.
4. Em Nova conversa, preencha nome, número com DDI e DDD e mensagem. Enviar adiciona a mensagem à fila persistente. O histórico informa geração, envio e falhas.
5. Clique em um contato para abrir a conversa. As mensagens recebidas ficam à esquerda e os envios à direita. Os áudios têm reprodução, progresso e velocidade. No celular, a conversa ocupa a tela inteira, com cabeçalho e campo de mensagem fixos.
6. Marque **Enviar como texto** para enviar a mensagem escrita, sem síntese de voz nem ajuste por IA. O padrão ao abrir uma conversa continua sendo áudio. A escolha não altera a voz salva em Trocar voz.
7. A voz padrão vale para os próximos envios; mensagens já na fila conservam a voz escolhida ao serem criadas.


O ícone de lixeira à direita de cada contato permite excluir o contato e seu histórico local, após confirmação. Apenas os dados desse contato do usuário autenticado são removidos; a voz padrão e a conexão do WhatsApp são preservadas. Envios pendentes são cancelados pela exclusão. Se houver um envio sendo processado, aguarde terminar antes de excluir. Uma nova mensagem recebida pode criar o contato novamente.

## Configuração

As variáveis existentes ELEVENLABS_API_KEY, OPENROUTER_API_KEY, DATABASE_URL e DATA_DIR são utilizadas. A chave OpenRouter é obrigatória para gerar áudios no Zap; respostas em texto não a utilizam. Tanto mensagens em áudio quanto demonstrações usam o fluxo V4 existente com ajuste de texto habilitado. Demonstrações são geradas sob demanda com texto fixo e reutilizadas por usuário e voz, consumindo créditos na primeira geração.

As demonstrações prontas aparecem diretamente com o reprodutor ao abrir Trocar voz, sem reprodução automática de todas as vozes. Ouvir uma demonstração salva não chama OpenRouter nem síntese ElevenLabs. A migração 8 acrescenta uma cópia dos pequenos áudios de demonstração no próprio PostgreSQL, além do arquivo no volume, mantendo o isolamento por usuário. As novas amostras são marcadas prontas somente depois de salvar essa cópia. Nas antigas, o arquivo original é copiado para o banco na primeira reprodução, sem mudar o identificador nem gerar áudio. Se o arquivo antigo já estiver ausente e ainda não houver cópia no banco, a interface informa o problema e a rota retorna 404, sem regeneração automática; a recuperação depende do arquivo original ou de backup. Erros de permissão retornam 503. A consulta do catálogo continua usando a API para conferir as vozes disponíveis. A migração 7 preserva as amostras anteriores e registra a tentativa antes de gerar uma nova, impedindo repetições automáticas após falhas ou reinícios. Tentativas incertas também não são repetidas automaticamente.

A migração 10 cria a biblioteca comum de demonstrações das vozes prontas (`premade`). O servidor prepara as vozes que ainda não têm demonstração uma única vez, em segundo plano, com o mesmo texto fixo, V4 e IA; essa primeira preparação consome créditos. Demonstrações anteriores dessas vozes são reaproveitadas, inclusive quando pertenciam ao cadastro de outro usuário, pois contêm somente o texto fixo da aplicação em uma voz pública. Novos usuários recebem os mesmos áudios prontos sem gerar novas cópias. Os reprodutores aparecem desde a abertura e usam pré-carregamento automático, sem botão de gerar amostra e sem reprodução simultânea automática. A primeira preparação do sistema ainda depende do tempo da API e da transferência dos arquivos. Uma demonstração perdida ou de resultado incerto não é gerada novamente automaticamente. As vozes clonadas privadas têm preparação individual e continuam restritas ao proprietário. A exclusão de um usuário apaga suas demonstrações privadas, mas preserva as demonstrações públicas comuns do sistema.

O endereço antigo `/api/zap/previews/:id/audio` também aceita identificadores da biblioteca pública, para compatibilidade com abas abertas antes da atualização. Um identificador antigo pertencente ao próprio usuário pode usar a cópia pública da mesma demonstração quando o arquivo individual estiver ausente. Isso nunca permite consultar a demonstração privada de outro usuário nem solicita nova síntese. Ao receber 401 ou 403 nas consultas do estúdio, a interface limpa os dados exibidos, interrompe as consultas e pede novo login; não direciona ao admin. Falhas temporárias nas consultas gerais são repetidas com intervalo crescente, até um minuto.

Em 27/11/2026 foi autorizada uma única regeneração das demonstrações indisponíveis de Lily e Adam. A migração 11 registra essa autorização no banco: somente as vozes prontas com esses nomes, sem ambiguidade no catálogo, podem sair do estado incerto para a fila uma vez. Uma cópia existente é preferida à geração; amostras prontas e demais vozes permanecem intactas. O processamento continua com texto fixo, V4 e IA, e consome créditos quando uma nova síntese é necessária. A autorização não é repetida após falha, reinício, nova publicação ou criação de usuários. Os áudios concluídos ficam na biblioteca pública para todos os usuários.

O catálogo inclui as vozes clonadas atribuídas ao usuário e vozes prontas da ElevenLabs. Clonagens privadas externas sem vínculo de proprietário não são importadas automaticamente, pois a chave do provedor é compartilhada. A consulta do clonador continua usando o filtro anterior.

A migração 6 cria somente tabelas e índices novos. Credenciais e chaves de sessão Baileys ficam no PostgreSQL, separadas pelo identificador do usuário. Áudios ficam em DATA_DIR/zap e são servidos por rotas autenticadas com verificação do proprietário. Preserve o banco e o volume persistente. Mantenha uma única réplica, conforme a implantação atual.

Mensagens têm chave de idempotência por usuário. Um envio de resultado incerto não é repetido automaticamente: confira a conversa no WhatsApp antes de reenviar. O estado Enviado indica que o WhatsApp aceitou a mensagem. Confirmações de entrega e leitura são exibidas quando recebidas do WhatsApp.

A migração 12 preserva os envios existentes e adiciona direção, tipo, cópia durável dos áudios e identificação de mensagens do WhatsApp. Textos e áudios recebidos entram pelo Baileys, incluindo lotes recebidos após períodos offline e o histórico recente que o WhatsApp disponibilizar à conexão. Não há garantia de importação de todo o histórico anterior. Grupos, status e mídias de visualização única não são importados por este atendimento. Imagens, vídeos, documentos e chamadas ficam fora deste fluxo.

O histórico carrega as últimas 100 mensagens em ordem cronológica e permite buscar as anteriores. A conversa aberta consulta novas mensagens a cada 2,5 segundos; a lista de contatos é atualizada a cada 5 segundos. Novos remetentes criam contatos automaticamente. Identidades de telefone e LID são conciliadas sem expor o LID como número de telefone. A sessão de cada usuário é restaurada no início do serviço para receber mensagens mesmo sem uma aba aberta.

Áudios de conversa têm limite de 20 MB e são copiados para PostgreSQL. Reprodução e nova tentativa de download de mídia recebida não geram síntese. IDs de envio são definidos antes do transporte para que o eco do WhatsApp não duplique mensagens. As consultas de contatos, páginas, mídias e confirmações continuam restritas ao proprietário. A exclusão do usuário remove também as mensagens e áudios recebidos.


A migração 13 mantém redirecionamentos privados dos contatos conciliados entre número e LID. Conversas abertas e envios em processamento continuam funcionando após essa conciliação; o nome do contato já identificado é preservado. Os redirecionamentos são apagados junto com os contatos. Links de mídia expirados (404/410, inclusive erros no formato Boom usado pela biblioteca) solicitam uma única renovação ao WhatsApp, sem síntese de voz. Erros de servidor não iniciam renovações repetidas.

Áudios recebidos ainda não preparados não iniciam transferências só por abrir o histórico. O diagnóstico de um erro apenas consulta o estado salvo; uma nova transferência exige reprodução ou nova tentativa explícita. A atualização da conversa busca páginas intermediárias quando mais de 100 mensagens chegam entre consultas, evitando lacunas em abas que ficaram em segundo plano.


Os novos envios em áudio incluem duração e 64 amostras reais da forma de onda para a apresentação como mensagem de voz no WhatsApp. Esses metadados são calculados por FFmpeg a partir do OGG/Opus já concluído, sem modificar seus bytes e sem solicitar nova síntese. Isso evita depender do decodificador opcional audio-decode do Baileys. Se a análise visual falhar, o envio mantém o comportamento anterior e registra um aviso, sem repetir a geração. Mensagens já entregues não são alteradas; cores e estados de reprodução são definidos pelo aplicativo WhatsApp.


A migração 14 adiciona a visualização local por mensagem e uma sequência de recebimento. Cada contato mostra um contador verde de mensagens recebidas ainda não visualizadas, sem incluir os próprios envios nem duplicações. A lista coloca a conversa com atividade mais recente no topo pela ordem de chegada, sem depender do relógio do outro aparelho. A interface atualiza a lista automaticamente.

Abrir a conversa na aba visível e chegar ao fim do histórico marca como visualizadas somente as mensagens cobertas pela consulta exibida. Novas mensagens recebidas depois dessa consulta permanecem pendentes, mesmo que tenham um horário antigo no WhatsApp. Uma aba em segundo plano ou a leitura de mensagens antigas sem chegar ao fim não zera novas pendências. Os contadores ficam no banco, separados por usuário, e são preservados ao sair e entrar. O histórico anterior à migração é inicializado como visualizado uma única vez; mensagens recebidas depois seguem o novo controle.

## Validação

Execute npm run build, npm test e npm run test:ui. Os testes de Zap usam conexões simuladas, sem parear números reais nem consumir créditos. A validação operacional requer parear um WhatsApp e enviar um áudio para um contato de teste no ambiente publicado.
