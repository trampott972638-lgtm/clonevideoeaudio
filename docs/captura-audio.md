# Volume e qualidade da gravação no navegador

O ajuste cobre a gravação original do usuário no Zap e em **Gravar agora**. A captura continua solicitando mono, 48 kHz e 256 kbps, com cancelamento de eco, supressão de ruído e ganho automático do navegador desligados. Os aparelhos podem negociar outros parâmetros. O processamento ocorre depois de parar e liberar o microfone, antes de disponibilizar a prévia; não exige uma chamada à ElevenLabs.

## Decisões e pesquisa

A [especificação Media Capture](https://www.w3.org/TR/mediacapture-streams/#constrainable-properties) permite controlar o processamento do navegador, mas as restrições não dão ao site controle absoluto do hardware. Manter os filtros de chamada desligados conserva a melhora de naturalidade observada pelo usuário.

A [seção 4 da RFC 7874](https://www.rfc-editor.org/rfc/rfc7874.html#section-4) orienta medir fala ativa e proteger contra saturação. Esse princípio foi adotado; não se trata de reproduzir o processamento proprietário de WhatsApp ou Instagram, nem de declarar conformidade com uma medição de loudness LUFS. O alvo de engenharia da aplicação é RMS de fala ativa em −20 dBFS, com aumento máximo de 12 dB. O mesmo ganho é aplicado ao clipe inteiro, preservando a diferença de volume entre palavras e sem subir o ganho durante as pausas.

O preparo usa [Web Audio para decodificação offline](https://www.w3.org/TR/webaudio/#OfflineAudioContext), sem abrir uma saída de monitoramento. Um Web Worker realiza o processamento e a escrita do WAV para manter a interface responsiva:

1. Filtro Butterworth suave de 60 Hz para retirar componente contínua e reduzir ruído de manuseio. Não utiliza o corte de saída de 300 Hz de uma ligação telefônica.
2. Seleção do canal com maior nível ativo, evitando cancelamento ao somar canais invertidos ou perda de volume quando um canal está silencioso. É uma heurística de nível, não reconhecimento de voz.
3. Medição em janelas de 20 ms, descartando pausas e o piso muito baixo na análise. Clipes de silêncio ou com nível próximo desse piso não recebem aumento de ganho.
4. Ganho constante limitado a +12 dB, sem aumento desnecessário quando a voz já está perto do alvo.
5. Proteção dos picos em −1,5 dBFS, com antecipação de 5 ms e recuperação de 80 ms quando necessária. O cálculo offline não desloca, corta ou insere amostras.

A prévia e o upload usam o mesmo WAV PCM de 16 bits. Até onde o limite de bytes permitir, ele fica em 48 kHz; clipes maiores podem usar 44,1 ou 32 kHz para caber no limite atual. Não se acelera o áudio para reduzir tamanho. Capturas acima de cinco minutos, falta de suporte ou falha no preparo conservam o arquivo original e exibem um aviso. Referências longas de clonagem continuam aceitas pelos limites existentes; não são truncadas por este ajuste. Fechar a página cancela o trabalho local e encerra o worker.

Amplificar não recupera detalhes que o microfone perdeu, não corrige saturação já capturada e pode tornar ruído de fundo mais audível. O teto de ganho é conservador por isso. A comparação subjetiva final depende do celular real; os testes sintéticos verificam os níveis e o comportamento, não substituem essa escuta.

## Verificações focadas

- Testes de PCM: ganho em entrada baixa, manutenção de pausas e palavras mais suaves, voz já adequada, picos isolados, silêncio, piso baixo, graves, componente contínua, canais invertidos e WAV válido.
- Navegador com microfone sintético baixo: gravação real nos dois modais, reprodução, upload aceito, microfone e worker encerrados e nenhuma chamada paga.
- Gravação de 299,8 segundos dentro de 20 MB, erro de decodificação preservando o original e cancelamento antes e durante o processamento.

Com o frontend compilado, execute `node --test dist-tests/tests/recording-quality.test.js` e `node dist-tests/tests/recording-quality-browser.js` depois de compilar os testes com `npx tsc -p tsconfig.tests.json`. O teste de navegador usa Chrome/Chromium instalado e grava uma captura temporária em `test-results`.
