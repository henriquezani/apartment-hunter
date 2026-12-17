// Provider VivaReal: usa a API pública (glue-api) que o próprio site consome.
// Cidade e faixa de preço são filtradas pela API (e de novo aqui, para o modo total); tipo de imóvel e quartos
// são filtrados aqui, porque a API ignora parte desses parâmetros.
//
// A API fica atrás do Cloudflare, que bloqueia o fetch do Node pela impressão
// digital TLS/HTTP2. O `impit` reproduz a assinatura de um Chrome real.
import { Impit } from 'impit';
import { fetchWithRetry } from './http.js';
import { placeKey } from './place.js';

const BASE_URL = 'https://glue-api.vivareal.com/v2/listings';
const LOCATIONS_URL = 'https://glue-api.vivareal.com/v3/locations';
const SITE = 'https://www.vivareal.com.br';
const PAGE_SIZE = 30; // limite máximo aceito pela API
const MAX_RESULTS = Number(process.env.VIVAREAL_MAX_RESULTS || 1000);

// User-Agent e headers de navegador vêm do impit; aqui só os específicos do site.
const HEADERS = {
  'x-domain': 'www.vivareal.com.br',
  Origin: SITE,
  Referer: `${SITE}/`,
};

const client = new Impit({ browser: 'chrome' });

