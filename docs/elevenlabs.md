# Levantamento técnico · ElevenLabs

Consulta à documentação oficial: 22/11/2026. Este arquivo registra as decisões de integração, sem executar comandos sugeridos por páginas externas nem criar contas/chaves automaticamente.

| Operação | Contrato usado | Referência oficial |
| --- | --- | --- |
| Autenticação | Header `xi-api-key`; chave nunca enviada ao navegador | https://elevenlabs.io/docs/api-reference/authentication |
| Clonar IVC | `POST /v1/voices/add`; multipart `name`, `files` repetidos, `description`; retorna `voice_id`, `requires_verification` | https://elevenlabs.io/docs/api-reference/voices/ivc/create |
| Gerar fala | `POST /v1/text-to-speech/{voice_id}`; JSON `text`, `model_id`; retorna áudio binário | https://elevenlabs.io/docs/api-reference/text-to-speech/convert |
| Listar vozes | `GET /v2/voices`; `page_size` até 100, `next_page_token`, `has_more`; consulta privada com `voice_type=personal` | https://elevenlabs.io/docs/api-reference/voices/search |
| Excluir voz | `DELETE /v1/voices/{voice_id}` | https://elevenlabs.io/docs/api-reference/voices/delete |
| Recuperar referência antiga | `GET /v1/voices/{voice_id}/samples/{sample_id}/audio`; identificadores retornados na listagem de vozes | https://elevenlabs.io/docs/api-reference/voices/samples/get |
| Modelo | `eleven_multilingual_v2`: português, 10.000 caracteres, indicado para consistência em narrações | https://elevenlabs.io/docs/overview/models |
| Recomendações de IVC | Aproximadamente 1–2 minutos de fala limpa; acima de 2–3 minutos pode não melhorar e pode prejudicar | https://elevenlabs.io/docs/eleven-creative/voices/voice-cloning/instant-voice-cloning |
| Plano | IVC a partir do Starter, conforme documentação consultada | https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-is-my-voices |

## Escolhas e limites

O clonador oferece **Enviar áudio**, **Enviar vídeo** e **Gravar agora**. Na opção de vídeo, aceita seleção e arraste de MP4, MOV, WebM, MKV, M4V e 3GP. A reprodução da prévia depende dos codecs suportados pelo navegador; a validação definitiva ocorre no servidor. FFprobe verifica a existência de áudio, e FFmpeg extrai a primeira faixa de áudio para o mesmo MP3 mono de 44,1 kHz usado nas demais amostras. Somente esse áudio é enviado à ElevenLabs e mantido como referência; o vídeo temporário é removido após o processamento. Vídeos sem faixa de áudio ou arquivos inválidos falham antes de chamar o provedor.

Áudios, vídeos e gravações podem compor uma única clonagem, respeitando conjuntamente os limites existentes de arquivos, bytes e duração. O limite de upload por arquivo considera o vídeo completo, antes da extração (padrão de 20 MB, total de 50 MB e até 10 minutos de amostras). Não há recorte automático, separação de pessoas nem remoção automática de música. Esta opção usa o FFmpeg já presente no servidor e a integração ElevenLabs atual, sem nova API.

Verificação desta opção: os testes de integração exercitam MP4, MOV e WebM junto de uma amostra WAV, comprovando uma única requisição de clonagem com MP3s sem vídeo, referências reproduzíveis e limpeza dos uploads. Também verificam recusa de vídeo sem faixa de áudio e acima do limite de duração antes de chamar o provedor. O teste `tests/clone-video-browser.ts` verifica seleção, prévia, limites, troca entre as três opções e upload misto no navegador com viewports desktop e móvel, seguido da extração no servidor. Usa FFmpeg e banco reais com provedor simulado, sem consumir créditos. Para executá-lo, compile com `npm run build` e `npx tsc -p tsconfig.tests.json`, depois execute `node dist-tests/tests/clone-video-browser.js`.

A referência REST de criação aceita múltiplos arquivos, mas a página consultada não especifica um teto numérico por arquivo ou por lote. Limites encontrados em materiais antigos sobre a interface web não são considerados limites confirmados da API. Os valores de 10 arquivos, 20 MB por arquivo, 50 MB por lote e 600 segundos são configurações desta aplicação. A rejeição do provedor é respeitada e exibida como erro.

O exemplo cURL do site representa um array como `files[]`; a definição do campo e o SDK usam `files`. A implementação envia múltiplas partes com o nome `files`, equivalente ao contrato do SDK. Não é definido manualmente `Content-Type` do multipart: o runtime inclui o boundary correto.

O código de exemplo do quickstart sugere adicionar mais arquivos. O guia específico de qualidade explica que o total e a consistência importam mais que a quantidade e alerta contra áudio excessivo. A interface segue a recomendação específica de qualidade.

`remove_background_noise` fica no padrão `false`: a própria referência alerta que aplicá-lo em áudio limpo pode piorar a qualidade. Não é feita limpeza de ruído automática ou promessa de aperfeiçoamento da voz.

O formato de geração escolhido é `mp3_44100_128`. MP3 a 192 kbps e PCM/WAV a 44,1 kHz têm restrições de plano descritas na referência; não são oferecidos no painel.

O estado `requires_verification` é preservado. A consulta usa os campos documentados de `voice_verification`; metadados ausentes não liberam automaticamente uma voz com verificação conhecida ou uma recuperação incerta.

A API persiste o clone na conta e o identificador é salvo no PostgreSQL. O painel não chama clonagem para gerar uma fala. A persistência não protege contra exclusão na conta ElevenLabs, perda de acesso ou restrições do provedor.

## Segurança e falhas

A chave deve ter somente os escopos necessários para ler/criar/excluir vozes e gerar fala. A documentação também permite configurar quota de créditos por chave. Use essas restrições na conta do provedor.

Não é assumida idempotência nativa nesses endpoints. A aplicação tem idempotência local e não repete automaticamente chamadas cobradas com desfecho desconhecido. A descrição exclusiva de um clone ajuda a reconciliar uma chamada bem-sucedida cuja resposta tenha sido perdida.

As respostas de erro do provedor não são devolvidas integralmente ao cliente e não são registradas com dados pessoais. As mensagens do painel distinguem falha de autorização/plano, arquivo recusado, falta de créditos, limite de uso e falhas de comunicação.

## Railway

Referências de implantação consultadas:

- https://docs.railway.com/volumes
- https://docs.railway.com/databases/postgresql

O volume é montado na execução, não no build/pré-deploy. O container inicia um entrypoint para preparar os diretórios do volume e executa Node/FFmpeg sem root. O serviço usa uma réplica e um lock de worker no PostgreSQL. O volume da aplicação e o volume do banco devem ter backups.
