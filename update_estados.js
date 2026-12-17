const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !serviceRoleKey) {
  throw new Error('Configura NEXT_PUBLIC_SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY antes de ejecutar este script.');
}

const supabase = createClient(supabaseUrl, serviceRoleKey);

async function updateEstados() {
  const { data, error } = await supabase.schema('nexus')
    .from('variacion_costos')
    .update({ estado: 'Finalizado' })
    .in('estado', ['Pendiente', 'En análisis']);
  
  if (error) {
    console.error('Error updating records:', error);
  } else {
    console.log('Successfully updated records to Finalizado.', data);
  }
}

updateEstados();
