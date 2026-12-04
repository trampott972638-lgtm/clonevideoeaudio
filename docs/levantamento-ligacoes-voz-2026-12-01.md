# Ligações de WhatsApp com troca de voz — levantamento de viabilidade

Data: 1 de dezembro de 2026. Projeto: VOZ + ZAP.

Este documento é uma pesquisa documental e uma proposta de validação. Não foram realizadas chamadas, medições no celular, instalações, contratações ou alterações nas funcionalidades do sistema.

## Decisão recomendada

A ideia é viável como projeto de integração, mas ainda não existe evidência suficiente para prometer qualidade e atraso de uma chamada normal usando uma combinação específica neste sistema. A recomendação anterior de Baileys com RVC deve ser tratada como possibilidade técnica, não como escolha comprovadamente mais fácil ou melhor.

Para este produto, eu avaliaria primeiro um fornecedor de chamadas com suporte e acesso ao áudio contínuo, com a Wavoip como primeiro candidato comercial. Compararia um SDK de conversão contínua, inicialmente Voicemod se houver licença e execução adequadas no servidor, com RVC em uma voz preparada para português. O transporte do celular deve usar WebRTC; LiveKit é o candidato para controlar e processar as faixas quando o fornecedor permitir uma conexão compatível. A seleção final depende de uma prova curta, com critérios de aprovação definidos antes de desenvolver a interface completa.

Isso evita investir em um sistema de chamadas próprio antes de descobrir se a voz ou a conexão já inviabilizam a experiência. Se não houver acesso ao áudio contínuo ou se o atraso não passar nos testes, interromper essa combinação.

## Requisitos confirmados

| Item | Requisito |
| --- | --- |
| Dispositivo | Celular, pelo site |
| Conta | Preservar número e uso do aplicativo WhatsApp atuais |
| Voz | Pode ser outra voz, preparada para diminuir o atraso |
| Conversa | A pessoa usuária fala; o cliente ouve a mesma fala com outra voz |
| Retorno | O áudio do cliente chega normalmente à pessoa usuária |
| Qualidade | Voz humana, compreensível, com pausas e interpretação naturais |
| Sistema existente | Preservar clonador, geração, mensagens, autenticação e conexões existentes |
| Usuários | Sessões, mídias, preferências e chamadas separadas por usuário |

Pressuposto de produto: a chamada com troca de voz será iniciada ou atendida no site. O projeto não pressupõe modificar automaticamente o microfone de uma ligação aberta diretamente no aplicativo nativo do WhatsApp.

## Comparação das opções de chamada

| Opção | Evidência encontrada | Avaliação para este projeto |
| --- | --- | --- |
| Baileys instalado, `7.0.0-rc14` | A versão local trata eventos e rejeição; não oferece o conjunto completo de mídia de uma chamada | Continuar usando nas mensagens; não considerá-lo uma solução pronta para voz ao vivo |
| `baileys-caller` e derivados | Implementações comunitárias acrescentam mídia VoIP; o derivado consultado admite dependência de componentes internos do WhatsApp, apenas chamadas realizadas e uma engine por processo | Útil em laboratório; manutenção e escala ficam sob nossa responsabilidade. Não é minha primeira opção para prometer produção |
| Wavoip | Documenta chamadas no navegador, número existente, integração SIP e SDK web | Primeiro candidato comercial; suporte, rota de áudio, codecs, pareamento e latência precisam ser confirmados |
| wiApi | Documenta WebSocket de áudio PCM bidirecional para chamadas | Alternativa com contrato de mídia explícito; validar maturidade operacional, suporte e coexistência antes de decidir |
| Meta Cloud API Calling / parceiro | Canal oficial com WebRTC ou SIP; requisitos de conta empresarial e número na Cloud API | Referência mais adequada para suporte formal de plataforma. Não encaixa automaticamente no uso atual do aplicativo; não proponho migrar o número nesta etapa |

