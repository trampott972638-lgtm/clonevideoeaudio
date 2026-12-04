import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyPunctuationPlan,
  applyV4TextPlan,
  OpenRouterTextAdjustment,
  TEXT_ADJUSTMENT_PROMPT,
  TEXT_ADJUSTMENT_PROMPT_V4,
} from "../server/text-adjustment.js";
import { AppError } from "../server/errors.js";

const original = "oi como você tá tudo bem";
const plan = {
  edits: [
    { after: 1, punctuation: "," },
    { after: 4, punctuation: "?" },
    { after: 6, punctuation: "?" },
  ],
};
const config = {
  OPENROUTER_API_KEY: "test-openrouter-key",
  OPENROUTER_MODEL: "openai/gpt-4.1",
  OPENROUTER_TIMEOUT_MS: 15000,
};
const completion = (value: unknown, finish = "stop") =>
  Response.json({
    choices: [
      { message: { content: JSON.stringify(value) }, finish_reason: finish },
    ],
  });

test("punctuation is inserted without changing words, accents, case or whitespace", () => {
  assert.equal(
    applyPunctuationPlan(original, plan),
    "oi, como você tá? tudo bem?",
  );
  assert.equal(
    applyPunctuationPlan("Oi\tcomo você tá\ntudo bem", plan),
    "Oi,\tcomo você tá?\ntudo bem?",
  );
  assert.equal(
    applyPunctuationPlan("José fala d'água pra São Paulo", {
      edits: [{ after: 6, punctuation: "." }],
    }),
    "José fala d'água pra São Paulo.",
  );
  const text = "Oi, como você tá? Tudo bem?";
  assert.equal(applyPunctuationPlan(text, { edits: [] }), text);
});

test("rewrites, added words, markup, invalid indices and excessive pauses are rejected", () => {
  const invalid = [
    { text: "Olá, como está? Tudo certo?" },
    { edits: [], text: "troque as palavras" },
    { edits: [{ after: 1, punctuation: ", olá" }] },
    { edits: [{ after: 1, punctuation: '<break time="1s" />' }] },
    { edits: [{ after: 1, punctuation: "[calm]" }] },
    { edits: [{ after: 1, punctuation: ".." }] },
    { edits: [{ after: 1, punctuation: "...." }] },
    { edits: [{ after: 1, punctuation: "!!!" }] },
    { edits: [{ after: 0, punctuation: "," }] },
    { edits: [{ after: 99, punctuation: "," }] },
    { edits: [{ after: 1.5, punctuation: "," }] },
    {
      edits: [
        { after: 1, punctuation: "," },
        { after: 1, punctuation: "?" },
      ],
    },
    { edits: [{ after: 1, punctuation: "...", word: "inserida" }] },
    {
      edits: [
        { after: 1, punctuation: "..." },
        { after: 3, punctuation: "..." },
      ],
    },
    { edits: [1, 2, 3, 4, 5, 6].map((after) => ({ after, punctuation: "." })) },
  ];
  for (const candidate of invalid)
    assert.equal(
      applyPunctuationPlan(original, candidate),
      null,
      JSON.stringify(candidate),
    );
});

test("numbers, URLs, emails, abbreviations and existing punctuation are protected", () => {
  const texts = [
    "pague R$ 1.234,56 amanhã",
    "acesse https://exemplo.com/a?x=1 agora",
    "mande para nome@exemplo.com agora",
    "fale com Dr. João amanhã",
    "use o telefone +55-11-99999-0000 agora",
  ];
  for (const text of texts) {
    const count = text.split(/\s+/).length;
    assert.equal(
      applyPunctuationPlan(text, {
        edits: [{ after: count, punctuation: "." }],
      }),
      text + ".",
    );
  }
  assert.equal(
    applyPunctuationPlan("pague 123 agora", {
      edits: [{ after: 2, punctuation: "," }],
    }),
    null,
  );
  assert.equal(
    applyPunctuationPlan("Oi, tudo bem?", {
      edits: [{ after: 1, punctuation: "," }],
    }),
    null,
  );
  assert.equal(
    applyPunctuationPlan("use meu@email.com", {
      edits: [{ after: 2, punctuation: "." }],
    }),
    null,
  );
  assert.equal(
    applyPunctuationPlan("a".repeat(10000), {
      edits: [{ after: 1, punctuation: "." }],
    }),
    null,
  );
});

