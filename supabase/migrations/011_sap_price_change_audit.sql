SET search_path TO nexus, public;

ALTER TABLE nexus.variacion_costos
    ADD COLUMN IF NOT EXISTS sap_actualizado_en TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS sap_actualizado_por UUID REFERENCES nexus.users(id);

CREATE TABLE IF NOT EXISTS nexus.sap_price_change_audit (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    variacion_costos_id UUID REFERENCES nexus.variacion_costos(id) ON DELETE SET NULL,
    numero_documento TEXT,
    item_code TEXT NOT NULL,
    price_list INTEGER NOT NULL,
    currency TEXT,
    old_price NUMERIC NOT NULL,
    new_price NUMERIC NOT NULL,
    requested_by UUID NOT NULL REFERENCES nexus.users(id),
    requested_by_email TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'success', 'error')),
    error_message TEXT,
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sap_price_change_audit_item
    ON nexus.sap_price_change_audit(item_code, price_list, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_sap_price_change_audit_user
    ON nexus.sap_price_change_audit(requested_by, requested_at DESC);

ALTER TABLE nexus.sap_price_change_audit ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admin can read SAP price audit" ON nexus.sap_price_change_audit
    FOR SELECT USING (EXISTS (
        SELECT 1 FROM nexus.users WHERE id = auth.uid() AND rol = 'ADMIN'
    ));
