const $ = (s) => document.querySelector(s);
const brl = (v) => (v == null ? '—' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 }));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtDate = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString('pt-BR') : 'nunca');
const SOURCES = { vivareal: 'VivaReal', quintoandar: 'QuintoAndar' };
// Catálogo de características vem de /api/features (db.js); preenchido no início.
const catalog = { groups: [], features: {} };
const featureLabel = (f) => catalog.features[f]?.label || f;
const featuresText = (list) => (list?.length ? `com ${list.map(featureLabel).join(', ').toLowerCase()}` : null);
const TYPES = { APARTMENT: 'Apartamento', HOME: 'Casa', ANY: 'Qualquer tipo' };

const state = { searches: [], selected: null, filter: 'active', sort: 'newest', editing: null };

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.status === 204 ? null : res.json();
}

function priceRange(s) {
  const suffix = s.use_total ? ' (total)' : '';
  if (s.min_price && s.max_price) return `${brl(s.min_price)} – ${brl(s.max_price)}${suffix}`;
  if (s.max_price) return `até ${brl(s.max_price)}${suffix}`;
  if (s.min_price) return `a partir de ${brl(s.min_price)}${suffix}`;
  return 'qualquer preço';
}

async function loadSearches() {
  state.searches = await api('/searches');
  if (!state.selected && state.searches.length) state.selected = state.searches[0].id;
  if (!state.searches.find((s) => s.id === state.selected)) state.selected = state.searches[0]?.id ?? null;
  renderSidebar();
  renderDetail();
}

function renderSidebar() {
  $('#search-list').innerHTML = state.searches
    .map(
      (s) => `
    <li data-id="${s.id}" class="${s.id === state.selected ? 'selected' : ''} ${s.enabled ? '' : 'disabled'}">
      <div>
        <div class="s-name">${esc(s.name)}</div>
        <div class="s-sub">${esc(s.city)} · ${priceRange(s)} · ${s.total} anúncios</div>
      </div>
      ${s.unseen ? `<span class="badge">${s.unseen}</span>` : ''}
    </li>`
    )
    .join('');
}

function current() {
  return state.searches.find((s) => s.id === state.selected);
}

function renderDetail() {
  const s = current();
  $('#empty').hidden = !!s;
  $('#detail').hidden = !s;
  if (!s) return;
  $('#d-name').textContent = s.name;
  $('#d-meta').textContent =
    `${s.city}/${s.state} · ${s.business === 'SALE' ? 'Venda' : 'Aluguel'} · ${TYPES[s.property_type]} · ${priceRange(s)}` +
    (s.min_bedrooms ? ` · ${s.min_bedrooms}+ quartos` : '') +
    (s.required_features.length ? ` · ${featuresText(s.required_features)}` : '') +
    ` · última busca: ${s.running ? 'rodando agora…' : fmtDate(s.last_run_at)}`;
  $('#d-error').hidden = !s.last_error;
  $('#d-error').textContent = s.last_error ? `Erro na última busca: ${s.last_error}` : '';
  $('#btn-toggle').textContent = s.enabled ? '⏸ Pausar' : '▶ Ativar';
  loadListings();
}

const TRIGGERS = { scheduled: 'Agendada', manual: 'Manual', created: 'Criação', edited: 'Edição', startup: 'Início do servidor' };
const STATUS = { running: '⏳ Rodando', success: '✅ Sucesso', partial: '⚠️ Parcial', error: '❌ Erro' };

function fmtFilters(f) {
  if (!f) return '—';
  return [
    `${f.city}/${f.state}`,
    priceRange(f),
    TYPES[f.property_type],
    f.min_bedrooms ? `${f.min_bedrooms}+ quartos` : null,
    featuresText(f.required_features),
  ].filter(Boolean).join(' · ');
}

async function loadRuns() {
  const runs = await api(`/searches/${state.selected}/runs?limit=200`);
  $('#runs').innerHTML = runs.length
    ? `<table class="runs">
        <thead><tr>
          <th>Início</th><th>Duração</th><th>Origem</th><th>Status</th>
          <th class="num">Encontrados</th><th class="num">Novos</th><th class="num">Saíram</th><th>Filtros</th>
        </tr></thead>
        <tbody>${runs
          .map(
            (r) => `<tr class="st-${r.status}">
          <td>${fmtDate(r.started_at)}</td>
          <td>${r.duration_ms != null ? (r.duration_ms / 1000).toFixed(1) + ' s' : '—'}</td>
          <td>${TRIGGERS[r.trigger] || esc(r.trigger)}</td>
          <td title="${esc(r.error)}">${STATUS[r.status] || esc(r.status)}${r.error ? `<div class="run-err">${esc(r.error)}</div>` : ''}</td>
          <td class="num">${r.found}</td>
          <td class="num">${r.new_count ? `<b class="pos">+${r.new_count}</b>` : 0}</td>
          <td class="num">${r.removed_count ? `<span class="neg">−${r.removed_count}</span>` : 0}</td>
          <td class="filters">${esc(fmtFilters(r.filters))}</td>
        </tr>`
          )
          .join('')}</tbody></table>`
    : '<p class="muted">Nenhuma execução ainda.</p>';
}