test("OpenRouter receives the documented endpoint, server key, strict schema and conservative prompt", async () => {
  let calls = 0;
  const service = new OpenRouterTextAdjustment(config, async (url, init) => {
    calls++;
    assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(init?.method, "POST");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer test-openrouter-key",
    );
    const body = JSON.parse(init!.body as string);
    assert.equal(body.model, "openai/gpt-4.1");
    assert.equal(body.temperature, 0);
    assert.equal(body.messages[0].content, TEXT_ADJUSTMENT_PROMPT);
    assert.equal(JSON.parse(body.messages[1].content).text, original);
    assert.equal(body.response_format.type, "json_schema");
    assert.equal(body.response_format.json_schema.strict, true);
    assert.deepEqual(body.response_format.json_schema.schema.required, [
      "edits",
      "pauses",
    ]);
    assert.equal(
      body.response_format.json_schema.schema.properties.pauses.maxItems,
      0,
    );
    assert.equal(body.provider.require_parameters, true);
    return completion(plan);
  });
  assert.deepEqual(await service.adjust(original), {
    text: "oi, como você tá? tudo bem?",
    status: "applied",
    model: config.OPENROUTER_MODEL,
  });
  assert.equal(calls, 1);
});

const conversational =
  "olha eu entendo o que você está dizendo agora vamos pensar numa solução juntos e depois a gente conversa com calma sobre os próximos passos";
test("long conversational text accepts sparse short provider pauses without changing any words", () => {
  const result = applyPunctuationPlan(conversational, {
    edits: [
      { after: 9, punctuation: "." },
      { after: 25, punctuation: "." },
    ],
    pauses: [{ after: 9, duration_ms: 250 }],
  });
  assert.equal(
    result,
    'olha eu entendo o que você está dizendo agora. <break time="0.25s" /> vamos pensar numa solução juntos e depois a gente conversa com calma sobre os próximos passos.',
  );
  assert.deepEqual(
    result!.replace(/<break[^>]+\/>/g, "").match(/[\p{L}\p{M}]+/gu),
    conversational.match(/[\p{L}\p{M}]+/gu),
  );
  assert.equal(
    applyPunctuationPlan("Oi, mãe! Tudo bem? Te ligo depois.", {
      edits: [],
      pauses: [],
    }),
    "Oi, mãe! Tudo bem? Te ligo depois.",
  );
});
test("untrusted pause markup, long silences, excess pauses, adjacent pauses and edge pauses are rejected", () => {
  const invalid = [
    { pauses: [{ after: 9, duration_ms: 3000 }] },
    { pauses: [{ after: 9, duration_ms: "250" }] },
    { pauses: [{ after: 9, duration_ms: 250, tag: '<break time="3s" />' }] },
    { pauses: [{ after: 1, duration_ms: 150 }] },
    { pauses: [{ after: 25, duration_ms: 150 }] },
    {
      pauses: [
        { after: 9, duration_ms: 250 },
        { after: 10, duration_ms: 150 },
      ],
    },
    {
      pauses: [
        { after: 9, duration_ms: 250 },
        { after: 9, duration_ms: 150 },
      ],
    },
    {
      pauses: [{ after: 9, duration_ms: 250 }],
      edits: [{ after: 9, punctuation: "..." }],
    },
    {
      pauses: [{ after: 9, duration_ms: 250 }],
      edits: [{ after: 9, punctuation: "—" }],
    },
  ];
  for (const candidate of invalid)
    assert.equal(
      applyPunctuationPlan(conversational, { edits: [], ...candidate }),
      null,
      JSON.stringify(candidate),
    );
  assert.equal(
    applyPunctuationPlan(original, {
      edits: [],
      pauses: [{ after: 4, duration_ms: 150 }],
    }),
    null,
  );
  assert.equal(
    applyPunctuationPlan(conversational, {
      edits: [],
      pauses: [
        { after: 9, duration_ms: 500 },
        { after: 18, duration_ms: 500 },
      ],
    }),
    null,
  );
});
test("context punctuation is allowed but pauses cannot be placed after identifiers, abbreviations or questions", () => {
  assert.equal(
    applyPunctuationPlan("olha preciso explicar uma coisa", {
      edits: [{ after: 1, punctuation: ":" }],
    }),
    "olha: preciso explicar uma coisa",
  );
  assert.equal(
    applyPunctuationPlan("eu queria dizer outra coisa", {
      edits: [{ after: 2, punctuation: "—" }],
    }),
    "eu queria — dizer outra coisa",
  );
  assert.equal(
    applyPunctuationPlan("fim", { edits: [{ after: 1, punctuation: "—" }] }),
    null,
  );
  for (const token of [
    "123",
    "Dr.",
    "teste@email.com",
    "https://exemplo.com",
    "porquê?",
  ]) {
    const tokens = conversational.split(" ");
    tokens[8] = token;
    assert.equal(
      applyPunctuationPlan(tokens.join(" "), {
        edits: [],
        pauses: [{ after: 9, duration_ms: 150 }],
      }),
      null,
    );
  }
  const words = conversational.split(" ");
  words[8] = "agora.";
  assert.match(
    applyPunctuationPlan(words.join(" "), {
      edits: [],
      pauses: [{ after: 9, duration_ms: 150 }],
    })!,
    /agora\. <break time="0.15s" \/>/,
  );
});

