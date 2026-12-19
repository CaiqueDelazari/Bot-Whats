const express = require("express");
const QRCode = require("qrcode");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { useAtomicMultiFileAuthState } = require("./auth-state");
const { podarPreKeys } = require("./prekeys");
const {
  makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
} = require("baileys");
const { Boom } = require("@hapi/boom");
const P = require("pino");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3001;
// Pasta raiz das sessões. Na Railway, aponte para um Volume persistente
// (ex: /data) definindo AUTH_DIR — senão os QRs precisam ser reescaneados
// a cada restart. Cada cliente vira uma subpasta dentro daqui.
const AUTH_DIR = process.env.AUTH_DIR || "./auth";
// Token de segurança. Este serviço fica exposto na internet e TODA rota dele é
// operação da loja: enviar mensagem, ler o log, derrubar sessão, abrir o QR de
// pareamento. O token é a única barreira — antes ele era opcional e, sem a
// variável, o bot subia com tudo aberto, em silêncio.
//
// Faltando a variável NÃO abrimos as rotas: sorteamos um token efêmero que
// ninguém conhece, o que na prática tranca o serviço por fora. O bot segue de
// pé de propósito — assim as sessões do WhatsApp continuam conectadas e a
// auto-resposta ao cliente continua funcionando, que é o que não depende de
// ninguém autenticar. Só o que vem de fora (as lojas mandando pedido) fica
// bloqueado até a variável ser configurada.
//
// A alternativa, derrubar o processo, tirava tudo do ar e ainda punha o Railway
// em ciclo de restart — caro demais para uma variável esquecida.
const BOT_TOKEN = process.env.BOT_TOKEN || crypto.randomBytes(32).toString("hex");
if (!process.env.BOT_TOKEN) {
  console.error(
    "[bot] BOT_TOKEN não configurado — rotas TRANCADAS com um token aleatório."
  );
  console.error(
    "      As lojas NÃO conseguem enviar mensagem até você definir a variável."
  );
  console.error(
    "      Defina BOT_TOKEN no Railway e o MESMO valor em WHATSAPP_BOT_TOKEN nas lojas (Vercel)."
  );
  console.error(
    "      Gere um valor aleatório longo: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\""
  );
}
// Tempo mínimo (minutos) entre auto-respostas para o MESMO contato, para não
// responder toda mensagem numa conversa. 0 = responde sempre. Padrão: 6h.
const COOLDOWN_MIN = Number(process.env.AUTOREPLY_COOLDOWN_MIN ?? 360);
// Número (com DDI, só dígitos) que recebe os avisos de sessão com problema.
// Ex: ALERT_TO="5514999999999". Vazio = não avisa ninguém.
const ALERT_TO = String(process.env.ALERT_TO || "").replace(/\D/g, "");

// Uma sessão por cliente/número. sessionId -> { sock, isConnected, lastQR }
const sessions = new Map();
// Pre-keys que o Baileys gerou por sessão desde o boot (ver prekeys.js).
const preKeysGeradas = new Map();
// Última auto-resposta por contato: "sessionId:jid" -> timestamp.
const lastReply = new Map();

// Buffer de debug em memória (últimas N linhas) — exposto em GET /debug pra
// diagnosticar à distância sem precisar dos logs do Railway.
//
// O buffer sozinho não bastava: ele é pequeno e some no restart. Numa noite de
// 01/08 uma loja movimentada encheu as 200 linhas e empurrou pra fora todo o
// rastro da OUTRA loja, que era justamente a que tinha quebrado — e o restart
// que veio depois levou o resto. Ficamos sem como investigar o incidente.
// Agora cada linha também vai pra um arquivo no Volume, que sobrevive a
// restart e não é disputado entre as sessões. Em GET /debug/arquivo.
const debugLog = [];
const LOG_PATH = path.join(AUTH_DIR, "debug.log");
const LOG_MAX_BYTES = Number(process.env.LOG_MAX_MB || 5) * 1024 * 1024;

function appendLogFile(line) {
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    // Rotação simples: ao estourar, vira .1 (só um histórico) e recomeça. Sem
    // isso o arquivo cresce pra sempre e um dia enche o disco do Volume.
    let size = 0;
    try { size = fs.statSync(LOG_PATH).size; } catch {}
    if (size > LOG_MAX_BYTES) {
      try { fs.renameSync(LOG_PATH, `${LOG_PATH}.1`); } catch {}
    }
    fs.appendFileSync(LOG_PATH, line + "\n");
  } catch {
    // Log é diagnóstico: se o disco falhar, o bot segue atendendo.
  }
}

function dbg(line) {
  // Data completa no arquivo (um log que atravessa dias precisa dela); no
  // buffer da tela fica só a hora, que é como sempre foi lido.
  const now = new Date().toISOString();
  debugLog.push(`${now.slice(11, 19)} ${line}`);
  if (debugLog.length > 200) debugLog.shift();
  appendLogFile(`${now.slice(0, 19).replace("T", " ")} ${line}`);
  console.log(line);
}

// Extrai o texto de uma mensagem, lidando com os vários invólucros do WhatsApp
// (efêmera, ver-uma-vez, legenda de imagem/vídeo, respostas de botão/lista).
function extractText(message) {
  if (!message) return "";
  const m =
    message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message.documentWithCaptionMessage?.message ||
    message;
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    m.templateButtonReplyMessage?.selectedDisplayText ||
    ""
  );
}

// Mensagem que uma pessoa mandou de verdade, mesmo sem texto. Antes a
// auto-resposta exigia texto, e cliente novo que chegava com áudio ("oi, tem
// horário hoje?") ficava sem resposta -- na barbearia é o jeito mais comum de
// puxar conversa (Riady, 02/12/2026). Continua fora o que não é mensagem de
// gente: reação, enquete, mensagem de protocolo (apagar, editar, chaves).
const TIPOS_DE_CLIENTE = [
  "audioMessage",
  "imageMessage",
  "videoMessage",
  "ptvMessage",
  "documentMessage",
  "stickerMessage",
  "contactMessage",
  "contactsArrayMessage",
  "locationMessage",
  "liveLocationMessage",
];
function temConteudoDeCliente(message) {
  if (!message) return false;
  const m =
    message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message.documentWithCaptionMessage?.message ||
    message;
  return TIPOS_DE_CLIENTE.some((k) => m[k]);
}

// Mantém só letras, números, hífen e underscore — evita path traversal.
function sanitize(id) {
  return String(id || "").replace(/[^a-zA-Z0-9_-]/g, "");
}

// Config de auto-resposta por sessão (salva em disco, junto do Volume).
function configPath(sessionId) {
  return path.join(AUTH_DIR, `${sessionId}.config.json`);
}
function getConfig(sessionId) {
  try {
    return JSON.parse(fs.readFileSync(configPath(sessionId), "utf8"));
  } catch {
    return { autoReplyEnabled: false, autoReplyMessage: "" };
  }
}
function saveConfig(sessionId, cfg) {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.writeFileSync(configPath(sessionId), JSON.stringify(cfg, null, 2));
}

// ── Versão do protocolo do WhatsApp Web ─────────────────────────────────────
// Era buscada A CADA startSession. Duas armadilhas nisso:
//  1. `fetchLatestBaileysVersion()` NÃO propaga erro de rede: no catch ele
//     devolve a versão embutida na lib com `isLatest:false`, calado. Como o bot
//     ignorava esse campo, uma sessão que subiu durante uma oscilação de rede
//     passava a rodar num protocolo DIFERENTE das outras — no mesmo processo,
//     sem nada no log dizendo isso.
//  2. Reconexão do watchdog re-buscava a versão. Uma sessão que reconectasse
//     depois de a WhatsApp publicar uma versão nova ficava dessincronizada das
//     demais sem ninguém ter mexido em nada.
// Agora é buscada UMA vez, no boot, e compartilhada por todas as sessões. Dá
// pra fixar com WA_VERSION="2.3000.1023223821" se uma versão nova quebrar algo.
//
// O cache guarda a PROMESSA, não o valor resolvido. Guardando o valor, o
// restoreSessions() do boot chamava startSession() de todas as sessões em
// sequência e cada uma passava pelo `if` antes de a primeira busca terminar —
// resultado: N buscas em paralelo, que é exatamente o que isso veio evitar.
// Com a promessa, quem chega depois espera a mesma busca.
let waVersionPromise = null;
function getWAVersion() {
  if (!waVersionPromise) waVersionPromise = resolveWAVersion();
  return waVersionPromise;
}