// O tipo só é filtrado pela API com os quatro parâmetros juntos (como o site manda);
// `unitTypes` sozinho é ignorado e a busca traz comercial, terreno etc.
const TYPE_PARAMS = {
  APARTMENT: { unitTypes: 'APARTMENT', unitTypesV3: 'APARTMENT', usageTypes: 'RESIDENTIAL', unitSubTypes: 'UnitSubType_NONE,DUPLEX,TRIPLEX' },
  HOME: { unitTypes: 'HOME', unitTypesV3: 'HOME', usageTypes: 'RESIDENTIAL', unitSubTypes: 'UnitSubType_NONE,SINGLE_STOREY_HOUSE,VILLAGE_HOUSE,KITNET' },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function imageUrl(medias = []) {
  const img = medias.find((m) => m.type === 'IMAGE');
  if (!img) return null;
  return img.url
    .replace('{action}', 'crop')
    .replace('{width}x{height}', '480x320')
    .replace('{description}', 'foto');
}

// Apesar do nome, `yearlyIptu` quase sempre vem com o valor MENSAL (mediana ~R$ 55
// para aluguéis de ~R$ 1.500, batendo com o IPTU mensal do QuintoAndar para os
// mesmos imóveis). Alguns anunciantes digitam o anual: se passar de 25% do aluguel,
// assume que já é anual. A tabela guarda sempre o anual.
function annualIptu(pricing) {
  const v = Number(pricing.yearlyIptu);
  if (!v) return null;
  const price = Number(pricing.price);
  const looksAnnual = pricing.businessType === 'RENTAL' && price > 0 && v > price * 0.25;
  return looksAnnual ? v : v * 12;
}

// amenities do VivaReal -> características de FEATURES (db.js). Cada anunciante
// preenche o que quer: a ausência não quer dizer que o imóvel não tem.
const AMENITY_FEATURES = {
  KITCHEN_CABINETS: 'armarios_cozinha',
  BUILTIN_WARDROBE: 'armarios_quarto',
  CLOSET: 'armarios_quarto',
  FURNISHED: 'mobiliado',
  AIR_CONDITIONING: 'ar_condicionado',
  BALCONY: 'varanda',
  GOURMET_BALCONY: ['varanda', 'varanda_gourmet'],
  BARBECUE_BALCONY: ['varanda', 'varanda_gourmet'],
  INTEGRATED_ENVIRONMENTS: 'cozinha_americana',
  SERVICE_AREA: 'area_servico',
  PETS_ALLOWED: 'aceita_pets',
  POOL: 'piscina',
  ADULT_POOL: 'piscina',
  CHILDRENS_POOL: 'piscina',
  GYM: 'academia',
  FITNESS_ROOM: 'academia',
  ELEVATOR: 'elevador',
  BARBECUE_GRILL: 'churrasqueira',
  GOURMET_SPACE: 'espaco_gourmet',
  PARTY_HALL: 'salao_festas',
  PLAYGROUND: 'playground',
  SPORTS_COURT: 'quadra',
  LAUNDRY: 'lavanderia',
  CONCIERGE_24H: 'portaria_24h',
};
const features = (amenities = []) => [...new Set(amenities.flatMap((a) => AMENITY_FEATURES[a] ?? []))];

// Com o endereço liberado pelo anunciante vem o ponto exato (lat/lon). Senão o portal
// manda um ponto embaralhado (approximateLat/Lon, raio de ~250 m), mas o CEP é o real.
function location(a) {
  const p = a.point || {};
  const exact = !p.aproximated && p.lat != null && p.lon != null;
  const lat = exact ? p.lat : p.approximateLat;
  const lon = exact ? p.lon : p.approximateLon;
  return {
    zip_code: a.zipCode ? String(a.zipCode).replace(/\D/g, '') || null : null,
    portal_lat: lat != null ? Number(lat) : null,
    portal_lon: lon != null ? Number(lon) : null,
    portal_exact: exact ? 1 : 0,
  };
}

function toListing(item, business) {
  const l = item.listing;
  const pricing = (l.pricingInfos || []).find((p) => p.businessType === business) || {};
  const a = l.address || {};
  return {
    source: 'vivareal',
    external_id: String(l.id),
    title: item.link?.name || l.title || `${l.unitTypes?.[0] || 'Imóvel'} em ${a.neighborhood || a.city}`,
    url: item.link?.href ? SITE + item.link.href : null,
    image: imageUrl(item.medias),
    price: pricing.price ? Number(pricing.price) : null,
    condo_fee: pricing.monthlyCondoFee ? Number(pricing.monthlyCondoFee) : null,
    iptu: annualIptu(pricing),
    area: l.usableAreas?.[0] ? Number(l.usableAreas[0]) : null,
    bedrooms: l.bedrooms?.[0] ?? null,
    bathrooms: l.bathrooms?.[0] ?? null,
    parking: l.parkingSpaces?.[0] ?? null,
    neighborhood: a.neighborhood || null,
    address: [a.street, a.streetNumber, a.neighborhood, a.city].filter(Boolean).join(', '),
    features: JSON.stringify(features(l.amenities)),
    ...location(a),
    _unitTypes: l.unitTypes || [],
  };
}

// Mesmo cálculo de totalExpr (db.js) e do card no front.
const monthlyTotal = (r) => (r.price || 0) + (r.condo_fee || 0) + Math.round((r.iptu || 0) / 12);

// A API devolve menos itens que o `size` em várias páginas, e quais ficam de fora
// depende da ordenação: na ordem padrão uns 4% dos anúncios nunca aparecem, sempre os
// mesmos. Buscar também ordenado por preço e juntar recupera quase todos.
const SORTS = [null, 'pricingInfos.price ASC'];

// A busca só acha a cidade com a grafia exata do portal, inclusive maiúsculas e acentos
// ("Santa Bárbara D'Oeste"; com "d'Oeste" volta zero, sem erro). A consulta de
// localidades aceita qualquer grafia e devolve a oficial.
const places = new Map(); // chave cidade|estado -> { city, state }

async function resolvePlace(cfg) {
  const state = placeKey(cfg.state);
  const key = `${placeKey(cfg.city)}|${state}`;
  if (places.has(key)) return places.get(key);

  const params = new URLSearchParams({ q: cfg.city, fields: 'city', portal: 'VIVAREAL', size: '20' });
  const res = await fetchWithRetry(client, `${LOCATIONS_URL}?${params}`, { headers: HEADERS });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new Error(`VivaReal respondeu HTTP ${res.status} ao procurar a cidade: ${body}`);
  }
  const data = await res.json();
  const found = (data?.city?.result?.locations || [])
    .map((l) => l.address)
    .find((a) => placeKey(a.city) === placeKey(cfg.city) && [a.state, a.stateAcronym].some((s) => placeKey(s) === state));
  // Cidades pequenas podem faltar na consulta e mesmo assim ter anúncios (ex.: Estrela
  // D'Oeste): tenta o nome da configuração, com o D' maiúsculo que o portal usa.
  if (!found) return { city: cfg.city.replace(/(?<=\s)d['’](?=\p{L})/gu, "D'"), state: cfg.state, guessed: true };
  const place = { city: found.city, state: found.state };
  places.set(key, place);
  return place;
}

export async function search(cfg) {
  const place = await resolvePlace(cfg);
  const byId = new Map();
  let truncated = false;
  for (const sort of SORTS) {
    for (let from = 0; from < MAX_RESULTS; from += PAGE_SIZE) {
      const params = new URLSearchParams({
        addressCity: place.city,
        addressState: place.state,
        addressCountry: 'Brasil',
        business: cfg.business,
        listingType: 'USED',
        categoryPage: 'RESULT',
        size: String(PAGE_SIZE),
        from: String(from),
      });
      // Com use_total o aluguel sozinho pode ficar abaixo do mínimo e o total não:
      // o mínimo é aplicado só aqui. O máximo continua valendo na API (aluguel <= total).
      if (cfg.min_price && !cfg.use_total) params.set('priceMin', String(cfg.min_price));
      if (cfg.max_price) params.set('priceMax', String(cfg.max_price));
      for (const [k, v] of Object.entries(TYPE_PARAMS[cfg.property_type] || {})) params.set(k, v);
      if (sort) params.set('sort', sort);

      const res = await fetchWithRetry(client, `${BASE_URL}?${params}`, { headers: HEADERS });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 200);
        throw new Error(`VivaReal respondeu HTTP ${res.status}: ${body}`);
      }
      const data = await res.json();
      const page = data?.search?.result?.listings || [];
      for (const item of page) {
        const listing = toListing(item, cfg.business);
        byId.set(listing.external_id, listing);
      }

      const total = data?.search?.totalCount ?? 0;
      // A API às vezes devolve menos itens que o size, então o fim é pelo totalCount.
      if (page.length === 0 || from + PAGE_SIZE >= total) break;
      if (from + PAGE_SIZE >= MAX_RESULTS) truncated = true;
      await sleep(800); // não martelar a API
    }
  }

  // Nome não confirmado e nada encontrado: melhor avisar do que devolver zero anúncios
  // como se a busca tivesse dado certo.
  if (place.guessed && !byId.size) {
    throw new Error(`cidade "${cfg.city}" (${cfg.state}) não encontrada no VivaReal ou sem anúncios nessa faixa`);
  }

  const results = [...byId.values()];
  const filtered = results.filter((r) => {
    if (cfg.property_type !== 'ANY' && !r._unitTypes.includes(cfg.property_type)) return false;
    if (cfg.min_bedrooms && (r.bedrooms ?? 0) < cfg.min_bedrooms) return false;
    if (r.price == null) return true;
    const price = cfg.use_total ? monthlyTotal(r) : r.price;
    if (cfg.min_price && price < cfg.min_price) return false;
    if (cfg.max_price && price > cfg.max_price) return false;
    return true;
  });
  // Busca cortada no limite: o que não veio pode só ter ficado de fora (ver runner).
  filtered.truncated = truncated;
  return filtered;
}
