// Poda de pre-keys que o Baileys deixa para trás.
//
// Pre-key é uma chave de uso único que o bot publica no servidor do WhatsApp:
// quem vai falar com a loja pela primeira vez (ou refazer a sessão) pega uma de
// lá. O Baileys repõe o estoque do servidor de 5 em 5 e guarda cada uma num
// arquivo pre-key-<id>.json, mas só apaga o arquivo quando a mensagem que usou
// a chave chega e é decifrada. As que o servidor entregou e nunca voltaram
// ficam no disco para sempre.
//
// Em 19/12/2026 isso era ~70% do Volume: 27.907 pre-keys na origens-do-chefe,
// 22.735 na frigideira (6.247 geradas em 3 dias), cada uma comendo um bloco de
// 4 KB. Além disso, as três lojas que reescanearam o QR em 16/12 carregavam
// ~30 mil pre-keys da credencial ANTERIOR, que não serviam pra nada.
//
// Regra (só lê o nextPreKeyId do creds.json; nunca mexe nele):
//  - id >= nextPreKeyId: é de uma credencial anterior (o contador recomeça no
//    QR novo). Sai depois de 1 dia — a folga cobre a fração de segundo entre
//    o Baileys gravar a chave nova e gravar o creds.json.
//  - id < nextPreKeyId - 1000: velha. O servidor só guarda o lote mais recente
//    (o Baileys repõe quando ele cai para 5), então as 1000 mais novas cobrem
//    com folga tudo que ainda pode ser entregue. Sai depois de 2 dias: uma
//    chave entregue é usada em segundos, e os 2 dias cobrem até a mensagem que
//    ficou na fila enquanto o bot estava fora.
// Se mesmo assim chegar uma mensagem com chave apagada, o Baileys pede reenvio
// (retry receipt) já mandando chaves novas, e a conversa segue.
const fs = require("fs");
const path = require("path");

const DIA_MS = 24 * 60 * 60 * 1000;
const PADRAO = {
  manter: 1000,
  idadeMinMs: 2 * DIA_MS,
  idadeMinOutraCredencialMs: 1 * DIA_MS,
};

function podarPreKeys(pasta, opcoes = {}) {
  const { manter, idadeMinMs, idadeMinOutraCredencialMs } = { ...PADRAO, ...opcoes };
  const agora = opcoes.agora ?? Date.now();

  let next;
  try {
    next = JSON.parse(fs.readFileSync(path.join(pasta, "creds.json"), "utf-8")).nextPreKeyId;
  } catch {
    return { velhas: 0, outraCredencial: 0, pulou: "creds.json ilegível" };
  }
  if (!Number.isInteger(next) || next < 1) {
    return { velhas: 0, outraCredencial: 0, pulou: "nextPreKeyId inválido" };
  }

  const corte = next - manter;
  let velhas = 0;
  let outraCredencial = 0;
  let arquivos = [];
  try { arquivos = fs.readdirSync(pasta); } catch {}
  for (const f of arquivos) {
    const m = /^pre-key-(\d+)\.json$/.exec(f);
    if (!m) continue;
    const id = Number(m[1]);
    const p = path.join(pasta, f);
    let idade;
    try { idade = agora - fs.statSync(p).mtimeMs; } catch { continue; }
    try {
      if (id >= next) {
        if (idade > idadeMinOutraCredencialMs) { fs.unlinkSync(p); outraCredencial++; }
      } else if (id < corte && idade > idadeMinMs) {
        fs.unlinkSync(p);
        velhas++;
      }
    } catch {}
  }
  return { velhas, outraCredencial, next };
}

module.exports = { podarPreKeys };
