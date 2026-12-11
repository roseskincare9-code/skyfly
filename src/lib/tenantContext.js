// Business context for row-level security (migrations/092_rls_stage1.sql). withBusiness() runs fn(client) in one
// transaction on one pooled connection, with the transaction-local setting skyfly.business_id = businessId. Every
// business-owned table then shows, accepts and changes only that business's rows, whatever the query says.
// The setting ends with the transaction (set_config(..., true)), so the connection goes back to the pool clean.
export async function withBusiness(pool, businessId, fn) {
  const id = Number(businessId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('withBusiness: a business ID is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('skyfly.business_id', $1, true)", [String(id)]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
