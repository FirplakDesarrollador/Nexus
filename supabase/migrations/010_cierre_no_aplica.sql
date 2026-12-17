-- Permite cerrar una compra como "No aplica" (compra normal, sin saving ni avoidance
-- negociado). El ahorro/sobrecosto se sigue viendo comparando presupuesto vs valor real.
SET search_path TO nexus, public;

ALTER TABLE nexus.cierres_compra DROP CONSTRAINT IF EXISTS cierres_compra_tipo_resultado_check;
ALTER TABLE nexus.cierres_compra ADD CONSTRAINT cierres_compra_tipo_resultado_check
    CHECK (tipo_resultado IN ('Saving', 'Avoidance', 'Cost Overrun', 'No aplica'));