Fontes primárias: [Baileys](https://github.com/WhiskeySockets/Baileys/blob/master/README.md), [baileys-caller-optimized](https://github.com/LuxyTeam/baileys-caller-optimized), [Wavoip](https://www.wavoip.com/), [SDK Wavoip](https://wavoip.gitbook.io/api/wavoip-api), [wiApi: áudio de chamadas](https://docs.wi.api.br/guides/voz/), [Meta Calling](https://developers.facebook.com/documentation/business-messaging/whatsapp/calling).

O caminho público Wavoip + Baileys requer atenção especial: o adaptador consultado fixa `baileys@7.0.0-rc13` e aplica um patch que anuncia um perfil Desktop/UWP. Nosso projeto usa `@whiskeysockets/baileys@7.0.0-rc14` e uma conexão já estabilizada. Não recomendo aplicar esse adaptador diretamente em produção. Primeiro avaliar uma conexão independente do fornecedor ou uma integração explicitamente compatível, sem mudar a sessão existente. A documentação pública de vinculação do fornecedor apresenta QR Code; pareamento por código não foi confirmado para esse caminho. Fonte: [adaptador mantido pela Wavoip](https://github.com/wavoip/voice-calls-baileys).

O material público de planos da Wavoip lista recursos e canais simultâneos, mas não apresenta um preço numérico aproveitável para este orçamento. É necessária uma cotação. A existência de suporte comercial não equivale a um SLA contratado nem prova, por si só, a latência da integração com troca de voz. Fonte: [planos](https://www.wavoip.com/planos).

Na wiApi, o stream documentado permite receber e enviar PCM e aceita um consumidor por chamada. A documentação distingue esse stream da ponte de navegador. Isso é adequado para avaliar uma ponte própria de mídia, mas não comprova a operação completa em nosso ambiente. Fonte: [stream de chamada](https://docs.wi.api.br/guides/voz/#stream-de-%C3%A1udio-da-chamada).

Para o caminho oficial, a Meta documenta Cloud API, permissões de mensagens, habilitação de chamadas e limite diário de mensagens de pelo menos 2.000 destinatários únicos, com condições especiais para testes. A elegibilidade não foi verificada na conta do usuário. Não assumir que o uso atual pelo aplicativo e a nova API de chamadas coexistem sem mudanças. Fonte: [pré-requisitos e testes da Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/calling).

## Comparação dos motores de voz

| Motor | O que a documentação sustenta | Decisão proposta |
| --- | --- | --- |
| ElevenLabs Voice Changer | Entrada de arquivo e resposta de áudio em streaming; não documenta nesse endpoint uma sessão de microfone contínuo equivalente à chamada | Preservar nos áudios gravados. Não escolher como base da ligação natural sem prova específica |
| Voicemod SDK nativo | Conversão em buffers C/C++, Linux entre plataformas suportadas, cerca de 30 ms de atraso algorítmico declarado | Primeiro candidato comercial para avaliar baixa latência; depende de aprovação, licença e confirmação de uso no servidor |
| RVC via ecossistema w-okada | Conversão em tempo real e modelos próprios; operação cliente-servidor | Referência aberta e controlável para o protótipo. Exige voz adequada, adaptação do serviço e medição; não garante a qualidade do catálogo ElevenLabs |
| Seed-VC | Modelo em tempo real; exemplo publicado de 430 ms e recomendação de GPU | Não priorizar para esta meta de atraso; o repositório original está arquivado |
| Altered Real-Time Pro | Produto de microfone virtual para desktop; atraso algorítmico declarado de 135 ms para efeitos que mudam sotaque | Não resolve diretamente o site no celular; avaliar somente se o fabricante oferecer um produto integrável apropriado |
| Resemble Live VC | Há documentação e material histórico de conversão ao vivo | Não iniciar uma dependência comercial nova: a empresa informa que não vende mais geração de voz a novos clientes |

Fontes: [ElevenLabs: contrato do endpoint](https://elevenlabs.io/docs/api-reference/speech-to-speech/stream), [Voicemod SDK](https://www.voicemod.net/en/developers/), [w-okada](https://github.com/w-okada/voice-changer/blob/master/README_en.md), [tutorial RVC e treinamento](https://github.com/w-okada/voice-changer/blob/master/tutorials/tutorial_rvc_en_latest.md), [Seed-VC](https://github.com/Plachtaa/seed-vc), [Altered: latência](https://www.altered.ai/faqs/what-is-the-latency-of-the-real-time-voice-changer/), [Altered: produto](https://www.altered.ai/real-time-pro/faqs/), [comunicado oficial Resemble](https://www.resemble.ai/resources/why-a-former-voice-ai-company-went-all-in-on-deepfake-detection).

O SDK Voicemod não é self-service: o fabricante avalia parcerias. Sua documentação descreve principalmente processamento no dispositivo. Suporte a Linux não comprova licença para execução headless, em servidor, com vários usuários. Também não confirma uma distribuição WebAssembly para navegador. Essas respostas devem vir antes de uma decisão de compra. A Control API gratuita é outro produto: controla um aplicativo desktop e não substitui o SDK no site móvel.

Os números de latência publicados pelos fornecedores não foram medidos por nós e não são comparáveis automaticamente. Em particular, 30 ms de algoritmo não significam 30 ms entre falar no celular e o cliente ouvir. O exemplo Seed-VC é de uma configuração e equipamento específicos; não é um limite universal do modelo.

## Arquitetura que eu levaria à prova

1. O navegador do celular captura o microfone e envia áudio contínuo por WebRTC.
2. Um serviço de mídia recebe apenas a faixa de quem está atendendo.
3. O motor de voz converte os frames e publica uma faixa de saída separada.
4. A integração de chamadas encaminha essa faixa ao WhatsApp do cliente.
5. A fala do cliente retorna ao navegador sem conversão de identidade vocal.

LiveKit é candidato para essa camada de mídia porque documenta leitura, processamento e publicação de frames, além de integração SIP. Isso não comprova interoperabilidade específica com Wavoip: autenticação do tronco, codecs, direção dos fluxos e qualidade devem ser testados. Fontes: [mídia bruta](https://docs.livekit.io/transport/media/raw-tracks/), [chamadas de saída](https://docs.livekit.io/telephony/making-calls/outbound-calls/).

A escolha do codec é uma condição de qualidade. A documentação atual do LiveKit SIP lista PCMU/PCMA e G.722; não devemos presumir Opus de ponta a ponta apenas porque ele é comum no WebRTC. Se o fornecedor só oferecer áudio estreito de 8 kHz, comparar o resultado antes de aceitar essa rota. Fonte: [codecs SIP LiveKit](https://docs.livekit.io/reference/telephony/codecs-negotiation/).

Quando o fornecedor expuser diretamente um stream compatível e documentado, comparar essa rota com SIP: ela pode reduzir componentes. Não construir um gateway próprio se uma interface suportada já resolver o mesmo fluxo. A escolha entre as duas só deve acontecer após medir o caminho completo.

A aplicação atual permanece responsável por autenticação, contatos e autorização. A nova mídia deve ter ciclo de vida independente, limites por usuário e sessões curtas por chamada. O processamento de chamadas não deve disputar o processo que mantém o WhatsApp e gera os áudios existentes. Se RVC exigir GPU para a qualidade e concorrência desejadas, usar serviço separado; o Docker atual não configura um ambiente de inferência CUDA.

Não usar transcrição, agente conversacional ou reescrita para substituir a fala do atendente. A intenção é conversão de voz contínua, preservando as palavras. Não aumentar a velocidade da fala para esconder atraso. Não enviar a voz original automaticamente se o conversor falhar: interromper a transmissão e informar o problema.

## Latência: o que medir e o que não prometer

O valor relevante é o tempo entre a fala captada no celular e a reprodução no WhatsApp do cliente, em um sentido. O retorno também deve ser medido separadamente. Tempo de resposta do servidor, ping, velocidade de geração e tempo até o primeiro byte não substituem essa medição.

O atraso total inclui captura, filas, upload, decodificação, contexto exigido pelo modelo, inferência, codificação, transporte do fornecedor, relays e reprodução. Um algoritmo rápido pode chegar a uma chamada lenta se houver filas ou regiões distantes. Diminuir excessivamente o contexto pode prejudicar a voz; aumentar buffers pode esconder cortes ao custo de mais atraso.

A ITU-T G.114 orienta que o planejamento geral não ultrapasse 400 ms em um sentido e alerta que tarefas interativas podem ser afetadas por atrasos menores. Isso é referência de engenharia, não garantia de operadora nem requisito automático de qualquer aplicativo. Fonte: [resumo oficial G.114](https://www.itu.int/dms_pubrec/itu-t/rec/g/T-REC-G.114-200305-I!!SUM-HTM-E.htm).

Critérios iniciais que proponho para aprovar o protótipo, sujeitos à avaliação prática do usuário:

| Medição | Meta de projeto, não resultado obtido |
| --- | --- |
| Fala do atendente até o cliente, em uso normal | Mediana até 300 ms e P95 até 400 ms |
| Atraso adicional do conversor | P95 até 150 ms, incluindo o contexto e suas filas |
| Atraso em chamadas longas | Não crescer progressivamente durante 15–30 minutos |
| Inferência contínua | Processar os blocos mais rápido que a duração deles, com margem sob carga |
| Qualidade | Sem omissão perceptível de palavras, cortes de sílabas, alteração de velocidade ou voz evidentemente artificial no cenário aprovado |

Se a chamada sem conversão já ultrapassar a meta, resolver a rota ou trocar o fornecedor antes de otimizar o modelo. Se apenas a conversão falhar, trocar motor ou configuração. Se atrasos acima de 500 ms forem recorrentes no uso esperado, não declarar a solução aprovada como conversa natural.

P95 significa que 95% das medições ficam dentro do limite. As metas não se aplicam como promessa a qualquer 4G, aparelho ou distância geográfica. É necessário estabelecer quais condições o produto suportará.

## Prova curta, com pontos de parada

| Etapa | Entrega para decidir | Critério para continuar |
| --- | --- | --- |
| 1. Confirmar acesso e operação | Respostas técnicas do fornecedor de chamadas e do SDK de voz; cotação; autorização de teste | Áudio contínuo acessível, número e aplicativo preservados, suporte ao navegador móvel e custos compatíveis |
| 2. Medir chamada sem conversão | Chamada real iniciada e recebida pelo site em Android e iPhone disponíveis | Áudio nos dois sentidos e atraso base aceitável |
| 3. Comparar motores | A mesma voz/fala em português, mesma rede e medições de atraso e compreensão | Pelo menos uma configuração atende qualidade e atraso; usuário aprova a voz |
| 4. Unir o fluxo completo | Chamada com voz convertida, retorno natural e interrupções simultâneas | Metas de ponta a ponta, eco e estabilidade aprovadas |
| 5. Validar operação com usuários | Sessões isoladas e chamadas simultâneas no limite pretendido | Sem vazamento de áudio entre usuários, filas crescentes ou interferência nas mensagens existentes |
| 6. Integrar a interface Zap | Controles móveis de ligar, atender, encerrar, microfone e voz | Só depois da aprovação das etapas anteriores |

Teste mínimo proposto: 20 chamadas de laboratório por configuração aprovada, incluindo chamadas de 15–30 minutos, Wi-Fi e rede móvel, fone e alto-falante, voz baixa, números, nomes, pausas e fala simultânea. Testar também bloqueio de tela, troca de aplicativo, Bluetooth e perda de rede. Não prometer que uma aba em segundo plano se comporte como um aplicativo nativo sem testar os aparelhos-alvo.

Comparar com uma chamada WhatsApp normal como referência. Medir o caminho real com registros sincronizados de origem e destino; não estimar o atraso completo simplesmente dividindo o ping por dois. Fazer avaliação cega da voz em português e ouvir também o áudio depois do codec da chamada.

Essa é uma proposta de protocolo. Nenhuma dessas chamadas ou medições foi executada nesta pesquisa. A implementação futura precisa de participantes e contas de teste autorizados; testes locais de interface não provarão a qualidade da chamada real.

## Perguntas que precisam ser respondidas antes do investimento maior

Ao fornecedor de chamadas: há ligação com o número e aplicativo atuais em uma sessão independente? A mídia processada pode ser transmitida por um canal suportado? Há SIP ou PCM contínuo bidirecional? Quais codecs, regiões, tamanhos de frame e buffers são utilizados? Android e Safari móvel são suportados? Qual a autenticação de vínculo? Qual o limite por número e contrato de suporte? Qual o custo por canal, cliente e simultaneidade?

À Voicemod: o SDK pode ser licenciado para processamento em servidor Linux multiusuário? É oferecido para esse caso comercial? Há vozes humanas apropriadas para português brasileiro? Quais limites por processo, concorrência e áudio? O fabricante oferece suporte ao pipeline proposto? Quais preços, critérios de acesso e prazo de avaliação?

Para RVC: qual voz/modelo próprio será usado? Em que equipamento ela atende as metas? Quantas chamadas simultâneas cabem antes de aumentar filas? Qual a qualidade em português no áudio final? A licença do código e do modelo escolhido cobre o produto? Não assumir que um identificador de voz da ElevenLabs é um modelo RVC exportável.

Não foram enviadas mensagens ou pedidos comerciais aos fornecedores. As questões acima estão preparadas para uma avaliação posterior.

## Custo e prazo

Não há orçamento fechado verificável para essa combinação. A soma inclui fornecedor de chamadas, transporte de mídia, processamento CPU/GPU, voz/modelo, tráfego, operação e desenvolvimento. Para comparar ofertas, calcular custo por chamada simultânea, custo por minuto efetivamente usado e custo de manter modelos aquecidos. Não reutilizar a tabela de preços de TTS como se fosse conversão contínua.

O teste deve começar com um canal e uma voz. Fixar orçamento e um limite de esforço por experimento antes de contratar capacidade maior. Prazos de aprovação comercial não são controlados por nós. Por isso, não é responsável prometer uma data final antes de obter acesso e aprovar a primeira chamada real.

## O que está confirmado e o que continua aberto

Confirmado documentalmente: há mecanismos para chamadas WhatsApp programáticas; existem motores de conversão contínua; o transporte web permite processar frames; há opções comerciais e abertas. O projeto atual ainda não reúne essas peças nem contém um benchmark real desse fluxo.

Minha conclusão técnica: o projeto é plausível, mas a garantia de fluidez ainda não existe. O caminho mais seguro contra retrabalho é escolher fornecedor e motor por uma prova de ponta a ponta com limite de investimento, preservando o sistema atual. Baileys com RVC permanece como opção de laboratório; não é uma escolha definitiva provada. Wavoip, Voicemod e LiveKit são candidatos com papéis diferentes, não um conjunto previamente validado.

Se nenhum conjunto atender as metas no celular, a decisão correta é encerrar ou rever a exigência antes de desenvolver e vender o recurso completo.

## Continuação do levantamento — acesso ao áudio e uso pelo celular

Consulta adicional em 1 de dezembro de 2026, exclusivamente documental. As conclusões abaixo refinam a recomendação inicial; não representam integração, contratação ou teste de chamada. Nenhum código, configuração, dependência ou conexão do projeto foi alterado nesta etapa.

### O ponto que decide a integração

Fazer uma chamada pelo navegador não basta para trocar a voz. É necessário conseguir colocar o áudio convertido no caminho de transmissão e receber a fala do cliente separadamente. Um fornecedor pode oferecer um webphone funcional e, ainda assim, não expor uma interface adequada para esse processamento.

| Caminho | Evidência pública consultada | Consequência para o levantamento |
| --- | --- | --- |
| Wavoip SDK web | A introdução da versão 2.2.0 descreve sinalização por Socket.IO, mídia WebRTC e relay WebSocket conforme o tipo de chamada, além de seleção de dispositivos | Isso comprova um SDK de chamadas. As páginas consultadas não bastam para confirmar uma interface pública para injetar PCM ou uma faixa convertida |
| Wavoip SIP | A documentação declara conexão SIP para realizar e receber chamadas WhatsApp | É uma rota candidata para processamento externo; faltam parâmetros técnicos e confirmação de compatibilidade com a ponte escolhida |
| wiApi stream | Documenta um WebSocket bidirecional, exclusivo por chamada, incompatível com a ponte de navegador ativa | A ponte própria teria de transportar também o áudio entre celular e servidor; não se deve presumir que o webphone pronto possa operar junto do conversor |
| LiveKit WhatsApp Connector | Documenta áudio bidirecional e controle de chamadas diretamente em salas LiveKit | Acrescenta uma alternativa ao SIP no caminho oficial, condicionada à Cloud API e aos requisitos de conta |

Fontes: [introdução do SDK Wavoip](https://wavoip.gitbook.io/api/wavoip-api), [SIP Wavoip](https://wavoip.gitbook.io/api/sip), [stream wiApi](https://docs.wi.api.br/guides/voz/#stream-de-%C3%A1udio-da-chamada), [conector WhatsApp LiveKit](https://docs.livekit.io/telephony/connectors/whatsapp/).

Inferência de arquitetura: se houver stream externo suportado, o servidor pode receber o microfone por WebRTC, converter e encaminhar a saída ao fornecedor, devolvendo o áudio remoto ao celular. LiveKit é uma possibilidade para o trecho WebRTC; sua presença não torna automaticamente compatível o protocolo do fornecedor.

Outra possibilidade seria retornar a voz convertida ao navegador e utilizá-la como fonte da chamada. O padrão WebRTC define substituição de faixa por `RTCRtpSender.replaceTrack()`, mas isso não prova que o SDK Wavoip exponha o controle necessário. Essa rota também acrescentaria um retorno de áudio ao celular antes do envio ao fornecedor. Deve ser comparada em latência, sem assumir que é o caminho mais curto. Fonte: [WebRTC, interface RTCRtpSender](https://www.w3.org/TR/webrtc/#dom-rtcrtpsender-replacetrack).

### Preservar o pareamento atual tem implicações concretas

O projeto oferece código de pareamento. A página pública da Wavoip afirma que o vínculo sem QR por código OTP ainda não está disponível. Portanto, escolher uma sessão independente Wavoip pode exigir um segundo procedimento com QR, a confirmar para a oferta contratada. Isso afeta o uso em um único celular; não se deve presumir que será possível repetir o fluxo atual sem outra tela.

A wiApi documenta pareamento por telefone em `POST /sessions/{id}/pairphone`, com o código inserido em Dispositivos vinculados no aplicativo. Isso é uma vantagem documental para o celular, mas não comprova coexistência estável com a sessão Baileys já usada no VOZ + ZAP.

Fontes: [vínculo Wavoip](https://wavoip.gitbook.io/api/dispositivo/vincule-um-whatsapp), [pareamento por telefone wiApi](https://docs.wi.api.br/api/sessions/connect-phone/).

Para qualquer sessão adicional, continuam abertas a disputa por atendimento de chamadas recebidas, a permanência dos aparelhos vinculados e a entrega normal das mensagens à sessão atual. A prova futura deve observar esses comportamentos sem reaproveitar nem substituir as credenciais existentes. Nada disso foi testado nesta pesquisa.

### Detalhes do stream que afetam a fluidez

Na wiApi, o padrão documentado é PCM16 little-endian, mono, 16 kHz; a configuração admite PCM16 ou μ-law e taxas de 8, 16 ou 24 kHz. Há buffer de até 120 segundos e comandos de marcação e limpeza. Esse teto não é o atraso obrigatório. Inferência: a ponte precisaria enviar em ritmo contínuo e limitar filas, evitando acumular fala. Queda do socket admite dez segundos de reconexão antes de encerrar. Não aplicar automaticamente a recomendação para agentes de limpar áudio quando o cliente fala: em conversa humana simultânea, isso poderia cortar a fala do atendente. Fonte: [contrato de áudio wiApi](https://docs.wi.api.br/guides/voz/).

No LiveKit Python, `AudioSource` tem capacidade padrão de fila de 1.000 ms e expõe `queued_duration`. Isso também é capacidade, não atraso fixo de um segundo. A medição precisa acompanhar a ocupação real da fila; diminuir o teto sem avaliar a continuidade pode gerar cortes. Fonte: [AudioSource Python](https://docs.livekit.io/reference/python/livekit/rtc/audio_source.html).

Na negociação SIP, `G722/8000` não significa áudio limitado a 8 kHz: a documentação explica que G.722 transporta áudio de 16 kHz e usa esse relógio no SDP. A aprovação deve verificar o codec efetivamente negociado. A presença de Opus em um exemplo de SDP não comprova suporte de ponta a ponta na combinação contratada. Fonte: [codecs SIP LiveKit](https://docs.livekit.io/reference/telephony/codecs-negotiation/).

### Alternativa adicional: conector direto LiveKit–WhatsApp

O conector consultado requer LiveKit Cloud, número em WhatsApp Business Account, token da Cloud API, conta Meta Developer e recepção de webhooks. Servidores LiveKit hospedados por conta própria não são suportados por esse conector. Há requisitos de permissões para chamadas e restrições regionais nas chamadas de saída.

Inferência: ele pode reduzir o trabalho de interligação no caminho oficial. Não resolve por si só a conversão vocal, o isolamento das faixas ou a preservação do aplicativo atual. Por isso, fica como alternativa de plataforma caso a operação aceite os requisitos oficiais, sem proposta de migração nesta etapa. Fonte: [pré-requisitos do conector](https://docs.livekit.io/telephony/connectors/whatsapp/).

### Motores de voz: refinamentos da comparação

O tutorial RVC de w-okada distingue o tempo de captura do bloco (`buf`) do tempo de processamento (`res`), apresentando a soma como atraso local de conversão. Ele explica que blocos maiores aumentam a espera e que mais áudio de contexto aumenta o trabalho. Assim, uma demonstração com inferência rápida não comprova atraso baixo entre microfone e cliente. O tutorial também informa que o treinamento é separado. Fonte: [tutorial RVC](https://raw.githubusercontent.com/w-okada/voice-changer/master/tutorials/tutorial_rvc_en_latest.md).

O SDK Voicemod continua pendente de adequação comercial e técnica: a página descreve biblioteca nativa C/C++ e execução no dispositivo. A lista de plataformas não confirma execução em servidor multiusuário nem disponibilização para o navegador. Fonte: [SDK Voicemod](https://www.voicemod.net/en/developers/).

A referência ElevenLabs consultada atualmente mostra a rota `/v1/voice-changer/{voice_id}/stream`, com entrada multipart de arquivo. Aceita PCM16 mono de 16 kHz como formato de entrada para reduzir latência em relação a áudio codificado. Isso não transforma o contrato em uma sessão documentada de conversão contínua do microfone. A mudança de nome da rota não muda a conclusão anterior sobre sua adequação ainda não demonstrada a ligações naturais. Fonte: [Voice changer stream](https://elevenlabs.io/docs/api-reference/speech-to-speech/stream).

### Custo: atualização documental

A documentação atual de chamadas da wiApi descreve um complemento por sessão, cobrado mensalmente e sem limite de minutos, com preço exibido no painel. Distingue planos internos com minutos. É uma condição publicada, não uma cotação para este projeto; faltam valor e condições comerciais. Não confundir esse complemento com os custos do conversor e da infraestrutura própria. Fonte: [limites de chamadas wiApi](https://docs.wi.api.br/api/calls/#limites-de-voz).

### Decisão refinada após esta etapa

Wavoip continua como candidato comercial, mas sua prioridade depende de confirmar uma rota suportada de áudio processado e um vínculo adequado ao celular. A wiApi merece avaliação técnica na mesma rodada por documentar stream e código de pareamento; a exclusividade do stream exige uma ponte própria e não demonstra, sozinha, maturidade operacional ou menor atraso.

| Pendência que muda a escolha | Evidência necessária para resolver |
| --- | --- |
| Wavoip aceita áudio convertido? | Contrato público ou resposta técnica sobre SIP, PCM ou fonte de áudio personalizada, incluindo retorno separado |
| wiApi permite o fluxo humano sem serviço de síntese? | Confirmação das exigências de chave de provedor para stream bruto, da operação bidirecional e da simultaneidade permitida |
| O mesmo número mantém mensagens e chamadas estáveis? | Confirmação do fornecedor e prova com sessão adicional, sem modificar a conexão atual |
| A voz soa humana em português? | Amostra comparável no codec final, com avaliação auditiva e atraso medido |
| O celular sustenta a chamada? | Prova em Android e iPhone, incluindo fone, alto-falante, interrupções e segundo plano |
| Quanto custa uma chamada simultânea? | Oferta de chamadas, licença/modelo de voz e capacidade de processamento dimensionada por medição |

O levantamento ainda não sustenta uma combinação vencedora. O avanço desta rodada é identificar os contratos de áudio e os obstáculos concretos de cada rota. As próximas lacunas dependem de documentação adicional ou respostas técnicas dos fornecedores e, depois, de uma prova real autorizada. Nenhum fornecedor foi contatado e nenhuma chamada foi iniciada.