// ── Versão recusada (code=405) ──────────────────────────────────────────────
// Buscar só no boot tem o avesso: quando a WhatsApp aposenta a versão, TODAS
// as sessões caem com 405 e ficam reconectando a cada 30s com a mesma versão
// recusada — para sempre, sem gerar QR, até alguém reiniciar o bot. Foi o que
// derrubou barbearias e restaurantes juntos em 30/11/2026, às 21h20, com o bot
// no ar havia 7 dias; só voltou com restart manual no Railway.
//
// Agora o 405 joga fora a versão guardada, e a próxima reconexão busca a atual.
// Várias sessões caem no mesmo segundo, então a busca tem intervalo mínimo:
// as outras reaproveitam a promessa da primeira. Se a busca falhar (devolve o
// fallback embutido, `isLatest:false`), mantém a versão que já tinha — o
// fallback é a da lib, quase sempre mais velha ainda. Com WA_VERSION fixada,
// não mexe: quem fixou decidiu.
const CODE_VERSAO_RECUSADA = 405;
const REBUSCA_VERSAO_MIN_MS = 5 * 60 * 1000;
let versaoBuscadaEm = 0;

function versaoRecusada(sessionId) {
  if (String(process.env.WA_VERSION || "").trim()) return;
  if (Date.now() - versaoBuscadaEm < REBUSCA_VERSAO_MIN_MS) return;
  versaoBuscadaEm = Date.now();
  const anterior = waVersionPromise;
  dbg(`[${sessionId}] ⚠️ WhatsApp recusou a versão (code=405) — buscando a atual`);
  waVersionPromise = (async () => {
    const velha = anterior ? await anterior.catch(() => null) : null;
    try {
      const { version, isLatest } = await fetchLatestBaileysVersion();
      if (isLatest || !velha) {
        dbg(`Versão do WhatsApp Web: ${version.join(".")} (rebuscada após 405)`);
        return version;
      }
    } catch {}
    dbg(`⚠️ Rebusca da versão falhou — mantendo ${velha.join(".")}`);
    return velha;
  })();
}

async function resolveWAVersion() {
  versaoBuscadaEm = Date.now();
  const pin = String(process.env.WA_VERSION || "").trim();
  if (pin) {
    const parts = pin.split(".").map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite)) {
      dbg(`Versão do WhatsApp Web FIXADA por WA_VERSION: ${parts.join(".")}`);
      return parts;
    }
    dbg(`⚠️ WA_VERSION inválida ("${pin}") — ignorando e buscando a atual.`);
  }
  const { version, isLatest } = await fetchLatestBaileysVersion();
  dbg(
    `Versão do WhatsApp Web: ${version.join(".")} ` +
      (isLatest ? "(buscada agora)" : "⚠️ (FALLBACK embutido — a busca falhou)")
  );
  return version;
}

// ── Fila offline: pedir lote até o fim ──────────────────────────────────────
// Ao conectar, o WhatsApp entrega o que ficou acumulado em lotes de 100, um
// por pedido `offline_batch`. O Baileys (até 7.0.0) pede UM lote e nunca mais:
// se havia mais de 100 itens, o servidor segura o resto — inclusive o que
// chega ao vivo. A sessão parece conectada e envia, mas não recebe nada; cada
// reconexão lê só mais um lote, entregue como "append" (que a auto-resposta
// ignora). Bug aberto em WhiskeySockets/Baileys#2954.
//
// Foi o que aconteceu em 02/12/2026: depois de um dia fora pelo 405, as
// sessões voltaram com centenas de itens pendentes (status, grupos, recibos).
// A partir das 8h50 nenhuma recebia mais mensagem; o Riady chegou a reler o QR.
//
// Aqui repetimos o que o PR #2926 faz dentro da lib, sem tocar nela: a cada
// 100 stanzas offline, e a cada 10s enquanto o `<ib><offline>` final não
// chega, pede mais um lote. O primeiro pedido continua sendo o da própria lib.
const LOTE_OFFLINE = 100;
const REPEDIR_LOTE_MS = 10_000;

function drenarFilaOffline(sessionId, sock) {
  const ws = sock.ws;
  if (!ws?.on || typeof sock.sendNode !== "function") return;
  let recebidos = 0;
  let lotes = 1; // o primeiro é da lib
  let fim = false;
  let timer = null;
  const sessaoTrocada = () => sessions.get(sessionId)?.sock !== sock;
  const parar = () => {
    fim = true;
    if (timer) clearInterval(timer);
    timer = null;
  };
  const pedirLote = async () => {
    if (fim || sessaoTrocada()) return parar();
    recebidos = 0;
    lotes++;
    try {
      await sock.sendNode({
        tag: "ib",
        attrs: {},
        content: [{ tag: "offline_batch", attrs: { count: String(LOTE_OFFLINE) } }],
      });
    } catch {}
  };

  ws.on("frame", (frame) => {
    if (fim || !frame || frame instanceof Uint8Array || frame.attrs?.offline === undefined) return;
    if (++recebidos >= LOTE_OFFLINE) void pedirLote();
  });
  ws.on("CB:ib,,offline_preview", () => {
    if (timer) clearInterval(timer);
    timer = setInterval(() => void pedirLote(), REPEDIR_LOTE_MS);
  });
  ws.on("CB:ib,,offline", (node) => {
    const qtd = node?.content?.find?.((c) => c.tag === "offline")?.attrs?.count;
    if (lotes > 1) dbg(`[${sessionId}] fila offline drenada em ${lotes} lotes (${qtd ?? "?"} itens)`);
    parar();
  });
  ws.on("close", parar);
}