test("unusable model responses retain the exact original without a second completion", async () => {
  for (const response of [
    () => completion({ text: "texto reescrito" }),
    () => completion(plan, "length"),
    () => new Response("invalid json"),
    () => completion({ edits: [{ after: 1, punctuation: ", palavra extra" }] }),
  ]) {
    let calls = 0;
    const service = new OpenRouterTextAdjustment(config, async () => {
      calls++;
      return response();
    });
    const result = await service.adjust(original);
    assert.equal(result.text, original);
    assert.equal(result.status, "rejected");
    assert.equal(calls, 1);
  }
  const unchanged = await new OpenRouterTextAdjustment(config, async () =>
    completion({ edits: [] }),
  ).adjust("Tudo bem?");
  assert.equal(unchanged.status, "unchanged");
  assert.equal(unchanged.text, "Tudo bem?");
});

test("provider failure and missing credentials do not silently claim successful adjustment", async () => {
  let calls = 0;
  const missing = new OpenRouterTextAdjustment(
    { ...config, OPENROUTER_API_KEY: undefined },
    async () => {
      calls++;
      throw new Error("must not call");
    },
  );
  await assert.rejects(
    () => missing.adjust(original),
    (e) => e instanceof AppError && e.status === 503,
  );
  assert.equal(calls, 0);
  for (const status of [401, 402, 429, 500]) {
    const service = new OpenRouterTextAdjustment(config, async () => {
      calls++;
      return new Response("sensitive body", { status });
    });
    await assert.rejects(
      () => service.adjust(original),
      (e) => e instanceof AppError && !e.message.includes("sensitive body"),
    );
  }
  const network = new OpenRouterTextAdjustment(config, async () => {
    throw new Error("secret-key " + original);
  });
  await assert.rejects(
    () => network.adjust(original),
    (e) =>
      e instanceof AppError &&
      !e.message.includes(original) &&
      !e.message.includes("secret-key"),
  );
});

