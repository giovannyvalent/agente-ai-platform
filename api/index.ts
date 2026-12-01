import express, { Request, Response } from "express";
import { getAgent, listEnabledAgents } from "../agents/index.js";
import { handleIncomingWhatsApp, handleIncomingTrelloEvent, runMonitorCycle } from "../lib/runtime.js";
import { isValidIncoming } from "../lib/zapi.js";
import type { ZApiPayload } from "../lib/zapi.js";
import { getDispatchByToken, touchDispatch } from "../lib/dispatches.js";
import { runDispatch } from "../lib/dispatch-runner.js";
import { listMyBoards, getLists, getBoardMembers } from "../lib/trello.js";
import {
  generateGerenteReport,
  generateRondaReport,
  generatePlanejamentoReport,
  sendAmOpsMessage,
  type GerenteRun,
} from "../agents/am-ops/report.js";
import { AM_OPS_ALLOWED_SENDERS } from "../agents/am-ops/config.js";
import { processAnserIncoming, sweepAnserSla } from "../agents/anser-ops/ingest.js";

const app = express();
app.use(express.json());

// Landing/login/dashboard agora são o frontend estático em web/ (build em dist/),
// servido diretamente pela Vercel — ver vercel.json. Esta função só cuida de /api/*.

// ─── DEDUPLICAÇÃO DE MENSAGENS (evita reprocessar retries da Z-API) ──
const processedMsgIds = new Map<string, number>(); // `${agentId}:${messageId}` → timestamp
const DEDUP_TTL_MS = 60_000;

function isDuplicate(key: string): boolean {
  const now = Date.now();
  for (const [id, ts] of processedMsgIds) {
    if (now - ts > DEDUP_TTL_MS) processedMsgIds.delete(id);
  }
  if (processedMsgIds.has(key)) return true;
  processedMsgIds.set(key, now);
  return false;
}

// ─── TRELLO — um webhook por agente ───────────────────────────────
// Ao criar o webhook via API do Trello, use como callbackURL:
// https://SEU-DEPLOY.vercel.app/api/webhook/trello/<agentId>
// (o Trello exige que HEAD e GET respondam 200 para validar o endpoint)
app.head("/api/webhook/trello/:agentId", (_req, res) => res.status(200).end());
app.get("/api/webhook/trello/:agentId", (_req, res) => res.status(200).end());
app.post("/api/webhook/trello/:agentId", async (req: Request, res: Response) => {
  const agent = await getAgent(req.params.agentId as string);
  if (agent) {
    try {
      await handleIncomingTrelloEvent(agent, req.body);
    } catch (err) {
      console.error(`[${agent.id}] erro no webhook Trello:`, (err as Error).message);
    }
  }
  res.status(200).json({ ok: true }); // Trello exige resposta rápida (<10s) — nossas chamadas são leves
});

// ─── CRON — roda o ciclo de monitoramento de todos os agentes ativos ──
app.get("/api/cron/monitor", async (req: Request, res: Response) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    res.status(401).json({ ok: false });
    return;
  }

  const agents = await listEnabledAgents();
  const results = await Promise.allSettled(agents.map((agent) => runMonitorCycle(agent)));
  results.forEach((r, i) => {
    if (r.status === "rejected") console.error(`[Cron] falha em ${agents[i].id}:`, (r.reason as Error).message);
  });

  res.status(200).json({ ok: true, agents: agents.length, failed: results.filter((r) => r.status === "rejected").length });
});