async function startSession(sessionId) {
  let session = sessions.get(sessionId);
  // Já está rodando OU em pleno processo de subir um socket: não cria outro.
  // Dois sockets com a mesma credencial = "conflito" pro WhatsApp, que desloga
  // o aparelho. Esse guard (junto com o teardown no "close") é o que evita o
  // ciclo de deslogamento.
  if (session?.sock || session?.connecting) return session;
  if (!session) {
    session = {
      sock: null,
      isConnected: false,
      lastQR: null,
      connecting: false,
      retries: 0,
      watchdogStrikes: 0, // reconexões seguidas do watchdog que não resolveram
    };
    sessions.set(sessionId, session);
  }
  session.connecting = true;

  const authPath = path.join(AUTH_DIR, sessionId);
  let state, saveCreds;
  const version = await getWAVersion();
  // Removida (POST /remover) enquanto esperava: não sobe socket nem recria a pasta.
  if (sessions.get(sessionId) !== session) return session;
  try {
    ({ state, saveCreds } = await useAtomicMultiFileAuthState(authPath, (l) => dbg(`[${sessionId}] ${l}`)));
  } catch (err) {
    // Falha ao iniciar (ex.: sem rede): libera o guard e tenta de novo depois.
    session.connecting = false;
    const delay = Math.min(30000, 2000 * 2 ** (session.retries || 0));
    session.retries = (session.retries || 0) + 1;
    console.error(`[${sessionId}] erro ao iniciar (${err.message}), tentando em ${Math.round(delay / 1000)}s...`);
    setTimeout(() => reiniciarSeAindaExiste(sessionId, session), delay);
    return session;
  }
  if (sessions.get(sessionId) !== session) return session;
  // O Baileys só se explica pelo logger, e silencioso ninguém via a geração de
  // pre-keys que encheu o Volume. Daqui só sai o que é de pre-key: o motivo de
  // upload no login vai pro dbg; os uploads de rotina (5 por vez, o tempo
  // todo) só somam no contador, que aparece no resumo da limpeza a cada hora —
  // senão inundavam o buffer do /debug e empurravam pra fora o resto.
  const logger = P({ level: "info" }, {
    write(linha) {
      if (!/pre-?key/i.test(linha)) return;
      let o;
      try { o = JSON.parse(linha); } catch { return; }
      // Cada tentativa (inclusive as de retry) gera um lote novo de chaves.
      if (o.msg === "uploading pre-keys") {
        preKeysGeradas.set(sessionId, (preKeysGeradas.get(sessionId) || 0) + (o.count || 0));
      } else if (/^Uploading PreKeys due to|pre-keys found on server/.test(o.msg || "")) {
        dbg(`[${sessionId}] baileys: ${o.msg}`);
      }
    },
  });

  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      // Cache das chaves de sinal: menos erros de descriptografia e instabilidade.
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger,
    // Identidade de navegador FIXA — o WhatsApp reconhece sempre o mesmo
    // aparelho a cada reconexão, em vez de tratar como dispositivo novo.
    browser: Browsers.ubuntu("Chrome"),
    // Não rouba a presença "online" do celular (evita briga de presença).
    markOnlineOnConnect: false,
    keepAliveIntervalMs: 25000,
    // Não baixar o histórico inteiro (anos de conversa) continua sendo o certo.
    syncFullHistory: false,
    // ...MAS é obrigatório passar esta função junto. O Socket/index.js do
    // Baileys sobrescreve o padrão da lib (`() => true`) por
    // `() => !!syncFullHistory` quando a gente não passa a nossa — ou seja,
    // com syncFullHistory:false ele passa a REJEITAR todo history sync,
    // inclusive o INITIAL_BOOTSTRAP, por onde chega o estado inicial dos chats.
    // Aceitar os tipos de sync não baixa histórico. Responder mensagem velha
    // não é risco: a auto-resposta exige type "notify", e histórico não vem
    // como notify.
    shouldSyncHistoryMessage: () => true,
  });
  session.sock = sock;
  session.connecting = false;

  // Falha ao gravar a credencial (ex.: Volume cheio) não pode virar rejeição
  // solta: no Node 20 isso derruba o processo e todas as lojas juntas. A
  // gravação é atômica, então o creds.json anterior continua valendo; aqui só
  // registra e tenta abrir espaço para a próxima.
  sock.ev.on("creds.update", () => {
    saveCreds().catch((err) => {
      dbg(`[${sessionId}] ⚠️ não gravou creds.json: ${err.code || err.message}`);
      if (err.code === "ENOSPC") liberarEspaco("disco cheio ao gravar credencial", true);
    });
  });
  drenarFilaOffline(sessionId, sock);

  // ── Batimento de recebimento (é o que alimenta o watchdog) ───────────────
  // QUALQUER evento vindo do WhatsApp conta como "a sessão ainda ouve". Antes
  // só messages.upsert contava, e isso dava falso positivo em série: numa loja
  // parada não chega mensagem nenhuma por 15min e a sessão saudável levava
  // reconexão à toa — de novo e de novo, a noite inteira. Recibos de entrega,
  // presença ("digitando..."), updates de chat e sincronizações chegam MUITO
  // mais que mensagens, então isso é um batimento honesto.
  function markRecv() {
    session.lastRecv = Date.now();
    session.watchdogStrikes = 0; // ouviu de verdade: zera a escalada
    // Voltou a ouvir: limpa o estado de alarme pra que uma próxima queda
    // avise de novo em vez de ficar em silêncio achando que já avisou.
    if (session.desistiu) {
      session.desistiu = false;
      alertasEnviados.delete(sessionId);
      dbg(`[${sessionId}] ✅ voltou a receber`);
    }
  }
  for (const evt of [
    "messages.update",
    "messages.reaction",
    "message-receipt.update",
    "presence.update",
    "chats.upsert",
    "chats.update",
    "chats.delete",
    "contacts.upsert",
    "contacts.update",
    "groups.update",
    "group-participants.update",
    "messaging-history.set",
    "blocklist.set",
    "blocklist.update",
    "call",
  ]) {
    sock.ev.on(evt, markRecv);
  }

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      session.lastQR = qr;
      // Hora em que este QR nasceu. O WhatsApp troca o código a cada ~20s e o
      // anterior morre na hora; sem esta marca não havia como saber se o que
      // está guardado ainda vale. Ver QR_TTL_MS.
      session.lastQRAt = Date.now();
      console.log(`[${sessionId}] QR Code gerado — abra /connect/${sessionId} para escanear`);
    }

    if (connection === "close") {
      session.isConnected = false;
      session.sock = null;
      // O QR morre junto com o socket que o emitiu. Guardá-lo era o que fazia a
      // tela de pareamento mostrar, por minutos a fio, um código que o celular
      // recusava com "verifique sua conexão" — e ninguém entendia por quê.
      session.lastQR = null;
      session.lastQRAt = 0;
      // Desliga de vez o socket morto: sem isso, eventos atrasados dele
      // disparam reconexões paralelas e viram socket duplicado (= logout).
      try { sock.ev.removeAllListeners(); } catch {}
      try { sock.end?.(); } catch {}

      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.log(`[${sessionId}] logout de verdade. Limpando credenciais — reescaneie em /connect/${sessionId}`);
        sessions.delete(sessionId);
        try { fs.rmSync(authPath, { recursive: true, force: true }); } catch {}
      } else {
        if (code === CODE_VERSAO_RECUSADA) versaoRecusada(sessionId);
        // Reconexão com backoff exponencial (2s, 4s, 8s… teto 30s) para não
        // martelar o servidor do WhatsApp numa queda transitória.
        const delay = Math.min(30000, 2000 * 2 ** (session.retries || 0));
        session.retries = (session.retries || 0) + 1;
        console.log(`[${sessionId}] conexão caiu (code=${code}), reconectando em ${Math.round(delay / 1000)}s...`);
        setTimeout(() => reiniciarSeAindaExiste(sessionId, session), delay);
      }
    }

    if (connection === "open") {
      session.isConnected = true;
      session.lastQR = null;
      session.retries = 0;
      // Zera o batimento ao conectar: dá a janela cheia do watchdog antes de
      // considerar a sessão surda (e evita reconexão em loop se seguir surda).
      session.lastRecv = Date.now();
      console.log(`[${sessionId}] ✅ conectado ao WhatsApp!`);
    }
  });

  // Auto-resposta: quando um cliente manda mensagem, responde com o link/cardápio.
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    markRecv();
    const cfg = getConfig(sessionId);
    for (const msg of messages) {
      const jid = msg.key?.remoteJid || "";
      const text = extractText(msg.message);
      // Log de TUDO que chega — é o que permite diagnosticar via /debug.
      dbg(
        `[${sessionId}] upsert type=${type} from=${jid} fromMe=${!!msg.key?.fromMe} ` +
          `hasMsg=${!!msg.message} keys=${msg.message ? Object.keys(msg.message).join(",") : "-"} ` +
          `text="${text.slice(0, 40)}"`
      );

      if (type !== "notify") continue; // histórico/sincronização: não responde
      if (!cfg.autoReplyEnabled || !cfg.autoReplyMessage) {
        dbg(`[${sessionId}] skip: auto-resposta desligada`);
        continue;
      }
      if (msg.key?.fromMe) continue; // mensagem minha
      if (jid.endsWith("@g.us")) continue; // grupo
      if (jid === "status@broadcast") continue; // status
      if (!text && !temConteudoDeCliente(msg.message)) {
        dbg(`[${sessionId}] skip: sem conteúdo (tipo não suportado)`);
        continue;
      }

      // Cooldown: não responde o mesmo contato de novo dentro da janela.
      const key = `${sessionId}:${jid}`;
      const now = Date.now();
      if (COOLDOWN_MIN > 0) {
        const last = lastReply.get(key) || 0;
        if (now - last < COOLDOWN_MIN * 60 * 1000) {
          dbg(`[${sessionId}] skip: cooldown ativo para ${jid}`);
          continue;
        }
      }
      lastReply.set(key, now);

      try {
        await sock.sendMessage(jid, { text: cfg.autoReplyMessage });
        dbg(`[${sessionId}] ✅ auto-resposta ENVIADA para ${jid}`);
      } catch (err) {
        dbg(`[${sessionId}] ❌ erro na auto-resposta: ${err.message}`);
      }
    }
  });

  return session;
}

// Religação agendada (backoff). Só vale para a MESMA sessão que agendou: se ela
// foi removida, ou trocada por um /reset, o timer antigo não ressuscita nada.
// Antes, uma sessão sem uso que alguém apagasse voltava sozinha em até 30s.
function reiniciarSeAindaExiste(sessionId, session) {
  if (sessions.get(sessionId) === session) startSession(sessionId);
}

// Ao iniciar, reconecta automaticamente todas as sessões já salvas no disco.
function restoreSessions() {
  if (!fs.existsSync(AUTH_DIR)) return;
  const dirs = fs
    .readdirSync(AUTH_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  for (const id of dirs) {
    console.log(`Restaurando sessão salva: ${id}`);
    startSession(id);
  }
}

// Normaliza telefone brasileiro e resolve o JID real (trata o 9º dígito).
async function resolveJid(sock, phone) {
  let digits = String(phone).replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length <= 11) digits = "55" + digits; // adiciona código do Brasil
  const results = await sock.onWhatsApp(digits);
  const hit = results?.[0];
  return hit?.exists ? hit.jid : null;
}