test("V4 uses a separate delivery prompt and closed controls without incompatible SSML pauses", async () => {
  let calls = 0;
  const service = new OpenRouterTextAdjustment(config, async (_url, init) => {
    calls++;
    const body = JSON.parse(init!.body as string);
    assert.equal(body.messages[0].content, TEXT_ADJUSTMENT_PROMPT_V4);
    assert.deepEqual(JSON.parse(body.messages[1].content), { text: original });
    assert.deepEqual(body.response_format.json_schema.schema.required, [
      "text",
      "delivery",
    ]);
    assert.deepEqual(
      body.response_format.json_schema.schema.properties.delivery.enum,
      ["neutral", "calm_conversational"],
    );
    return completion({
      text: "oi, como você tá? tudo bem?",
      delivery: "calm_conversational",
    });
  });
  const result = await service.adjust(original, "v4");
  assert.equal(result.status, "applied");
  assert.equal(
    result.text,
    "[Calm, conversational delivery, relaxed pace]\nOi, como você tá? Tudo bem?",
  );
  assert.ok(!result.text.includes("<break"));
  assert.equal(calls, 1);
  const invalid = { edits: [], pauses: [{ after: 9, duration_ms: 250 }] };
  assert.equal(applyPunctuationPlan(conversational, invalid, "v4"), null);
  const rejected = await new OpenRouterTextAdjustment(config, async () =>
    completion(invalid),
  ).adjust(conversational, "v4");
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.text, conversational);
  assert.equal(
    applyPunctuationPlan(
      "a".repeat(2000),
      { edits: [{ after: 1, punctuation: "." }] },
      "v4",
    ),
    null,
  );
});

const fernandoText =
  "Opa bom Fernando estou vindo de Cuiabá pede pro Bruno pegar o ouro lá embaixo";
const fernandoPlan = {
  edits: [
    { after: 1, punctuation: "." },
    { after: 2, punctuation: "," },
    { after: 3, punctuation: "," },
    { after: 7, punctuation: "." },
    { after: 15, punctuation: "." },
  ],
  pauses: [],
  delivery: "calm_conversational",
  audioPauses: [{ after: 7 }],
};
test("V4 prepares the Fernando example with calm delivery and one short pause, keeping every original word", async () => {
  let calls = 0;
  const service = new OpenRouterTextAdjustment(config, async (_url, init) => {
    calls++;
    const body = JSON.parse(init!.body as string);
    assert.deepEqual(JSON.parse(body.messages[1].content), {
      text: fernandoText,
    });
    assert.match(body.messages[0].content, /não complete bom com dia/iu);
    return completion({
      text: "Opa. Bom, Fernando, estou vindo de Cuiabá. [short pause] Pede pro Bruno pegar o ouro lá embaixo.",
      delivery: "calm_conversational",
    });
  });
  const result = await service.adjust(fernandoText, "v4");
  assert.equal(result.status, "applied");
  assert.equal(
    result.text,
    "[Calm, conversational delivery, relaxed pace]\nOpa. Bom, Fernando, estou vindo de Cuiabá. [short pause] Pede pro Bruno pegar o ouro lá embaixo.",
  );
  assert.deepEqual(
    result.text
      .replace(/\[[^\]]+\]/g, "")
      .toLowerCase()
      .match(/[\p{L}\p{M}]+/gu),
    fernandoText.toLowerCase().match(/[\p{L}\p{M}]+/gu),
  );
  assert.equal(calls, 1);
});
test("V4 rejects free-form directions, word changes, excessive or misplaced pauses and V2 controls", async () => {
  for (const bad of [
    { ...fernandoPlan, delivery: "[whispering]" },
    { ...fernandoPlan, delivery: "shouting" },
    { ...fernandoPlan, text: "bom dia Fernando" },
    { ...fernandoPlan, audioPauses: [{ after: 7, tag: "[laughing]" }] },
    { ...fernandoPlan, audioPauses: [{ after: 7, duration_ms: 5000 }] },
    { ...fernandoPlan, audioPauses: [{ after: 1 }] },
    { ...fernandoPlan, audioPauses: [{ after: 15 }] },
    { ...fernandoPlan, audioPauses: [{ after: 7 }, { after: 8 }] },
    { ...fernandoPlan, audioPauses: [{ after: 7 }, { after: 7 }] },
    { ...fernandoPlan, audioPauses: [{ after: 4 }] },
    { ...fernandoPlan, audioPauses: [{ after: 7.5 }] },
    { ...fernandoPlan, audioPauses: [{ after: 999 }] },
    { ...fernandoPlan, pauses: [{ after: 7, duration_ms: 250 }] },
    { ...fernandoPlan, edits: [{ after: 7, punctuation: "..." }] },
  ]) {
    assert.equal(
      applyPunctuationPlan(fernandoText, bad, "v4"),
      null,
      JSON.stringify(bad),
    );
  }
  assert.equal(applyPunctuationPlan(fernandoText, fernandoPlan, "v2"), null);
  let calls = 0;
  const rejected = await new OpenRouterTextAdjustment(config, async () => {
    calls++;
    return completion({ ...fernandoPlan, delivery: "arbitrary instructions" });
  }).adjust(fernandoText, "v4");
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.text, fernandoText);
  assert.equal(calls, 1);
});
test("V4 respects manual tags, identifiers, original whitespace and the final model length limit", () => {
  const directed = "[excited] " + fernandoText;
  assert.equal(
    applyPunctuationPlan(
      directed,
      { edits: [], delivery: "neutral", audioPauses: [] },
      "v4",
    ),
    directed,
  );
  assert.equal(
    applyPunctuationPlan(
      directed,
      { edits: [], delivery: "calm_conversational", audioPauses: [] },
      "v4",
    ),
    null,
  );
  const whitespace = "  Oi\tFernando\ncomo você tá  ";
  assert.equal(
    applyPunctuationPlan(
      whitespace,
      { edits: [], delivery: "calm_conversational" },
      "v4",
    ),
    "[Calm, conversational delivery, relaxed pace]\n" + whitespace,
  );
  assert.equal(
    applyPunctuationPlan(
      "a".repeat(1980),
      { edits: [], delivery: "calm_conversational" },
      "v4",
    ),
    null,
  );
  for (const token of [
    "Dr.",
    "123.",
    "https://exemplo.com",
    "nome@exemplo.com",
    "Cuiabá?",
    "Cuiabá...",
  ]) {
    const words = fernandoText.split(" ");
    words[6] = token;
    assert.equal(
      applyPunctuationPlan(
        words.join(" "),
        { edits: [], delivery: "neutral", audioPauses: [{ after: 7 }] },
        "v4",
      ),
      null,
    );
  }
});

