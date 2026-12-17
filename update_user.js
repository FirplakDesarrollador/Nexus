const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !serviceRoleKey) {
  throw new Error('Configura NEXT_PUBLIC_SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY antes de ejecutar este script.');
}

const supabase = createClient(supabaseUrl, serviceRoleKey);

async function updateRole() {
  const { data, error } = await supabase.schema('nexus')
    .from('users')
    .update({ rol: 'ADMIN' })
    .eq('email', 'isabel.isaza@firplak.com');
  
  if (error) {
    console.error('Error updating user:', error);
  } else {
    console.log('Successfully updated user to ADMIN.');
  }
}

updateRole();