// ── Pesquisa de satisfação (agendada) ─────────────────────────────────────
// O site chama /schedule-survey ao criar o pedido; o bot envia a mensagem X
// minutos depois (padrão 1h30). A fila é gravada no AUTH_DIR (Volume da
// Railway), então sobrevive a restart/deploy. É por sessão: cada pedido guarda
// de qual cliente (session) a pesquisa deve sair.
const SURVEY_DELAY_MIN = Number(process.env.SURVEY_DELAY_MIN || 90); // 1h30
const SURVEY_MAX_LATE_MS =
  Number(process.env.SURVEY_MAX_LATE_MIN || 180) * 60 * 1000;
const SURVEY_FILE = path.join(AUTH_DIR, "surveys.json");

let pendingSurveys = [];        // [{ session, phone, orderId, message, dueAt }]
const surveyTimers = new Map(); // orderId -> handle do setTimeout

function loadSurveys() {
  try {
    const data = JSON.parse(fs.readFileSync(SURVEY_FILE, "utf8"));
    pendingSurveys = Array.isArray(data) ? data : [];
  } catch {
    pendingSurveys = [];
  }
}

function saveSurveys() {
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    fs.writeFileSync(SURVEY_FILE, JSON.stringify(pendingSurveys, null, 2));
  } catch (err) {
    console.error("[survey] erro ao salvar:", err.message);
  }
}

function removeSurvey(orderId) {
  pendingSurveys = pendingSurveys.filter((s) => s.orderId !== orderId);
  saveSurveys();
  const t = surveyTimers.get(orderId);
  if (t) { clearTimeout(t); surveyTimers.delete(orderId); }
}

async function sendSurvey(sv) {
  let session = sessions.get(sv.session);
  if (!session) session = await startSession(sv.session);
  // Sessão ainda não conectada → mantém na fila e tenta de novo em 1 min.
  if (!session.isConnected || !session.sock) {
    surveyTimers.set(sv.orderId, setTimeout(() => sendSurvey(sv), 60 * 1000));
    return;
  }
  try {
    const jid = await resolveJid(session.sock, sv.phone);
    if (jid) {
      await session.sock.sendMessage(jid, { text: sv.message });
      dbg(`[${sv.session}] pesquisa enviada para ${jid} (pedido ${sv.orderId})`);
    } else {
      dbg(`[${sv.session}] pesquisa não enviada: ${sv.phone} sem WhatsApp`);
    }
  } catch (err) {
    dbg(`[${sv.session}] erro ao enviar pesquisa: ${err.message}`);
  } finally {
    removeSurvey(sv.orderId);
  }
}

function scheduleSurvey(sv) {
  const delay = sv.dueAt - Date.now();
  if (delay <= 0) {
    // Passou da hora (bot ficou offline). Envia se não atrasou demais; senão
    // descarta, pra não mandar pesquisa em hora estranha.
    if (Date.now() - sv.dueAt > SURVEY_MAX_LATE_MS) removeSurvey(sv.orderId);
    else sendSurvey(sv);
    return;
  }
  surveyTimers.set(sv.orderId, setTimeout(() => sendSurvey(sv), delay));
}

// ── Rotas ────────────────────────────────────────────────────────────────

// Verifica o token. As lojas mandam no header; as telas de operação (QR, log,
// health) são abertas no navegador, onde não dá pra mandar header — por isso
// vale também como ?token=. Comparação em tempo constante.
function checkToken(req) {
  const auth = req.headers.authorization || "";
  const doHeader = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const recebido = doHeader || String(req.query.token || "");
  if (recebido.length !== BOT_TOKEN.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(recebido), Buffer.from(BOT_TOKEN));
  } catch {
    return false;
  }
}

// ── /health: única rota antes do portão ─────────────────────────────────────
//
// Fica aberta porque quem consulta é o healthcheck da plataforma, que não tem
// como mandar header nem token. Com ela atrás do portão o Railway levava 401,
// marcava o serviço como não-saudável e reiniciava o container — derrubando a
// sessão do WhatsApp de todas as lojas de tempos em tempos.
//
// Sem token o corpo é só sinal de vida: quantidade de sessões e quantas estão
// conectadas. Nada que identifique loja ou cliente. Com token válido (o mesmo
// `?token=` que já se usava no navegador) devolve o detalhe de sempre.
app.get("/health", (req, res) => {
  const now = Date.now();
  const lista = [...sessions.entries()];

  if (!checkToken(req)) {
    return res.json({
      ok: true,
      uptimeMin: Math.round(process.uptime() / 60),
      sessoes: lista.length,
      conectadas: lista.filter(([, s]) => s.isConnected).length,
    });
  }

  res.json({
    ok: true,
    uptimeMin: Math.round(process.uptime() / 60),
    watchdog: {
      janelaMin: WATCHDOG_STALE_MS / 60000,
      checaCadaMin: WATCHDOG_EVERY_MS / 60000,
      maxTentativas: WATCHDOG_MAX_STRIKES,
      avisaEm: ALERT_TO ? `${ALERT_TO.slice(0, 4)}…${ALERT_TO.slice(-4)}` : "(ALERT_TO não configurado)",
    },
    sessoes: lista.map(([id, s]) => ({
      id,
      conectada: Boolean(s.isConnected),
      recebeuHaMin: s.lastRecv ? Math.round((now - s.lastRecv) / 60000) : null,
      tentativasWatchdog: s.watchdogStrikes || 0,
      aguardandoQR: qrValido(s),
      // true = watchdog esgotou reconexão e resync; só resta /reset + QR
      precisaQR: Boolean(s.desistiu),
    })),
  });
});

// Link temporário de pareamento (criado em /qr-link, que exige token). A chave
// longa e aleatória é a credencial: só mostra o QR daquela sessão, e só até vencer.
const LINK_QR_MIN = 10;
const linksQR = new Map(); // chave -> { sessionId, vence }
app.get("/qr/:chave", async (req, res) => {
  const link = linksQR.get(String(req.params.chave || ""));
  res.set("Cache-Control", "no-store").set("Referrer-Policy", "no-referrer").set("X-Robots-Tag", "noindex");
  if (!link || link.vence < Date.now()) {
    if (link) linksQR.delete(String(req.params.chave));
    return res.status(410).send(
      `<html><body style="font-family:sans-serif;text-align:center;padding:40px">
       <h2>Este link venceu</h2><p>Peça um link novo para quem cuida do sistema.</p></body></html>`
    );
  }
  return paginaConectar(link.sessionId, res);
});

// Portão único: fora do /health acima, nada neste serviço é público. Antes só
// /config, /send e /schedule-survey checavam o token — /debug, /reset,
// /reconnect, /resync, /status, /connect e a home ficavam abertos, o que
// deixava qualquer um ler o log (telefone e mensagem de cliente), derrubar a
// sessão de todas as lojas ou abrir o QR de pareamento. O gate cobre toda rota
// declarada abaixo dele.
app.use((req, res, next) => {
  if (checkToken(req)) return next();
  res.status(401).type("text/plain").send("Não autorizado");
});

// Lê a config de auto-resposta de uma sessão.
app.get("/config/:sessionId", (req, res) => {
  if (!checkToken(req)) return res.status(401).json({ error: "Não autorizado" });
  const sessionId = sanitize(req.params.sessionId);
  res.json(getConfig(sessionId));
});

// Define a auto-resposta. Body: { autoReplyEnabled, autoReplyMessage }
app.post("/config/:sessionId", (req, res) => {
  if (!checkToken(req)) return res.status(401).json({ error: "Não autorizado" });
  const sessionId = sanitize(req.params.sessionId);
  if (!sessionId) return res.status(400).json({ error: "Sessão inválida" });
  const cfg = {
    autoReplyEnabled: Boolean(req.body.autoReplyEnabled),
    autoReplyMessage: String(req.body.autoReplyMessage || ""),
  };
  saveConfig(sessionId, cfg);
  res.json({ ok: true, config: cfg });
});

