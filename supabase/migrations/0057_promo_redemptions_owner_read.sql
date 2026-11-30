-- =============================================================================
-- 0057_promo_redemptions_owner_read.sql
-- El dueño puede LEER el canje de código promocional de SU taller (solo
-- lectura). Lo usa la PWA para saber si el taller entró por la campaña de prueba
-- gratis y, en su primer pago aprobado, disparar el evento `Purchase` del píxel
-- de Meta (pedido de marketing, 2026-11-27). Sin esto el FE no puede distinguir
-- un taller de la campaña de uno que pagó desde el día uno, y le mandaría a Meta
-- una "compra" por cada renovación vieja.
--
-- La fila solo tiene datos que el propio dueño escribió en la landing (taller,
-- email, celular, código): no expone nada de terceros. Escrituras siguen siendo
-- exclusivas de promo-intake (service_role). current_shop_id() es NULL para
-- admin y técnicos → no les otorga nada (el admin ya lee por 0048).
-- =============================================================================

create policy promo_redemptions_owner_select on public.promo_redemptions
  for select to authenticated
  using ( shop_id = (select private.current_shop_id()) );