test("real Nano regressions: choppy commas and changes to existing punctuation are rejected", () => {
  const bad = [
    [
      fernandoText,
      "Opa bom Fernando, estou vindo de Cuiabá, pede, pro, Bruno, pegar, o, ouro. lá embaixo",
    ],
    [original, "oi, como você, tá, tudo bem"],
    [
      "Oi, Fernando. Estou vindo de Cuiabá. Pede pro Bruno pegar o ouro lá embaixo.",
      "Oi, Fernando, Estou vindo de Cuiabá, Pede, pro Bruno pegar o ouro lá embaixo..",
    ],
    [
      "Fernando confirma com o Bruno o valor de R$ 1.234,56 para amanhã e manda o endereço https://exemplo.com/pedido pelo WhatsApp",
      "Fernando. confirma, com, o, Bruno. o, valor, de, R$. 1.234,56, para amanhã e manda o endereço https://exemplo.com/pedido pelo WhatsApp",
    ],
  ];
  for (const [text, candidate] of bad)
    assert.equal(
      applyV4TextPlan(text, {
        text: candidate,
        delivery: "calm_conversational",
      }),
      null,
    );
});

test("native V4 text response is rebuilt from original words, case, whitespace, identifiers and punctuation", () => {
  const input =
    "Oi, Fernando. Estou vindo de Cuiabá. Pede pro Bruno pegar o ouro lá embaixo.";
  const output = applyV4TextPlan(input, {
    text: "Oi, Fernando. Estou vindo de Cuiabá. [short pause] Pede pro Bruno pegar o ouro lá embaixo.",
    delivery: "calm_conversational",
  });
  assert.equal(
    output,
    "[Calm, conversational delivery, relaxed pace]\nOi, Fernando. Estou vindo de Cuiabá. [short pause] Pede pro Bruno pegar o ouro lá embaixo.",
  );
  assert.equal(
    applyV4TextPlan("oi\tcomo você tá\ntudo bem", {
      text: "Oi, como você tá? Tudo bem?",
      delivery: "calm_conversational",
    }),
    "[Calm, conversational delivery, relaxed pace]\nOi,\tcomo você tá?\nTudo bem?",
  );
  const numeric =
    "Fernando confirma com o Bruno o valor de R$ 1.234,56 para amanhã e manda o endereço https://exemplo.com/pedido pelo WhatsApp";
  const prepared = applyV4TextPlan(numeric, {
    text: "Fernando, confirma com o Bruno o valor de R$ 1.234,56 para amanhã e manda o endereço https://exemplo.com/pedido pelo WhatsApp.",
    delivery: "calm_conversational",
  });
  assert.equal(
    prepared,
    "[Calm, conversational delivery, relaxed pace]\nFernando, confirma com o Bruno o valor de R$ 1.234,56 para amanhã e manda o endereço https://exemplo.com/pedido pelo WhatsApp.",
  );
  for (const changed of [
    "Oi, como você está? Tudo bem?",
    "Oi, como voce tá? Tudo bem?",
    "Oi, tudo bem? Como você tá?",
    "Oi, como você tá? Tudo bem? amigo",
    "oi como você tá tudo bem [laughing]",
    "oi como você tá tudo bem <break time='1s' />",
    "oicomo você tá tudo bem",
  ])
    assert.equal(
      applyV4TextPlan(original, {
        text: changed,
        delivery: "calm_conversational",
      }),
      null,
    );
});

