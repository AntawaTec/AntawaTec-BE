-- =============================================================================
-- 0059_tutorials_storage.sql
-- Bucket `tutoriales`: los videos de capacitación que la PWA muestra en /tutoriales
-- (serie "Demostración Talleres 01": 9 MP4 1080p + su póster JPG).
--
-- PÚBLICO de lectura, igual que `shop-logos` (0014): es material de marketing/ayuda,
-- el mismo para todos los talleres, sin datos de ningún taller. Con public=true los
-- reads no pasan por RLS, así que no hay policy SELECT; el <video> del FE pide los
-- bytes por Range directo al CDN de Storage, sin firmar URLs.
--
-- SIN policies de escritura: ningún rol de la app (authenticated/anon) puede subir,
-- pisar ni borrar. Solo Antawa sube (Dashboard o CLI con la cuenta del proyecto, que
-- usa service_role y salta RLS). Si algún día los tutoriales se administran desde
-- /admin, esa migración agregará la policy para antawa_admin.
--
-- Contenido INERTE: solo video/mp4 e image/jpeg (sin SVG/HTML). Cap 50 MB por archivo
-- (el video más largo, 2:21, pesa ~20 MB).
-- Convención de ruta: {serie}/{NN-slug}.mp4 y {serie}/{NN-slug}.jpg
-- =============================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tutoriales', 'tutoriales', true, 52428800, array['video/mp4','image/jpeg'])
on conflict (id) do nothing;
