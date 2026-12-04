# Criar vídeo — Kling Motion Control

O vídeo original fornece movimento e expressões; a imagem normal ou editada fornece aparência, roupa e cenário. O modelo recria o vídeo: não é uma simples colagem de rosto e não garante fidelidade perfeita, especialmente com animais, oclusões, perfis e movimentos rápidos. A imagem deve ter enquadramento semelhante ao vídeo. A edição da imagem é feita antes do envio; o painel recebe somente os dois arquivos.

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
