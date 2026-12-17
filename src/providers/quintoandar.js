// Provider QuintoAndar: usa a API de busca que o próprio site consome
// (house-listing-search v3). Com origin HYBRID ela devolve os dois tipos de anúncio:
//   - TRANSACTIONAL: imóveis administrados pelo QuintoAndar;
//   - CLASSIFIED: classificados de imobiliárias (estoque do Imovelweb), que em boa
//     parte também estão no VivaReal; os repetidos são marcados pelo runner (dedupe).
// Cidade, tipo e teto de aluguel vão para a API; o resto é filtrado aqui.
import { Impit } from 'impit';
import { fetchWithRetry } from './http.js';
import { placeKey } from './place.js';

const API_URL = 'https://apigw.prod.quintoandar.com.br/house-listing-search/v3/search/list';
const SITE = 'https://www.quintoandar.com.br';
const PAGE_SIZE = 60;
const MAX_RESULTS = Number(process.env.QUINTOANDAR_MAX_RESULTS || 1000);

const HEADERS = { 'Content-Type': 'application/json', Origin: SITE, Referer: `${SITE}/` };

const FIELDS = [
  'id', 'rent', 'salePrice', 'iptuPlusCondominium', 'condominium', 'iptu', 'area', 'bedrooms',
  'bathrooms', 'parkingSpaces', 'address', 'city', 'regionName', 'neighbourhood', 'type', 'coverImage',
  'amenities', 'installations', 'isFurnished', 'location',
];

// amenities (do apartamento) e installations (do condomínio) do QuintoAndar ->
// características de FEATURES (db.js). Vêm bem preenchidas nos imóveis do próprio
// QuintoAndar (vistoria) e quase nunca nos classificados. Não há campo de elevador
// nem de portaria.
const AMENITY_FEATURES = {
  ARMARIOS_NA_COZINHA: 'armarios_cozinha',
  ARMARIOS_EMBUTIDOS_NO_QUARTO: 'armarios_quarto',
  CLOSET: 'armarios_quarto',
  ARMARIOS_NOS_BANHEIROS: 'armarios_banheiro',
  FOGAO_INCLUSO: 'eletrodomesticos',
  GELADEIRA_INCLUSO: 'eletrodomesticos',
  MAQUINA_DE_LAVAR: 'eletrodomesticos',
  MICROONDAS: 'eletrodomesticos',
  AR_CONDICIONADO: 'ar_condicionado',
  VARANDA: 'varanda',
  VARANDA_GOURMET: ['varanda', 'varanda_gourmet'],
  CHURRASQUEIRA: 'varanda_gourmet', // em amenities: churrasqueira no próprio apartamento
  COZINHA_AMERICANA: 'cozinha_americana',
  AREA_DE_SERVICO: 'area_servico',
  PODE_TER_ANIMAIS_DE_ESTIMACAO: 'aceita_pets',
};
const INSTALLATION_FEATURES = {
  PISCINA: 'piscina',
  ACADEMIA: 'academia',
  CHURRASQUEIRA: 'churrasqueira',
  ESPACO_GOURMET_NA_AREA_COMUM: 'espaco_gourmet',
  SALAO_DE_FESTAS: 'salao_festas',
  PLAYGROUND: 'playground',
  QUADRA_ESPORTIVA: 'quadra',
  LAVANDERIA_NO_PREDIO: 'lavanderia',
};

function features(s) {
  const tags = [
    ...(s.amenities || []).flatMap((a) => AMENITY_FEATURES[a] ?? []),
    ...(s.installations || []).flatMap((a) => INSTALLATION_FEATURES[a] ?? []),
  ];
  const furnished = Array.isArray(s.isFurnished) ? s.isFurnished[0] : s.isFurnished;
  if (furnished === true) tags.push('mobiliado');
  return [...new Set(tags)];
}

const HOUSE_TYPES = { APARTMENT: ['Apartamento'], HOME: ['Casa', 'CasaCondominio'], ANY: [] };
const TYPE_LABELS = { Apartamento: 'Apartamento', Casa: 'Casa', CasaCondominio: 'Casa de condomínio', StudioOuKitchenette: 'Kitnet/Studio' };

const UF = {
  acre: 'ac', alagoas: 'al', amapa: 'ap', amazonas: 'am', bahia: 'ba', ceara: 'ce', 'distrito federal': 'df',
  'espirito santo': 'es', goias: 'go', maranhao: 'ma', 'mato grosso': 'mt', 'mato grosso do sul': 'ms',
  'minas gerais': 'mg', para: 'pa', paraiba: 'pb', parana: 'pr', pernambuco: 'pe', piaui: 'pi',
  'rio de janeiro': 'rj', 'rio grande do norte': 'rn', 'rio grande do sul': 'rs', rondonia: 'ro', roraima: 'rr',
  'santa catarina': 'sc', 'sao paulo': 'sp', sergipe: 'se', tocantins: 'to',
};

