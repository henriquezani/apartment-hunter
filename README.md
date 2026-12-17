# 🏠 Apartment Hunter

Automatiza a procura de apartamentos. Você cria **configurações de busca** (cidade, faixa de preço, tipo, quartos, características) e o sistema busca periodicamente no VivaReal e no QuintoAndar, junta os anúncios sem repetir e mostra numa interface web o que é novo.

## Como funciona

- Cada configuração é independente: ex. *"Americana, R$ 1.500 – 2.000 no total"*, *"Campinas, até R$ 2.500, 2+ quartos, com piscina"*.
- A cada `INTERVAL_MINUTES` (padrão 60) todas as configurações ativas são buscadas. Ao criar ou editar os filtros de uma configuração, a busca roda na hora.
- Anúncios novos aparecem com o selo **NOVO** e um contador na barra lateral. Abrir o anúncio marca como visto.
- Dá para favoritar, ocultar e ver os anúncios que saíram do ar. Um anúncio só conta como "saiu" depois de faltar em duas execuções seguidas da sua fonte; se a fonte falhou ou a busca bateu no limite de resultados, nada é marcado como removido.
- Falhas passageiras de rede (DNS, conexão, HTTP 429/5xx) são tentadas de novo até 3 vezes antes de a fonte contar como erro.
- A aba **🕑 Histórico** lista cada execução: quando rodou, origem (agendada, manual, criação, edição, início do servidor), duração, status (sucesso, parcial, erro), anúncios encontrados, novos e que saíram, e os filtros usados.
- Dados ficam em SQLite (`data/apartments.db`, volume `apartment-data` no Docker). Colunas novas são criadas sozinhas ao subir uma versão nova.

### Mapa

A aba **🗺️ Mapa** mostra os anúncios ativos da configuração no mapa da cidade (OpenStreetMap, com Leaflet servido pelo próprio app). Cada pino traz o preço (ou o total, quando a configuração usa o total), fica verde quando é novo e abre o mesmo card da lista. Pinos próximos se agrupam até o zoom aproximar.

A posição tem três níveis de precisão, indicados no pino e no card:

