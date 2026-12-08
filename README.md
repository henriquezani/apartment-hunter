# 🏠 Apartment Hunter

Automatiza a procura de apartamentos. Você cria **configurações de busca** (cidade, faixa de preço, tipo, quartos) e o sistema busca periodicamente, guarda os anúncios e mostra numa interface web o que é novo.

## Como funciona

- Cada configuração é independente: ex. *"Americana, R$ 1.500 – 2.000"*, *"Campinas, até R$ 2.500, 2+ quartos"*.
- A cada `INTERVAL_MINUTES` (padrão 60) todas as configurações ativas são buscadas. Ao criar uma configuração, a primeira busca roda na hora.
- Anúncios novos aparecem com o selo **NOVO** e um contador na barra lateral. Abrir o anúncio marca como visto.
- Dá para favoritar, ocultar e ver os anúncios que saíram do ar.
- Dados ficam em SQLite (`data/apartments.db`, volume `apartment-data` no Docker).

### Fontes

| Fonte | Status |
| --- | --- |
| VivaReal | ✅ via API pública do site (`glue-api.vivareal.com`), usando [`impit`](https://github.com/apify/impit) para passar pelo Cloudflare |

Para adicionar outra fonte, crie `src/providers/<nome>.js` exportando `search(config)` que retorna a lista normalizada e registre em `src/providers/index.js`.

> O filtro de preço é sobre o **aluguel**. O card mostra condomínio, IPTU mensal e o total estimado.

## Rodando no servidor (Docker)

```bash
git clone git@github.com:henriquezani/apartment-hunter.git
cd apartment-hunter
cp .env.example .env   # ajuste porta, intervalo e usuário/senha
docker compose up -d --build
```

Acesse `http://<servidor>:3000`. Se for expor na internet, preencha `BASIC_AUTH_USER` e `BASIC_AUTH_PASS`.

## Rodando local

Requer Node.js 22.13+ (usa o `node:sqlite` nativo, sem dependências compiladas).

```bash
npm install
npm run dev
```

## API

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/api/searches` | Lista configurações (com `total` e `unseen`) |
| POST | `/api/searches` | Cria: `{ name, city, state, min_price, max_price, business, property_type, min_bedrooms }` |
| PUT | `/api/searches/:id` | Atualiza (inclui `enabled`) |
| DELETE | `/api/searches/:id` | Remove configuração e anúncios |
| POST | `/api/searches/:id/run` | Executa a busca agora |
| POST | `/api/searches/:id/mark-all-seen` | Marca tudo como visto |
| GET | `/api/searches/:id/listings?filter=&sort=` | `filter`: `active`, `unseen`, `favorites`, `hidden`, `inactive` · `sort`: `newest`, `price_asc`, `price_desc`, `area_desc` |
| GET / PATCH | `/api/listings/:id` | Lê / atualiza `{ seen, favorite, hidden }` |

`business`: `RENTAL` ou `SALE` · `property_type`: `APARTMENT`, `HOME` ou `ANY` · `state` por extenso (ex. `São Paulo`).