const client = new Impit({ browser: 'chrome' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const slugify = (s) => norm(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function citySlug(cfg) {
  const st = norm(cfg.state);
  const uf = st.length === 2 ? st : UF[st];
  if (!uf) throw new Error(`estado não reconhecido: ${cfg.state}`);
  return `${slugify(cfg.city)}-${uf}-brasil`;
}

const positive = (v) => (typeof v === 'number' && v > 0 ? v : null);

function imageUrl(name, classified) {
  if (!name) return null;
  return classified
    ? `${SITE}/img/v2/${name}`
    : `${SITE}/img/crop/landscape/540x360/${name}`;
}

function toListing(hit, business) {
  const s = hit._source;
  const classified = hit.origin === 'CLASSIFIED';
  const path = business === 'SALE' ? 'comprar' : 'alugar';
  // condominium/iptu vêm como -1 quando o anúncio não informa; às vezes só a soma vem preenchida.
  let condo = positive(s.condominium);
  const iptuMonthly = positive(s.iptu);
  if (condo == null && iptuMonthly == null && positive(s.iptuPlusCondominium)) condo = s.iptuPlusCondominium;
  const type = TYPE_LABELS[s.type] || s.type || 'Imóvel';
  return {
    source: 'quintoandar',
    external_id: String(s.id),
    title: `${type}${s.bedrooms ? ` com ${s.bedrooms} quarto${s.bedrooms === 1 ? '' : 's'}` : ''} em ${s.neighbourhood || s.regionName || s.city}${classified ? ' (classificado)' : ''}`,
    url: `${SITE}/${classified ? 'classificado' : 'imovel'}/${s.id}/${path}`,
    image: imageUrl(s.coverImage, classified),
    price: positive(business === 'SALE' ? s.salePrice : s.rent),
    condo_fee: condo,
    iptu: iptuMonthly != null ? iptuMonthly * 12 : null, // a tabela guarda o IPTU anual
    area: positive(s.area),
    bedrooms: s.bedrooms ?? null,
    bathrooms: s.bathrooms ?? null,
    parking: s.parkingSpaces ?? null,
    neighborhood: s.neighbourhood || s.regionName || null,
    address: [s.address, s.neighbourhood, s.city].filter(Boolean).join(', '),
    features: JSON.stringify(features(s)),
    // O QuintoAndar manda o ponto do imóvel (7 casas decimais), sem CEP.
    portal_lat: s.location?.lat ?? null,
    portal_lon: s.location?.lon ?? null,
    portal_exact: s.location?.lat != null ? 1 : 0,
    _city: s.city,
    _type: s.type,
  };
}

// Mesmo cálculo de totalExpr (db.js) e do card no front.
const monthlyTotal = (r) => (r.price || 0) + (r.condo_fee || 0) + Math.round((r.iptu || 0) / 12);

export async function search(cfg) {
  const slug = citySlug(cfg);
  const business = cfg.business === 'SALE' ? 'SALE' : 'RENT';
  const costType = business === 'SALE' ? 'SALE_PRICE' : 'RENT_PRICE';
  // Igual ao VivaReal: no modo total o mínimo só é aplicado aqui (aluguel <= total).
  const range = {};
  if (cfg.max_price) range.max = cfg.max_price;
  if (cfg.min_price && !cfg.use_total) range.min = cfg.min_price;

  const results = [];
  let truncated = false;
  for (let offset = 0; offset < MAX_RESULTS; offset += PAGE_SIZE) {
    const body = {
      context: { mapShowing: false, listShowing: true, numPhotos: 1, isSSR: false },
      filters: {
        businessContext: business,
        origin: 'HYBRID',
        location: { countryCode: 'BR' },
        priceRange: Object.keys(range).length ? [{ costType, range }] : [],
        houseSpecs: {
          area: { range: {} },
          houseTypes: HOUSE_TYPES[cfg.property_type] || [],
          amenities: [],
          installations: [],
          bathrooms: { range: {} },
          bedrooms: { range: {} },
          parkingSpace: { range: {} },
          suites: { range: {} },
        },
        availability: 'ANY',
        occupancy: 'ANY',
        blocklist: [],
        selectedHouses: [],
        specialConditions: [],
        excludedSpecialConditions: [],
        partnerIds: [],
        categories: [],
      },
      sorting: { criteria: 'MOST_RECENT', order: 'DESC' },
      pagination: { pageSize: PAGE_SIZE, offset },
      slug,
      fields: FIELDS,
      locationDescriptions: [{ description: slug }],
      topics: [],
    };
    const res = await fetchWithRetry(client, API_URL, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 200);
      throw new Error(`QuintoAndar respondeu HTTP ${res.status}: ${text}`);
    }
    const data = await res.json();
    // Slug desconhecido cai numa busca pelo estado inteiro: melhor falhar do que trazer lixo.
    if (offset === 0 && data.location?.city && placeKey(data.location.city) !== placeKey(cfg.city)) {
      throw new Error(`cidade "${cfg.city}" não encontrada (a API entendeu "${data.location.city}")`);
    }
    const hits = data?.hits?.hits || [];
    results.push(...hits.map((h) => toListing(h, cfg.business)));

    const total = data?.hits?.total?.value ?? 0;
    if (hits.length === 0 || offset + PAGE_SIZE >= total) break;
    if (offset + PAGE_SIZE >= MAX_RESULTS) truncated = true;
    await sleep(600); // não martelar a API
  }

  const seen = new Set();
  const filtered = results.filter((r) => {
    if (seen.has(r.external_id)) return false; // a paginação às vezes repete itens
    seen.add(r.external_id);
    // A busca por cidade também traz vizinhas (ex.: Santa Bárbara d'Oeste em Americana).
    if (placeKey(r._city) !== placeKey(cfg.city)) return false;
    const types = HOUSE_TYPES[cfg.property_type] || [];
    if (types.length && !types.includes(r._type)) return false;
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
