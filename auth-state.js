// Auth state em arquivos, como o useMultiFileAuthState do Baileys, com uma
// diferença que custou três lojas em 16/12/2026: a gravação é ATÔMICA.
//
// O da lib grava com writeFile direto no creds.json. writeFile trunca o arquivo
// antes de escrever; com o Volume cheio (ENOSPC) a escrita falha e o creds.json
// fica vazio. No boot seguinte o readData engole o erro de JSON, devolve null, e
// a lib cria uma credencial NOVA em silêncio — ou seja, pede QR. Foi o que
// aconteceu às 11:58 e às 13:39: o disco encheu, o processo caiu e voltou com
// espeto-na-brasa, barb-riady e frigideira pedindo QR.
//
// Aqui cada arquivo é escrito num temporário e só então renomeado por cima do
// original. Se faltar espaço, quem falha é o temporário; o arquivo de antes fica
// intacto. E um creds.json ilegível não vira credencial nova calada: é guardado
// à parte e avisado no log.
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { BufferJSON, initAuthCreds, proto } = require("baileys");

// Uma fila por arquivo: leituras e escritas do mesmo arquivo não se cruzam.
const filas = new Map();
function naFila(arquivo, tarefa) {
  const anterior = filas.get(arquivo) || Promise.resolve();
  const atual = anterior.then(tarefa, tarefa);
  const guardada = atual.catch(() => {});
  filas.set(arquivo, guardada);
  guardada.then(() => {
    if (filas.get(arquivo) === guardada) filas.delete(arquivo);
  });
  return atual;
}

let seqTmp = 0;
async function gravarAtomico(arquivo, conteudo) {
  const tmp = `${arquivo}.tmp-${process.pid}-${++seqTmp}`;
  try {
    await fsp.writeFile(tmp, conteudo);
    await fsp.rename(tmp, arquivo);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

const nomeDoArquivo = (file) => file?.replace(/\//g, "__")?.replace(/:/g, "-");

/**
 * @param {string} folder pasta da sessão
 * @param {(linha: string) => void} [log]
 */
async function useAtomicMultiFileAuthState(folder, log = console.log) {
  const caminho = (file) => path.join(folder, nomeDoArquivo(file));

  const writeData = (data, file) => {
    const p = caminho(file);
    return naFila(p, () => gravarAtomico(p, JSON.stringify(data, BufferJSON.replacer)));
  };

  const readData = async (file) => {
    const p = caminho(file);
    try {
      return await naFila(p, async () =>
        JSON.parse(await fsp.readFile(p, { encoding: "utf-8" }), BufferJSON.reviver)
      );
    } catch {
      return null;
    }
  };

  const removeData = (file) => {
    const p = caminho(file);
    return naFila(p, () => fsp.unlink(p).catch(() => {}));
  };

  const info = await fsp.stat(folder).catch(() => null);
  if (info && !info.isDirectory()) {
    throw new Error(`${folder} existe e não é pasta`);
  }
  if (!info) await fsp.mkdir(folder, { recursive: true });

  // Temporários que sobraram de uma queda no meio da escrita.
  for (const f of await fsp.readdir(folder).catch(() => [])) {
    if (f.includes(".tmp-")) await fsp.unlink(path.join(folder, f)).catch(() => {});
  }

  const credsPath = caminho("creds.json");
  let creds = await readData("creds.json");
  if (!creds && fs.existsSync(credsPath)) {
    // Existe, mas não abre: nunca trocar por uma credencial nova sem deixar
    // rastro. Guarda o arquivo para análise e avisa que a sessão vai pedir QR.
    const guardado = `${credsPath}.ilegivel-${Date.now()}`;
    try { fs.renameSync(credsPath, guardado); } catch {}
    log(
      `⚠️ ${folder}: creds.json ilegível (guardado em ${path.basename(guardado)}). ` +
        `A sessão vai precisar de QR novo.`
    );
  }
  if (!creds) creds = initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}.json`);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tarefas = [];
          for (const categoria in data) {
            for (const id in data[categoria]) {
              const value = data[categoria][id];
              const file = `${categoria}-${id}.json`;
              tarefas.push(value ? writeData(value, file) : removeData(file));
            }
          }
          await Promise.all(tarefas);
        },
      },
    },
    saveCreds: () => writeData(creds, "creds.json"),
  };
}

module.exports = { useAtomicMultiFileAuthState, gravarAtomico };
