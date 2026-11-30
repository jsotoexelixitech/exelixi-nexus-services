-- Cotizador RC: representante legal del tomador persona jurídica (J/G), exigido al mandar a pagar o emitir
-- (legitimación de capitales) y llevado a la Solicitud de Seguro. Aditivo: una columna nueva opcional;
-- NULL = tomador persona natural o cotización anterior a este requisito.
-- AlterTable
ALTER TABLE "cotizacion_rc" ADD COLUMN IF NOT EXISTS "crc_representante" JSONB;