// ─── DISPARO — link gerado no painel, pra colar num cron externo ─────
// O token na URL é o próprio segredo (igual um webhook comum) — sem header
// extra, pra funcionar direto em qualquer serviço de cron externo.
app.all("/api/dispatch/:token", async (req: Request, res: Response) => {
  try {
    const dispatch = await getDispatchByToken(req.params.token as string);
    if (!dispatch || !dispatch.enabled) {
      res.status(404).json({ ok: false });
      return;
    }

    const agent = await getAgent(dispatch.agent_id);
    if (!agent) {
      res.status(404).json({ ok: false, error: "agente não encontrado" });
      return;
    }

    const result = await runDispatch(agent, dispatch.rules);
    await touchDispatch(dispatch.id).catch(() => {});
    res.status(200).json({ ok: true, result });
  } catch (err) {
    console.error("[dispatch] erro:", (err as Error).message);
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// ─── DEBUG TEMPORÁRIO — descobrir boards/listas/membros reais do Trello ──
// Usa a credencial global (TRELLO_API_KEY/TRELLO_API_TOKEN, env var, sem
// depender do Supabase) só pra montar a config dos agentes da AM. Remover
// depois que os boards/listas/membros estiverem confirmados e configurados.
function debugTrelloCreds() {
  return { key: process.env.TRELLO_API_KEY, token: process.env.TRELLO_API_TOKEN };
}

function checkDebugSecret(req: Request): boolean {
  return req.headers.authorization === `Bearer ${process.env.DEBUG_TRELLO_SECRET}`;
}

app.get("/api/debug/trello-boards", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  try {
    const boards = await listMyBoards(debugTrelloCreds());
    res.status(200).json({ ok: true, boards: boards.filter((b) => !b.closed) });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

app.get("/api/debug/trello-boards/:boardId", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  try {
    const creds = debugTrelloCreds();
    const [lists, members] = await Promise.all([
      getLists(creds, req.params.boardId as string),
      getBoardMembers(creds, req.params.boardId as string),
    ]);
    res.status(200).json({ ok: true, lists, members });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// ─── DEBUG TEMPORÁRIO — checar status da instância Z-API da AM ──────
// O client-token é de conta (não por instância) no Z-API — reaproveita o que
// já está configurado pro agente gestao-marketing, já que é a mesma conta.
app.get("/api/debug/zapi-status", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  const instanceId = process.env.AM_OPS_ZAPI_INSTANCE_ID;
  const token = process.env.AM_OPS_ZAPI_TOKEN;
  const clientToken = process.env.GESTAO_MARKETING_ZAPI_CLIENT_TOKEN;
  try {
    const r = await fetch(`https://api.z-api.io/instances/${instanceId}/token/${token}/status`, {
      headers: { "Client-Token": clientToken ?? "" },
    });
    const body = await r.text();
    res.status(200).json({ ok: true, httpStatus: r.status, body });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// ─── DEBUG TEMPORÁRIO — checar status da instância Z-API da Anser ───
// Tenta primeiro o client-token já usado pela AM (caso seja a mesma conta
// Z-API) — se o instance ID/token da Anser forem de outra conta, vai falhar
// com "client-token is not configured" e precisamos do client-token certo.
app.get("/api/debug/anser/zapi-status", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  const instanceId = process.env.ANSER_ZAPI_INSTANCE_ID;
  const token = process.env.ANSER_ZAPI_TOKEN;
  const clientToken = process.env.ANSER_ZAPI_CLIENT_TOKEN || process.env.GESTAO_MARKETING_ZAPI_CLIENT_TOKEN;
  try {
    const r = await fetch(`https://api.z-api.io/instances/${instanceId}/token/${token}/status`, {
      headers: { "Client-Token": clientToken ?? "" },
    });
    const body = await r.text();
    res.status(200).json({ ok: true, httpStatus: r.status, body, usedFallbackClientToken: !process.env.ANSER_ZAPI_CLIENT_TOKEN });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// ─── DEBUG TEMPORÁRIO — garantir que o webhook "ao receber mensagem" da
// instância Z-API da Anser aponta pro nosso endpoint. A Z-API não expõe GET
// pra consultar o valor atual, só PUT pra setar -- então esse endpoint seta
// (idempotente) e devolve a confirmação, em vez de só inspecionar.
app.post("/api/debug/anser/fix-webhook", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  const instanceId = process.env.ANSER_ZAPI_INSTANCE_ID;
  const token = process.env.ANSER_ZAPI_TOKEN;
  const clientToken = process.env.ANSER_ZAPI_CLIENT_TOKEN || process.env.GESTAO_MARKETING_ZAPI_CLIENT_TOKEN;
  const webhookUrl = `https://${req.get("host")}/api/webhook/whatsapp/anser-ops`;
  try {
    const r = await fetch(`https://api.z-api.io/instances/${instanceId}/token/${token}/update-webhook-received`, {
      method: "PUT",
      headers: { "Client-Token": clientToken ?? "", "Content-Type": "application/json" },
      body: JSON.stringify({ value: webhookUrl }),
    });
    const body = await r.text();
    // Zera qualquer filtro de mensagem (ex: FILTER_FROM_GROUP) que possa estar
    // bloqueando grupo ou DM no webhook -- briefing exige monitorar tudo.
    const rf = await fetch(`https://api.z-api.io/instances/${instanceId}/token/${token}/update-filters`, {
      method: "PUT",
      headers: { "Client-Token": clientToken ?? "", "Content-Type": "application/json" },
      body: JSON.stringify({ messageFilters: [] }),
    });
    const filtersBody = await rf.text();
    res.status(200).json({ ok: true, httpStatus: r.status, webhookUrl, body, filtersHttpStatus: rf.status, filtersBody });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// DEBUG TEMPORÁRIO — qual número de WhatsApp está de fato conectado nessa
// instância (investigação 2026-11-17: webhook/filtros configurados certo mas
// mensagem de teste real não chegou -- suspeita de instância/número errado).
app.get("/api/debug/anser/device", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  const instanceId = process.env.ANSER_ZAPI_INSTANCE_ID;
  const token = process.env.ANSER_ZAPI_TOKEN;
  const clientToken = process.env.ANSER_ZAPI_CLIENT_TOKEN || process.env.GESTAO_MARKETING_ZAPI_CLIENT_TOKEN;
  try {
    const r = await fetch(`https://api.z-api.io/instances/${instanceId}/token/${token}/device`, {
      headers: { "Client-Token": clientToken ?? "" },
    });
    const body = await r.text();
    res.status(200).json({ ok: true, httpStatus: r.status, body });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// Lista os grupos de WhatsApp visíveis na instância da Anser, pra decidir
// com o cliente quais entram no monitoramento e quais ficam de fora.
app.get("/api/debug/anser/groups", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  const instanceId = process.env.ANSER_ZAPI_INSTANCE_ID;
  const token = process.env.ANSER_ZAPI_TOKEN;
  const clientToken = process.env.ANSER_ZAPI_CLIENT_TOKEN ?? "";
  try {
    const page = req.query.page ?? "1";
    const r = await fetch(
      `https://api.z-api.io/instances/${instanceId}/token/${token}/chats?page=${page}&pageSize=100`,
      { headers: { "Client-Token": clientToken } }
    );
    const body = await r.json();
    const groups = Array.isArray(body)
      ? body.filter((c: { isGroup?: boolean }) => c.isGroup).map((c: { phone: string; name?: string }) => ({ id: c.phone, name: c.name }))
      : body;
    res.status(200).json({ ok: true, httpStatus: r.status, groups, raw: Array.isArray(body) ? undefined : body });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// ─── AM OPS — agentes da Alana (Gerente/Ronda/Planejamento) ─────────
// Modo dry-run por padrão: só gera e devolve o texto (não envia WhatsApp),
// pra revisar qualidade antes de ativar envio de verdade pra cliente real.
// ?send=true efetivamente manda. Ainda não tem cron automático ligado —
// falta confirmar mapeamento de colaboradoras, definição de "pronto" e os
// números de telefone (ver agents/am-ops/config.ts).
const GERENTE_RUNS: GerenteRun[] = ["abertura", "fechamento", "relatorio-semana", "balanco-semana"];

app.get("/api/debug/am-ops/gerente/:run", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  const run = req.params.run as GerenteRun;
  if (!GERENTE_RUNS.includes(run)) {
    res.status(400).json({ ok: false, error: `run inválido, use um de: ${GERENTE_RUNS.join(", ")}` });
    return;
  }
  try {
    const report = await generateGerenteReport(run);
    if (req.query.send === "true") await sendAmOpsMessage(report);
    res.status(200).json({ ok: true, sent: req.query.send === "true", report });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

app.get("/api/debug/am-ops/ronda", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  try {
    const report = await generateRondaReport();
    if (req.query.send === "true") await sendAmOpsMessage(report);
    res.status(200).json({ ok: true, sent: req.query.send === "true", report });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

app.get("/api/debug/am-ops/planejamento", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  try {
    const report = await generatePlanejamentoReport();
    if (req.query.send === "true") await sendAmOpsMessage(report);
    res.status(200).json({ ok: true, sent: req.query.send === "true", report });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// Envio avulso (texto livre) pros dois números da AM — usado pra pedir
// confirmação de coisas pontuais sem precisar gerar relatório completo.
app.post("/api/debug/am-ops/send-raw", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  const text = (req.body as { text?: string })?.text;
  if (!text) {
    res.status(400).json({ ok: false, error: "corpo precisa ter { text }" });
    return;
  }
  try {
    await sendAmOpsMessage(text);
    res.status(200).json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// Webhook de entrada da instância Z-API da AM — só existe pra garantir o
// filtro: esse número só responde/encaminha pra Alana e Giovanny
// (AM_OPS_ALLOWED_SENDERS), qualquer outro remetente é ignorado em silêncio.
// Configurar na Z-API: https://SEU-DEPLOY.vercel.app/api/webhook/whatsapp/am-ops
app.post("/api/webhook/whatsapp/am-ops", async (req: Request, res: Response) => {
  const payload = req.body as ZApiPayload;
  if (!isValidIncoming(payload)) {
    res.status(200).json({ ok: true });
    return;
  }

  const sender = (payload.participantPhone ?? payload.phone).replace(/\D/g, "");
  if (!AM_OPS_ALLOWED_SENDERS.some((p) => p.replace(/\D/g, "") === sender)) {
    res.status(200).json({ ok: true }); // remetente fora da lista — ignora em silêncio
    return;
  }

  // Por ora os agentes da AM são só de entrega (push), sem comando
  // conversacional — mensagem de remetente permitido só é confirmada, sem resposta.
  res.status(200).json({ ok: true });
});

// Webhook de entrada da instância Z-API da Anser — grupos de cliente
// monitorados (agents/anser-ops/config.ts + tabela anser_groups).
// Configurar na Z-API: https://SEU-DEPLOY.vercel.app/api/webhook/whatsapp/anser-ops
//
// PAUSADO (2026-11-30, pedido explícito do usuário) — reconhece a mensagem
// pra Z-API parar de reenviar, mas não loga nem processa nada enquanto true.
// Pra retomar: mudar pra false, commitar e dar push.
const ANSER_PAUSED = true;
app.post("/api/webhook/whatsapp/anser-ops", async (req: Request, res: Response) => {
  if (ANSER_PAUSED) {
    res.status(200).json({ ok: true, paused: true });
    return;
  }
  const payload = req.body as ZApiPayload;
  // DEBUG TEMPORÁRIO (2026-11-17) — registra toda chamada recebida, antes de
  // qualquer validação, pra investigar por que mensagens reais não estavam
  // chegando no pipeline. Remover depois de confirmar o fluxo real.
  fetch(`${process.env.SUPABASE_URL}/rest/v1/anser_webhook_debug`, {
    method: "POST",
    headers: {
      apikey: process.env.SUPABASE_SECRET_KEY ?? "",
      Authorization: `Bearer ${process.env.SUPABASE_SECRET_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ headers: req.headers, body: req.body }),
  }).catch(() => {});
  if (payload.messageId && isDuplicate(`anser-ops:${payload.messageId}`)) {
    res.status(200).json({ ok: true });
    return;
  }
  try {
    await processAnserIncoming(payload);
  } catch (err) {
    console.error("[anser-ops] erro ao processar mensagem:", (err as Error).message);
  }
  res.status(200).json({ ok: true });
});

// Varredura de SLA (30/60min) — precisa de um gatilho periódico externo (cron
// de verdade ou serviço de ping tipo cron-job.org) chamando esse endpoint a
// cada poucos minutos; sem isso, o alerta de atraso nunca dispara sozinho.
app.get("/api/debug/anser/sweep-sla", async (req: Request, res: Response) => {
  if (!checkDebugSecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }
  if (ANSER_PAUSED) {
    res.status(200).json({ ok: true, paused: true, checked: 0, alertsSent: 0 });
    return;
  }
  try {
    const result = await sweepAnserSla();
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// ─── WHATSAPP (Z-API) — um webhook por agente ─────────────────────
// Na Z-API de cada instância, configure a URL de webhook como:
// https://SEU-DEPLOY.vercel.app/api/webhook/whatsapp/<agentId>
// Precisa vir DEPOIS dos webhooks específicos (am-ops, anser-ops) acima —
// ":agentId" casa com qualquer string, então se viesse antes "sequestrava"
// essas rotas e devolvia 404 "agente não encontrado" pra elas sempre.
app.post("/api/webhook/whatsapp/:agentId", async (req: Request, res: Response) => {
  const agent = await getAgent(req.params.agentId as string);
  if (!agent) {
    res.status(404).json({ ok: false, error: "agente não encontrado" });
    return;
  }

  const payload = req.body as ZApiPayload;
  if (payload.messageId && isDuplicate(`${agent.id}:${payload.messageId}`)) {
    res.status(200).json({ ok: true });
    return;
  }

  // Aguarda processar antes de responder — em serverless não há garantia de que o
  // código após res.json() continue rodando depois da resposta ser enviada.
  try {
    await handleIncomingWhatsApp(agent, payload);
  } catch (err) {
    console.error(`[${agent.id}] erro no webhook WhatsApp:`, (err as Error).message);
  }

  res.status(200).json({ ok: true });
});

// ─── HEALTH ────────────────────────────────────────────────────────
app.get("/api/health", async (_req: Request, res: Response) => {
  const agents = await listEnabledAgents();
  res.status(200).json({
    status: "ok",
    timestamp: new Date().toISOString(),
    agents: agents.map((a) => a.id),
  });
});

export default app;
