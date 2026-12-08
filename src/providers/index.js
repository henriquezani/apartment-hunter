// Cada provider exporta `search(config)` e devolve uma lista normalizada de anúncios.
// Para adicionar um novo site, crie um arquivo aqui e registre-o abaixo.
// A ordem é a prioridade na deduplicação: um anúncio repetido fica com a fonte que vem
// primeiro, e as cópias das fontes seguintes são escondidas (ver dedupe no runner).
import * as vivareal from './vivareal.js';
import * as quintoandar from './quintoandar.js';

export const providers = { vivareal, quintoandar };
