// Chave para comparar nomes de cidade e estado sem depender da grafia: ignora maiúsculas,
// acentos, espaços e pontuação ("Santa Bárbara d'Oeste" = "santa barbara d’oeste").
export const placeKey = (s) =>
  String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