async function loadListings() {
  const s = current();
  if (!s) return;
  const history = state.filter === 'history';
  const map = state.filter === 'map';
  $('#listings').hidden = history || map;
  $('#runs').hidden = !history;
  $('#map-wrap').hidden = !map;
  $('#sort').hidden = history || map;
  if (history) return loadRuns();
  if (map) return loadMap(s);
  const rows = await api(`/searches/${s.id}/listings?filter=${state.filter}&sort=${state.sort}`);
  $('#listings').innerHTML = rows.length
    ? rows.map(card).join('')
    : `<p class="muted">Nenhum anúncio${s.running ? ' ainda — a busca está rodando.' : '.'}</p>`;
}

function card(l) {
  const total = (l.price || 0) + (l.condo_fee || 0) + Math.round((l.iptu || 0) / 12);
  const specs = [
    l.area && `${l.area} m²`,
    l.bedrooms != null && `${l.bedrooms} quarto${l.bedrooms === 1 ? '' : 's'}`,
    l.bathrooms != null && `${l.bathrooms} banh.`,
    l.parking != null && `${l.parking} vaga${l.parking === 1 ? '' : 's'}`,
  ].filter(Boolean);
  return `
  <article class="card ${l.seen ? '' : 'unseen'}" data-id="${l.id}">
    <a class="img" href="${esc(l.url)}" target="_blank" rel="noopener" data-open>
      ${l.image ? `<img src="${esc(l.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />` : ''}
      ${l.seen ? '' : '<span class="badge">NOVO</span>'}
    </a>
    <div class="body">
      <div class="price">${brl(l.price)}</div>
      <div class="fees">Cond. ${brl(l.condo_fee)} · IPTU ${brl(l.iptu ? Math.round(l.iptu / 12) : null)}/mês · <b>Total ≈ ${brl(total)}</b></div>
      <a class="title" href="${esc(l.url)}" target="_blank" rel="noopener" data-open>${esc(l.title)}</a>
      <div class="specs">${specs.map((x) => `<span>${x}</span>`).join('')}</div>
      <div class="specs">📍 ${esc(l.neighborhood || l.address)}</div>
      ${l.features?.length ? `<div class="features">${l.features.map((f) => `<span>${esc(featureLabel(f))}</span>`).join('')}</div>` : ''}
    </div>
    <div class="foot">
      <span>${SOURCES[l.source] || esc(l.source)} · ${fmtDate(l.first_seen)}</span>
      <span>
        <button data-act="favorite" class="${l.favorite ? 'fav-on' : ''}" title="Favoritar">${l.favorite ? '★' : '☆'}</button>
        <button data-act="seen" title="${l.seen ? 'Marcar como novo' : 'Marcar como visto'}">${l.seen ? '●' : '✓'}</button>
        <button data-act="hidden" title="${l.hidden ? 'Mostrar' : 'Ocultar'}">${l.hidden ? '↺' : '✕'}</button>
      </span>
    </div>
  </article>`;
}

// ---- mapa ----
const PRECISION = {
  exact: 'Localização exata informada pelo portal',
  street: 'Rua do CEP; o ponto na rua é aproximado (o anunciante escondeu o número)',
  approx: 'Região aproximada (~250 m): o portal esconde o endereço',
};
const APPROX_RADIUS_M = 250;
const mapState = { map: null, cluster: null, area: null, fitFor: null, signature: null, openId: null, markers: new Map() };
const totalOf = (l) => (l.price || 0) + (l.condo_fee || 0) + Math.round((l.iptu || 0) / 12);

function initMap() {
  const map = L.map('map', { zoomControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    // A página manda no-referrer (por causa das fotos do VivaReal), mas o OSM exige o Referer.
    referrerPolicy: 'strict-origin-when-cross-origin',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  mapState.map = map;
  mapState.cluster = L.markerClusterGroup({ maxClusterRadius: 40, spiderfyOnMaxZoom: true, showCoverageOnHover: false });
  map.addLayer(mapState.cluster);
  // Ao abrir um anúncio sem endereço exato, mostra a área em que ele pode estar.
  map.on('popupopen', (e) => {
    const l = e.popup._source?.listing;
    if (!l) return;
    mapState.openId = l.id;
    if (l.map_precision === 'approx') {
      mapState.area = L.circle([l.map_lat, l.map_lon], { radius: APPROX_RADIUS_M, className: 'approx-area' }).addTo(map);
    }
  });
  map.on('popupclose', () => {
    mapState.openId = null;
    mapState.area?.remove();
    mapState.area = null;
  });
  // Mesmos botões do card da lista (favoritar, ocultar, abrir).
  $('#map').addEventListener('click', onCardClick);
}

function pinIcon(l, useTotal) {
  const value = useTotal ? totalOf(l) : l.price;
  const cls = ['pin', `pin-${l.map_precision}`, l.seen ? '' : 'pin-new', l.favorite ? 'pin-fav' : ''].join(' ');
  return L.divIcon({ className: '', html: `<div class="${cls}">${l.favorite ? '★ ' : ''}${esc(brl(value))}</div>`, iconSize: null });
}

async function loadMap(s) {
  if (!mapState.map) initMap();
  mapState.map.invalidateSize(); // o mapa foi criado/ficou escondido: recalcula o tamanho
  const rows = await api(`/searches/${s.id}/listings?filter=active&sort=newest`);
  const placed = rows.filter((l) => l.map_lat != null);
  const count = (p) => rows.filter((l) => l.map_precision === p).length;
  const pending = rows.filter((l) => l.map_precision == null).length;
  $('#map-legend').innerHTML = [
    `<span class="pin pin-exact">exato</span> ${count('exact')}`,
    `<span class="pin pin-street">rua do CEP</span> ${count('street')}`,
    `<span class="pin pin-approx">aproximado</span> ${count('approx')}`,
    count('none') ? `sem localização: ${count('none')}` : '',
    pending ? `localizando ${pending}…` : '',
    `<span class="pin pin-new">verde</span> = novo`,
  ].filter(Boolean).join(' &nbsp;·&nbsp; ');

  // A lista recarrega a cada 30 s: só redesenha se algo mudou, para não fechar o popup aberto.
  const signature = JSON.stringify([s.id, s.use_total, placed.map((l) => [l.id, l.map_lat, l.map_lon, l.seen, l.favorite, l.price, l.condo_fee, l.iptu])]);
  if (signature === mapState.signature) return;
  mapState.signature = signature;

  const reopen = mapState.openId;
  mapState.map.closePopup();
  mapState.cluster.clearLayers();
  mapState.markers.clear();
  for (const l of placed) {
    const m = L.marker([l.map_lat, l.map_lon], { icon: pinIcon(l, s.use_total), title: l.title, riseOnHover: true });
    m.listing = l;
    m.bindPopup(
      () => `${card(l)}<div class="geo-note">📍 ${esc(PRECISION[l.map_precision])}</div>`,
      { minWidth: 280, maxWidth: 300, className: 'card-popup' }
    );
    mapState.cluster.addLayer(m);
    mapState.markers.set(l.id, m);
  }
  if (mapState.fitFor !== s.id && placed.length) {
    mapState.map.fitBounds(L.latLngBounds(placed.map((l) => [l.map_lat, l.map_lon])), { padding: [30, 30] });
    mapState.fitFor = s.id;
  }
  const m = reopen && mapState.markers.get(reopen);
  if (m) mapState.cluster.zoomToShowLayer(m, () => m.openPopup());
}

// ---- eventos ----
$('#search-list').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (!li) return;
  state.selected = Number(li.dataset.id);
  renderSidebar();
  renderDetail();
});

$('#filter-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  state.filter = b.dataset.filter;
  document.querySelectorAll('#filter-tabs button').forEach((x) => x.classList.toggle('active', x === b));
  loadListings();
});

$('#sort').addEventListener('change', (e) => {
  state.sort = e.target.value;
  loadListings();
});

async function onCardClick(e) {
  const cardEl = e.target.closest('.card');
  if (!cardEl) return;
  const id = cardEl.dataset.id;
  if (e.target.closest('[data-open]')) {
    api(`/listings/${id}`, { method: 'PATCH', body: { seen: true } }).then(loadSearches);
    return;
  }
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const l = await api(`/listings/${id}`);
  await api(`/listings/${id}`, { method: 'PATCH', body: { [act]: !l[act] } });
  loadSearches();
}
$('#listings').addEventListener('click', onCardClick);

$('#btn-run').addEventListener('click', async (e) => {
  e.target.disabled = true;
  e.target.textContent = 'Buscando…';
  try {
    const r = await api(`/searches/${state.selected}/run`, { method: 'POST' });
    if (r.errors?.length) alert('Erros: ' + r.errors.join('\n'));
  } catch (err) {
    alert(err.message);
  } finally {
    e.target.disabled = false;
    e.target.textContent = '↻ Buscar agora';
    loadSearches();
  }
});

$('#btn-seen').addEventListener('click', async () => {
  await api(`/searches/${state.selected}/mark-all-seen`, { method: 'POST' });
  loadSearches();
});

$('#btn-toggle').addEventListener('click', async () => {
  await api(`/searches/${state.selected}`, { method: 'PUT', body: { enabled: !current().enabled } });
  loadSearches();
});

$('#btn-delete').addEventListener('click', async () => {
  if (!confirm(`Excluir "${current().name}" e todos os anúncios dela?`)) return;
  await api(`/searches/${state.selected}`, { method: 'DELETE' });
  state.selected = null;
  loadSearches();
});

// ---- formulário ----
const form = $('#search-form');

// Estados e municípios do IBGE (public/cities.json), carregados no início.
const DEFAULT_STATE = 'São Paulo';
let places = [];
// Compara nomes sem depender de maiúsculas, acentos e pontuação (igual a src/providers/place.js).
const placeKey = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const options = (names) => names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');

// Configurações antigas têm cidade e estado digitados à mão: acha o nome oficial e, se
// não existir na lista, mantém o que estava salvo como opção para não trocar sozinho.
function fillPlaces(stateName, cityName) {
  const st = places.find((p) => [p.name, p.uf].some((n) => placeKey(n) === placeKey(stateName)));
  const stateEl = form.elements.state;
  stateEl.innerHTML = options([...(st ? [] : [stateName]), ...places.map((p) => p.name)]);
  stateEl.value = st?.name ?? stateName;

  const cities = st?.cities ?? [];
  const city = cityName && (cities.find((c) => placeKey(c) === placeKey(cityName)) ?? cityName);
  form.elements.city.innerHTML =
    '<option value="">Selecione a cidade</option>' + options([...(city && !cities.includes(city) ? [city] : []), ...cities]);
  form.elements.city.value = city || '';
}
form.elements.state.addEventListener('change', (e) => fillPlaces(e.target.value));

function openForm(s) {
  state.editing = s?.id ?? null;
  $('#dlg-title').textContent = s ? 'Editar configuração' : 'Nova configuração';
  form.reset();
  fillPlaces(s?.state ?? DEFAULT_STATE, s?.city);
  for (const cb of document.querySelectorAll('#feature-checks input')) cb.checked = !!s?.required_features.includes(cb.value);
  if (s) {
    for (const el of form.elements) {
      if (!el.name || s[el.name] == null || el.name === 'state' || el.name === 'city') continue;
      if (el.type === 'checkbox') el.checked = !!s[el.name];
      else el.value = s[el.name];
    }
  }
  $('#dlg').showModal();
}
$('#btn-new').addEventListener('click', () => openForm());
$('#btn-edit').addEventListener('click', () => openForm(current()));
$('#dlg-cancel').addEventListener('click', () => $('#dlg').close());

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(form));
  body.use_total = form.elements.use_total.checked; // checkbox desmarcado não entra no FormData
  body.required_features = [...document.querySelectorAll('#feature-checks input:checked')].map((cb) => cb.value);
  try {
    if (state.editing) {
      await api(`/searches/${state.editing}`, { method: 'PUT', body });
    } else {
      const s = await api('/searches', { method: 'POST', body });
      state.selected = s.id;
    }
    $('#dlg').close();
    loadSearches();
  } catch (err) {
    alert(err.message);
  }
});

function renderFeatureChecks() {
  $('#feature-checks').innerHTML = catalog.groups
    .map(
      (g) => `<div class="feature-group"><b>${esc(g)}</b>${Object.entries(catalog.features)
        .filter(([, f]) => f.group === g)
        .map(([key, f]) => `<label><input type="checkbox" value="${esc(key)}" /> ${esc(f.label)}</label>`)
        .join('')}</div>`
    )
    .join('');
}

Promise.allSettled([
  api('/features').then((c) => Object.assign(catalog, c)),
  fetch('cities.json').then((r) => r.json()).then((p) => (places = p)),
])
  .then((results) => {
    for (const r of results) if (r.status === 'rejected') console.error(r.reason);
    renderFeatureChecks();
    loadSearches();
    setInterval(loadSearches, 30_000);
  });