| Nível | De onde vem | Pino |
| --- | --- | --- |
| **Exato** | Ponto informado pelo portal: QuintoAndar sempre, VivaReal quando o anunciante libera o endereço | Preenchido |
| **Rua do CEP** | O VivaReal embaralha o ponto (raio de ~250 m) quando o endereço é escondido, mas o CEP é o real. O CEP dá a rua ([ViaCEP](https://viacep.com.br)), o [Nominatim](https://nominatim.org) dá o traçado dela, e o pino vai para o ponto da rua mais perto do ponto do portal. A rua é a certa; a posição nela é aproximada | Contorno |
| **Aproximado** | Não deu para achar a rua: fica o ponto embaralhado do portal. Ao abrir o anúncio aparece o círculo de ~250 m | Contorno tracejado |

Um anúncio repetido entre portais usa a posição mais precisa das cópias. A localização é resolvida em segundo plano depois de cada busca, no máximo 1 consulta por segundo ao Nominatim, e as respostas ficam guardadas na tabela `geocache`.

### Preço: aluguel ou total

Por padrão a faixa de preço vale para o **aluguel**. Marcando **"Faixa de preço vale para o total"**, ela passa a valer para aluguel + condomínio + IPTU mensal (anúncio sem condomínio ou IPTU conta zero nesses campos). O card sempre mostra condomínio, IPTU mensal e o total.

### Estado e cidade

O formulário lista os estados e, ao escolher um, os municípios dele. A lista fica em `public/cities.json`, gerada a partir da [API de localidades do IBGE](https://servicodados.ibge.gov.br/api/docs/localidades) (`/api/v1/localidades/municipios`).

### Características

O formulário tem caixas de seleção agrupadas em **Móveis e eletros** (armários na cozinha, no quarto/closet, no banheiro, mobiliado, eletrodomésticos), **Apartamento** (ar-condicionado, varanda, varanda gourmet, cozinha americana, área de serviço, aceita pets) e **Condomínio** (piscina, academia, elevador, churrasqueira, espaço gourmet, salão de festas, playground, quadra, lavanderia, portaria 24h).

- O anúncio precisa ter **todas** as marcadas.
- Vale só o que o portal informa: muitos anunciantes não preenchem, então um imóvel sem a etiqueta pode ter a característica. O QuintoAndar preenche bem nos imóveis que ele administra.
- Mudar as características não dispara uma busca nova: só filtra o que já está salvo.
- O catálogo e o mapeamento ficam em `FEATURES` (`src/db.js`) e em `AMENITY_FEATURES` de cada provider.

### Fontes

| Fonte | Como | Observações |
| --- | --- | --- |
| VivaReal | API do site (`glue-api.vivareal.com`), usando [`impit`](https://github.com/apify/impit) para passar pelo Cloudflare | O ZAP Imóveis usa a mesma base de anúncios, por isso não é uma fonte separada. O tipo de imóvel é filtrado na API (precisa de `unitTypes`, `unitTypesV3`, `usageTypes` e `unitSubTypes` juntos). A busca exige a grafia exata da cidade ("Santa Bárbara D'Oeste"), então o nome digitado é trocado antes pelo oficial, via `v3/locations`. A paginação perde alguns anúncios dependendo da ordem, então a busca roda na ordem padrão e por preço e junta as duas. O campo `yearlyIptu` vem quase sempre com o valor **mensal**; é tratado como mensal, salvo quando passa de 25% do aluguel. |
| QuintoAndar | API de busca do site (`house-listing-search/v3`) | Traz os imóveis do próprio QuintoAndar e os classificados (estoque do Imovelweb). Filtra cidades vizinhas que a API devolve junto. |

**Anúncios repetidos:** o mesmo imóvel em mais de um portal aparece uma vez só. Conta como repetido quando tem o mesmo preço e quartos, área com até 3 m² de diferença e mais uma confirmação (mesmo condomínio, mesmo IPTU ou mesmo bairro); condomínio diferente nos dois desfaz o par. A cópia fica com `duplicate_of` apontando para o anúncio da fonte de maior prioridade (a ordem em `src/providers/index.js`) e some das listas e contadores, mas as características dela continuam valendo para o anúncio principal.

Para adicionar outra fonte, crie `src/providers/<nome>.js` exportando `search(config)` que retorna a lista normalizada (campos com `_` no começo são auxiliares e não vão para o banco) e registre em `src/providers/index.js`.

## Rodando no servidor (Docker)

```bash
git clone git@github.com:henriquezani/apartment-hunter.git
cd apartment-hunter
cp .env.example .env   # ajuste porta, intervalo e usuário/senha
docker compose up -d --build
```

Acesse `http://<servidor>:3000`. Se for expor na internet, preencha `BASIC_AUTH_USER` e `BASIC_AUTH_PASS`.

Os portais ficam atrás de proteção contra robôs; rodar a partir de uma conexão residencial tende a ser mais estável do que de um IP de data center.

### Variáveis de ambiente

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `PORT` | `3000` | Porta HTTP |
| `INTERVAL_MINUTES` | `60` | Intervalo entre buscas automáticas |
| `BASIC_AUTH_USER` / `BASIC_AUTH_PASS` | vazio | Autenticação básica da interface (vazio desativa) |
| `DATA_DIR` | `./data` | Pasta do banco SQLite |
| `VIVAREAL_MAX_RESULTS` | `1000` | Máximo de anúncios lidos por busca no VivaReal |
| `QUINTOANDAR_MAX_RESULTS` | `1000` | Máximo de anúncios lidos por busca no QuintoAndar |

## Rodando local

Requer Node.js 22.13+ (usa o `node:sqlite` nativo).

```bash
npm install
npm run dev
```

## API

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/api/searches` | Lista configurações (com `total`, `unseen` e `running`) |
| POST | `/api/searches` | Cria: `{ name, city, state, min_price, max_price, use_total, business, property_type, min_bedrooms, required_features }` |
| PUT | `/api/searches/:id` | Atualiza (inclui `enabled`) |
| DELETE | `/api/searches/:id` | Remove configuração, anúncios e histórico |
| POST | `/api/searches/:id/run` | Executa a busca agora |
| GET | `/api/searches/:id/runs?limit=` | Histórico de execuções (mais recentes primeiro) |
| POST | `/api/searches/:id/mark-all-seen` | Marca tudo como visto |
| GET | `/api/searches/:id/listings?filter=&sort=` | `filter`: `active`, `unseen`, `favorites`, `hidden`, `inactive` · `sort`: `newest`, `price_asc`, `price_desc`, `total_asc`, `area_desc` |
| GET / PATCH | `/api/listings/:id` | Lê / atualiza `{ seen, favorite, hidden }` |
| GET | `/api/features` | Catálogo de características (`groups` e `features`) |

`business`: `RENTAL` ou `SALE` · `property_type`: `APARTMENT`, `HOME` ou `ANY` · `state` por extenso (ex. `São Paulo`) · `use_total`: booleano · `required_features`: lista de chaves de `/api/features` (ex. `["armarios_cozinha", "piscina"]`).
