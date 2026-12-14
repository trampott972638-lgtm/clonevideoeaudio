# Foto falante

Menu independente no grupo Vídeo. Recebe uma foto com apenas uma pessoa e uma voz clonada da própria conta. A fala pode ser escrita, gravada no navegador ou enviada como arquivo. O microfone só é solicitado ao clicar em Gravar agora e é liberado ao parar ou sair.

Nenhuma variável nova. Usa `ELEVENLABS_API_KEY` para a voz e `REPLICATE_API_TOKEN` para animação e sincronização. Os modelos são fixos neste fluxo: `kwaivgi/kling-v4.0` e `sync/lipsync-2`, independentes de `KLING_MODEL` e `KLING_REFERENCE_MODEL`. A variável existente `KLING_MODE` escolhe 720p (`std`) ou 1080p (`pro`). Os outros menus mantêm seus modelos e rotinas. Imagem até 10 MB; áudio até 20 MB.

## Etapas

1. Validação real da foto, voz própria, áudio, CSRF, proprietário e idempotência. Arquivos/gravações maiores são cortados nos primeiros 30 segundos antes da conversão de voz, depois de decodificar WebM/MP3 quando necessário. Texto tem até 500 caracteres; sua duração só é conhecida depois da síntese. A fala gerada acima de 30 segundos também é cortada localmente antes da animação, sem repetir a chamada de voz. O áudio salvo e as etapas seguintes usam o mesmo trecho.
2. Texto usa o método existente `ElevenLabs.generate`, V2 e perfil natural, sem reescrever a fala. Arquivo/gravação usa `ElevenLabs.convertVoice`, com `eleven_multilingual_sts_v2`, igual ao Zap. Não há transcrição, TTS intermediário ou ajuste de velocidade. A duração é medida em PCM para não confundir preenchimento de codificador MP3 com fala. Mudanças excessivas de duração impedem avançar para o vídeo. O MP3 final tem confirmação por renomeação atômica.
3. Kling recebe `start_image`, `duration`, `resolution` e prompt de fala natural. Não recebe os campos de Motion Control. A duração inteira fica entre 3 e 30 segundos, arredondada para comportar o áudio. O prompt solicita boca visível, pessoa voltada à câmera, movimentos discretos, câmera estável e preservação do cenário e identidade. Fidelidade visual depende do modelo.
4. O MP4 é medido antes de cobrar lip sync. O áudio vira WAV PCM mono/48 kHz, com silêncio somente no final para acompanhar o vídeo. Sync recebe `video`, `audio`, `sync_mode=cut_off`, `temperature=0.5` e `active_speaker=false`. Não se repete/reverte vídeo nem acelera fala. Um vídeo que não comporta a fala não avança para a sincronização.
5. A montagem local copia os pacotes de vídeo e aplica a fala escolhida. O resultado entra na biblioteca Vídeos com os controles existentes. Se lip sync falhar, salva-se a animação paga com a voz e aviso explícito de ausência de ajuste labial, quando possível. Se não puder juntá-los, o áudio e a animação ficam disponíveis separadamente no painel.

São três etapas de geração cobradas: voz, animação e sincronização. A qualidade visual e semelhança precisam ser verificadas numa geração real; os testes simulam as APIs e não consomem créditos.

## Isolamento e recuperação

A migração 29 adiciona `talking_photo_jobs`, com fila, estados e IDs separados. O worker usa a conexão que possui o lock PostgreSQL `827432`. Estados são persistidos antes de cada chamada paga. Respostas incertas nunca são reenviadas automaticamente; IDs conhecidos retomam consultas e downloads. Áudios e arquivos finais confirmados em disco são recuperados sem nova geração. A chave do pedido permanece mesmo após excluir o vídeo.

A exclusão de conta encerra pendências, aguarda etapas em andamento e remove arquivos dessa conta. Entradas temporárias são limpas; áudio/animação pagos de pedidos sem resultado final são conservados para download privado.

Testes: `npm test` e `npm run test:talking-photo:ui`. Incluem texto, upload e microfone em navegador com áudio simulado, contratos HTTP, acesso por conta, limites, MP3 de 30 segundos, idempotência, falhas/reinícios, biblioteca, download/exclusão e exclusão de conta.

Fontes: https://replicate.com/kwaivgi/kling-v4.0/readme · https://replicate.com/sync/lipsync-2 · https://sync.so/docs/compatibility-and-tips/media-content-tips
