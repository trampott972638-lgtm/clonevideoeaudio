import "dotenv/config";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { OpenRouterTextAdjustment } from "../dist-server/text-adjustment.js";
import { AppError } from "../dist-server/errors.js";
import {
  DEFAULT_TEXT_MODEL,
  isSameTextModel,
} from "../dist-server/text-model.js";

// Opt-in only: this script makes real, billable text requests. It never calls
// ElevenLabs, edits application data, or writes credentials to its report.
const key = process.env.OPENROUTER_API_KEY?.trim();
if (!key) {
  console.error(
    "Defina OPENROUTER_API_KEY no ambiente ou no .env local para executar este teste real.",
  );
  process.exitCode = 1;
} else {
  const model = process.env.OPENROUTER_MODEL?.trim() || DEFAULT_TEXT_MODEL;
  console.log("Modelo solicitado neste teste: " + model);
  const cases = [
    {
      name: "Fernando: informação e pedido",
      text: "Opa bom Fernando estou vindo de Cuiabá pede pro Bruno pegar o ouro lá embaixo",
      expectPause: true,
    },
    { name: "Saudação curta", text: "oi como você tá tudo bem" },
    {
      name: "Mensagem já pontuada",
      text: "Oi, Fernando. Estou vindo de Cuiabá. Pede pro Bruno pegar o ouro lá embaixo.",
    },
    {
      name: "Nomes, números e endereço",
      text: "Fernando confirma com o Bruno o valor de R$ 1.234,56 para amanhã e manda o endereço https://exemplo.com/pedido pelo WhatsApp",
    },
  ];
  const report = {
    testedAt: new Date().toISOString(),
    requestedModel: model,
    live: true,
    results: [],
  };
  let interrupted = false;
  for (const item of cases) {
    let calls = 0;
    let remote;
    const service = new OpenRouterTextAdjustment(
      {
        OPENROUTER_API_KEY: key,
        OPENROUTER_MODEL: model,
        OPENROUTER_TIMEOUT_MS: 15000,
      },
      async (url, init) => {
        calls++;
        assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
        const response = await fetch(url, init);
        // Keep only selected billing/model fields and the proposed edit plan.
        // Never save HTTP headers, environment variables, or raw error bodies.
        if (response.ok) {
          const body = await response
            .clone()
            .json()
            .catch(() => null);
          const content = body?.choices?.[0]?.message?.content;
          let plan;
          try {
            plan = JSON.parse(content);
          } catch {
            plan = null;
          }
          remote = {
            model: body?.model ?? null,
            provider: body?.provider ?? null,
            totalTokens: body?.usage?.total_tokens ?? null,
            costUSD: body?.usage?.cost ?? null,
            finishReason: body?.choices?.[0]?.finish_reason ?? null,
            plan,
          };
        }
        return response;
      },
    );
    try {
      const result = await service.adjust(item.text, "v4");
      // Remove ONLY the two exact server-generated controls for comparison.
      const spoken = result.text
        .replace(/^\[Calm, conversational delivery, relaxed pace\]\n/u, "")
        .replace(/ \[short pause\]/gu, "");
      const wordsPreserved =
        JSON.stringify(spoken.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu)) ===
        JSON.stringify(item.text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu));
      const calmDirection = result.text.startsWith(
        "[Calm, conversational delivery, relaxed pace]\n",
      );
      const shortPauseCount = (result.text.match(/\[short pause\]/gu) || [])
        .length;
      const modelConfirmed = isSameTextModel(model, remote?.model);
      const controlsOk =
        calmDirection &&
        !result.text.includes("<break") &&
        (!item.expectPause || shortPauseCount === 1);
      const checked = {
        name: item.name,
        original: item.text,
        processed: result.text,
        status: result.status,
        wordsPreserved,
        calmDirection,
        shortPauseCount,
        modelConfirmed,
        controlsOk,
        calls,
        remote,
      };
      report.results.push(checked);
      console.log(JSON.stringify(checked, null, 2));
      if (
        !wordsPreserved ||
        !controlsOk ||
        !modelConfirmed ||
        calls !== 1 ||
        result.status === "rejected"
      )
        process.exitCode = 1;
    } catch (error) {
      // Application errors are sanitized. Other errors are deliberately not
      // printed because their details could contain request credentials.
      const failure = {
        name: item.name,
        status: "error",
        calls,
        message:
          error instanceof AppError
            ? error.message
            : "O teste real não concluiu. Confira conexão, chave, saldo e permissões do modelo.",
      };
      report.results.push(failure);
      console.error(JSON.stringify(failure));
      process.exitCode = 1;
      interrupted = true;
      break; // Never repeat a potentially billed request automatically.
    }
  }
  report.complete = !interrupted && report.results.length === cases.length;
  report.passed = report.complete && !process.exitCode;
  const costs = report.results.map((r) => r.remote?.costUSD);
  report.reportedCostUSD = costs.every((cost) => typeof cost === "number")
    ? costs.reduce((sum, cost) => sum + cost, 0)
    : null;
  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/openrouter-live.json",
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log("Relatório: test-results/openrouter-live.json");
  console.log(
    report.passed
      ? "Todos os testes reais de texto passaram."
      : "Há falhas ou respostas rejeitadas. Confira o relatório.",
  );
}
