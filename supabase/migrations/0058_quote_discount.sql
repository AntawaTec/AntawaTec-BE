-- =============================================================================
-- 0058_quote_discount.sql
-- Descuento en la cotización (pedido de un taller nuevo, dic-2026): una "ventana"
-- como la del IVA que REDUCE el total.
--
-- Semántica (la calcula el FRONT, igual que subtotal/tax/total — no hay trigger):
--   subtotal = Σ secciones (BRUTO, sin descontar; no cambia de significado)
--   discount = monto en dólares que se descuenta antes de impuestos
--   tax      = round2((subtotal − discount) × tasa)       ← IVA sobre la base neta,
--   total    = subtotal − discount + tax                     igual que en la factura SRI
--
-- discount_pct: el % que tecleó el usuario, si lo cargó en %. Es SOLO para que el
-- editor reabra mostrando lo mismo que se escribió (la tasa de IVA no se persiste
-- y por eso se reconstruye con pérdida — no repetir ese problema). null = el
-- descuento se cargó en dólares. La verdad contable es siempre `discount`.
--
-- Filas existentes: discount = 0 → total = subtotal + tax, sin cambio alguno.
-- RLS: columnas nuevas de una tabla que ya tiene apply_tenant_rls; nada que tocar.
-- =============================================================================

alter table public.quotes
  add column discount     numeric(12,2) not null default 0,
  add column discount_pct numeric(5,2);

alter table public.quotes
  add constraint quotes_discount_nonneg     check (discount >= 0),
  add constraint quotes_discount_le_subtotal check (discount <= subtotal),
  add constraint quotes_discount_pct_range  check (discount_pct is null or (discount_pct >= 0 and discount_pct <= 100));

comment on column public.quotes.discount is
  'Descuento en dólares, antes de IVA. total = subtotal − discount + tax. Lo calcula el front.';
comment on column public.quotes.discount_pct is
  'Porcentaje tecleado (solo para reabrir el editor igual). null = descuento cargado en dólares.';
