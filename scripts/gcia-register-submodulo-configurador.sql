-- Srv-Gcia-proyect (GCIA, PRODUCCIÓN) — Submódulo «Configurador de productos» para el SSO de Sys2000 (target `producto-builder`).
-- Idempotente. La empresa La Mundial se busca por nombre (no hay id confirmado en scripts): aborta si hay 0 o más de 1.
--
--   cd ~/exelixi/nexus-api && source .env && unset PORT
--   psql "${DATABASE_URL%%\?*}" -f scripts/gcia-register-submodulo-configurador.sql
--
-- El id que imprime al final va en CONFIGURADOR_SSO_SUBMODULO_ID del backend del builder (GCIA).
DO $$
DECLARE
  v_modulo_nombre    text := 'Configurador de productos';
  v_submodulo_nombre text := 'Configurador de productos';
  v_url              text := 'https://configurador.exelixitech.com/producto-builder/';
  v_empresa_id       int  := 0;
  v_modulo_id        int;
  v_submodulo_id     int;
  v_otros            text;
  v_n                int;
BEGIN
  SELECT count(*), min(empresa_id) INTO v_n, v_empresa_id FROM empresa WHERE empresa_nombre ILIKE '%mundial%' AND empresa_estatus = true;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'Se esperaba 1 empresa activa La Mundial por nombre y hay %: fija v_empresa_id a mano.', v_n;
  END IF;
  RAISE NOTICE 'Empresa La Mundial: id=%', v_empresa_id;
  -- Guarda: findSubmoduloPorNombreDeTarget toma el PRIMER submódulo activo (menor id) cuyo nombre o URL contenga
  -- «producto-builder» (o «producto builder»); si ya hay otro distinto del nuestro, abriría el equivocado. En ese caso se aborta sin tocar nada.
  SELECT string_agg('id=' || s.submodulo_id || ' «' || s.submodulo_nombre || '» ' || COALESCE(s.submodulo_url, '-'), '; ')
    INTO v_otros
  FROM submodulo s
  WHERE s.submodulo_estatus = true
    AND (s.submodulo_nombre ILIKE '%producto-builder%' OR s.submodulo_nombre ILIKE '%producto builder%' OR s.submodulo_url ILIKE '%producto-builder%')
    AND NOT (s.submodulo_nombre = v_submodulo_nombre
             AND s.submodulo_modulo_id IN (SELECT modulo_id FROM modulo WHERE modulo_nombre = v_modulo_nombre));
  IF v_otros IS NOT NULL THEN
    RAISE NOTICE 'Ya existe otro submódulo activo con «producto-builder» en nombre o URL: %', v_otros;
    RAISE EXCEPTION 'Abortado sin cambios: desactiva o renombra ese submódulo (el sso-delegate abriría el equivocado).';
  END IF;

  -- Módulo propio: no se mezcla con la cadena RCV / Patrimoniales.
  INSERT INTO modulo (modulo_nombre, modulo_estatus, created_at)
  SELECT v_modulo_nombre, true, NOW()
  WHERE NOT EXISTS (SELECT 1 FROM modulo WHERE modulo_nombre = v_modulo_nombre);

  SELECT modulo_id INTO v_modulo_id
  FROM modulo WHERE modulo_nombre = v_modulo_nombre
  ORDER BY modulo_id LIMIT 1;

  UPDATE modulo SET modulo_estatus = true
  WHERE modulo_id = v_modulo_id AND modulo_estatus IS DISTINCT FROM true;

  INSERT INTO submodulo (submodulo_nombre, submodulo_url, submodulo_estatus, submodulo_modulo_id)
  SELECT v_submodulo_nombre, v_url, true, v_modulo_id
  WHERE NOT EXISTS (
    SELECT 1 FROM submodulo
    WHERE submodulo_nombre = v_submodulo_nombre AND submodulo_modulo_id = v_modulo_id
  );

  SELECT submodulo_id INTO v_submodulo_id
  FROM submodulo
  WHERE submodulo_nombre = v_submodulo_nombre AND submodulo_modulo_id = v_modulo_id
  ORDER BY submodulo_id LIMIT 1;

  UPDATE submodulo
  SET submodulo_url = v_url, submodulo_estatus = true
  WHERE submodulo_id = v_submodulo_id
    AND (submodulo_url IS DISTINCT FROM v_url OR submodulo_estatus IS DISTINCT FROM true);

  INSERT INTO empresa_modulo (emmo_empresa_id, emmo_modulo_id, emmo_estatus, emmo_token, emmo_created_at)
  SELECT v_empresa_id, v_modulo_id, true, 'gcia-configurador-emp-' || v_empresa_id, NOW()
  WHERE NOT EXISTS (
    SELECT 1 FROM empresa_modulo WHERE emmo_empresa_id = v_empresa_id AND emmo_modulo_id = v_modulo_id
  );

  UPDATE empresa_modulo SET emmo_estatus = true
  WHERE emmo_empresa_id = v_empresa_id AND emmo_modulo_id = v_modulo_id AND emmo_estatus IS DISTINCT FROM true;

  INSERT INTO empresa_submodulo (emsm_empresa_id, emsm_submodulo_id, emsm_estatus, emsm_created_at)
  SELECT v_empresa_id, v_submodulo_id, true, NOW()
  WHERE NOT EXISTS (
    SELECT 1 FROM empresa_submodulo WHERE emsm_empresa_id = v_empresa_id AND emsm_submodulo_id = v_submodulo_id
  );

  UPDATE empresa_submodulo SET emsm_estatus = true
  WHERE emsm_empresa_id = v_empresa_id AND emsm_submodulo_id = v_submodulo_id AND emsm_estatus IS DISTINCT FROM true;

  RAISE NOTICE 'Configurador: modulo_id=% submodulo_id=% activo para la empresa %. CONFIGURADOR_SSO_SUBMODULO_ID=%',
    v_modulo_id, v_submodulo_id, v_empresa_id, v_submodulo_id;
END $$;

-- Verificación: una sola fila, con submódulo y asignación activos. El submodulo_id es CONFIGURADOR_SSO_SUBMODULO_ID.
SELECT m.modulo_id, m.modulo_nombre, s.submodulo_id AS configurador_sso_submodulo_id, s.submodulo_nombre,
       s.submodulo_url, s.submodulo_estatus, em.emmo_estatus AS empresa_modulo_activo,
       es.emsm_estatus AS empresa_submodulo_activo
FROM modulo m
JOIN submodulo s ON s.submodulo_modulo_id = m.modulo_id
LEFT JOIN empresa_modulo em ON em.emmo_modulo_id = m.modulo_id
LEFT JOIN empresa_submodulo es ON es.emsm_submodulo_id = s.submodulo_id AND es.emsm_empresa_id = em.emmo_empresa_id
WHERE m.modulo_nombre = 'Configurador de productos';

-- Todo submódulo que contenga «producto-builder» (debe verse solo el nuestro como activo).
SELECT submodulo_id, submodulo_nombre, submodulo_url, submodulo_estatus
FROM submodulo
WHERE submodulo_nombre ILIKE '%producto-builder%' OR submodulo_nombre ILIKE '%producto builder%' OR submodulo_url ILIKE '%producto-builder%'
ORDER BY submodulo_id;
