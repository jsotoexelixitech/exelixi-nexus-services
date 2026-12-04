-- Revisión técnica del cotizador RC: las cotizaciones con suma asegurada entre el umbral (1.000.000 por defecto) y el
-- máximo (4.000.000) nacen en estado «en_revision» y solo Técnica las aprueba (→ cotizada) o las rechaza (→ rechazada).
-- Aditivo: una columna nueva opcional con el registro { requerida, suma, desde, maxima, solicitadaEn, resolucion }.
-- crc_estado es VARCHAR(16) sin check ni enum: 'en_revision' y 'rechazada' caben. NULL = cotización anterior a la regla
-- (no se le aplica la verificación por opción). El trigger de congelado no incluye esta columna.
-- AlterTable
ALTER TABLE "cotizacion_rc" ADD COLUMN IF NOT EXISTS "crc_revision" JSONB;
