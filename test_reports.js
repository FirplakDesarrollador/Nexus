const { createClient } = require('@supabase/supabase-js');
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !key) {
    throw new Error('Configura NEXT_PUBLIC_SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY antes de ejecutar este script.');
}
const supabase = createClient(url, key);

async function run() {
    const { data, error } = await supabase.schema('nexus')
        .from('solicitudes')
        .select(`*, solicitante:users!solicitante_id(nombre, area), centro_costos:centros_costos(nombre), cierres_compra(proveedor, valor_total_compra, cantidad_total, tipo_resultado, created_at)`)
        .not('closed_at', 'is', null)
        .order('closed_at', { ascending: false });

    console.log(JSON.stringify(data, null, 2));
    if (error) console.error(error);
}
run();