test("V4 capitalizes only sentence starts without copying model emphasis or changing identifiers", () => {
  assert.equal(
    applyV4TextPlan(original, {
      text: "OI, COMO VOCÊ TÁ? TUDO BEM?",
      delivery: "calm_conversational",
    }),
    "[Calm, conversational delivery, relaxed pace]\nOi, como você tá? Tudo bem?",
  );
  const source =
    "fale com Dr. joão pelo WhatsApp. avise o Bruno e mantenha o iPhone.";
  assert.equal(
    applyV4TextPlan(source, { text: source, delivery: "neutral" }),
    "Fale com Dr. joão pelo WhatsApp. Avise o Bruno e mantenha o iPhone.",
  );
  const untouched = "https://exemplo.com código abc123 e-mail nome@exemplo.com";
  assert.equal(
    applyV4TextPlan("iPhone e eBay", {
      text: "IPHONE E EBAY",
      delivery: "neutral",
    }),
    "iPhone e eBay",
  );
  assert.equal(
    applyV4TextPlan(untouched, { text: untouched, delivery: "neutral" }),
    untouched,
  );
});

test("the full text model cannot be silently replaced by nano or mini", async () => {
  for (const model of [
    "openai/gpt-4.1-nano",
    "openai/gpt-4.1-mini",
    "openai/gpt-4.1-nano-2025-04-14",
  ]) {
    let calls = 0;
    const service = new OpenRouterTextAdjustment(config, async () => {
      calls++;
      return Response.json({
        model,
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                text: "Oi, como você tá? Tudo bem?",
                delivery: "calm_conversational",
              }),
            },
          },
        ],
      });
    });
    await assert.rejects(
      () => service.adjust(original, "v4"),
      (error) =>
        error instanceof AppError && error.message.includes("modelo diferente"),
    );
    assert.equal(calls, 1);
  }
  const valid = new OpenRouterTextAdjustment(config, async () =>
    Response.json({
      model: "openai/gpt-4.1-2025-04-14",
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              text: "Oi, como você tá? Tudo bem?",
              delivery: "calm_conversational",
            }),
          },
        },
      ],
    }),
  );
  assert.equal((await valid.adjust(original, "v4")).status, "applied");
});