// Envio de mensagem. Body: { session, phone, message }
app.post("/send", async (req, res) => {
  if (!checkToken(req)) {
    return res.status(401).json({ error: "Não autorizado" });
  }

  const sessionId = sanitize(req.body.session);
  const { phone, message } = req.body;
  if (!sessionId || !phone || !message) {
    return res.status(400).json({ error: "session, phone e message são obrigatórios" });
  }

  let session = sessions.get(sessionId);
  if (!session) session = await startSession(sessionId);

  if (!session.isConnected || !session.sock) {
    return res
      .status(503)
      .json({ error: `Sessão "${sessionId}" não conectada. Abra /connect/${sessionId}` });
  }

  try {
    const jid = await resolveJid(session.sock, phone);
    if (!jid) {
      console.log(`[${sessionId}] número sem WhatsApp ou inválido: ${phone}`);
      return res.status(404).json({ error: "Número não encontrado no WhatsApp" });
    }
    await session.sock.sendMessage(jid, { text: message });
    console.log(`[${sessionId}] mensagem enviada para ${jid}`);
    res.json({ ok: true });
  } catch (err) {
    console.error(`[${sessionId}] erro ao enviar:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// Agendar pesquisa de satisfação. Body: { session, phone, orderId, message, delayMin? }
// O site compõe a mensagem (sabe o nome do restaurante) e o bot só segura o
// tempo e envia. delayMin é opcional (padrão SURVEY_DELAY_MIN = 90 = 1h30).
app.post("/schedule-survey", (req, res) => {
  if (!checkToken(req)) return res.status(401).json({ error: "Não autorizado" });
  const sessionId = sanitize(req.body.session);
  const { phone, orderId, message } = req.body;
  const delayMin =
    Number(req.body.delayMin) > 0 ? Number(req.body.delayMin) : SURVEY_DELAY_MIN;
  if (!sessionId || !phone || !orderId || !message) {
    return res
      .status(400)
      .json({ error: "session, phone, orderId e message são obrigatórios" });
  }
  // Evita agendar o mesmo pedido duas vezes.
  if (pendingSurveys.some((s) => s.orderId === String(orderId))) {
    return res.json({ ok: true, already: true });
  }
  const sv = {
    session: sessionId,
    phone: String(phone),
    orderId: String(orderId),
    message: String(message),
    dueAt: Date.now() + delayMin * 60 * 1000,
  };
  pendingSurveys.push(sv);
  saveSurveys();
  scheduleSurvey(sv);
  dbg(`[${sessionId}] pesquisa agendada p/ ${phone} em ${delayMin}min (pedido ${orderId})`);
  res.json({ ok: true });
});

// Debug: últimas linhas de log em memória (pra diagnosticar à distância).
app.get("/debug", (req, res) => {
  res.type("text/plain").send(debugLog.join("\n") || "(sem eventos ainda)");
});

// Log persistido no Volume — sobrevive a restart e não é disputado entre as
// sessões. ?linhas=N pega só o fim; ?sessao=xxx filtra uma loja.
app.get("/debug/arquivo", (req, res) => {
  const limite = Math.min(Number(req.query.linhas) || 500, 5000);
  const sessao = sanitize(req.query.sessao || "");
  let texto = "";
  for (const p of [`${LOG_PATH}.1`, LOG_PATH]) {
    try { texto += fs.readFileSync(p, "utf8"); } catch {}
  }
  if (!texto) return res.type("text/plain").send("(arquivo de log ainda vazio)");
  let linhas = texto.split("\n").filter(Boolean);
  if (sessao) linhas = linhas.filter((l) => l.includes(`[${sessao}]`));
  res.type("text/plain").send(linhas.slice(-limite).join("\n") || "(nada com esse filtro)");
});

// Reset: força re-pareamento. Desloga de verdade, apaga as credenciais
// quebradas e sobe a sessão limpa pra gerar um QR novo. Usar quando a sessão
// fica "zumbi" (envia mas não recebe). Redireciona pro QR.
app.get("/reset/:sessionId", async (req, res) => {
  const sessionId = sanitize(req.params.sessionId);
  if (!sessionId) return res.status(400).send("Sessão inválida");
  const session = sessions.get(sessionId);
  try { await session?.sock?.logout?.(); } catch {}
  try { session?.sock?.ev?.removeAllListeners?.(); } catch {}
  try { session?.sock?.end?.(); } catch {}
  sessions.delete(sessionId);
  try { fs.rmSync(path.join(AUTH_DIR, sessionId), { recursive: true, force: true }); } catch {}
  dbg(`[${sessionId}] RESET manual — credenciais apagadas, gerando QR novo`);
  startSession(sessionId);
  res.send(
    `<html><head><meta http-equiv="refresh" content="3;url=/connect/${sessionId}"></head>
     <body style="font-family:sans-serif;text-align:center;padding:40px">
     <h2>Sessão "${sessionId}" resetada 🔄</h2>
     <p>Indo pro QR Code novo... escaneie com o WhatsApp do Mets.</p>
     <p><a href="/connect/${sessionId}">Clique aqui se não redirecionar</a></p>
     </body></html>`
  );
});

// Espaço do Volume por sessão. O Railway avisa "volume quase cheio" sem dizer
// de quem é; sem isto a limpeza seria no chute.
// `bytes` é o conteúdo; `ocupado` é o que o disco gasta de verdade (blocos).
// A diferença importa aqui: o Baileys grava dezenas de milhares de arquivos de
// poucos bytes, e cada um come um bloco inteiro. Em 10/10 eram 29 MB de
// conteúdo ocupando ~300 MB do Volume.
function tamanhoDe(p) {
  const st = fs.statSync(p);
  const ocupadoDe = (s) => (s.blocks != null ? s.blocks * 512 : s.size);
  if (!st.isDirectory()) return { bytes: st.size, ocupado: ocupadoDe(st), arquivos: 1 };
  let bytes = 0, ocupado = ocupadoDe(st), arquivos = 0;
  for (const nome of fs.readdirSync(p)) {
    const sub = tamanhoDe(path.join(p, nome));
    bytes += sub.bytes;
    ocupado += sub.ocupado;
    arquivos += sub.arquivos;
  }
  return { bytes, ocupado, arquivos };
}

// "session-5514...json" -> "session"; "creds.json" -> "creds". É o tipo que
// decide o que pode ser apagado sem QR (ver resyncSession).
const TIPOS_BAILEYS = /^(creds|pre-key|session|sender-key-memory|sender-key|app-state-sync-key|app-state-sync-version|lid-mapping|device-list|tctoken|identity-key)/;
function tipoDoArquivo(nome) {
  return nome.match(TIPOS_BAILEYS)?.[1] || nome.replace(/\.json$/, "").replace(/-.*$/, "");
}

app.get("/disco", (req, res) => {
  const mb = (b) => Math.round((b / 1048576) * 10) / 10;
  let itens = [];
  try {
    itens = fs.readdirSync(AUTH_DIR).map((nome) => {
      const p = path.join(AUTH_DIR, nome);
      const t = tamanhoDe(p);
      const s = sessions.get(nome);
      const item = {
        nome,
        mb: mb(t.bytes),
        ocupadoMb: mb(t.ocupado),
        arquivos: t.arquivos,
        sessao: s ? (s.isConnected ? "conectada" : "desconectada") : "-",
      };
      if (fs.statSync(p).isDirectory()) {
        const porTipo = {};
        for (const f of fs.readdirSync(p)) {
          const tt = tamanhoDe(path.join(p, f));
          const k = tipoDoArquivo(f);
          porTipo[k] = porTipo[k] || { arquivos: 0, ocupadoMb: 0 };
          porTipo[k].arquivos += tt.arquivos;
          porTipo[k].ocupadoMb += tt.ocupado / 1048576;
        }
        for (const v of Object.values(porTipo)) v.ocupadoMb = Math.round(v.ocupadoMb * 10) / 10;
        item.porTipo = porTipo;
      }
      return item;
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  itens.sort((a, b) => b.ocupadoMb - a.ocupadoMb);
  let volume = null;
  try {
    const f = fs.statfsSync(AUTH_DIR);
    volume = { totalMb: mb(f.blocks * f.bsize), livreMb: mb(f.bavail * f.bsize) };
  } catch {}
  res.json({
    volume,
    totalMb: mb(itens.reduce((s, i) => s + i.mb * 1048576, 0)),
    ocupadoMb: mb(itens.reduce((s, i) => s + i.ocupadoMb * 1048576, 0)),
    itens,
  });
});

// Remove uma sessão DE VEZ: desliga, apaga credencial e config, e não recria.
// O /reset não serve pra isso — ele sobe a sessão de novo na hora — e toda
// pasta que sobra no Volume volta a cada restart (restoreSessions), presa num
// ciclo de QR que ninguém vai escanear.
//
// POST, para nenhum navegador/prévia de link disparar por engano. E recusa
// sessão CONECTADA: a remoção é para lixo, nunca para uma loja em uso; para
// trocar o número de uma loja ativa o caminho continua sendo o /reset.
app.post("/remover/:sessionId", (req, res) => {
  const sessionId = sanitize(req.params.sessionId);
  if (!sessionId) return res.status(400).json({ error: "Sessão inválida" });
  const session = sessions.get(sessionId);
  if (session?.isConnected) {
    return res.status(409).json({ error: `"${sessionId}" está conectada — não removo sessão em uso` });
  }
  const authPath = path.join(AUTH_DIR, sessionId);
  if (!session && !fs.existsSync(authPath) && !fs.existsSync(configPath(sessionId))) {
    return res.status(404).json({ error: "Sessão não existe" });
  }
  // Sai do mapa ANTES de derrubar o socket: o timer de religação e o
  // startSession em andamento conferem o mapa e desistem.
  sessions.delete(sessionId);
  if (session) {
    try { session.sock?.ev?.removeAllListeners?.(); } catch {}
    try { session.sock?.end?.(); } catch {}
  }
  for (const [k, v] of linksQR) if (v.sessionId === sessionId) linksQR.delete(k);
  alertasEnviados.delete(sessionId);
  try { fs.rmSync(authPath, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(configPath(sessionId), { force: true }); } catch {}
  dbg(`[${sessionId}] REMOVIDA via /remover — credencial e config apagadas, não volta no restart`);
  res.json({ ok: true, removida: sessionId });
});

// Reconexão NÃO-destrutiva: recria o socket com a MESMA credencial, sem QR e
// sem perder conversa. É o primeiro socorro pra sessão surda (connected:true
// mas não recebe) — na maioria das vezes o socket é que morreu em silêncio, e
// isso resolve. Só se ISSO não resolver é que o caso vira /reset + QR (aí o
// problema é o pareamento). Sem essa rota, a única saída manual era o /reset,
// que apaga credencial e obriga a reescanear à toa.
app.get("/reconnect/:sessionId", (req, res) => {
  const sessionId = sanitize(req.params.sessionId);
  if (!sessionId) return res.status(400).send("Sessão inválida");
  if (!sessions.has(sessionId)) return res.status(404).send("Sessão não existe");
  softReconnect(sessionId, "reconexão manual pedida via /reconnect");
  // Zera a escalada: é uma tentativa humana, não conta como strike do watchdog.
  const session = sessions.get(sessionId);
  if (session) session.watchdogStrikes = 0;
  res.type("text/plain").send(
    `Sessão "${sessionId}" reconectando com a mesma credencial (sem QR).\n` +
      `Acompanhe em /health e /debug.`
  );
});

// Saúde das sessões: mostra há quanto tempo cada uma recebeu ALGO. É o que o
// /debug não conta — o batimento (markRecv) inclui recibos e presença, que não
// são logados. "recebeuHaMin" alto numa sessão connected = sessão surda.
// Refaz as sessões de criptografia mantendo o pareamento — sem QR.
// Degrau entre /reconnect (não cura surdez) e /reset (exige o celular).
app.get("/resync/:sessionId", (req, res) => {
  const sessionId = sanitize(req.params.sessionId);
  if (!sessions.has(sessionId)) return res.status(404).send("Sessão não encontrada");
  const apagados = resyncSession(sessionId, "pedido manual via /resync");
  const session = sessions.get(sessionId);
  if (session) { session.watchdogStrikes = 0; session.desistiu = false; }
  alertasEnviados.delete(sessionId);
  res.send(
    `<html><body style="font-family:sans-serif;padding:40px">
     <h2>Sessão "${sessionId}" — resync 🔄</h2>
     <p>${apagados} sessões de criptografia apagadas. O pareamento foi mantido: <b>não precisa escanear QR</b>.</p>
     <p>Elas se refazem sozinhas conforme as mensagens chegam. Acompanhe em
        <a href="/health">/health</a> — o <code>recebeuHaMin</code> tem que voltar a zerar.</p>
     </body></html>`
  );
});

// Status de uma sessão (JSON).
app.get("/status/:sessionId", (req, res) => {
  const sessionId = sanitize(req.params.sessionId);
  const session = sessions.get(sessionId);
  res.json({ session: sessionId, connected: Boolean(session?.isConnected) });
});

// ── Sessões em JSON, para quem tem tela própria ─────────────────────────────
// /connect/:id devolve uma página HTML: serve para o dono abrir no navegador,
// mas não para outro sistema desenhar a conexão dentro da tela dele. O ERP
// mostra o QR no painel do próprio cliente, então precisa do dado cru.
//
// A página HTML continua igual — quem já usa não muda nada.

/** Retrato de uma sessão no vocabulário de quem consome, com o QR já pronto. */
// Validade do QR. O WhatsApp rotaciona o código a cada ~20s; damos folga para
// cobrir o intervalo entre a geração e a tela do dono, mas nem perto dos
// minutos que o código ficava guardado antes.
const QR_TTL_MS = Number(process.env.QR_TTL_SEG || 45) * 1000;

/** O QR guardado ainda vale? Código vencido é pior que nenhum: o celular
 *  recusa com "verifique sua conexão" e a pessoa culpa o telefone. */
function qrValido(session) {
  if (!session?.lastQR) return false;
  return Date.now() - (session.lastQRAt || 0) < QR_TTL_MS;
}

async function retratoDaSessao(sessionId) {
  const session = sessions.get(sessionId);
  if (session?.isConnected) {
    return {
      status: "conectado",
      qrcode: "",
      // `id` do Baileys vem como "5514999990000:12@s.whatsapp.net".
      numero: String(session.sock?.user?.id || "").split(/[:@]/)[0],
    };
  }
  if (qrValido(session)) {
    return {
      status: "aguardando_leitura",
      qrcode: await QRCode.toDataURL(session.lastQR, { width: 300 }),
      numero: "",
    };
  }
  return { status: "desconectado", qrcode: "", numero: "" };
}

/** Espera o QR nascer, porque ele não vem junto com o socket.
 *
 * `startSession` devolve assim que cria o socket, mas o QR chega depois, num
 * evento do Baileys — alguns segundos. Sem esta espera, quem chamou recebia
 * "desconectado" no primeiro pedido e concluía que a conexão falhou.
 */
async function esperarQR(sessionId, limiteMs = 12000) {
  const fim = Date.now() + limiteMs;
  while (Date.now() < fim) {
    const session = sessions.get(sessionId);
    // Espera um QR que ainda valha. Aceitar qualquer `lastQR` fazia esta função
    // devolver na hora o código do ciclo anterior, já vencido.
    if (session?.isConnected || qrValido(session)) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  return retratoDaSessao(sessionId);
}

app.get("/api/sessoes/:sessionId", async (req, res) => {
  const sessionId = sanitize(req.params.sessionId);
  if (!sessionId) return res.status(400).json({ error: "Sessão inválida" });
  try {
    res.json(await retratoDaSessao(sessionId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/sessoes/:sessionId/conectar", async (req, res) => {
  const sessionId = sanitize(req.params.sessionId);
  if (!sessionId) return res.status(400).json({ error: "Sessão inválida" });
  try {
    const session = sessions.get(sessionId);
    if (!session?.sock) await startSession(sessionId);
    res.json(await esperarQR(sessionId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Página para conectar uma sessão (mostra o QR Code).
app.get("/connect/:sessionId", async (req, res) => {
  const sessionId = sanitize(req.params.sessionId);
  if (!sessionId) return res.status(400).send("Sessão inválida");
  return paginaConectar(sessionId, res);
});

async function paginaConectar(sessionId, res) {

  let session = sessions.get(sessionId);
  if (!session?.sock) session = await startSession(sessionId);

  if (session.isConnected) {
    return res.send(
      `<html><body style="font-family:sans-serif;text-align:center;padding:40px">
       <h2>✅ "${sessionId}" conectado ao WhatsApp</h2>
       <p>Tudo certo! As mensagens automáticas estão funcionando.</p>
       </body></html>`
    );
  }
  if (!qrValido(session)) {
    return res.send(
      `<html><head><meta http-equiv="refresh" content="3"></head>
       <body style="font-family:sans-serif;text-align:center;padding:40px">
       <h2>Gerando QR Code de "${sessionId}"...</h2>
       <p>Aguarde alguns segundos. A página atualiza sozinha.</p>
       </body></html>`
    );
  }
  try {
    const dataUrl = await QRCode.toDataURL(session.lastQR, { width: 300 });
    res.send(
      `<html><head><meta http-equiv="refresh" content="20"></head>
       <body style="font-family:sans-serif;text-align:center;padding:40px">
       <h2>Conectar "${sessionId}"</h2>
       <p>WhatsApp → Aparelhos conectados → Conectar um aparelho</p>
       <img src="${dataUrl}" alt="QR Code" />
       <p style="color:#888">A página atualiza sozinha quando conectar.</p>
       </body></html>`
    );
  } catch (err) {
    res.status(500).send("Erro ao gerar QR Code");
  }
}

// Link temporário de pareamento: só o QR de UMA sessão, vence em 10 min.
// Serve para mandar a quem está com o celular da loja — o /connect pede o
// BOT_TOKEN, que abre todas as lojas e não pode sair daqui. Gerado com token.
app.get("/qr-link/:sessionId", (req, res) => {
  const sessionId = sanitize(req.params.sessionId);
  if (!sessionId) return res.status(400).json({ error: "Sessão inválida" });
  const chave = crypto.randomBytes(24).toString("hex");
  const vence = Date.now() + LINK_QR_MIN * 60e3;
  for (const [k, v] of linksQR) if (v.vence < Date.now()) linksQR.delete(k);
  linksQR.set(chave, { sessionId, vence });
  const base = `${req.headers["x-forwarded-proto"] || req.protocol}://${req.headers.host}`;
  res.json({ url: `${base}/qr/${chave}`, sessionId, venceEm: new Date(vence).toISOString() });
});

// Página inicial: lista as sessões e o estado de cada uma.
app.get("/", (req, res) => {
  const rows = [...sessions.entries()]
    .map(
      ([id, s]) =>
        `<tr><td>${id}</td><td>${s.isConnected ? "✅ conectado" : "⚠️ desconectado"}</td>
         <td><a href="/connect/${id}">conectar</a></td></tr>`
    )
    .join("");
  res.send(
    `<html><body style="font-family:sans-serif;padding:40px">
     <h2>Bot WhatsApp — sessões</h2>
     <p>Para conectar um cliente novo, abra <code>/connect/ID-DO-CLIENTE</code></p>
     <table border="1" cellpadding="8" style="border-collapse:collapse">
       <tr><th>Sessão</th><th>Status</th><th></th></tr>
       ${rows || '<tr><td colspan="3">Nenhuma sessão ativa</td></tr>'}
     </table>
     </body></html>`
  );
});

// ── Watchdog: recupera sessão "surda/zumbi" sozinho, sem QR ────────────────
// O pior modo de falha do Baileys: a sessão fica connected:true, ainda ENVIA,
// mas para de RECEBER — o socket morreu em silêncio e o "close" nunca dispara,
// então nada reconecta e a loja fica horas sem o bot até alguém perceber.
//
// Detectamos pelo tempo desde o último evento RECEBIDO (session.lastRecv, ver
// markRecv). Passou do limite → derruba e reconecta com a MESMA credencial (sem
// QR, sem perder conversa). Sondas ativas (onWhatsApp) NÃO servem de teste:
// passam mesmo com a sessão surda.
//
// Duas travas contra o watchdog virar o próprio problema — porque reconectar em
// loop com a mesma credencial é justamente o caminho pro WhatsApp deslogar o
// aparelho:
//  1. Janela larga (45min). A janela antiga de 15min disparava em loja parada,
//     reconectando sessão saudável a cada 16min a noite toda.
//  2. Escalada + desistência. O lastRecv reseta ao reconectar, então sem isso a
//     sessão surda de verdade era reconectada para sempre, num ciclo fixo. Cada
//     tentativa frustrada alarga a janela; depois de MAX_STRIKES o watchdog para
//     e avisa que o caso é de /reset + QR (problema de pareamento, não de socket).
const WATCHDOG_STALE_MS = Number(process.env.WATCHDOG_STALE_MIN || 45) * 60 * 1000;
const WATCHDOG_EVERY_MS = Number(process.env.WATCHDOG_EVERY_MIN || 2) * 60 * 1000;
const WATCHDOG_MAX_STRIKES = Number(process.env.WATCHDOG_MAX_STRIKES || 3);

// ── Aviso no WhatsApp quando uma sessão dá problema ────────────────────────
// A falha mais cara não é a sessão cair: é ninguém ficar sabendo. Em 01/08 uma
// loja ficou 2h sem receber e outra 8h — as duas descobertas por reclamação de
// cliente, muito depois. O watchdog já detectava e escrevia no /debug, que
// ninguém lê. Aqui ele passa a avisar de verdade, usando qualquer sessão
// saudável pra mandar a mensagem (o problema é de uma sessão, não do bot).
const alertasEnviados = new Map(); // sessionId -> timestamp do último aviso
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;

async function alertar(sessionId, texto) {
  dbg(`[${sessionId}] 🚨 ALERTA: ${texto}`);
  if (!ALERT_TO) return;
  // Não repetir o mesmo alarme a cada tique do watchdog.
  const ultimo = alertasEnviados.get(sessionId) || 0;
  if (Date.now() - ultimo < ALERT_COOLDOWN_MS) return;

  // Manda por uma sessão que esteja ouvindo de verdade — uma sessão surda até
  // consegue enviar, mas se ela for a quebrada é melhor não depender dela.
  const agora = Date.now();
  const remetente = [...sessions.entries()].find(
    ([id, s]) =>
      id !== sessionId && s.isConnected && s.sock &&
      s.lastRecv && agora - s.lastRecv < WATCHDOG_STALE_MS
  );
  if (!remetente) {
    dbg(`[${sessionId}] ⚠️ sem sessão saudável pra enviar o alerta — só ficou no log`);
    return;
  }
  try {
    await remetente[1].sock.sendMessage(`${ALERT_TO}@s.whatsapp.net`, {
      text: `🚨 *Bot WhatsApp*\n\nSessão *${sessionId}*: ${texto}`,
    });
    alertasEnviados.set(sessionId, Date.now());
    dbg(`[${sessionId}] alerta enviado via ${remetente[0]}`);
  } catch (err) {
    dbg(`[${sessionId}] ⚠️ falhou ao enviar alerta: ${err.message}`);
  }
}

// ── Resync: reconstrói as sessões de cripto SEM perder o pareamento ────────
// Degrau que faltava entre /reconnect (fraco: recarrega as mesmas sessões
// quebradas, já provou não resolver a surdez) e /reset (forte demais: apaga a
// credencial e exige reescanear o QR com o celular da loja).
//
// O useMultiFileAuthState guarda cada coisa num arquivo: creds.json é o
// pareamento, e session-*/sender-key-* são as sessões de criptografia por
// contato. Dá pra apagar só estas últimas — o pareamento fica de pé, nada de
// QR. Elas se refazem sozinhas quando a próxima mensagem chega, ainda mais com
// o enableAutoSessionRecreation do Baileys 7 (ligado por padrão), que já recria
// sessão quebrada ao falhar a decifragem.
//
// Não mexe em pre-key-* nem app-state-sync-*: as pre-keys já foram publicadas
// no servidor e apagá-las quebraria quem as usasse.
function resyncSession(sessionId, motivo) {
  const authPath = path.join(AUTH_DIR, sessionId);
  let apagados = 0;
  try {
    for (const f of fs.readdirSync(authPath)) {
      if (/^(session-|sender-key-)/.test(f)) {
        try { fs.unlinkSync(path.join(authPath, f)); apagados++; } catch {}
      }
    }
  } catch (err) {
    dbg(`[${sessionId}] resync falhou ao ler ${authPath}: ${err.message}`);
    return 0;
  }
  dbg(`[${sessionId}] RESYNC (${motivo}) — ${apagados} sessões de cripto apagadas, credencial mantida (sem QR)`);

  const session = sessions.get(sessionId);
  if (session) {
    const old = session.sock;
    session.sock = null;
    session.isConnected = false;
    session.connecting = false;
    try { old?.ev?.removeAllListeners?.(); } catch {}
    try { old?.end?.(); } catch {}
  }
  startSession(sessionId);
  return apagados;
}

// ── Limpeza do Volume ───────────────────────────────────────────────────────
// Em 16/12/2026 o Volume chegou a 99%, o bot caiu com ENOSPC duas vezes e três
// lojas perderam o pareamento. O /disco já mostrava o espaço, mas ninguém o
// abria; a limpeza tem que ser sozinha.
//
// O que cresce sem parar são arquivos de criptografia de poucos bytes, cada um
// comendo um bloco inteiro do disco:
//  - sender-key-*@g.us: chaves de GRUPO. O bot ignora grupo (não responde nem
//    envia), então apagar não tira nada de quem usa. Se chegar mensagem do
//    grupo de novo, o WhatsApp manda a chave outra vez.
//  - session-*: uma por aparelho de cada cliente que já conversou. A de quem não
//    fala há muito tempo pode sair: na próxima mensagem a sessão se refaz
//    sozinha (o mesmo que o /resync faz, só que para todas).
//  - pre-key-*: só as órfãs — de credencial anterior ou fora do lote que o
//    servidor ainda pode entregar. A regra e os prazos estão em prekeys.js.
// Nunca mexe em creds.json, app-state-sync-* nem em config.
const LIMPEZA_DIAS = Number(process.env.LIMPEZA_DIAS || 30);
const LIMPEZA_AGRESSIVA_DIAS = 2;
const LIVRE_MINIMO_MB = Number(process.env.LIVRE_MINIMO_MB || 50);
const LIMPEZA_CADA_MS = 60 * 60 * 1000;

function livreMb() {
  try {
    const f = fs.statfsSync(AUTH_DIR);
    return Math.round((f.bavail * f.bsize) / 1048576);
  } catch {
    return null;
  }
}

let limpandoDesde = 0;
function liberarEspaco(motivo, agressivo = false) {
  // Várias sessões batem no ENOSPC no mesmo segundo: uma limpeza basta.
  if (Date.now() - limpandoDesde < 60 * 1000) return;
  limpandoDesde = Date.now();
  const antes = livreMb();
  if (!agressivo && antes != null && antes < LIVRE_MINIMO_MB) agressivo = true;
  const limiteMs = (agressivo ? LIMPEZA_AGRESSIVA_DIAS : LIMPEZA_DIAS) * 24 * 60 * 60 * 1000;
  const agora = Date.now();
  let grupo = 0, velhas = 0, preKeys = 0;
  let dirs = [];
  try {
    dirs = fs.readdirSync(AUTH_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return;
  }
  for (const d of dirs) {
    const pasta = path.join(AUTH_DIR, d.name);
    // Pre-keys órfãs: a maior parte do Volume (ver prekeys.js).
    try {
      const r = podarPreKeys(pasta);
      preKeys += r.velhas + r.outraCredencial;
    } catch {}
    let arquivos = [];
    try { arquivos = fs.readdirSync(pasta); } catch { continue; }
    for (const f of arquivos) {
      const p = path.join(pasta, f);
      if (/^sender-key(-memory)?-.*@g\.us/.test(f)) {
        try { fs.unlinkSync(p); grupo++; } catch {}
        continue;
      }
      if (f.startsWith("session-")) {
        try {
          if (agora - fs.statSync(p).mtimeMs > limiteMs) { fs.unlinkSync(p); velhas++; }
        } catch {}
      }
    }
  }
  if (agressivo) {
    try { fs.rmSync(`${LOG_PATH}.1`, { force: true }); } catch {}
  }
  dbg(
    `🧹 limpeza do Volume (${motivo}): ${preKeys} pre-keys órfãs, ${grupo} chaves de grupo e ` +
      `${velhas} sessões paradas há +${agressivo ? LIMPEZA_AGRESSIVA_DIAS : LIMPEZA_DIAS} dias apagadas. ` +
      `Livre: ${antes ?? "?"} MB → ${livreMb() ?? "?"} MB`
  );
  if (preKeysGeradas.size) {
    const porLoja = [...preKeysGeradas].map(([s, n]) => `${s}=${n}`).join(", ");
    dbg(`🔑 pre-keys geradas pelo Baileys desde o boot: ${porLoja}`);
  }
}

function softReconnect(sessionId, reason) {
  const session = sessions.get(sessionId);
  if (!session) return;
  dbg(`[${sessionId}] watchdog: ${reason} — reconectando sem QR`);
  const old = session.sock;
  // Desarma o socket surdo ANTES de recriar: sem removeAllListeners, um "close"
  // atrasado dele dispararia uma segunda reconexão (socket duplicado = logout).
  session.sock = null;
  session.isConnected = false;
  session.connecting = false;
  try { old?.ev?.removeAllListeners?.(); } catch {}
  try { old?.end?.(); } catch {}
  // Conta a tentativa. Só zera quando algo REALMENTE chegar (markRecv) — o
  // "open" da reconexão não vale como prova de que a sessão voltou a ouvir.
  session.watchdogStrikes = (session.watchdogStrikes || 0) + 1;
  startSession(sessionId);
}

// Escada de recuperação, do mais leve pro mais pesado. Antes o watchdog só
// sabia reconectar — e reconectar nunca curou a surdez (provado nas duas
// paradas de 01/08: 3 tentativas na espeto-na-brasa, nenhuma resolveu). Aí ele
// desistia escrevendo uma linha no /debug que ninguém lia.
//
//   1..N-1  reconexão simples (resolve queda de rede, que é o caso comum)
//   N       resync: apaga as sessões de cripto, mantém o pareamento (sem QR)
//   > N     desiste de agir sozinho e AVISA — só resta /reset + QR
function watchdogTick() {
  const now = Date.now();
  for (const [sessionId, session] of sessions.entries()) {
    if (!session.isConnected || !session.sock) continue; // só as "conectadas"
    const last = session.lastRecv || 0;
    if (!last) continue;
    const strikes = session.watchdogStrikes || 0;
    const paradaMin = Math.round((now - last) / 60000);

    // A janela cresce a cada tentativa frustrada (45min, 90min, 135min...): se
    // reconectar não resolveu, insistir no mesmo ritmo só machuca a credencial.
    if (now - last <= WATCHDOG_STALE_MS * (strikes + 1)) continue;

    if (strikes < WATCHDOG_MAX_STRIKES - 1) {
      softReconnect(
        sessionId,
        `sem receber nada há ${paradaMin}min (tentativa ${strikes + 1}/${WATCHDOG_MAX_STRIKES})`
      );
    } else if (strikes === WATCHDOG_MAX_STRIKES - 1) {
      // Reconectar já não resolveu: o problema não é o socket. Antes de exigir
      // o celular, tenta refazer as sessões de criptografia.
      session.watchdogStrikes = strikes + 1;
      resyncSession(sessionId, `sem receber nada há ${paradaMin}min, reconexão não resolveu`);
      alertar(
        sessionId,
        `parou de receber há ${paradaMin}min. Reconectar não resolveu — refazendo as ` +
          `sessões de criptografia (sem QR). Confira em /health se volta a receber.`
      );
    } else if (!session.desistiu) {
      // Marca pra avisar uma vez só; o cooldown do alertar() cobre o resto.
      session.desistiu = true;
      alertar(
        sessionId,
        `parou de receber há ${paradaMin}min e não voltou nem com reconexão nem com ` +
          `resync. Precisa de /reset/${sessionId} e reescanear o QR no celular da loja.`
      );
    }
  }
}

// Um erro solto não pode derrubar todas as lojas. Em 16/12/2026 um ENOSPC sem
// tratamento matou o processo duas vezes, e cada queda no meio de uma gravação
// era uma chance de perder credencial. Erro de disco: registra, limpa e segue.
// Qualquer outro erro inesperado continua derrubando (estado desconhecido), e o
// Railway sobe de novo.
process.on("unhandledRejection", (err) => {
  dbg(`⚠️ rejeição sem tratamento: ${err?.code || ""} ${err?.message || err}`);
  if (err?.code === "ENOSPC") liberarEspaco("disco cheio", true);
});
process.on("uncaughtException", (err) => {
  dbg(`⚠️ exceção sem tratamento: ${err?.code || ""} ${err?.message || err}`);
  if (err?.code === "ENOSPC") return liberarEspaco("disco cheio", true);
  console.error(err);
  process.exit(1);
});

app.listen(PORT, () => {
  console.log(`Bot rodando na porta ${PORT}`);
  // Limpa ANTES de subir as sessões: com o disco cheio, a primeira gravação de
  // cada uma já falharia.
  liberarEspaco("boot");
  setInterval(() => liberarEspaco("rotina"), LIMPEZA_CADA_MS);
  restoreSessions();
  // Recarrega as pesquisas de satisfação pendentes e reprograma os envios.
  loadSurveys();
  for (const sv of pendingSurveys) scheduleSurvey(sv);
  // Liga o watchdog de sessão surda.
  setInterval(watchdogTick, WATCHDOG_EVERY_MS);
  // Via dbg (não console.log) pra config efetiva aparecer no /debug: se houver
  // uma variável antiga no Railway sobrescrevendo o padrão, dá pra ver daqui.
  dbg(
    `Watchdog ativo: checa a cada ${WATCHDOG_EVERY_MS / 60000}min; ` +
      `reconecta sessão sem receber há +${WATCHDOG_STALE_MS / 60000}min; ` +
      `desiste após ${WATCHDOG_MAX_STRIKES} tentativas.`
  );
});
