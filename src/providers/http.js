// Requisição com novas tentativas para falhas passageiras: erro de rede (DNS, conexão
// recusada, timeout) e respostas 429/5xx. Outros status voltam como vieram.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DELAYS = [2000, 6000]; // espera antes da 2ª e da 3ª tentativa

export async function fetchWithRetry(client, url, init) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await client.fetch(url, init);
      if ((res.status === 429 || res.status >= 500) && attempt < DELAYS.length) {
        await sleep(DELAYS[attempt]);
        continue;
      }
      return res;
    } catch (err) {
      if (attempt >= DELAYS.length) throw err;
      await sleep(DELAYS[attempt]);
    }
  }
}
